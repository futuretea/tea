import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TeamProfileConfig } from "../../../core/config-schema.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { persistDefaultPiModel, persistDefaultPiThinkingLevel } from "../../../core/config/default-model-store.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  extractTeamSlots,
  parseTeaRouteIdFromRef,
  resolveActiveTeamProfile,
  resolveDefaultTeamProfile,
} from "../../../core/config/routing/team-config.js";
import {
  type TeamConfigTarget,
  deleteTeamProfile,
  persistTeamDefaultProfile,
  persistTeamProfileUpsert,
} from "../../../core/config/routing/team-store.js";
import type { TeamPanelAction, TeamPanelBanner, TeamPanelState } from "../../../core/tui/team/panel-state.js";
import { resolveTeamConfigFilePath } from "./panel-snapshot.js";
import { resolveSessionTeam, syncTeamUiStatus } from "./session-state.js";
import { switchSessionToTeamProfile } from "./session-switch.js";

export interface TeamProfileHostContext {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly saveTarget: TeamConfigTarget;
  readonly state: TeamPanelState;
  readonly isCurrent: () => boolean;
  readonly refreshPanel: (banner?: TeamPanelBanner) => void;
  readonly onProfilesChanged?: () => void;
}

export async function syncDefaultTeamLeaderSettings(
  teaHome: string,
  leader: { readonly model: string; readonly effort?: string } | undefined,
): Promise<string | undefined> {
  if (!leader?.model) return undefined;
  const slashIdx = leader.model.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= leader.model.length - 1) return undefined;
  const isRoute = Boolean(parseTeaRouteIdFromRef(leader.model));
  const provider = isRoute ? "tea" : leader.model.slice(0, slashIdx).trim();
  const id = isRoute ? parseTeaRouteIdFromRef(leader.model)! : leader.model.slice(slashIdx + 1).trim();
  const warnings: string[] = [];
  const modelRes = await persistDefaultPiModel(teaHome, provider, id);
  if (!modelRes.ok) warnings.push(`settings.json model sync failed: ${modelRes.error}`);
  if (leader.effort && !isRoute) {
    const effRes = await persistDefaultPiThinkingLevel(teaHome, leader.effort as Parameters<typeof persistDefaultPiThinkingLevel>[1]);
    if (!effRes.ok) warnings.push(`settings.json effort sync failed: ${effRes.error}`);
  }
  return warnings.length > 0 ? warnings.join("; ") : undefined;
}

function formatSwitchBanner(
  res: Extract<Awaited<ReturnType<typeof switchSessionToTeamProfile>>, { readonly ok: true }>,
  prefix: string,
): TeamPanelBanner {
  const modelNote = res.switchedModelRef
    ? ` · model → ${res.switchedModelRef}${res.switchedEffort ? ` (${res.switchedEffort})` : ""}`
    : res.deferredForPlanWorker
      ? " (leader applies after /plan exit)"
      : "";
  if (res.warning) {
    return { level: "warning", text: `${prefix}${modelNote}, but ${res.warning}` };
  }
  return { level: "info", text: `${prefix}${modelNote}.` };
}

async function handleUseProfile(host: TeamProfileHostContext, teamId: string): Promise<void> {
  const res = await switchSessionToTeamProfile({ pi: host.pi, ctx: host.ctx, env: host.env, teamId });
  if (!host.isCurrent()) return;
  if (!res.ok) {
    host.refreshPanel({ level: "error", text: res.error });
    return;
  }
  host.refreshPanel(formatSwitchBanner(res, `Session team → ${res.activeTeam.key}`));
}

async function handleResetSessionTeam(host: TeamProfileHostContext): Promise<void> {
  const res = await switchSessionToTeamProfile({ pi: host.pi, ctx: host.ctx, env: host.env, teamId: null });
  if (!host.isCurrent()) return;
  if (!res.ok) {
    host.refreshPanel({ level: "error", text: res.error });
    return;
  }
  host.refreshPanel(formatSwitchBanner(res, `Reset session team to default (${res.activeTeam.key})`));
}

async function handleSetDefaultProfile(host: TeamProfileHostContext, profileId: string | null): Promise<void> {
  const teaHome = resolveTeaHome(host.env);
  const targetPath = resolveTeamConfigFilePath(teaHome, host.env, host.saveTarget);
  const saved = await persistTeamDefaultProfile(targetPath, host.saveTarget, profileId);
  if (!host.isCurrent()) return;
  if (!saved.ok) {
    host.refreshPanel({ level: "error", text: saved.error });
    return;
  }
  clearEffectiveConfigCache();
  const { effective } = resolveEffectiveConfigCached(teaHome, host.ctx.cwd || process.cwd(), host.env);
  const defaultTeam = resolveDefaultTeamProfile(effective.team);
  const syncWarning = await syncDefaultTeamLeaderSettings(teaHome, defaultTeam.slots.leader);
  if (!host.isCurrent()) return;
  syncTeamUiStatus(host.ctx, resolveSessionTeam(host.ctx, effective.team, host.env), effective.team);
  host.onProfilesChanged?.();
  const label = profileId ? `"${profileId}"` : "implicit base team";
  host.refreshPanel({
    level: syncWarning ? "warning" : "info",
    text: syncWarning
      ? `Global default team → ${label} (${basename(saved.configPath)}), but ${syncWarning}.`
      : `Global default team → ${label} for new sessions (${basename(saved.configPath)}).`,
  });
}

async function handleSaveNewProfile(
  host: TeamProfileHostContext,
  action: Extract<TeamPanelAction, { readonly kind: "profile_save" }>,
): Promise<void> {
  const teaHome = resolveTeaHome(host.env);
  const cwd = host.ctx.cwd || process.cwd();
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, host.env);
  const copySource = action.copyFrom
    ? resolveActiveTeamProfile(effective.team, { teamId: action.copyFrom })
    : undefined;
  const profile: TeamProfileConfig = {
    ...(action.name ? { name: action.name } : {}),
    ...(copySource && !copySource.missingRequestedId ? extractTeamSlots(copySource.slots) : {}),
  };

  const targetPath = resolveTeamConfigFilePath(teaHome, host.env, host.saveTarget);
  const saved = await persistTeamProfileUpsert(targetPath, host.saveTarget, action.id, profile);
  if (!host.isCurrent()) return;
  if (!saved.ok) {
    if (host.state.profileEditor) host.state.profileEditor.error = saved.error;
    host.refreshPanel();
    return;
  }
  clearEffectiveConfigCache();
  host.state.closeProfileEditor();
  host.onProfilesChanged?.();

  const switched = await switchSessionToTeamProfile({ pi: host.pi, ctx: host.ctx, env: host.env, teamId: action.id });
  if (!host.isCurrent()) return;
  host.state.tab = "team";
  if (!switched.ok) {
    host.refreshPanel({ level: "warning", text: `Created team "${action.id}" (${basename(saved.configPath)}), but ${switched.error}` });
    return;
  }
  host.refreshPanel(formatSwitchBanner(switched, `Created & activated team "${action.id}" (${basename(saved.configPath)})`));
}

async function cleanupDeletedProfileSideEffects(args: {
  host: TeamProfileHostContext;
  teaHome: string;
  cwd: string;
  profileId: string;
  wasDefault: boolean;
}): Promise<string | undefined> {
  const { host, teaHome, cwd, profileId, wasDefault } = args;
  const warnings: string[] = [];
  let latest = resolveEffectiveConfigCached(teaHome, cwd, host.env).effective;
  if (latest.team.default === profileId) {
    const cleared = await persistTeamDefaultProfile(resolveLocalConfigPath(teaHome), "local", null);
    if (!host.isCurrent()) return undefined;
    if (!cleared.ok) warnings.push(`failed to clear dangling team.default: ${cleared.error}`);
    clearEffectiveConfigCache();
    latest = resolveEffectiveConfigCached(teaHome, cwd, host.env).effective;
  }
  if (wasDefault) {
    const syncWarn = await syncDefaultTeamLeaderSettings(teaHome, resolveDefaultTeamProfile(latest.team).slots.leader);
    if (!host.isCurrent()) return undefined;
    if (syncWarn) warnings.push(syncWarn);
  }
  if (host.state.snapshot.activeTeamProfileId === profileId) {
    const resetRes = await switchSessionToTeamProfile({ pi: host.pi, ctx: host.ctx, env: host.env, teamId: null });
    if (!host.isCurrent()) return undefined;
    if (!resetRes.ok) {
      warnings.push(resetRes.error);
      await switchSessionToTeamProfile({ pi: host.pi, ctx: host.ctx, env: host.env, teamId: null, skipModelSwitch: true });
      if (!host.isCurrent()) return undefined;
    }
  } else {
    syncTeamUiStatus(host.ctx, resolveSessionTeam(host.ctx, latest.team, host.env), latest.team);
  }
  return warnings.length > 0 ? warnings.join("; ") : undefined;
}

async function handleDeleteProfile(host: TeamProfileHostContext, profileId: string): Promise<void> {
  const teaHome = resolveTeaHome(host.env);
  const cwd = host.ctx.cwd || process.cwd();
  const before = resolveEffectiveConfigCached(teaHome, cwd, host.env).effective;
  if (!before.team.profiles || !Object.hasOwn(before.team.profiles, profileId)) {
    host.refreshPanel({ level: "error", text: `Team profile "${profileId}" does not exist.` });
    return;
  }
  const wasDefault = before.team.default === profileId;
  const targetPath = resolveTeamConfigFilePath(teaHome, host.env, host.saveTarget);
  const res = await deleteTeamProfile(targetPath, host.saveTarget, profileId);
  if (!host.isCurrent()) return;
  if (!res.ok) {
    host.refreshPanel({ level: "error", text: res.error });
    return;
  }
  clearEffectiveConfigCache();
  host.onProfilesChanged?.();
  const after = resolveEffectiveConfigCached(teaHome, cwd, host.env).effective;
  if (after.team.profiles && Object.hasOwn(after.team.profiles, profileId)) {
    const other = host.saveTarget === "local" ? basename(resolveSharedConfigPath(teaHome, host.env)) : "tea.local.json";
    host.refreshPanel({
      level: "warning",
      text: `Team "${profileId}" is defined in ${other}. Press 's' to switch save scope and delete it there.`,
    });
    return;
  }

  const cleanupWarn = await cleanupDeletedProfileSideEffects({ host, teaHome, cwd, profileId, wasDefault });
  if (!host.isCurrent()) return;
  host.refreshPanel({
    level: cleanupWarn ? "warning" : "info",
    text: cleanupWarn
      ? `Deleted team profile "${profileId}" from ${basename(res.configPath)}, but ${cleanupWarn}.`
      : `Deleted team profile "${profileId}" from ${basename(res.configPath)}.`,
  });
}

export async function handleTeamProfileAction(
  host: TeamProfileHostContext,
  action: Extract<
    TeamPanelAction,
    { readonly kind: "use_profile" | "reset_session_team" | "set_default_profile" | "delete_profile" | "profile_save" | "profile_cancel" }
  >,
): Promise<void> {
  if (action.kind === "profile_cancel") {
    host.state.closeProfileEditor();
    host.refreshPanel();
    return;
  }
  if (action.kind === "use_profile") {
    await handleUseProfile(host, action.teamId);
    return;
  }
  if (action.kind === "reset_session_team") {
    await handleResetSessionTeam(host);
    return;
  }
  if (action.kind === "set_default_profile") {
    await handleSetDefaultProfile(host, action.profileId);
    return;
  }
  if (action.kind === "delete_profile") {
    await handleDeleteProfile(host, action.profileId);
    return;
  }
  await handleSaveNewProfile(host, action);
}
