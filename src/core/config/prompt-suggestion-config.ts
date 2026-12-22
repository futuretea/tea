import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { PromptSuggestionConfig } from "../config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "../fs-atomic.js";

export type PromptSuggestionConfigTarget = "shared" | "local";

export interface PromptSuggestionConfigUpdate {
  readonly enabled?: boolean;
  readonly model?: string | null;
}

export interface PersistPromptSuggestionResult {
  readonly ok: true;
  readonly target: PromptSuggestionConfigTarget;
  readonly configPath: string;
}

export interface PersistPromptSuggestionError {
  readonly ok: false;
  readonly target: PromptSuggestionConfigTarget;
  readonly configPath: string;
  readonly error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergePromptSuggestionConfig(target: PromptSuggestionConfig, raw: unknown): void {
  if (!isRecord(raw)) return;
  if (typeof raw.enabled === "boolean") {
    target.enabled = raw.enabled;
  }
  if (typeof raw.model === "string") {
    const trimmed = raw.model.trim();
    if (trimmed) target.model = trimmed;
    else delete target.model;
  } else if (raw.model === null) {
    delete target.model;
  }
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

function applyPromptSuggestionPatch(
  root: Record<string, unknown>,
  target: PromptSuggestionConfigTarget,
  update: PromptSuggestionConfigUpdate,
): void {
  const existing = isRecord(root.promptSuggestion) ? { ...root.promptSuggestion } : {};
  if (typeof update.enabled === "boolean") {
    existing.enabled = update.enabled;
  }
  if (update.model === null) {
    if (target === "local") existing.model = null;
    else delete existing.model;
  } else if (typeof update.model === "string") {
    const trimmed = update.model.trim();
    if (trimmed) existing.model = trimmed;
    else if (target === "local") existing.model = null;
    else delete existing.model;
  }
  if (Object.keys(existing).length === 0) {
    delete root.promptSuggestion;
  } else {
    root.promptSuggestion = existing;
  }
}

export async function persistPromptSuggestionConfig(
  configPath: string,
  target: PromptSuggestionConfigTarget,
  update: PromptSuggestionConfigUpdate,
): Promise<PersistPromptSuggestionResult | PersistPromptSuggestionError> {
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
    applyPromptSuggestionPatch(next, target, update);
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
