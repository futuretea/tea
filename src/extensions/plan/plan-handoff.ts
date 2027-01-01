import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  type SubagentEffort,
  type TeamPlanHandoffMode,
  VALID_SUBAGENT_EFFORTS,
} from "../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { isTeaVirtualRouteModel, isVirtualModelLike } from "../../core/config/routing/config.js";
import {
  areModelTargetsEquivalent,
  resolveEffectivePrimarySignature,
  resolveInheritedTeamSlot,
  resolveSessionPrimarySignature,
  resolveTeamTargetModel,
} from "../../core/config/routing/team-resolver.js";
import {
  findRegistryModelByRef,
  resolveSessionTeam,
  resolveTeamLeaderSwitchTarget,
} from "../router/team/session-state.js";
import { type PlanBranchState, type PlanPreviousMainModel, readSessionPlanState } from "./plan-state.js";

export const PLAN_HANDOFF_MESSAGE_TYPE = "tea-plan-handoff";
export const PROGRAMMATIC_MODEL_SWITCH_EVENT = "tea:programmatic-model-switch";

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

function readNormalizedEffort(raw: unknown): SubagentEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const lowered = raw.trim().toLowerCase();
  return VALID_EFFORT_SET.has(lowered) ? (lowered as SubagentEffort) : undefined;
}

export type PlanWorkerSwitchResolution =
  | { readonly kind: "same"; readonly defaultHandoffMode: TeamPlanHandoffMode }
  | {
      readonly kind: "switch";
      readonly model: unknown;
      readonly targetRef: string;
      readonly effort?: SubagentEffort;
      readonly isVirtualRoute: boolean;
      readonly defaultHandoffMode: TeamPlanHandoffMode;
    }
  | { readonly kind: "error"; readonly error: string };

function findModelInRegistry(
  registry: ExtensionContext["modelRegistry"] | undefined,
  provider: string,
  id: string,
): unknown | undefined {
  if (!registry || typeof registry.getAll !== "function") return undefined;
  const lp = provider.toLowerCase();
  const li = id.toLowerCase();
  return registry.getAll().find((m) => m.provider.toLowerCase() === lp && m.id.toLowerCase() === li);
}

export function resolvePlanWorkerSwitchTarget(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): PlanWorkerSwitchResolution {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const activeTeam = resolveSessionTeam(ctx, effective.team, env);
  const defaultHandoffMode: TeamPlanHandoffMode = activeTeam.slots.planHandoff ?? "compact";
  const workerSlot = resolveInheritedTeamSlot({ team: activeTeam.slots, role: "worker" });
  if (workerSlot.source !== "explicit" || !workerSlot.slot?.model) {
    return { kind: "same", defaultHandoffMode };
  }

  const routes = effective.routing.routes;
  const resolved = resolveTeamTargetModel({
    modelRef: workerSlot.slot.model,
    effort: workerSlot.slot.effort,
    role: "worker",
    routes,
    registry: ctx.modelRegistry,
    allowVirtualTeaRoute: true,
    label: "Team worker",
  });
  if (!resolved.ok) return { kind: "error", error: resolved.error };

  const currentEffort = readNormalizedEffort((ctx as { thinkingLevel?: unknown }).thinkingLevel);
  const currentSig = resolveSessionPrimarySignature({
    sessionModel: ctx.model,
    sessionThinkingLevel: currentEffort,
    routes,
    registry: ctx.modelRegistry,
  });
  const targetSig = resolveEffectivePrimarySignature(resolved, currentEffort);

  const isSameRef =
    resolved.kind === "route"
      ? Boolean(
          ctx.model &&
            isVirtualModelLike(ctx.model) &&
            `${ctx.model.provider}/${ctx.model.id}`.toLowerCase() === resolved.routeRef.toLowerCase(),
        )
      : areModelTargetsEquivalent(currentSig, targetSig) && !isVirtualModelLike(ctx.model);
  if (isSameRef) {
    return { kind: "same", defaultHandoffMode };
  }

  if (resolved.kind === "route") {
    const virtualModel = findModelInRegistry(ctx.modelRegistry, "tea", resolved.route.id);
    if (!virtualModel) {
      return {
        kind: "error",
        error: `Smart route "${resolved.routeRef}" is not registered in the active model registry. Run /reload to reconcile routes.`,
      };
    }
    return {
      kind: "switch",
      model: virtualModel,
      targetRef: resolved.routeRef,
      isVirtualRoute: true,
      defaultHandoffMode,
    };
  }

  return {
    kind: "switch",
    model: resolved.model,
    targetRef: resolved.modelRef,
    ...(resolved.effort ? { effort: resolved.effort } : {}),
    isVirtualRoute: false,
    defaultHandoffMode,
  };
}

export function captureCurrentMainModelSnapshot(ctx: ExtensionContext): PlanPreviousMainModel | undefined {
  const m = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  if (typeof m?.provider !== "string" || typeof m?.id !== "string" || !m.provider || !m.id) return undefined;
  const effort = readNormalizedEffort((ctx as { thinkingLevel?: unknown }).thinkingLevel);
  return {
    provider: m.provider,
    id: m.id,
    ...(!isVirtualModelLike(m) && effort ? { thinkingLevel: effort } : {}),
  };
}

export async function switchMainSessionModelProgrammatically(
  pi: ExtensionAPI,
  model: unknown,
  effort?: SubagentEffort,
  onModelApplied?: () => void,
): Promise<boolean> {
  if (typeof pi.setModel !== "function") return false;
  const events = pi.events as { emit?: (name: string, payload?: unknown) => void } | undefined;
  events?.emit?.(PROGRAMMATIC_MODEL_SWITCH_EVENT, { active: true });
  try {
    const ok = await pi.setModel(model as Parameters<ExtensionAPI["setModel"]>[0]);
    if (ok) {
      onModelApplied?.();
      if (effort && !isVirtualModelLike(model) && typeof pi.setThinkingLevel === "function") {
        pi.setThinkingLevel(effort);
      }
    }
    return ok;
  } finally {
    events?.emit?.(PROGRAMMATIC_MODEL_SWITCH_EVENT, { active: false });
  }
}

export type PlanLeaderRestoreResult =
  | { readonly kind: "noop" }
  | { readonly kind: "restored"; readonly label: string }
  | { readonly kind: "error"; readonly error: string };

async function trySwitchRestoredLeader(
  pi: ExtensionAPI,
  model: unknown,
  effort: SubagentEffort | undefined,
  modelRef: string,
  label: string,
): Promise<PlanLeaderRestoreResult> {
  try {
    const ok = await switchMainSessionModelProgrammatically(pi, model, effort);
    if (!ok) return { kind: "error", error: `Failed to restore Leader model ${modelRef} (check provider auth).` };
    return { kind: "restored", label };
  } catch (err) {
    return {
      kind: "error",
      error: `Failed to restore Leader model ${modelRef}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function restorePreviousMainModelTarget(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly prev: PlanPreviousMainModel;
  readonly routes: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["routing"]["routes"];
}): Promise<PlanLeaderRestoreResult> {
  const { pi, ctx, prev, routes } = args;
  const prevRef = `${prev.provider}/${prev.id}`;
  const model = findRegistryModelByRef(ctx.modelRegistry, prev.provider, prev.id);
  if (!model) {
    return { kind: "error", error: `Previous leader model "${prevRef}" is not available in the active model registry.` };
  }
  if (isTeaVirtualRouteModel(model)) {
    const resolved = resolveTeamTargetModel({
      modelRef: prevRef,
      role: "leader",
      routes,
      registry: ctx.modelRegistry,
      allowVirtualTeaRoute: true,
      label: "Previous leader model",
    });
    if (!resolved.ok) return { kind: "error", error: resolved.error };
  } else if (!isVirtualModelLike(model)) {
    const reg = ctx.modelRegistry as { hasConfiguredAuth?: (m: unknown) => boolean } | undefined;
    if (typeof reg?.hasConfiguredAuth === "function" && !reg.hasConfiguredAuth(model)) {
      return {
        kind: "error",
        error: `Previous leader model "${prevRef}" has no configured authentication for provider "${prev.provider}".`,
      };
    }
  }
  const effort = isVirtualModelLike(model) ? undefined : prev.thinkingLevel;
  return trySwitchRestoredLeader(pi, model, effort, prevRef, `${prevRef}${effort ? ` (${effort})` : ""}`);
}

export async function restorePlanLeaderModel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: PlanBranchState,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PlanLeaderRestoreResult> {
  if (!state.switchedToWorker) return { kind: "noop" };
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const activeTeam = resolveSessionTeam(ctx, effective.team, env);
  const deferredSwitch = Boolean(state.deferredLeaderSwitch || readSessionPlanState(ctx).deferredLeaderSwitch);
  const target = resolveTeamLeaderSwitchTarget({
    teaHome,
    activeTeam,
    routes: effective.routing.routes,
    registry: ctx.modelRegistry,
    fallbackToSettingsDefault: deferredSwitch,
  });
  if (target.kind === "error") return { kind: "error", error: target.error };
  if (target.kind === "target") {
    return trySwitchRestoredLeader(pi, target.model, target.isRoute ? undefined : target.effort, target.modelRef, target.label);
  }
  if (deferredSwitch) {
    return {
      kind: "error",
      error: `Deferred Leader model for team "${activeTeam.key}" is no longer available (no team leader or settings.json default model configured).`,
    };
  }
  if (!state.previousMainModel) return { kind: "noop" };
  return restorePreviousMainModelTarget({ pi, ctx, prev: state.previousMainModel, routes: effective.routing.routes });
}

export async function restorePlanLeaderModelIfNeeded(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: PlanBranchState,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const res = await restorePlanLeaderModel(pi, ctx, state, env);
  if (res.kind === "error") throw new Error(res.error);
  return res.kind === "restored" ? res.label : undefined;
}

export function emitPlanCompactHandoffMarker(
  pi: ExtensionAPI,
  planId: string,
  revision: number,
): void {
  if (typeof pi.sendMessage !== "function") return;
  pi.sendMessage(
    {
      customType: PLAN_HANDOFF_MESSAGE_TYPE,
      content: `[tea-plan-handoff] Fresh execution context from approved plan ${planId} rev ${revision}.`,
      display: false,
      details: { planId, revision },
    },
    { triggerTurn: false },
  );
}

interface ContextMessageLike {
  readonly customType?: unknown;
  readonly details?: { readonly planId?: unknown; readonly revision?: unknown };
}

export function parsePlanApproveArgs(optionArg: string): {
  readonly handoffMode?: TeamPlanHandoffMode;
  readonly optionText: string;
} {
  const tokens = optionArg.trim() ? optionArg.trim().split(/\s+/) : [];
  let handoffMode: TeamPlanHandoffMode | undefined;
  const remaining: string[] = [];
  for (const tok of tokens) {
    if (tok === "--compact") handoffMode = "compact";
    else if (tok === "--keep") handoffMode = "keep";
    else remaining.push(tok);
  }
  return { ...(handoffMode ? { handoffMode } : {}), optionText: remaining.join(" ") };
}

export function resolvePlanReviewPanelWorkerPreview(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): { readonly workerLabel?: string; readonly defaultHandoffMode?: TeamPlanHandoffMode } {
  const preview = resolvePlanWorkerSwitchTarget(ctx, env);
  if (preview.kind === "error") return {};
  const workerLabel =
    preview.kind === "switch"
      ? `${preview.targetRef}${preview.effort ? `·${preview.effort}` : ""}`
      : undefined;
  return {
    ...(workerLabel ? { workerLabel } : {}),
    defaultHandoffMode: preview.defaultHandoffMode,
  };
}

export async function applyPlanWorkerSwitchForApproval(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly state: PlanBranchState;
  readonly requestedHandoffMode?: TeamPlanHandoffMode;
}): Promise<
  | {
      readonly ok: true;
      readonly switchedToWorker: boolean;
      readonly previousMainModel?: PlanPreviousMainModel;
      readonly switchedLabel: string;
      readonly effectiveHandoff?: TeamPlanHandoffMode;
    }
  | { readonly ok: false; readonly error: string }
> {
  const workerRes = resolvePlanWorkerSwitchTarget(args.ctx, args.env);
  if (workerRes.kind === "error") return { ok: false, error: workerRes.error };

  let switchedToWorker = false;
  let previousMainModel = args.state.previousMainModel;
  let switchedLabel = "";
  if (workerRes.kind === "switch") {
    previousMainModel = captureCurrentMainModelSnapshot(args.ctx);
    const ok = await switchMainSessionModelProgrammatically(args.pi, workerRes.model, workerRes.effort);
    if (!ok) {
      return { ok: false, error: `failed to switch main session to Worker (${workerRes.targetRef}).` };
    }
    switchedToWorker = true;
    switchedLabel = ` · Worker: ${workerRes.targetRef}${workerRes.effort ? ` (${workerRes.effort})` : ""}`;
  }
  const effectiveHandoff = args.requestedHandoffMode ?? (switchedToWorker ? workerRes.defaultHandoffMode : undefined);
  return { ok: true, switchedToWorker, previousMainModel, switchedLabel, effectiveHandoff };
}

export function sliceMessagesForPlanCompactHandoff<TMessage>(
  messages: readonly TMessage[],
  state: PlanBranchState,
): TMessage[] | undefined {
  if (state.phase !== "executing" || state.handoffMode !== "compact" || !state.planId) return undefined;
  const targetRev = state.approvedRevision ?? state.revision;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as ContextMessageLike | undefined;
    if (msg?.customType !== PLAN_HANDOFF_MESSAGE_TYPE) continue;
    if (msg.details?.planId !== state.planId || msg.details?.revision !== targetRev) continue;
    if (i + 1 < messages.length) {
      return messages.slice(i + 1);
    }
    return undefined;
  }
  return undefined;
}
