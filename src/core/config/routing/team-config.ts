import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type SubagentEffort,
  TEAM_ROLE_KEYS,
  type TeamConfig,
  type TeamPlanHandoffMode,
  type TeamRoleKey,
  type TeamSlotConfig,
  VALID_SUBAGENT_EFFORTS,
} from "../../config-schema.js";
import { VIRTUAL_ROUTE_PROVIDER } from "./config.js";

const VALID_EFFORT_SET = new Set<SubagentEffort>(VALID_SUBAGENT_EFFORTS);
const VALID_HANDOFF_MODES = new Set<TeamPlanHandoffMode>(["compact", "keep"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultTeamConfig(): TeamConfig {
  return {};
}

export function parseTeaRouteIdFromRef(modelRef: string): string | undefined {
  const trimmed = modelRef.trim();
  const prefix = `${VIRTUAL_ROUTE_PROVIDER}/`;
  if (trimmed.length <= prefix.length) return undefined;
  if (trimmed.slice(0, prefix.length).toLowerCase() !== prefix) return undefined;
  const routeId = trimmed.slice(prefix.length).trim();
  return routeId || undefined;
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

  for (const role of TEAM_ROLE_KEYS) {
    if (!Object.hasOwn(raw, role)) continue;
    const parsed = parseTeamSlotEntry(raw[role], `team.${role}`, layer, warnings, errors);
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
      errors.push(`Invalid team.planHandoff "${String(handoff)}" in ${layer} layer: expected "compact" or "keep".`);
    }
  }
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

  return { team, warnings, errors };
}

export interface TeamLayerPresence {
  readonly shared: Partial<Record<TeamRoleKey, boolean>>;
  readonly local: Partial<Record<TeamRoleKey, boolean>>;
}

export function inspectTeamRoleLayerSources(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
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
    for (const role of TEAM_ROLE_KEYS) {
      if (Object.hasOwn(raw.team, role) && raw.team[role] !== null && raw.team[role] !== undefined) {
        out[role] = true;
      }
    }
  };
  readKeys(sharedPath, shared);
  readKeys(localPath, local);
  return { shared, local };
}
