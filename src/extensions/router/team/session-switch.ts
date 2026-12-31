import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { readPersistedPiDefaults } from "../../../core/config/default-model-store.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { VIRTUAL_ROUTE_PROVIDER, isVirtualModelLike } from "../../../core/config/routing/config.js";
import {
  type ResolvedActiveTeam,
  listConfiguredTeamProfiles,
  parseTeaRouteIdFromRef,
  resolveActiveTeamProfile,
  resolveDefaultTeamProfile,
} from "../../../core/config/routing/team-config.js";
import {
  areModelTargetsEquivalent,
  resolveEffectivePrimarySignature,
  resolveSessionPrimarySignature,
  resolveTeamTargetModel,
} from "../../../core/config/routing/team-resolver.js";
import { switchMainSessionModelProgrammatically } from "../../plan/plan-handoff.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../../plan/plan-state.js";
import {
  readSessionAdvisorOverride,
  resolveEffectiveAdvisorState,
  syncAdvisorUiStatus,
  updateSessionAdvisorOverride,
} from "../advisor/state.js";
import {
  TEAM_SESSION_CHANGED_EVENT,
  persistSessionTeamSelection,
  syncTeamUiStatus,
} from "./session-state.js";

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

function readNormalizedEffort(raw: unknown): SubagentEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const lowered = raw.trim().toLowerCase();
  return VALID_EFFORT_SET.has(lowered) ? (lowered as SubagentEffort) : undefined;
}

function isPlanWorkerActive(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  try {
    return Boolean(ctx.cwd && isPlanExtensionEnabled(ctx.cwd, env) && readSessionPlanState(ctx).switchedToWorker);
  } catch {
    return false;
  }
}

function findRegistryModel(
  registry: ExtensionContext["modelRegistry"] | undefined,
  provider: string,
  id: string,
): unknown | undefined {
  if (!registry) return undefined;
  if (typeof registry.find === "function") {
    const direct = registry.find(provider, id);
    if (direct) return direct;
  }
  if (typeof registry.getAll !== "function") return undefined;
  const lp = provider.toLowerCase();
  const li = id.toLowerCase();
  return registry.getAll().find((m) => m.provider.toLowerCase() === lp && m.id.toLowerCase() === li);
}

export interface SessionLeaderSwitchOutcome {
  readonly switchedModelRef?: string;
  readonly switchedEffort?: SubagentEffort;
  readonly deferredForPlanWorker?: boolean;
  readonly warning?: string;
}

function resolveLeaderSlotForSwitch(
  teaHome: string,
  activeTeam: ResolvedActiveTeam,
  fallbackToSettingsDefault: boolean,
): { readonly model: string; readonly effort?: SubagentEffort } | undefined {
  if (activeTeam.slots.leader?.model) return activeTeam.slots.leader;
  if (!fallbackToSettingsDefault) return undefined;
  const persisted = readPersistedPiDefaults(teaHome);
  if (!persisted.defaultProvider || !persisted.defaultModel) return undefined;
  const persistedEffort = readNormalizedEffort(persisted.defaultThinkingLevel);
  return {
    model: `${persisted.defaultProvider}/${persisted.defaultModel}`,
    ...(persistedEffort ? { effort: persistedEffort } : {}),
  };
}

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
  const leader = resolveLeaderSlotForSwitch(teaHome, activeTeam, fallbackToSettingsDefault);
  if (!leader) return {};
  if (isPlanWorkerActive(ctx, env)) return { deferredForPlanWorker: true };

  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const routes = effective.routing.routes;
  const resolved = resolveTeamTargetModel({
    modelRef: leader.model, effort: leader.effort, role: "leader",
    routes, registry: ctx.modelRegistry, allowVirtualTeaRoute: true, label: `Team "${activeTeam.key}" leader`,
  });
  if (!resolved.ok) return { warning: resolved.error };
  if (isSessionAlreadyOnTarget({ pi, ctx, routes, resolved })) return {};

  const isRoute = resolved.kind === "route";
  const targetRef = isRoute ? resolved.routeRef : resolved.modelRef;
  const targetEffort = isRoute ? undefined : resolved.effort;
  const targetModel = isRoute
    ? findRegistryModel(ctx.modelRegistry, VIRTUAL_ROUTE_PROVIDER, resolved.route.id)
    : resolved.model;
  if (!targetModel) {
    return { warning: `Leader model "${targetRef}" is not registered in the active model registry. Run /reload.` };
  }
  const ok = await switchMainSessionModelProgrammatically(pi, targetModel, targetEffort);
  if (!ok) return { warning: `Failed to switch main session model to ${targetRef} (check provider auth).` };
  return {
    switchedModelRef: targetRef,
    ...(targetEffort && !parseTeaRouteIdFromRef(targetRef) ? { switchedEffort: targetEffort } : {}),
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

  let activeTeam: ResolvedActiveTeam;
  if (teamId === null) {
    activeTeam = resolveDefaultTeamProfile(effective.team);
  } else {
    activeTeam = resolveActiveTeamProfile(effective.team, { teamId, scope: "session" });
    if (activeTeam.missingRequestedId) {
      const available = listConfiguredTeamProfiles(effective.team).map((t) => t.key).join(", ") || "none";
      return {
        ok: false,
        error: `Unknown team "${teamId}". Configured teams: ${available}.`,
      };
    }
  }

  if (persistEntry) {
    persistSessionTeamSelection(pi, teamId === null ? null : activeTeam.key);
  }

  const advisorOverride = readSessionAdvisorOverride(ctx);
  if (advisorOverride && ("model" in advisorOverride || "effort" in advisorOverride)) {
    if (advisorOverride.enabled !== undefined) {
      updateSessionAdvisorOverride(pi, ctx, { reset: true });
      updateSessionAdvisorOverride(pi, ctx, { enabled: advisorOverride.enabled });
    } else {
      updateSessionAdvisorOverride(pi, ctx, { reset: true });
    }
  }

  const leaderOutcome = skipModelSwitch
    ? {}
    : await applyTeamLeaderToCurrentSession({
        pi,
        ctx,
        env,
        activeTeam,
        fallbackToSettingsDefault: teamId === null,
      });

  syncTeamUiStatus(ctx, activeTeam, effective.team);
  syncAdvisorUiStatus(ctx, resolveEffectiveAdvisorState(ctx, env));
  const events = pi.events as { emit?: (name: string, payload?: unknown) => void } | undefined;
  events?.emit?.(TEAM_SESSION_CHANGED_EVENT, {
    teamId: activeTeam.profileId ?? null,
    key: activeTeam.key,
    scope: activeTeam.scope,
  });

  return {
    ok: true,
    activeTeam,
    ...leaderOutcome,
  };
}
