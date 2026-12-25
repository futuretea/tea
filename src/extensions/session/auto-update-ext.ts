import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { resolveEffectiveConfig } from "../../core/config-layers.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  type TeaInstallKind,
  checkForTeaUpdate,
  detectTeaInstallKind,
  formatManualUpdateHint,
  isAutoUpdateDisabledByEnv,
  isNewerSemver,
  persistAutoUpdateConfig,
  readAutoUpdateState,
  readInstalledTeaVersion,
} from "../../core/config/auto-update.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { isInteractiveTuiMode } from "./branch-state.js";

const AUTO_UPDATE_USAGE = "Usage: /autoupdate [on | off | status | check]";

function safeNotify(ctx: ExtensionContext | undefined, msg: string, level: "info" | "warning" | "error" = "info"): boolean {
  if (!ctx) return false;
  try {
    const safeMsg = sanitizeTerminalInlineText(redactHighConfidenceSecrets(msg).text);
    ctx.ui?.notify?.(safeMsg, level);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

function formatUpgradeAction(latestVersion: string, installKind: TeaInstallKind): string {
  if (installKind === "npm-global" || installKind === "pnpm-global") {
    return "Run 'tea update' to upgrade.";
  }
  return `Upgrade via: ${formatManualUpdateHint(latestVersion, installKind)}`;
}

function formatAutoUpdateStatus(teaHome: string, enabled: boolean, env: NodeJS.ProcessEnv): string {
  const version = readInstalledTeaVersion();
  const envDisabled = isAutoUpdateDisabledByEnv(env);
  const effectiveLabel = envDisabled ? "OFF (disabled by env)" : enabled ? "ON" : "OFF";
  const state = readAutoUpdateState(teaHome);
  const parts = [`Update check: ${effectiveLabel}`, `current v${version}`];
  if (state.latestVersion) parts.push(`latest v${state.latestVersion}`);
  if (state.lastCheckedAt !== undefined) {
    const checkedDate = new Date(state.lastCheckedAt);
    if (Number.isFinite(checkedDate.getTime())) {
      parts.push(`checked ${checkedDate.toISOString().slice(0, 16)}Z`);
    }
  }
  if (state.latestVersion && isNewerSemver(state.latestVersion, version)) {
    const installKind = detectTeaInstallKind(undefined, env);
    parts.push(
      installKind === "npm-global" || installKind === "pnpm-global"
        ? `update available -> v${state.latestVersion} (run 'tea update')`
        : `update available -> v${state.latestVersion}`,
    );
  } else if (state.lastError && (!state.lastCheckedAt || (state.lastErrorAt ?? 0) > state.lastCheckedAt)) {
    parts.push(`last check error: ${state.lastError}`);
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
      safeNotify(ctx, `Failed to save update check setting: ${saved.error}`, "warning");
      return;
    }
    safeNotify(ctx, `Update notifications ${nextEnabled ? "enabled" : "disabled"} (saved to ${saved.configPath}).`, "info");
    return;
  }
  if (sub === "check") {
    safeNotify(ctx, "Checking npm for @futuretea/tea updates...", "info");
    const outcome = await checkForTeaUpdate({ teaHome, enabled: true, env, force: true });
    if (outcome.status === "update_available") {
      safeNotify(
        ctx,
        `Update available: @futuretea/tea v${outcome.currentVersion} -> v${outcome.latestVersion}. ${formatUpgradeAction(outcome.latestVersion, outcome.installKind)}`,
        "info",
      );
    } else if (outcome.status === "up_to_date") {
      safeNotify(ctx, `@futuretea/tea v${outcome.currentVersion} is up to date.`, "info");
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
  let activeCtx: ExtensionContext | undefined;

  pi.on("session_shutdown", () => {
    activeCtx = undefined;
  });

  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx;
    if (!isInteractiveTuiMode(ctx)) return;
    const teaHome = resolveTeaHome(env);
    if (!markStartupCheckOnce(teaHome)) return;
    const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
    if (!effective.autoUpdate.enabled || isAutoUpdateDisabledByEnv(env)) return;
    void checkForTeaUpdate({ teaHome, enabled: true, env })
      .then((outcome) => {
        if (!activeCtx) return;
        if (outcome.status === "update_available") {
          safeNotify(
            activeCtx,
            `Update available: @futuretea/tea v${outcome.currentVersion} -> v${outcome.latestVersion}. ${formatUpgradeAction(outcome.latestVersion, outcome.installKind)}`,
            "info",
          );
          return;
        }
        if (
          outcome.status === "skipped_throttle" &&
          outcome.latestVersion &&
          isNewerSemver(outcome.latestVersion, outcome.currentVersion)
        ) {
          const installKind = detectTeaInstallKind(undefined, env);
          safeNotify(
            activeCtx,
            `Update available: @futuretea/tea v${outcome.currentVersion} -> v${outcome.latestVersion}. ${formatUpgradeAction(outcome.latestVersion, installKind)}`,
            "info",
          );
        }
      })
      .catch(() => false);
  });

  pi.registerCommand("autoupdate", {
    description: "Toggle or run @futuretea/tea update notifications: /autoupdate [on|off|status|check]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const opts = [
        { value: "on", label: "on", description: "Enable startup update notifications (default)" },
        { value: "off", label: "off", description: "Disable startup update notifications" },
        { value: "status", label: "status", description: "Show current version & update check status" },
        { value: "check", label: "check", description: "Check npm for newer @futuretea/tea versions" },
      ].filter((item) => item.value.startsWith(needle));
      return opts.length > 0 ? opts : null;
    },
    async handler(args, ctx) {
      await handleAutoUpdateCommand(args, ctx, env);
    },
  });
}
