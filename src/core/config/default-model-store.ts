import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SubagentEffort } from "../config-schema.js";
import { updateJsonObjectFileLocked, validateRegularFileNoSymlink } from "../fs-atomic.js";

export interface PersistDefaultPiModelResult {
  readonly ok: true;
  readonly settingsPath: string;
  readonly provider: string;
  readonly modelId: string;
  readonly changed: boolean;
}

export interface PersistDefaultPiThinkingResult {
  readonly ok: true;
  readonly settingsPath: string;
  readonly level: SubagentEffort;
  readonly changed: boolean;
}

export interface PersistDefaultPiSettingError {
  readonly ok: false;
  readonly settingsPath: string;
  readonly error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

async function mutatePiSettingsFile(
  teaHome: string,
  apply: (settings: Record<string, unknown>) => boolean,
): Promise<{ ok: true; settingsPath: string; changed: boolean } | PersistDefaultPiSettingError> {
  const settingsPath = join(teaHome, "settings.json");
  const res = await updateJsonObjectFileLocked({
    filePath: settingsPath,
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      const changed = apply(next);
      return { ...(changed ? { next } : {}), result: changed };
    },
  });
  if (!res.ok) return { ok: false, settingsPath, error: res.error };
  return { ok: true, settingsPath, changed: res.result };
}

export interface PersistedPiDefaults {
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly defaultThinkingLevel?: string;
}

export function readPersistedPiDefaults(teaHome: string): PersistedPiDefaults {
  const settingsPath = join(teaHome, "settings.json");
  if (!validateRegularFileNoSymlink(settingsPath).ok) return {};
  let parsed: ReturnType<typeof readExistingSettingsObject>;
  try {
    parsed = readExistingSettingsObject(settingsPath);
  } catch {
    return {};
  }
  if (!parsed.ok) return {};
  const data = parsed.data;
  const defaultProvider = typeof data.defaultProvider === "string" ? data.defaultProvider.trim() : undefined;
  const defaultModel = typeof data.defaultModel === "string" ? data.defaultModel.trim() : undefined;
  const defaultThinkingLevel =
    typeof data.defaultThinkingLevel === "string" ? data.defaultThinkingLevel.trim() : undefined;
  return {
    ...(defaultProvider ? { defaultProvider } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
  };
}

export async function persistDefaultPiModel(
  teaHome: string,
  providerRaw: string,
  modelIdRaw: string,
): Promise<PersistDefaultPiModelResult | PersistDefaultPiSettingError> {
  const provider = providerRaw.trim();
  const modelId = modelIdRaw.trim();
  const settingsPath = join(teaHome, "settings.json");
  if (!provider || !modelId) {
    return { ok: false, settingsPath, error: "Provider and model ID must both be non-empty." };
  }

  const res = await mutatePiSettingsFile(teaHome, (next) => {
    const defaultChanged = next.defaultProvider !== provider || next.defaultModel !== modelId;
    next.defaultProvider = provider;
    next.defaultModel = modelId;
    const scopeChanged = addPersistedDefaultToEnabledModels(next, provider, modelId);
    return defaultChanged || scopeChanged;
  });
  if (!res.ok) return res;
  return { ok: true, settingsPath: res.settingsPath, provider, modelId, changed: res.changed };
}

export async function persistDefaultPiThinkingLevel(
  teaHome: string,
  level: SubagentEffort,
): Promise<PersistDefaultPiThinkingResult | PersistDefaultPiSettingError> {
  const res = await mutatePiSettingsFile(teaHome, (next) => {
    const changed = next.defaultThinkingLevel !== level;
    next.defaultThinkingLevel = level;
    return changed;
  });
  if (!res.ok) return res;
  return { ok: true, settingsPath: res.settingsPath, level, changed: res.changed };
}
