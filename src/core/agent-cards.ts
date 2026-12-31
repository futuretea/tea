import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Skill, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type {
  MountsConfig,
  RouteDefinitionConfig,
  SubagentCapability,
  SubagentEffort,
  SubagentsConfig,
  TeamSubagentRole,
} from "./config-schema.js";
import { isBundledPackPath } from "./config/bundled-packs.js";
import { isVirtualModelLike } from "./config/routing/config.js";
import { parseTeaRouteIdFromRef } from "./config/routing/team-config.js";
import { resolveTeamTargetModel } from "./config/routing/team-resolver.js";
import {
  BUILTIN_TEAM_AGENT_CARDS,
  extractSkillFrontmatterRole,
  inferTeamSubagentRole,
  normalizeTeamSubagentRole,
} from "./config/routing/team-roles.js";
import { type ResolvedMounts, evaluateSkillTier, expandMountPacks } from "./mounts.js";
import { type UnifiedSessionSkills, discoverUnifiedSessionSkills } from "./native-skills.js";

export const MAX_SUBAGENT_GRANTED_SKILLS = 5;
export const MAX_GRANTED_SKILL_CHARS = 32_000;
export const MAX_TOTAL_GRANTED_SKILL_CHARS = 64_000;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VALID_CARD_CAPABILITIES = new Set<SubagentCapability>(["readonly", "readonly-shell", "shell", "write"]);

function isSafeIdentifier(name: string): boolean {
  return SAFE_NAME_RE.test(name) && !name.includes("..");
}

export interface DiscoveredAgentCard {
  name: string;
  description: string;
  filePath: string;
  body: string;
  frontmatter: Record<string, unknown>;
  capability: SubagentCapability;
  teamRole?: TeamSubagentRole;
  builtin?: boolean;
  model?: string;
  effort?: SubagentEffort;
  maxTurns?: number;
  timeoutMs?: number;
  defaultSkills?: string[];
}

export interface ResolvedAgentCards {
  agents: DiscoveredAgentCard[];
  byName: Map<string, DiscoveredAgentCard>;
  warnings: string[];
}

export interface GrantedSkillContent {
  name: string;
  filePath: string;
  content: string;
  teamRole?: TeamSubagentRole;
}

export interface ResolveGrantedSkillsResult {
  granted: GrantedSkillContent[];
  skipped: Array<{ name: string; reason: string }>;
}

function expandHome(rawPath: string, cwd: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return join(homeDir, trimmed.slice(2));
  return resolve(cwd, trimmed);
}

function collectAgentCardFiles(resolvedPath: string, warnings: string[]): string[] {
  let st;
  try {
    st = statSync(resolvedPath);
  } catch (err) {
    warnings.push(`Failed to stat mounted agents path ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  if (st.isFile()) {
    return resolvedPath.endsWith(".md") ? [resolvedPath] : [];
  }
  if (!st.isDirectory()) return [];

  let entries;
  try {
    entries = readdirSync(resolvedPath, { withFileTypes: true });
  } catch (err) {
    warnings.push(`Failed to read mounted agents directory ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
    const candidate = join(resolvedPath, entry.name);
    let isFile = entry.isFile();
    if (!isFile && entry.isSymbolicLink()) {
      try {
        isFile = statSync(candidate).isFile();
      } catch {
        isFile = false;
      }
    }
    if (isFile) files.push(candidate);
  }
  files.sort();
  return files;
}

export interface ResolveAgentCapabilityOptions {
  cardCapability?: SubagentCapability;
  fallbackCapability?: SubagentCapability;
}

export function resolveAgentCapability(
  agentName: string | undefined,
  subagents: SubagentsConfig,
  options?: ResolveAgentCapabilityOptions,
): {
  capability: SubagentCapability;
  role?: TeamSubagentRole;
  model?: string;
  effort?: SubagentEffort;
  maxTurns?: number;
  timeoutMs?: number;
  defaultSkills?: string[];
} {
  const defaultFallback = options?.fallbackCapability ?? subagents.defaultCapability ?? "readonly";
  const profile = agentName && Object.hasOwn(subagents.profiles, agentName) ? subagents.profiles[agentName] : undefined;
  const hasExplicitProfileCap = profile !== undefined && profile.capabilityExplicit !== false;
  const capability = hasExplicitProfileCap
    ? profile.capability
    : (options?.cardCapability ?? defaultFallback);
  if (!profile) {
    return { capability };
  }
  return {
    capability,
    ...(profile.role ? { role: profile.role } : {}),
    model: profile.model,
    effort: profile.effort,
    maxTurns: profile.maxTurns,
    timeoutMs: profile.timeoutMs,
    defaultSkills: profile.skills,
  };
}

function parseCardFrontmatterCapability(
  fm: Record<string, unknown>,
  filePath: string,
  warnings: string[],
): SubagentCapability | undefined {
  if (fm.capability === undefined) return undefined;
  if (typeof fm.capability === "string") {
    const trimmed = fm.capability.trim();
    if (VALID_CARD_CAPABILITIES.has(trimmed as SubagentCapability)) {
      return trimmed as SubagentCapability;
    }
  }
  warnings.push(`Ignoring invalid frontmatter capability "${String(fm.capability)}" in agent card: ${filePath}`);
  return undefined;
}

function parseCardFrontmatterRole(
  fm: Record<string, unknown>,
  filePath: string,
  warnings: string[],
): ReturnType<typeof normalizeTeamSubagentRole> {
  if (fm.role === undefined) return undefined;
  const frontmatterRole = normalizeTeamSubagentRole(fm.role);
  if (!frontmatterRole) {
    warnings.push(`Ignoring invalid frontmatter role "${String(fm.role)}" in agent card: ${filePath}`);
  }
  return frontmatterRole;
}

function loadAgentCardFile(
  filePath: string,
  subagents: SubagentsConfig,
  warnings: string[],
): DiscoveredAgentCard | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    warnings.push(`Failed to read agent card ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const parsed = parseFrontmatter<Record<string, unknown>>(raw);
  const fm = parsed.frontmatter ?? {};
  const rawName = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : basename(filePath, ".md");
  if (!isSafeIdentifier(rawName)) {
    warnings.push(`Skipping agent card with invalid name "${rawName}": ${filePath}`);
    return null;
  }
  const cardCapability = parseCardFrontmatterCapability(fm, filePath, warnings);
  const frontmatterRole = parseCardFrontmatterRole(fm, filePath, warnings);
  const profile = Object.hasOwn(subagents.profiles, rawName) ? subagents.profiles[rawName] : undefined;
  const fallbackCapability: SubagentCapability = isBundledPackPath(filePath)
    ? (profile?.capability ?? subagents.defaultCapability ?? "readonly")
    : "write";
  const policy = resolveAgentCapability(rawName, subagents, { cardCapability, fallbackCapability });
  const teamRole = inferTeamSubagentRole({ cardRole: policy.role ?? frontmatterRole, cardName: rawName });
  return {
    name: rawName,
    description: typeof fm.description === "string" ? fm.description.trim() : "",
    filePath,
    body: parsed.body.trim(),
    frontmatter: fm,
    capability: policy.capability,
    ...(teamRole ? { teamRole } : {}),
    model: policy.model,
    effort: policy.effort,
    maxTurns: policy.maxTurns,
    timeoutMs: policy.timeoutMs,
    ...(policy.defaultSkills ? { defaultSkills: policy.defaultSkills } : {}),
  };
}

function canonicalizeAgentFile(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function appendBuiltinTeamAgentCards(
  agents: DiscoveredAgentCard[],
  byName: Map<string, DiscoveredAgentCard>,
  subagents: SubagentsConfig,
): void {
  // Synthesize built-in standard team roles at lowest precedence when not already shadowed by name or role.
  const claimedRoles = new Set<TeamSubagentRole>(
    agents.map((a) => a.teamRole).filter((r): r is TeamSubagentRole => Boolean(r)),
  );
  for (const spec of BUILTIN_TEAM_AGENT_CARDS) {
    if (byName.has(spec.name) || claimedRoles.has(spec.teamRole)) continue;
    const policy = resolveAgentCapability(spec.name, subagents, { fallbackCapability: spec.capability });
    const card: DiscoveredAgentCard = {
      name: spec.name,
      description: spec.description,
      filePath: `<builtin:${spec.name}>`,
      body: spec.body,
      frontmatter: { name: spec.name, role: spec.teamRole, capability: spec.capability },
      capability: policy.capability,
      teamRole: policy.role ?? spec.teamRole,
      builtin: true,
      model: policy.model,
      effort: policy.effort,
      maxTurns: policy.maxTurns,
      timeoutMs: policy.timeoutMs,
      ...(policy.defaultSkills ? { defaultSkills: policy.defaultSkills } : {}),
    };
    agents.push(card);
    byName.set(card.name, card);
  }
}

export function resolveMountedAgents(
  agentPaths: readonly string[] | undefined,
  subagents: SubagentsConfig,
  cwd: string,
  homeDir = homedir(),
  packPaths?: readonly string[],
  options?: { readonly includeBuiltinTeamRoles?: boolean },
): ResolvedAgentCards {
  const agents: DiscoveredAgentCard[] = [];
  const byName = new Map<string, DiscoveredAgentCard>();
  const seenRealFiles = new Set<string>();
  const warnings: string[] = [];

  let effectiveAgentPaths: readonly string[] = agentPaths ?? [];
  if (packPaths && packPaths.length > 0) {
    const expanded = expandMountPacks(
      { rules: [], skills: [], agents: [...effectiveAgentPaths], packs: [...packPaths], skillTiers: [] },
      cwd,
      homeDir,
    );
    effectiveAgentPaths = expanded.agents;
    warnings.push(...expanded.warnings);
  }

  for (const rawPath of effectiveAgentPaths) {
    const resolved = expandHome(rawPath, cwd, homeDir);
    if (!existsSync(resolved)) {
      warnings.push(`Mounted agents path not found: ${resolved}`);
      continue;
    }
    for (const filePath of collectAgentCardFiles(resolved, warnings)) {
      const realFile = canonicalizeAgentFile(filePath);
      if (seenRealFiles.has(realFile)) continue;
      seenRealFiles.add(realFile);

      const card = loadAgentCardFile(filePath, subagents, warnings);
      if (!card) continue;
      if (byName.has(card.name)) {
        warnings.push(`Duplicate mounted agent card "${card.name}" ignored: ${filePath}`);
        continue;
      }
      agents.push(card);
      byName.set(card.name, card);
    }
  }

  if (options?.includeBuiltinTeamRoles) {
    appendBuiltinTeamAgentCards(agents, byName, subagents);
  }

  return { agents, byName, warnings };
}

function readGrantedSkillContent(
  filePath: string,
  preloadedRaw: string | undefined,
  totalChars: number,
): { ok: true; content: string } | { ok: false; reason: string } {
  try {
    const content = (preloadedRaw ?? readFileSync(filePath, "utf8")).trim();
    if (content.length > MAX_GRANTED_SKILL_CHARS || totalChars + content.length > MAX_TOTAL_GRANTED_SKILL_CHARS) {
      return { ok: false, reason: "exceeded granted skill size budget" };
    }
    return { ok: true, content };
  } catch (err) {
    return { ok: false, reason: `read failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function resolveGrantedSkills(
  requestedNames: readonly string[],
  mountsConfig: MountsConfig,
  cwd: string,
  teaHome: string,
  homeDir = homedir(),
  preloadedMounts?: ResolvedMounts,
  env: NodeJS.ProcessEnv = process.env,
  preloadedUnified?: UnifiedSessionSkills,
): ResolveGrantedSkillsResult {
  const granted: GrantedSkillContent[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  if (requestedNames.length === 0) return { granted, skipped };

  const uniqueNames = [...new Set(requestedNames.map((n) => n.trim()).filter(Boolean))];
  const unified =
    preloadedUnified ??
    discoverUnifiedSessionSkills({ mountsConfig, cwd, teaHome, env, homeDir, preloadedMounts });
  let totalChars = 0;

  for (const name of uniqueNames) {
    if (!isSafeIdentifier(name)) {
      skipped.push({ name, reason: "invalid skill name" });
      continue;
    }
    if (granted.length >= MAX_SUBAGENT_GRANTED_SKILLS) {
      skipped.push({ name, reason: `exceeded max granted skills (${MAX_SUBAGENT_GRANTED_SKILLS})` });
      continue;
    }
    if (unified.disabledNames.has(name)) {
      skipped.push({ name, reason: "disabled by skillTiers" });
      continue;
    }

    const found = unified.byName.get(name);
    if (!found) {
      const ruleTier = evaluateSkillTier(
        { name, filePath: name, frontmatter: {} },
        mountsConfig.skillTiers,
        unified.mounts.nameLists,
      );
      skipped.push({ name, reason: ruleTier === "disabled" ? "disabled by skillTiers" : "skill not found" });
      continue;
    }

    const loaded = readGrantedSkillContent(found.filePath, found.raw, totalChars);
    if (!loaded.ok) {
      skipped.push({ name, reason: loaded.reason });
      continue;
    }
    totalChars += loaded.content.length;
    const teamRole = extractSkillFrontmatterRole(found.frontmatter);
    granted.push({ name: found.name, filePath: found.filePath, content: loaded.content, ...(teamRole ? { teamRole } : {}) });
  }

  return { granted, skipped };
}

export function resolveSubagentCatalogSkills(
  mountsConfig: MountsConfig,
  cwd: string,
  teaHome: string,
  options?: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    preloadedMounts?: ResolvedMounts;
    preloadedUnified?: UnifiedSessionSkills;
    excludeNames?: ReadonlySet<string>;
  },
): Skill[] {
  const unified =
    options?.preloadedUnified ??
    discoverUnifiedSessionSkills({
      mountsConfig,
      cwd,
      teaHome,
      env: options?.env,
      homeDir: options?.homeDir,
      preloadedMounts: options?.preloadedMounts,
    });
  const excludeNames = options?.excludeNames;
  const catalog: Skill[] = [];
  for (const skill of unified.catalogAlways) {
    if (excludeNames?.has(skill.name)) continue;
    catalog.push({
      name: skill.name,
      description: skill.description,
      filePath: skill.filePath,
      baseDir: skill.baseDir,
      disableModelInvocation: false,
      sourceInfo: {
        path: skill.filePath,
        source: "tea-subagent-catalog",
        scope: "user",
        origin: "top-level",
        baseDir: skill.baseDir,
      },
    });
  }
  return catalog;
}

export interface SubagentModelDescriptor {
  provider: string;
  id: string;
}

export interface SubagentModelRegistryLike {
  getAll(): ReadonlyArray<SubagentModelDescriptor>;
  hasConfiguredAuth(model: SubagentModelDescriptor): boolean;
}

export type SubagentModelResolveResult<TModel extends SubagentModelDescriptor = SubagentModelDescriptor> =
  | { ok: true; model: TModel }
  | { ok: false; error: string };

export function formatModelRef(model: unknown): string | undefined {
  if (typeof model !== "object" || model === null) return undefined;
  const rec = model as { provider?: unknown; id?: unknown };
  if (typeof rec.provider === "string" && typeof rec.id === "string" && rec.provider && rec.id) {
    return `${rec.provider}/${rec.id}`;
  }
  return undefined;
}

function findLongestMatchingProvider(lowerRef: string, allModels: ReadonlyArray<SubagentModelDescriptor>): string | undefined {
  let bestProvider: string | undefined;
  for (const model of allModels) {
    const lowerProvider = model.provider.toLowerCase();
    if (lowerRef.startsWith(`${lowerProvider}/`) && (!bestProvider || lowerProvider.length > bestProvider.length)) {
      bestProvider = model.provider;
    }
  }
  return bestProvider;
}

function matchSubagentModelCandidate<TModel extends SubagentModelDescriptor>(
  trimmed: string,
  registry: { getAll(): ReadonlyArray<TModel>; hasConfiguredAuth(model: TModel): boolean },
): SubagentModelResolveResult<TModel> {
  const allModels = registry.getAll();
  const lowerRef = trimmed.toLowerCase();
  const providerPrefix = findLongestMatchingProvider(lowerRef, allModels);

  if (providerPrefix) {
    const lowerId = trimmed.slice(providerPrefix.length + 1).toLowerCase();
    const lowerProvider = providerPrefix.toLowerCase();
    const matched = allModels.find((m) => m.provider.toLowerCase() === lowerProvider && m.id.toLowerCase() === lowerId);
    if (matched) return { ok: true, model: matched };
    return {
      ok: false,
      error: `Configured subagent model "${trimmed}" was not found in model registry. Specify "<provider>/<modelId>" from your configured models.`,
    };
  }

  const candidates = allModels.filter((m) => m.id.toLowerCase() === lowerRef);
  if (candidates.length === 1) return { ok: true, model: candidates[0]! };
  if (candidates.length === 0) {
    return {
      ok: false,
      error: `Configured subagent model "${trimmed}" was not found in model registry. Specify "<provider>/<modelId>" from your configured models.`,
    };
  }
  const authed = candidates.filter((m) => registry.hasConfiguredAuth(m));
  if (authed.length === 1) return { ok: true, model: authed[0]! };
  if (authed.length > 1) {
    const providers = authed.map((m) => `${m.provider}/${m.id}`).join(", ");
    return {
      ok: false,
      error: `Configured subagent model "${trimmed}" is ambiguous across authenticated providers (${providers}). Specify "<provider>/<modelId>".`,
    };
  }
  const providers = candidates.map((m) => m.provider).join(", ");
  return {
    ok: false,
    error: `Configured subagent model "${trimmed}" has no configured authentication (matching providers: ${providers}).`,
  };
}

export function resolveSubagentModel<TModel extends SubagentModelDescriptor>(
  modelRef: string,
  registry: { getAll(): ReadonlyArray<TModel>; hasConfiguredAuth(model: TModel): boolean } | undefined,
  routes?: readonly RouteDefinitionConfig[],
): SubagentModelResolveResult<TModel> {
  const trimmed = modelRef.trim();
  if (!trimmed) {
    return { ok: false, error: "Configured subagent model reference is empty." };
  }
  if (!registry) {
    return { ok: false, error: `Cannot resolve configured subagent model "${trimmed}": model registry is unavailable.` };
  }

  if (routes && parseTeaRouteIdFromRef(trimmed)) {
    const resolvedRoute = resolveTeamTargetModel({
      modelRef: trimmed,
      routes,
      registry,
      allowVirtualTeaRoute: true,
      label: "Configured subagent",
    });
    if (!resolvedRoute.ok) return resolvedRoute;
    if (resolvedRoute.kind !== "route") return { ok: true, model: resolvedRoute.model };
    const hit = registry.getAll().find(
      (m) => m.provider.toLowerCase() === "tea" && m.id.toLowerCase() === resolvedRoute.route.id.toLowerCase(),
    );
    if (hit) return { ok: true, model: hit };
    return { ok: true, model: resolvedRoute.primaryModel };
  }

  const match = matchSubagentModelCandidate(trimmed, registry);
  if (!match.ok) return match;
  if (isVirtualModelLike(match.model)) {
    return {
      ok: false,
      error: `Virtual route model "${match.model.provider}/${match.model.id}" is only supported in the main session; specify a physical model.`,
    };
  }
  if (!registry.hasConfiguredAuth(match.model)) {
    return {
      ok: false,
      error: `Configured subagent model "${match.model.provider}/${match.model.id}" has no configured authentication for provider "${match.model.provider}".`,
    };
  }
  return { ok: true, model: match.model };
}

export function formatAgentProfileBadge(agent: Pick<DiscoveredAgentCard, "capability" | "teamRole" | "model" | "effort">): string {
  const parts: string[] = [agent.capability];
  if (agent.teamRole) parts.push(`role=${agent.teamRole}`);
  if (agent.model) parts.push(`model=${agent.model}`);
  if (agent.effort) parts.push(`effort=${agent.effort}`);
  return parts.join(", ");
}

export interface AgentCatalogSessionDefaults {
  defaultModel?: string;
  defaultEffort?: SubagentEffort;
}

export function formatAgentCatalogSection(
  agents: readonly DiscoveredAgentCard[],
  sessionDefaults?: AgentCatalogSessionDefaults,
): string | null {
  if (agents.length === 0) return null;
  const defaultParts: string[] = [];
  if (sessionDefaults?.defaultModel) defaultParts.push(`model=${sessionDefaults.defaultModel}`);
  if (sessionDefaults?.defaultEffort) defaultParts.push(`effort=${sessionDefaults.defaultEffort}`);
  const defaultSuffix = defaultParts.length > 0 ? ` [default for unconfigured roles: ${defaultParts.join(", ")}]` : "";
  const lines = [
    `[tea-agents] Available subagent roles (pass \`agent: "<name>"\` and optional \`skills: ["<skill>"]\`)${defaultSuffix}:`,
    "Execution: `shell`/`write` subagents run strictly sequentially (never parallel or background); for concurrent read-only work prefer `parallel_readonly_subagents` (caps `shell`/`write` at `readonly-shell`) or `subagent` with `background: true` (multiple same-turn readonly/readonly-shell `subagent` calls also auto-background earlier siblings).",
    ...agents.map((a) => `- ${a.name} [${formatAgentProfileBadge(a)}]${a.description ? `: ${a.description}` : ""}`),
  ];
  return lines.join("\n");
}
