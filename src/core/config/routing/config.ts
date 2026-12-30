import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type RouteClassifierConfig, type RouteConsumerTier, type RouteDefinitionConfig,
  type RoutePinMode, type RouteTierConfig, type RouteTierName, type RoutingConfig,
  type SubagentCapability, type SubagentEffort, type TeamSubagentRole, VALID_SUBAGENT_EFFORTS,
} from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

export type {
  RouteClassifierConfig, RouteConsumerTier, RouteDefinitionConfig,
  RoutePinMode, RouteTierConfig, RouteTierName, RoutingConfig,
};

export const VIRTUAL_MODEL_API = "pi-virtual" as const;
export const VIRTUAL_ROUTE_PROVIDER = "tea" as const;
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 3_000;
export const MIN_CLASSIFIER_TIMEOUT_MS = 500;
export const MAX_CLASSIFIER_TIMEOUT_MS = 15_000;
export const MIN_STICKY_PRIMARY_TOKENS = 4_000;
export const MAX_STICKY_PRIMARY_TOKENS = 200_000;
export const SAFE_ROUTE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

const VALID_EFFORT_SET = new Set<SubagentEffort>(VALID_SUBAGENT_EFFORTS);

export interface RoutingDoctorTarget { routeId: string; role: string; model: string; }
export interface VirtualModelLike { api?: unknown; provider?: unknown; id?: unknown; }

export interface RoutingModelDescriptor {
  provider: string;
  id: string;
  api?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>>;
}

export interface RoutingModelRegistryLike<TModel extends RoutingModelDescriptor = RoutingModelDescriptor> {
  getAll(): ReadonlyArray<TModel>;
  hasConfiguredAuth(model: TModel): boolean;
}

export type UnwrappedRouteTarget<TModel extends RoutingModelDescriptor = RoutingModelDescriptor> =
  | { ok: true; model: TModel; thinkingLevel?: SubagentEffort; routeId: string; tier: RouteConsumerTier }
  | { ok: false; error: string };

export interface VirtualRouteFooterInfo {
  routeId: string;
  physicalModelId?: string;
  physicalProvider?: string;
  thinkingLevel?: SubagentEffort;
  pin?: RoutePinMode;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isVirtualModelLike(model: unknown): boolean {
  if (typeof model !== "object" || model === null) return false;
  const api = (model as VirtualModelLike).api;
  return typeof api === "string" && api === VIRTUAL_MODEL_API;
}

export function isTeaVirtualRouteModel(model: unknown): boolean {
  if (!isVirtualModelLike(model)) return false;
  const rec = model as VirtualModelLike;
  return rec.provider === VIRTUAL_ROUTE_PROVIDER && typeof rec.id === "string" && rec.id.trim().length > 0;
}

export function createEmptyRoutingConfig(): RoutingConfig {
  return { routes: [] };
}

function parseRouteTier(raw: unknown, fieldPath: string, layerName: string, errors: string[]): RouteTierConfig | null {
  if (!isRecord(raw) || typeof raw.model !== "string" || raw.model.trim().length === 0) {
    errors.push(`Invalid ${fieldPath}.model in ${layerName} layer: must be a non-empty string.`);
    return null;
  }
  const model = raw.model.trim();
  if (raw.effort === undefined) return { model };
  if (typeof raw.effort !== "string" || !VALID_EFFORT_SET.has(raw.effort as SubagentEffort)) {
    errors.push(`Invalid effort "${String(raw.effort)}" on ${fieldPath}.effort in ${layerName} layer.`);
    return null;
  }
  return { model, effort: raw.effort as SubagentEffort };
}

function parseOptionalStringArray(raw: unknown, fieldPath: string, layerName: string, errors: string[]): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`Invalid ${fieldPath} in ${layerName} layer: expected an array of non-empty strings.`);
    return null;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      errors.push(`Invalid ${fieldPath} entry in ${layerName} layer: expected non-empty strings.`);
      return null;
    }
    out.push(item.trim());
  }
  return out;
}

function parseRouteClassifier(
  raw: unknown, routeId: string, layerName: string, warnings: string[], errors: string[],
): { ok: true; value?: RouteClassifierConfig } | { ok: false } {
  if (raw === undefined) return { ok: true };
  const fieldPath = `routing.routes["${routeId}"].classifier`;
  if (!isRecord(raw) || typeof raw.model !== "string" || raw.model.trim().length === 0) {
    errors.push(`Invalid ${fieldPath}.model in ${layerName} layer: must be a non-empty string.`);
    return { ok: false };
  }
  const model = raw.model.trim();
  if (raw.timeoutMs === undefined) return { ok: true, value: { model, timeoutMs: DEFAULT_CLASSIFIER_TIMEOUT_MS } };
  if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
    errors.push(`Invalid ${fieldPath}.timeoutMs "${String(raw.timeoutMs)}" in ${layerName} layer: must be a positive finite number.`);
    return { ok: false };
  }
  let timeoutMs = Math.round(raw.timeoutMs);
  if (raw.timeoutMs < MIN_CLASSIFIER_TIMEOUT_MS) {
    timeoutMs = MIN_CLASSIFIER_TIMEOUT_MS;
    warnings.push(`Clamped ${fieldPath}.timeoutMs (${raw.timeoutMs}ms) to ${MIN_CLASSIFIER_TIMEOUT_MS}ms in ${layerName} layer.`);
  } else if (raw.timeoutMs > MAX_CLASSIFIER_TIMEOUT_MS) {
    timeoutMs = MAX_CLASSIFIER_TIMEOUT_MS;
    warnings.push(`Clamped ${fieldPath}.timeoutMs (${raw.timeoutMs}ms) to ${MAX_CLASSIFIER_TIMEOUT_MS}ms in ${layerName} layer.`);
  }
  return { ok: true, value: { model, timeoutMs } };
}

function parseRouteId(entry: Record<string, unknown>, index: number, layerName: string, errors: string[]): string | null {
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id || !SAFE_ROUTE_ID_RE.test(id) || id.includes("..")) {
    errors.push(`Invalid routing.routes[${index}].id "${String(entry.id ?? "")}" in ${layerName} layer.`);
    return null;
  }
  return id;
}

function parseStickyPrimaryTokens(
  raw: unknown,
  routeId: string,
  layerName: string,
  warnings: string[],
  errors: string[],
): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true };
  const fieldPath = `routing.routes["${routeId}"].stickyPrimaryTokens`;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    errors.push(`Invalid ${fieldPath} "${String(raw)}" in ${layerName} layer: expected 0 (off) or a positive number.`);
    return { ok: false };
  }
  const rounded = Math.round(raw);
  if (rounded === 0) return { ok: true, value: 0 };
  if (rounded < MIN_STICKY_PRIMARY_TOKENS) {
    warnings.push(`Clamped ${fieldPath} (${raw}) to ${MIN_STICKY_PRIMARY_TOKENS} in ${layerName} layer.`);
    return { ok: true, value: MIN_STICKY_PRIMARY_TOKENS };
  }
  if (rounded > MAX_STICKY_PRIMARY_TOKENS) {
    warnings.push(`Clamped ${fieldPath} (${raw}) to ${MAX_STICKY_PRIMARY_TOKENS} in ${layerName} layer.`);
    return { ok: true, value: MAX_STICKY_PRIMARY_TOKENS };
  }
  return { ok: true, value: rounded };
}

function parseRouteOptionals(
  entry: Record<string, unknown>, id: string, layerName: string, warnings: string[], errors: string[],
): Pick<RouteDefinitionConfig, "fallback" | "primarySkills" | "primaryPatterns" | "classifier" | "stickyPrimaryTokens"> | null {
  const prefix = `routing.routes["${id}"]`;
  const fallback = parseOptionalStringArray(entry.fallback, `${prefix}.fallback`, layerName, errors);
  const primarySkills = parseOptionalStringArray(entry.primarySkills, `${prefix}.primarySkills`, layerName, errors);
  const primaryPatterns = parseOptionalStringArray(entry.primaryPatterns, `${prefix}.primaryPatterns`, layerName, errors);
  const classifier = parseRouteClassifier(entry.classifier, id, layerName, warnings, errors);
  const sticky = parseStickyPrimaryTokens(entry.stickyPrimaryTokens, id, layerName, warnings, errors);
  if (!fallback || !primarySkills || !primaryPatterns || !classifier.ok || !sticky.ok) return null;
  return {
    fallback,
    primarySkills,
    primaryPatterns,
    ...(classifier.value ? { classifier: classifier.value } : {}),
    ...(sticky.value !== undefined ? { stickyPrimaryTokens: sticky.value } : {}),
  };
}

function parseRouteDefinition(
  entry: unknown, index: number, layerName: string, warnings: string[], errors: string[],
): RouteDefinitionConfig | null {
  if (!isRecord(entry)) {
    errors.push(`Invalid routing.routes[${index}] in ${layerName} layer: expected an object.`);
    return null;
  }
  const id = parseRouteId(entry, index, layerName, errors);
  if (!id) return null;
  const name = typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name.trim() : id;
  const prefix = `routing.routes["${id}"]`;
  const hasEconomy = entry.economy !== undefined && entry.economy !== null;
  const economy = hasEconomy ? parseRouteTier(entry.economy, `${prefix}.economy`, layerName, errors) : undefined;
  const primary = parseRouteTier(entry.primary, `${prefix}.primary`, layerName, errors);
  const optionals = parseRouteOptionals(entry, id, layerName, warnings, errors);
  if ((hasEconomy && !economy) || !primary || !optionals) return null;
  return { id, name, ...(economy ? { economy } : {}), primary, ...optionals };
}

export function mergeRoutingConfig(
  target: RoutingConfig, raw: unknown, layerName: string, warnings: string[], errors: string[],
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) { errors.push(`Invalid routing config in ${layerName} layer: expected an object.`); return; }
  if (raw.routes === undefined) return;
  if (!Array.isArray(raw.routes)) { errors.push(`Invalid routing.routes in ${layerName} layer: expected an array.`); return; }
  for (let i = 0; i < raw.routes.length; i += 1) {
    const parsed = parseRouteDefinition(raw.routes[i], i, layerName, warnings, errors);
    if (!parsed) continue;
    const existingIdx = target.routes.findIndex((r) => r.id === parsed.id);
    if (existingIdx >= 0) target.routes[existingIdx] = parsed;
    else target.routes.push(parsed);
  }
}

function readOptionalConfigJson(filePath: string, warnings: string[], errors: string[]): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isRecord(parsed)) {
      const msg = `Ignoring non-object config file: ${filePath}`;
      warnings.push(msg);
      errors.push(msg);
      return null;
    }
    return parsed;
  } catch (err) {
    const msg = `Failed to parse config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
    warnings.push(msg);
    errors.push(msg);
    return null;
  }
}

export function resolveGlobalRoutingConfig(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): { routing: RoutingConfig; warnings: string[]; errors: string[] } {
  const routing = createEmptyRoutingConfig();
  const warnings: string[] = [];
  const errors: string[] = [];

  const sharedPath = env.TEA_CONFIG?.trim() ? resolve(env.TEA_CONFIG.trim()) : join(teaHome, "tea.config.json");
  const sharedRaw = readOptionalConfigJson(sharedPath, warnings, errors);
  if (sharedRaw) mergeRoutingConfig(routing, sharedRaw.routing, "shared", warnings, errors);

  const localPath = join(teaHome, "tea.local.json");
  const localRaw = readOptionalConfigJson(localPath, warnings, errors);
  if (localRaw) mergeRoutingConfig(routing, localRaw.routing, "local", warnings, errors);

  return { routing, warnings, errors };
}

export function collectRoutingDoctorTargets(routing: RoutingConfig): RoutingDoctorTarget[] {
  const targets: RoutingDoctorTarget[] = [];
  for (const route of routing.routes) {
    if (route.economy) {
      targets.push({ routeId: route.id, role: "economy", model: route.economy.model });
    }
    targets.push({ routeId: route.id, role: "primary", model: route.primary.model });
    for (let i = 0; i < route.fallback.length; i += 1) {
      targets.push({ routeId: route.id, role: `fallback[${i}]`, model: route.fallback[i]! });
    }
    if (route.classifier) {
      targets.push({ routeId: route.id, role: "classifier", model: route.classifier.model });
    }
  }
  return targets;
}

function findLongestProviderPrefix<TModel extends RoutingModelDescriptor>(
  lowerRef: string, allModels: ReadonlyArray<TModel>,
): string | undefined {
  let bestProvider: string | undefined;
  for (const model of allModels) {
    const lowerProvider = model.provider.toLowerCase();
    if (lowerRef.startsWith(`${lowerProvider}/`) && (!bestProvider || lowerProvider.length > bestProvider.length)) {
      bestProvider = model.provider;
    }
  }
  return bestProvider;
}

function matchBareModelId<TModel extends RoutingModelDescriptor>(
  trimmed: string, lowerRef: string, allModels: ReadonlyArray<TModel>, registry: RoutingModelRegistryLike<TModel>, label: string,
): { ok: true; model: TModel } | { ok: false; error: string } {
  const candidates = allModels.filter((m) => m.id.toLowerCase() === lowerRef);
  if (candidates.length === 1) return { ok: true, model: candidates[0]! };
  if (candidates.length === 0) {
    return { ok: false, error: `${label} model "${trimmed}" was not found in model registry. Specify "<provider>/<modelId>" from your configured models.` };
  }
  const authed = candidates.filter((m) => registry.hasConfiguredAuth(m));
  if (authed.length === 1) return { ok: true, model: authed[0]! };
  if (authed.length > 1) {
    const providers = authed.map((m) => `${m.provider}/${m.id}`).join(", ");
    return { ok: false, error: `${label} model "${trimmed}" is ambiguous across authenticated providers (${providers}). Specify "<provider>/<modelId>".` };
  }
  const providers = candidates.map((m) => m.provider).join(", ");
  return { ok: false, error: `${label} model "${trimmed}" has no configured authentication (matching providers: ${providers}).` };
}

function matchModelByRef<TModel extends RoutingModelDescriptor>(
  trimmed: string, registry: RoutingModelRegistryLike<TModel>, label: string,
): { ok: true; model: TModel } | { ok: false; error: string } {
  const allModels = registry.getAll();
  const lowerRef = trimmed.toLowerCase();
  const providerPrefix = findLongestProviderPrefix(lowerRef, allModels);
  if (!providerPrefix) return matchBareModelId(trimmed, lowerRef, allModels, registry, label);
  const lowerId = trimmed.slice(providerPrefix.length + 1).toLowerCase();
  const lowerProvider = providerPrefix.toLowerCase();
  const matched = allModels.find((m) => m.provider.toLowerCase() === lowerProvider && m.id.toLowerCase() === lowerId);
  if (matched) return { ok: true, model: matched };
  return { ok: false, error: `${label} model "${trimmed}" was not found in model registry. Specify "<provider>/<modelId>" from your configured models.` };
}

export function resolvePhysicalRouteModel<TModel extends RoutingModelDescriptor>(
  modelRef: string,
  registry: RoutingModelRegistryLike<TModel> | undefined,
  label = "Route target",
): { ok: true; model: TModel } | { ok: false; error: string } {
  const trimmed = modelRef.trim();
  if (!trimmed) return { ok: false, error: `${label} model reference is empty.` };
  if (!registry) return { ok: false, error: `Cannot resolve ${label} model "${trimmed}": model registry is unavailable.` };
  const match = matchModelByRef(trimmed, registry, label);
  if (!match.ok) return match;
  if (isVirtualModelLike(match.model)) {
    return { ok: false, error: `${label} model "${match.model.provider}/${match.model.id}" is a virtual model; specify a physical model.` };
  }
  if (!registry.hasConfiguredAuth(match.model)) {
    return { ok: false, error: `${label} model "${match.model.provider}/${match.model.id}" has no configured authentication for provider "${match.model.provider}".` };
  }
  return { ok: true, model: match.model };
}

export function resolveRouteConsumerTierForSubagent(
  capability: SubagentCapability,
  teamRole?: TeamSubagentRole,
): RouteConsumerTier {
  if (teamRole) return "primary";
  return capability === "readonly" || capability === "readonly-shell" ? "economy" : "primary";
}

export function unwrapVirtualRouteTarget<TModel extends RoutingModelDescriptor>(args: {
  sessionModel: unknown;
  routes: readonly RouteDefinitionConfig[];
  consumerTier: RouteConsumerTier;
  registry: RoutingModelRegistryLike<TModel> | undefined;
}): UnwrappedRouteTarget<TModel> {
  if (!isTeaVirtualRouteModel(args.sessionModel)) {
    if (isVirtualModelLike(args.sessionModel)) {
      const rec = args.sessionModel as VirtualModelLike;
      const ref = `${String(rec.provider ?? "unknown")}/${String(rec.id ?? "unknown")}`;
      return { ok: false, error: `Virtual model "${ref}" is not a Tea virtual route and cannot be unwrapped to a physical model.` };
    }
    return { ok: false, error: "Session model is not a Tea virtual route model." };
  }
  const routeId = (args.sessionModel as { id: string }).id.trim();
  const route = args.routes.find((r) => r.id === routeId);
  if (!route) return { ok: false, error: `Virtual route "${VIRTUAL_ROUTE_PROVIDER}/${routeId}" is not configured in routing.routes.` };
  const effectiveTier: RouteConsumerTier = args.consumerTier === "economy" && route.economy ? "economy" : "primary";
  const tierConfig = effectiveTier === "economy" ? route.economy! : route.primary;
  const resolved = resolvePhysicalRouteModel(tierConfig.model, args.registry, `Route "${route.id}" ${effectiveTier}`);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    model: resolved.model,
    ...(tierConfig.effort !== undefined ? { thinkingLevel: tierConfig.effort } : {}),
    routeId: route.id,
    tier: effectiveTier,
  };
}

function resolveFooterLevelColor(level: string): "warning" | "dim" | "muted" {
  if (level === "high" || level === "xhigh" || level === "max") return "warning";
  return level === "off" ? "dim" : "muted";
}

export function formatFooterPinBadge(
  pin: RoutePinMode | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  theme: { fg(color: any, text: string): string },
): string {
  if (pin === "primary") return ` ${theme.fg("warning", "[pin:pri]")}`;
  if (pin === "economy") return ` ${theme.fg("warning", "[pin:eco]")}`;
  return "";
}

export function formatVirtualRouteFooterModel(
  info: VirtualRouteFooterInfo,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  theme: { fg(color: any, text: string): string },
): string {
  const safeRouteId = sanitizeTerminalInlineText(info.routeId) || "route";
  const safeModelId = info.physicalModelId ? sanitizeTerminalInlineText(info.physicalModelId) : "";
  const safeLevel = info.thinkingLevel ? sanitizeTerminalInlineText(info.thinkingLevel) : "";
  const pinBadge = formatFooterPinBadge(info.pin, theme);
  if (!safeModelId) return `${theme.fg("accent", safeRouteId)}${pinBadge}`;

  let out = `${theme.fg("accent", safeRouteId)}${theme.fg("dim", " → ")}${theme.fg("accent", safeModelId)}`;
  if (safeLevel) out += `${theme.fg("dim", " · ")}${theme.fg(resolveFooterLevelColor(safeLevel), safeLevel)}`;
  return `${out}${pinBadge}`;
}
