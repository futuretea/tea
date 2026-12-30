import {
  type SubagentCapability,
  type SubagentEffort,
  type SubagentProfileConfig,
  type SubagentsConfig,
  VALID_SUBAGENT_EFFORTS,
} from "../config-schema.js";
import { normalizeTeamSubagentRole } from "./routing/team-roles.js";

const VALID_SUBAGENT_CAPABILITIES = new Set<SubagentCapability>(["readonly", "readonly-shell", "shell", "write"]);
const VALID_SUBAGENT_EFFORT_SET = new Set<SubagentEffort>(VALID_SUBAGENT_EFFORTS);
const SAFE_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parsePositiveInt(raw: unknown, min: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  return floored >= min ? floored : undefined;
}

function parseSubagentEffort(raw: unknown, fieldPath: string, warnings: string[]): SubagentEffort | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && VALID_SUBAGENT_EFFORT_SET.has(raw as SubagentEffort)) {
    return raw as SubagentEffort;
  }
  warnings.push(`Ignoring invalid effort "${String(raw)}" on ${fieldPath}`);
  return undefined;
}

function applySubagentProfileFields(
  name: string,
  entry: Record<string, unknown>,
  profile: SubagentProfileConfig,
  warnings: string[],
): boolean {
  let hasValid = false;
  if (entry.role !== undefined) {
    const normalizedRole = normalizeTeamSubagentRole(entry.role);
    if (normalizedRole) {
      profile.role = normalizedRole;
      hasValid = true;
    } else {
      warnings.push(`Ignoring invalid role "${String(entry.role)}" on subagents.profiles.${name}`);
    }
  }
  const model = typeof entry.model === "string" ? entry.model.trim() : "";
  if (model) { profile.model = model; hasValid = true; }
  const effort = parseSubagentEffort(entry.effort ?? entry.thinkingLevel, `subagents.profiles.${name}`, warnings);
  if (effort) { profile.effort = effort; hasValid = true; }
  const maxTurns = parsePositiveInt(entry.maxTurns, 1);
  if (maxTurns !== undefined) { profile.maxTurns = maxTurns; hasValid = true; }
  const timeoutMs = parsePositiveInt(entry.timeoutMs, 50);
  if (timeoutMs !== undefined) { profile.timeoutMs = timeoutMs; hasValid = true; }
  if (Array.isArray(entry.skills)) { profile.skills = normalizeStringArray(entry.skills); hasValid = true; }
  return hasValid;
}

export function markImplicitCapability(profile: SubagentProfileConfig): SubagentProfileConfig {
  Object.defineProperty(profile, "capabilityExplicit", {
    value: false,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return profile;
}

function normalizeSubagentProfile(
  name: string,
  entry: unknown,
  existing: SubagentProfileConfig | undefined,
  defaultCapability: SubagentCapability,
  warnings: string[],
): SubagentProfileConfig | null {
  if (typeof entry === "string") {
    return VALID_SUBAGENT_CAPABILITIES.has(entry as SubagentCapability)
      ? { ...existing, capability: entry as SubagentCapability }
      : null;
  }
  if (!isRecord(entry)) return null;

  let capability = existing?.capability ?? defaultCapability;
  let capabilityExplicit = existing !== undefined && existing.capabilityExplicit !== false;
  let hasValidField = false;

  if (entry.capability !== undefined) {
    if (typeof entry.capability !== "string" || !VALID_SUBAGENT_CAPABILITIES.has(entry.capability as SubagentCapability)) {
      warnings.push(`Ignoring subagents.profiles.${name}: invalid capability "${String(entry.capability)}"`);
      return null;
    }
    capability = entry.capability as SubagentCapability;
    capabilityExplicit = true;
    hasValidField = true;
  }

  const profile: SubagentProfileConfig = { ...existing, capability };
  if (applySubagentProfileFields(name, entry, profile, warnings)) hasValidField = true;
  if (!hasValidField) return null;
  return capabilityExplicit ? profile : markImplicitCapability(profile);
}

function hasExplicitProfileCapability(entry: unknown): boolean {
  return typeof entry === "string" || (isRecord(entry) && entry.capability !== undefined);
}

export function mergeSubagents(
  target: SubagentsConfig,
  raw: unknown,
  warnings: string[],
  explicitCapabilityProfiles: Set<string>,
): void {
  if (!isRecord(raw)) return;
  if (typeof raw.defaultCapability === "string" && VALID_SUBAGENT_CAPABILITIES.has(raw.defaultCapability as SubagentCapability)) {
    target.defaultCapability = raw.defaultCapability as SubagentCapability;
  }
  if (!isRecord(raw.profiles)) return;
  for (const [name, entry] of Object.entries(raw.profiles)) {
    if (!SAFE_PROFILE_NAME_RE.test(name) || name.includes("..")) continue;
    const existing = Object.hasOwn(target.profiles, name) ? target.profiles[name] : undefined;
    const normalized = normalizeSubagentProfile(name, entry, existing, target.defaultCapability, warnings);
    if (normalized) {
      target.profiles[name] = normalized;
      if (hasExplicitProfileCapability(entry)) explicitCapabilityProfiles.add(name);
    }
  }
}
