import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type ConfigResolveResult, DEFAULT_SKILL_BUDGET, type GateConfig, type GateTrigger,
  type MountsConfig, NON_EXECUTABLE_PI_KEYS, type ProtectedPathRule, type SkillBudgetConfig,
  type SkillTierRule, type SourceLayer, type SyncPiSettingsResult, type TeaEffectiveConfig,
} from "./config-schema.js";
import { mergeAutoUpdateConfig } from "./config/auto-update.js";
import { createDefaultCompactionCacheConfig, mergeCompactionCacheConfig } from "./config/compaction/config.js";
import { applyBundledPacks, mergeBundledExtensions } from "./config/bundled-packs.js";
import { applyUserAgentsMount } from "./config/user-agents.js";
import { mergeDisplayLayer } from "./config/display-config.js";
import { mergeModelsConfig } from "./config/model-groups.js";
import { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome } from "./config/paths/tea-paths.js";
import { syncPiSettingsFile } from "./config/pi-settings-sync.js";
import { mergePromptSuggestionConfig } from "./config/prompt-suggestion-config.js";
import { createDefaultAdvisorConfig, mergeAdvisorConfig } from "./config/advisor/config.js";
import { createEmptyRoutingConfig, mergeRoutingConfig } from "./config/routing/config.js";
import {
  createDefaultTeamConfig,
  detectLegacyTeamConfigErrors,
  mergeTeamConfig,
  validateMergedTeamConfig,
} from "./config/routing/team-config.js";
import { createDefaultWebConfig, mergeWebConfig } from "./config/web/config.js";
import { mergeSubagents } from "./config/subagent-config.js";
import { mergePrefixRulesConfig } from "./guard/shell/prefix-rules.js";
import { createDefaultTranslateConfig, mergeTranslateConfig } from "./tui/translate/config.js";
import { createDefaultVoiceConfig, mergeVoiceConfig } from "./tui/voice/config.js";

export * from "./config-schema.js";
export { resolveLocalConfigPath, resolveSharedConfigPath, resolveTeaHome };

const NON_EXECUTABLE_PI_KEY_SET = new Set<string>(NON_EXECUTABLE_PI_KEYS);
const PROJECT_ALLOWED_TOP_LEVEL_KEYS = new Set<string>(["gates", "protectedPaths"]);
const VALID_TRIGGERS = new Set<GateTrigger>(["before_settle", "pre_commit", "manual"]);

const DEFAULT_TEA_GUARD_GATE: GateConfig = {
  id: "tea-guard",
  command: ["tea-guard", "check", "--format", "agent"],
  triggers: ["pre_commit", "manual"],
  timeoutMs: 60_000,
  enabled: true,
  onMissing: "warn",
  sourceLayer: "default",
  requiresTrust: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalJson(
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
  if (typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)) {
    const floored = Math.floor(raw.timeoutMs);
    if (floored >= 1) out.timeoutMs = floored;
  }
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  if (raw.onMissing === "warn" || raw.onMissing === "block") out.onMissing = raw.onMissing;
  return out;
}

function mergeSettingValue(existing: unknown, incoming: unknown): unknown {
  if (isRecord(existing) && isRecord(incoming)) {
    return { ...existing, ...incoming };
  }
  return incoming;
}

function mergeGlobalPiSettings(target: Record<string, unknown>, raw: unknown, warnings: string[], layerName: string): void {
  if (!isRecord(raw)) return;
  for (const [key, value] of Object.entries(raw)) {
    if (!NON_EXECUTABLE_PI_KEY_SET.has(key)) {
      warnings.push(`Ignoring non-whitelisted piSettings key "${key}" from ${layerName} layer`);
      continue;
    }
    target[key] = mergeSettingValue(target[key], value);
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
  if (typeof raw.useUserAgents === "boolean") {
    target.useUserAgents = raw.useUserAgents;
  }
}

function parsePositiveInt(raw: unknown, min: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  return floored >= min ? floored : undefined;
}

function parseRunawayGuard(
  current: TeaEffectiveConfig["guardrails"]["runawayGuard"],
  raw: unknown,
): TeaEffectiveConfig["guardrails"]["runawayGuard"] | undefined {
  const baseThreshold = current?.threshold ?? 3;
  if (typeof raw === "boolean") return { enabled: raw, threshold: baseThreshold };
  if (!isRecord(raw)) return undefined;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : (current?.enabled ?? false);
  const rawThreshold = parsePositiveInt(raw.threshold, 2);
  const threshold = rawThreshold !== undefined ? Math.min(10, rawThreshold) : baseThreshold;
  return { enabled, threshold };
}

function mergeProtectedPathsList(effective: TeaEffectiveConfig, rawPaths: unknown, layer: "shared" | "local"): void {
  if (!Array.isArray(rawPaths)) return;
  const list = effective.guardrails.protectedPaths ?? [];
  for (const entry of rawPaths) {
    const rule = normalizeProtectedPathEntry(entry, layer);
    if (!rule) continue;
    const idx = list.findIndex((r) => r.glob === rule.glob);
    if (idx >= 0) list[idx] = rule;
    else list.push(rule);
  }
  effective.guardrails.protectedPaths = list;
}

function clampWatchdogMs(raw: unknown, fallback: number | undefined): number | undefined {
  const n = parsePositiveInt(raw, 5_000);
  return n !== undefined ? Math.min(3_600_000, n) : fallback;
}

function parseStreamInactivityWatchdog(
  current: TeaEffectiveConfig["guardrails"]["streamInactivityWatchdog"],
  raw: unknown,
): TeaEffectiveConfig["guardrails"]["streamInactivityWatchdog"] | undefined {
  if (typeof raw === "boolean") return raw;
  if (!isRecord(raw)) return undefined;
  const prevObj = isRecord(current) ? current : undefined;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : (prevObj ? prevObj.enabled !== false : current !== false);
  const idleMs = clampWatchdogMs(raw.idleMs, typeof prevObj?.idleMs === "number" ? prevObj.idleMs : undefined);
  const reasoningIdleMs = clampWatchdogMs(raw.reasoningIdleMs, typeof prevObj?.reasoningIdleMs === "number" ? prevObj.reasoningIdleMs : undefined);
  const keepaliveDeadMs = clampWatchdogMs(raw.keepaliveDeadMs, typeof prevObj?.keepaliveDeadMs === "number" ? prevObj.keepaliveDeadMs : undefined);
  return {
    enabled,
    ...(idleMs !== undefined ? { idleMs } : {}),
    ...(reasoningIdleMs !== undefined ? { reasoningIdleMs } : {}),
    ...(keepaliveDeadMs !== undefined ? { keepaliveDeadMs } : {}),
  };
}

const GUARDRAIL_BOOL_KEYS = [
  "gitWriteAuth",
  "secretDrop",
  "protectWorkflowState",
  "streamLoopGuard",
  "announcedNextStepNudge",
  "toolCallRepair",
  "deferredToolAutoActivate",
  "cacheControlFallback",
  "rtkBridge",
  "redactToolOutput",
] as const;

function parseToolOutputCapBytes(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  return floored <= 0 ? 0 : Math.min(2_097_152, Math.max(4_096, floored));
}

function mergeGuardrails(effective: TeaEffectiveConfig, raw: unknown, layer: "shared" | "local", warnings: string[], errors: string[]): void {
  if (!isRecord(raw)) return;
  if (typeof raw.readonly === "boolean") effective.guardrails.readonly = raw.readonly;
  else if (typeof raw.planReadonly === "boolean") effective.guardrails.readonly = raw.planReadonly;
  for (const key of GUARDRAIL_BOOL_KEYS) {
    if (typeof raw[key] === "boolean") effective.guardrails[key] = raw[key];
  }
  const capBytes = parseToolOutputCapBytes(raw.toolOutputCapBytes);
  if (capBytes !== undefined) effective.guardrails.toolOutputCapBytes = capBytes;
  const watchdog = parseStreamInactivityWatchdog(effective.guardrails.streamInactivityWatchdog, raw.streamInactivityWatchdog);
  if (watchdog !== undefined) effective.guardrails.streamInactivityWatchdog = watchdog;
  if (raw.staleWriteCheck === "off" || raw.staleWriteCheck === "warn" || raw.staleWriteCheck === "block") effective.guardrails.staleWriteCheck = raw.staleWriteCheck;
  const runaway = parseRunawayGuard(effective.guardrails.runawayGuard, raw.runawayGuard);
  if (runaway) effective.guardrails.runawayGuard = runaway;
  mergeProtectedPathsList(effective, raw.protectedPaths, layer);
  mergePrefixRulesConfig(effective.guardrails, raw.prefixRules, layer, warnings, errors);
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

function appendUniqueStrings(target: string[] | undefined, incoming: unknown): string[] {
  const base = target ? [...target] : [];
  const seen = new Set(base);
  for (const item of normalizeStringArray(incoming)) {
    if (!seen.has(item)) {
      seen.add(item);
      base.push(item);
    }
  }
  return base;
}

function mergeMountsAppend(target: MountsConfig, raw: unknown): void {
  if (!isRecord(raw)) return;
  if (Array.isArray(raw.rules)) target.rules = appendUniqueStrings(target.rules, raw.rules);
  if (Array.isArray(raw.skills)) target.skills = appendUniqueStrings(target.skills, raw.skills);
  if (Array.isArray(raw.agents)) target.agents = appendUniqueStrings(target.agents, raw.agents);
  if (Array.isArray(raw.packs)) target.packs = appendUniqueStrings(target.packs, raw.packs);
  if (Array.isArray(raw.skillTiers)) {
    for (const item of raw.skillTiers) {
      const rule = normalizeSkillTierRule(item);
      if (rule) target.skillTiers.push(rule);
    }
  }
}

function mergeGlobalLayer(
  effective: TeaEffectiveConfig,
  raw: Record<string, unknown>,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
  explicitCapabilityProfiles: Set<string>,
  thinkingSyncState: { explicitHide?: boolean },
  teaStackState: { explicit?: boolean },
  useUserAgentsState: { explicit?: boolean },
): void {
  mergeGlobalPiSettings(effective.piSettings, raw.piSettings, warnings, layer);
  if (isRecord(raw.bundledExtensions) && typeof raw.bundledExtensions.teaStack === "boolean") {
    teaStackState.explicit = true;
  }
  if (isRecord(raw.mounts) && typeof raw.mounts.useUserAgents === "boolean") {
    useUserAgentsState.explicit = true;
  }
  mergeBundledExtensions(effective.bundledExtensions, raw.bundledExtensions);
  mergeDisplayLayer(effective.display, raw, thinkingSyncState);
  mergePromptSuggestionConfig(effective.promptSuggestion, raw.promptSuggestion);
  mergeAutoUpdateConfig(effective.autoUpdate, raw.autoUpdate);
  mergeCompactionCacheConfig(effective.compactionCache, raw.compactionCache, warnings, layer);
  mergeModelsConfig(effective.models, raw.models);
  mergeTeamConfig(effective.team, raw.team, layer, warnings, errors);
  detectLegacyTeamConfigErrors(raw, layer, errors);
  mergeRoutingConfig(effective.routing, raw.routing, layer, warnings, errors);
  mergeWebConfig(effective.web, raw.web, layer, warnings, errors);
  mergeAdvisorConfig(effective.advisor, raw.advisor, layer, warnings, errors);
  mergeVoiceConfig(effective.voice, raw.voice, layer, warnings, errors);
  mergeTranslateConfig(effective.translate, raw.translate, layer, warnings, errors);
  mergeMounts(effective.mounts, raw.mounts);
  mergeMountsAppend(effective.mounts, raw.mountsAppend);
  mergeSubagents(effective.subagents, raw.subagents, warnings, explicitCapabilityProfiles);
  mergeGuardrails(effective, raw.guardrails, layer, warnings, errors);
  mergeGlobalGates(effective, raw.gates, layer);
}

function stripDisallowedProjectKeys(raw: Record<string, unknown>, warnings: string[]): void {
  for (const key of Object.keys(raw)) {
    if (!PROJECT_ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      warnings.push(`Security strip: disallowed project config top-level key "${key}" ignored`);
    }
  }
}

function mergeProjectGateTimeout(
  existing: GateConfig,
  incomingTimeoutMs: number | undefined,
  warnings: string[],
): void {
  if (incomingTimeoutMs === undefined) return;
  if (existing.sourceLayer !== "project") {
    warnings.push(`Security strip: project config cannot override timeoutMs for higher-trust gate "${existing.id}"`);
    return;
  }
  existing.timeoutMs = Math.min(existing.timeoutMs, incomingTimeoutMs);
}

function mergeExistingProjectGate(
  existing: GateConfig,
  normalized: NonNullable<ReturnType<typeof normalizeGateEntry>>,
  warnings: string[],
): void {
  // Monotonic gates: project layer cannot toggle enabled, weaken onMissing, drop triggers, or escalate command/auto-triggers without Trust
  if (normalized.enabled === false && existing.enabled) {
    warnings.push(`Security strip: project config cannot disable higher-trust gate "${existing.id}"`);
  } else if (normalized.enabled === true && !existing.enabled) {
    warnings.push(`Security strip: project config cannot enable disabled higher-trust gate "${existing.id}"`);
  }
  if (normalized.onMissing === "warn" && existing.onMissing === "block") {
    warnings.push(`Security strip: project config cannot weaken onMissing for gate "${existing.id}"`);
  } else if (normalized.onMissing === "block") {
    existing.onMissing = "block";
  }
  if (normalized.triggers && normalized.triggers.length > 0) {
    if (normalized.triggers.some((t) => t !== "manual" && !existing.triggers.includes(t))) {
      existing.requiresTrust = true;
    }
    existing.triggers = [...new Set([...existing.triggers, ...normalized.triggers])];
  }
  if (normalized.command && JSON.stringify(normalized.command) !== JSON.stringify(existing.command)) {
    existing.command = normalized.command;
    existing.sourceLayer = "project";
    existing.requiresTrust = true;
  }
  mergeProjectGateTimeout(existing, normalized.timeoutMs, warnings);
}

function mergeProjectGates(effective: TeaEffectiveConfig, rawGates: unknown, warnings: string[]): void {
  if (!Array.isArray(rawGates)) return;
  for (const entry of rawGates) {
    const normalized = normalizeGateEntry(entry, "project");
    if (!normalized) continue;
    const existing = effective.gates.find((g) => g.id === normalized.id);
    if (existing) {
      mergeExistingProjectGate(existing, normalized, warnings);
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

function mergeProjectProtectedPaths(
  effective: TeaEffectiveConfig,
  rawProtectedPaths: unknown,
  warnings: string[],
): void {
  if (!Array.isArray(rawProtectedPaths)) return;
  const list = effective.guardrails.protectedPaths ?? [];
  for (const entry of rawProtectedPaths) {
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

function sanitizeAndMergeProjectLayer(
  effective: TeaEffectiveConfig,
  raw: Record<string, unknown>,
  warnings: string[],
): void {
  stripDisallowedProjectKeys(raw, warnings);
  mergeProjectGates(effective, raw.gates, warnings);
  mergeProjectProtectedPaths(effective, raw.protectedPaths, warnings);
}

function buildGlobalEffective(teaHome: string, env: NodeJS.ProcessEnv): ConfigResolveResult & { explicitThinkingHide?: boolean } {
  const sources: string[] = ["default"];
  const warnings: string[] = [];
  const errors: string[] = [];
  const explicitCapabilityProfiles = new Set<string>();
  const thinkingSyncState: { explicitHide?: boolean } = {};
  const teaStackState: { explicit?: boolean } = {};
  const useUserAgentsState: { explicit?: boolean } = {};
  const effective: TeaEffectiveConfig = {
    teaHome,
    piSettings: {},
    bundledExtensions: { plan: true, goal: true, teaConfig: true, teaStack: true, teaMcp: true, teaGuard: true, teaMemory: true, teaWorkflow: true, teaLens: true },
    display: { tools: "compact", thinking: "collapsed", narration: "auto" },
    promptSuggestion: { enabled: true },
    autoUpdate: { enabled: true },
    compactionCache: createDefaultCompactionCacheConfig(),
    models: { groups: [] },
    team: createDefaultTeamConfig(),
    routing: createEmptyRoutingConfig(),
    web: createDefaultWebConfig(),
    advisor: createDefaultAdvisorConfig(),
    voice: createDefaultVoiceConfig(),
    translate: createDefaultTranslateConfig(),
    mounts: { rules: [], skills: [], agents: [], packs: [], skillTiers: [], skillBudget: { ...DEFAULT_SKILL_BUDGET }, useUserAgents: true },
    guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, streamLoopGuard: true, announcedNextStepNudge: true, toolCallRepair: true, deferredToolAutoActivate: true, toolOutputCapBytes: 0, streamInactivityWatchdog: true, cacheControlFallback: true, rtkBridge: false, redactToolOutput: false, staleWriteCheck: "off", runawayGuard: { enabled: false, threshold: 3 }, protectedPaths: [], prefixRules: [] },
    subagents: { defaultCapability: "readonly", profiles: {} },
    gates: [{ ...DEFAULT_TEA_GUARD_GATE, command: [...DEFAULT_TEA_GUARD_GATE.command], triggers: [...DEFAULT_TEA_GUARD_GATE.triggers] }],
  };

  const sharedPath = resolveSharedConfigPath(teaHome, env);
  const sharedRaw = readOptionalJson(sharedPath, warnings, errors);
  if (sharedRaw) {
    sources.push(sharedPath);
    mergeGlobalLayer(effective, sharedRaw, "shared", warnings, errors, explicitCapabilityProfiles, thinkingSyncState, teaStackState, useUserAgentsState);
  }

  const localPath = resolveLocalConfigPath(teaHome);
  const localRaw = readOptionalJson(localPath, warnings, errors);
  if (localRaw) {
    sources.push(localPath);
    mergeGlobalLayer(effective, localRaw, "local", warnings, errors, explicitCapabilityProfiles, thinkingSyncState, teaStackState, useUserAgentsState);
  }

  validateMergedTeamConfig(effective.team, errors);
  applyUserAgentsMount(effective, Boolean(teaStackState.explicit), Boolean(useUserAgentsState.explicit), warnings, env);
  applyBundledPacks(effective, explicitCapabilityProfiles, warnings);
  return { effective, sources, warnings, errors, explicitThinkingHide: thinkingSyncState.explicitHide };
}

export function resolveEffectiveConfig(
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ConfigResolveResult {
  const { effective, sources, warnings, errors } = buildGlobalEffective(teaHome, env);
  const projectPath = join(resolve(cwd), ".tea", "config.json");
  const projectRaw = readOptionalJson(projectPath, warnings, errors);
  if (projectRaw) {
    sources.push(projectPath);
    sanitizeAndMergeProjectLayer(effective, projectRaw, warnings);
  }
  return { effective, sources, warnings, errors };
}

export async function syncGlobalPiSettings(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SyncPiSettingsResult> {
  const { effective, warnings, explicitThinkingHide } = buildGlobalEffective(teaHome, env);
  return syncPiSettingsFile({ teaHome, effective, warnings, explicitThinkingHide });
}
