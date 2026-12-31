import {
  type AdvisorConfig,
  type RouteDefinitionConfig,
  type SubagentEffort,
  type TeamConfig,
} from "../../config-schema.js";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";
import {
  type RoutingModelDescriptor,
  type RoutingModelRegistryLike,
  isVirtualModelLike,
  resolvePhysicalRouteModel,
  unwrapVirtualRouteTarget,
} from "../routing/config.js";
import { type ResolvedTeamTarget, resolveTeamTargetModel } from "../routing/team-resolver.js";

export type { AdvisorConfig };

export const DEFAULT_ADVISOR_MAX_CONTEXT_CHARS = 48_000;
export const MIN_ADVISOR_MAX_CONTEXT_CHARS = 4_000;
export const MAX_ADVISOR_MAX_CONTEXT_CHARS = 200_000;

export const DEFAULT_ADVISOR_MAX_CALLS_PER_TURN = 2;
export const MIN_ADVISOR_MAX_CALLS_PER_TURN = 1;
export const MAX_ADVISOR_MAX_CALLS_PER_TURN = 5;

export const DEFAULT_ADVISOR_TIMEOUT_MS = 90_000;
export const DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS = 1_600;
export const DEFAULT_SUMMARY_TIMEOUT_MS = 15_000;
export const DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS = 900;

export type AdvisorConfigTarget = "shared" | "local";

export interface AdvisorConfigUpdate {
  readonly enabled?: boolean;
  readonly maxContextChars?: number;
  readonly maxCallsPerTurn?: number;
}

export interface PersistAdvisorConfigResult {
  readonly ok: true;
  readonly target: AdvisorConfigTarget;
  readonly configPath: string;
}

export interface PersistAdvisorConfigError {
  readonly ok: false;
  readonly target: AdvisorConfigTarget;
  readonly configPath: string;
  readonly error: string;
}

export interface AdvisorModelDescriptor extends RoutingModelDescriptor {
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

export type AdvisorSummaryModelResolution<TModel extends AdvisorModelDescriptor> =
  | { readonly ok: true; readonly model: TModel; readonly source: "team-fast" | "route-economy" | "session" }
  | { readonly ok: false; readonly configured: boolean; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultAdvisorConfig(): AdvisorConfig {
  return {
    enabled: true,
    maxContextChars: DEFAULT_ADVISOR_MAX_CONTEXT_CHARS,
    maxCallsPerTurn: DEFAULT_ADVISOR_MAX_CALLS_PER_TURN,
  };
}

function mergeClampedIntegerField(args: {
  raw: unknown;
  fieldPath: string;
  layer: "shared" | "local";
  min: number;
  max: number;
  warnings: string[];
  errors: string[];
  apply: (value: number) => void;
}): void {
  const { raw, fieldPath, layer, min, max, warnings, errors, apply } = args;
  if (raw === undefined) return;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    errors.push(`Invalid ${fieldPath} "${String(raw)}" in ${layer} layer: expected a positive finite number.`);
    return;
  }
  let value = Math.round(raw);
  if (value < min) {
    warnings.push(`Clamped ${fieldPath} from ${raw} to minimum ${min} in ${layer} layer.`);
    value = min;
  } else if (value > max) {
    warnings.push(`Clamped ${fieldPath} from ${raw} to maximum ${max} in ${layer} layer.`);
    value = max;
  }
  apply(value);
}

export function mergeAdvisorConfig(
  target: AdvisorConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    errors.push(`Invalid advisor config in ${layer} layer: expected an object.`);
    return;
  }

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      errors.push(`Invalid advisor.enabled in ${layer} layer: expected a boolean.`);
    } else {
      target.enabled = raw.enabled;
    }
  }

  mergeClampedIntegerField({
    raw: raw.maxContextChars,
    fieldPath: "advisor.maxContextChars",
    layer,
    min: MIN_ADVISOR_MAX_CONTEXT_CHARS,
    max: MAX_ADVISOR_MAX_CONTEXT_CHARS,
    warnings,
    errors,
    apply: (v) => {
      target.maxContextChars = v;
    },
  });

  mergeClampedIntegerField({
    raw: raw.maxCallsPerTurn,
    fieldPath: "advisor.maxCallsPerTurn",
    layer,
    min: MIN_ADVISOR_MAX_CALLS_PER_TURN,
    max: MAX_ADVISOR_MAX_CALLS_PER_TURN,
    warnings,
    errors,
    apply: (v) => {
      target.maxCallsPerTurn = v;
    },
  });
}

export function resolveAdvisorModel<TModel extends AdvisorModelDescriptor>(
  modelRef: string,
  registry: RoutingModelRegistryLike<TModel> | undefined,
  label = "Advisor",
): { ok: true; model: TModel } | { ok: false; error: string } {
  return resolvePhysicalRouteModel(modelRef, registry, label);
}

export function resolveAdvisorTarget<TModel extends AdvisorModelDescriptor>(args: {
  readonly modelRef: string;
  readonly effort?: SubagentEffort;
  readonly routes?: readonly RouteDefinitionConfig[];
  readonly registry: RoutingModelRegistryLike<TModel> | undefined;
  readonly label?: string;
}): ResolvedTeamTarget<TModel> {
  return resolveTeamTargetModel({
    modelRef: args.modelRef,
    effort: args.effort,
    role: "advisor",
    routes: args.routes ?? [],
    registry: args.registry,
    allowVirtualTeaRoute: true,
    label: args.label ?? "Advisor",
  });
}

export function resolveAdvisorSummaryModel<TModel extends AdvisorModelDescriptor>(args: {
  readonly teamFastModelRef?: string;
  readonly sessionModel?: TModel;
  readonly routes?: readonly RouteDefinitionConfig[];
  readonly registry: RoutingModelRegistryLike<TModel> | undefined;
}): AdvisorSummaryModelResolution<TModel> {
  const fastRef = args.teamFastModelRef?.trim();
  if (fastRef) {
    const resolved = resolveTeamTargetModel({
      modelRef: fastRef,
      role: "fast",
      routes: args.routes ?? [],
      registry: args.registry,
      allowVirtualTeaRoute: true,
      label: "Team fast (advisor summary)",
    });
    if (!resolved.ok) return { ok: false, configured: true, error: resolved.error };
    const model = resolved.kind === "route" ? (resolved.economyModel ?? resolved.primaryModel) : resolved.model;
    return { ok: true, model, source: "team-fast" };
  }

  if (!args.sessionModel) {
    return { ok: false, configured: false, error: "No active session model available for advisor context summary." };
  }

  if (isVirtualModelLike(args.sessionModel)) {
    const unwrapped = unwrapVirtualRouteTarget({
      sessionModel: args.sessionModel,
      routes: args.routes ?? [],
      consumerTier: "economy",
      registry: args.registry,
    });
    if (!unwrapped.ok) return { ok: false, configured: false, error: unwrapped.error };
    return { ok: true, model: unwrapped.model, source: "route-economy" };
  }

  if (args.registry && !args.registry.hasConfiguredAuth(args.sessionModel)) {
    return {
      ok: false,
      configured: false,
      error: `Session model "${args.sessionModel.provider}/${args.sessionModel.id}" has no configured authentication for summary.`,
    };
  }
  return { ok: true, model: args.sessionModel, source: "session" };
}

export function hasConfiguredAdvisorOrFastTeamModel(team: TeamConfig): boolean {
  if (team.advisor?.model || team.fast?.model) return true;
  if (!team.profiles) return false;
  return Object.values(team.profiles).some((p) => Boolean(p.advisor?.model || p.fast?.model));
}

function applyAdvisorPatch(
  root: Record<string, unknown>,
  update: AdvisorConfigUpdate,
): void {
  const existing = isRecord(root.advisor) ? { ...root.advisor } : {};
  if (typeof update.enabled === "boolean") existing.enabled = update.enabled;
  if (typeof update.maxContextChars === "number" && Number.isFinite(update.maxContextChars)) {
    existing.maxContextChars = Math.max(
      MIN_ADVISOR_MAX_CONTEXT_CHARS,
      Math.min(MAX_ADVISOR_MAX_CONTEXT_CHARS, Math.round(update.maxContextChars)),
    );
  }
  if (typeof update.maxCallsPerTurn === "number" && Number.isFinite(update.maxCallsPerTurn)) {
    existing.maxCallsPerTurn = Math.max(
      MIN_ADVISOR_MAX_CALLS_PER_TURN,
      Math.min(MAX_ADVISOR_MAX_CALLS_PER_TURN, Math.round(update.maxCallsPerTurn)),
    );
  }

  if (Object.keys(existing).length === 0) {
    delete root.advisor;
  } else {
    root.advisor = existing;
  }
}

export async function persistAdvisorConfig(
  configPath: string,
  target: AdvisorConfigTarget,
  update: AdvisorConfigUpdate,
): Promise<PersistAdvisorConfigResult | PersistAdvisorConfigError> {
  const res = await updateJsonObjectFileLocked({
    filePath: configPath,
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyAdvisorPatch(next, update);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}
