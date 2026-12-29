import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NON_EXECUTABLE_PI_KEYS, type SyncPiSettingsResult, type TeaEffectiveConfig } from "../config-schema.js";
import { updateJsonObjectFileLocked, validateRegularFileNoSymlink } from "../fs-atomic.js";
import { syncUserAgentsSkillsIsolation } from "./bundled-packs.js";
import { syncDefaultTeaTheme } from "./bundled-themes.js";
import { syncThinkingSetting } from "./display-config.js";

const NON_EXECUTABLE_PI_KEY_SET = new Set<string>(NON_EXECUTABLE_PI_KEYS);

/**
 * Sentinel semver written to `<TEA_HOME>/settings.json` so upstream Pi's built-in
 * startup changelog (`getNewEntries` semver comparison) never displays under Tea.
 * Tea renders its own changelog instead.
 */
export const SUPPRESSED_PI_CHANGELOG_VERSION = "999999.0.0";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeSettingValue(existing: unknown, incoming: unknown): unknown {
  if (isRecord(existing) && isRecord(incoming)) return { ...existing, ...incoming };
  return incoming;
}

function applyPiSettingsMutation(
  current: Record<string, unknown>,
  effective: TeaEffectiveConfig,
  explicitThinkingHide?: boolean,
): { changed: boolean; syncedKeys: string[] } {
  const before = JSON.stringify(current);
  const syncedKeys: string[] = [];
  for (const [key, value] of Object.entries(effective.piSettings)) {
    if (!NON_EXECUTABLE_PI_KEY_SET.has(key)) continue;
    current[key] = mergeSettingValue(current[key], value);
    syncedKeys.push(key);
  }

  if (syncDefaultTeaTheme(current, Object.hasOwn(effective.piSettings, "theme"))) syncedKeys.push("theme");
  if (current.lastChangelogVersion !== SUPPRESSED_PI_CHANGELOG_VERSION) {
    current.lastChangelogVersion = SUPPRESSED_PI_CHANGELOG_VERSION;
    syncedKeys.push("lastChangelogVersion");
  }
  syncThinkingSetting(current, explicitThinkingHide, syncedKeys);
  if (current.defaultTools === undefined && !Object.hasOwn(effective.piSettings, "defaultTools")) {
    current.defaultTools = ["+codemode"];
  }
  syncUserAgentsSkillsIsolation(current, effective.mounts.useUserAgents === false);
  return { changed: JSON.stringify(current) !== before, syncedKeys };
}

function isRealParentDirNoSymlink(filePath: string): boolean {
  try {
    const st = lstatSync(dirname(filePath));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function tryFastUnchangedSync(
  settingsPath: string,
  effective: TeaEffectiveConfig,
  explicitThinkingHide?: boolean,
): string[] | null {
  if (!isRealParentDirNoSymlink(settingsPath) || !existsSync(settingsPath) || !validateRegularFileNoSymlink(settingsPath).ok) {
    return null;
  }
  try {
    const raw = readFileSync(settingsPath, "utf8").trim();
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const { changed, syncedKeys } = applyPiSettingsMutation({ ...parsed }, effective, explicitThinkingHide);
    return changed ? null : syncedKeys;
  } catch {
    return null;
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

  const fastSyncedKeys = tryFastUnchangedSync(settingsPath, effective, explicitThinkingHide);
  if (fastSyncedKeys !== null) {
    return { settingsPath, syncedKeys: fastSyncedKeys, warnings, bundledExtensions: effective.bundledExtensions };
  }

  const res = await updateJsonObjectFileLocked({
    filePath: settingsPath,
    allowEmptyAsObject: false,
    mutate: (current) => {
      const { changed, syncedKeys } = applyPiSettingsMutation(current, effective, explicitThinkingHide);
      return { next: changed ? current : undefined, result: syncedKeys };
    },
  });

  if (!res.ok) {
    if (res.stage === "lock" || res.stage === "write") {
      throw res.cause ?? new Error(res.error);
    }
    warnings.push(res.error);
    return { settingsPath, syncedKeys: [], warnings, bundledExtensions: effective.bundledExtensions };
  }

  return { settingsPath, syncedKeys: res.result, warnings, bundledExtensions: effective.bundledExtensions };
}
