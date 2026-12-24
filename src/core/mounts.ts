import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Minimatch } from "minimatch";
import {
  DEFAULT_SKILL_BUDGET,
  type MountsConfig,
  type SkillTier,
  type SkillTierRule,
} from "./config-schema.js";

export interface MountedRule {
  path: string;
  content: string;
}

export interface DiscoveredSkill {
  name: string;
  filePath: string;
  baseDir: string;
  frontmatter: Record<string, unknown>;
  tier: SkillTier;
}

export interface SkillBudgetReport {
  alwaysCount: number;
  alwaysChars: number;
  estimatedTokens: number;
  maxAlwaysCount: number;
  maxAlwaysChars: number;
  exceeded: boolean;
  warning?: string;
}

export interface ExpandedMountSources {
  rules: string[];
  skills: string[];
  agents: string[];
  prompts: string[];
  themes: string[];
  workflows: string[];
  packsCount: number;
  warnings: string[];
}

export interface ResolvedMounts {
  rules: MountedRule[];
  skills: {
    always: DiscoveredSkill[];
    manual: DiscoveredSkill[];
    disabled: DiscoveredSkill[];
  };
  promptPaths: string[];
  themePaths: string[];
  workflowDirs: string[];
  packsCount: number;
  budget: SkillBudgetReport;
  nameLists: Map<string, Set<string>>;
  warnings: string[];
}

export function inferCanonicalSkillName(canonicalPath: string): string {
  const base = basename(canonicalPath);
  return base.toLowerCase() === "skill.md" ? basename(dirname(canonicalPath)) : base.replace(/\.md$/i, "");
}

export function estimateSkillPromptTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

function expandHome(rawPath: string, cwd: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return join(homeDir, trimmed.slice(2));
  return resolve(cwd, trimmed);
}

function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function matchesFrontmatter(
  actual: Record<string, unknown>,
  expected: Record<string, string | boolean | string[]>,
): boolean {
  for (const [key, want] of Object.entries(expected)) {
    const got = actual[key];
    if (Array.isArray(want)) {
      if (Array.isArray(got)) {
        const gotSet = new Set(got.map((v) => String(v)));
        if (!want.every((item) => gotSet.has(item))) return false;
      } else if (typeof got === "string") {
        if (!want.includes(got)) return false;
      } else {
        return false;
      }
    } else if (got !== want) {
      return false;
    }
  }
  return true;
}

export function loadNameListFile(
  rawPath: string,
  cwd: string,
  homeDir = homedir(),
  warnings: string[] = [],
  visited = new Set<string>(),
): Set<string> {
  const names = new Set<string>();
  const resolved = expandHome(rawPath, cwd, homeDir);
  if (!existsSync(resolved)) {
    warnings.push(`Skill tier nameListFile not found: ${resolved}`);
    return names;
  }
  let real: string;
  try {
    real = realpathSync(resolved);
  } catch (err) {
    warnings.push(`Failed to resolve nameListFile ${resolved}: ${err instanceof Error ? err.message : String(err)}`);
    return names;
  }
  if (visited.has(real)) return names;
  visited.add(real);

  let rawText: string;
  try {
    rawText = readFileSync(real, "utf8");
  } catch (err) {
    warnings.push(`Failed to read nameListFile ${real}: ${err instanceof Error ? err.message : String(err)}`);
    return names;
  }

  const baseDir = dirname(real);
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const includeMatch = /^@include\s+(.+)$/.exec(line);
    if (includeMatch && includeMatch[1]) {
      const ref = includeMatch[1].trim();
      const directPath = resolve(baseDir, ref);
      let isDirectFile = false;
      try {
        isDirectFile = statSync(directPath).isFile();
      } catch {
        isDirectFile = false;
      }
      const targetPath = isDirectFile ? directPath : resolve(baseDir, `${ref}.txt`);
      const included = loadNameListFile(targetPath, baseDir, homeDir, warnings, visited);
      for (const n of included) names.add(n);
      continue;
    }
    names.add(line);
  }
  return names;
}

const MAX_MOUNT_MINIMATCH_CACHE = 512;
const mountMinimatchCache = new Map<string, Minimatch>();

function getCachedDotMinimatch(glob: string): Minimatch {
  let cached = mountMinimatchCache.get(glob);
  if (cached) return cached;
  cached = new Minimatch(glob, { dot: true });
  if (mountMinimatchCache.size >= MAX_MOUNT_MINIMATCH_CACHE) {
    const oldest = mountMinimatchCache.keys().next().value;
    if (oldest !== undefined) mountMinimatchCache.delete(oldest);
  }
  mountMinimatchCache.set(glob, cached);
  return cached;
}

function matchesRule(
  skill: { name: string; filePath: string; frontmatter: Record<string, unknown> },
  rule: SkillTierRule,
  nameLists?: Map<string, Set<string>>,
): boolean {
  const { pathGlob, nameGlob, nameListFile, frontmatter } = rule.match;
  if (!pathGlob && !nameGlob && !nameListFile && (!frontmatter || Object.keys(frontmatter).length === 0)) {
    return false;
  }
  if (nameGlob && !getCachedDotMinimatch(nameGlob).match(skill.name)) return false;
  if (pathGlob && !getCachedDotMinimatch(pathGlob).match(toPosix(skill.filePath))) return false;
  if (nameListFile) {
    const allowedNames = nameLists?.get(nameListFile);
    if (!allowedNames || !allowedNames.has(skill.name)) return false;
  }
  if (frontmatter && !matchesFrontmatter(skill.frontmatter, frontmatter)) return false;
  return true;
}

export function evaluateSkillTier(
  skill: { name: string; filePath: string; frontmatter: Record<string, unknown> },
  rules: SkillTierRule[],
  nameLists?: Map<string, Set<string>>,
): SkillTier {
  for (const rule of rules) {
    if (matchesRule(skill, rule, nameLists)) return rule.tier;
  }
  return "always";
}

function collectSkillFiles(dir: string, out: string[], visitedRealDirs: Set<string>): void {
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return;
  }
  if (visitedRealDirs.has(realDir)) return;
  visitedRealDirs.add(realDir);

  let entries;
  try {
    entries = readdirSync(realDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }

  const skillFile = entries.find((e) => (e.isFile() || e.isSymbolicLink()) && e.name === "SKILL.md");
  if (skillFile) {
    out.push(join(realDir, "SKILL.md"));
    return;
  }

  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const childPath = join(realDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(childPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir) collectSkillFiles(childPath, out, visitedRealDirs);
  }
}

function isExistingDir(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFileOrSymlinkFile(targetPath: string): boolean {
  try {
    return statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function collectPackRuleFiles(realPack: string): string[] {
  const files: string[] = [];
  const seenRealPaths = new Set<string>();
  const addRuleFile = (candidate: string): void => {
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      real = candidate;
    }
    if (seenRealPaths.has(real)) return;
    seenRealPaths.add(real);
    files.push(candidate);
  };

  const rootAgentsMd = join(realPack, "AGENTS.md");
  if (isExistingFileOrSymlinkFile(rootAgentsMd)) {
    addRuleFile(rootAgentsMd);
  }

  const rulesDir = join(realPack, "rules");
  if (!isExistingDir(rulesDir)) return files;
  let entries;
  try {
    entries = readdirSync(rulesDir, { withFileTypes: true });
  } catch {
    return files;
  }
  const dirFiles: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
    const candidate = join(rulesDir, entry.name);
    const isFile = entry.isFile() || (entry.isSymbolicLink() && isExistingFileOrSymlinkFile(candidate));
    if (isFile) dirFiles.push(candidate);
  }
  dirFiles.sort();
  for (const file of dirFiles) addRuleFile(file);
  return files;
}

interface PackInspection {
  rules: string[];
  skillsDir?: string;
  agentsDir?: string;
  promptsDir?: string;
  themesDir?: string;
  workflowsDir?: string;
}

function inspectPackDir(realPack: string): PackInspection | null {
  const rules = collectPackRuleFiles(realPack);
  const skillsDir = isExistingDir(join(realPack, "skills")) ? join(realPack, "skills") : undefined;
  const agentsDir = isExistingDir(join(realPack, "agents")) ? join(realPack, "agents") : undefined;
  const promptsDir = isExistingDir(join(realPack, "prompts")) ? join(realPack, "prompts") : undefined;
  const themesDir = isExistingDir(join(realPack, "themes")) ? join(realPack, "themes") : undefined;
  const workflowsDir = isExistingDir(join(realPack, "workflows")) ? join(realPack, "workflows") : undefined;
  if (rules.length === 0 && !skillsDir && !agentsDir && !promptsDir && !themesDir && !workflowsDir) return null;
  return { rules, skillsDir, agentsDir, promptsDir, themesDir, workflowsDir };
}

function appendInspectedPack(
  inspected: PackInspection,
  buckets: { rules: string[]; skills: string[]; agents: string[]; prompts: string[]; themes: string[]; workflows: string[] },
): void {
  buckets.rules.push(...inspected.rules);
  if (inspected.skillsDir) buckets.skills.push(inspected.skillsDir);
  if (inspected.agentsDir) buckets.agents.push(inspected.agentsDir);
  if (inspected.promptsDir) buckets.prompts.push(inspected.promptsDir);
  if (inspected.themesDir) buckets.themes.push(inspected.themesDir);
  if (inspected.workflowsDir) buckets.workflows.push(inspected.workflowsDir);
}

export function expandMountPacks(
  mounts: MountsConfig,
  cwd: string,
  homeDir = homedir(),
): ExpandedMountSources {
  const buckets = { rules: [] as string[], skills: [] as string[], agents: [] as string[], prompts: [] as string[], themes: [] as string[], workflows: [] as string[] };
  const warnings: string[] = [];
  const seenPacks = new Set<string>();
  let packsCount = 0;

  for (const rawPack of mounts.packs ?? []) {
    const resolved = expandHome(rawPack, cwd, homeDir);
    if (!isExistingDir(resolved)) {
      warnings.push(`Mounted pack directory not found: ${resolved}`);
      continue;
    }
    let realPack: string;
    try {
      realPack = realpathSync(resolved);
    } catch (err) {
      warnings.push(`Failed to resolve mounted pack ${resolved}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (seenPacks.has(realPack)) continue;
    seenPacks.add(realPack);

    const inspected = inspectPackDir(realPack);
    if (!inspected) {
      warnings.push(
        `Mounted pack directory contains no rules/*.md, AGENTS.md, skills/, agents/, prompts/, themes/, or workflows/: ${resolved}`,
      );
      continue;
    }
    packsCount += 1;
    appendInspectedPack(inspected, buckets);
  }

  return {
    rules: [...buckets.rules, ...mounts.rules],
    skills: [...mounts.skills, ...buckets.skills],
    agents: [...(mounts.agents ?? []), ...buckets.agents],
    prompts: buckets.prompts,
    themes: buckets.themes,
    workflows: buckets.workflows,
    packsCount,
    warnings,
  };
}

function loadMountedRules(rulePaths: readonly string[], cwd: string, homeDir: string, warnings: string[]): MountedRule[] {
  const rules: MountedRule[] = [];
  const seenRulePaths = new Set<string>();
  for (const rawRulePath of rulePaths) {
    const resolved = expandHome(rawRulePath, cwd, homeDir);
    if (!existsSync(resolved)) {
      warnings.push(`Mounted rule file not found: ${resolved}`);
      continue;
    }
    try {
      const real = realpathSync(resolved);
      if (seenRulePaths.has(real)) continue;
      seenRulePaths.add(real);
      rules.push({ path: real, content: readFileSync(real, "utf8") });
    } catch (err) {
      warnings.push(`Failed to read mounted rule ${resolved}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return rules;
}

function evaluateMountedSkillTier(
  names: readonly string[],
  realPath: string,
  frontmatter: Record<string, unknown>,
  skillTiers: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
): SkillTier {
  let sawManual = false;
  for (const candidateName of names) {
    const tier = evaluateSkillTier({ name: candidateName, filePath: realPath, frontmatter }, skillTiers, nameLists);
    if (tier === "disabled") return "disabled";
    if (tier === "manual") sawManual = true;
  }
  return sawManual ? "manual" : "always";
}

function collectMountedSkillCandidates(resolvedRoot: string, visitedDirs: Set<string>, warnings: string[]): string[] {
  const candidateFiles: string[] = [];
  try {
    const st = statSync(resolvedRoot);
    if (st.isFile() && resolvedRoot.endsWith(".md")) candidateFiles.push(resolvedRoot);
    else if (st.isDirectory()) collectSkillFiles(resolvedRoot, candidateFiles, visitedDirs);
  } catch (err) {
    warnings.push(`Failed to inspect mounted skills path ${resolvedRoot}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return candidateFiles;
}

function loadMountedSkillsFromRoot(
  rawSkillRoot: string,
  cwd: string,
  homeDir: string,
  skillTiers: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
  skills: ResolvedMounts["skills"],
  seen: { realPaths: Set<string>; names: Set<string> },
  visitedDirs: Set<string>,
  warnings: string[],
): void {
  const resolvedRoot = expandHome(rawSkillRoot, cwd, homeDir);
  if (!existsSync(resolvedRoot)) {
    warnings.push(`Mounted skills path not found: ${resolvedRoot}`);
    return;
  }
  for (const filePath of collectMountedSkillCandidates(resolvedRoot, visitedDirs, warnings)) {
    try {
      const realPath = realpathSync(filePath);
      if (seen.realPaths.has(realPath)) continue;
      seen.realPaths.add(realPath);
      const parsed = parseFrontmatter<Record<string, unknown>>(readFileSync(realPath, "utf8"));
      const frontmatter = parsed.frontmatter ?? {};
      const baseDir = dirname(realPath);
      const fmName = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : undefined;
      const name = fmName ?? inferCanonicalSkillName(realPath);
      if (seen.names.has(name)) continue;
      seen.names.add(name);
      const candidateNames = [...new Set([name, inferCanonicalSkillName(realPath), inferCanonicalSkillName(filePath)].filter(Boolean))];
      const tier = evaluateMountedSkillTier(candidateNames, realPath, frontmatter, skillTiers, nameLists);
      skills[tier].push({ name, filePath: realPath, baseDir, frontmatter, tier });
    } catch (err) {
      warnings.push(`Failed to parse mounted skill ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function computeSkillBudget(alwaysSkills: readonly DiscoveredSkill[], mounts: MountsConfig): SkillBudgetReport {
  const maxAlwaysCount = mounts.skillBudget?.maxAlwaysCount ?? DEFAULT_SKILL_BUDGET.maxAlwaysCount;
  const maxAlwaysChars = mounts.skillBudget?.maxAlwaysChars ?? DEFAULT_SKILL_BUDGET.maxAlwaysChars;
  let alwaysChars = 0;
  let estimatedTokens = 0;
  for (const s of alwaysSkills) {
    const desc = typeof s.frontmatter.description === "string" ? s.frontmatter.description : "";
    alwaysChars += s.name.length + desc.length;
    estimatedTokens += estimateSkillPromptTokens(`${s.name} ${desc}`);
  }
  const exceeded = alwaysSkills.length > maxAlwaysCount || alwaysChars > maxAlwaysChars;
  return {
    alwaysCount: alwaysSkills.length,
    alwaysChars,
    estimatedTokens,
    maxAlwaysCount,
    maxAlwaysChars,
    exceeded,
    warning: exceeded
      ? `Skill prompt budget exceeded: ${alwaysSkills.length} always skills (${alwaysChars} chars / ~${estimatedTokens} tok) exceeds limit (${maxAlwaysCount} skills / ${maxAlwaysChars} chars). Use mounts.skillTiers (e.g. nameListFile) to move lower-frequency skills to "manual".`
      : undefined,
  };
}

export function resolveExternalMounts(
  mounts: MountsConfig,
  cwd: string,
  homeDir = homedir(),
): ResolvedMounts {
  const expanded = expandMountPacks(mounts, cwd, homeDir);
  const warnings: string[] = [...expanded.warnings];
  const rules = loadMountedRules(expanded.rules, cwd, homeDir, warnings);

  const nameLists = new Map<string, Set<string>>();
  for (const rule of mounts.skillTiers) {
    const fileRef = rule.match.nameListFile;
    if (fileRef && !nameLists.has(fileRef)) {
      nameLists.set(fileRef, loadNameListFile(fileRef, cwd, homeDir, warnings));
    }
  }

  const skills: ResolvedMounts["skills"] = { always: [], manual: [], disabled: [] };
  const seenSkills = { realPaths: new Set<string>(), names: new Set<string>() };
  const visitedDirs = new Set<string>();
  for (const rawSkillRoot of expanded.skills) {
    loadMountedSkillsFromRoot(
      rawSkillRoot,
      cwd,
      homeDir,
      mounts.skillTiers,
      nameLists,
      skills,
      seenSkills,
      visitedDirs,
      warnings,
    );
  }

  const budget = computeSkillBudget(skills.always, mounts);
  return {
    rules,
    skills,
    promptPaths: expanded.prompts,
    themePaths: expanded.themes,
    workflowDirs: expanded.workflows,
    packsCount: expanded.packsCount,
    budget,
    nameLists,
    warnings,
  };
}
