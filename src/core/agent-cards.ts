import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { MountsConfig, SubagentCapability, SubagentEffort, SubagentsConfig } from "./config-layers.js";
import { evaluateSkillTier, expandMountPacks, resolveExternalMounts } from "./mounts.js";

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
): { capability: SubagentCapability; model?: string; effort?: SubagentEffort; maxTurns?: number; timeoutMs?: number } {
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

export function resolveGrantedSkills(
  requestedNames: readonly string[],
  mountsConfig: MountsConfig,
  cwd: string,
  teaHome: string,
  homeDir = homedir(),
): ResolveGrantedSkillsResult {
  const granted: GrantedSkillContent[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  if (requestedNames.length === 0) return { granted, skipped };

  const uniqueNames = [...new Set(requestedNames.map((n) => n.trim()).filter(Boolean))];
  const mounts = resolveExternalMounts(mountsConfig, cwd, homeDir);

  const allowedByName = new Map<string, string>();
  for (const s of [...mounts.skills.always, ...mounts.skills.manual]) {
    if (!allowedByName.has(s.name)) allowedByName.set(s.name, s.filePath);
  }
  const disabledNames = new Set(mounts.skills.disabled.map((s) => s.name));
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
    let disabledByNative = false;

    if (!filePath) {
      const nativeCandidates = [join(teaHome, "skills", name, "SKILL.md"), join(teaHome, "skills", `${name}.md`)];
      for (const candidate of nativeCandidates) {
        if (!existsSync(candidate)) continue;
        try {
          const canonicalPath = (() => {
            try {
              return realpathSync(candidate);
            } catch {
              return candidate;
            }
          })();
          const raw = readFileSync(canonicalPath, "utf8");
          const parsed = parseFrontmatter<Record<string, unknown>>(raw);
          const fm = parsed.frontmatter ?? {};
          const fmName = typeof fm.name === "string" && fm.name.trim().length > 0 ? fm.name.trim() : undefined;

          const tierByRequested = evaluateSkillTier(
            { name, filePath: canonicalPath, frontmatter: fm },
            mountsConfig.skillTiers,
            mounts.nameLists,
          );
          const tierByFrontmatter = fmName
            ? evaluateSkillTier(
                { name: fmName, filePath: canonicalPath, frontmatter: fm },
                mountsConfig.skillTiers,
                mounts.nameLists,
              )
            : "always";
          if (tierByRequested === "disabled" || tierByFrontmatter === "disabled") {
            disabledByNative = true;
            skipped.push({ name, reason: "disabled by skillTiers" });
            filePath = undefined;
            break;
          }
          filePath = canonicalPath;
          preloadedRaw = raw;
          break;
        } catch {
          continue;
        }
      }
      if (disabledByNative) continue;
    }

    if (!filePath) {
      skipped.push({ name, reason: "skill not found" });
      continue;
    }
    try {
      const content = (preloadedRaw ?? readFileSync(filePath, "utf8")).trim();
      if (content.length > MAX_GRANTED_SKILL_CHARS || totalChars + content.length > MAX_TOTAL_GRANTED_SKILL_CHARS) {
        skipped.push({ name, reason: "exceeded granted skill size budget" });
        continue;
      }
      totalChars += content.length;
      granted.push({ name, filePath, content });
    } catch (err) {
      skipped.push({ name, reason: `read failed: ${err instanceof Error ? err.message : String(err)}` });
    }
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

  const allModels = registry.getAll();
  const lowerRef = trimmed.toLowerCase();
  const providerPrefix = findLongestMatchingProvider(lowerRef, allModels);

  let matched: TModel | undefined;
  if (providerPrefix) {
    const lowerId = trimmed.slice(providerPrefix.length + 1).toLowerCase();
    const lowerProvider = providerPrefix.toLowerCase();
    matched = allModels.find((m) => m.provider.toLowerCase() === lowerProvider && m.id.toLowerCase() === lowerId);
  } else {
    const candidates = allModels.filter((m) => m.id.toLowerCase() === lowerRef);
    if (candidates.length === 1) {
      matched = candidates[0];
    } else if (candidates.length > 1) {
      const authed = candidates.filter((m) => registry.hasConfiguredAuth(m));
      if (authed.length === 1) {
        matched = authed[0];
      } else if (authed.length > 1) {
        const providers = authed.map((m) => `${m.provider}/${m.id}`).join(", ");
        return {
          ok: false,
          error: `Configured subagent model "${trimmed}" is ambiguous across authenticated providers (${providers}). Specify "<provider>/<modelId>".`,
        };
      } else {
        const providers = candidates.map((m) => m.provider).join(", ");
        return {
          ok: false,
          error: `Configured subagent model "${trimmed}" has no configured authentication (matching providers: ${providers}).`,
        };
      }
    }
  }

  if (!matched) {
    return {
      ok: false,
      error: `Configured subagent model "${trimmed}" was not found in model registry. Specify "<provider>/<modelId>" from your configured models.`,
    };
  }
  if (!registry.hasConfiguredAuth(matched)) {
    return {
      ok: false,
      error: `Configured subagent model "${matched.provider}/${matched.id}" has no configured authentication for provider "${matched.provider}".`,
    };
  }
  return { ok: true, model: matched };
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
