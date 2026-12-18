import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { type SkillTierRule, resolveTeaHome } from "../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { type ResolvedMounts, evaluateSkillTier, resolveExternalMounts } from "../core/mounts.js";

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

function evaluateCandidateSkillFile(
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

function collectNativeSkillFilesInDir(baseDir: string): string[] {
  if (!existsSync(baseDir)) return [];
  const files: string[] = [];
  try {
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      const full = join(baseDir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(full);
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        const skillMd = join(full, "SKILL.md");
        if (existsSync(skillMd)) files.push(skillMd);
      }
    }
  } catch {
    return files;
  }
  return files;
}

function resolveNativeSkillTierOnDisk(
  skillName: string,
  teaHome: string,
  cwd: string,
  tierRules: SkillTierRule[],
  nameLists: Map<string, Set<string>>,
): "always" | "manual" | "disabled" | null {
  if (!skillName || skillName.includes("/") || skillName.includes("\\") || skillName === "." || skillName === "..") {
    return null;
  }
  const directCandidates = [
    join(teaHome, "skills", skillName, "SKILL.md"),
    join(teaHome, "skills", `${skillName}.md`),
    join(cwd, ".pi", "skills", skillName, "SKILL.md"),
    join(cwd, ".pi", "skills", `${skillName}.md`),
    join(cwd, ".agents", "skills", skillName, "SKILL.md"),
    join(cwd, ".agents", "skills", `${skillName}.md`),
  ];
  for (const candidate of directCandidates) {
    if (!existsSync(candidate)) continue;
    return evaluateCandidateSkillFile(candidate, skillName, tierRules, nameLists).tier;
  }

  // Fallback scan by canonical frontmatter.name when directory name differs from declared skill name.
  const roots = [join(teaHome, "skills"), join(cwd, ".pi", "skills"), join(cwd, ".agents", "skills")];
  for (const root of roots) {
    for (const file of collectNativeSkillFilesInDir(root)) {
      const canonical = normalizePathSafe(file);
      const fm = readSkillFrontmatterSafe(canonical);
      const fmName = typeof fm.name === "string" ? fm.name.trim() : "";
      if (fmName === skillName) {
        return evaluateCandidateSkillFile(canonical, skillName, tierRules, nameLists).tier;
      }
    }
  }
  return null;
}

interface MountsRuntimeState {
  lastCwd: string;
  cachedMounts: ResolvedMounts | null;
  cachedRules: SkillTierRule[];
  cachedDisabledNativeNames: Set<string>;
}

function refreshMountsState(
  state: MountsRuntimeState,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { teaHome: string; mounts: ResolvedMounts; tierRules: SkillTierRule[] } {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const mounts = resolveExternalMounts(effective.mounts, cwd);
  state.cachedDisabledNativeNames = new Set<string>();
  state.lastCwd = cwd;
  state.cachedMounts = mounts;
  state.cachedRules = effective.mounts.skillTiers;
  return { teaHome, mounts, tierRules: effective.mounts.skillTiers };
}

function applyMountsToSystemPrompt(
  opts: {
    contextFiles: Array<{ path: string; content: string }>;
    skills: Array<{ name: string; filePath: string; disableModelInvocation?: boolean }>;
  },
  mounts: ResolvedMounts,
  tierRules: SkillTierRule[],
  cachedDisabledNativeNames: Set<string>,
): void {
  const existingContextPaths = new Set(opts.contextFiles.map((f) => normalizePathSafe(f.path)));
  for (const rule of mounts.rules) {
    const key = normalizePathSafe(rule.path);
    if (!existingContextPaths.has(key)) {
      existingContextPaths.add(key);
      opts.contextFiles.push({ path: rule.path, content: rule.content });
    }
  }

  const mountedByPath = new Map<string, "always" | "manual" | "disabled">();
  for (const s of mounts.skills.always) mountedByPath.set(normalizePathSafe(s.filePath), "always");
  for (const s of mounts.skills.manual) mountedByPath.set(normalizePathSafe(s.filePath), "manual");
  for (const s of mounts.skills.disabled) mountedByPath.set(normalizePathSafe(s.filePath), "disabled");

  const nextSkills: typeof opts.skills = [];
  const seenSkillPaths = new Set<string>();
  for (const skill of opts.skills) {
    const canonical = normalizePathSafe(skill.filePath);
    if (seenSkillPaths.has(canonical)) continue;
    seenSkillPaths.add(canonical);

    const tier =
      mountedByPath.get(canonical) ??
      evaluateCandidateSkillFile(canonical, skill.name, tierRules, mounts.nameLists).tier;
    if (tier === "disabled") {
      cachedDisabledNativeNames.add(skill.name);
      continue;
    }
    nextSkills.push(tier === "manual" ? { ...skill, disableModelInvocation: true } : skill);
  }
  opts.skills = nextSkills;
}

function handleSkillInputGuard(
  text: string,
  ctx: ExtensionContext,
  state: MountsRuntimeState,
  env: NodeJS.ProcessEnv,
): { action: "continue" | "handled" } {
  const match = /^\/skill:([^\s]+)/.exec(text.trim());
  const skillName = match?.[1];
  if (!skillName) return { action: "continue" };

  const { teaHome, mounts, tierRules } =
    state.cachedMounts && state.lastCwd === ctx.cwd
      ? { teaHome: resolveTeaHome(env), mounts: state.cachedMounts, tierRules: state.cachedRules }
      : refreshMountsState(state, ctx.cwd, env);

  const blockDisabled = (): { action: "handled" } => {
    ctx.ui.notify(`Skill '/skill:${skillName}' is disabled by tea mounts.skillTiers policy.`, "warning");
    return { action: "handled" };
  };

  if (mounts.skills.disabled.some((s) => s.name === skillName)) return blockDisabled();
  if (
    mounts.skills.always.some((s) => s.name === skillName) ||
    mounts.skills.manual.some((s) => s.name === skillName)
  ) {
    return { action: "continue" };
  }
  if (state.lastCwd === ctx.cwd && state.cachedDisabledNativeNames.has(skillName)) return blockDisabled();

  const nativeTier = resolveNativeSkillTierOnDisk(skillName, teaHome, ctx.cwd, tierRules, mounts.nameLists);
  if (nativeTier === "disabled") return blockDisabled();
  if (nativeTier === "always" || nativeTier === "manual") return { action: "continue" };

  const disabledByName =
    evaluateSkillTier({ name: skillName, filePath: skillName, frontmatter: {} }, tierRules, mounts.nameLists) ===
    "disabled";
  return disabledByName ? blockDisabled() : { action: "continue" };
}

export function registerMountsExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const state: MountsRuntimeState = {
    lastCwd: process.cwd(),
    cachedMounts: null,
    cachedRules: [],
    cachedDisabledNativeNames: new Set<string>(),
  };

  pi.on("session_start", (_event, ctx) => {
    const { mounts } = refreshMountsState(state, ctx.cwd, env);
    if (mounts.budget.exceeded && mounts.budget.warning) {
      ctx.ui.notify(mounts.budget.warning, "warning");
    }
  });

  pi.on("resources_discover", (event) => {
    state.cachedDisabledNativeNames = new Set<string>();
    const { mounts } = refreshMountsState(state, event.cwd, env);
    return {
      skillPaths: [...mounts.skills.always, ...mounts.skills.manual].map((s) => s.filePath),
      ...(mounts.promptPaths.length > 0 ? { promptPaths: mounts.promptPaths } : {}),
      ...(mounts.themePaths.length > 0 ? { themePaths: mounts.themePaths } : {}),
    };
  });

  pi.on("before_agent_start", (event, ctx) => {
    const { mounts, tierRules } =
      state.cachedMounts && state.lastCwd === ctx.cwd
        ? { mounts: state.cachedMounts, tierRules: state.cachedRules }
        : refreshMountsState(state, ctx.cwd, env);
    applyMountsToSystemPrompt(event.systemPromptOptions as never, mounts, tierRules, state.cachedDisabledNativeNames);
  });

  pi.on("input", (event, ctx) => handleSkillInputGuard(event.text, ctx, state, env));
}
