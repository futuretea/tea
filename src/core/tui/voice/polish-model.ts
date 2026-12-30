import { type SubagentModelDescriptor, resolveSubagentModel } from "../../agent-cards.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelRegistryLike,
  isVirtualModelLike,
  unwrapVirtualRouteTarget,
} from "../../config/routing/config.js";
import { resolveTeamTargetModel } from "../../config/routing/team-resolver.js";

export const VOICE_POLISH_TIMEOUT_MS = 20_000;
const MIN_POLISH_MAX_TOKENS = 256;
const MAX_POLISH_MAX_TOKENS = 2_048;

export type VoicePolishModelResult<TModel extends SubagentModelDescriptor> =
  | { readonly ok: true; readonly model: TModel; readonly source: "configured" | "session" }
  | { readonly ok: false; readonly error: string; readonly configured: boolean };

export function resolveVoicePolishModel<TModel extends SubagentModelDescriptor>(args: {
  readonly configuredModelRef?: string;
  readonly teamFastModelRef?: string;
  readonly sessionModel?: TModel;
  readonly registry: { getAll(): ReadonlyArray<TModel>; hasConfiguredAuth(model: TModel): boolean } | undefined;
  readonly routingRoutes?: readonly RouteDefinitionConfig[];
}): VoicePolishModelResult<TModel> {
  const configuredRef = args.configuredModelRef?.trim();
  if (configuredRef) {
    const resolved = resolveSubagentModel(configuredRef, args.registry);
    if (!resolved.ok) {
      return {
        ok: false,
        configured: true,
        error: resolved.error.replace(/\bsubagent model\b/gi, "voice.polishModel"),
      };
    }
    return { ok: true, model: resolved.model, source: "configured" };
  }
  const fastRef = args.teamFastModelRef?.trim();
  if (fastRef) {
    const resolvedFast = resolveTeamTargetModel({
      modelRef: fastRef,
      role: "fast",
      routes: args.routingRoutes ?? [],
      registry: args.registry as RoutingModelRegistryLike<TModel> | undefined,
      allowVirtualTeaRoute: true,
      label: "Team fast (voice polish)",
    });
    if (!resolvedFast.ok) {
      return { ok: false, configured: true, error: resolvedFast.error };
    }
    const model = resolvedFast.kind === "route" ? (resolvedFast.economyModel ?? resolvedFast.primaryModel) : resolvedFast.model;
    return { ok: true, model, source: "configured" };
  }
  if (!args.sessionModel) {
    return {
      ok: false,
      configured: false,
      error: "No active session model available for semantic polish. Select a model via /model or configure voice.polishModel.",
    };
  }
  if (isVirtualModelLike(args.sessionModel)) {
    const unwrapped = unwrapVirtualRouteTarget({
      sessionModel: args.sessionModel,
      routes: args.routingRoutes ?? [],
      consumerTier: "economy",
      registry: args.registry as RoutingModelRegistryLike | undefined,
    });
    if (!unwrapped.ok) {
      return { ok: false, configured: false, error: unwrapped.error };
    }
    return { ok: true, model: unwrapped.model as TModel, source: "session" };
  }
  if (args.registry && !args.registry.hasConfiguredAuth(args.sessionModel)) {
    return {
      ok: false,
      configured: false,
      error: `Active session model "${args.sessionModel.provider}/${args.sessionModel.id}" has no configured credentials.`,
    };
  }
  return { ok: true, model: args.sessionModel, source: "session" };
}

export function buildVoicePolishStreamOptions(
  model: { readonly reasoning?: boolean },
  rawTextChars: number,
  signal: AbortSignal,
): {
  readonly maxRetries: 0;
  readonly signal: AbortSignal;
  readonly cacheRetention: "none";
  readonly disableContinuation: true;
  readonly maxTokens?: number;
  readonly reasoning?: "minimal";
} {
  if (model.reasoning) {
    return {
      maxRetries: 0,
      signal,
      cacheRetention: "none",
      disableContinuation: true,
      reasoning: "minimal",
    };
  }
  const budget = Math.max(
    MIN_POLISH_MAX_TOKENS,
    Math.min(MAX_POLISH_MAX_TOKENS, Math.ceil(rawTextChars * 2) + 128),
  );
  return {
    maxRetries: 0,
    signal,
    cacheRetention: "none",
    disableContinuation: true,
    maxTokens: budget,
  };
}
