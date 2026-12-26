import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { ProtectedPathRule } from "../../config-schema.js";
import { isVerifiedTwlRunStatePath } from "../../guard/workflow-run-guard.js";
import { findProtectedPathHitForFile } from "../../protected-paths.js";

export const WORKFLOW_RUNS_PREFIX = ".tea-workflow/runs";

export interface RawDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly status: string;
  readonly path: string;
}

export interface InitialRestorePlan {
  readonly checkoutCandidates: RawDiffEntry[];
  readonly toDelete: string[];
  readonly toUnlinkBeforeCheckout: string[];
  readonly skippedProtected: string[];
}

export function isSafeRepoRelativePath(relPath: string): boolean {
  if (!relPath || isAbsolute(relPath) || relPath.includes("\0")) return false;
  const parts = relPath.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  if (parts.some((seg) => seg.toLowerCase() === ".git")) return false;
  const lowerRel = relPath.toLowerCase();
  return lowerRel !== WORKFLOW_RUNS_PREFIX && !lowerRel.startsWith(`${WORKFLOW_RUNS_PREFIX}/`);
}

export function isProtectedRewindPath(
  relPath: string,
  repoRoot: string,
  protectedPaths: readonly ProtectedPathRule[],
  policyBaseCwd?: string,
): boolean {
  if (!isSafeRepoRelativePath(relPath)) return true;
  const absPath = join(repoRoot, relPath);
  if (isVerifiedTwlRunStatePath(absPath, repoRoot)) return true;
  return protectedPaths.length > 0 && findProtectedPathHitForFile(absPath, protectedPaths, repoRoot, policyBaseCwd) !== null;
}

export function parseRawDiffEntries(raw: string): RawDiffEntry[] {
  const parts = raw.split("\0");
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const path = parts[i + 1];
    if (!meta || !path || !meta.startsWith(":")) continue;
    const fields = meta.slice(1).split(" ");
    entries.push({ oldMode: fields[0] ?? "", newMode: fields[1] ?? "", status: fields[4] ?? "", path });
  }
  return entries;
}

export function hasSymlinkAncestorInsideRepo(absTarget: string, repoRoot: string): boolean {
  let current = dirname(absTarget);
  while (current !== repoRoot && current.startsWith(`${repoRoot}${sep}`)) {
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") return true;
    }
    current = dirname(current);
  }
  return false;
}

function isExistingOnDiskSymlink(absPath: string): boolean {
  try {
    return lstatSync(absPath).isSymbolicLink();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ENOENT";
  }
}

function pruneEmptyParentDirs(startDir: string, repoRoot: string): void {
  let current = startDir;
  while (current !== repoRoot && current.startsWith(`${repoRoot}${sep}`)) {
    try {
      if (lstatSync(current).isSymbolicLink() || readdirSync(current).length > 0) return;
      rmdirSync(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}

export function removeWorktreeFileSafely(relPath: string, repoRoot: string): boolean {
  const absPath = join(repoRoot, relPath);
  const relCheck = relative(repoRoot, absPath);
  if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) return false;
  if (hasSymlinkAncestorInsideRepo(absPath, repoRoot)) return false;
  try {
    const stat = lstatSync(absPath);
    if (stat.isDirectory() && !stat.isSymbolicLink()) return false;
    unlinkSync(absPath);
    pruneEmptyParentDirs(dirname(absPath), repoRoot);
    return true;
  } catch {
    return false;
  }
}

export function isUnsafeCheckoutTarget(entry: RawDiffEntry, repoRoot: string): boolean {
  const absPath = join(repoRoot, entry.path);
  if (hasSymlinkAncestorInsideRepo(absPath, repoRoot)) return true;
  return entry.status !== "T" && entry.newMode !== "120000" && isExistingOnDiskSymlink(absPath);
}

export function planInitialRestoreOperations(
  diffEntries: readonly RawDiffEntry[],
  repoRoot: string,
  protectedPaths: readonly ProtectedPathRule[],
  policyBaseCwd?: string,
): InitialRestorePlan {
  const checkoutCandidates: RawDiffEntry[] = [];
  const toDelete: string[] = [];
  const toUnlinkBeforeCheckout: string[] = [];
  const skippedProtected: string[] = [];

  for (const entry of diffEntries) {
    if (entry.oldMode === "160000" || entry.newMode === "160000") continue;
    if (isProtectedRewindPath(entry.path, repoRoot, protectedPaths, policyBaseCwd)) {
      skippedProtected.push(entry.path);
      continue;
    }
    if (entry.status === "D") {
      toDelete.push(entry.path);
    } else {
      if (entry.status === "T" || entry.newMode === "120000") {
        toUnlinkBeforeCheckout.push(entry.path);
      }
      checkoutCandidates.push(entry);
    }
  }
  return { checkoutCandidates, toDelete, toUnlinkBeforeCheckout, skippedProtected };
}
