import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { MountsConfig, SubagentCapability, SubagentEffort, SubagentsConfig } from "./config-layers.js";
import { isVirtualModelLike } from "./config/routing/config.js";
import { evaluateSkillTier, expandMountPacks, inferCanonicalSkillName, resolveExternalMounts } from "./mounts.js";

export const MAX_SUBAGENT_GRANTED_SKILLS = 5;
export const MAX_GRANTED_SKILL_CHARS = 32_000;
export const MAX_TOTAL_GRANTED_SKILL_CHARS = 64_000;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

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

export function resolveAgentCapability(
  agentName: string | undefined,
  subagents: SubagentsConfig,
): {
  capability: SubagentCapability;
  model?: string;
  effort?: SubagentEffort;
  maxTurns?: number;
  timeoutMs?: number;
  defaultSkills?: string[];
} {
  const fallback = subagents.defaultCapability ?? "readonly";
  if (!agentName || !Object.hasOwn(subagents.profiles, agentName)) {
    return { capability: fallback };
  }
  const profile = subagents.profiles[agentName];
  if (!profile) return { capability: fallback };
  return {
    capability: profile.capability,
    model: profile.model,
    effort: profile.effort,
    maxTurns: profile.maxTurns,
    timeoutMs: profile.timeoutMs,
    defaultSkills: profile.skills,
  };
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
  const rawName = typeof fm.name === "string" && fm.name.trim().length > 0
    ? fm.name.trim()
    : basename(filePath, ".md");
  if (!isSafeIdentifier(rawName)) {
    warnings.push(`Skipping agent card with invalid name "${rawName}": ${filePath}`);
    return null;
  }
  const description = typeof fm.description === "string" ? fm.description.trim() : "";
  const policy = resolveAgentCapability(rawName, subagents);
  return {
    name: rawName,
    description,
    filePath,
    body: parsed.body.trim(),
    frontmatter: fm,
    capability: policy.capability,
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

export function resolveMountedAgents(
  agentPaths: readonly string[] | undefined,
  subagents: SubagentsConfig,
  cwd: string,
  homeDir = homedir(),
  packPaths?: readonly string[],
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

  return { agents, byName, warnings };
}

type NativeSkillLookup =
  | { status: "found"; filePath: string; raw: string }
  | { status: "disabled" }
  | { status: "not_found" };

function buildMountedSkillIndex(mounts: ReturnType<typeof resolveExternalMounts>): {
  allowedByName: Map<string, string>;
  disabledNames: Set<string>;
} {
  const allowedByName = new Map<string, string>();
  for (const s of [...mounts.skills.always, ...mounts.skills.manual]) {
    if (!allowedByName.has(s.name)) allowedByName.set(s.name, s.filePath);
  }
  const disabledNames = new Set(mounts.skills.disabled.map((s) => s.name));
  return { allowedByName, disabledNames };
}

function isNativeSkillDisabled(
  name: string,
  canonicalPath: string,
  fm: Record<string, unknown>,
  mountsConfig: MountsConfig,
  nameLists: ReturnType<typeof resolveExternalMounts>["nameLists"],
): boolean {
  const fmName = typeof fm.name === "string" && fm.name.trim().length > 0 ? fm.name.trim() : undefined;
  const canonicalInferredName = inferCanonicalSkillName(canonicalPath);
  const candidateNames = new Set<string>([name]);
  if (fmName) candidateNames.add(fmName);
  if (canonicalInferredName) candidateNames.add(canonicalInferredName);
  for (const candidateName of candidateNames) {
    if (
      evaluateSkillTier(
        { name: candidateName, filePath: canonicalPath, frontmatter: fm },
        mountsConfig.skillTiers,
        nameLists,
      ) === "disabled"
    ) {
      return true;
    }
  }
  return false;
}

function resolveNativeSkillCandidate(
  name: string,
  teaHome: string,
  mountsConfig: MountsConfig,
  mounts: ReturnType<typeof resolveExternalMounts>,
): NativeSkillLookup {
  const nativeCandidates = [join(teaHome, "skills", name, "SKILL.md"), join(teaHome, "skills", `${name}.md`)];
  for (const candidate of nativeCandidates) {
    if (!existsSync(candidate)) continue;
    try {
      const canonicalPath = canonicalizeAgentFile(candidate);
      const raw = readFileSync(canonicalPath, "utf8");
      const fm = parseFrontmatter<Record<string, unknown>>(raw).frontmatter ?? {};
      if (isNativeSkillDisabled(name, canonicalPath, fm, mountsConfig, mounts.nameLists)) {
        return { status: "disabled" };
      }
      return { status: "found", filePath: canonicalPath, raw };
    } catch {
      continue;
    }
  }
  return { status: "not_found" };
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
  preloadedMounts?: ReturnType<typeof resolveExternalMounts>,
): ResolveGrantedSkillsResult {
  const granted: GrantedSkillContent[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  if (requestedNames.length === 0) return { granted, skipped };

  const uniqueNames = [...new Set(requestedNames.map((n) => n.trim()).filter(Boolean))];
  const mounts = preloadedMounts ?? resolveExternalMounts(mountsConfig, cwd, homeDir);
  const { allowedByName, disabledNames } = buildMountedSkillIndex(mounts);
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
    if (disabledNames.has(name)) {
      skipped.push({ name, reason: "disabled by skillTiers" });
      continue;
    }

    let filePath = allowedByName.get(name);
    let preloadedRaw: string | undefined;
    if (!filePath) {
      const native = resolveNativeSkillCandidate(name, teaHome, mountsConfig, mounts);
      if (native.status === "disabled") {
        skipped.push({ name, reason: "disabled by skillTiers" });
        continue;
      }
      if (native.status === "not_found") {
        skipped.push({ name, reason: "skill not found" });
        continue;
      }
      filePath = native.filePath;
      preloadedRaw = native.raw;
    }

    const loaded = readGrantedSkillContent(filePath, preloadedRaw, totalChars);
    if (!loaded.ok) {
      skipped.push({ name, reason: loaded.reason });
      continue;
    }
    totalChars += loaded.content.length;
    granted.push({ name, filePath, content: loaded.content });
  }

  return { granted, skipped };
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
): SubagentModelResolveResult<TModel> {
  const trimmed = modelRef.trim();
  if (!trimmed) {
    return { ok: false, error: "Configured subagent model reference is empty." };
  }
  if (!registry) {
    return { ok: false, error: `Cannot resolve configured subagent model "${trimmed}": model registry is unavailable.` };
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

export function formatAgentProfileBadge(agent: Pick<DiscoveredAgentCard, "capability" | "model" | "effort">): string {
  const parts: string[] = [agent.capability];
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
    `[tea-agents] Available subagent roles via \`subagent\` or \`parallel_readonly_subagents\` (pass \`agent: "<name>"\` and optional \`skills: ["<skill>"]\`)${defaultSuffix}:`,
    ...agents.map((a) => `- ${a.name} [${formatAgentProfileBadge(a)}]${a.description ? `: ${a.description}` : ""}`),
  ];
  return lines.join("\n");
}
