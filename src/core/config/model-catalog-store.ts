import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SubagentEffort } from "../config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "../fs-atomic.js";

const MODELS_SCHEMA_URL = "https://pi.dev/schemas/models.schema.json";

export interface SyncedModelDefinition {
  readonly id: string;
  readonly name: string;
  readonly api?: string;
  readonly baseUrl?: string;
  readonly reasoning: boolean;
  readonly thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>>;
  readonly input: readonly ("text" | "image")[];
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly compat?: Record<string, unknown>;
}

export type PersistSyncedModelsResult =
  | { readonly ok: true; readonly modelsPath: string; readonly addedIds: readonly string[] }
  | { readonly ok: false; readonly modelsPath: string; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizePersistedBaseUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function validateParentDirNoSymlink(dirPath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, error: `Refusing to write through symlink or non-directory "${dirPath}".` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        mkdirSync(dirPath, { recursive: true, mode: 0o700 });
        return { ok: true };
      } catch (mkdirErr) {
        return { ok: false, error: `Failed to create directory "${dirPath}": ${String(mkdirErr)}` };
      }
    }
    return { ok: false, error: `Failed to inspect directory "${dirPath}": ${String(err)}` };
  }
}

function validateRegularFileNoSymlink(filePath: string): { ok: true } | { ok: false; error: string } {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, error: `Refusing to overwrite symlink or non-regular file "${filePath}".` };
    }
    if (!statSync(realpathSync(filePath)).isFile()) {
      return { ok: false, error: `Refusing to overwrite non-regular file "${filePath}".` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
    return { ok: false, error: `Failed to inspect file "${filePath}": ${String(err)}` };
  }
}

function preparePersistedModel(
  model: SyncedModelDefinition,
  fallbackBaseUrl: string | undefined,
  fallbackApi: string | undefined,
): SyncedModelDefinition {
  return {
    ...model,
    ...(fallbackApi && !model.api ? { api: fallbackApi } : {}),
    ...(fallbackBaseUrl && !model.baseUrl ? { baseUrl: fallbackBaseUrl } : {}),
  };
}

function validateProviderContainer(
  root: Record<string, unknown>,
  provider: string,
):
  | { readonly ok: true; readonly providers: Record<string, unknown>; readonly entry: Record<string, unknown> }
  | { readonly ok: false; readonly error: string } {
  if (root.providers !== undefined && !isRecord(root.providers)) {
    return { ok: false, error: 'Refusing to overwrite models.json with non-object "providers" field.' };
  }
  const providers: Record<string, unknown> = isRecord(root.providers) ? { ...root.providers } : {};
  const rawEntry = providers[provider];
  if (rawEntry !== undefined && !isRecord(rawEntry)) {
    return { ok: false, error: `Refusing to overwrite non-object provider entry "${provider}".` };
  }
  const entry: Record<string, unknown> = rawEntry ? { ...rawEntry } : {};
  if (entry.models !== undefined && !Array.isArray(entry.models)) {
    return { ok: false, error: `Refusing to overwrite non-array "models" list for "${provider}".` };
  }
  return { ok: true, providers, entry };
}

function mergeProviderModelsJson(
  root: Record<string, unknown>,
  params: {
    provider: string;
    baseUrl?: string;
    api?: string;
    models: readonly SyncedModelDefinition[];
  },
): { ok: true; next: Record<string, unknown>; addedIds: string[] } | { ok: false; error: string } {
  const container = validateProviderContainer(root, params.provider);
  if (!container.ok) return container;

  // Never set provider-level baseUrl/api if absent (avoids overriding built-in models' baseUrl);
  // attach sanitized baseUrl/api on each newly added model definition instead.
  const fallbackBaseUrl =
    typeof container.entry.baseUrl === "string" ? undefined : sanitizePersistedBaseUrl(params.baseUrl);
  const fallbackApi = typeof container.entry.api === "string" ? undefined : params.api?.trim() || undefined;

  const currentModels = Array.isArray(container.entry.models) ? [...container.entry.models] : [];
  const existingIdSet = new Set(
    currentModels
      .filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.id === "string")
      .map((m) => (m.id as string).trim().toLowerCase()),
  );

  const addedIds: string[] = [];
  for (const model of params.models) {
    const key = model.id.toLowerCase();
    if (existingIdSet.has(key)) continue;
    existingIdSet.add(key);
    currentModels.push(preparePersistedModel(model, fallbackBaseUrl, fallbackApi));
    addedIds.push(model.id);
  }
  container.entry.models = currentModels;
  container.providers[params.provider] = container.entry;
  const next: Record<string, unknown> = {
    ...root,
    ...(typeof root.$schema === "string" ? {} : { $schema: MODELS_SCHEMA_URL }),
    providers: container.providers,
  };
  return { ok: true, next, addedIds };
}

function readExistingModelsJson(
  modelsPath: string,
): { readonly ok: true; readonly root: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  let parsed: unknown;
  try {
    const text = readFileSync(modelsPath, "utf8").trim();
    parsed = text.length === 0 ? { $schema: MODELS_SCHEMA_URL, providers: {} } : JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Refusing to overwrite invalid JSON at ${modelsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: `Refusing to overwrite non-object JSON at ${modelsPath}.` };
  }
  return { ok: true, root: parsed };
}

export async function persistSyncedModelsToFile(
  teaHome: string,
  params: {
    provider: string;
    baseUrl?: string;
    api?: string;
    models: readonly SyncedModelDefinition[];
  },
): Promise<PersistSyncedModelsResult> {
  const modelsPath = join(teaHome, "models.json");
  const provider = params.provider.trim();
  if (!provider) return { ok: false, modelsPath, error: "Provider name is empty." };
  if (params.models.length === 0) return { ok: true, modelsPath, addedIds: [] };

  const dirCheck = validateParentDirNoSymlink(dirname(modelsPath));
  if (!dirCheck.ok) return { ok: false, modelsPath, error: dirCheck.error };
  const preCheck = validateRegularFileNoSymlink(modelsPath);
  if (!preCheck.ok) return { ok: false, modelsPath, error: preCheck.error };

  let release: (() => void) | undefined;
  try {
    createIfMissingAtomicWx(modelsPath, `${JSON.stringify({ $schema: MODELS_SCHEMA_URL, providers: {} }, null, 2)}\n`);
    release = await acquireFileLockWithBackoff(modelsPath);
  } catch (err) {
    return {
      ok: false,
      modelsPath,
      error: `Failed to lock or initialize ${modelsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const postCheck = validateRegularFileNoSymlink(modelsPath);
    if (!postCheck.ok) return { ok: false, modelsPath, error: postCheck.error };

    const existing = readExistingModelsJson(modelsPath);
    if (!existing.ok) return { ok: false, modelsPath, error: existing.error };

    const merged = mergeProviderModelsJson(existing.root, { ...params, provider });
    if (!merged.ok) return { ok: false, modelsPath, error: merged.error };
    if (merged.addedIds.length > 0) atomicWriteJsonFile(modelsPath, merged.next);
    return { ok: true, modelsPath, addedIds: merged.addedIds };
  } catch (err) {
    return {
      ok: false,
      modelsPath,
      error: `Failed to write ${modelsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    release?.();
  }
}
