import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type SubagentEffort,
  TEAM_ROLE_KEYS,
  type TeamConfig,
  type TeamPlanHandoffMode,
  type TeamProfileConfig,
  type TeamRoleKey,
  type TeamSlotConfig,
  type TeamSlotsConfig,
  VALID_SUBAGENT_EFFORTS,
} from "../../config-schema.js";
import { VIRTUAL_ROUTE_PROVIDER } from "./config.js";

export const SAFE_TEAM_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const IMPLICIT_BASE_TEAM_KEY = "default" as const;

const FORBIDDEN_TEAM_IDS = new Set(["__proto__", "constructor", "prototype", IMPLICIT_BASE_TEAM_KEY]);
const VALID_EFFORT_SET = new Set<SubagentEffort>(VALID_SUBAGENT_EFFORTS);
const VALID_HANDOFF_MODES = new Set<TeamPlanHandoffMode>(["compact", "keep"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultTeamConfig(): TeamConfig {
  return {};
}

export function normalizeTeamProfileId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.includes("..") || FORBIDDEN_TEAM_IDS.has(normalized)) return undefined;
  return SAFE_TEAM_ID_RE.test(normalized) ? normalized : undefined;
}

export function parseTeaRouteIdFromRef(modelRef: string): string | undefined {
  const trimmed = modelRef.trim();
  const prefix = `${VIRTUAL_ROUTE_PROVIDER}/`;
  if (trimmed.length <= prefix.length) return undefined;
  if (trimmed.slice(0, prefix.length).toLowerCase() !== prefix) return undefined;
  const routeId = trimmed.slice(prefix.length).trim();
  return routeId || undefined;
}

export function extractTeamSlots(source: TeamSlotsConfig | undefined): TeamSlotsConfig {
  if (!source) return {};
  const out: TeamSlotsConfig = {};
  for (const role of TEAM_ROLE_KEYS) {
    const slot = source[role];
    if (slot?.model) {
      out[role] = slot.effort ? { model: slot.model, effort: slot.effort } : { model: slot.model };
    }
  }
  if (source.planHandoff) out.planHandoff = source.planHandoff;
  return out;
}

export function hasExplicitTeamSlots(source: TeamSlotsConfig | undefined): boolean {
  if (!source) return false;
  if (source.planHandoff !== undefined) return true;
  for (const role of TEAM_ROLE_KEYS) {
    if (source[role]?.model) return true;
  }
  return false;
}

function parseTeamSlotEntry(
  raw: unknown,
  fieldPath: string,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): { ok: true; value: TeamSlotConfig | undefined } | { ok: false } {
  if (raw === undefined) return { ok: false };
  if (raw === null) return { ok: true, value: undefined };

  if (typeof raw === "string") {
    const model = raw.trim();
    if (!model) return { ok: true, value: undefined };
    return { ok: true, value: { model } };
  }

  if (!isRecord(raw)) {
    errors.push(`Invalid ${fieldPath} in ${layer} layer: expected a model string, { model, effort? }, or null.`);
    return { ok: false };
  }

  if (typeof raw.model !== "string" || raw.model.trim().length === 0) {
    errors.push(`Invalid ${fieldPath}.model in ${layer} layer: expected a non-empty string.`);
    return { ok: false };
  }
  const model = raw.model.trim();
  const rawEffort = raw.effort ?? raw.thinkingLevel;
  if (rawEffort === undefined || rawEffort === null) {
    return { ok: true, value: { model } };
  }
  if (typeof rawEffort !== "string" || !VALID_EFFORT_SET.has(rawEffort as SubagentEffort)) {
    errors.push(`Invalid ${fieldPath}.effort "${String(rawEffort)}" in ${layer} layer.`);
    return { ok: false };
  }
  if (parseTeaRouteIdFromRef(model)) {
    warnings.push(`Ignoring ${fieldPath}.effort on smart route "${model}" in ${layer} layer (route manages its own tier effort).`);
    return { ok: true, value: { model } };
  }
  return { ok: true, value: { model, effort: rawEffort as SubagentEffort } };
}

function mergeTeamSlotsInto(
  target: TeamSlotsConfig,
  raw: Record<string, unknown>,
  pathPrefix: string,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  for (const role of TEAM_ROLE_KEYS) {
    if (!Object.hasOwn(raw, role)) continue;
    const parsed = parseTeamSlotEntry(raw[role], `${pathPrefix}.${role}`, layer, warnings, errors);
    if (!parsed.ok) continue;
    if (parsed.value === undefined) delete target[role];
    else target[role] = parsed.value;
  }

  if (Object.hasOwn(raw, "planHandoff")) {
    const handoff = raw.planHandoff;
    if (handoff === null) {
      delete target.planHandoff;
    } else if (typeof handoff === "string" && VALID_HANDOFF_MODES.has(handoff as TeamPlanHandoffMode)) {
      target.planHandoff = handoff as TeamPlanHandoffMode;
    } else {
      errors.push(`Invalid ${pathPrefix}.planHandoff "${String(handoff)}" in ${layer} layer: expected "compact" or "keep".`);
    }
  }
}

function mergeTeamDefaultField(
  target: TeamConfig,
  rawDefault: unknown,
  layer: "shared" | "local",
  errors: string[],
): void {
  if (rawDefault === null || rawDefault === "") {
    delete target.default;
    return;
  }
  const normalized = normalizeTeamProfileId(rawDefault);
  if (!normalized) {
    errors.push(`Invalid team.default "${String(rawDefault)}" in ${layer} layer: expected a safe profile ID [a-z0-9][a-z0-9._-]* or null.`);
    return;
  }
  target.default = normalized;
}

function mergeProfileNameField(
  existing: TeamProfileConfig,
  rawEntry: Record<string, unknown>,
  id: string,
  layer: "shared" | "local",
  errors: string[],
): void {
  if (!Object.hasOwn(rawEntry, "name")) return;
  const rawName = rawEntry.name;
  if (rawName === null || rawName === "") {
    delete existing.name;
    return;
  }
  if (typeof rawName !== "string") {
    errors.push(`Invalid team.profiles.${id}.name in ${layer} layer: expected a string or null.`);
    return;
  }
  const trimmed = rawName.trim();
  if (trimmed) existing.name = trimmed;
  else delete existing.name;
}

function mergeTeamProfilesMap(
  target: TeamConfig,
  rawProfiles: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (rawProfiles === null) {
    delete target.profiles;
    return;
  }
  if (!isRecord(rawProfiles)) {
    errors.push(`Invalid team.profiles in ${layer} layer: expected an object mapping profile IDs to team definitions.`);
    return;
  }

  const profiles: Record<string, TeamProfileConfig> = target.profiles ? { ...target.profiles } : {};
  for (const [rawId, rawEntry] of Object.entries(rawProfiles)) {
    const id = normalizeTeamProfileId(rawId);
    if (!id) {
      const reason = rawId.trim().toLowerCase() === IMPLICIT_BASE_TEAM_KEY
        ? `"${IMPLICIT_BASE_TEAM_KEY}" is reserved for top-level team.* slots`
        : 'must match [a-z0-9][a-z0-9._-]* (no "..")';
      errors.push(`Invalid team profile ID "${rawId}" in ${layer} layer: ${reason}.`);
      continue;
    }
    if (rawEntry === null) {
      delete profiles[id];
      continue;
    }
    if (!isRecord(rawEntry)) {
      errors.push(`Invalid team.profiles.${id} in ${layer} layer: expected an object or null.`);
      continue;
    }
    const existing: TeamProfileConfig = Object.hasOwn(profiles, id) ? { ...profiles[id]! } : {};
    mergeProfileNameField(existing, rawEntry, id, layer, errors);
    mergeTeamSlotsInto(existing, rawEntry, `team.profiles.${id}`, layer, warnings, errors);
    profiles[id] = existing;
  }

  if (Object.keys(profiles).length === 0) delete target.profiles;
  else target.profiles = profiles;
}

export function mergeTeamConfig(
  target: TeamConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    errors.push(`Invalid team config in ${layer} layer: expected an object.`);
    return;
  }

  mergeTeamSlotsInto(target, raw, "team", layer, warnings, errors);
  if (Object.hasOwn(raw, "default")) {
    mergeTeamDefaultField(target, raw.default, layer, errors);
  }
  if (Object.hasOwn(raw, "profiles")) {
    mergeTeamProfilesMap(target, raw.profiles, layer, warnings, errors);
  }
}

export function validateMergedTeamConfig(team: TeamConfig, errors: string[]): void {
  if (!team.default) return;
  const profiles = team.profiles;
  if (profiles && Object.hasOwn(profiles, team.default)) return;
  const available = profiles ? Object.keys(profiles).sort().join(", ") : "";
  errors.push(
    `Invalid team.default "${team.default}": profile not found in team.profiles (available: ${available || "none"}).`,
  );
}

export interface ConfiguredTeamEntry {
  /** Named profile ID under `team.profiles`, or undefined for the implicit top-level base team. */
  readonly profileId?: string;
  /** Stable selection/display key (`profileId` or `"default"` for implicit base). */
  readonly key: string;
  /** Human-friendly label (`profile.name`, `profileId`, or `"Default"`). */
  readonly displayName: string;
  /** Self-contained role slots for this team. */
  readonly slots: TeamSlotsConfig;
  readonly isBase: boolean;
  readonly isDefault: boolean;
}

export type ActiveTeamScope = "session" | "cli" | "env" | "default" | "base";

export interface ResolvedActiveTeam extends ConfiguredTeamEntry {
  readonly scope: ActiveTeamScope;
  /** Present when a requested team ID was not found and resolution fell back to the default team. */
  readonly missingRequestedId?: string;
}

function resolveExplicitDefaultProfileId(team: TeamConfig): string | undefined {
  if (!team.default || !team.profiles) return undefined;
  return Object.hasOwn(team.profiles, team.default) ? team.default : undefined;
}

function shouldIncludeImplicitBaseTeam(team: TeamConfig, explicitDefaultId: string | undefined): boolean {
  return !explicitDefaultId || hasExplicitTeamSlots(team);
}

function makeBaseTeamEntry(team: TeamConfig, isDefault: boolean): ConfiguredTeamEntry {
  return {
    key: IMPLICIT_BASE_TEAM_KEY,
    displayName: "Default",
    slots: extractTeamSlots(team),
    isBase: true,
    isDefault,
  };
}

function makeNamedProfileEntry(id: string, profile: TeamProfileConfig, isDefault: boolean): ConfiguredTeamEntry {
  return {
    profileId: id,
    key: id,
    displayName: profile.name?.trim() || id,
    slots: extractTeamSlots(profile),
    isBase: false,
    isDefault,
  };
}

export function listConfiguredTeamProfiles(team: TeamConfig | undefined): ConfiguredTeamEntry[] {
  const safeTeam: TeamConfig = team ?? {};
  const profiles = safeTeam.profiles ?? {};
  const explicitDefaultId = resolveExplicitDefaultProfileId(safeTeam);
  const entries: ConfiguredTeamEntry[] = [];

  if (shouldIncludeImplicitBaseTeam(safeTeam, explicitDefaultId)) {
    entries.push(makeBaseTeamEntry(safeTeam, !explicitDefaultId));
  }
  for (const id of Object.keys(profiles).sort()) {
    entries.push(makeNamedProfileEntry(id, profiles[id]!, explicitDefaultId === id));
  }

  entries.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    if (a.isBase !== b.isBase) return a.isBase ? -1 : 1;
    return a.key.localeCompare(b.key);
  });
  return entries;
}

export function resolveDefaultTeamProfile(team: TeamConfig | undefined): ResolvedActiveTeam {
  const safeTeam: TeamConfig = team ?? {};
  const explicitDefaultId = resolveExplicitDefaultProfileId(safeTeam);
  if (explicitDefaultId) {
    return {
      ...makeNamedProfileEntry(explicitDefaultId, safeTeam.profiles![explicitDefaultId]!, true),
      scope: "default",
    };
  }
  return {
    ...makeBaseTeamEntry(safeTeam, true),
    scope: "base",
  };
}

export function resolveActiveTeamProfile(
  team: TeamConfig | undefined,
  requested?: { readonly teamId?: string | null; readonly scope?: "session" | "cli" | "env" },
): ResolvedActiveTeam {
  const safeTeam: TeamConfig = team ?? {};
  const rawReq = requested?.teamId?.trim();
  if (!rawReq) return resolveDefaultTeamProfile(safeTeam);
  const reqId = rawReq.toLowerCase();
  const scope: ActiveTeamScope = requested?.scope ?? "session";
  const explicitDefaultId = resolveExplicitDefaultProfileId(safeTeam);

  if (reqId === IMPLICIT_BASE_TEAM_KEY && shouldIncludeImplicitBaseTeam(safeTeam, explicitDefaultId)) {
    return { ...makeBaseTeamEntry(safeTeam, !explicitDefaultId), scope };
  }
  if (safeTeam.profiles && Object.hasOwn(safeTeam.profiles, reqId)) {
    return {
      ...makeNamedProfileEntry(reqId, safeTeam.profiles[reqId]!, explicitDefaultId === reqId),
      scope,
    };
  }

  return {
    ...resolveDefaultTeamProfile(safeTeam),
    missingRequestedId: rawReq,
  };
}

/**
 * Fail-loud 0.x Level-3 migration diagnostics for removed model keys.
 * Every removed key emits a blocking config error with the exact replacement under `team.*`.
 */
export function detectLegacyTeamConfigErrors(
  raw: Record<string, unknown>,
  layer: "shared" | "local",
  errors: string[],
): void {
  if (isRecord(raw.advisor)) {
    if (Object.hasOwn(raw.advisor, "model") && raw.advisor.model !== undefined) {
      errors.push(`Removed config key "advisor.model" in ${layer} layer. Migrate to "team.advisor" (or configure via /team).`);
    }
    if (Object.hasOwn(raw.advisor, "effort") && raw.advisor.effort !== undefined) {
      errors.push(`Removed config key "advisor.effort" in ${layer} layer. Migrate to "team.advisor.effort" (or configure via /team).`);
    }
    if (Object.hasOwn(raw.advisor, "summaryModel") && raw.advisor.summaryModel !== undefined) {
      errors.push(`Removed config key "advisor.summaryModel" in ${layer} layer. Migrate to "team.fast" (or configure via /team).`);
    }
  }

  if (isRecord(raw.subagents)) {
    if (Object.hasOwn(raw.subagents, "defaultModel") && raw.subagents.defaultModel !== undefined) {
      errors.push(`Removed config key "subagents.defaultModel" in ${layer} layer. Migrate to "team.worker" / "team.reviewer" (or configure via /team).`);
    }
    if (Object.hasOwn(raw.subagents, "defaultEffort") && raw.subagents.defaultEffort !== undefined) {
      errors.push(`Removed config key "subagents.defaultEffort" in ${layer} layer. Migrate to "team.<role>.effort" (or configure via /team).`);
    }
    if (Object.hasOwn(raw.subagents, "defaultThinkingLevel") && raw.subagents.defaultThinkingLevel !== undefined) {
      errors.push(`Removed config key "subagents.defaultThinkingLevel" in ${layer} layer. Migrate to "team.<role>.effort" (or configure via /team).`);
    }
  }
}

function readOptionalConfigObject(
  filePath: string,
  warnings: string[],
  errors: string[],
): Record<string, unknown> | null {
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

export function resolveGlobalTeamConfig(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): { team: TeamConfig; warnings: string[]; errors: string[] } {
  const team = createDefaultTeamConfig();
  const warnings: string[] = [];
  const errors: string[] = [];

  const sharedPath = env.TEA_CONFIG?.trim() ? resolve(env.TEA_CONFIG.trim()) : join(teaHome, "tea.config.json");
  const sharedRaw = readOptionalConfigObject(sharedPath, warnings, errors);
  if (sharedRaw) mergeTeamConfig(team, sharedRaw.team, "shared", warnings, errors);

  const localPath = join(teaHome, "tea.local.json");
  const localRaw = readOptionalConfigObject(localPath, warnings, errors);
  if (localRaw) mergeTeamConfig(team, localRaw.team, "local", warnings, errors);

  validateMergedTeamConfig(team, errors);
  return { team, warnings, errors };
}

export interface TeamLayerPresence {
  readonly shared: Partial<Record<TeamRoleKey, boolean>>;
  readonly local: Partial<Record<TeamRoleKey, boolean>>;
}

function readRolePresenceFromContainer(
  container: Record<string, unknown>,
  out: Partial<Record<TeamRoleKey, boolean>>,
): void {
  for (const role of TEAM_ROLE_KEYS) {
    if (Object.hasOwn(container, role) && container[role] !== null && container[role] !== undefined) {
      out[role] = true;
    }
  }
}

export function inspectTeamRoleLayerSources(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
  profileId?: string,
): TeamLayerPresence {
  const shared: Partial<Record<TeamRoleKey, boolean>> = {};
  const local: Partial<Record<TeamRoleKey, boolean>> = {};
  const sharedPath = env.TEA_CONFIG?.trim() ? resolve(env.TEA_CONFIG.trim()) : join(teaHome, "tea.config.json");
  const localPath = join(teaHome, "tea.local.json");
  const readKeys = (filePath: string, out: Partial<Record<TeamRoleKey, boolean>>) => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const raw = readOptionalConfigObject(filePath, warnings, errors);
    if (!raw || !isRecord(raw.team)) return;
    if (!profileId) {
      readRolePresenceFromContainer(raw.team, out);
      return;
    }
    if (!isRecord(raw.team.profiles)) return;
    const key = profileId.trim().toLowerCase();
    for (const [rawKey, entry] of Object.entries(raw.team.profiles)) {
      if (rawKey.trim().toLowerCase() === key && isRecord(entry)) {
        readRolePresenceFromContainer(entry, out);
      }
    }
  };
  readKeys(sharedPath, shared);
  readKeys(localPath, local);
  return { shared, local };
}

export interface TeamProfileLayerPresence {
  readonly shared: Record<string, boolean>;
  readonly local: Record<string, boolean>;
}

export function inspectTeamProfileLayerSources(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): TeamProfileLayerPresence {
  const shared: Record<string, boolean> = {};
  const local: Record<string, boolean> = {};
  const sharedPath = env.TEA_CONFIG?.trim() ? resolve(env.TEA_CONFIG.trim()) : join(teaHome, "tea.config.json");
  const localPath = join(teaHome, "tea.local.json");
  const readProfiles = (filePath: string, out: Record<string, boolean>) => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const raw = readOptionalConfigObject(filePath, warnings, errors);
    if (!raw || !isRecord(raw.team) || !isRecord(raw.team.profiles)) return;
    for (const [rawKey, entry] of Object.entries(raw.team.profiles)) {
      const id = normalizeTeamProfileId(rawKey);
      if (id && isRecord(entry)) out[id] = true;
    }
  };
  readProfiles(sharedPath, shared);
  readProfiles(localPath, local);
  return { shared, local };
}
