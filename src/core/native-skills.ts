import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { MountsConfig, SkillTier, SkillTierRule } from "./config-schema.js";
import { isBundledPackPath } from "./config/bundled-packs.js";
import { resolveEffectiveHomeDir, resolveUserAgentsSkillsDir } from "./config/user-agents.js";
import {
  type ResolvedMounts,
  evaluateSkillTier,
  inferCanonicalSkillName,
  resolveExternalMounts,
} from "./mounts.js";
import { verifyProjectTrust } from "./trust-ledger.js";

export interface UnifiedDiscoveredSkill {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
  readonly frontmatter: Record<string, unknown>;
  readonly tier: SkillTier;
  readonly disableModelInvocation: boolean;
  readonly raw?: string;
}

export interface UnifiedSessionSkills {
  readonly mounts: ResolvedMounts;
  readonly catalogAlways: readonly UnifiedDiscoveredSkill[];
  readonly byName: ReadonlyMap<string, UnifiedDiscoveredSkill>;
  readonly disabledNames: ReadonlySet<string>;
  readonly disabledRealPaths: ReadonlySet<string>;
}

export function normalizePathSafe(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

export function readSkillFrontmatterSafe(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    return parseFrontmatter<Record<string, unknown>>(readFileSync(filePath, "utf8")).frontmatter ?? {};
  } catch {
    return {};
  }
}

export function evaluateCandidateSkillFile(
  candidatePath: string,
  requestedName: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
  preloadedFrontmatter?: Record<string, unknown>,
): { matched: boolean; tier: SkillTier } {
  const canonical = normalizePathSafe(candidatePath);
  const fm = preloadedFrontmatter ?? readSkillFrontmatterSafe(canonical);
  const fmName = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : undefined;
  const canonicalName = inferCanonicalSkillName(canonical);
  const candidateNames = new Set<string>([requestedName]);
  if (fmName) candidateNames.add(fmName);
  if (canonicalName) candidateNames.add(canonicalName);
  let sawManual = false;
  for (const name of candidateNames) {
    const tier = evaluateSkillTier({ name, filePath: canonical, frontmatter: fm }, tierRules, nameLists);
    if (tier === "disabled") return { matched: true, tier: "disabled" };
    if (tier === "manual") sawManual = true;
  }
  return { matched: true, tier: sawManual ? "manual" : "always" };
}

function statEntryKind(
  entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean },
  full: string,
): "file" | "dir" | "other" {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "dir";
  if (!entry.isSymbolicLink()) return "other";
  try {
    const st = statSync(full);
    if (st.isFile()) return "file";
    if (st.isDirectory()) return "dir";
  } catch {
    return "other";
  }
  return "other";
}

export function collectNativeSkillFilesInDir(baseDir: string, depth = 0, visited = new Set<string>()): string[] {
  if (!existsSync(baseDir) || depth > 3) return [];
  const canonicalDir = normalizePathSafe(baseDir);
  if (visited.has(canonicalDir)) return [];
  visited.add(canonicalDir);
  const files: string[] = [];
  try {
    const entries = readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(baseDir, entry.name);
      const kind = statEntryKind(entry, full);
      if (kind === "file" && entry.name.endsWith(".md") && depth === 0) {
        files.push(full);
      } else if (kind === "dir") {
        const skillMd = join(full, "SKILL.md");
        if (existsSync(skillMd)) files.push(skillMd);
        else files.push(...collectNativeSkillFilesInDir(full, depth + 1, visited));
      }
    }
  } catch {
    return files;
  }
  return files;
}

export function inferSkillNameFromPath(filePath: string, frontmatter: Record<string, unknown>): string {
  if (typeof frontmatter.name === "string" && frontmatter.name.trim()) return frontmatter.name.trim();
  return inferCanonicalSkillName(filePath);
}

export function resolveNativeAutoSkillRoots(
  teaHome: string,
  cwd: string,
  includeUserAgentsSkills: boolean,
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome = homedir(),
): string[] {
  const roots = [join(teaHome, "skills")];
  // Match Pi 1.12.0: project-local .pi/skills and .agents/skills only auto-discover when trusted.
  if (verifyProjectTrust(teaHome, cwd).status === "trusted") {
    roots.push(join(cwd, ".pi", "skills"), join(cwd, ".agents", "skills"));
  }
  if (includeUserAgentsSkills) {
    const userAgentsDir = resolveUserAgentsSkillsDir(env, fallbackHome);
    if (userAgentsDir) roots.push(userAgentsDir);
  }
  return roots;
}

export function collectNativeAutoSkillNames(
  teaHome: string,
  cwd: string,
  includeUserAgentsSkills: boolean,
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome = homedir(),
): Set<string> {
  const names = new Set<string>();
  const roots = resolveNativeAutoSkillRoots(teaHome, cwd, includeUserAgentsSkills, env, fallbackHome);
  for (const root of roots) {
    for (const file of collectNativeSkillFilesInDir(root)) {
      const canonical = normalizePathSafe(file);
      const fm = readSkillFrontmatterSafe(canonical);
      const name = inferSkillNameFromPath(canonical, fm);
      if (name) names.add(name);
    }
  }
  return names;
}

function resolveNativeSkillTierInRoot(
  root: string,
  skillName: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
): SkillTier | null {
  let firstAllowed: "always" | "manual" | null = null;
  const seen = new Set<string>();
  const evaluatePath = (filePath: string): SkillTier | null => {
    const canonical = normalizePathSafe(filePath);
    if (seen.has(canonical)) return null;
    seen.add(canonical);
    const tier = evaluateCandidateSkillFile(canonical, skillName, tierRules, nameLists).tier;
    if (tier === "disabled") return "disabled";
    if (!firstAllowed) firstAllowed = tier;
    return null;
  };

  for (const candidate of [join(root, skillName, "SKILL.md"), join(root, `${skillName}.md`)]) {
    if (existsSync(candidate) && evaluatePath(candidate) === "disabled") return "disabled";
  }
  for (const file of collectNativeSkillFilesInDir(root)) {
    const canonical = normalizePathSafe(file);
    if (seen.has(canonical)) continue;
    const fm = readSkillFrontmatterSafe(canonical);
    const fmName = typeof fm.name === "string" ? fm.name.trim() : "";
    const inferredName = inferSkillNameFromPath(canonical, fm);
    if ((fmName === skillName || inferredName === skillName) && evaluatePath(canonical) === "disabled") {
      return "disabled";
    }
  }
  return firstAllowed;
}

export function isSkillDisabledInUntrustedProjectRoots(
  skillName: string,
  teaHome: string,
  cwd: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
): boolean {
  if (!skillName || skillName.includes("/") || skillName.includes("\\") || skillName === "." || skillName === "..") {
    return false;
  }
  if (verifyProjectTrust(teaHome, cwd).status === "trusted") return false;
  for (const root of [join(cwd, ".pi", "skills"), join(cwd, ".agents", "skills")]) {
    if (resolveNativeSkillTierInRoot(root, skillName, tierRules, nameLists) === "disabled") {
      return true;
    }
  }
  return false;
}

export function resolveNativeSkillTierOnDisk(
  skillName: string,
  teaHome: string,
  cwd: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
  includeUserAgentsSkills: boolean,
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome = homedir(),
  options?: { includeUntrustedProjectFallback?: boolean },
): SkillTier | null {
  if (!skillName || skillName.includes("/") || skillName.includes("\\") || skillName === "." || skillName === "..") {
    return null;
  }
  const activeRoots = resolveNativeAutoSkillRoots(teaHome, cwd, includeUserAgentsSkills, env, fallbackHome);
  // Scan every trust-scoped auto-discovery root completely in priority order and fail closed
  // if any matching candidate is disabled so lower-priority roots or untrusted decoys cannot shadow it.
  let firstAllowed: "always" | "manual" | null = null;
  for (const root of activeRoots) {
    const tier = resolveNativeSkillTierInRoot(root, skillName, tierRules, nameLists);
    if (tier === "disabled") return "disabled";
    if (tier && !firstAllowed) firstAllowed = tier;
  }
  if (firstAllowed) return firstAllowed;
  if (options?.includeUntrustedProjectFallback !== false) {
    if (isSkillDisabledInUntrustedProjectRoots(skillName, teaHome, cwd, tierRules, nameLists)) {
      return "disabled";
    }
  }
  return null;
}

interface ScannedNativeFile {
  readonly canonical: string;
  readonly raw: string;
  readonly frontmatter: Record<string, unknown>;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly tier: SkillTier;
}

function scanNativeSkillFile(
  filePath: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
): ScannedNativeFile | null {
  const canonical = normalizePathSafe(filePath);
  let raw: string;
  try {
    raw = readFileSync(canonical, "utf8");
  } catch {
    return null;
  }
  let frontmatter: Record<string, unknown> = {};
  try {
    frontmatter = parseFrontmatter<Record<string, unknown>>(raw).frontmatter ?? {};
  } catch {
    frontmatter = {};
  }
  const inferredName = inferSkillNameFromPath(canonical, frontmatter);
  const linkInferredName = inferCanonicalSkillName(filePath);
  const canonicalInferredName = inferCanonicalSkillName(canonical);
  const fmName = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : undefined;
  const aliases = [...new Set([inferredName, linkInferredName, canonicalInferredName, ...(fmName ? [fmName] : [])].filter(Boolean))];
  const primaryName = fmName || linkInferredName || inferredName;

  let sawManual = false;
  for (const alias of aliases) {
    const tier = evaluateCandidateSkillFile(canonical, alias, tierRules, nameLists, frontmatter).tier;
    if (tier === "disabled") {
      return { canonical, raw, frontmatter, name: primaryName, aliases, tier: "disabled" };
    }
    if (tier === "manual") sawManual = true;
  }
  return { canonical, raw, frontmatter, name: primaryName, aliases, tier: sawManual ? "manual" : "always" };
}

function registerDisabledAliases(
  disabledNames: Set<string>,
  disabledRealPaths: Set<string>,
  canonical: string,
  aliases: readonly string[],
): void {
  disabledRealPaths.add(canonical);
  for (const alias of aliases) {
    if (alias) disabledNames.add(alias);
  }
}

function isDisableModelInvocation(frontmatter: Record<string, unknown>): boolean {
  return frontmatter["disable-model-invocation"] === true;
}

function collectDisabledMountedSkills(
  mounts: ResolvedMounts,
  disabledNames: Set<string>,
  disabledRealPaths: Set<string>,
): void {
  for (const s of mounts.skills.disabled) {
    const canonical = normalizePathSafe(s.filePath);
    const fmName = typeof s.frontmatter.name === "string" && s.frontmatter.name.trim() ? s.frontmatter.name.trim() : undefined;
    registerDisabledAliases(disabledNames, disabledRealPaths, canonical, [
      s.name,
      inferCanonicalSkillName(canonical),
      ...(fmName ? [fmName] : []),
    ]);
  }
}

function scanActiveAndUntrustedNativeRoots(params: {
  activeRoots: readonly string[];
  untrustedProjectRoots: readonly string[];
  tierRules: SkillTierRule[];
  nameLists: Map<string, Set<string>>;
  disabledNames: Set<string>;
  disabledRealPaths: Set<string>;
}): { activeNativeCandidates: ScannedNativeFile[]; nativeNames: Set<string> } {
  const activeNativeCandidates: ScannedNativeFile[] = [];
  const nativeNames = new Set<string>();
  for (const root of params.activeRoots) {
    for (const file of collectNativeSkillFilesInDir(root)) {
      const scanned = scanNativeSkillFile(file, params.tierRules, params.nameLists);
      if (!scanned) continue;
      if (scanned.tier === "disabled") {
        registerDisabledAliases(params.disabledNames, params.disabledRealPaths, scanned.canonical, scanned.aliases);
        continue;
      }
      for (const alias of scanned.aliases) nativeNames.add(alias);
      activeNativeCandidates.push(scanned);
    }
  }
  for (const root of params.untrustedProjectRoots) {
    for (const file of collectNativeSkillFilesInDir(root)) {
      const scanned = scanNativeSkillFile(file, params.tierRules, params.nameLists);
      if (scanned?.tier === "disabled") {
        // Untrusted project roots are never loaded; record only canonical file paths so
        // untrusted decoys cannot DoS legitimate trusted <TEA_HOME>/skills or mounted skills by name.
        params.disabledRealPaths.add(scanned.canonical);
      }
    }
  }
  return { activeNativeCandidates, nativeNames };
}

function createAllowedSkillCollector(
  disabledNames: ReadonlySet<string>,
  disabledRealPaths: ReadonlySet<string>,
): {
  byName: Map<string, UnifiedDiscoveredSkill>;
  catalogAlways: UnifiedDiscoveredSkill[];
  registerAllowed: (entry: UnifiedDiscoveredSkill, extraAliases?: readonly string[]) => void;
} {
  const byName = new Map<string, UnifiedDiscoveredSkill>();
  const seenRealPaths = new Set<string>();
  const catalogAlways: UnifiedDiscoveredSkill[] = [];

  const registerAllowed = (entry: UnifiedDiscoveredSkill, extraAliases: readonly string[] = []): void => {
    if (disabledRealPaths.has(entry.filePath) || disabledNames.has(entry.name)) return;
    if (extraAliases.some((alias) => disabledNames.has(alias))) return;
    if (seenRealPaths.has(entry.filePath) || byName.has(entry.name)) return;
    seenRealPaths.add(entry.filePath);
    byName.set(entry.name, entry);
    for (const alias of extraAliases) {
      if (alias && !byName.has(alias)) byName.set(alias, entry);
    }
    if (entry.tier === "always" && !entry.disableModelInvocation && entry.description.length > 0) {
      catalogAlways.push(entry);
    }
  };
  return { byName, catalogAlways, registerAllowed };
}

function getSkillDescription(frontmatter: Record<string, unknown>): string {
  return typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
}

function registerMountedUnifiedSkills(params: {
  mounts: ResolvedMounts;
  nativeNames: ReadonlySet<string>;
  tierRules: SkillTierRule[];
  disabledNames: Set<string>;
  disabledRealPaths: Set<string>;
  registerAllowed: (entry: UnifiedDiscoveredSkill, extraAliases?: readonly string[]) => void;
}): void {
  for (const s of [...params.mounts.skills.always, ...params.mounts.skills.manual]) {
    if (isBundledPackPath(s.filePath) && params.nativeNames.has(s.name)) continue;
    const canonical = normalizePathSafe(s.filePath);
    const fmName = typeof s.frontmatter.name === "string" && s.frontmatter.name.trim() ? s.frontmatter.name.trim() : undefined;
    const extraAliases = [inferCanonicalSkillName(canonical), ...(fmName ? [fmName] : [])];
    const verifiedTier = evaluateCandidateSkillFile(
      canonical,
      s.name,
      params.tierRules,
      params.mounts.nameLists,
      s.frontmatter,
    ).tier;
    if (verifiedTier === "disabled") {
      registerDisabledAliases(params.disabledNames, params.disabledRealPaths, canonical, [s.name, ...extraAliases]);
      continue;
    }
    params.registerAllowed(
      {
        name: s.name,
        description: getSkillDescription(s.frontmatter),
        filePath: canonical,
        baseDir: s.baseDir,
        frontmatter: s.frontmatter,
        tier: verifiedTier,
        disableModelInvocation: isDisableModelInvocation(s.frontmatter),
      },
      extraAliases,
    );
  }
}

export function discoverUnifiedSessionSkills(params: {
  mountsConfig: MountsConfig;
  cwd: string;
  teaHome: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  preloadedMounts?: ResolvedMounts;
}): UnifiedSessionSkills {
  const env = params.env ?? process.env;
  const homeDir = params.homeDir ?? resolveEffectiveHomeDir(env);
  const mounts = params.preloadedMounts ?? resolveExternalMounts(params.mountsConfig, params.cwd, homeDir);
  const trusted = verifyProjectTrust(params.teaHome, params.cwd).status === "trusted";
  const activeRoots = resolveNativeAutoSkillRoots(
    params.teaHome,
    params.cwd,
    params.mountsConfig.useUserAgents !== false,
    env,
    homeDir,
  );
  const untrustedProjectRoots = trusted ? [] : [join(params.cwd, ".pi", "skills"), join(params.cwd, ".agents", "skills")];

  const disabledNames = new Set<string>();
  const disabledRealPaths = new Set<string>();
  collectDisabledMountedSkills(mounts, disabledNames, disabledRealPaths);

  const { activeNativeCandidates, nativeNames } = scanActiveAndUntrustedNativeRoots({
    activeRoots,
    untrustedProjectRoots,
    tierRules: params.mountsConfig.skillTiers,
    nameLists: mounts.nameLists,
    disabledNames,
    disabledRealPaths,
  });

  const { byName, catalogAlways, registerAllowed } = createAllowedSkillCollector(disabledNames, disabledRealPaths);

  for (const candidate of activeNativeCandidates) {
    registerAllowed(
      {
        name: candidate.name,
        description: getSkillDescription(candidate.frontmatter),
        filePath: candidate.canonical,
        baseDir: dirname(candidate.canonical),
        frontmatter: candidate.frontmatter,
        tier: candidate.tier,
        disableModelInvocation: isDisableModelInvocation(candidate.frontmatter),
        raw: candidate.raw,
      },
      candidate.aliases,
    );
  }

  registerMountedUnifiedSkills({
    mounts,
    nativeNames,
    tierRules: params.mountsConfig.skillTiers,
    disabledNames,
    disabledRealPaths,
    registerAllowed,
  });

  return { mounts, catalogAlways, byName, disabledNames, disabledRealPaths };
}
