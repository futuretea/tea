import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AdapterConfig,
  type AdapterHook,
  type ConfigResolveResult,
  DEFAULT_SKILL_BUDGET,
  type GateConfig,
  type GateTrigger,
  type MountsConfig,
  NON_EXECUTABLE_PI_KEYS,
  type ProtectedPathRule,
  type SkillBudgetConfig,
  type SkillTierRule,
  type SourceLayer,
  type SubagentCapability,
  type SubagentEffort,
  type SubagentProfileConfig,
  type SubagentsConfig,
  type SyncPiSettingsResult,
  type TeaEffectiveConfig,
  VALID_SUBAGENT_EFFORTS,
} from "./config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "./fs-atomic.js";

export * from "./config-schema.js";

const NON_EXECUTABLE_PI_KEY_SET = new Set<string>(NON_EXECUTABLE_PI_KEYS);
const PROJECT_ALLOWED_TOP_LEVEL_KEYS = new Set<string>(["gates", "adapters", "protectedPaths"]);
const VALID_TRIGGERS = new Set<GateTrigger>(["before_settle", "pre_commit", "manual"]);
const VALID_ADAPTER_HOOKS = new Set<AdapterHook>(["status", "prompt", "verify"]);
const VALID_SUBAGENT_CAPABILITIES = new Set<SubagentCapability>(["readonly", "readonly-shell", "shell", "write"]);
const VALID_SUBAGENT_EFFORT_SET = new Set<SubagentEffort>(VALID_SUBAGENT_EFFORTS);
const SAFE_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const DEFAULT_TEA_GUARD_GATE: GateConfig = {
  id: "tea-guard",
  command: ["tea-guard", "check", "--format", "agent"],
  triggers: ["before_settle", "pre_commit", "manual"],
  timeoutMs: 60_000,
  enabled: true,
  onMissing: "warn",
  sourceLayer: "default",
  requiresTrust: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalJson(filePath: string, warnings: string[]): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isRecord(parsed)) {
      warnings.push(`Ignoring non-object config file: ${filePath}`);
      return null;
    }
    return parsed;
  } catch (err) {
    warnings.push(`Failed to parse config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export function resolveTeaHome(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  const override = env.TEA_HOME?.trim();
  if (override) return resolve(override);
  return join(homeDir, ".tea");
}

function normalizeTriggers(raw: unknown, fallback: GateTrigger[]): GateTrigger[] {
  if (!Array.isArray(raw)) return [...fallback];
  const valid = raw.filter((item): item is GateTrigger => typeof item === "string" && VALID_TRIGGERS.has(item as GateTrigger));
  return valid.length > 0 ? [...new Set(valid)] : [...fallback];
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function normalizeGateEntry(raw: unknown, layer: SourceLayer): Partial<GateConfig> & { id: string } | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  const out: Partial<GateConfig> & { id: string } = { id: raw.id.trim(), sourceLayer: layer };
  if (Array.isArray(raw.command)) {
    const argv = raw.command.filter((c): c is string => typeof c === "string" && c.length > 0);
    if (argv.length > 0) out.command = argv;
  }
  if (Array.isArray(raw.triggers)) out.triggers = normalizeTriggers(raw.triggers, []);
  if (typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0) {
    out.timeoutMs = Math.floor(raw.timeoutMs);
  }
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  if (raw.onMissing === "warn" || raw.onMissing === "block") out.onMissing = raw.onMissing;
  return out;
}

function normalizeAdapterEntry(raw: unknown, layer: SourceLayer): AdapterConfig | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.scriptPath !== "string" || !raw.scriptPath.trim()) return null;
  const command = normalizeStringArray(raw.command);
  if (command.length === 0) return null;
  const hooks = Array.isArray(raw.hooks)
    ? raw.hooks.filter((h): h is AdapterHook => typeof h === "string" && VALID_ADAPTER_HOOKS.has(h as AdapterHook))
    : (["status", "prompt", "verify"] as AdapterHook[]);
  const timeoutMs =
    typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? Math.floor(raw.timeoutMs)
      : 10_000;
  return {
    id: raw.id.trim(),
    scriptPath: raw.scriptPath.trim(),
    command,
    hooks: hooks.length > 0 ? [...new Set(hooks)] : ["status"],
    timeoutMs,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    sourceLayer: layer,
    requiresTrust: true,
  };
}

function mergeGlobalPiSettings(target: Record<string, unknown>, raw: unknown, warnings: string[], layerName: string): void {
  if (!isRecord(raw)) return;
  for (const [key, value] of Object.entries(raw)) {
    if (!NON_EXECUTABLE_PI_KEY_SET.has(key)) {
      warnings.push(`Ignoring non-whitelisted piSettings key "${key}" from ${layerName} layer`);
      continue;
    }
    target[key] = value;
  }
}

function normalizeProtectedPathEntry(raw: unknown, layer: SourceLayer): ProtectedPathRule | null {
  if (typeof raw === "string") {
    const glob = raw.trim();
    return glob ? { glob, sourceLayer: layer } : null;
  }
  if (!isRecord(raw) || typeof raw.glob !== "string" || raw.glob.trim().length === 0) return null;
  const reason = typeof raw.reason === "string" && raw.reason.trim().length > 0 ? raw.reason.trim() : undefined;
  return { glob: raw.glob.trim(), reason, sourceLayer: layer };
}

function normalizeFrontmatterMatch(raw: Record<string, unknown>): Record<string, string | boolean | string[]> {
  const fm: Record<string, string | boolean | string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" || typeof v === "boolean") fm[k] = v;
    else if (Array.isArray(v)) fm[k] = v.filter((x): x is string => typeof x === "string");
  }
  return fm;
}

function normalizeSkillTierRule(item: unknown): SkillTierRule | null {
  if (!isRecord(item) || !isRecord(item.match)) return null;
  if (item.tier !== "always" && item.tier !== "manual" && item.tier !== "disabled") return null;
  const match: SkillTierRule["match"] = {};
  if (typeof item.match.pathGlob === "string") match.pathGlob = item.match.pathGlob;
  if (typeof item.match.nameGlob === "string") match.nameGlob = item.match.nameGlob;
  if (typeof item.match.nameListFile === "string" && item.match.nameListFile.trim().length > 0) {
    match.nameListFile = item.match.nameListFile.trim();
  }
  if (isRecord(item.match.frontmatter)) {
    match.frontmatter = normalizeFrontmatterMatch(item.match.frontmatter);
  }
  return { match, tier: item.tier };
}

function mergeSkillBudget(current: Partial<SkillBudgetConfig> | undefined, raw: Record<string, unknown>): SkillBudgetConfig {
  const nextCount = parsePositiveInt(raw.maxAlwaysCount, 1);
  const nextChars = parsePositiveInt(raw.maxAlwaysChars, 1);
  return {
    maxAlwaysCount: nextCount ?? current?.maxAlwaysCount ?? DEFAULT_SKILL_BUDGET.maxAlwaysCount,
    maxAlwaysChars: nextChars ?? current?.maxAlwaysChars ?? DEFAULT_SKILL_BUDGET.maxAlwaysChars,
  };
}

function mergeMounts(target: MountsConfig, raw: unknown): void {
  if (!isRecord(raw)) return;
  if (Array.isArray(raw.rules)) target.rules = normalizeStringArray(raw.rules);
  if (Array.isArray(raw.skills)) target.skills = normalizeStringArray(raw.skills);
  if (Array.isArray(raw.agents)) target.agents = normalizeStringArray(raw.agents);
  if (Array.isArray(raw.packs)) target.packs = normalizeStringArray(raw.packs);
  if (Array.isArray(raw.skillTiers)) {
    const validRules: SkillTierRule[] = [];
    for (const item of raw.skillTiers) {
      const rule = normalizeSkillTierRule(item);
      if (rule) validRules.push(rule);
    }
    target.skillTiers = validRules;
  }
  if (isRecord(raw.skillBudget)) {
    target.skillBudget = mergeSkillBudget(target.skillBudget, raw.skillBudget);
  }
}

function parsePositiveInt(raw: unknown, min: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  return floored >= min ? floored : undefined;
}

function parseSubagentEffort(raw: unknown, profileName: string, warnings: string[]): SubagentEffort | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && VALID_SUBAGENT_EFFORT_SET.has(raw as SubagentEffort)) {
    return raw as SubagentEffort;
  }
  warnings.push(`Ignoring invalid effort "${String(raw)}" on subagents.profiles.${profileName}`);
  return undefined;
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
  let hasValidField = false;

  if (entry.capability !== undefined) {
    if (typeof entry.capability !== "string" || !VALID_SUBAGENT_CAPABILITIES.has(entry.capability as SubagentCapability)) {
      warnings.push(`Ignoring subagents.profiles.${name}: invalid capability "${String(entry.capability)}"`);
      return null;
    }
    capability = entry.capability as SubagentCapability;
    hasValidField = true;
  }

  const profile: SubagentProfileConfig = { ...existing, capability };
  const model = typeof entry.model === "string" ? entry.model.trim() : "";
  if (model) {
    profile.model = model;
    hasValidField = true;
  }
  const effort = parseSubagentEffort(entry.effort ?? entry.thinkingLevel, name, warnings);
  if (effort) {
    profile.effort = effort;
    hasValidField = true;
  }
  const maxTurns = parsePositiveInt(entry.maxTurns, 1);
  if (maxTurns !== undefined) {
    profile.maxTurns = maxTurns;
    hasValidField = true;
  }
  const timeoutMs = parsePositiveInt(entry.timeoutMs, 50);
  if (timeoutMs !== undefined) {
    profile.timeoutMs = timeoutMs;
    hasValidField = true;
  }

  return hasValidField ? profile : null;
}

function mergeSubagents(target: SubagentsConfig, raw: unknown, warnings: string[]): void {
  if (!isRecord(raw)) return;
  if (typeof raw.defaultCapability === "string" && VALID_SUBAGENT_CAPABILITIES.has(raw.defaultCapability as SubagentCapability)) {
    target.defaultCapability = raw.defaultCapability as SubagentCapability;
  }
  if (!isRecord(raw.profiles)) return;
  for (const [name, entry] of Object.entries(raw.profiles)) {
    if (!SAFE_PROFILE_NAME_RE.test(name) || name.includes("..")) continue;
    const existing = Object.hasOwn(target.profiles, name) ? target.profiles[name] : undefined;
    const normalized = normalizeSubagentProfile(name, entry, existing, target.defaultCapability, warnings);
    if (normalized) target.profiles[name] = normalized;
  }
}

function mergeGuardrails(effective: TeaEffectiveConfig, raw: unknown, layer: "shared" | "local"): void {
  if (!isRecord(raw)) return;
  if (typeof raw.planReadonly === "boolean") effective.guardrails.planReadonly = raw.planReadonly;
  if (typeof raw.gitWriteAuth === "boolean") effective.guardrails.gitWriteAuth = raw.gitWriteAuth;
  if (typeof raw.secretDrop === "boolean") effective.guardrails.secretDrop = raw.secretDrop;
  if (!Array.isArray(raw.protectedPaths)) return;
  const list = effective.guardrails.protectedPaths ?? [];
  for (const entry of raw.protectedPaths) {
    const rule = normalizeProtectedPathEntry(entry, layer);
    if (!rule) continue;
    const idx = list.findIndex((r) => r.glob === rule.glob);
    if (idx >= 0) list[idx] = rule;
    else list.push(rule);
  }
  effective.guardrails.protectedPaths = list;
}

function applyGateOverrides(
  existing: GateConfig,
  normalized: Partial<GateConfig> & { id: string },
  layer: "shared" | "local",
): void {
  if (normalized.command) existing.command = normalized.command;
  if (normalized.triggers && normalized.triggers.length > 0) existing.triggers = normalized.triggers;
  if (normalized.timeoutMs !== undefined) existing.timeoutMs = normalized.timeoutMs;
  if (normalized.enabled !== undefined) existing.enabled = normalized.enabled;
  if (normalized.onMissing !== undefined) existing.onMissing = normalized.onMissing;
  existing.sourceLayer = layer;
}

function mergeGlobalGates(effective: TeaEffectiveConfig, raw: unknown, layer: "shared" | "local"): void {
  if (!Array.isArray(raw)) return;
  for (const entry of raw) {
    const normalized = normalizeGateEntry(entry, layer);
    if (!normalized) continue;
    const existing = effective.gates.find((g) => g.id === normalized.id);
    if (existing) {
      applyGateOverrides(existing, normalized, layer);
      continue;
    }
    if (normalized.command && normalized.command.length > 0) {
      effective.gates.push({
        id: normalized.id,
        command: normalized.command,
        triggers: normalized.triggers?.length ? normalized.triggers : ["before_settle", "manual"],
        timeoutMs: normalized.timeoutMs ?? 60_000,
        enabled: normalized.enabled ?? true,
        onMissing: normalized.onMissing ?? "block",
        sourceLayer: layer,
        requiresTrust: false,
      });
    }
  }
}

function mergeGlobalAdapters(effective: TeaEffectiveConfig, raw: unknown, layer: "shared" | "local"): void {
  if (!Array.isArray(raw)) return;
  for (const entry of raw) {
    const adapter = normalizeAdapterEntry(entry, layer);
    if (!adapter) continue;
    const idx = effective.adapters.findIndex((a) => a.id === adapter.id);
    if (idx >= 0) effective.adapters[idx] = adapter;
    else effective.adapters.push(adapter);
  }
}

function mergeGlobalLayer(
  effective: TeaEffectiveConfig,
  raw: Record<string, unknown>,
  layer: "shared" | "local",
  warnings: string[],
): void {
  mergeGlobalPiSettings(effective.piSettings, raw.piSettings, warnings, layer);
  mergeMounts(effective.mounts, raw.mounts);
  mergeSubagents(effective.subagents, raw.subagents, warnings);
  mergeGuardrails(effective, raw.guardrails, layer);
  mergeGlobalGates(effective, raw.gates, layer);
  mergeGlobalAdapters(effective, raw.adapters, layer);
}

function sanitizeAndMergeProjectLayer(
  effective: TeaEffectiveConfig,
  raw: Record<string, unknown>,
  warnings: string[],
): void {
  for (const key of Object.keys(raw)) {
    if (!PROJECT_ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      warnings.push(`Security strip: disallowed project config top-level key "${key}" ignored`);
    }
  }

  if (Array.isArray(raw.gates)) {
    for (const entry of raw.gates) {
      const normalized = normalizeGateEntry(entry, "project");
      if (!normalized) continue;
      const existing = effective.gates.find((g) => g.id === normalized.id);
      if (existing) {
        // Monotonic gates: project layer cannot disable, weaken onMissing, drop triggers, or silently swap command without Trust
        if (normalized.enabled === false && existing.enabled) {
          warnings.push(`Security strip: project config cannot disable higher-trust gate "${existing.id}"`);
        } else if (normalized.enabled === true) {
          existing.enabled = true;
        }
        if (normalized.onMissing === "warn" && existing.onMissing === "block") {
          warnings.push(`Security strip: project config cannot weaken onMissing for gate "${existing.id}"`);
        } else if (normalized.onMissing === "block") {
          existing.onMissing = "block";
        }
        if (normalized.triggers && normalized.triggers.length > 0) {
          existing.triggers = [...new Set([...existing.triggers, ...normalized.triggers])];
        }
        if (normalized.command && JSON.stringify(normalized.command) !== JSON.stringify(existing.command)) {
          existing.command = normalized.command;
          existing.sourceLayer = "project";
          existing.requiresTrust = true;
        }
        if (normalized.timeoutMs !== undefined) {
          existing.timeoutMs = Math.min(existing.timeoutMs, normalized.timeoutMs);
        }
      } else if (normalized.command && normalized.command.length > 0) {
        effective.gates.push({
          id: normalized.id,
          command: normalized.command,
          triggers: normalized.triggers && normalized.triggers.length > 0 ? normalized.triggers : ["before_settle", "manual"],
          timeoutMs: normalized.timeoutMs ?? 60_000,
          enabled: normalized.enabled ?? true,
          onMissing: normalized.onMissing ?? "block",
          sourceLayer: "project",
          requiresTrust: true,
        });
      }
    }
  }

  if (Array.isArray(raw.adapters)) {
    for (const entry of raw.adapters) {
      const adapter = normalizeAdapterEntry(entry, "project");
      if (!adapter) continue;
      const existing = effective.adapters.find((a) => a.id === adapter.id);
      if (existing && existing.sourceLayer !== "project") {
        warnings.push(
          `Security strip: project config cannot disable or override higher-trust adapter "${adapter.id}"`,
        );
        continue;
      }
      if (existing) {
        const idx = effective.adapters.indexOf(existing);
        effective.adapters[idx] = adapter;
      } else {
        effective.adapters.push(adapter);
      }
    }
  }

  if (Array.isArray(raw.protectedPaths)) {
    const list = effective.guardrails.protectedPaths ?? [];
    for (const entry of raw.protectedPaths) {
      const rule = normalizeProtectedPathEntry(entry, "project");
      if (!rule) continue;
      const existing = list.find((r) => r.glob === rule.glob);
      if (existing && existing.sourceLayer !== "project") {
        warnings.push(
          `Security strip: project config cannot override higher-trust protectedPath "${rule.glob}"`,
        );
        continue;
      }
      if (!existing) list.push(rule);
    }
    effective.guardrails.protectedPaths = list;
  }
}

function buildGlobalEffective(teaHome: string, env: NodeJS.ProcessEnv): ConfigResolveResult {
  const sources: string[] = ["default"];
  const warnings: string[] = [];
  const effective: TeaEffectiveConfig = {
    teaHome,
    piSettings: {},
    mounts: { rules: [], skills: [], agents: [], packs: [], skillTiers: [], skillBudget: { ...DEFAULT_SKILL_BUDGET } },
    guardrails: { planReadonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
    subagents: { defaultCapability: "readonly", profiles: {} },
    gates: [{ ...DEFAULT_TEA_GUARD_GATE, command: [...DEFAULT_TEA_GUARD_GATE.command], triggers: [...DEFAULT_TEA_GUARD_GATE.triggers] }],
    adapters: [],
  };

  const sharedPath = env.TEA_CONFIG?.trim() ? resolve(env.TEA_CONFIG.trim()) : join(teaHome, "tea.config.json");
  const sharedRaw = readOptionalJson(sharedPath, warnings);
  if (sharedRaw) {
    sources.push(sharedPath);
    mergeGlobalLayer(effective, sharedRaw, "shared", warnings);
  }

  const localPath = join(teaHome, "tea.local.json");
  const localRaw = readOptionalJson(localPath, warnings);
  if (localRaw) {
    sources.push(localPath);
    mergeGlobalLayer(effective, localRaw, "local", warnings);
  }

  return { effective, sources, warnings };
}

export function resolveEffectiveConfig(
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ConfigResolveResult {
  const { effective, sources, warnings } = buildGlobalEffective(teaHome, env);
  const projectPath = join(resolve(cwd), ".tea", "config.json");
  const projectRaw = readOptionalJson(projectPath, warnings);
  if (projectRaw) {
    sources.push(projectPath);
    sanitizeAndMergeProjectLayer(effective, projectRaw, warnings);
  }
  return { effective, sources, warnings };
}

export async function syncGlobalPiSettings(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SyncPiSettingsResult> {
  const { effective, warnings } = buildGlobalEffective(teaHome, env);
  const settingsPath = join(teaHome, "settings.json");
  createIfMissingAtomicWx(settingsPath, "{}\n");

  const release = await acquireFileLockWithBackoff(settingsPath);
  try {
    // Keep critical section completely synchronous so Pi's synchronous FileSettingsStorage never starves.
    let current: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (isRecord(parsed)) current = { ...parsed };
    } catch {
      warnings.push(`Resetting unreadable Pi settings file at ${settingsPath}`);
    }

    const syncedKeys: string[] = [];
    for (const [key, value] of Object.entries(effective.piSettings)) {
      if (!NON_EXECUTABLE_PI_KEY_SET.has(key)) continue;
      current[key] = value;
      syncedKeys.push(key);
    }

    atomicWriteJsonFile(settingsPath, current);
    return { settingsPath, syncedKeys, warnings };
  } finally {
    release();
  }
}
