import { join } from "node:path";
import { NON_EXECUTABLE_PI_KEYS, type SyncPiSettingsResult, type TeaEffectiveConfig } from "../config-schema.js";
import { updateJsonObjectFileLocked } from "../fs-atomic.js";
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

export async function syncPiSettingsFile(params: {
  teaHome: string;
  effective: TeaEffectiveConfig;
  warnings: string[];
  explicitThinkingHide?: boolean;
}): Promise<SyncPiSettingsResult> {
  const { teaHome, effective, warnings, explicitThinkingHide } = params;
  const settingsPath = join(teaHome, "settings.json");

  const res = await updateJsonObjectFileLocked({
    filePath: settingsPath,
    allowEmptyAsObject: false,
    mutate: (current) => {
      const syncedKeys: string[] = [];
      for (const [key, value] of Object.entries(effective.piSettings)) {
        if (!NON_EXECUTABLE_PI_KEY_SET.has(key)) continue;
        current[key] = mergeSettingValue(current[key], value);
        syncedKeys.push(key);
      }

      if (syncDefaultTeaTheme(current, Object.hasOwn(effective.piSettings, "theme"))) syncedKeys.push("theme");
      if (current.radiusIntroShown === undefined) current.radiusIntroShown = true;
      syncThinkingSetting(current, explicitThinkingHide, syncedKeys);
      if (current.defaultTools === undefined && !Object.hasOwn(effective.piSettings, "defaultTools")) {
        current.defaultTools = ["+codemode"];
      }
      syncUserAgentsSkillsIsolation(current, effective.mounts.useUserAgents === false);
      return { next: current, result: syncedKeys };
    },
  });

  if (!res.ok) {
    if (res.stage === "lock" || res.stage === "write") {
      throw res.cause ?? new Error(res.error);
    }
    warnings.push(res.error);
    return { settingsPath, syncedKeys: [], warnings };
  }

  return { settingsPath, syncedKeys: res.result, warnings };
}
