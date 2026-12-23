import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalizePathBestEffort } from "../protected-paths.js";

const SHADOW_INDEX_CACHE_NAME = "index.cache";

/**
 * Per-snapshot path canonicalizer that caches directory realpaths while checking
 * each file via lstatSync so symlinks still resolve to their full canonical target.
 */
export function createSnapshotPathCanonicalizer(repoRoot: string): (absPath: string) => string {
  const dirCache = new Map<string, string>();
  dirCache.set(repoRoot, canonicalizePathBestEffort(repoRoot));
  return (absPath: string): string => {
    try {
      if (lstatSync(absPath).isSymbolicLink()) return canonicalizePathBestEffort(absPath);
    } catch {
      return canonicalizePathBestEffort(absPath);
    }
    const dir = dirname(absPath);
    let realDir = dirCache.get(dir);
    if (realDir === undefined) {
      realDir = canonicalizePathBestEffort(dir);
      dirCache.set(dir, realDir);
    }
    return join(realDir, basename(absPath));
  };
}

export function resolveShadowIndexCachePath(shadowDir: string): string {
  return join(shadowDir, SHADOW_INDEX_CACHE_NAME);
}

function tryUnlinkQuietly(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function readOptionalRepoExclude(repoRoot: string): string | null {
  const repoExclude = join(repoRoot, ".git", "info", "exclude");
  try {
    if (existsSync(repoExclude) && !lstatSync(repoExclude).isSymbolicLink()) {
      return readFileSync(repoExclude, "utf8");
    }
    return null;
  } catch {
    return null;
  }
}

function hasExactRegularFileContent(filePath: string, desired: string): boolean {
  try {
    return !lstatSync(filePath).isSymbolicLink() && readFileSync(filePath, "utf8") === desired;
  } catch {
    return false;
  }
}

export function syncShadowExcludeFile(shadowDir: string, repoRoot: string, workflowRunsPrefix: string): void {
  const infoDir = join(shadowDir, "info");
  const excludePath = join(infoDir, "exclude");
  const lines = [".git/", `${workflowRunsPrefix}/`];
  const repoExcludeContent = readOptionalRepoExclude(repoRoot);
  if (repoExcludeContent) lines.push("", repoExcludeContent);
  const desired = `${lines.join("\n")}\n`;
  if (hasExactRegularFileContent(excludePath, desired)) return;
  mkdirSync(infoDir, { recursive: true, mode: 0o700 });
  const tmpPath = join(infoDir, `exclude.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmpPath, desired, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, excludePath);
  } catch (err) {
    tryUnlinkQuietly(tmpPath);
    throw err;
  }
}

/**
 * Best-effort copy of the persistent shadow index stat cache into a per-snapshot temp index.
 * Preserves mtime via utimesSync so Git's racy-git check still re-hashes same-timestamp edits.
 * Returns the seeded mtimeMs on success, or null if cache seeding failed/was skipped.
 */
export function seedTempIndexFromCache(shadowDir: string, tempIndexPath: string): number | null {
  const cachePath = resolveShadowIndexCachePath(shadowDir);
  try {
    const st = lstatSync(cachePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    copyFileSync(cachePath, tempIndexPath);
    // Floor mtime back by 1ms (and keep <= original) so any file modified at the same coarse
    // kernel tick as the cached index is guaranteed to trigger Git's racy-git content re-check.
    const safeMtimeMs = Math.min(Math.floor(st.mtimeMs) - 1, Date.now());
    utimesSync(tempIndexPath, st.atime, new Date(safeMtimeMs));
    return lstatSync(tempIndexPath).mtimeMs;
  } catch {
    tryUnlinkQuietly(tempIndexPath);
    return null;
  }
}

/**
 * Best-effort atomic publish of a freshly validated temp index as the repo's shadow stat cache.
 * Skips overwriting when Git did not rewrite the seeded temp index (preventing mtime drift).
 */
export function persistShadowIndexCache(
  shadowDir: string,
  tempIndexPath: string,
  hasFiles: boolean,
  unchangedSeededMtimeMs: number | null = null,
): boolean {
  const cachePath = resolveShadowIndexCachePath(shadowDir);
  if (!hasFiles) {
    try {
      unlinkSync(cachePath);
      return true;
    } catch {
      return false;
    }
  }
  try {
    if (unchangedSeededMtimeMs !== null) {
      const current = lstatSync(tempIndexPath);
      if (Math.abs(current.mtimeMs - unchangedSeededMtimeMs) < 1) return false;
    }
    chmodSync(tempIndexPath, 0o600);
    renameSync(tempIndexPath, cachePath);
    return true;
  } catch {
    return false;
  }
}

export interface StageSafeFilesWithCacheParams {
  readonly shadowDir: string;
  readonly repoRoot: string;
  readonly indexPath: string;
  readonly safeFiles: readonly string[];
  readonly gitEnv: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly runGit: (
    args: readonly string[],
    options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly runGitWithStdin: (
    args: readonly string[],
    stdinText: string,
    options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
  ) => Promise<void>;
  readonly cleanupTempIndex: (indexPath: string) => void;
}

export async function stageAndWriteTreeWithIndexCache(
  params: StageSafeFilesWithCacheParams,
): Promise<{ treeHash: string; unchangedSeededMtimeMs: number | null }> {
  const writeTree = async () => {
    const { stdout } = await params.runGit(["--git-dir", params.shadowDir, "write-tree"], {
      env: params.gitEnv,
      timeoutMs: params.timeoutMs,
    });
    return stdout.trim();
  };
  const runAddAll = async () => {
    if (params.safeFiles.length === 0) return;
    await params.runGitWithStdin(
      ["--git-dir", params.shadowDir, "--work-tree", params.repoRoot, "update-index", "--add", "-z", "--stdin"],
      `${params.safeFiles.join("\0")}\0`,
      { cwd: params.repoRoot, env: params.gitEnv, timeoutMs: params.timeoutMs },
    );
  };
  const runCold = async () => {
    params.cleanupTempIndex(params.indexPath);
    await runAddAll();
    return { treeHash: await writeTree(), unchangedSeededMtimeMs: null };
  };

  if (params.safeFiles.length === 0) return runCold();
  const seededMtimeMs = seedTempIndexFromCache(params.shadowDir, params.indexPath);
  if (seededMtimeMs === null) return runCold();

  try {
    const { stdout } = await params.runGit(["--git-dir", params.shadowDir, "ls-files", "-z"], {
      env: params.gitEnv,
      timeoutMs: params.timeoutMs,
    });
    const safeSet = new Set(params.safeFiles);
    const stalePaths = stdout ? stdout.split("\0").filter((p) => p && !safeSet.has(p)) : [];
    if (stalePaths.length > 0) {
      await params.runGitWithStdin(
        ["--git-dir", params.shadowDir, "--work-tree", params.repoRoot, "update-index", "--force-remove", "-z", "--stdin"],
        `${stalePaths.join("\0")}\0`,
        { cwd: params.repoRoot, env: params.gitEnv, timeoutMs: params.timeoutMs },
      );
    }
    await runAddAll();
    return { treeHash: await writeTree(), unchangedSeededMtimeMs: stalePaths.length === 0 ? seededMtimeMs : null };
  } catch {
    tryUnlinkQuietly(resolveShadowIndexCachePath(params.shadowDir));
    return runCold();
  }
}
