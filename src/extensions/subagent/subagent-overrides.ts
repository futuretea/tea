import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type DiscoveredAgentCard,
  type SubagentModelDescriptor,
  type SubagentModelRegistryLike,
  resolveSubagentModel,
} from "../../core/agent-cards.js";
import {
  type SubagentCapability,
  type SubagentEffort,
  type TeamSlotsConfig,
  type TeamSubagentRole,
  VALID_SUBAGENT_EFFORTS,
} from "../../core/config-schema.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelRegistryLike,
  isTeaVirtualRouteModel,
  isVirtualModelLike,
  resolvePhysicalRouteModel,
  resolveRouteConsumerTierForSubagent,
  unwrapVirtualRouteTarget,
} from "../../core/config/routing/config.js";
import {
  type RouteModelHealthTracker,
  selectHealthAwareUnwrappedTarget,
} from "../../core/config/routing/health.js";
import { resolveInheritedTeamSlot, resolveTeamTargetModel } from "../../core/config/routing/team-resolver.js";
import { inferTeamSubagentRole, isReviewTeamRole } from "../../core/config/routing/team-roles.js";
import type { SubagentEffortPolicy, SubagentRequest, SubagentResult } from "../../core/subagent-policy.js";
import { getRouterHealthTracker } from "../router/index.js";
import { findLatestBranchCustomEntryData, readSessionReadonlyMode } from "../session/branch-state.js";

export { readSessionReadonlyMode };

export const SUBAGENT_OVERRIDES_ENTRY_TYPE = "tea-subagent-overrides";
export const SUBAGENT_OVERRIDES_STATUS_KEY = "tea-subagent-overrides";

const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);
const FORBIDDEN_ROLE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isForbiddenRoleKey(role: string): boolean {
  return FORBIDDEN_ROLE_KEYS.has(role);
}

export interface SubagentRoleSessionOverride {
  model?: string;
  effort?: SubagentEffort;
}

export interface SubagentSessionOverrides {
  defaultModel?: string;
  defaultEffort?: SubagentEffort;
  profiles: Record<string, SubagentRoleSessionOverride>;
}

export interface SubagentAutocompleteItem {
  value: string;
  label: string;
  description?: string;
}

export interface SubagentCompletionCache {
  roles: string[];
  models: string[];
}

export function createEmptySessionOverrides(): SubagentSessionOverrides {
  return { profiles: {} };
}

export function createCompletionCache(): SubagentCompletionCache {
  return { roles: [], models: [] };
}

export function normalizeEffortInput(raw: unknown): SubagentEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const lowered = raw.trim().toLowerCase();
  return VALID_EFFORT_SET.has(lowered) ? (lowered as SubagentEffort) : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeRoleOverrideEntry(raw: unknown): SubagentRoleSessionOverride | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const model = readNonEmptyString(raw.model);
  const effort = normalizeEffortInput(raw.effort);
  if (!model && !effort) return undefined;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

function sanitizeOverridesData(raw: unknown): SubagentSessionOverrides {
  const out = createEmptySessionOverrides();
  if (!isPlainRecord(raw)) return out;
  const defaultModel = readNonEmptyString(raw.defaultModel);
  if (defaultModel) out.defaultModel = defaultModel;
  const defaultEffort = normalizeEffortInput(raw.defaultEffort);
  if (defaultEffort) out.defaultEffort = defaultEffort;

  if (!isPlainRecord(raw.profiles)) return out;
  for (const [role, value] of Object.entries(raw.profiles)) {
    if (!role || FORBIDDEN_ROLE_KEYS.has(role)) continue;
    const entry = sanitizeRoleOverrideEntry(value);
    if (entry) out.profiles[role] = entry;
  }
  return out;
}

export function readSessionSubagentOverrides(ctx: ExtensionContext): SubagentSessionOverrides {
  const data = findLatestBranchCustomEntryData<unknown>(ctx, [SUBAGENT_OVERRIDES_ENTRY_TYPE]);
  return data === undefined ? createEmptySessionOverrides() : sanitizeOverridesData(data);
}

export function cloneSessionOverrides(source: SubagentSessionOverrides): SubagentSessionOverrides {
  const profiles: Record<string, SubagentRoleSessionOverride> = {};
  for (const [role, entry] of Object.entries(source.profiles)) {
    profiles[role] = { ...entry };
  }
  return {
    ...(source.defaultModel ? { defaultModel: source.defaultModel } : {}),
    ...(source.defaultEffort ? { defaultEffort: source.defaultEffort } : {}),
    profiles,
  };
}

export function pruneEmptyRoleOverride(overrides: SubagentSessionOverrides, role: string): void {
  const entry = Object.hasOwn(overrides.profiles, role) ? overrides.profiles[role] : undefined;
  if (entry && !entry.model && !entry.effort) {
    delete overrides.profiles[role];
  }
}

function shortModelLabel(modelRef: string): string {
  const idx = modelRef.indexOf("/");
  return idx >= 0 && idx < modelRef.length - 1 ? modelRef.slice(idx + 1) : modelRef;
}

export function formatSubagentOverridesStatusBadge(overrides: SubagentSessionOverrides): string | undefined {
  const parts: string[] = [];
  if (overrides.defaultModel && overrides.defaultEffort) {
    parts.push(`${shortModelLabel(overrides.defaultModel)} (${overrides.defaultEffort})`);
  } else if (overrides.defaultModel) {
    parts.push(shortModelLabel(overrides.defaultModel));
  } else if (overrides.defaultEffort) {
    parts.push(`effort=${overrides.defaultEffort}`);
  }

  const roleEntries = Object.entries(overrides.profiles).sort(([a], [b]) => a.localeCompare(b));
  if (roleEntries.length === 1 && roleEntries[0]) {
    const [role, entry] = roleEntries[0];
    const detail =
      entry.model && entry.effort
        ? `${shortModelLabel(entry.model)}/${entry.effort}`
        : entry.model
          ? shortModelLabel(entry.model)
          : `effort=${entry.effort}`;
    parts.push(`@${role}=${detail}`);
  } else if (roleEntries.length > 1) {
    parts.push(`+${roleEntries.length} roles`);
  }

  return parts.length > 0 ? `[subagent: ${parts.join(", ")}]` : undefined;
}

export function syncSubagentOverridesStatus(ctx: ExtensionContext, overrides: SubagentSessionOverrides): void {
  const uiWithStatus = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined;
  uiWithStatus?.setStatus?.(SUBAGENT_OVERRIDES_STATUS_KEY, formatSubagentOverridesStatusBadge(overrides));
}

export function persistSessionSubagentOverrides(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  next: SubagentSessionOverrides,
): void {
  const clean = sanitizeOverridesData(next);
  pi.appendEntry(SUBAGENT_OVERRIDES_ENTRY_TYPE, clean);
  syncSubagentOverridesStatus(ctx, clean);
}

export interface ResolvedSubagentModelSelection {
  readonly ok: true;
  readonly model: unknown;
  readonly thinkingLevel?: SubagentEffort;
  readonly routeBinding?: { readonly route: RouteDefinitionConfig; readonly noEconomy: boolean };
  readonly inferredTeamRole?: TeamSubagentRole;
}

function resolveInheritedParentSubagentModel(args: {
  ctx: ExtensionContext;
  routes: readonly RouteDefinitionConfig[];
  capability: SubagentCapability;
  inferredRole?: TeamSubagentRole;
  healthTracker?: RouteModelHealthTracker;
}): ResolvedSubagentModelSelection | { ok: false; error: string } {
  const { ctx, routes, capability, inferredRole, healthTracker } = args;
  if (!isVirtualModelLike(ctx.model)) {
    return { ok: true, model: ctx.model, ...(inferredRole ? { inferredTeamRole: inferredRole } : {}) };
  }
  const consumerTier = resolveRouteConsumerTierForSubagent(capability, inferredRole);
  const registry = ctx.modelRegistry as RoutingModelRegistryLike | undefined;
  const unwrapped = unwrapVirtualRouteTarget({
    sessionModel: ctx.model,
    routes,
    consumerTier,
    registry,
  });
  if (!unwrapped.ok) return { ok: false, error: unwrapped.error };
  const route = routes.find((r) => r.id === unwrapped.routeId);
  const redirected = route
    ? selectHealthAwareUnwrappedTarget({
        route,
        preferredTier: unwrapped.tier,
        preferredModel: unwrapped.model,
        preferredThinkingLevel: unwrapped.thinkingLevel,
        healthTracker,
        resolvePhysical: (modelRef, label) => resolvePhysicalRouteModel(modelRef, registry, label),
      })
    : undefined;
  const finalModel = redirected?.model ?? unwrapped.model;
  const finalThinking = redirected ? redirected.thinkingLevel : unwrapped.thinkingLevel;
  return {
    ok: true,
    model: finalModel,
    ...(finalThinking !== undefined ? { thinkingLevel: finalThinking } : {}),
    ...(inferredRole ? { inferredTeamRole: inferredRole } : {}),
  };
}

/**
 * Feeds health outcomes from unwrapped inherited-route subagents back into the parent
 * session's shared RouteModelHealthTracker without double-counting child virtual routes.
 */
export function recordUnwrappedRouteSubagentHealth(
  pi: ExtensionAPI | undefined,
  ctx: ExtensionContext,
  request: Pick<SubagentRequest, "virtualModelTarget">,
  result: Pick<SubagentResult, "status" | "model" | "error">,
): void {
  if (request.virtualModelTarget || !result.model || !isTeaVirtualRouteModel(ctx.model)) return;
  const tracker = getRouterHealthTracker(pi);
  if (!tracker) return;
  if (result.status === "completed") {
    tracker.recordSuccess(result.model);
  } else if (result.status === "error" && result.error) {
    tracker.recordFailure(result.model, { stopReason: "error", errorMessage: result.error });
  }
}

function resolveSubagentTargetRef(args: {
  card?: Pick<DiscoveredAgentCard, "name" | "model" | "teamRole">;
  team?: TeamSlotsConfig;
  inferredRole?: TeamSubagentRole;
  overrides: SubagentSessionOverrides;
}): string | undefined {
  const roleOverride = args.card && Object.hasOwn(args.overrides.profiles, args.card.name)
    ? args.overrides.profiles[args.card.name]?.model : undefined;
  if (roleOverride) return roleOverride;
  if (args.card?.model) return args.card.model;
  if (args.inferredRole && args.team) {
    const teamModel = resolveInheritedTeamSlot({ team: args.team, role: args.inferredRole }).slot?.model;
    if (teamModel) return teamModel;
  }
  return args.overrides.defaultModel;
}

export function resolveEffectiveSubagentModel(args: {
  card?: Pick<DiscoveredAgentCard, "name" | "model" | "teamRole">;
  team?: TeamSlotsConfig;
  skillRoles?: readonly TeamSubagentRole[];
  workflowReadonly?: boolean;
  overrides: SubagentSessionOverrides;
  ctx: ExtensionContext;
  capability?: SubagentCapability;
  routingRoutes?: readonly RouteDefinitionConfig[];
  healthTracker?: RouteModelHealthTracker;
}): ResolvedSubagentModelSelection | { ok: false; error: string } {
  const routes = args.routingRoutes ?? [];
  const inferredRole = inferTeamSubagentRole({
    cardRole: args.card?.teamRole, cardName: args.card?.name, skillRoles: args.skillRoles,
    capability: args.capability, workflowReadonly: args.workflowReadonly,
  });
  const targetRef = resolveSubagentTargetRef({ card: args.card, team: args.team, inferredRole, overrides: args.overrides });
  if (!targetRef) {
    return resolveInheritedParentSubagentModel({
      ctx: args.ctx, routes, capability: args.capability ?? "readonly", inferredRole, healthTracker: args.healthTracker,
    });
  }

  const resolvedTarget = resolveTeamTargetModel({
    modelRef: targetRef, role: inferredRole, routes,
    registry: args.ctx.modelRegistry as RoutingModelRegistryLike | undefined,
    allowVirtualTeaRoute: true,
    label: args.card ? `Subagent @${args.card.name}` : "Subagent",
  });
  if (!resolvedTarget.ok) return { ok: false, error: resolvedTarget.error };
  const roleField = inferredRole ? { inferredTeamRole: inferredRole } : {};
  if (resolvedTarget.kind === "route") {
    const noEconomy = isReviewTeamRole(inferredRole) || resolvedTarget.noEconomy;
    return {
      ok: true, model: resolvedTarget.primaryModel,
      ...(resolvedTarget.primaryEffort !== undefined ? { thinkingLevel: resolvedTarget.primaryEffort } : {}),
      routeBinding: { route: resolvedTarget.route, noEconomy },
      ...roleField,
    };
  }
  return { ok: true, model: resolvedTarget.model, ...roleField };
}

export function resolveEffectiveSubagentEffort(args: {
  card?: Pick<DiscoveredAgentCard, "name" | "effort" | "teamRole">;
  team?: TeamSlotsConfig;
  inferredTeamRole?: TeamSubagentRole;
  overrides: SubagentSessionOverrides;
  parentThinkingLevel: unknown;
}): { thinkingLevel?: SubagentEffort; effortPolicy: SubagentEffortPolicy } {
  const roleOverride = args.card && Object.hasOwn(args.overrides.profiles, args.card.name)
    ? args.overrides.profiles[args.card.name]?.effort
    : undefined;
  if (roleOverride) return { thinkingLevel: roleOverride, effortPolicy: "session_override" };
  if (args.card?.effort) return { thinkingLevel: args.card.effort, effortPolicy: "profile_override" };
  const teamRole = args.inferredTeamRole ?? args.card?.teamRole;
  const teamSlot = teamRole && args.team
    ? resolveInheritedTeamSlot({ team: args.team, role: teamRole }).slot
    : undefined;
  if (teamSlot?.effort) return { thinkingLevel: teamSlot.effort, effortPolicy: "config_default" };
  if (args.overrides.defaultEffort) return { thinkingLevel: args.overrides.defaultEffort, effortPolicy: "session_override" };
  const inherited = normalizeEffortInput(args.parentThinkingLevel);
  if (inherited) return { thinkingLevel: inherited, effortPolicy: "inherit_parent" };
  return { thinkingLevel: undefined, effortPolicy: "default" };
}

export function applyOverridesToMountedAgents(
  agents: readonly DiscoveredAgentCard[],
  overrides: SubagentSessionOverrides,
): DiscoveredAgentCard[] {
  return agents.map((card) => {
    const roleOverride = Object.hasOwn(overrides.profiles, card.name) ? overrides.profiles[card.name] : undefined;
    if (!roleOverride?.model && !roleOverride?.effort) return card;
    return {
      ...card,
      ...(roleOverride.model ? { model: roleOverride.model } : {}),
      ...(roleOverride.effort ? { effort: roleOverride.effort } : {}),
    };
  });
}

export function listAuthenticatedModelRefs(registry: SubagentModelRegistryLike | undefined): string[] {
  if (!registry) return [];
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const model of registry.getAll() as ReadonlyArray<SubagentModelDescriptor>) {
    if (isVirtualModelLike(model) && !isTeaVirtualRouteModel(model)) continue;
    if (!isTeaVirtualRouteModel(model) && !registry.hasConfiguredAuth(model)) continue;
    const ref = `${model.provider}/${model.id}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  refs.sort();
  return refs;
}

export function refreshCompletionCache(
  cache: SubagentCompletionCache,
  agents: readonly DiscoveredAgentCard[],
  registry: SubagentModelRegistryLike | undefined,
): void {
  cache.roles = agents.map((a) => a.name).sort();
  cache.models = listAuthenticatedModelRefs(registry);
}

function buildRoleValueCompletions(
  roleToken: string,
  restPrefix: string,
  values: readonly string[],
  valueDesc: string,
): SubagentAutocompleteItem[] {
  const lowerRest = restPrefix.toLowerCase();
  const candidates: SubagentAutocompleteItem[] = [
    { value: `${roleToken} clear`, label: `${roleToken} clear`, description: "Reset role override" },
    { value: `${roleToken} clear --save`, label: `${roleToken} clear --save`, description: "Reset and persist to shared config" },
    { value: `${roleToken} clear --save=local`, label: `${roleToken} clear --save=local`, description: "Reset and persist to local config" },
    ...values.map((v) => ({ value: `${roleToken} ${v}`, label: `${roleToken} ${v}`, description: valueDesc })),
  ];
  return candidates.filter((item) => item.value.slice(roleToken.length + 1).toLowerCase().startsWith(lowerRest));
}

function buildTopLevelCompletions(
  prefix: string,
  roles: readonly string[],
  values: readonly string[],
  valueDesc: string,
): SubagentAutocompleteItem[] | null {
  const trimmedStart = prefix.trimStart();
  const roleSpaceMatch = /^(@\S+)\s+([\s\S]*)$/.exec(trimmedStart);
  if (roleSpaceMatch?.[1]) {
    const items = buildRoleValueCompletions(roleSpaceMatch[1], roleSpaceMatch[2] ?? "", values, valueDesc);
    return items.length > 0 ? items : null;
  }

  const lower = trimmedStart.toLowerCase();
  const items: SubagentAutocompleteItem[] = [
    { value: "status", label: "status", description: "Show effective settings" },
    { value: "clear", label: "clear", description: "Clear default override" },
    { value: "clear --all", label: "clear --all", description: "Clear default and all role overrides" },
    ...roles.map((r) => ({ value: `@${r}`, label: `@${r}`, description: "Target mounted agent role" })),
    ...values.map((v) => ({ value: v, label: v, description: valueDesc })),
  ];
  const filtered = items.filter((item) => item.value.toLowerCase().startsWith(lower));
  return filtered.length > 0 ? filtered : null;
}

export function getSubagentModelCompletions(
  argumentPrefix: string,
  cache: SubagentCompletionCache,
): SubagentAutocompleteItem[] | null {
  return buildTopLevelCompletions(argumentPrefix, cache.roles, cache.models, "Authenticated model");
}

export function getSubagentEffortCompletions(
  argumentPrefix: string,
  cache: SubagentCompletionCache,
): SubagentAutocompleteItem[] | null {
  return buildTopLevelCompletions(argumentPrefix, cache.roles, VALID_SUBAGENT_EFFORTS, "Effort level");
}
