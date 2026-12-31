import type {
  DisplayConfig,
  EffectsDisplayMode,
  EffectsPreset,
  FooterDisplayMode,
  NarrationDisplayMode,
  ThinkingDisplayMode,
  ToolDisplayMode,
} from "../config-schema.js";
import { updateJsonObjectFileLocked } from "../fs-atomic.js";

export type DisplayConfigTarget = "shared" | "local";

export const TUI_EFFECTS_CHANGED_EVENT = "tea:effects-changed";
export const TUI_POWER_BURST_EVENT = "tea:power-burst";
export const TUI_OPEN_CONTEXT_PANEL_EVENT = "tea:open-context-panel";
export const TUI_OPEN_MODEL_PICKER_EVENT = "tea:open-model-picker";
export const TUI_OPEN_EFFORT_PICKER_EVENT = "tea:open-effort-picker";
export type ContextPanelTab = "context" | "shake" | "usage";
export type PowerBurstKind =
  | "todo_item"
  | "todo_complete"
  | "workflow_node"
  | "workflow_complete"
  | "pomo_complete";

export function isPowerBurstKind(raw: unknown): raw is PowerBurstKind {
  return (
    raw === "todo_item"
    || raw === "todo_complete"
    || raw === "workflow_node"
    || raw === "workflow_complete"
    || raw === "pomo_complete"
  );
}
export const DEFAULT_EFFECTS_MODE: EffectsDisplayMode = "power";
export const DEFAULT_EFFECTS_PRESET: EffectsPreset = "jade";
export const VALID_EFFECTS_PRESETS: readonly EffectsPreset[] = ["jade", "fireworks", "flames", "magic"];

export interface DisplayConfigUpdate {
  readonly tools?: ToolDisplayMode;
  readonly thinking?: ThinkingDisplayMode;
  readonly narration?: NarrationDisplayMode;
  readonly footer?: FooterDisplayMode;
  readonly maxToolLines?: number;
  readonly effects?: boolean | EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
}

export interface EffectiveEffectsState {
  readonly mode: EffectsDisplayMode;
  readonly preset: EffectsPreset;
  readonly enabled: boolean;
}

export interface MergeDisplayFlags {
  readonly toolsSet: boolean;
  readonly thinkingSet: boolean;
}

export interface PersistDisplayConfigResult {
  readonly ok: true;
  readonly target: DisplayConfigTarget;
  readonly configPath: string;
}

export interface PersistDisplayConfigError {
  readonly ok: false;
  readonly target: DisplayConfigTarget;
  readonly configPath: string;
  readonly error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeToolDisplayMode(raw: unknown): ToolDisplayMode | undefined {
  if (raw === "compact") return "compact";
  if (raw === "expanded" || raw === "verbose") return "expanded";
  return undefined;
}

export function normalizeThinkingDisplayMode(raw: unknown): ThinkingDisplayMode | undefined {
  if (raw === "collapsed" || raw === "expanded") return raw;
  return undefined;
}

export function normalizeNarrationDisplayMode(raw: unknown): NarrationDisplayMode | undefined {
  if (raw === "auto" || raw === "openai" || raw === "off") return raw;
  return undefined;
}

export function normalizeFooterDisplayMode(raw: unknown): FooterDisplayMode | undefined {
  if (raw === "compact" || raw === "default") return "compact";
  if (raw === "detailed") return "detailed";
  return undefined;
}

export function normalizeMaxToolLines(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const n = Math.floor(raw);
  if (n < 3) return 3;
  return n > 200 ? 200 : n;
}

export function normalizeEffectsConfigValue(raw: unknown): boolean | EffectsDisplayMode | undefined {
  if (typeof raw === "boolean") return raw;
  if (raw === "off" || raw === "subtle" || raw === "power") return raw;
  return undefined;
}

export function normalizeEffectsDisplayMode(raw: unknown): EffectsDisplayMode | undefined {
  if (raw === false || raw === "off") return "off";
  if (raw === "subtle") return "subtle";
  if (raw === true || raw === "on" || raw === "power") return "power";
  return undefined;
}

export function normalizeEffectsPreset(raw: unknown): EffectsPreset | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "jade" || lower === "fireworks" || lower === "flames" || lower === "magic") {
    return lower;
  }
  return undefined;
}

export function isTerminalColorDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0) return true;
  return env.TERM?.trim().toLowerCase() === "dumb";
}

export function resolveEffectiveEffectsState(
  display: Pick<DisplayConfig, "effects" | "effectsPreset"> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EffectiveEffectsState {
  const preset = normalizeEffectsPreset(display?.effectsPreset) ?? DEFAULT_EFFECTS_PRESET;
  if (isTerminalColorDisabled(env)) {
    return { mode: "off", preset, enabled: false };
  }
  const mode = normalizeEffectsDisplayMode(display?.effects) ?? DEFAULT_EFFECTS_MODE;
  return { mode, preset, enabled: mode !== "off" };
}

export function isTuiEffectsAllowed(
  effectsConfig: boolean | EffectsDisplayMode | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveEffectiveEffectsState({ effects: effectsConfig }, env).enabled;
}

export function mergeDisplayLayer(
  display: DisplayConfig,
  rawLayer: Record<string, unknown>,
  thinkingSync: { explicitHide?: boolean },
): void {
  if (isRecord(rawLayer.piSettings) && typeof rawLayer.piSettings.hideThinkingBlock === "boolean") {
    thinkingSync.explicitHide = rawLayer.piSettings.hideThinkingBlock;
    display.thinking = rawLayer.piSettings.hideThinkingBlock ? "collapsed" : "expanded";
  }
  const flags = mergeDisplayConfig(display, rawLayer.display);
  if (flags.thinkingSet) thinkingSync.explicitHide = display.thinking === "collapsed";
}

export function syncThinkingSetting(
  current: Record<string, unknown>,
  explicitHide: boolean | undefined,
  syncedKeys: string[],
): void {
  if (explicitHide !== undefined) {
    current.hideThinkingBlock = explicitHide;
    if (!syncedKeys.includes("hideThinkingBlock")) syncedKeys.push("hideThinkingBlock");
  } else if (current.hideThinkingBlock === undefined) {
    current.hideThinkingBlock = true;
  }
}

export function mergeDisplayConfig(target: DisplayConfig, raw: unknown): MergeDisplayFlags {
  if (!isRecord(raw)) return { toolsSet: false, thinkingSet: false };
  const tools = normalizeToolDisplayMode(raw.tools);
  const thinking = normalizeThinkingDisplayMode(raw.thinking);
  const narration = normalizeNarrationDisplayMode(raw.narration);
  const footer = normalizeFooterDisplayMode(raw.footer);
  const maxToolLines = normalizeMaxToolLines(raw.maxToolLines);
  const effects = normalizeEffectsConfigValue(raw.effects);
  const effectsPreset = normalizeEffectsPreset(raw.effectsPreset);
  if (tools) target.tools = tools;
  if (thinking) target.thinking = thinking;
  if (narration) target.narration = narration;
  if (footer) target.footer = footer;
  if (maxToolLines !== undefined) target.maxToolLines = maxToolLines;
  if (effects !== undefined) target.effects = effects;
  if (effectsPreset !== undefined) target.effectsPreset = effectsPreset;
  return { toolsSet: tools !== undefined, thinkingSet: thinking !== undefined };
}

function applyDisplayPatch(root: Record<string, unknown>, update: DisplayConfigUpdate): void {
  const existing = isRecord(root.display) ? { ...root.display } : {};
  if (update.tools) existing.tools = update.tools;
  if (update.thinking) existing.thinking = update.thinking;
  if (update.narration) existing.narration = update.narration;
  if (update.footer) existing.footer = update.footer;
  const maxToolLines = normalizeMaxToolLines(update.maxToolLines);
  if (maxToolLines !== undefined) existing.maxToolLines = maxToolLines;
  const effects = normalizeEffectsConfigValue(update.effects);
  if (effects !== undefined) existing.effects = effects;
  const effectsPreset = normalizeEffectsPreset(update.effectsPreset);
  if (effectsPreset !== undefined) existing.effectsPreset = effectsPreset;
  if (Object.keys(existing).length === 0) {
    delete root.display;
  } else {
    root.display = existing;
  }
}

export async function persistDisplayConfig(
  configPath: string,
  target: DisplayConfigTarget,
  update: DisplayConfigUpdate,
): Promise<PersistDisplayConfigResult | PersistDisplayConfigError> {
  const res = await updateJsonObjectFileLocked({
    filePath: configPath,
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyDisplayPatch(next, update);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}
