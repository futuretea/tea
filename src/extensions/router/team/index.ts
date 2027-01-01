import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  listConfiguredTeamProfiles,
  resolveActiveTeamProfile,
  resolveGlobalTeamConfig,
} from "../../../core/config/routing/team-config.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { type TeamCommandRuntime, getTeamArgumentCompletions, handleTeamCommand } from "./commands.js";
import {
  TEAM_ENV_VAR,
  TEAM_MODEL_EXPLICIT_ENV_VAR,
  TEAM_RESUMED_SESSION_ENV_VAR,
  TEAM_STATUS_KEY,
  hasExistingSessionHistory,
  persistSessionTeamSelection,
  readSessionTeamSelection,
  resolveSessionTeam,
  syncTeamUiStatus,
} from "./session-state.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import { switchSessionToTeamProfile } from "./session-switch.js";

export { buildTeamPanelSnapshot, openTeamPanel } from "./panel-host.js";
export { formatTeamStatusText, getTeamArgumentCompletions, handleTeamCommand } from "./commands.js";
export { formatTeamListText } from "./profile-commands.js";
export {
  TEAM_ENV_VAR,
  TEAM_MODEL_EXPLICIT_ENV_VAR,
  TEAM_RESUMED_SESSION_ENV_VAR,
  TEAM_SESSION_CHANGED_EVENT,
  TEAM_SESSION_ENTRY_TYPE,
  TEAM_STATUS_KEY,
  formatTeamStatusBadge,
  hasExistingSessionHistory,
  persistSessionTeamSelection,
  readSessionTeamSelection,
  resolveSessionTeam,
  syncTeamUiStatus,
} from "./session-state.js";
export { applyTeamLeaderToCurrentSession, switchSessionToTeamProfile } from "./session-switch.js";

function readCliTeamFlag(pi: ExtensionAPI): string | undefined {
  if (typeof pi.getFlag !== "function") return undefined;
  const raw = pi.getFlag("team");
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function refreshCompletionTeamIds(runtime: TeamCommandRuntime, env: NodeJS.ProcessEnv): void {
  try {
    const { team } = resolveGlobalTeamConfig(resolveTeaHome(env), env);
    runtime.teamIds = listConfiguredTeamProfiles(team).map((t) => t.key);
  } catch {
    runtime.teamIds = [];
  }
}

function pinFailedStartupTeamToDefaultIfEnvActive(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): void {
  if (readSessionTeamSelection(ctx) === undefined && env[TEAM_ENV_VAR]?.trim()) {
    persistSessionTeamSelection(pi, null);
  }
}

async function applyCliStartupTeam(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"];
  cliTeam: string;
  branchTeamId?: string | null;
  skipModelSwitch: boolean;
}): Promise<void> {
  const { pi, ctx, env, teamConfig, cliTeam, branchTeamId, skipModelSwitch } = args;
  const resolved = resolveActiveTeamProfile(teamConfig, { teamId: cliTeam, scope: "cli" });
  if (resolved.missingRequestedId) {
    const available = listConfiguredTeamProfiles(teamConfig).map((t) => t.key).join(", ") || "none";
    ctx.ui?.notify?.(
      `Unknown team "${sanitizeTerminalInlineText(cliTeam)}" (--team). Configured teams: ${sanitizeTerminalInlineText(available)}.`,
      "error",
    );
    pinFailedStartupTeamToDefaultIfEnvActive(pi, ctx, env);
    syncTeamUiStatus(ctx, resolveSessionTeam(ctx, teamConfig, env), teamConfig);
    return;
  }
  const res = await switchSessionToTeamProfile({
    pi, ctx, env, teamId: resolved.key,
    persistEntry: branchTeamId !== resolved.key,
    skipModelSwitch,
  });
  if (!res.ok) {
    ctx.ui?.notify?.(sanitizeTerminalInlineText(res.error), "error");
    pinFailedStartupTeamToDefaultIfEnvActive(pi, ctx, env);
    syncTeamUiStatus(ctx, resolveSessionTeam(ctx, teamConfig, env), teamConfig);
  } else if (res.warning) {
    ctx.ui?.notify?.(sanitizeTerminalInlineText(res.warning), "warning");
  }
}

async function applyNewSessionTeam(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"];
  requested?: string;
  skipModelSwitch: boolean;
}): Promise<void> {
  const { pi, ctx, env, teamConfig, requested, skipModelSwitch } = args;
  const res = await switchSessionToTeamProfile({
    pi, ctx, env, teamId: requested ?? null,
    persistEntry: Boolean(requested), skipModelSwitch,
  });
  if (!res.ok) {
    ctx.ui?.notify?.(sanitizeTerminalInlineText(res.error), "warning");
    pinFailedStartupTeamToDefaultIfEnvActive(pi, ctx, env);
    syncTeamUiStatus(ctx, resolveSessionTeam(ctx, teamConfig, env), teamConfig);
  } else if (res.warning) {
    ctx.ui?.notify?.(sanitizeTerminalInlineText(res.warning), "warning");
  }
}

async function applyEnvStartupTeam(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"];
  envTeam: string;
  skipModelSwitch: boolean;
}): Promise<void> {
  const { pi, ctx, env, teamConfig, envTeam, skipModelSwitch } = args;
  const resolved = resolveActiveTeamProfile(teamConfig, { teamId: envTeam, scope: "env" });
  if (!resolved.missingRequestedId) {
    const res = await switchSessionToTeamProfile({
      pi, ctx, env, teamId: resolved.key, persistEntry: true, skipModelSwitch,
    });
    if (!res.ok) {
      ctx.ui?.notify?.(sanitizeTerminalInlineText(res.error), "warning");
      pinFailedStartupTeamToDefaultIfEnvActive(pi, ctx, env);
      syncTeamUiStatus(ctx, resolveSessionTeam(ctx, teamConfig, env), teamConfig);
    } else if (res.warning) {
      ctx.ui?.notify?.(sanitizeTerminalInlineText(res.warning), "warning");
    }
    return;
  }
  ctx.ui?.notify?.(`Unknown team "${sanitizeTerminalInlineText(envTeam)}" (${TEAM_ENV_VAR}); using default team.`, "warning");
  pinFailedStartupTeamToDefaultIfEnvActive(pi, ctx, env);
  syncTeamUiStatus(ctx, resolveSessionTeam(ctx, teamConfig, env), teamConfig);
}

async function applyStartupTeamSelection(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  reason: string | undefined;
  cliTeam: string | undefined;
  envTeam: string | undefined;
  hasAppliedInitialCliTeam: { value: boolean };
}): Promise<void> {
  const { pi, ctx, env, reason, cliTeam, envTeam, hasAppliedInitialCliTeam } = args;
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env);
  const skipModelSwitch = env[TEAM_MODEL_EXPLICIT_ENV_VAR] === "1";
  const branchEntry = readSessionTeamSelection(ctx);

  if (reason === "startup" && cliTeam && !hasAppliedInitialCliTeam.value) {
    hasAppliedInitialCliTeam.value = true;
    await applyCliStartupTeam({ pi, ctx, env, teamConfig: effective.team, cliTeam, branchTeamId: branchEntry?.teamId, skipModelSwitch });
    return;
  }
  if (reason === "new") {
    await applyNewSessionTeam({
      pi, ctx, env, teamConfig: effective.team, requested: cliTeam ?? envTeam, skipModelSwitch,
    });
    return;
  }
  const canApplyEnvTeam =
    reason === "startup" &&
    branchEntry === undefined &&
    Boolean(envTeam) &&
    env[TEAM_RESUMED_SESSION_ENV_VAR] !== "1" &&
    !hasExistingSessionHistory(ctx);
  if (canApplyEnvTeam && envTeam) {
    await applyEnvStartupTeam({ pi, ctx, env, teamConfig: effective.team, envTeam, skipModelSwitch });
    return;
  }

  const activeTeam = resolveSessionTeam(ctx, effective.team, env);
  if (activeTeam.missingRequestedId) {
    ctx.ui?.notify?.(
      `Session team "${sanitizeTerminalInlineText(activeTeam.missingRequestedId)}" is no longer configured; falling back to "${sanitizeTerminalInlineText(activeTeam.key)}".`,
      "warning",
    );
  }
  syncTeamUiStatus(ctx, activeTeam, effective.team);
}

export function registerTeamExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const runtime: TeamCommandRuntime = {
    sessionEpoch: 0,
    activeCloser: null,
    teamIds: [],
  };
  runtime.refreshTeamIds = () => refreshCompletionTeamIds(runtime, env);
  refreshCompletionTeamIds(runtime, env);

  const hasAppliedInitialCliTeam = { value: false };

  if (typeof pi.registerFlag === "function") {
    pi.registerFlag("team", {
      type: "string",
      description: "Select a pre-configured team profile for this session",
    });
  }

  const resetPanelState = () => {
    runtime.sessionEpoch += 1;
    const closer = runtime.activeCloser;
    runtime.activeCloser = null;
    closer?.();
  };

  pi.on("session_start", async (event, ctx) => {
    resetPanelState();
    refreshCompletionTeamIds(runtime, env);
    const reason = (event as { reason?: string } | undefined)?.reason;
    const cliTeam = readCliTeamFlag(pi);
    const envTeam = env[TEAM_ENV_VAR]?.trim() || undefined;
    await applyStartupTeamSelection({
      pi, ctx, env, reason, cliTeam, envTeam, hasAppliedInitialCliTeam,
    });
  });

  pi.on("session_tree", (_event, ctx) => {
    resetPanelState();
    const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env);
    const activeTeam = resolveSessionTeam(ctx, effective.team, env);
    syncTeamUiStatus(ctx, activeTeam, effective.team);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    resetPanelState();
    if (ctx && isInteractiveTuiMode(ctx)) {
      (ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined)?.setStatus?.(
        TEAM_STATUS_KEY,
        undefined,
      );
    }
  });

  pi.registerCommand("team", {
    description: "Switch or configure pre-configured team profiles & smart routes: /team [use | list | status | default | create | delete | reset | set | clear | help]",
    getArgumentCompletions: (prefix) => getTeamArgumentCompletions(prefix, runtime.teamIds),
    async handler(args, ctx) {
      await handleTeamCommand({ pi, ctx, env, runtime, rawArgs: args });
    },
  });
}
