import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import {
  TUI_EFFECTS_CHANGED_EVENT,
  isTerminalColorDisabled,
  isTuiEffectsAllowed,
  persistDisplayConfig,
} from "../../../core/config/display-config.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";

const EFFECTS_USAGE = "Usage: /effects [on | off | status]";

const EFFECTS_COMPLETIONS = [
  { value: "on", label: "on", description: "Enable subtle TUI typing and todo micro-effects (saved to tea.local.json)" },
  { value: "off", label: "off", description: "Disable TUI micro-effects (saved to tea.local.json)" },
  { value: "status", label: "status", description: "Show current TUI micro-effects setting and environment status" },
] as const;

function describeMuteReason(env: NodeJS.ProcessEnv): string {
  return typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0 ? "NO_COLOR" : "TERM=dumb";
}

export function formatEffectsStatusMessage(
  configured: boolean | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const enabledByConfig = configured ?? true;
  if (!enabledByConfig) {
    return "TUI micro-effects: off (display.effects = false; run /effects on to enable).";
  }
  if (isTerminalColorDisabled(env)) {
    return `TUI micro-effects: configured on, muted in this terminal (${describeMuteReason(env)}).`;
  }
  return "TUI micro-effects: on (subtle typing pulse & todo completion; run /effects off to disable).";
}

function emitEffectsChanged(pi: ExtensionAPI, enabled: boolean): void {
  try {
    pi.events?.emit?.(TUI_EFFECTS_CHANGED_EVENT, { enabled });
  } catch (err) {
    void err;
  }
}

async function applyEffectsToggle(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  teaHome: string,
  enabled: boolean,
  ctx: ExtensionContext,
): Promise<void> {
  const saved = await persistDisplayConfig(resolveLocalConfigPath(teaHome), "local", { effects: enabled });
  if (!saved.ok) {
    ctx.ui?.notify?.(`Failed to save display.effects: ${sanitizeTerminalInlineText(saved.error)}`, "error");
    return;
  }
  emitEffectsChanged(pi, isTuiEffectsAllowed(enabled, env));
  const fileLabel = basename(saved.configPath);
  if (enabled && isTerminalColorDisabled(env)) {
    ctx.ui?.notify?.(`Saved display.effects = true to ${fileLabel} (muted in this terminal due to ${describeMuteReason(env)}).`, "info");
    return;
  }
  ctx.ui?.notify?.(
    enabled
      ? `TUI micro-effects enabled (saved to ${fileLabel}).`
      : `TUI micro-effects disabled (saved to ${fileLabel}).`,
    "info",
  );
}

async function handleEffectsCommand(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  args: string,
  ctx: ExtensionContext,
): Promise<void> {
  const tokens = args.trim() ? args.trim().split(/\s+/) : [];
  const action = (tokens[0] ?? "").toLowerCase();
  const teaHome = resolveTeaHome(env);

  if (tokens.length > 1) {
    ctx.ui?.notify?.(EFFECTS_USAGE, "warning");
    return;
  }
  if (!action || action === "status") {
    const configured = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env).effective.display.effects;
    ctx.ui?.notify?.(formatEffectsStatusMessage(configured, env), "info");
    return;
  }
  if (action !== "on" && action !== "off") {
    ctx.ui?.notify?.(EFFECTS_USAGE, "warning");
    return;
  }
  await applyEffectsToggle(pi, env, teaHome, action === "on", ctx);
}

export function registerEffectsCommand(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  if (typeof pi.registerCommand !== "function") return;
  pi.registerCommand("effects", {
    description: "Toggle subtle TUI typing and todo micro-effects: /effects [on | off | status]",
    getArgumentCompletions(prefix: string) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const matched = EFFECTS_COMPLETIONS.filter((item) => item.value.startsWith(needle));
      return matched.length > 0 ? [...matched] : null;
    },
    async handler(args: string, ctx: ExtensionContext) {
      await handleEffectsCommand(pi, env, args, ctx);
    },
  });
}
