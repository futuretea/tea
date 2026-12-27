/**
 * Pure snapshot capture, order-preserving skill refresh, and bounded pre-reload
 * snapshot store for `/refresh` and `/reload`.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  type Skill,
  createSyntheticSourceInfo,
  loadProjectContextFiles,
  loadSkills,
} from "@earendil-works/pi-coding-agent";
import type { MountsConfig } from "../../config-schema.js";
import { isBundledPackPath } from "../../config/bundled-packs.js";
import { resolveEffectiveHomeDir } from "../../config/user-agents.js";
import { type ResolvedMounts, expandMountPacks } from "../../mounts.js";
import {
  type UnifiedDiscoveredSkill,
  type UnifiedSessionSkills,
  discoverUnifiedSessionSkills,
  evaluateCandidateSkillFile,
  normalizePathSafe,
  resolveNativeAutoSkillRoots,
} from "../../native-skills.js";
import { verifyProjectTrust } from "../../trust-ledger.js";

export const TEA_CONTEXT_REFRESH_EVENT = "tea:context-refresh";
export const SKILL_REFRESH_NOTICE_MESSAGE_TYPE = "tea-skill-refresh-notice";

const RELOAD_SNAPSHOT_STORE_KEY = Symbol.for("tea.reloadContextSnapshots.v1");
const RELOAD_SNAPSHOT_TTL_MS = 30_000;
const MAX_RELOAD_SNAPSHOTS = 16;

export interface ContextFileEntry {
  readonly path: string;
  readonly content: string;
}

export interface ContextFileFingerprint {
  readonly canonicalPath: string;
  readonly displayLabel: string;
  readonly hash: string;
}

export interface SkillFingerprint {
  readonly name: string;
  readonly canonicalPath: string;
  readonly description: string;
  readonly tier: "always" | "manual";
  readonly disableModelInvocation: boolean;
  readonly contentHash: string;
}

export interface ContextRefreshSnapshot {
  readonly cwd: string;
  readonly capturedAtMs: number;
  readonly projectContextFiles: readonly ContextFileEntry[];
  readonly contextFiles: ReadonlyMap<string, ContextFileFingerprint>;
  readonly skills: ReadonlyMap<string, SkillFingerprint>;
  readonly piSkills: readonly Skill[];
  readonly useUserAgents: boolean;
  readonly unified: UnifiedSessionSkills;
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function isPathInsideDir(canonicalFile: string, canonicalDir: string): boolean {
  if (canonicalFile === canonicalDir) return true;
  const prefix = canonicalDir.endsWith(sep) ? canonicalDir : `${canonicalDir}${sep}`;
  return canonicalFile.startsWith(prefix);
}

export function formatContextFileLabel(filePath: string, cwd: string, homeDir: string): string {
  const canonicalFile = normalizePathSafe(filePath);
  const canonicalCwd = normalizePathSafe(cwd);
  if (isPathInsideDir(canonicalFile, canonicalCwd)) {
    const rel = relative(canonicalCwd, canonicalFile).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..")) return rel;
  }
  const canonicalHome = homeDir ? normalizePathSafe(homeDir) : "";
  if (canonicalHome && isPathInsideDir(canonicalFile, canonicalHome)) {
    const relHome = relative(canonicalHome, canonicalFile).replace(/\\/g, "/");
    if (relHome && !relHome.startsWith("..")) return `~/${relHome}`;
  }
  const parent = basename(dirname(canonicalFile));
  const base = basename(canonicalFile);
  return parent ? `${parent}/${base}` : base;
}

function readFileHashSafe(filePath: string, preloaded?: string): string {
  if (typeof preloaded === "string") return sha256Short(preloaded);
  try {
    return sha256Short(readFileSync(filePath, "utf8"));
  } catch {
    return sha256Short(filePath);
  }
}

interface ScannedSkillRoots {
  readonly rawRoots: readonly string[];
  readonly canonicalRoots: readonly string[];
}

function expandRawRootPath(rawPath: string, cwd: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return join(homeDir, trimmed.slice(2));
  return resolve(cwd, trimmed);
}

export function collectMountedSkillRootPaths(mountsConfig: MountsConfig, cwd: string, homeDir: string): string[] {
  const expanded = expandMountPacks(mountsConfig, cwd, homeDir);
  return expanded.skills.map((raw) => expandRawRootPath(raw, cwd, homeDir));
}

function collectScannedSkillRootDirs(
  mountsConfig: MountsConfig,
  cwd: string,
  teaHome: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  extraManagedRoots?: ReadonlySet<string>,
): ScannedSkillRoots {
  const rawList: string[] = [
    ...resolveNativeAutoSkillRoots(teaHome, cwd, true, env, homeDir),
    join(cwd, ".pi", "skills"),
    join(cwd, ".agents", "skills"),
    ...collectMountedSkillRootPaths(mountsConfig, cwd, homeDir),
    ...(extraManagedRoots ? [...extraManagedRoots] : []),
  ];
  const rawRoots = [...new Set(rawList.map((r) => resolve(r)))];
  const canonicalRoots = [...new Set(rawRoots.map((r) => normalizePathSafe(r)))];
  return { rawRoots, canonicalRoots };
}

function isSkillUnderManagedRoots(
  rawFilePath: string,
  canonicalPath: string,
  scannedRoots: ScannedSkillRoots,
  knownManagedSkillPaths?: ReadonlySet<string>,
): boolean {
  const resolvedRaw = resolve(rawFilePath);
  if (isBundledPackPath(canonicalPath) || isBundledPackPath(resolvedRaw)) return true;
  if (knownManagedSkillPaths?.has(canonicalPath)) return true;
  if (scannedRoots.rawRoots.some((root) => isPathInsideDir(resolvedRaw, root))) return true;
  return scannedRoots.canonicalRoots.some((root) => isPathInsideDir(canonicalPath, root));
}

interface RefreshedSkillRecord {
  readonly skill: Skill;
  readonly tier: "always" | "manual";
  readonly rawText?: string;
}

function refreshExternalBaseSkill(params: {
  readonly prev: Skill;
  readonly canonical: string;
  readonly unified: UnifiedSessionSkills;
  readonly mountsConfig: MountsConfig;
  readonly cwd: string;
  readonly teaHome: string;
  readonly projectTrusted: boolean;
}): RefreshedSkillRecord | null {
  const { prev, canonical, unified, mountsConfig, cwd, teaHome, projectTrusted } = params;
  if (prev.sourceInfo?.scope === "project" && !projectTrusted) return null;
  if (!existsSync(canonical)) return null;
  const reloaded = loadSkills({ cwd, agentDir: teaHome, skillPaths: [prev.filePath], includeDefaults: false });
  const reloadedSkill = reloaded.skills[0];
  if (!reloadedSkill) return null;
  if (unified.disabledNames.has(reloadedSkill.name)) return null;
  const tier = evaluateCandidateSkillFile(canonical, reloadedSkill.name, mountsConfig.skillTiers, unified.mounts.nameLists).tier;
  if (tier === "disabled") return null;
  return {
    skill: {
      ...prev,
      name: reloadedSkill.name,
      description: reloadedSkill.description,
      disableModelInvocation: reloadedSkill.disableModelInvocation || tier === "manual",
    },
    tier: tier === "manual" ? "manual" : "always",
  };
}

function refreshSurvivingBaseSkill(params: {
  readonly prev: Skill;
  readonly uniqueByPath: ReadonlyMap<string, UnifiedDiscoveredSkill>;
  readonly unified: UnifiedSessionSkills;
  readonly scannedRoots: ScannedSkillRoots;
  readonly knownManagedSkillPaths?: ReadonlySet<string>;
  readonly mountsConfig: MountsConfig;
  readonly cwd: string;
  readonly teaHome: string;
  readonly projectTrusted: boolean;
}): RefreshedSkillRecord | null {
  const { prev, uniqueByPath, unified, scannedRoots, knownManagedSkillPaths, mountsConfig, cwd, teaHome, projectTrusted } = params;
  const canonical = normalizePathSafe(prev.filePath);
  if (unified.disabledRealPaths.has(canonical) || unified.disabledNames.has(prev.name)) return null;

  const freshUnified = uniqueByPath.get(canonical);
  if (freshUnified) {
    if (!freshUnified.description) return null;
    const tier = freshUnified.tier === "manual" ? "manual" : "always";
    return {
      skill: {
        ...prev,
        name: freshUnified.name,
        description: freshUnified.description,
        disableModelInvocation: freshUnified.disableModelInvocation || tier === "manual",
      },
      tier,
      rawText: freshUnified.raw,
    };
  }

  if (isSkillUnderManagedRoots(prev.filePath, canonical, scannedRoots, knownManagedSkillPaths)) return null;
  return refreshExternalBaseSkill({ prev, canonical, unified, mountsConfig, cwd, teaHome, projectTrusted });
}

function toNewPiSkillRecord(entry: UnifiedDiscoveredSkill): RefreshedSkillRecord {
  const tier = entry.tier === "manual" ? "manual" : "always";
  return {
    skill: {
      name: entry.name,
      description: entry.description,
      filePath: entry.filePath,
      baseDir: entry.baseDir,
      sourceInfo: createSyntheticSourceInfo(entry.filePath, {
        source: "local",
        baseDir: entry.baseDir,
      }),
      disableModelInvocation: entry.disableModelInvocation || tier === "manual",
    },
    tier,
    rawText: entry.raw,
  };
}

function buildRefreshedPiSkills(params: {
  readonly unified: UnifiedSessionSkills;
  readonly mountsConfig: MountsConfig;
  readonly cwd: string;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly baseSkills?: readonly Skill[];
  readonly knownManagedSkillPaths?: ReadonlySet<string>;
  readonly knownManagedSkillRoots?: ReadonlySet<string>;
}): { readonly piSkills: Skill[]; readonly fingerprints: Map<string, SkillFingerprint> } {
  const { unified, mountsConfig, cwd, teaHome, env, homeDir, baseSkills, knownManagedSkillPaths, knownManagedSkillRoots } = params;
  const uniqueByPath = new Map<string, UnifiedDiscoveredSkill>();
  for (const entry of unified.byName.values()) {
    if (!uniqueByPath.has(entry.filePath)) uniqueByPath.set(entry.filePath, entry);
  }

  const scannedRoots = collectScannedSkillRootDirs(mountsConfig, cwd, teaHome, env, homeDir, knownManagedSkillRoots);
  const projectTrusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  const piSkills: Skill[] = [];
  const fingerprints = new Map<string, SkillFingerprint>();
  const emittedPaths = new Set<string>();
  const emittedNames = new Set<string>();

  const recordSkill = (record: RefreshedSkillRecord): void => {
    const canonical = normalizePathSafe(record.skill.filePath);
    if (emittedPaths.has(canonical) || emittedNames.has(record.skill.name)) return;
    emittedPaths.add(canonical);
    emittedNames.add(record.skill.name);
    piSkills.push(record.skill);
    fingerprints.set(record.skill.name, {
      name: record.skill.name,
      canonicalPath: canonical,
      description: record.skill.description,
      tier: record.tier,
      disableModelInvocation: record.skill.disableModelInvocation,
      contentHash: readFileHashSafe(canonical, record.rawText),
    });
  };

  for (const prev of baseSkills ?? []) {
    const refreshed = refreshSurvivingBaseSkill({
      prev,
      uniqueByPath,
      unified,
      scannedRoots,
      knownManagedSkillPaths,
      mountsConfig,
      cwd,
      teaHome,
      projectTrusted,
    });
    if (refreshed) recordSkill(refreshed);
  }

  const remaining = [...uniqueByPath.values()]
    .filter((entry) => !emittedPaths.has(entry.filePath) && entry.description.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of remaining) recordSkill(toNewPiSkillRecord(entry));

  return { piSkills, fingerprints };
}

function loadProjectContextFilesSafe(cwd: string, agentDir: string): ContextFileEntry[] {
  try {
    return loadProjectContextFiles({ cwd, agentDir });
  } catch {
    return [];
  }
}

/**
 * Captures a fresh, self-contained disk snapshot of ancestor `AGENTS.md`/`CLAUDE.md`,
 * mounted rules, and unified native+mounted skills for diffing and `/refresh` injection.
 */
export function captureContextRefreshSnapshot(params: {
  readonly cwd: string;
  readonly teaHome: string;
  readonly mountsConfig: MountsConfig;
  readonly preloadedMounts?: ResolvedMounts;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly baseSkills?: readonly Skill[];
  readonly knownManagedSkillPaths?: ReadonlySet<string>;
  readonly knownManagedSkillRoots?: ReadonlySet<string>;
  readonly includeProjectContextFiles?: boolean;
}): ContextRefreshSnapshot {
  const env = params.env ?? process.env;
  const homeDir = params.homeDir ?? resolveEffectiveHomeDir(env, homedir());
  const projectContextFiles: ContextFileEntry[] =
    params.includeProjectContextFiles === false
      ? []
      : loadProjectContextFilesSafe(params.cwd, params.teaHome);

  const unified = discoverUnifiedSessionSkills({
    mountsConfig: params.mountsConfig,
    cwd: params.cwd,
    teaHome: params.teaHome,
    env,
    homeDir,
    ...(params.preloadedMounts ? { preloadedMounts: params.preloadedMounts } : {}),
  });

  const contextFiles = new Map<string, ContextFileFingerprint>();
  const addContextFile = (filePath: string, content: string): void => {
    const canonicalPath = normalizePathSafe(filePath);
    if (contextFiles.has(canonicalPath)) return;
    contextFiles.set(canonicalPath, {
      canonicalPath,
      displayLabel: formatContextFileLabel(filePath, params.cwd, homeDir),
      hash: sha256Short(content),
    });
  };
  for (const file of projectContextFiles) addContextFile(file.path, file.content);
  for (const rule of unified.mounts.rules) addContextFile(rule.path, rule.content);

  const { piSkills, fingerprints } = buildRefreshedPiSkills({
    unified,
    mountsConfig: params.mountsConfig,
    cwd: params.cwd,
    teaHome: params.teaHome,
    env,
    homeDir,
    baseSkills: params.baseSkills,
    knownManagedSkillPaths: params.knownManagedSkillPaths,
    knownManagedSkillRoots: params.knownManagedSkillRoots,
  });

  return {
    cwd: params.cwd,
    capturedAtMs: Date.now(),
    projectContextFiles,
    contextFiles,
    skills: fingerprints,
    piSkills,
    useUserAgents: params.mountsConfig.useUserAgents !== false,
    unified,
  };
}

/**
 * Updates only the mounted-rules and tier-disabled portion of a baseline snapshot
 * during compaction when the user has not run `/refresh`, keeping startup
 * `projectContextFiles` and native skills accurately pinned to what Pi still holds.
 */
export function advanceBaselineSnapshotAfterCompaction(params: {
  readonly previous: ContextRefreshSnapshot;
  readonly mounts: ResolvedMounts;
  readonly freshUnified: UnifiedSessionSkills;
  readonly cwd: string;
  readonly homeDir: string;
  readonly useUserAgents: boolean;
}): ContextRefreshSnapshot {
  const { previous, mounts, freshUnified, cwd, homeDir, useUserAgents } = params;
  const contextFiles = new Map<string, ContextFileFingerprint>();
  const addFile = (filePath: string, content: string): void => {
    const canonicalPath = normalizePathSafe(filePath);
    if (contextFiles.has(canonicalPath)) return;
    contextFiles.set(canonicalPath, {
      canonicalPath,
      displayLabel: formatContextFileLabel(filePath, cwd, homeDir),
      hash: sha256Short(content),
    });
  };
  for (const file of previous.projectContextFiles) addFile(file.path, file.content);
  for (const rule of mounts.rules) addFile(rule.path, rule.content);

  const skills = new Map<string, SkillFingerprint>();
  for (const [name, fp] of previous.skills.entries()) {
    if (freshUnified.disabledNames.has(name) || freshUnified.disabledRealPaths.has(fp.canonicalPath)) continue;
    skills.set(name, fp);
  }

  return {
    ...previous,
    capturedAtMs: Date.now(),
    contextFiles,
    skills,
    useUserAgents,
    unified: freshUnified,
  };
}

interface StoredReloadSnapshot {
  readonly savedAtMs: number;
  readonly snapshot: ContextRefreshSnapshot;
}

function getReloadSnapshotStore(): Map<string, StoredReloadSnapshot> {
  const g = globalThis as unknown as Record<symbol, Map<string, StoredReloadSnapshot> | undefined>;
  let store = g[RELOAD_SNAPSHOT_STORE_KEY];
  if (!store) {
    store = new Map<string, StoredReloadSnapshot>();
    g[RELOAD_SNAPSHOT_STORE_KEY] = store;
  }
  return store;
}

function pruneExpiredReloadSnapshots(store: Map<string, StoredReloadSnapshot>, nowMs: number): void {
  for (const [key, entry] of store.entries()) {
    if (nowMs - entry.savedAtMs > RELOAD_SNAPSHOT_TTL_MS) store.delete(key);
  }
  while (store.size > MAX_RELOAD_SNAPSHOTS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export function buildReloadSnapshotKey(sessionId: string | undefined, cwd: string): string {
  return `${sessionId?.trim() || "default"}\0${normalizePathSafe(cwd)}`;
}

export function savePreReloadContextSnapshot(
  sessionId: string | undefined,
  cwd: string,
  snapshot: ContextRefreshSnapshot,
  nowMs = Date.now(),
): void {
  const store = getReloadSnapshotStore();
  pruneExpiredReloadSnapshots(store, nowMs);
  const key = buildReloadSnapshotKey(sessionId, cwd);
  store.delete(key);
  store.set(key, { savedAtMs: nowMs, snapshot });
}

export function consumePreReloadContextSnapshot(
  sessionId: string | undefined,
  cwd: string,
  nowMs = Date.now(),
): ContextRefreshSnapshot | null {
  const store = getReloadSnapshotStore();
  pruneExpiredReloadSnapshots(store, nowMs);
  const key = buildReloadSnapshotKey(sessionId, cwd);
  const hit = store.get(key);
  if (!hit) return null;
  store.delete(key);
  return hit.snapshot;
}
