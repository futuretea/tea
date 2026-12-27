import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DisplayConfig, EffectsDisplayMode, EffectsPreset } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import {
  DEFAULT_EFFECTS_MODE,
  DEFAULT_EFFECTS_PRESET,
  TUI_EFFECTS_CHANGED_EVENT,
  isTerminalColorDisabled,
  normalizeEffectsDisplayMode,
  normalizeEffectsPreset,
  persistDisplayConfig,
  resolveEffectiveEffectsState,
} from "../../../core/config/display-config.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";

const EFFECTS_USAGE = "Usage: /effects [on | off | subtle | power [jade|fireworks|flames|magic] | status]";

const EFFECTS_COMPLETIONS = [
  { value: "on", label: "on", description: "Enable default Power Mode TUI effects (saved to tea.local.json)" },
  { value: "off", label: "off", description: "Disable TUI micro-effects (saved to tea.local.json)" },
  { value: "subtle", label: "subtle", description: "Compact 3-row composer pulse & todo completion highlights" },
  { value: "power", label: "power", description: "Power Mode: inner particle sky, OKLCH ink glow & combo meter" },
  { value: "status", label: "status", description: "Show current TUI micro-effects mode, preset, and terminal status" },
] as const;

const POWER_PRESET_COMPLETIONS = [
  { value: "power jade", label: "jade", description: "Native Tea jade sparks escalating to cyan/amber" },
  { value: "power fireworks", label: "fireworks", description: "Classic multi-hue fireworks burst" },
  { value: "power flames", label: "flames", description: "White-hot gold, tangerine & ember flames" },
  { value: "power magic", label: "magic", description: "Cyan-to-violet starlight magic sparks" },
] as const;

function describeMuteReason(env: NodeJS.ProcessEnv): string {
  return typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0 ? "NO_COLOR" : "TERM=dumb";
}

export function formatEffectsStatusMessage(
  configured: boolean | EffectsDisplayMode | undefined,
  env: NodeJS.ProcessEnv,
  configuredPreset?: EffectsPreset,
): string {
  const mode = normalizeEffectsDisplayMode(configured) ?? DEFAULT_EFFECTS_MODE;
  const preset = normalizeEffectsPreset(configuredPreset) ?? DEFAULT_EFFECTS_PRESET;
  if (mode === "off") {
    return "TUI micro-effects: off (display.effects = false; run /effects on, /effects subtle, or /effects power to enable).";
  }
  if (isTerminalColorDisabled(env)) {
    return `TUI micro-effects: configured ${mode} (preset: ${preset}), muted in this terminal (${describeMuteReason(env)}).`;
  }
  if (mode === "power") {
    return `TUI micro-effects: power (preset: ${preset}; /effects power <jade|fireworks|flames|magic>, /effects subtle, or /effects off).`;
  }
  return "TUI micro-effects: subtle (compact 3-row typing pulse & todo completion; /effects power or /effects off).";
}

function emitEffectsChanged(
  pi: ExtensionAPI,
  payload: { readonly mode: EffectsDisplayMode; readonly preset: EffectsPreset; readonly enabled: boolean },
): void {
  try {
    pi.events?.emit?.(TUI_EFFECTS_CHANGED_EVENT, payload);
  } catch (err) {
    void err;
  }
}

async function applyEffectsUpdate(params: {
  readonly pi: ExtensionAPI;
  readonly env: NodeJS.ProcessEnv;
  readonly teaHome: string;
  readonly storedEffects: boolean | EffectsDisplayMode;
  readonly preset?: EffectsPreset;
  readonly currentDisplay: Pick<DisplayConfig, "effects" | "effectsPreset">;
  readonly ctx: ExtensionContext;
}): Promise<void> {
  const { pi, env, teaHome, storedEffects, preset, currentDisplay, ctx } = params;
  const saved = await persistDisplayConfig(resolveLocalConfigPath(teaHome), "local", {
    effects: storedEffects,
    ...(preset ? { effectsPreset: preset } : {}),
  });
  if (!saved.ok) {
    ctx.ui?.notify?.(`Failed to save display.effects: ${sanitizeTerminalInlineText(saved.error)}`, "error");
    return;
  }
  const effective = resolveEffectiveEffectsState(
    { effects: storedEffects, effectsPreset: preset ?? currentDisplay.effectsPreset },
    env,
  );
  emitEffectsChanged(pi, effective);
  const fileLabel = basename(saved.configPath);
  const targetMode = normalizeEffectsDisplayMode(storedEffects) ?? DEFAULT_EFFECTS_MODE;
  if (targetMode !== "off" && isTerminalColorDisabled(env)) {
    ctx.ui?.notify?.(`Saved display.effects = ${JSON.stringify(storedEffects)} to ${fileLabel} (muted in this terminal due to ${describeMuteReason(env)}).`, "info");
    return;
  }
  if (targetMode === "power") {
    ctx.ui?.notify?.(`TUI Power Mode enabled (preset: ${effective.preset}; saved to ${fileLabel}).`, "info");
    return;
  }
  ctx.ui?.notify?.(
    targetMode === "off"
      ? `TUI micro-effects disabled (saved to ${fileLabel}).`
      : `TUI micro-effects enabled (${targetMode}; saved to ${fileLabel}).`,
    "info",
  );
}

function parseEffectsCommandArgs(tokens: readonly string[]):
  | { readonly kind: "status" }
  | { readonly kind: "set"; readonly storedEffects: boolean | EffectsDisplayMode; readonly preset?: EffectsPreset }
  | { readonly kind: "invalid" } {
  const action = (tokens[0] ?? "").toLowerCase();
  if (!action || action === "status") {
    return tokens.length <= 1 ? { kind: "status" } : { kind: "invalid" };
  }
  if (action === "power") {
    if (tokens.length === 1) return { kind: "set", storedEffects: "power" };
    if (tokens.length === 2) {
      const preset = normalizeEffectsPreset(tokens[1]);
      return preset ? { kind: "set", storedEffects: "power", preset } : { kind: "invalid" };
    }
    return { kind: "invalid" };
  }
  if (tokens.length > 1) return { kind: "invalid" };
  if (action === "on") return { kind: "set", storedEffects: true };
  if (action === "off") return { kind: "set", storedEffects: false };
  if (action === "subtle") return { kind: "set", storedEffects: "subtle" };
  return { kind: "invalid" };
}

function getEffectsArgumentCompletions(prefix: string) {
  const trimmedStart = prefix.trimStart().toLowerCase();
  if (trimmedStart.startsWith("power ")) {
    const rest = trimmedStart.slice("power ".length);
    if (rest.includes(" ")) return null;
    const matched = POWER_PRESET_COMPLETIONS.filter((item) => item.label.startsWith(rest));
    return matched.length > 0 ? [...matched] : null;
  }
  if (prefix.includes(" ")) return null;
  const matched = EFFECTS_COMPLETIONS.filter((item) => item.value.startsWith(trimmedStart));
  return matched.length > 0 ? [...matched] : null;
}

export function registerEffectsCommand(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  if (typeof pi.registerCommand !== "function") return;
  pi.registerCommand("effects", {
    description: "Toggle TUI micro-effects or Power Mode: /effects [on | off | subtle | power [preset] | status]",
    getArgumentCompletions: getEffectsArgumentCompletions,
    async handler(args: string, ctx: ExtensionContext) {
      const tokens = args.trim() ? args.trim().split(/\s+/) : [];
      const parsed = parseEffectsCommandArgs(tokens);
      if (parsed.kind === "invalid") {
        ctx.ui?.notify?.(EFFECTS_USAGE, "warning");
        return;
      }
      const teaHome = resolveTeaHome(env);
      const display = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env).effective.display;
      if (parsed.kind === "status") {
        ctx.ui?.notify?.(formatEffectsStatusMessage(display.effects, env, display.effectsPreset), "info");
        return;
      }
      await applyEffectsUpdate({
        pi,
        env,
        teaHome,
        storedEffects: parsed.storedEffects,
        preset: parsed.preset,
        currentDisplay: display,
        ctx,
      });
    },
  });
}
