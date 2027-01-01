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
import {
  type PlanBranchState,
  isPlanExtensionEnabled,
  persistSessionPlanState,
  readSessionPlanState,
} from "../../plan/plan-state.js";
import {
  type AdvisorBranchOverride,
  persistSessionAdvisorOverride,
  readSessionAdvisorOverride,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
} from "../advisor/state.js";
import {
  TEAM_SESSION_CHANGED_EVENT,
  type TeamSessionSelectionEntry,
  persistSessionTeamSelection,
  readSessionTeamSelection,
  resolveSessionTeam,
  resolveTeamLeaderSwitchTarget,
  syncTeamUiStatus,
} from "./session-state.js";

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

function readNormalizedEffort(raw: unknown): SubagentEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const lowered = raw.trim().toLowerCase();
  return VALID_EFFORT_SET.has(lowered) ? (lowered as SubagentEffort) : undefined;
}

interface SessionModelSnapshot {
  readonly model: unknown;
  readonly thinkingLevel?: SubagentEffort;
}

function captureSessionModelSnapshot(pi: ExtensionAPI, ctx: ExtensionContext): SessionModelSnapshot {
  const thinkingLevel = readNormalizedEffort(
    (ctx as { thinkingLevel?: unknown }).thinkingLevel ??
      (typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined),
  );
  return { model: ctx.model, ...(thinkingLevel ? { thinkingLevel } : {}) };
}

function formatModelObjectRef(model: unknown): string {
  const m = model as { provider?: unknown; id?: unknown } | undefined;
  return typeof m?.provider === "string" && typeof m?.id === "string" && m.provider && m.id
    ? `${m.provider}/${m.id}`
    : "(none)";
}

async function rollbackModelSwitch(
  pi: ExtensionAPI,
  prev: SessionModelSnapshot,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (!prev.model) return { ok: false, reason: "no prior model snapshot to restore" };
  const prevEffort = !isVirtualModelLike(prev.model) ? prev.thinkingLevel : undefined;
  try {
    const ok = await switchMainSessionModelProgrammatically(pi, prev.model, prevEffort);
    return ok ? { ok: true } : { ok: false, reason: "setModel returned false while restoring prior model" };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function calibrateSessionTeamUi(
  ctx: ExtensionContext,
  teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"],
  env: NodeJS.ProcessEnv,
): { readonly actualTeam: ResolvedActiveTeam; readonly calibrationError?: string } {
  const actualTeam = resolveSessionTeam(ctx, teamConfig, env);
  try {
    syncTeamUiStatus(ctx, actualTeam, teamConfig);
    syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
    return { actualTeam };
  } catch (err) {
    return { actualTeam, calibrationError: err instanceof Error ? err.message : String(err) };
  }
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
  const currentEffort = captureSessionModelSnapshot(pi, ctx).thinkingLevel;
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

  const prevSnapshot = captureSessionModelSnapshot(pi, ctx);
  let modelMutated = false;
  let ok: boolean;
  try {
    ok = await switchMainSessionModelProgrammatically(
      pi,
      target.model,
      target.isRoute ? undefined : target.effort,
      () => { modelMutated = true; },
    );
  } catch (err) {
    const baseError = `Failed to switch main session model to ${target.modelRef}: ${err instanceof Error ? err.message : String(err)}`;
    if (!modelMutated) return { ok: false, error: baseError };
    const rb = await rollbackModelSwitch(pi, prevSnapshot);
    calibrateSessionTeamUi(ctx, effective.team, env);
    return {
      ok: false,
      error: rb.ok
        ? `${baseError} (reverted to prior model).`
        : `${baseError}; rollback failed: ${rb.reason} (active model: ${formatModelObjectRef(ctx.model)}).`,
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

function clearSessionAdvisorModelOverride(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
  const advisorOverride = readSessionAdvisorOverride(ctx);
  if (!advisorOverride || (!("model" in advisorOverride) && !("effort" in advisorOverride))) return false;
  persistSessionAdvisorOverride(
    pi,
    advisorOverride.enabled !== undefined ? { enabled: advisorOverride.enabled } : { reset: true },
  );
  return true;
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

interface CommittedSwitchFlags {
  teamEntry: boolean;
  planEntry: boolean;
  advisorEntry: boolean;
}

function tryRollbackStep(label: string, fn: () => void, failures: string[]): void {
  try {
    fn();
  } catch (err) {
    failures.push(`${label} rollback failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function resolveRestoreTeamId(
  prevSelection: TeamSessionSelectionEntry | undefined,
  prevActiveTeam: ResolvedActiveTeam,
): string | null {
  if (prevSelection !== undefined) return prevSelection.teamId;
  return prevActiveTeam.scope === "default" ? null : prevActiveTeam.key;
}

async function rollbackFailedCommit(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"];
  readonly activeTeam: ResolvedActiveTeam;
  readonly prevActiveTeam: ResolvedActiveTeam;
  readonly prevTeamSelection: TeamSessionSelectionEntry | undefined;
  readonly prevModelSnapshot: SessionModelSnapshot;
  readonly prevPlanWorker: PlanBranchState | undefined;
  readonly prevAdvisorOverride: AdvisorBranchOverride | undefined;
  readonly modelSwitched: boolean;
  readonly committed: CommittedSwitchFlags;
  readonly err: unknown;
}): Promise<string> {
  const failures: string[] = [];
  if (args.modelSwitched) {
    const rb = await rollbackModelSwitch(args.pi, args.prevModelSnapshot);
    if (!rb.ok) failures.push(`model rollback failed: ${rb.reason}`);
  }
  if (args.committed.teamEntry) {
    const restoreId = resolveRestoreTeamId(args.prevTeamSelection, args.prevActiveTeam);
    tryRollbackStep("team selection", () => persistSessionTeamSelection(args.pi, restoreId), failures);
  }
  if (args.committed.planEntry && args.prevPlanWorker) {
    const prevPlan = args.prevPlanWorker;
    tryRollbackStep("plan state", () => persistSessionPlanState(args.pi, prevPlan), failures);
  }
  if (args.committed.advisorEntry) {
    const prevAdvisor = args.prevAdvisorOverride ?? { reset: true };
    tryRollbackStep("advisor override", () => persistSessionAdvisorOverride(args.pi, prevAdvisor), failures);
  }
  const { actualTeam, calibrationError } = calibrateSessionTeamUi(args.ctx, args.teamConfig, args.env);
  if (calibrationError) failures.push(`UI calibration failed: ${calibrationError}`);
  const cause = args.err instanceof Error ? args.err.message : String(args.err);
  const base = `Failed to commit team switch to "${args.activeTeam.key}": ${cause}`;
  if (failures.length === 0) {
    return `${base} (reverted to previous team "${actualTeam.key}").`;
  }
  return `${base}; rollback incomplete (${failures.join("; ")}; active team: "${actualTeam.key}", model: ${formatModelObjectRef(args.ctx.model)}).`;
}

function commitSwitchEntriesAndUi(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly teamId: string | null;
  readonly activeTeam: ResolvedActiveTeam;
  readonly teamConfig: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["team"];
  readonly persistEntry: boolean;
  readonly skipModelSwitch: boolean;
  readonly markDeferredPlanSwitch: boolean;
  readonly prevPlanWorker: PlanBranchState | undefined;
  readonly committed: CommittedSwitchFlags;
}): void {
  if (args.persistEntry) {
    persistSessionTeamSelection(args.pi, args.teamId === null ? null : args.activeTeam.key);
    args.committed.teamEntry = true;
  }
  if (!args.skipModelSwitch && args.prevPlanWorker) {
    const hadDeferred = Boolean(args.prevPlanWorker.deferredLeaderSwitch);
    if (args.markDeferredPlanSwitch !== hadDeferred) {
      const { deferredLeaderSwitch: _prevDeferred, ...basePlanState } = args.prevPlanWorker;
      persistSessionPlanState(
        args.pi,
        args.markDeferredPlanSwitch ? { ...basePlanState, deferredLeaderSwitch: true } : basePlanState,
      );
      args.committed.planEntry = true;
    }
  }
  if (clearSessionAdvisorModelOverride(args.pi, args.ctx)) args.committed.advisorEntry = true;
  syncTeamUiStatus(args.ctx, args.activeTeam, args.teamConfig);
  syncAdvisorUiStatus(args.ctx, resolveEffectiveAdvisorState(args.ctx, args.env));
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

  const prevModelSnapshot = captureSessionModelSnapshot(pi, ctx);
  const prevTeamSelection = readSessionTeamSelection(ctx);
  const prevActiveTeam = resolveSessionTeam(ctx, effective.team, env);
  const prevPlanWorker = readActivePlanWorkerState(ctx, env);
  const prevAdvisorOverride = readSessionAdvisorOverride(ctx);

  // Validate target and complete model switch BEFORE mutating team state, advisor override, UI, or events.
  const leaderOutcome: SessionLeaderSwitchOutcome = skipModelSwitch
    ? { ok: true }
    : await applyTeamLeaderToCurrentSession({ pi, ctx, env, activeTeam, fallbackToSettingsDefault: true });
  if (!leaderOutcome.ok) return { ok: false, error: leaderOutcome.error };

  const committed: CommittedSwitchFlags = { teamEntry: false, planEntry: false, advisorEntry: false };
  try {
    commitSwitchEntriesAndUi({
      pi, ctx, env, teamId, activeTeam, teamConfig: effective.team, persistEntry, skipModelSwitch,
      markDeferredPlanSwitch: Boolean(leaderOutcome.deferredForPlanWorker),
      prevPlanWorker, committed,
    });
  } catch (err) {
    const error = await rollbackFailedCommit({
      pi, ctx, env, teamConfig: effective.team, activeTeam, prevActiveTeam, prevTeamSelection,
      prevModelSnapshot, prevPlanWorker, prevAdvisorOverride,
      modelSwitched: Boolean(leaderOutcome.switchedModelRef), committed, err,
    });
    return { ok: false, error };
  }

  const events = pi.events as { emit?: (name: string, payload?: unknown) => void } | undefined;
  events?.emit?.(TEAM_SESSION_CHANGED_EVENT, {
    teamId: activeTeam.profileId ?? null,
    key: activeTeam.key,
    scope: activeTeam.scope,
  });
  return {
    ok: true,
    activeTeam,
    ...(leaderOutcome.switchedModelRef ? { switchedModelRef: leaderOutcome.switchedModelRef } : {}),
    ...(leaderOutcome.switchedEffort ? { switchedEffort: leaderOutcome.switchedEffort } : {}),
    ...(leaderOutcome.deferredForPlanWorker ? { deferredForPlanWorker: true } : {}),
  };
}
