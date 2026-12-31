import type { CompactionCacheConfig } from "../../config-schema.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultCompactionCacheConfig(): CompactionCacheConfig {
  return {
    toolOutputClearing: true,
    antiThrash: true,
    preserveActiveWork: true,
    archiveTranscript: true,
    autoShake: true,
  };
}

function mergeBooleanField(
  raw: Record<string, unknown>,
  key: keyof CompactionCacheConfig,
  target: CompactionCacheConfig,
  warnings: string[],
  layerName: string,
): void {
  const value = raw[key];
  if (value === undefined) return;
  if (typeof value === "boolean") {
    target[key] = value;
  } else {
    warnings.push(`Ignoring invalid compactionCache.${key} from ${layerName} layer (expected boolean)`);
  }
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
  mergeBooleanField(raw, "toolOutputClearing", target, warnings, layerName);
  mergeBooleanField(raw, "antiThrash", target, warnings, layerName);
  mergeBooleanField(raw, "preserveActiveWork", target, warnings, layerName);
  mergeBooleanField(raw, "archiveTranscript", target, warnings, layerName);
  mergeBooleanField(raw, "autoShake", target, warnings, layerName);
}
