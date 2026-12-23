import { Minimatch } from "minimatch";
import type { ModelGroupConfig, ModelsConfig } from "../config-schema.js";

export interface GroupableModelItem {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
  readonly reasoning?: boolean;
}

export interface ModelGroupBucket<T extends GroupableModelItem> {
  readonly name: string;
  readonly isCustom: boolean;
  readonly models: readonly T[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeGroupEntry(raw: unknown): ModelGroupConfig | null {
  if (!isRecord(raw) || typeof raw.name !== "string") return null;
  const name = raw.name.trim();
  if (!name || !Array.isArray(raw.models)) return null;
  const seen = new Set<string>();
  const models: string[] = [];
  for (const item of raw.models) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(trimmed);
  }
  return models.length > 0 ? { name, models } : null;
}

export function mergeModelsConfig(target: ModelsConfig, raw: unknown): void {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) return;
  for (const entry of raw.groups) {
    const normalized = normalizeGroupEntry(entry);
    if (!normalized) continue;
    const existingIdx = target.groups.findIndex(
      (g) => g.name.toLowerCase() === normalized.name.toLowerCase(),
    );
    if (existingIdx >= 0) target.groups[existingIdx] = normalized;
    else target.groups.push(normalized);
  }
}

const MAX_MODEL_GROUP_MINIMATCH_CACHE = 256;
const modelGroupMinimatchCache = new Map<string, Minimatch>();

function getCachedNocaseMinimatch(pat: string): Minimatch {
  let cached = modelGroupMinimatchCache.get(pat);
  if (cached) return cached;
  cached = new Minimatch(pat, { nocase: true });
  if (modelGroupMinimatchCache.size >= MAX_MODEL_GROUP_MINIMATCH_CACHE) {
    const oldest = modelGroupMinimatchCache.keys().next().value;
    if (oldest !== undefined) modelGroupMinimatchCache.delete(oldest);
  }
  modelGroupMinimatchCache.set(pat, cached);
  return cached;
}

export function matchesModelGroupPattern(model: GroupableModelItem, pattern: string): boolean {
  const pat = pattern.trim().toLowerCase();
  if (!pat) return false;
  const full = `${model.provider}/${model.id}`.toLowerCase();
  const bare = model.id.toLowerCase();
  if (pat === full || pat === bare) return true;
  if (pat.includes("*") || pat.includes("?") || pat.includes("[")) {
    const mm = getCachedNocaseMinimatch(pat);
    return mm.match(full) || (!pat.includes("/") && mm.match(bare));
  }
  return false;
}

function sortModelsInGroup<T extends GroupableModelItem>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => {
    const prov = a.provider.localeCompare(b.provider);
    if (prov !== 0) return prov;
    return a.id.localeCompare(b.id);
  });
}

export function groupModels<T extends GroupableModelItem>(
  models: readonly T[],
  customGroups: readonly ModelGroupConfig[] = [],
): ModelGroupBucket<T>[] {
  const assigned = new Set<string>();
  const buckets: ModelGroupBucket<T>[] = [];

  for (const group of customGroups) {
    const matched: T[] = [];
    for (const pat of group.models) {
      for (const model of models) {
        const key = `${model.provider}\0${model.id}`;
        if (assigned.has(key)) continue;
        if (matchesModelGroupPattern(model, pat)) {
          assigned.add(key);
          matched.push(model);
        }
      }
    }
    if (matched.length > 0) {
      buckets.push({ name: group.name, isCustom: true, models: matched });
    }
  }

  const byProvider = new Map<string, T[]>();
  for (const model of models) {
    const key = `${model.provider}\0${model.id}`;
    if (assigned.has(key)) continue;
    const provider = model.provider || "other";
    const list = byProvider.get(provider) ?? [];
    list.push(model);
    byProvider.set(provider, list);
  }

  const sortedProviders = [...byProvider.keys()].sort((a, b) => a.localeCompare(b));
  for (const provider of sortedProviders) {
    buckets.push({
      name: provider,
      isCustom: false,
      models: sortModelsInGroup(byProvider.get(provider) ?? []),
    });
  }
  return buckets;
}
