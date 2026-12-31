import { lstatSync, realpathSync, statSync } from "node:fs";
import {
  type RouteDefinitionConfig,
  TEAM_ROLE_KEYS,
  type TeamPlanHandoffMode,
  type TeamProfileConfig,
  type TeamRoleKey,
  type TeamSlotConfig,
} from "../../config-schema.js";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";
import { normalizeTeamProfileId, parseTeaRouteIdFromRef } from "./team-config.js";

export type TeamConfigTarget = "shared" | "local";

export type PersistTeamResult =
  | { readonly ok: true; readonly target: TeamConfigTarget; readonly configPath: string }
  | { readonly ok: false; readonly target: TeamConfigTarget; readonly configPath: string; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveWritablePath(
  rawPath: string,
  allowSymlink: boolean,
): { ok: true; writablePath: string; exists: boolean } | { ok: false; error: string } {
  let lst;
  try {
    lst = lstatSync(rawPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, writablePath: rawPath, exists: false };
    }
    return { ok: false, error: `Failed to inspect ${rawPath}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (lst.isSymbolicLink()) {
    if (!allowSymlink) {
      return { ok: false, error: `Refusing to write symlinked config file: ${rawPath}` };
    }
    try {
      const target = realpathSync(rawPath);
      if (!statSync(target).isFile()) {
        return { ok: false, error: `Refusing to overwrite non-file symlink target: ${target}` };
      }
      return { ok: true, writablePath: target, exists: true };
    } catch (err) {
      return { ok: false, error: `Refusing to write dangling symlink ${rawPath}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (!lst.isFile()) {
    return { ok: false, error: `Refusing to overwrite non-file config path: ${rawPath}` };
  }
  return { ok: true, writablePath: rawPath, exists: true };
}

function serializeTeamSlot(slot: TeamSlotConfig): string | TeamSlotConfig {
  const model = slot.model.trim();
  if (!slot.effort || parseTeaRouteIdFromRef(model)) return model;
  return { model, effort: slot.effort };
}

function serializeTeamProfile(profile: TeamProfileConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (profile.name?.trim()) out.name = profile.name.trim();
  for (const role of TEAM_ROLE_KEYS) {
    const slot = profile[role];
    if (slot?.model) out[role] = serializeTeamSlot(slot);
  }
  if (profile.planHandoff) out.planHandoff = profile.planHandoff;
  return out;
}

function findMatchingProfileKey(profiles: Record<string, unknown>, normalizedId: string): string {
  for (const key of Object.keys(profiles)) {
    if (key.trim().toLowerCase() === normalizedId) return key;
  }
  return normalizedId;
}

function applyTeamSlotFieldPatch(
  root: Record<string, unknown>,
  target: TeamConfigTarget,
  field: TeamRoleKey | "planHandoff",
  serialized: unknown,
  profileId?: string,
): void {
  const team = isRecord(root.team) ? { ...root.team } : {};
  if (!profileId) {
    if (serialized === null) {
      if (target === "local") team[field] = null;
      else delete team[field];
    } else {
      team[field] = serialized;
    }
    if (Object.keys(team).length === 0) delete root.team;
    else root.team = team;
    return;
  }

  const profiles = isRecord(team.profiles) ? { ...team.profiles } : {};
  const existingKey = findMatchingProfileKey(profiles, profileId);
  const profileObj = isRecord(profiles[existingKey]) ? { ...profiles[existingKey] } : {};
  if (serialized === null) {
    if (target === "local") profileObj[field] = null;
    else delete profileObj[field];
  } else {
    profileObj[field] = serialized;
  }
  if (existingKey !== profileId) delete profiles[existingKey];
  profiles[profileId] = profileObj;
  team.profiles = profiles;
  root.team = team;
}

export async function persistTeamRoleUpdate(
  configPath: string,
  target: TeamConfigTarget,
  role: TeamRoleKey,
  value: TeamSlotConfig | null,
  profileId?: string,
): Promise<PersistTeamResult> {
  const normalizedId = profileId !== undefined ? normalizeTeamProfileId(profileId) : undefined;
  if (profileId !== undefined && !normalizedId) {
    return { ok: false, target, configPath, error: `Invalid team profile ID "${profileId}".` };
  }
  const resolved = resolveWritablePath(configPath, target === "shared");
  if (!resolved.ok) return { ok: false, target, configPath, error: resolved.error };
  if (!resolved.exists && value === null && target === "shared") {
    return { ok: true, target, configPath };
  }
  const serialized = value === null ? null : serializeTeamSlot(value);
  const res = await updateJsonObjectFileLocked({
    filePath: resolved.writablePath,
    symlinkPolicy: target === "shared" ? "pre-resolved" : "refuse",
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyTeamSlotFieldPatch(next, target, role, serialized, normalizedId);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}

export async function persistTeamPlanHandoffDefault(
  configPath: string,
  target: TeamConfigTarget,
  mode: TeamPlanHandoffMode | null,
  profileId?: string,
): Promise<PersistTeamResult> {
  const normalizedId = profileId !== undefined ? normalizeTeamProfileId(profileId) : undefined;
  if (profileId !== undefined && !normalizedId) {
    return { ok: false, target, configPath, error: `Invalid team profile ID "${profileId}".` };
  }
  const resolved = resolveWritablePath(configPath, target === "shared");
  if (!resolved.ok) return { ok: false, target, configPath, error: resolved.error };
  const res = await updateJsonObjectFileLocked({
    filePath: resolved.writablePath,
    symlinkPolicy: target === "shared" ? "pre-resolved" : "refuse",
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyTeamSlotFieldPatch(next, target, "planHandoff", mode, normalizedId);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}

export async function persistTeamDefaultProfile(
  configPath: string,
  target: TeamConfigTarget,
  profileId: string | null,
): Promise<PersistTeamResult> {
  const normalizedId = profileId === null ? null : normalizeTeamProfileId(profileId);
  if (profileId !== null && !normalizedId) {
    return { ok: false, target, configPath, error: `Invalid team profile ID "${profileId}".` };
  }
  const resolved = resolveWritablePath(configPath, target === "shared");
  if (!resolved.ok) return { ok: false, target, configPath, error: resolved.error };
  if (!resolved.exists && normalizedId === null && target === "shared") {
    return { ok: true, target, configPath };
  }
  const res = await updateJsonObjectFileLocked({
    filePath: resolved.writablePath,
    symlinkPolicy: target === "shared" ? "pre-resolved" : "refuse",
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      const team = isRecord(next.team) ? { ...next.team } : {};
      if (normalizedId === null) {
        if (target === "local") team.default = null;
        else delete team.default;
      } else {
        team.default = normalizedId;
      }
      if (Object.keys(team).length === 0) delete next.team;
      else next.team = team;
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}

export async function persistTeamProfileUpsert(
  configPath: string,
  target: TeamConfigTarget,
  profileId: string,
  profile: TeamProfileConfig,
): Promise<PersistTeamResult> {
  const normalizedId = normalizeTeamProfileId(profileId);
  if (!normalizedId) {
    return { ok: false, target, configPath, error: `Invalid team profile ID "${profileId}".` };
  }
  const resolved = resolveWritablePath(configPath, target === "shared");
  if (!resolved.ok) return { ok: false, target, configPath, error: resolved.error };
  const serialized = serializeTeamProfile(profile);
  const res = await updateJsonObjectFileLocked({
    filePath: resolved.writablePath,
    symlinkPolicy: target === "shared" ? "pre-resolved" : "refuse",
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      const team = isRecord(next.team) ? { ...next.team } : {};
      const profiles = isRecord(team.profiles) ? { ...team.profiles } : {};
      const existingKey = findMatchingProfileKey(profiles, normalizedId);
      if (existingKey !== normalizedId) delete profiles[existingKey];
      profiles[normalizedId] = serialized;
      team.profiles = profiles;
      next.team = team;
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}

export async function deleteTeamProfile(
  configPath: string,
  target: TeamConfigTarget,
  profileId: string,
): Promise<PersistTeamResult> {
  const normalizedId = normalizeTeamProfileId(profileId);
  if (!normalizedId) {
    return { ok: false, target, configPath, error: `Invalid team profile ID "${profileId}".` };
  }
  const resolved = resolveWritablePath(configPath, target === "shared");
  if (!resolved.ok) return { ok: false, target, configPath, error: resolved.error };
  if (!resolved.exists) return { ok: true, target, configPath };
  const res = await updateJsonObjectFileLocked({
    filePath: resolved.writablePath,
    symlinkPolicy: target === "shared" ? "pre-resolved" : "refuse",
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      if (!isRecord(next.team)) return { result: undefined };
      const team = { ...next.team };
      let changed = false;
      if (isRecord(team.profiles)) {
        const profiles = { ...team.profiles };
        for (const key of Object.keys(profiles)) {
          if (key.trim().toLowerCase() === normalizedId) {
            delete profiles[key];
            changed = true;
          }
        }
        if (Object.keys(profiles).length === 0) delete team.profiles;
        else team.profiles = profiles;
      }
      if (typeof team.default === "string" && team.default.trim().toLowerCase() === normalizedId) {
        delete team.default;
        changed = true;
      }
      if (!changed) return { result: undefined };
      if (Object.keys(team).length === 0) delete next.team;
      else next.team = team;
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}

function serializeRouteDefinition(route: RouteDefinitionConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: route.id,
    ...(route.name && route.name !== route.id ? { name: route.name } : {}),
    ...(route.economy ? { economy: route.economy.effort ? { model: route.economy.model, effort: route.economy.effort } : { model: route.economy.model } } : {}),
    primary: route.primary.effort ? { model: route.primary.model, effort: route.primary.effort } : { model: route.primary.model },
  };
  if (route.fallback.length > 0) out.fallback = [...route.fallback];
  if (route.classifier) out.classifier = { model: route.classifier.model, timeoutMs: route.classifier.timeoutMs };
  if (route.stickyPrimaryTokens !== undefined) out.stickyPrimaryTokens = route.stickyPrimaryTokens;
  if (route.primarySkills.length > 0) out.primarySkills = [...route.primarySkills];
  if (route.primaryPatterns.length > 0) out.primaryPatterns = [...route.primaryPatterns];
  return out;
}

export async function persistRoutingRouteUpdate(
  configPath: string,
  target: TeamConfigTarget,
  route: RouteDefinitionConfig,
): Promise<PersistTeamResult> {
  const resolved = resolveWritablePath(configPath, target === "shared");
  if (!resolved.ok) return { ok: false, target, configPath, error: resolved.error };
  const res = await updateJsonObjectFileLocked({
    filePath: resolved.writablePath,
    symlinkPolicy: target === "shared" ? "pre-resolved" : "refuse",
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      const routing = isRecord(next.routing) ? { ...next.routing } : {};
      const existingRoutes = Array.isArray(routing.routes) ? [...routing.routes] : [];
      const serialized = serializeRouteDefinition(route);
      const idx = existingRoutes.findIndex((r) => isRecord(r) && typeof r.id === "string" && r.id.trim() === route.id);
      if (idx >= 0) existingRoutes[idx] = serialized;
      else existingRoutes.push(serialized);
      routing.routes = existingRoutes;
      next.routing = routing;
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}

export async function deleteRoutingRoute(
  configPath: string,
  target: TeamConfigTarget,
  routeId: string,
): Promise<PersistTeamResult> {
  const resolved = resolveWritablePath(configPath, target === "shared");
  if (!resolved.ok) return { ok: false, target, configPath, error: resolved.error };
  if (!resolved.exists) return { ok: true, target, configPath };
  const res = await updateJsonObjectFileLocked({
    filePath: resolved.writablePath,
    symlinkPolicy: target === "shared" ? "pre-resolved" : "refuse",
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      if (!isRecord(next.routing) || !Array.isArray(next.routing.routes)) return { result: undefined };
      const routing = { ...next.routing };
      const remaining = (next.routing.routes as unknown[]).filter(
        (r) => !(isRecord(r) && typeof r.id === "string" && r.id.trim() === routeId),
      );
      if (remaining.length === 0) delete routing.routes;
      else routing.routes = remaining;
      if (Object.keys(routing).length === 0) delete next.routing;
      else next.routing = routing;
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}
