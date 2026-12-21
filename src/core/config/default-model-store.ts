import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "../fs-atomic.js";

export interface PersistDefaultPiModelResult {
  readonly ok: true;
  readonly settingsPath: string;
  readonly provider: string;
  readonly modelId: string;
  readonly changed: boolean;
}

export interface PersistDefaultPiModelError {
  readonly ok: false;
  readonly settingsPath: string;
  readonly error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateParentDir(dirPath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, error: `Refusing to write through symlink or non-directory "${dirPath}".` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        mkdirSync(dirPath, { recursive: true });
        return { ok: true };
      } catch (mkdirErr) {
        return { ok: false, error: `Failed to create settings directory "${dirPath}": ${String(mkdirErr)}` };
      }
    }
    return { ok: false, error: `Failed to inspect settings directory "${dirPath}": ${String(err)}` };
  }
}

function validateSettingsFile(settingsPath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(settingsPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, error: `Refusing to overwrite symlink or non-regular file "${settingsPath}".` };
    }
    const real = realpathSync(settingsPath);
    if (!statSync(real).isFile()) {
      return { ok: false, error: `Refusing to overwrite non-regular file "${settingsPath}".` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
    return { ok: false, error: `Failed to inspect settings file "${settingsPath}": ${String(err)}` };
  }
}

function addPersistedDefaultToEnabledModels(
  settings: Record<string, unknown>,
  provider: string,
  modelId: string,
): boolean {
  const enabled = settings.enabledModels;
  if (!Array.isArray(enabled) || enabled.length === 0) return false;
  const modelReference = `${provider}/${modelId}`;
  const lower = modelReference.toLowerCase();
  if (enabled.some((entry) => typeof entry === "string" && entry.toLowerCase() === lower)) {
    return false;
  }
  settings.enabledModels = [...enabled, modelReference];
  return true;
}

function readExistingSettingsObject(
  settingsPath: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    const text = readFileSync(settingsPath, "utf8").trim();
    parsed = text.length === 0 ? {} : JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Refusing to overwrite invalid JSON at ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: `Refusing to overwrite non-object JSON at ${settingsPath}.` };
  }
  return { ok: true, data: parsed };
}

export async function persistDefaultPiModel(
  teaHome: string,
  providerRaw: string,
  modelIdRaw: string,
): Promise<PersistDefaultPiModelResult | PersistDefaultPiModelError> {
  const provider = providerRaw.trim();
  const modelId = modelIdRaw.trim();
  const settingsPath = join(teaHome, "settings.json");
  if (!provider || !modelId) {
    return { ok: false, settingsPath, error: "Provider and model ID must both be non-empty." };
  }

  const dirCheck = validateParentDir(dirname(settingsPath));
  if (!dirCheck.ok) return { ok: false, settingsPath, error: dirCheck.error };

  const preCheck = validateSettingsFile(settingsPath);
  if (!preCheck.ok) return { ok: false, settingsPath, error: preCheck.error };

  let release: (() => void) | undefined;
  try {
    createIfMissingAtomicWx(settingsPath, "{}\n");
    release = await acquireFileLockWithBackoff(settingsPath);
  } catch (err) {
    return {
      ok: false,
      settingsPath,
      error: `Failed to lock or initialize ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    // Keep critical section synchronous so Pi's synchronous FileSettingsStorage never starves.
    const postCheck = validateSettingsFile(settingsPath);
    if (!postCheck.ok) return { ok: false, settingsPath, error: postCheck.error };

    const existing = readExistingSettingsObject(settingsPath);
    if (!existing.ok) return { ok: false, settingsPath, error: existing.error };

    const next: Record<string, unknown> = { ...existing.data };
    const defaultChanged = next.defaultProvider !== provider || next.defaultModel !== modelId;
    next.defaultProvider = provider;
    next.defaultModel = modelId;
    const scopeChanged = addPersistedDefaultToEnabledModels(next, provider, modelId);
    const changed = defaultChanged || scopeChanged;
    if (changed) {
      atomicWriteJsonFile(settingsPath, next);
    }
    return { ok: true, settingsPath, provider, modelId, changed };
  } catch (err) {
    return {
      ok: false,
      settingsPath,
      error: `Failed to persist default model at ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    release?.();
  }
}
