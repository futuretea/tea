import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  resolveEffectiveConfig,
  resolveLocalConfigPath,
  resolveSharedConfigPath,
} from "../config-layers.js";
import type { ConfigResolveResult } from "../config-schema.js";

interface CachedConfigEntry {
  signature: string;
  result: ConfigResolveResult;
}

const MAX_CACHE_ENTRIES = 64;
const configCache = new Map<string, CachedConfigEntry>();

function fileStatSignature(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `1:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return "0";
  }
}

function buildConfigSignature(teaHome: string, cwd: string, env: NodeJS.ProcessEnv): { key: string; sig: string } {
  const resolvedCwd = resolve(cwd);
  const sharedPath = resolveSharedConfigPath(teaHome, env);
  const localPath = resolveLocalConfigPath(teaHome);
  const projectPath = join(resolvedCwd, ".tea", "config.json");
  const key = `${teaHome}\0${resolvedCwd}\0${sharedPath}`;
  const sig = `${fileStatSignature(sharedPath)}|${fileStatSignature(localPath)}|${fileStatSignature(projectPath)}`;
  return { key, sig };
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value;
}

/**
 * Caches resolveEffectiveConfig() by (teaHome, cwd, sharedPath) and invalidates automatically
 * whenever any of the 3 config files' (exists, ino, mtimeMs, ctimeMs, size) signature changes.
 * Cached results are deep-frozen so no caller can accidentally poison shared security config.
 */
export function resolveEffectiveConfigCached(
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ConfigResolveResult {
  const { key, sig } = buildConfigSignature(teaHome, cwd, env);
  const existing = configCache.get(key);
  if (existing && existing.signature === sig) {
    configCache.delete(key);
    configCache.set(key, existing);
    return existing.result;
  }
  const fresh = deepFreeze(resolveEffectiveConfig(teaHome, cwd, env));
  configCache.delete(key);
  configCache.set(key, { signature: sig, result: fresh });
  if (configCache.size > MAX_CACHE_ENTRIES) {
    const oldest = configCache.keys().next().value;
    if (oldest !== undefined) configCache.delete(oldest);
  }
  return fresh;
}

export function clearEffectiveConfigCache(): void {
  configCache.clear();
}
