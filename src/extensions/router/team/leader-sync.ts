import { clearEffectiveConfigCache } from "../../../core/config/config-cache.js";
import {
  persistDefaultPiModel,
  persistDefaultPiThinkingLevel,
} from "../../../core/config/default-model-store.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  inspectTeamRoleLayerSources,
  parseTeaRouteIdFromRef,
  resolveDefaultTeamProfile,
  resolveGlobalTeamConfig,
} from "../../../core/config/routing/team-config.js";
import { persistTeamRoleUpdate } from "../../../core/config/routing/team-store.js";
import type { SubagentEffort } from "../../../core/config-schema.js";
import type { PickerModelItem } from "../../../core/tui/model-picker-state.js";

export async function syncDeclaredTeamLeaderIfPresent(
  teaHome: string,
  env: NodeJS.ProcessEnv,
  modelRef: string,
  effort?: SubagentEffort,
): Promise<string | undefined> {
  const defaultTeam = resolveDefaultTeamProfile(resolveGlobalTeamConfig(teaHome, env).team);
  if (!defaultTeam.slots.leader?.model) return undefined;
  const sources = inspectTeamRoleLayerSources(teaHome, env, defaultTeam.profileId);
  if (!sources.shared.leader && !sources.local.leader) return undefined;
  const target = sources.local.leader ? "local" : "shared";
  const path = target === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
  const res = await persistTeamRoleUpdate(
    path,
    target,
    "leader",
    { model: modelRef, ...(effort ? { effort } : {}) },
    defaultTeam.profileId,
  );
  if (!res.ok) return res.error;
  clearEffectiveConfigCache();
  return undefined;
}

export async function syncDeclaredTeamLeaderEffortIfPresent(
  teaHome: string,
  env: NodeJS.ProcessEnv,
  effort: SubagentEffort,
): Promise<string | undefined> {
  const defaultTeam = resolveDefaultTeamProfile(resolveGlobalTeamConfig(teaHome, env).team);
  const leaderSlot = defaultTeam.slots.leader;
  if (!leaderSlot?.model || parseTeaRouteIdFromRef(leaderSlot.model)) return undefined;
  const sources = inspectTeamRoleLayerSources(teaHome, env, defaultTeam.profileId);
  if (!sources.local.leader && !sources.shared.leader) return undefined;
  return syncDeclaredTeamLeaderIfPresent(teaHome, env, leaderSlot.model, effort);
}

export async function persistMainModelAndEffort(
  teaHome: string,
  env: NodeJS.ProcessEnv,
  item: PickerModelItem,
  appliedEffort: string,
  saveEffort: boolean,
  isKnownEffort: (value: string) => value is SubagentEffort,
): Promise<{ ok: true; settingsPath: string } | { ok: false; error: string }> {
  const modelRes = await persistDefaultPiModel(teaHome, item.provider, item.id);
  if (!modelRes.ok) return { ok: false, error: modelRes.error };
  if (saveEffort && isKnownEffort(appliedEffort)) {
    const effortRes = await persistDefaultPiThinkingLevel(teaHome, appliedEffort);
    if (!effortRes.ok) {
      return { ok: false, error: `Saved model, but failed to save effort: ${effortRes.error}` };
    }
  }
  const syncErr = await syncDeclaredTeamLeaderIfPresent(
    teaHome,
    env,
    item.ref,
    saveEffort && isKnownEffort(appliedEffort) ? appliedEffort : undefined,
  );
  if (syncErr) {
    return { ok: false, error: `Saved to ${modelRes.settingsPath}, but failed to sync team.leader: ${syncErr}` };
  }
  return { ok: true, settingsPath: modelRes.settingsPath };
}

export async function persistSelectedDefaultModelWithLeaderSync(
  env: NodeJS.ProcessEnv,
  provider: string,
  id: string,
): Promise<{ readonly message: string; readonly level: "info" | "warning" }> {
  const teaHome = resolveTeaHome(env);
  const result = await persistDefaultPiModel(teaHome, provider, id);
  if (!result.ok) {
    return { message: `Failed to save default model: ${result.error}`, level: "warning" };
  }
  const syncErr = await syncDeclaredTeamLeaderIfPresent(teaHome, env, `${result.provider}/${result.modelId}`);
  return syncErr
    ? {
        message: `Saved default model: ${result.provider}/${result.modelId} (${result.settingsPath}), but failed to sync team.leader: ${syncErr}`,
        level: "warning",
      }
    : { message: `Saved default model: ${result.provider}/${result.modelId} (${result.settingsPath})`, level: "info" };
}
