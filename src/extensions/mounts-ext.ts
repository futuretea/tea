import { homedir } from "node:os";
import { type ExtensionAPI, type ExtensionContext, type Skill } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import type { MountsConfig, SkillTierRule } from "../core/config-schema.js";
import { isBundledPackPath } from "../core/config/bundled-packs.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { resolveEffectiveHomeDir } from "../core/config/user-agents.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import {
  collectNativeAutoSkillNames,
  evaluateCandidateSkillFile,
  isSkillDisabledInUntrustedProjectRoots,
  normalizePathSafe,
  resolveNativeSkillTierOnDisk,
} from "../core/native-skills.js";
import {
  type MountsRefreshHostState,
  applyRefreshedOverridesToSystemPrompt,
  captureBasePromptOptionsIfNeeded,
  clearRefreshOverrides,
  consumePendingSkillRefreshMessage,
  handleMountsSessionCompact,
  handleMountsSessionShutdown,
  handleMountsSessionStart,
  recordManagedSkillOwnership,
  registerRefreshCommand,
} from "./session/reminders/context-refresh-host.js";
import { extractLeadingRawSkillName, extractSkillMentionNames } from "./session/skill-invocation.js";
import { type ResolvedMounts, evaluateSkillTier, resolveExternalMounts } from "../core/mounts.js";

export { evaluateCandidateSkillFile };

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

type MountsRuntimeState = MountsRefreshHostState;

function normalizePathCached(filePath: string, cache: Map<string, string>): string {
  const hit = cache.get(filePath);
  if (hit !== undefined) return hit;
  const resolved = normalizePathSafe(filePath);
  cache.set(filePath, resolved);
  return resolved;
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
): {
  teaHome: string;
  mounts: ResolvedMounts;
  mountsConfig: MountsConfig;
  tierRules: SkillTierRule[];
  useUserAgents: boolean;
} {
  const teaHome = resolveTeaHome(env);
  const homeDir = resolveEffectiveHomeDir(env, homedir());
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const mounts = resolveExternalMounts(effective.mounts, cwd, homeDir);
  state.cachedDisabledNativeNames = new Set<string>();
  state.cachedNativeSkillTiers = new Map<string, "always" | "manual" | "disabled">();
  state.cachedRealPaths = new Map<string, string>();
  if (state.lastCwd !== cwd) {
    state.cachedYieldedBundledNames = new Set<string>();
    state.knownManagedSkillPaths.clear();
    state.knownManagedSkillRoots.clear();
    clearRefreshOverrides(state);
  }
  recordManagedSkillOwnership(state, effective.mounts, mounts, cwd, env);
  state.lastCwd = cwd;
  state.cachedEffective = effective;
  state.cachedMounts = mounts;
  state.cachedRules = effective.mounts.skillTiers;
  state.cachedUseUserAgents = effective.mounts.useUserAgents !== false;
  state.cachedMountedByPath = buildMountedByPathIndex(mounts);
  state.cachedCanonicalRuleKeys = mounts.rules.map((r) => normalizePathSafe(r.path));
  return {
    teaHome,
    mounts,
    mountsConfig: effective.mounts,
    tierRules: effective.mounts.skillTiers,
    useUserAgents: state.cachedUseUserAgents,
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
  cachedRealPaths: Map<string, string>,
): void {
  const existingContextPaths = new Set(opts.contextFiles.map((f) => normalizePathCached(f.path, cachedRealPaths)));
  for (let i = 0; i < mounts.rules.length; i += 1) {
    const rule = mounts.rules[i]!;
    const key = canonicalRuleKeys[i] ?? normalizePathCached(rule.path, cachedRealPaths);
    if (!existingContextPaths.has(key)) {
      existingContextPaths.add(key);
      opts.contextFiles.push({ path: rule.path, content: rule.content });
    }
  }

  const nextSkills: typeof opts.skills = [];
  const seenSkillPaths = new Set<string>();
  for (const skill of opts.skills) {
    const canonical = normalizePathCached(skill.filePath, cachedRealPaths);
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
    useUserAgents: boolean;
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
    snapshot.useUserAgents,
    env,
    undefined,
    { includeUntrustedProjectFallback: false },
  );
  if (nativeTier === "disabled") return true;

  const inMountedAllowed =
    snapshot.mounts.skills.always.some((s) => s.name === skillName) ||
    snapshot.mounts.skills.manual.some((s) => s.name === skillName);
  if ((!state.cachedYieldedBundledNames.has(skillName) && inMountedAllowed) || nativeTier || loadedTier) {
    return false;
  }

  if (
    isSkillDisabledInUntrustedProjectRoots(
      skillName,
      snapshot.teaHome,
      ctx.cwd,
      snapshot.tierRules,
      snapshot.mounts.nameLists,
    )
  ) {
    return true;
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
          useUserAgents: state.cachedUseUserAgents,
        }
      : refreshMountsState(state, ctx.cwd, env);

  if (!snapshot.tierRules.some((r) => r.tier === "disabled") && snapshot.mounts.skills.disabled.length === 0) {
    return { action: "continue" };
  }

  for (const skillName of skillNames) {
    if (isSingleSkillDisabled(pi, skillName, ctx, state, snapshot, env)) {
      ctx.ui.notify(`Skill '/skill:${sanitizeTerminalInlineText(skillName)}' is disabled by tea mounts.skillTiers policy.`, "warning");
      return { action: "handled" };
    }
  }
  return { action: "continue" };
}

function createInitialMountsState(): MountsRuntimeState {
  return {
    lastCwd: process.cwd(),
    cachedEffective: null,
    cachedMounts: null,
    cachedRules: [],
    cachedUseUserAgents: true,
    cachedMountedByPath: new Map(),
    cachedCanonicalRuleKeys: [],
    cachedDisabledNativeNames: new Set<string>(),
    cachedYieldedBundledNames: new Set<string>(),
    cachedNativeSkillTiers: new Map<string, "always" | "manual" | "disabled">(),
    cachedRealPaths: new Map<string, string>(),
    knownManagedSkillPaths: new Set<string>(),
    knownManagedSkillRoots: new Set<string>(),
    lastSnapshot: null,
    baseContextPaths: null,
    baseSkills: null,
    refreshedContextFiles: null,
    refreshedSkills: null,
    pendingUpdatedSkills: new Map(),
    initialUseUserAgents: null,
  };
}

function handleResourcesDiscover(
  state: MountsRuntimeState,
  event: { readonly reason?: string; readonly cwd: string },
  env: NodeJS.ProcessEnv,
) {
  const teaHome = resolveTeaHome(env);
  const canReuseStartupSnapshot =
    event.reason === "startup" &&
    state.cachedMounts !== null &&
    state.lastCwd === event.cwd &&
    resolveEffectiveConfigCached(teaHome, event.cwd, env).effective === state.cachedEffective;
  const { mounts, useUserAgents } = canReuseStartupSnapshot
    ? { mounts: state.cachedMounts!, useUserAgents: state.cachedUseUserAgents }
    : refreshMountsState(state, event.cwd, env);
  state.cachedYieldedBundledNames = new Set<string>();
  const nativeNames = collectNativeAutoSkillNames(teaHome, event.cwd, useUserAgents, env);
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
}

export function registerMountsExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const state = createInitialMountsState();

  pi.on("session_start", (event, ctx) => {
    handleMountsSessionStart({ pi, state, event, ctx, env, refreshMounts: refreshMountsState });
  });

  pi.on("session_tree", () => {
    state.pendingUpdatedSkills.clear();
  });

  pi.on("session_shutdown", async (event, ctx) => {
    await handleMountsSessionShutdown(state, event, ctx, env);
  });

  pi.on("session_compact", (_event, ctx) => {
    handleMountsSessionCompact({ state, ctx, env, refreshMounts: refreshMountsState });
  });

  pi.on("resources_discover", (event) => handleResourcesDiscover(state, event, env));

  pi.on("before_agent_start", (event, ctx) => {
    const { mounts, tierRules } =
      state.cachedMounts && state.lastCwd === ctx.cwd
        ? { mounts: state.cachedMounts, tierRules: state.cachedRules }
        : refreshMountsState(state, ctx.cwd, env);
    captureBasePromptOptionsIfNeeded(state, event.systemPromptOptions as { contextFiles: Array<{ path: string }>; skills: Skill[] });
    applyRefreshedOverridesToSystemPrompt(event.systemPromptOptions, state, (filePath) =>
      normalizePathCached(filePath, state.cachedRealPaths),
    );
    applyMountsToSystemPrompt(
      event.systemPromptOptions,
      mounts,
      tierRules,
      state.cachedMountedByPath,
      state.cachedCanonicalRuleKeys,
      state.cachedDisabledNativeNames,
      state.cachedNativeSkillTiers,
      state.cachedRealPaths,
    );
    const skillReminder = consumePendingSkillRefreshMessage(state, event);
    return skillReminder ? { message: skillReminder } : undefined;
  });

  pi.on("input", (event, ctx) => handleSkillInputGuard(pi, event.text, ctx, state, env));

  registerRefreshCommand({ pi, state, env, refreshMounts: refreshMountsState });
}
