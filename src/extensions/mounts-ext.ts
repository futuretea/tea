import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { type SkillTierRule, resolveEffectiveConfig, resolveTeaHome } from "../core/config-layers.js";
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
  const candidates = [
    join(teaHome, "skills", skillName, "SKILL.md"),
    join(teaHome, "skills", `${skillName}.md`),
    join(cwd, ".pi", "skills", skillName, "SKILL.md"),
    join(cwd, ".pi", "skills", `${skillName}.md`),
    join(cwd, ".agents", "skills", skillName, "SKILL.md"),
    join(cwd, ".agents", "skills", `${skillName}.md`),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const canonical = normalizePathSafe(candidate);
    const fm = readSkillFrontmatterSafe(canonical);
    return evaluateSkillTier({ name: skillName, filePath: canonical, frontmatter: fm }, tierRules, nameLists);
  }
  return null;
}

export function registerMountsExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  let lastCwd = process.cwd();
  let cachedMounts: ResolvedMounts | null = null;
  let cachedRules: SkillTierRule[] = [];
  let cachedDisabledNativeNames = new Set<string>();

  const refreshMounts = (cwd: string): { teaHome: string; mounts: ResolvedMounts; tierRules: SkillTierRule[] } => {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
    const mounts = resolveExternalMounts(effective.mounts, cwd);
    if (lastCwd !== cwd) cachedDisabledNativeNames = new Set<string>();
    lastCwd = cwd;
    cachedMounts = mounts;
    cachedRules = effective.mounts.skillTiers;
    return { teaHome, mounts, tierRules: effective.mounts.skillTiers };
  };

  pi.on("session_start", (_event, ctx) => {
    const { mounts } = refreshMounts(ctx.cwd);
    if (mounts.budget.exceeded && mounts.budget.warning) {
      ctx.ui.notify(mounts.budget.warning, "warning");
    }
  });

  pi.on("resources_discover", (event) => {
    cachedDisabledNativeNames = new Set<string>();
    const { mounts } = refreshMounts(event.cwd);
    const skillPaths = [...mounts.skills.always, ...mounts.skills.manual].map((s) => s.filePath);
    return { skillPaths };
  });

  pi.on("before_agent_start", (event, ctx) => {
    const { mounts, tierRules } = refreshMounts(ctx.cwd);
    const opts = event.systemPromptOptions;

    // Idempotent injection of mounted rules into contextFiles (dedupe by canonical path).
    const existingContextPaths = new Set(opts.contextFiles.map((f) => normalizePathSafe(f.path)));
    for (const rule of mounts.rules) {
      const key = normalizePathSafe(rule.path);
      if (!existingContextPaths.has(key)) {
        existingContextPaths.add(key);
        opts.contextFiles.push({ path: rule.path, content: rule.content });
      }
    }

    // Build quick lookup from mounted skills so we avoid reparsing where already known.
    const mountedByPath = new Map<string, "always" | "manual" | "disabled">();
    for (const s of mounts.skills.always) mountedByPath.set(normalizePathSafe(s.filePath), "always");
    for (const s of mounts.skills.manual) mountedByPath.set(normalizePathSafe(s.filePath), "manual");
    for (const s of mounts.skills.disabled) mountedByPath.set(normalizePathSafe(s.filePath), "disabled");

    // Idempotent filtering/mutation of systemPromptOptions.skills (covers both mounted and native Pi skills).
    const nextSkills = [];
    const seenSkillPaths = new Set<string>();
    for (const skill of opts.skills) {
      const canonical = normalizePathSafe(skill.filePath);
      if (seenSkillPaths.has(canonical)) continue;
      seenSkillPaths.add(canonical);

      let tier = mountedByPath.get(canonical);
      if (!tier) {
        const fm = readSkillFrontmatterSafe(skill.filePath);
        tier = evaluateSkillTier({ name: skill.name, filePath: canonical, frontmatter: fm }, tierRules, mounts.nameLists);
      }
      if (tier === "disabled") {
        cachedDisabledNativeNames.add(skill.name);
        continue;
      }
      if (tier === "manual") {
        nextSkills.push({ ...skill, disableModelInvocation: true });
      } else {
        nextSkills.push(skill);
      }
    }
    opts.skills = nextSkills;
  });

  pi.on("input", (event, ctx) => {
    const match = /^\/skill:([^\s]+)/.exec(event.text.trim());
    if (!match) return { action: "continue" };
    const skillName = match[1];
    if (!skillName) return { action: "continue" };

    const { teaHome, mounts, tierRules } =
      cachedMounts && lastCwd === ctx.cwd
        ? { teaHome: resolveTeaHome(env), mounts: cachedMounts, tierRules: cachedRules }
        : refreshMounts(ctx.cwd);

    if (mounts.skills.disabled.some((s) => s.name === skillName)) {
      ctx.ui.notify(`Skill '/skill:${skillName}' is disabled by tea mounts.skillTiers policy.`, "warning");
      return { action: "handled" };
    }
    if (
      mounts.skills.always.some((s) => s.name === skillName) ||
      mounts.skills.manual.some((s) => s.name === skillName)
    ) {
      return { action: "continue" };
    }
    if (lastCwd === ctx.cwd && cachedDisabledNativeNames.has(skillName)) {
      ctx.ui.notify(`Skill '/skill:${skillName}' is disabled by tea mounts.skillTiers policy.`, "warning");
      return { action: "handled" };
    }

    const nativeTier = resolveNativeSkillTierOnDisk(skillName, teaHome, ctx.cwd, tierRules, mounts.nameLists);
    if (nativeTier === "disabled") {
      ctx.ui.notify(`Skill '/skill:${skillName}' is disabled by tea mounts.skillTiers policy.`, "warning");
      return { action: "handled" };
    }
    if (nativeTier === "always" || nativeTier === "manual") {
      return { action: "continue" };
    }

    const disabledByNameRule =
      evaluateSkillTier({ name: skillName, filePath: skillName, frontmatter: {} }, tierRules, mounts.nameLists) ===
      "disabled";
    if (disabledByNameRule) {
      ctx.ui.notify(`Skill '/skill:${skillName}' is disabled by tea mounts.skillTiers policy.`, "warning");
      return { action: "handled" };
    }
    return { action: "continue" };
  });
}
