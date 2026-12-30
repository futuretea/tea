/**
 * Extension host for `/refresh` (lightweight non-disruptive context & skill refresh)
 * and `/reload` lifecycle hooks (pre-reload config/settings sync, post-reload diff summary,
 * and already-invoked skill update notices).
 */

import { homedir } from "node:os";
import { dirname } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Skill,
} from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfig, syncGlobalPiSettings } from "../../../core/config-layers.js";
import { isBundledPackPath } from "../../../core/config/bundled-packs.js";
import { clearEffectiveConfigCache } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { resolveEffectiveHomeDir } from "../../../core/config/user-agents.js";
import type { MountsConfig, SkillTierRule } from "../../../core/config-schema.js";
import {
  type ContextFileEntry,
  type ContextRefreshSnapshot,
  SKILL_REFRESH_NOTICE_MESSAGE_TYPE,
  type SkillFingerprint,
  TEA_CONTEXT_REFRESH_EVENT,
  advanceBaselineSnapshotAfterCompaction,
  captureContextRefreshSnapshot,
  collectMountedSkillRootPaths,
  consumePreReloadContextSnapshot,
  savePreReloadContextSnapshot,
} from "../../../core/guard/context/context-refresh.js";
import {
  buildUpdatedSkillsReminder,
  diffContextRefreshSnapshots,
  findInvokedUpdatedSkills,
  formatContextRefreshNotification,
} from "../../../core/guard/context/context-refresh-report.js";
import { foldDisclosedNestedAgentsState, inspectDisclosedNestedAgentsChanges } from "../../../core/guard/context/nested-agents-md.js";
import { foldDisclosedRepoContractsState, inspectDisclosedRepoContractsChanges, mergeNestedAndContractRefreshChanges } from "../../../core/guard/context/repo-contracts.js";
import { type ResolvedMounts, resolveExternalMounts } from "../../../core/mounts.js";
import {
  collectNativeAutoSkillNames,
  discoverUnifiedSessionSkills,
  normalizePathSafe,
} from "../../../core/native-skills.js";
import { getBranchEntriesAfterLatestCompaction, getSessionBranchEntries } from "../branch-state.js";

export const REFRESH_COMMAND_USAGE = [
  "Usage: /refresh [status | help]",
  "  /refresh         Reload AGENTS.md/rules, nested AGENTS.md, REVIEW.md/CONTRACT.md, skills, and agent cards without restarting extensions, subagents, or /btw.",
  "  /refresh status  Inspect disk changes since the last load/refresh without applying them.",
  "  Note: newly added or removed skills still require /reload to update /skill: slash autocomplete.",
].join("\n");

export interface MountsRefreshHostState {
  lastCwd: string;
  cachedEffective: unknown;
  cachedMounts: ResolvedMounts | null;
  cachedRules: SkillTierRule[];
  cachedUseUserAgents: boolean;
  cachedMountedByPath: Map<string, "always" | "manual" | "disabled">;
  cachedCanonicalRuleKeys: string[];
  cachedDisabledNativeNames: Set<string>;
  cachedYieldedBundledNames: Set<string>;
  cachedNativeSkillTiers: Map<string, "always" | "manual" | "disabled">;
  cachedRealPaths: Map<string, string>;
  knownManagedSkillPaths: Set<string>;
  knownManagedSkillRoots: Set<string>;
  lastSnapshot: ContextRefreshSnapshot | null;
  baseContextPaths: ReadonlySet<string> | null;
  baseSkills: readonly Skill[] | null;
  refreshedContextFiles: readonly ContextFileEntry[] | null;
  refreshedSkills: readonly Skill[] | null;
  pendingUpdatedSkills: Map<string, SkillFingerprint>;
  initialUseUserAgents: boolean | null;
}

export interface RefreshMountsResult {
  readonly teaHome: string;
  readonly mounts: ResolvedMounts;
  readonly mountsConfig: MountsConfig;
  readonly tierRules: SkillTierRule[];
  readonly useUserAgents: boolean;
}

type RefreshMountsFn = (
  state: MountsRefreshHostState,
  cwd: string,
  env: NodeJS.ProcessEnv,
) => RefreshMountsResult;

function readSessionIdSafe(ctx: ExtensionContext): string | undefined {
  try {
    const id = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined;
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readPostCompactionEntries(ctx: ExtensionContext): ReadonlyArray<unknown> {
  return getBranchEntriesAfterLatestCompaction(getSessionBranchEntries(ctx));
}

function inspectNestedChangesForCtx(ctx: ExtensionContext) {
  if (!ctx.cwd) return undefined;
  const postEntries = readPostCompactionEntries(ctx);
  const disclosedAgents = foldDisclosedNestedAgentsState(postEntries);
  const disclosedContracts = foldDisclosedRepoContractsState(postEntries);
  const nested = disclosedAgents.size > 0 ? inspectDisclosedNestedAgentsChanges({ cwd: ctx.cwd, disclosedState: disclosedAgents }) : undefined;
  const contracts = disclosedContracts.size > 0 ? inspectDisclosedRepoContractsChanges({ cwd: ctx.cwd, disclosedState: disclosedContracts }) : undefined;
  return mergeNestedAndContractRefreshChanges(nested, contracts);
}

export function recordManagedSkillOwnership(
  state: MountsRefreshHostState,
  mountsConfig: MountsConfig,
  mounts: ResolvedMounts,
  cwd: string,
  env: NodeJS.ProcessEnv,
): void {
  const homeDir = resolveEffectiveHomeDir(env, homedir());
  for (const root of collectMountedSkillRootPaths(mountsConfig, cwd, homeDir)) {
    state.knownManagedSkillRoots.add(root);
  }
  for (const s of [...mounts.skills.always, ...mounts.skills.manual, ...mounts.skills.disabled]) {
    state.knownManagedSkillPaths.add(normalizePathSafe(s.filePath));
  }
}

function readLoadedSkillCommandNames(pi: ExtensionAPI): Set<string> | null {
  if (typeof pi.getCommands !== "function") return null;
  try {
    const commands = pi.getCommands();
    if (!Array.isArray(commands)) return null;
    const names = new Set<string>();
    for (const cmd of commands) {
      if (cmd?.source !== "skill" || typeof cmd.name !== "string") continue;
      names.add(cmd.name.startsWith("skill:") ? cmd.name.slice(6) : cmd.name);
    }
    return names;
  } catch {
    return null;
  }
}

function extractCommandSkillsForSnapshot(pi: ExtensionAPI): Skill[] | undefined {
  if (typeof pi.getCommands !== "function") return undefined;
  try {
    const commands = pi.getCommands();
    if (!Array.isArray(commands)) return undefined;
    const skills: Skill[] = [];
    for (const cmd of commands) {
      if (cmd?.source !== "skill" || typeof cmd.name !== "string") continue;
      const filePath = cmd.sourceInfo?.path;
      if (!filePath) continue;
      const name = cmd.name.startsWith("skill:") ? cmd.name.slice(6) : cmd.name;
      skills.push({
        name,
        description: cmd.description ?? "",
        filePath,
        baseDir: cmd.sourceInfo?.baseDir ?? dirname(filePath),
        sourceInfo: cmd.sourceInfo!,
        disableModelInvocation: false,
      });
    }
    return skills.length > 0 ? skills : undefined;
  } catch {
    return undefined;
  }
}

function resolveAutocompleteDrift(
  pi: ExtensionAPI,
  before: ContextRefreshSnapshot | null,
  after: ContextRefreshSnapshot,
  diffAdded: readonly string[],
  diffRemoved: readonly string[],
): { readonly uncommandedAdded: string[]; readonly staleRemoved: string[] } {
  const loadedCmds = readLoadedSkillCommandNames(pi);
  if (!loadedCmds) {
    return { uncommandedAdded: [...diffAdded], staleRemoved: [...diffRemoved] };
  }
  const beforeSkillsCount = before?.skills.size ?? 0;
  if (loadedCmds.size === 0 && beforeSkillsCount > 0) {
    return { uncommandedAdded: [...diffAdded], staleRemoved: [...diffRemoved] };
  }
  const uncommandedAdded = [...after.skills.keys()].filter((name) => !loadedCmds.has(name)).sort();
  const staleRemoved = [...loadedCmds]
    .filter((name) => !after.skills.has(name) && !after.unified.disabledNames.has(name))
    .sort();
  return { uncommandedAdded, staleRemoved };
}

function seedBaseOptionsFromCommandCtx(state: MountsRefreshHostState, ctx: ExtensionCommandContext): void {
  if (state.baseContextPaths !== null && state.baseSkills !== null) return;
  if (typeof ctx.getSystemPromptOptions !== "function") return;
  try {
    const baseOpts = ctx.getSystemPromptOptions();
    if (state.baseContextPaths === null && Array.isArray(baseOpts?.contextFiles)) {
      state.baseContextPaths = new Set(baseOpts.contextFiles.map((f) => normalizePathSafe(f.path)));
    }
    if (state.baseSkills === null && Array.isArray(baseOpts?.skills)) {
      state.baseSkills = baseOpts.skills.map((s) => ({ ...s }));
    }
  } catch (err) {
    void err;
  }
}

function syncDisabledAndYieldedState(
  state: MountsRefreshHostState,
  teaHome: string,
  cwd: string,
  mounts: ResolvedMounts,
  useUserAgents: boolean,
  disabledNames: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): void {
  state.cachedDisabledNativeNames = new Set(disabledNames);
  state.cachedYieldedBundledNames = new Set<string>();
  const nativeNames = collectNativeAutoSkillNames(teaHome, cwd, useUserAgents, env);
  for (const s of [...mounts.skills.always, ...mounts.skills.manual]) {
    if (isBundledPackPath(s.filePath) && nativeNames.has(s.name)) {
      state.cachedYieldedBundledNames.add(s.name);
    }
  }
}

export function clearRefreshOverrides(state: MountsRefreshHostState): void {
  state.baseContextPaths = null;
  state.baseSkills = null;
  state.refreshedContextFiles = null;
  state.refreshedSkills = null;
  state.pendingUpdatedSkills.clear();
}

export function captureBasePromptOptionsIfNeeded(
  state: MountsRefreshHostState,
  opts: {
    readonly contextFiles: ReadonlyArray<{ readonly path: string }>;
    readonly skills: ReadonlyArray<Skill>;
  },
): void {
  if (state.refreshedContextFiles !== null || state.refreshedSkills !== null) return;
  if (state.baseContextPaths === null) {
    state.baseContextPaths = new Set(opts.contextFiles.map((f) => normalizePathSafe(f.path)));
  }
  if (state.baseSkills === null) {
    state.baseSkills = opts.skills.map((s) => ({ ...s }));
  }
}

export function applyRefreshedOverridesToSystemPrompt(
  opts: {
    contextFiles: Array<{ path: string; content: string }>;
    skills: Array<{ name: string; filePath: string; disableModelInvocation?: boolean }>;
  },
  state: MountsRefreshHostState,
  normalizePathCached: (filePath: string) => string,
): void {
  if (state.refreshedContextFiles !== null) {
    const basePaths = state.baseContextPaths;
    const foreignFiles = basePaths
      ? opts.contextFiles.filter((f) => !basePaths.has(normalizePathCached(f.path)))
      : [];
    opts.contextFiles = [
      ...state.refreshedContextFiles.map((f) => ({ path: f.path, content: f.content })),
      ...foreignFiles,
    ];
  }
  if (state.refreshedSkills !== null) {
    opts.skills = state.refreshedSkills.map((s) => ({ ...s }));
  }
}

export function consumePendingSkillRefreshMessage(
  state: MountsRefreshHostState,
  event: unknown,
): { readonly customType: string; readonly content: string; readonly display: false } | undefined {
  if (state.pendingUpdatedSkills.size === 0) return undefined;
  const messageType = (event as { messageType?: unknown } | undefined)?.messageType;
  if (typeof messageType === "string" && messageType !== "user") return undefined;
  const records = [...state.pendingUpdatedSkills.values()].sort((a, b) => a.name.localeCompare(b.name));
  state.pendingUpdatedSkills.clear();
  const content = buildUpdatedSkillsReminder(records);
  if (!content) return undefined;
  return {
    customType: SKILL_REFRESH_NOTICE_MESSAGE_TYPE,
    content,
    display: false,
  };
}

export async function handleMountsSessionShutdown(
  state: MountsRefreshHostState,
  event: unknown,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const reason = (event as { reason?: unknown } | undefined)?.reason;
  if (reason === "reload") {
    const cwd = ctx.cwd || state.lastCwd;
    if (state.lastSnapshot && cwd) {
      savePreReloadContextSnapshot(readSessionIdSafe(ctx), cwd, state.lastSnapshot);
    }
    clearEffectiveConfigCache();
    try {
      await syncGlobalPiSettings(resolveTeaHome(env), env);
    } catch (err) {
      void err;
    }
  }
  clearRefreshOverrides(state);
  state.knownManagedSkillPaths.clear();
  state.knownManagedSkillRoots.clear();
  state.lastSnapshot = null;
  state.initialUseUserAgents = null;
}

function captureHostSnapshot(params: {
  readonly state: MountsRefreshHostState;
  readonly cwd: string;
  readonly teaHome: string;
  readonly mountsConfig: MountsConfig;
  readonly preloadedMounts: ResolvedMounts;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly baseSkills?: readonly Skill[];
}): ContextRefreshSnapshot {
  return captureContextRefreshSnapshot({
    cwd: params.cwd,
    teaHome: params.teaHome,
    mountsConfig: params.mountsConfig,
    preloadedMounts: params.preloadedMounts,
    env: params.env,
    ...(params.homeDir ? { homeDir: params.homeDir } : {}),
    baseSkills: params.baseSkills,
    knownManagedSkillPaths: params.state.knownManagedSkillPaths,
    knownManagedSkillRoots: params.state.knownManagedSkillRoots,
  });
}

function notifyRefreshDiff(params: {
  readonly mode: "refresh" | "status";
  readonly pi: ExtensionAPI;
  readonly state: MountsRefreshHostState;
  readonly ctx: ExtensionContext;
  readonly previousSnapshot: ContextRefreshSnapshot | null;
  readonly freshSnapshot: ContextRefreshSnapshot;
  readonly diff: ReturnType<typeof diffContextRefreshSnapshots>;
  readonly freshUseUserAgents: boolean;
}): void {
  const { mode, pi, state, ctx, previousSnapshot, freshSnapshot, diff, freshUseUserAgents } = params;
  const { uncommandedAdded, staleRemoved } = resolveAutocompleteDrift(
    pi, previousSnapshot, freshSnapshot, diff.skills.added, diff.skills.removed,
  );
  const settingsChanged = state.initialUseUserAgents !== null && freshUseUserAgents !== state.initialUseUserAgents;
  ctx.ui?.notify?.(
    formatContextRefreshNotification({
      mode, diff, totalContextFiles: freshSnapshot.contextFiles.size, totalSkills: freshSnapshot.skills.size,
      uncommandedAddedSkills: uncommandedAdded, staleRemovedCommandSkills: staleRemoved, settingsChanged,
    }),
    "info",
  );
}

export function handleMountsSessionStart(params: {
  readonly pi: ExtensionAPI;
  readonly state: MountsRefreshHostState;
  readonly event: unknown;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly refreshMounts: RefreshMountsFn;
}): void {
  const { pi, state, event, ctx, env, refreshMounts } = params;
  const isReload = (event as { reason?: unknown } | undefined)?.reason === "reload";
  clearRefreshOverrides(state);
  state.knownManagedSkillPaths.clear();
  state.knownManagedSkillRoots.clear();
  if (isReload) clearEffectiveConfigCache();

  const { teaHome, mounts, mountsConfig, useUserAgents } = refreshMounts(state, ctx.cwd, env);
  state.initialUseUserAgents = useUserAgents;
  recordManagedSkillOwnership(state, mountsConfig, mounts, ctx.cwd, env);

  const freshSnapshot = captureHostSnapshot({
    state, cwd: ctx.cwd, teaHome, mountsConfig, preloadedMounts: mounts, env,
    baseSkills: extractCommandSkillsForSnapshot(pi),
  });
  state.lastSnapshot = freshSnapshot;

  if (mounts.budget.exceeded && mounts.budget.warning) ctx.ui?.notify?.(mounts.budget.warning, "warning");
  if (!isReload) return;

  const preReload = consumePreReloadContextSnapshot(readSessionIdSafe(ctx), ctx.cwd);
  const diff = diffContextRefreshSnapshots(preReload, freshSnapshot, inspectNestedChangesForCtx(ctx));
  for (const skill of findInvokedUpdatedSkills(readPostCompactionEntries(ctx), diff.updatedSkillRecords, ctx.cwd)) {
    state.pendingUpdatedSkills.set(skill.name, skill);
  }
  ctx.ui?.notify?.(
    formatContextRefreshNotification({
      mode: "reload", diff, totalContextFiles: freshSnapshot.contextFiles.size, totalSkills: freshSnapshot.skills.size,
    }),
    "info",
  );
}

export function handleMountsSessionCompact(params: {
  readonly state: MountsRefreshHostState;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly refreshMounts: RefreshMountsFn;
}): void {
  const { state, ctx, env, refreshMounts } = params;
  const hadManualRefresh = state.refreshedContextFiles !== null || state.refreshedSkills !== null;
  state.pendingUpdatedSkills.clear();
  const { teaHome, mounts, mountsConfig, useUserAgents } = refreshMounts(state, ctx.cwd, env);
  recordManagedSkillOwnership(state, mountsConfig, mounts, ctx.cwd, env);

  if (hadManualRefresh) {
    const freshSnapshot = captureHostSnapshot({
      state, cwd: ctx.cwd, teaHome, mountsConfig, preloadedMounts: mounts, env,
      baseSkills: state.baseSkills ?? undefined,
    });
    state.lastSnapshot = freshSnapshot;
    state.refreshedContextFiles = freshSnapshot.projectContextFiles;
    state.refreshedSkills = freshSnapshot.piSkills;
    syncDisabledAndYieldedState(state, teaHome, ctx.cwd, mounts, useUserAgents, freshSnapshot.unified.disabledNames, env);
    return;
  }

  if (state.lastSnapshot) {
    const homeDir = resolveEffectiveHomeDir(env, homedir());
    const freshUnified = discoverUnifiedSessionSkills({
      mountsConfig, cwd: ctx.cwd, teaHome, env, homeDir, preloadedMounts: mounts,
    });
    state.lastSnapshot = advanceBaselineSnapshotAfterCompaction({
      previous: state.lastSnapshot, mounts, freshUnified, cwd: ctx.cwd, homeDir, useUserAgents,
    });
  }
}

function handleRefreshStatus(params: {
  readonly pi: ExtensionAPI;
  readonly state: MountsRefreshHostState;
  readonly ctx: ExtensionCommandContext;
  readonly env: NodeJS.ProcessEnv;
}): void {
  const { pi, state, ctx, env } = params;
  seedBaseOptionsFromCommandCtx(state, ctx);
  const teaHome = resolveTeaHome(env);
  const homeDir = resolveEffectiveHomeDir(env, homedir());
  // Strictly read-only: resolve directly without mutating shared config-cache.ts.
  const { effective } = resolveEffectiveConfig(teaHome, ctx.cwd, env);
  const freshUseUserAgents = effective.mounts.useUserAgents !== false;
  const probedMounts = resolveExternalMounts(effective.mounts, ctx.cwd, homeDir);
  const freshSnapshot = captureHostSnapshot({
    state, cwd: ctx.cwd, teaHome, mountsConfig: effective.mounts, preloadedMounts: probedMounts, env, homeDir,
    baseSkills: state.baseSkills ?? extractCommandSkillsForSnapshot(pi),
  });
  const diff = diffContextRefreshSnapshots(state.lastSnapshot, freshSnapshot, inspectNestedChangesForCtx(ctx));
  notifyRefreshDiff({
    mode: "status", pi, state, ctx, previousSnapshot: state.lastSnapshot, freshSnapshot, diff, freshUseUserAgents,
  });
}

function handleRefreshApply(params: {
  readonly pi: ExtensionAPI;
  readonly state: MountsRefreshHostState;
  readonly ctx: ExtensionCommandContext;
  readonly env: NodeJS.ProcessEnv;
  readonly refreshMounts: RefreshMountsFn;
}): void {
  const { pi, state, ctx, env, refreshMounts } = params;
  seedBaseOptionsFromCommandCtx(state, ctx);
  clearEffectiveConfigCache();

  const { teaHome, mounts, mountsConfig, useUserAgents } = refreshMounts(state, ctx.cwd, env);
  const freshSnapshot = captureHostSnapshot({
    state, cwd: ctx.cwd, teaHome, mountsConfig, preloadedMounts: mounts, env,
    baseSkills: state.baseSkills ?? extractCommandSkillsForSnapshot(pi),
  });
  recordManagedSkillOwnership(state, mountsConfig, mounts, ctx.cwd, env);

  const previousSnapshot = state.lastSnapshot;
  const diff = diffContextRefreshSnapshots(previousSnapshot, freshSnapshot, inspectNestedChangesForCtx(ctx));

  state.refreshedContextFiles = freshSnapshot.projectContextFiles;
  state.refreshedSkills = freshSnapshot.piSkills;
  state.lastSnapshot = freshSnapshot;
  syncDisabledAndYieldedState(state, teaHome, ctx.cwd, mounts, useUserAgents, freshSnapshot.unified.disabledNames, env);

  for (const removedName of diff.skills.removed) state.pendingUpdatedSkills.delete(removedName);
  for (const skill of findInvokedUpdatedSkills(readPostCompactionEntries(ctx), diff.updatedSkillRecords, ctx.cwd)) {
    state.pendingUpdatedSkills.set(skill.name, skill);
  }
  pi.events?.emit?.(TEA_CONTEXT_REFRESH_EVENT, { cwd: ctx.cwd, ctx });
  notifyRefreshDiff({
    mode: "refresh", pi, state, ctx, previousSnapshot, freshSnapshot, diff, freshUseUserAgents: useUserAgents,
  });
  if (mounts.budget.exceeded && mounts.budget.warning) ctx.ui?.notify?.(mounts.budget.warning, "warning");
}

export function registerRefreshCommand(params: {
  readonly pi: ExtensionAPI;
  readonly state: MountsRefreshHostState;
  readonly env: NodeJS.ProcessEnv;
  readonly refreshMounts: RefreshMountsFn;
}): void {
  const { pi, state, env, refreshMounts } = params;
  if (typeof pi.registerCommand !== "function") return;
  pi.registerCommand("refresh", {
    description:
      "Reload AGENTS.md/rules and skills into the current session without restarting extensions, subagents, or /btw: /refresh [status | help]",
    getArgumentCompletions: (prefix) => {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const items = [
        { value: "status", label: "status", description: "Check pending AGENTS.md and skill changes on disk" },
        { value: "help", label: "help", description: "Compare /refresh vs /reload" },
      ].filter((item) => !needle || item.value.startsWith(needle));
      return items.length > 0 ? items : null;
    },
    async handler(rawArgs, ctx) {
      const trimmed = rawArgs.trim().toLowerCase();
      if (trimmed === "help" || trimmed === "-h" || trimmed === "--help") {
        ctx.ui?.notify?.(REFRESH_COMMAND_USAGE, "info");
        return;
      }
      if (trimmed === "status") {
        handleRefreshStatus({ pi, state, ctx, env });
        return;
      }
      if (trimmed.length > 0) {
        ctx.ui?.notify?.(REFRESH_COMMAND_USAGE, "warning");
        return;
      }
      handleRefreshApply({ pi, state, ctx, env, refreshMounts });
    },
  });
}
