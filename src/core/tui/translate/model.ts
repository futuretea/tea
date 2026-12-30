import { type SubagentModelDescriptor, resolveSubagentModel } from "../../agent-cards.js";
import type { RouteDefinitionConfig, TranslateConfig, TranslateStyle } from "../../config-schema.js";
import {
  type RoutingModelRegistryLike,
  isVirtualModelLike,
  unwrapVirtualRouteTarget,
} from "../../config/routing/config.js";
import { extractTranslateConfigErrors } from "./config.js";

export const TRANSLATE_TIMEOUT_MS = 45_000;
const MIN_TRANSLATE_MAX_TOKENS = 512;
const MAX_TRANSLATE_MAX_TOKENS = 8_192;

export type TranslateModelResult<TModel extends SubagentModelDescriptor> =
  | { readonly ok: true; readonly model: TModel; readonly source: "configured" | "session" }
  | { readonly ok: false; readonly error: string; readonly configured: boolean };

export interface DoctorTranslateCheck {
  readonly status: "active" | "disabled" | "error";
  readonly ok: boolean;
  readonly primaryLang: string;
  readonly secondaryLang: string;
  readonly style: TranslateStyle;
  readonly model?: string;
  readonly modelOk?: boolean;
  readonly modelError?: string;
  readonly error?: string;
  readonly fromConfigError?: boolean;
}

export function resolveTranslateModel<TModel extends SubagentModelDescriptor>(args: {
  readonly configuredModelRef?: string;
  readonly sessionModel?: TModel;
  readonly registry: { getAll(): ReadonlyArray<TModel>; hasConfiguredAuth(model: TModel): boolean } | undefined;
  readonly routingRoutes?: readonly RouteDefinitionConfig[];
}): TranslateModelResult<TModel> {
  const configuredRef = args.configuredModelRef?.trim();
  if (configuredRef) {
    const resolved = resolveSubagentModel(configuredRef, args.registry);
    if (!resolved.ok) {
      return {
        ok: false,
        configured: true,
        error: resolved.error.replace(/\bsubagent model\b/gi, "translate.model"),
      };
    }
    return { ok: true, model: resolved.model, source: "configured" };
  }
  if (!args.sessionModel) {
    return {
      ok: false,
      configured: false,
      error: "No active session model available for translation. Select a model via /model or configure translate.model via /tr model.",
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

export function buildTranslateStreamOptions(
  model: { readonly reasoning?: boolean },
  sourceChars: number,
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
    MIN_TRANSLATE_MAX_TOKENS,
    Math.min(MAX_TRANSLATE_MAX_TOKENS, Math.ceil(sourceChars * 2.5) + 256),
  );
  return {
    maxRetries: 0,
    signal,
    cacheRetention: "none",
    disableContinuation: true,
    maxTokens: budget,
  };
}

export function evaluateTranslateDoctorCheck<TModel extends SubagentModelDescriptor>(args: {
  readonly config: TranslateConfig;
  readonly configErrors: readonly string[];
  readonly registry?: { getAll(): ReadonlyArray<TModel>; hasConfiguredAuth(model: TModel): boolean };
}): DoctorTranslateCheck {
  const { config, configErrors, registry } = args;
  const base = {
    primaryLang: config.primaryLang,
    secondaryLang: config.secondaryLang,
    style: config.style,
    ...(config.model ? { model: config.model } : {}),
  };

  const translateErrors = extractTranslateConfigErrors(configErrors);
  if (translateErrors.length > 0) {
    return {
      ...base,
      status: "error",
      ok: false,
      error: translateErrors[0]!.replace(/^\[translate\]\s*/i, ""),
      fromConfigError: true,
    };
  }

  if (!config.enabled) {
    return { ...base, status: "disabled", ok: true };
  }

  if (config.model && registry) {
    const resolved = resolveTranslateModel({
      configuredModelRef: config.model,
      sessionModel: undefined,
      registry,
    });
    if (!resolved.ok) {
      return {
        ...base,
        status: "error",
        ok: false,
        modelOk: false,
        modelError: resolved.error,
        error: resolved.error,
      };
    }
    return { ...base, status: "active", ok: true, modelOk: true };
  }

  return { ...base, status: "active", ok: true };
}
