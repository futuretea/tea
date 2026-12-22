import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { DisplayConfig, ThinkingDisplayMode, ToolDisplayMode } from "../config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "../fs-atomic.js";

export type DisplayConfigTarget = "shared" | "local";

export interface DisplayConfigUpdate {
  readonly tools?: ToolDisplayMode;
  readonly thinking?: ThinkingDisplayMode;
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
  const maxToolLines = normalizeMaxToolLines(raw.maxToolLines);
  if (tools) target.tools = tools;
  if (thinking) target.thinking = thinking;
  if (maxToolLines !== undefined) target.maxToolLines = maxToolLines;
  return { toolsSet: tools !== undefined, thinkingSet: thinking !== undefined };
}

function validateParentDir(dirPath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, error: `Refusing to write config inside symlink or non-directory "${dirPath}".` };
    }
    return { ok: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      try {
        mkdirSync(dirPath, { recursive: true, mode: 0o700 });
        return { ok: true };
      } catch (mkdirErr) {
        return { ok: false, error: `Failed to create config directory "${dirPath}": ${String(mkdirErr)}` };
      }
    }
    return { ok: false, error: `Failed to inspect config directory "${dirPath}": ${String(err)}` };
  }
}

function validateTargetFile(configPath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, error: `Refusing to overwrite symlink or non-regular file "${configPath}".` };
    }
    const real = realpathSync(configPath);
    if (!statSync(real).isFile()) {
      return { ok: false, error: `Refusing to overwrite non-regular file "${configPath}".` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
    return { ok: false, error: `Failed to inspect config file "${configPath}": ${String(err)}` };
  }
}

function applyDisplayPatch(root: Record<string, unknown>, update: DisplayConfigUpdate): void {
  const existing = isRecord(root.display) ? { ...root.display } : {};
  if (update.tools) existing.tools = update.tools;
  if (update.thinking) existing.thinking = update.thinking;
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
  const dirCheck = validateParentDir(dirname(configPath));
  if (!dirCheck.ok) return { ok: false, target, configPath, error: dirCheck.error };

  const preCheck = validateTargetFile(configPath);
  if (!preCheck.ok) return { ok: false, target, configPath, error: preCheck.error };

  let release: (() => void) | undefined;
  try {
    createIfMissingAtomicWx(configPath, "{}\n");
    release = await acquireFileLockWithBackoff(configPath);
  } catch (err) {
    return {
      ok: false,
      target,
      configPath,
      error: `Failed to lock or initialize ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const postCheck = validateTargetFile(configPath);
    if (!postCheck.ok) return { ok: false, target, configPath, error: postCheck.error };

    let parsed: unknown;
    try {
      const text = readFileSync(configPath, "utf8").trim();
      parsed = text.length === 0 ? {} : JSON.parse(text);
    } catch (err) {
      return {
        ok: false,
        target,
        configPath,
        error: `Refusing to overwrite invalid JSON at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!isRecord(parsed)) {
      return { ok: false, target, configPath, error: `Refusing to overwrite non-object JSON at ${configPath}.` };
    }

    const next: Record<string, unknown> = { ...parsed };
    applyDisplayPatch(next, update);
    try {
      atomicWriteJsonFile(configPath, next);
    } catch (err) {
      return {
        ok: false,
        target,
        configPath,
        error: `Failed to write ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { ok: true, target, configPath };
  } finally {
    release();
  }
}
