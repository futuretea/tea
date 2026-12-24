import {
  type AdvisorConfig,
  type RouteDefinitionConfig,
  type SubagentEffort,
  VALID_SUBAGENT_EFFORTS,
} from "../../config-schema.js";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";
import {
  type RoutingModelDescriptor,
  type RoutingModelRegistryLike,
  isVirtualModelLike,
  resolvePhysicalRouteModel,
  unwrapVirtualRouteTarget,
} from "../routing/config.js";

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

const VALID_EFFORT_SET = new Set<SubagentEffort>(VALID_SUBAGENT_EFFORTS);

export type AdvisorConfigTarget = "shared" | "local";

export interface AdvisorConfigUpdate {
  readonly enabled?: boolean;
  readonly model?: string | null;
  readonly effort?: SubagentEffort | null;
  readonly summaryModel?: string | null;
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

export interface AdvisorDoctorTarget {
  readonly role: "model" | "summaryModel";
  readonly model: string;
}

export interface AdvisorModelDescriptor extends RoutingModelDescriptor {
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

export type AdvisorSummaryModelResolution<TModel extends AdvisorModelDescriptor> =
  | { readonly ok: true; readonly model: TModel; readonly source: "configured" | "route-economy" | "session" }
  | { readonly ok: false; readonly configured: boolean; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultAdvisorConfig(): AdvisorConfig {
  return {
    enabled: false,
    maxContextChars: DEFAULT_ADVISOR_MAX_CONTEXT_CHARS,
    maxCallsPerTurn: DEFAULT_ADVISOR_MAX_CALLS_PER_TURN,
  };
}

function mergeNullableStringField(
  raw: unknown,
  fieldPath: string,
  layer: "shared" | "local",
  errors: string[],
  apply: (value: string | undefined) => void,
): void {
  if (raw === undefined) return;
  if (raw === null) {
    apply(undefined);
    return;
  }
  if (typeof raw !== "string") {
    errors.push(`Invalid ${fieldPath} in ${layer} layer: expected a string or null.`);
    return;
  }
  const trimmed = raw.trim();
  apply(trimmed || undefined);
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

  mergeNullableStringField(raw.model, "advisor.model", layer, errors, (v) => {
    if (v === undefined) delete target.model;
    else target.model = v;
  });

  mergeNullableStringField(raw.summaryModel, "advisor.summaryModel", layer, errors, (v) => {
    if (v === undefined) delete target.summaryModel;
    else target.summaryModel = v;
  });

  if (raw.effort !== undefined) {
    if (raw.effort === null) {
      delete target.effort;
    } else if (typeof raw.effort === "string" && VALID_EFFORT_SET.has(raw.effort as SubagentEffort)) {
      target.effort = raw.effort as SubagentEffort;
    } else {
      errors.push(`Invalid advisor.effort "${String(raw.effort)}" in ${layer} layer.`);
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

export function resolveAdvisorSummaryModel<TModel extends AdvisorModelDescriptor>(args: {
  readonly configuredSummaryModel?: string;
  readonly sessionModel?: TModel;
  readonly routes?: readonly RouteDefinitionConfig[];
  readonly registry: RoutingModelRegistryLike<TModel> | undefined;
}): AdvisorSummaryModelResolution<TModel> {
  const configuredRef = args.configuredSummaryModel?.trim();
  if (configuredRef) {
    const resolved = resolveAdvisorModel(configuredRef, args.registry, "Advisor summaryModel");
    if (!resolved.ok) return { ok: false, configured: true, error: resolved.error };
    return { ok: true, model: resolved.model, source: "configured" };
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

export function collectAdvisorDoctorTargets(advisor: AdvisorConfig): AdvisorDoctorTarget[] {
  const targets: AdvisorDoctorTarget[] = [];
  if (advisor.enabled) {
    targets.push({ role: "model", model: advisor.model?.trim() ?? "" });
  } else if (advisor.model?.trim()) {
    targets.push({ role: "model", model: advisor.model.trim() });
  }
  if (advisor.summaryModel?.trim()) {
    targets.push({ role: "summaryModel", model: advisor.summaryModel.trim() });
  }
  return targets;
}

function applyNullableFieldPatch(
  existing: Record<string, unknown>,
  key: string,
  value: string | null | undefined,
  target: AdvisorConfigTarget,
): void {
  if (value === undefined) return;
  if (value === null) {
    if (target === "local") existing[key] = null;
    else delete existing[key];
    return;
  }
  const trimmed = value.trim();
  if (trimmed) {
    existing[key] = trimmed;
  } else if (target === "local") {
    existing[key] = null;
  } else {
    delete existing[key];
  }
}

function applyAdvisorPatch(
  root: Record<string, unknown>,
  target: AdvisorConfigTarget,
  update: AdvisorConfigUpdate,
): void {
  const existing = isRecord(root.advisor) ? { ...root.advisor } : {};
  if (typeof update.enabled === "boolean") existing.enabled = update.enabled;
  applyNullableFieldPatch(existing, "model", update.model, target);
  applyNullableFieldPatch(existing, "effort", update.effort, target);
  applyNullableFieldPatch(existing, "summaryModel", update.summaryModel, target);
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
      applyAdvisorPatch(next, target, update);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}
