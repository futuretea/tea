import type { DisplayConfig, NarrationDisplayMode, ThinkingDisplayMode, ToolDisplayMode } from "../config-schema.js";
import { updateJsonObjectFileLocked } from "../fs-atomic.js";

export type DisplayConfigTarget = "shared" | "local";

export interface DisplayConfigUpdate {
  readonly tools?: ToolDisplayMode;
  readonly thinking?: ThinkingDisplayMode;
  readonly narration?: NarrationDisplayMode;
  readonly maxToolLines?: number;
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

export function normalizeMaxToolLines(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const n = Math.floor(raw);
  if (n < 3) return 3;
  return n > 200 ? 200 : n;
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
  const maxToolLines = normalizeMaxToolLines(raw.maxToolLines);
  if (tools) target.tools = tools;
  if (thinking) target.thinking = thinking;
  if (narration) target.narration = narration;
  if (maxToolLines !== undefined) target.maxToolLines = maxToolLines;
  return { toolsSet: tools !== undefined, thinkingSet: thinking !== undefined };
}

function applyDisplayPatch(root: Record<string, unknown>, update: DisplayConfigUpdate): void {
  const existing = isRecord(root.display) ? { ...root.display } : {};
  if (update.tools) existing.tools = update.tools;
  if (update.thinking) existing.thinking = update.thinking;
  if (update.narration) existing.narration = update.narration;
  const maxToolLines = normalizeMaxToolLines(update.maxToolLines);
  if (maxToolLines !== undefined) existing.maxToolLines = maxToolLines;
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
