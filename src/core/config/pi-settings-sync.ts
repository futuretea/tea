import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NON_EXECUTABLE_PI_KEYS, type SyncPiSettingsResult, type TeaEffectiveConfig } from "../config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "../fs-atomic.js";
import { syncUserAgentsSkillsIsolation } from "./bundled-packs.js";
import { syncDefaultTeaTheme } from "./bundled-themes.js";
import { syncThinkingSetting } from "./display-config.js";

const NON_EXECUTABLE_PI_KEY_SET = new Set<string>(NON_EXECUTABLE_PI_KEYS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeSettingValue(existing: unknown, incoming: unknown): unknown {
  if (isRecord(existing) && isRecord(incoming)) return { ...existing, ...incoming };
  return incoming;
}

function inspectPathNoSymlink(path: string, expectDir: boolean): string | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return `Refusing to write through symlink at ${path}`;
    if (expectDir && !st.isDirectory()) return `Expected directory at ${path}`;
    if (!expectDir && !st.isFile()) return `Expected regular file at ${path}`;
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return null;
    return `Unable to inspect ${path}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function readExistingPiSettings(settingsPath: string): { ok: true; data: Record<string, unknown> } | { ok: false; warning: string } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!isRecord(parsed)) {
      return { ok: false, warning: `Preserving invalid Pi settings file at ${settingsPath} (expected JSON object)` };
    }
    return { ok: true, data: { ...parsed } };
  } catch {
    return { ok: false, warning: `Preserving unreadable Pi settings file at ${settingsPath} (invalid JSON)` };
  }
}

export async function syncPiSettingsFile(params: {
  teaHome: string;
  effective: TeaEffectiveConfig;
  warnings: string[];
  explicitThinkingHide?: boolean;
}): Promise<SyncPiSettingsResult> {
  const { teaHome, effective, warnings, explicitThinkingHide } = params;
  const settingsPath = join(teaHome, "settings.json");
  const pathErr = inspectPathNoSymlink(teaHome, true) ?? inspectPathNoSymlink(settingsPath, false);
  if (pathErr) {
    warnings.push(pathErr);
    return { settingsPath, syncedKeys: [], warnings };
  }

  createIfMissingAtomicWx(settingsPath, "{}\n");
  const postCreateErr = inspectPathNoSymlink(settingsPath, false);
  if (postCreateErr) {
    warnings.push(postCreateErr);
    return { settingsPath, syncedKeys: [], warnings };
  }

  const release = await acquireFileLockWithBackoff(settingsPath);
  try {
    // Keep critical section completely synchronous so Pi's synchronous FileSettingsStorage never starves.
    const lockedPathErr = inspectPathNoSymlink(settingsPath, false);
    if (lockedPathErr) {
      warnings.push(lockedPathErr);
      return { settingsPath, syncedKeys: [], warnings };
    }
    const existing = readExistingPiSettings(settingsPath);
    if (!existing.ok) {
      warnings.push(existing.warning);
      return { settingsPath, syncedKeys: [], warnings };
    }

    const current = existing.data;
    const syncedKeys: string[] = [];
    for (const [key, value] of Object.entries(effective.piSettings)) {
      if (!NON_EXECUTABLE_PI_KEY_SET.has(key)) continue;
      current[key] = mergeSettingValue(current[key], value);
      syncedKeys.push(key);
    }

    if (syncDefaultTeaTheme(current, Object.hasOwn(effective.piSettings, "theme"))) syncedKeys.push("theme");
    if (current.radiusIntroShown === undefined) current.radiusIntroShown = true;
    syncThinkingSetting(current, explicitThinkingHide, syncedKeys);
    syncUserAgentsSkillsIsolation(current, Boolean(effective.mounts.ignoreUserAgentsSkills));
    atomicWriteJsonFile(settingsPath, current);
    return { settingsPath, syncedKeys, warnings };
  } finally {
    release();
  }
}
