import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { type SkillTierRule, resolveTeaHome } from "../core/config-layers.js";
import { isBundledPackPath } from "../core/config/bundled-packs.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { extractLeadingRawSkillName, extractSkillMentionNames } from "./session/skill-invocation.js";
import { type ResolvedMounts, evaluateSkillTier, resolveExternalMounts } from "../core/mounts.js";
import { verifyProjectTrust } from "../core/trust-ledger.js";

function readSkillFrontmatterSafe(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    return parseFrontmatter<Record<string, unknown>>(readFileSync(filePath, "utf8")).frontmatter ?? {};
  } catch {
    return {};
  }
}

function normalizePathSafe(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

export function evaluateCandidateSkillFile(
  candidatePath: string,
  requestedName: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
): { matched: boolean; tier: "always" | "manual" | "disabled" } {
  const canonical = normalizePathSafe(candidatePath);
  const fm = readSkillFrontmatterSafe(canonical);
  const fmName = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : undefined;
  const reqTier = evaluateSkillTier({ name: requestedName, filePath: canonical, frontmatter: fm }, tierRules, nameLists);
  if (reqTier === "disabled") return { matched: true, tier: "disabled" };
  if (fmName && fmName !== requestedName) {
    const fmTier = evaluateSkillTier({ name: fmName, filePath: canonical, frontmatter: fm }, tierRules, nameLists);
    if (fmTier === "disabled") return { matched: true, tier: "disabled" };
    if (fmTier === "manual" || reqTier === "manual") return { matched: true, tier: "manual" };
  }
  return { matched: true, tier: reqTier };
}

function statEntryKind(entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }, full: string): "file" | "dir" | "other" {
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

function collectNativeSkillFilesInDir(baseDir: string, depth = 0, visited = new Set<string>()): string[] {
  if (!existsSync(baseDir) || depth > 3) return [];
  const canonicalDir = normalizePathSafe(baseDir);
  if (visited.has(canonicalDir)) return [];
  visited.add(canonicalDir);
  const files: string[] = [];
  try {
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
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

function inferSkillNameFromPath(filePath: string, frontmatter: Record<string, unknown>): string {
  if (typeof frontmatter.name === "string" && frontmatter.name.trim()) return frontmatter.name.trim();
  const base = basename(filePath);
  return base === "SKILL.md" ? basename(dirname(filePath)) : basename(filePath, ".md");
}

function resolveUserAgentsSkillsDir(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return home ? join(home, ".agents", "skills") : undefined;
}

function resolveNativeAutoSkillRoots(
  teaHome: string,
  cwd: string,
  includeUserAgentsSkills: boolean,
  env: NodeJS.ProcessEnv,
): string[] {
  const roots = [join(teaHome, "skills")];
  // Match Pi 1.9.1: project-local .pi/skills and .agents/skills only auto-discover when trusted.
  if (verifyProjectTrust(teaHome, cwd).status === "trusted") {
    roots.push(join(cwd, ".pi", "skills"), join(cwd, ".agents", "skills"));
  }
  if (includeUserAgentsSkills) {
    const userAgentsDir = resolveUserAgentsSkillsDir(env);
    if (userAgentsDir) roots.push(userAgentsDir);
  }
  return roots;
}

function collectNativeAutoSkillNames(
  teaHome: string,
  cwd: string,
  includeUserAgentsSkills: boolean,
  env: NodeJS.ProcessEnv,
): Set<string> {
  const names = new Set<string>();
  const roots = resolveNativeAutoSkillRoots(teaHome, cwd, includeUserAgentsSkills, env);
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
): "always" | "manual" | "disabled" | null {
  let firstAllowed: "always" | "manual" | null = null;
  const seen = new Set<string>();
  const evaluatePath = (filePath: string): "always" | "manual" | "disabled" | null => {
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

function resolveNativeSkillTierOnDisk(
  skillName: string,
  teaHome: string,
  cwd: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
  includeUserAgentsSkills: boolean,
  env: NodeJS.ProcessEnv,
): "always" | "manual" | "disabled" | null {
  if (!skillName || skillName.includes("/") || skillName.includes("\\") || skillName === "." || skillName === "..") {
    return null;
  }
  const trusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  const activeRoots = resolveNativeAutoSkillRoots(teaHome, cwd, includeUserAgentsSkills, env);
  // Scan every trust-scoped auto-discovery root completely in priority order and fail closed
  // if any matching candidate is disabled so lower-priority roots or untrusted decoys cannot shadow it.
  let firstAllowed: "always" | "manual" | null = null;
  for (const root of activeRoots) {
    const tier = resolveNativeSkillTierInRoot(root, skillName, tierRules, nameLists);
    if (tier === "disabled") return "disabled";
    if (tier && !firstAllowed) firstAllowed = tier;
  }
  if (firstAllowed) return firstAllowed;
  if (!trusted) {
    for (const root of [join(cwd, ".pi", "skills"), join(cwd, ".agents", "skills")]) {
      if (resolveNativeSkillTierInRoot(root, skillName, tierRules, nameLists) === "disabled") {
        return "disabled";
      }
    }
  }
  return null;
}

function resolveLoadedSkillCommandTier(
  pi: ExtensionAPI,
  skillName: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
): "always" | "manual" | "disabled" | null {
  if (typeof pi.getCommands !== "function") return null;
  const cmd = pi
    .getCommands()
    .find((entry) => entry.source === "skill" && (entry.name === skillName || entry.name === `skill:${skillName}`));
  const path = cmd?.sourceInfo?.path;
  if (!path) return null;
  return evaluateCandidateSkillFile(normalizePathSafe(path), skillName, tierRules, nameLists).tier;
}

interface MountsRuntimeState {
  lastCwd: string;
  cachedEffective: unknown;
  cachedMounts: ResolvedMounts | null;
  cachedRules: SkillTierRule[];
  cachedIgnoreUserAgentsSkills: boolean;
  cachedMountedByPath: Map<string, "always" | "manual" | "disabled">;
  cachedCanonicalRuleKeys: string[];
  cachedDisabledNativeNames: Set<string>;
  cachedYieldedBundledNames: Set<string>;
  cachedNativeSkillTiers: Map<string, "always" | "manual" | "disabled">;
}

function buildMountedByPathIndex(mounts: ResolvedMounts): Map<string, "always" | "manual" | "disabled"> {
  const index = new Map<string, "always" | "manual" | "disabled">();
  for (const s of mounts.skills.always) index.set(normalizePathSafe(s.filePath), "always");
  for (const s of mounts.skills.manual) index.set(normalizePathSafe(s.filePath), "manual");
  for (const s of mounts.skills.disabled) index.set(normalizePathSafe(s.filePath), "disabled");
  return index;
}

function refreshMountsState(
  state: MountsRuntimeState,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { teaHome: string; mounts: ResolvedMounts; tierRules: SkillTierRule[]; ignoreUserAgentsSkills: boolean } {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const mounts = resolveExternalMounts(effective.mounts, cwd);
  state.cachedDisabledNativeNames = new Set<string>();
  state.cachedNativeSkillTiers = new Map<string, "always" | "manual" | "disabled">();
  if (state.lastCwd !== cwd) state.cachedYieldedBundledNames = new Set<string>();
  state.lastCwd = cwd;
  state.cachedEffective = effective;
  state.cachedMounts = mounts;
  state.cachedRules = effective.mounts.skillTiers;
  state.cachedIgnoreUserAgentsSkills = Boolean(effective.mounts.ignoreUserAgentsSkills);
  state.cachedMountedByPath = buildMountedByPathIndex(mounts);
  state.cachedCanonicalRuleKeys = mounts.rules.map((r) => normalizePathSafe(r.path));
  return {
    teaHome,
    mounts,
    tierRules: effective.mounts.skillTiers,
    ignoreUserAgentsSkills: state.cachedIgnoreUserAgentsSkills,
  };
}

function applyMountsToSystemPrompt(
  opts: {
    contextFiles: Array<{ path: string; content: string }>;
    skills: Array<{ name: string; filePath: string; disableModelInvocation?: boolean }>;
  },
  mounts: ResolvedMounts,
  tierRules: SkillTierRule[],
  mountedByPath: ReadonlyMap<string, "always" | "manual" | "disabled">,
  canonicalRuleKeys: readonly string[],
  cachedDisabledNativeNames: Set<string>,
  cachedNativeSkillTiers: Map<string, "always" | "manual" | "disabled">,
): void {
  const existingContextPaths = new Set(opts.contextFiles.map((f) => normalizePathSafe(f.path)));
  for (let i = 0; i < mounts.rules.length; i += 1) {
    const rule = mounts.rules[i]!;
    const key = canonicalRuleKeys[i] ?? normalizePathSafe(rule.path);
    if (!existingContextPaths.has(key)) {
      existingContextPaths.add(key);
      opts.contextFiles.push({ path: rule.path, content: rule.content });
    }
  }

  const nextSkills: typeof opts.skills = [];
  const seenSkillPaths = new Set<string>();
  for (const skill of opts.skills) {
    const canonical = normalizePathSafe(skill.filePath);
    if (seenSkillPaths.has(canonical)) continue;
    seenSkillPaths.add(canonical);

    const cacheKey = `${canonical}\0${skill.name}`;
    let tier = mountedByPath.get(canonical) ?? cachedNativeSkillTiers.get(cacheKey);
    if (!tier) {
      tier = evaluateCandidateSkillFile(canonical, skill.name, tierRules, mounts.nameLists).tier;
      cachedNativeSkillTiers.set(cacheKey, tier);
    }
    if (tier === "disabled") {
      cachedDisabledNativeNames.add(skill.name);
      continue;
    }
    nextSkills.push(tier === "manual" ? { ...skill, disableModelInvocation: true } : skill);
  }
  opts.skills = nextSkills;
}

function isSingleSkillDisabled(
  pi: ExtensionAPI,
  skillName: string,
  ctx: ExtensionContext,
  state: MountsRuntimeState,
  snapshot: {
    teaHome: string;
    mounts: NonNullable<MountsRuntimeState["cachedMounts"]>;
    tierRules: SkillTierRule[];
    ignoreUserAgentsSkills: boolean;
  },
  env: NodeJS.ProcessEnv,
): boolean {
  // Pi loads native auto-discovered skills ahead of extension resources_discover on name collisions,
  // so check loaded Pi commands, cached disabled natives, and on-disk native roots before allowing an external mount.
  const loadedTier = resolveLoadedSkillCommandTier(pi, skillName, snapshot.tierRules, snapshot.mounts.nameLists);
  if (loadedTier === "disabled") return true;

  if (state.lastCwd === ctx.cwd && state.cachedDisabledNativeNames.has(skillName)) return true;

  if (snapshot.mounts.skills.disabled.some((s) => s.name === skillName)) return true;

  const nativeTier = resolveNativeSkillTierOnDisk(
    skillName,
    snapshot.teaHome,
    ctx.cwd,
    snapshot.tierRules,
    snapshot.mounts.nameLists,
    !snapshot.ignoreUserAgentsSkills,
    env,
  );
  if (nativeTier === "disabled") return true;

  const inMountedAllowed =
    snapshot.mounts.skills.always.some((s) => s.name === skillName) ||
    snapshot.mounts.skills.manual.some((s) => s.name === skillName);
  if ((!state.cachedYieldedBundledNames.has(skillName) && inMountedAllowed) || nativeTier || loadedTier) {
    return false;
  }

  return (
    evaluateSkillTier({ name: skillName, filePath: skillName, frontmatter: {} }, snapshot.tierRules, snapshot.mounts.nameLists) ===
    "disabled"
  );
}

function handleSkillInputGuard(
  pi: ExtensionAPI,
  text: string,
  ctx: ExtensionContext,
  state: MountsRuntimeState,
  env: NodeJS.ProcessEnv,
): { action: "continue" | "handled" } {
  const leadingRaw = extractLeadingRawSkillName(text);
  const skillNames = [...new Set([...(leadingRaw ? [leadingRaw] : []), ...extractSkillMentionNames(text)])];
  if (skillNames.length === 0) return { action: "continue" };

  const snapshot =
    state.cachedMounts && state.lastCwd === ctx.cwd
      ? {
          teaHome: resolveTeaHome(env),
          mounts: state.cachedMounts,
          tierRules: state.cachedRules,
          ignoreUserAgentsSkills: state.cachedIgnoreUserAgentsSkills,
        }
      : refreshMountsState(state, ctx.cwd, env);

  for (const skillName of skillNames) {
    if (isSingleSkillDisabled(pi, skillName, ctx, state, snapshot, env)) {
      ctx.ui.notify(`Skill '/skill:${skillName}' is disabled by tea mounts.skillTiers policy.`, "warning");
      return { action: "handled" };
    }
  }
  return { action: "continue" };
}

export function registerMountsExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const state: MountsRuntimeState = {
    lastCwd: process.cwd(),
    cachedEffective: null,
    cachedMounts: null,
    cachedRules: [],
    cachedIgnoreUserAgentsSkills: false,
    cachedMountedByPath: new Map(),
    cachedCanonicalRuleKeys: [],
    cachedDisabledNativeNames: new Set<string>(),
    cachedYieldedBundledNames: new Set<string>(),
    cachedNativeSkillTiers: new Map<string, "always" | "manual" | "disabled">(),
  };

  pi.on("session_start", (_event, ctx) => {
    const { mounts } = refreshMountsState(state, ctx.cwd, env);
    if (mounts.budget.exceeded && mounts.budget.warning) {
      ctx.ui.notify(mounts.budget.warning, "warning");
    }
  });

  pi.on("session_compact", (_event, ctx) => {
    refreshMountsState(state, ctx.cwd, env);
  });

  pi.on("resources_discover", (event) => {
    const teaHome = resolveTeaHome(env);
    const canReuseStartupSnapshot =
      event.reason === "startup" &&
      state.cachedMounts !== null &&
      state.lastCwd === event.cwd &&
      resolveEffectiveConfigCached(teaHome, event.cwd, env).effective === state.cachedEffective;
    const { mounts, ignoreUserAgentsSkills } = canReuseStartupSnapshot
      ? { mounts: state.cachedMounts!, ignoreUserAgentsSkills: state.cachedIgnoreUserAgentsSkills }
      : refreshMountsState(state, event.cwd, env);
    state.cachedYieldedBundledNames = new Set<string>();
    const nativeNames = collectNativeAutoSkillNames(teaHome, event.cwd, !ignoreUserAgentsSkills, env);
    const skillPaths: string[] = [];
    for (const s of [...mounts.skills.always, ...mounts.skills.manual]) {
      if (isBundledPackPath(s.filePath) && nativeNames.has(s.name)) {
        state.cachedYieldedBundledNames.add(s.name);
        continue;
      }
      skillPaths.push(s.filePath);
    }
    return {
      skillPaths,
      ...(mounts.promptPaths.length > 0 ? { promptPaths: mounts.promptPaths } : {}),
      ...(mounts.themePaths.length > 0 ? { themePaths: mounts.themePaths } : {}),
    };
  });

  pi.on("before_agent_start", (event, ctx) => {
    const { mounts, tierRules } =
      state.cachedMounts && state.lastCwd === ctx.cwd
        ? { mounts: state.cachedMounts, tierRules: state.cachedRules }
        : refreshMountsState(state, ctx.cwd, env);
    applyMountsToSystemPrompt(
      event.systemPromptOptions as never,
      mounts,
      tierRules,
      state.cachedMountedByPath,
      state.cachedCanonicalRuleKeys,
      state.cachedDisabledNativeNames,
      state.cachedNativeSkillTiers,
    );
  });

  pi.on("input", (event, ctx) => handleSkillInputGuard(pi, event.text, ctx, state, env));
}
