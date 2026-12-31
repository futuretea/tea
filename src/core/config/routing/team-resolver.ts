import {
  type RouteDefinitionConfig,
  type SubagentEffort,
  TEAM_ROLE_KEYS,
  type TeamConfig,
  type TeamRoleKey,
  type TeamSlotConfig,
  type TeamSlotsConfig,
} from "../../config-schema.js";
import {
  type RoutingModelDescriptor,
  type RoutingModelRegistryLike,
  VIRTUAL_ROUTE_PROVIDER,
  isTeaVirtualRouteModel,
  isVirtualModelLike,
  resolvePhysicalRouteModel,
} from "./config.js";
import { parseTeaRouteIdFromRef } from "./team-config.js";
import { isReviewTeamRole } from "./team-roles.js";

export const DEFAULT_STICKY_PRIMARY_TOKENS = 20_000;

export interface InheritedTeamSlotResolution {
  readonly role: TeamRoleKey;
  readonly slot?: TeamSlotConfig;
  readonly source: "explicit" | "inherited" | "fallback" | "unset";
  readonly inheritedFrom?: TeamRoleKey;
}

export interface ModelPrimarySignature {
  readonly modelRef: string;
  readonly effort?: SubagentEffort;
}

export type ResolvedTeamTarget<TModel extends RoutingModelDescriptor = RoutingModelDescriptor> =
  | {
      readonly ok: true;
      readonly kind: "physical";
      readonly model: TModel;
      readonly modelRef: string;
      readonly effort?: SubagentEffort;
    }
  | {
      readonly ok: true;
      readonly kind: "route";
      readonly route: RouteDefinitionConfig;
      readonly routeRef: string;
      readonly primaryModel: TModel;
      readonly primaryModelRef: string;
      readonly primaryEffort?: SubagentEffort;
      readonly economyModel?: TModel;
      readonly economyEffort?: SubagentEffort;
      readonly fallbackModels: readonly TModel[];
      readonly noEconomy: boolean;
    }
  | { readonly ok: false; readonly error: string };

export interface DoctorTeamModelCheck {
  readonly profileId?: string;
  readonly role: TeamRoleKey;
  readonly model: string;
  readonly kind: "physical" | "route";
  readonly ok: boolean;
  readonly error?: string;
}

const ROLE_INHERITANCE_CHAIN: Readonly<Record<TeamRoleKey, readonly TeamRoleKey[]>> = {
  leader: ["leader"],
  worker: ["worker", "leader"],
  advisor: ["advisor", "leader"],
  reviewer: ["reviewer", "leader"],
  planReviewer: ["planReviewer", "reviewer", "leader"],
  securityReviewer: ["securityReviewer", "reviewer", "leader"],
  fast: ["fast"],
};

export function resolveInheritedTeamSlot(args: {
  readonly team: TeamSlotsConfig;
  readonly role: TeamRoleKey;
  readonly leaderFallback?: TeamSlotConfig;
}): InheritedTeamSlotResolution {
  const chain = ROLE_INHERITANCE_CHAIN[args.role];
  for (let i = 0; i < chain.length; i += 1) {
    const candidateRole = chain[i]!;
    const slot = args.team[candidateRole];
    if (slot?.model) {
      return i === 0
        ? { role: args.role, slot, source: "explicit" }
        : { role: args.role, slot, source: "inherited", inheritedFrom: candidateRole };
    }
  }
  if (args.role !== "fast" && args.leaderFallback?.model) {
    return {
      role: args.role,
      slot: args.leaderFallback,
      source: args.role === "leader" ? "fallback" : "inherited",
      ...(args.role !== "leader" ? { inheritedFrom: "leader" } : {}),
    };
  }
  return { role: args.role, source: "unset" };
}

function resolveRouteAllTargets<TModel extends RoutingModelDescriptor>(args: {
  readonly route: RouteDefinitionConfig;
  readonly registry: RoutingModelRegistryLike<TModel> | undefined;
  readonly noEconomy: boolean;
  readonly label: string;
}): ResolvedTeamTarget<TModel> {
  const { route, registry, noEconomy, label } = args;
  const primary = resolvePhysicalRouteModel(route.primary.model, registry, `${label} route "${route.id}" primary`);
  if (!primary.ok) return primary;

  let economyModel: TModel | undefined;
  if (route.economy) {
    const eco = resolvePhysicalRouteModel(route.economy.model, registry, `${label} route "${route.id}" economy`);
    if (!eco.ok) return eco;
    economyModel = eco.model;
  }

  const fallbackModels: TModel[] = [];
  for (let i = 0; i < route.fallback.length; i += 1) {
    const fb = resolvePhysicalRouteModel(route.fallback[i]!, registry, `${label} route "${route.id}" fallback[${i}]`);
    if (!fb.ok) return fb;
    fallbackModels.push(fb.model);
  }

  if (route.classifier) {
    const cls = resolvePhysicalRouteModel(route.classifier.model, registry, `${label} route "${route.id}" classifier`);
    if (!cls.ok) return cls;
  }

  return {
    ok: true,
    kind: "route",
    route,
    routeRef: `${VIRTUAL_ROUTE_PROVIDER}/${route.id}`,
    primaryModel: primary.model,
    primaryModelRef: `${primary.model.provider}/${primary.model.id}`,
    ...(route.primary.effort !== undefined ? { primaryEffort: route.primary.effort } : {}),
    ...(economyModel ? { economyModel } : {}),
    ...(route.economy?.effort !== undefined ? { economyEffort: route.economy.effort } : {}),
    fallbackModels,
    noEconomy,
  };
}

export function resolveTeamTargetModel<TModel extends RoutingModelDescriptor>(args: {
  readonly modelRef: string;
  readonly effort?: SubagentEffort;
  readonly role?: TeamRoleKey;
  readonly routes: readonly RouteDefinitionConfig[];
  readonly registry: RoutingModelRegistryLike<TModel> | undefined;
  readonly allowVirtualTeaRoute?: boolean;
  readonly label?: string;
}): ResolvedTeamTarget<TModel> {
  const trimmed = args.modelRef.trim();
  const label = args.label ?? (args.role ? `Team "${args.role}"` : "Team target");
  if (!trimmed) return { ok: false, error: `${label} model reference is empty.` };

  const routeId = parseTeaRouteIdFromRef(trimmed);
  if (routeId) {
    if (args.allowVirtualTeaRoute === false) {
      return { ok: false, error: `${label} cannot use smart route "${trimmed}"; specify a physical model.` };
    }
    const route = args.routes.find((r) => r.id === routeId);
    if (!route) {
      return { ok: false, error: `${label} references unknown smart route "${VIRTUAL_ROUTE_PROVIDER}/${routeId}" (not configured in routing.routes).` };
    }
    const noEconomy = args.role === "advisor" || isReviewTeamRole(args.role);
    return resolveRouteAllTargets({ route, registry: args.registry, noEconomy, label });
  }

  const resolved = resolvePhysicalRouteModel(trimmed, args.registry, label);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    kind: "physical",
    model: resolved.model,
    modelRef: `${resolved.model.provider}/${resolved.model.id}`,
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
  };
}

export function resolveEffectivePrimarySignature(
  target: Extract<ResolvedTeamTarget, { ok: true }>,
  fallbackEffort?: SubagentEffort,
): ModelPrimarySignature {
  if (target.kind === "route") {
    return {
      modelRef: target.primaryModelRef,
      effort: target.primaryEffort ?? "off",
    };
  }
  const effort = target.effort ?? fallbackEffort;
  const normalizedEffort = target.model.reasoning === false ? "off" : effort;
  return {
    modelRef: target.modelRef,
    ...(normalizedEffort !== undefined ? { effort: normalizedEffort } : {}),
  };
}

export function resolveSessionPrimarySignature<TModel extends RoutingModelDescriptor>(args: {
  readonly sessionModel: TModel | undefined;
  readonly sessionThinkingLevel?: SubagentEffort;
  readonly routes: readonly RouteDefinitionConfig[];
  readonly registry: RoutingModelRegistryLike<TModel> | undefined;
}): ModelPrimarySignature | undefined {
  const { sessionModel, sessionThinkingLevel, routes, registry } = args;
  if (!sessionModel) return undefined;
  if (isTeaVirtualRouteModel(sessionModel)) {
    const resolved = resolveTeamTargetModel({
      modelRef: `${VIRTUAL_ROUTE_PROVIDER}/${sessionModel.id}`,
      routes,
      registry,
      allowVirtualTeaRoute: true,
      label: "Active session route",
    });
    return resolved.ok ? resolveEffectivePrimarySignature(resolved) : undefined;
  }
  if (isVirtualModelLike(sessionModel)) return undefined;
  const effort = sessionModel.reasoning === false ? "off" : sessionThinkingLevel;
  return {
    modelRef: `${sessionModel.provider}/${sessionModel.id}`,
    ...(effort !== undefined ? { effort } : {}),
  };
}

function normalizeEffortForEquality(effort: SubagentEffort | undefined): string {
  return (effort ?? "").trim().toLowerCase();
}

export function areModelTargetsEquivalent(
  a: ModelPrimarySignature | undefined,
  b: ModelPrimarySignature | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.modelRef.trim().toLowerCase() !== b.modelRef.trim().toLowerCase()) return false;
  const ea = normalizeEffortForEquality(a.effort);
  const eb = normalizeEffortForEquality(b.effort);
  if (!ea || !eb) return true;
  return ea === eb;
}

export interface TeamDoctorTarget {
  readonly profileId?: string;
  readonly role: TeamRoleKey;
  readonly slot: TeamSlotConfig;
}

export function collectTeamDoctorTargets(team: TeamConfig): TeamDoctorTarget[] {
  const out: TeamDoctorTarget[] = [];
  for (const role of TEAM_ROLE_KEYS) {
    const slot = team[role];
    if (slot?.model) out.push({ role, slot });
  }
  if (team.profiles) {
    for (const profileId of Object.keys(team.profiles).sort()) {
      const profile = team.profiles[profileId];
      if (!profile) continue;
      for (const role of TEAM_ROLE_KEYS) {
        const slot = profile[role];
        if (slot?.model) out.push({ profileId, role, slot });
      }
    }
  }
  return out;
}

export function evaluateTeamDoctorChecks<TModel extends RoutingModelDescriptor>(
  team: TeamConfig,
  routes: readonly RouteDefinitionConfig[],
  registry: RoutingModelRegistryLike<TModel>,
): DoctorTeamModelCheck[] {
  const targets = collectTeamDoctorTargets(team);
  return targets.map(({ profileId, role, slot }) => {
    const isRoute = Boolean(parseTeaRouteIdFromRef(slot.model));
    const label = profileId ? `Team "${profileId}" "${role}"` : `Team "${role}"`;
    const resolved = resolveTeamTargetModel({
      modelRef: slot.model,
      effort: slot.effort,
      role,
      routes,
      registry,
      allowVirtualTeaRoute: true,
      label,
    });
    const base = {
      ...(profileId ? { profileId } : {}),
      role,
      model: slot.model,
      kind: (isRoute ? "route" : "physical") as "route" | "physical",
    };
    return resolved.ok ? { ...base, ok: true } : { ...base, ok: false, error: resolved.error };
  });
}
