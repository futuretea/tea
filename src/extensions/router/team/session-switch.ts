import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { isVirtualModelLike } from "../../../core/config/routing/config.js";
import {
  type ResolvedActiveTeam,
  listConfiguredTeamProfiles,
  resolveActiveTeamProfile,
  resolveDefaultTeamProfile,
} from "../../../core/config/routing/team-config.js";
import {
  areModelTargetsEquivalent,
  resolveEffectivePrimarySignature,
  resolveSessionPrimarySignature,
  type resolveTeamTargetModel,
} from "../../../core/config/routing/team-resolver.js";
import { switchMainSessionModelProgrammatically } from "../../plan/plan-handoff.js";
import { isPlanExtensionEnabled, persistSessionPlanState, readSessionPlanState } from "../../plan/plan-state.js";
import {
  readSessionAdvisorOverride,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
  updateSessionAdvisorOverride,
} from "../advisor/state.js";
import {
  TEAM_SESSION_CHANGED_EVENT,
  persistSessionTeamSelection,
  resolveTeamLeaderSwitchTarget,
  syncTeamUiStatus,
} from "./session-state.js";

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

function readNormalizedEffort(raw: unknown): SubagentEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const lowered = raw.trim().toLowerCase();
  return VALID_EFFORT_SET.has(lowered) ? (lowered as SubagentEffort) : undefined;
}

function readActivePlanWorkerState(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
  try {
    if (!ctx.cwd || !isPlanExtensionEnabled(ctx.cwd, env)) return undefined;
    const planState = readSessionPlanState(ctx);
    return planState.switchedToWorker ? planState : undefined;
  } catch {
    return undefined;
  }
}

export type SessionLeaderSwitchOutcome =
  | {
      readonly ok: true;
      readonly switchedModelRef?: string;
      readonly switchedEffort?: SubagentEffort;
      readonly deferredForPlanWorker?: boolean;
    }
  | { readonly ok: false; readonly error: string };

function isSessionAlreadyOnTarget(args: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  routes: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["routing"]["routes"];
  resolved: Extract<ReturnType<typeof resolveTeamTargetModel>, { readonly ok: true }>;
}): boolean {
  const { pi, ctx, routes, resolved } = args;
  if (resolved.kind === "route") {
    return Boolean(
      ctx.model &&
        isVirtualModelLike(ctx.model) &&
        `${ctx.model.provider}/${ctx.model.id}`.toLowerCase() === resolved.routeRef.toLowerCase(),
    );
  }
  if (isVirtualModelLike(ctx.model)) return false;
  const currentEffort = readNormalizedEffort(
    (ctx as { thinkingLevel?: unknown }).thinkingLevel ??
      (typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined),
  );
  const currentSig = resolveSessionPrimarySignature({
    sessionModel: ctx.model, sessionThinkingLevel: currentEffort, routes, registry: ctx.modelRegistry,
  });
  return areModelTargetsEquivalent(currentSig, resolveEffectivePrimarySignature(resolved, currentEffort));
}

export async function applyTeamLeaderToCurrentSession(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly activeTeam: ResolvedActiveTeam;
  readonly fallbackToSettingsDefault?: boolean;
}): Promise<SessionLeaderSwitchOutcome> {
  const { pi, ctx, env, activeTeam, fallbackToSettingsDefault = false } = args;
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const routes = effective.routing.routes;
  const target = resolveTeamLeaderSwitchTarget({
    teaHome,
    activeTeam,
    routes,
    registry: ctx.modelRegistry,
    fallbackToSettingsDefault,
  });
  if (target.kind === "error") return { ok: false, error: target.error };
  if (readActivePlanWorkerState(ctx, env)) {
    return { ok: true, ...(target.kind === "target" ? { deferredForPlanWorker: true } : {}) };
  }
  if (target.kind === "none") return { ok: true };
  if (isSessionAlreadyOnTarget({ pi, ctx, routes, resolved: target.resolved })) return { ok: true };

  let ok: boolean;
  try {
    ok = await switchMainSessionModelProgrammatically(pi, target.model, target.isRoute ? undefined : target.effort);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to switch main session model to ${target.modelRef}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!ok) {
    return { ok: false, error: `Failed to switch main session model to ${target.modelRef} (check provider auth).` };
  }
  return {
    ok: true,
    switchedModelRef: target.modelRef,
    ...(target.effort && !target.isRoute ? { switchedEffort: target.effort } : {}),
  };
}

export type SwitchSessionTeamResult =
  | {
      readonly ok: true;
      readonly activeTeam: ResolvedActiveTeam;
      readonly switchedModelRef?: string;
      readonly switchedEffort?: SubagentEffort;
      readonly deferredForPlanWorker?: boolean;
      readonly warning?: string;
    }
  | { readonly ok: false; readonly error: string };

function clearSessionAdvisorModelOverride(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const advisorOverride = readSessionAdvisorOverride(ctx);
  if (!advisorOverride || (!("model" in advisorOverride) && !("effort" in advisorOverride))) return;
  updateSessionAdvisorOverride(pi, ctx, { reset: true });
  if (advisorOverride.enabled !== undefined) {
    updateSessionAdvisorOverride(pi, ctx, { enabled: advisorOverride.enabled });
  }
}

function resolveTargetTeamForSwitch(
  teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"],
  teamId: string | null,
): { readonly ok: true; readonly activeTeam: ResolvedActiveTeam } | { readonly ok: false; readonly error: string } {
  if (teamId === null) return { ok: true, activeTeam: resolveDefaultTeamProfile(teamConfig) };
  const activeTeam = resolveActiveTeamProfile(teamConfig, { teamId, scope: "session" });
  if (!activeTeam.missingRequestedId) return { ok: true, activeTeam };
  const available = listConfiguredTeamProfiles(teamConfig).map((t) => t.key).join(", ") || "none";
  return { ok: false, error: `Unknown team "${teamId}". Configured teams: ${available}.` };
}

function commitSessionTeamSwitch(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly teamId: string | null;
  readonly activeTeam: ResolvedActiveTeam;
  readonly teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"];
  readonly persistEntry: boolean;
  readonly skipModelSwitch: boolean;
}): void {
  const { pi, ctx, env, teamId, activeTeam, teamConfig, persistEntry, skipModelSwitch } = args;
  if (persistEntry) {
    persistSessionTeamSelection(pi, teamId === null ? null : activeTeam.key);
  }
  if (!skipModelSwitch) {
    const activePlanWorker = readActivePlanWorkerState(ctx, env);
    if (activePlanWorker && !activePlanWorker.deferredLeaderSwitch) {
      persistSessionPlanState(pi, { ...activePlanWorker, deferredLeaderSwitch: true });
    }
  }
  clearSessionAdvisorModelOverride(pi, ctx);
  syncTeamUiStatus(ctx, activeTeam, teamConfig);
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  const events = pi.events as { emit?: (name: string, payload?: unknown) => void } | undefined;
  events?.emit?.(TEAM_SESSION_CHANGED_EVENT, {
    teamId: activeTeam.profileId ?? null,
    key: activeTeam.key,
    scope: activeTeam.scope,
  });
}

export async function switchSessionToTeamProfile(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  /** Target team ID, or `null` to reset session override back to global default. */
  readonly teamId: string | null;
  readonly persistEntry?: boolean;
  readonly skipModelSwitch?: boolean;
}): Promise<SwitchSessionTeamResult> {
  const { pi, ctx, env, teamId, persistEntry = true, skipModelSwitch = false } = args;
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);

  const teamRes = resolveTargetTeamForSwitch(effective.team, teamId);
  if (!teamRes.ok) return teamRes;
  const { activeTeam } = teamRes;

  // Validate target and complete model switch BEFORE mutating team state, advisor override, UI, or events.
  const leaderOutcome: SessionLeaderSwitchOutcome = skipModelSwitch
    ? { ok: true }
    : await applyTeamLeaderToCurrentSession({ pi, ctx, env, activeTeam, fallbackToSettingsDefault: true });
  if (!leaderOutcome.ok) return { ok: false, error: leaderOutcome.error };

  commitSessionTeamSwitch({ pi, ctx, env, teamId, activeTeam, teamConfig: effective.team, persistEntry, skipModelSwitch });
  return {
    ok: true,
    activeTeam,
    ...(leaderOutcome.switchedModelRef ? { switchedModelRef: leaderOutcome.switchedModelRef } : {}),
    ...(leaderOutcome.switchedEffort ? { switchedEffort: leaderOutcome.switchedEffort } : {}),
    ...(leaderOutcome.deferredForPlanWorker ? { deferredForPlanWorker: true } : {}),
  };
}
