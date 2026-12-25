import type { CompactionCacheConfig } from "../../config-schema.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultCompactionCacheConfig(): CompactionCacheConfig {
  return {
    toolOutputClearing: true,
    antiThrash: true,
  };
}

export function mergeCompactionCacheConfig(
  target: CompactionCacheConfig,
  raw: unknown,
  warnings: string[],
  layerName: string,
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    warnings.push(`Ignoring non-object compactionCache config from ${layerName} layer`);
    return;
  }
  if (raw.toolOutputClearing !== undefined) {
    if (typeof raw.toolOutputClearing === "boolean") {
      target.toolOutputClearing = raw.toolOutputClearing;
    } else {
      warnings.push(`Ignoring invalid compactionCache.toolOutputClearing from ${layerName} layer (expected boolean)`);
    }
  }
  if (raw.antiThrash !== undefined) {
    if (typeof raw.antiThrash === "boolean") {
      target.antiThrash = raw.antiThrash;
    } else {
      warnings.push(`Ignoring invalid compactionCache.antiThrash from ${layerName} layer (expected boolean)`);
    }
  }
}
