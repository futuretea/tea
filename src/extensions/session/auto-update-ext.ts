import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeAskUserText } from "../../core/ask-user/schema.js";
import { resolveEffectiveConfig, resolveTeaHome } from "../../core/config-layers.js";
import {
  checkAndAutoUpdateTea,
  isAutoUpdateDisabledByEnv,
  persistAutoUpdateConfig,
  readAutoUpdateState,
  readInstalledTeaVersion,
} from "../../core/config/auto-update.js";
import { redactHighConfidenceSecrets } from "../../core/guardrails.js";
import { isInteractiveTuiMode } from "./branch-state.js";

const AUTO_UPDATE_USAGE = "Usage: /autoupdate [on | off | status | check]";

function safeNotify(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): boolean {
  try {
    const safeMsg = sanitizeAskUserText(redactHighConfidenceSecrets(msg).text);
    ctx.ui?.notify?.(safeMsg, level);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

function formatAutoUpdateStatus(teaHome: string, enabled: boolean, env: NodeJS.ProcessEnv): string {
  const version = readInstalledTeaVersion();
  const envDisabled = isAutoUpdateDisabledByEnv(env);
  const effectiveLabel = envDisabled ? "OFF (disabled by env)" : enabled ? "ON" : "OFF";
  const state = readAutoUpdateState(teaHome);
  const parts = [`Auto-update: ${effectiveLabel}`, `current v${version}`];
  if (state.latestVersion) parts.push(`latest v${state.latestVersion}`);
  if (state.lastCheckedAt) parts.push(`checked ${new Date(state.lastCheckedAt).toISOString().slice(0, 16)}Z`);
  if (state.lastInstalledVersion && state.lastInstalledVersion !== version) {
    parts.push(`pending restart -> v${state.lastInstalledVersion}`);
  }
  return parts.join(" · ");
}

async function handleAutoUpdateCommand(args: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const teaHome = resolveTeaHome(env);
  const sub = args.trim().toLowerCase();
  const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);

  if (sub === "" || sub === "status") {
    safeNotify(ctx, formatAutoUpdateStatus(teaHome, effective.autoUpdate.enabled, env), "info");
    return;
  }
  if (sub === "on" || sub === "off") {
    const nextEnabled = sub === "on";
    const saved = await persistAutoUpdateConfig(teaHome, nextEnabled);
    if (!saved.ok) {
      safeNotify(ctx, `Failed to save auto-update setting: ${saved.error}`, "warning");
      return;
    }
    safeNotify(ctx, `Auto-update ${nextEnabled ? "enabled" : "disabled"} (saved to ${saved.configPath}).`, "info");
    return;
  }
  if (sub === "check") {
    safeNotify(ctx, "Checking npm for @futuretea/tea updates...", "info");
    const outcome = await checkAndAutoUpdateTea({ teaHome, enabled: true, env, force: true });
    if (outcome.status === "updated") {
      safeNotify(ctx, `Updated @futuretea/tea v${outcome.currentVersion} -> v${outcome.latestVersion}. Restart tea to use.`, "info");
    } else if (outcome.status === "up_to_date") {
      safeNotify(ctx, `@futuretea/tea v${outcome.currentVersion} is up to date.`, "info");
    } else if (outcome.status === "available") {
      safeNotify(ctx, `Update available: v${outcome.currentVersion} -> v${outcome.latestVersion} (${outcome.reason}).`, "info");
    } else if (outcome.status === "error") {
      safeNotify(ctx, `Update check failed: ${outcome.error}`, "warning");
    }
    return;
  }
  safeNotify(ctx, AUTO_UPDATE_USAGE, "warning");
}

const CHECKED_HOMES_SYMBOL = Symbol.for("@futuretea/tea.autoUpdateCheckedHomes");

function markStartupCheckOnce(teaHome: string): boolean {
  const host = globalThis as Record<symbol, unknown>;
  let set = host[CHECKED_HOMES_SYMBOL] as Set<string> | undefined;
  if (!set) {
    set = new Set<string>();
    host[CHECKED_HOMES_SYMBOL] = set;
  }
  if (set.has(teaHome)) return false;
  set.add(teaHome);
  return true;
}

export function registerAutoUpdateExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  pi.on("session_start", (_event, ctx) => {
    if (!isInteractiveTuiMode(ctx)) return;
    const teaHome = resolveTeaHome(env);
    if (!markStartupCheckOnce(teaHome)) return;
    const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
    if (!effective.autoUpdate.enabled || isAutoUpdateDisabledByEnv(env)) return;
    void checkAndAutoUpdateTea({ teaHome, enabled: true, env })
      .then((outcome) => {
        if (outcome.status === "updated") {
          safeNotify(
            ctx,
            `Auto-updated @futuretea/tea v${outcome.currentVersion} -> v${outcome.latestVersion}. Restart tea to use.`,
            "info",
          );
        }
      })
      .catch(() => false);
  });

  pi.registerCommand("autoupdate", {
    description: "Toggle or check @futuretea/tea auto-updates: /autoupdate [on|off|status|check]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const opts = [
        { value: "on", label: "on", description: "Enable background auto-updates (default)" },
        { value: "off", label: "off", description: "Disable background auto-updates" },
        { value: "status", label: "status", description: "Show current version & auto-update status" },
        { value: "check", label: "check", description: "Check npm and update now" },
      ].filter((item) => item.value.startsWith(needle));
      return opts.length > 0 ? opts : null;
    },
    async handler(args, ctx) {
      await handleAutoUpdateCommand(args, ctx, env);
    },
  });
}
