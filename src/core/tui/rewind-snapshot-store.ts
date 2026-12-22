import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ProtectedPathRule } from "../config-schema.js";
import { scrubSubprocessEnv } from "../guard/subprocess-env.js";
import { createProtectedPathFileMatcher, findProtectedPathHitForFile } from "../protected-paths.js";
import { isVerifiedTwlRunStatePath } from "../workflow/run-guard.js";
import {
  createSnapshotPathCanonicalizer,
  persistShadowIndexCache,
  stageSafeFilesWithIndexCache,
} from "./rewind-index-cache.js";

const execFileAsync = promisify(execFile);

const DEFAULT_GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const CHECKOUT_CHUNK_SIZE = 100;
const WORKFLOW_RUNS_PREFIX = ".tea-workflow/runs";
const GIT_SHA1_RE = /^[0-9a-f]{40}$/i;

export function isValidGitHash(value: unknown): value is string {
  return typeof value === "string" && GIT_SHA1_RE.test(value);
}

export interface RewindSnapshot {
  readonly treeHash: string;
  readonly headCommit: string | null;
  readonly repoRoot: string;
  readonly capturedAt: number;
}

export interface RewindDiffStats {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
}

export interface RewindRestoreResult {
  readonly restored: boolean;
  readonly changedFiles: number;
  readonly removedFiles: number;
  readonly skippedProtected: readonly string[];
  readonly preRewindSnapshot: RewindSnapshot;
}

interface RawDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly status: string;
  readonly path: string;
}

function canonicalizeExistingDir(dirPath: string): string | null {
  try {
    return realpathSync(dirPath);
  } catch {
    return null;
  }
}

function isCeilingDirectory(canonicalDir: string): boolean {
  const ceilings = new Set<string>([resolve(sep)]);
  for (const candidate of [homedir(), tmpdir()]) {
    const canon = canonicalizeExistingDir(candidate);
    if (canon) ceilings.add(canon);
  }
  return ceilings.has(canonicalDir);
}

function buildGitEnv(env: NodeJS.ProcessEnv, indexFile?: string): NodeJS.ProcessEnv {
  const clean = scrubSubprocessEnv(env);
  delete clean.GIT_DIR;
  delete clean.GIT_WORK_TREE;
  delete clean.GIT_INDEX_FILE;
  delete clean.GIT_OBJECT_DIRECTORY;
  delete clean.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete clean.GIT_GLOB_PATHSPECS;
  delete clean.GIT_NOGLOB_PATHSPECS;
  delete clean.GIT_ICASE_PATHSPECS;
  clean.GIT_LITERAL_PATHSPECS = "1";
  if (indexFile) clean.GIT_INDEX_FILE = indexFile;
  return clean;
}

async function runGit(
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync("git", [...args], {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    encoding: "utf8",
    windowsHide: true,
  });
  return { stdout: res.stdout, stderr: res.stderr };
}

async function runGitWithStdin(
  args: readonly string[],
  stdinText: string,
  options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = execFile(
      "git",
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
      },
      (err) => {
        if (err) rejectPromise(err);
        else resolvePromise();
      },
    );
    child.stdin?.on("error", () => {
      // Early child exit/timeout triggers EPIPE on stdin; execFile callback rejects cleanly.
    });
    child.stdin?.end(stdinText);
  });
}

export async function resolveRewindRepoRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 2000,
): Promise<string | null> {
  const cleanEnv = buildGitEnv(env);
  try {
    const { stdout } = await runGit(["-C", cwd, "rev-parse", "--show-toplevel"], {
      env: cleanEnv,
      timeoutMs,
    });
    const rawRoot = stdout.trim();
    if (!rawRoot) return null;
    const canonical = canonicalizeExistingDir(rawRoot);
    if (!canonical || isCeilingDirectory(canonical)) return null;
    return canonical;
  } catch {
    return null;
  }
}

export function resolveShadowGitDir(teaHome: string, repoRoot: string): string {
  const hash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 16);
  return join(teaHome, "rewind", `${hash}.git`);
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

function syncShadowExcludeFile(shadowDir: string, repoRoot: string): void {
  const infoDir = join(shadowDir, "info");
  mkdirSync(infoDir, { recursive: true, mode: 0o700 });
  const lines = [".git/", `${WORKFLOW_RUNS_PREFIX}/`];
  const repoExcludeContent = readOptionalRepoExclude(repoRoot);
  if (repoExcludeContent) lines.push("", repoExcludeContent);
  const tmpPath = join(infoDir, `exclude.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmpPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, join(infoDir, "exclude"));
  } catch (err) {
    tryUnlink(tmpPath);
    throw err;
  }
}

function tryChmodOwnerOnly(dirPath: string): boolean {
  try {
    chmodSync(dirPath, 0o700);
    return true;
  } catch {
    return false;
  }
}

async function ensureShadowRepo(
  shadowDir: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<void> {
  mkdirSync(dirname(shadowDir), { recursive: true, mode: 0o700 });
  if (!existsSync(join(shadowDir, "HEAD"))) {
    mkdirSync(shadowDir, { recursive: true, mode: 0o700 });
    await runGit(["init", "--bare", "--quiet", shadowDir], { env: buildGitEnv(env), timeoutMs });
    tryChmodOwnerOnly(shadowDir);
  }
  syncShadowExcludeFile(shadowDir, repoRoot);
}

async function readHeadCommit(repoRoot: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | null> {
  try {
    const { stdout } = await runGit(["-C", repoRoot, "rev-parse", "--verify", "HEAD"], {
      env: buildGitEnv(env),
      timeoutMs,
    });
    const sha = stdout.trim();
    return isValidGitHash(sha) ? sha : null;
  } catch {
    return null;
  }
}

function isSafeRepoRelativePath(relPath: string): boolean {
  if (!relPath || isAbsolute(relPath) || relPath.includes("\0")) return false;
  const parts = relPath.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  if (parts[0] === ".git") return false;
  return relPath !== WORKFLOW_RUNS_PREFIX && !relPath.startsWith(`${WORKFLOW_RUNS_PREFIX}/`);
}

function isProtectedRewindPath(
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

function makeTempIndexPath(shadowDir: string): string {
  return join(shadowDir, `tmp-index-${process.pid}-${randomBytes(6).toString("hex")}`);
}

function tryUnlink(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function cleanupTempIndex(indexPath: string): void {
  tryUnlink(indexPath);
  tryUnlink(`${indexPath}.lock`);
}

async function listSafeSnapshotFiles(params: {
  shadowDir: string;
  repoRoot: string;
  gitEnv: NodeJS.ProcessEnv;
  protectedPaths: readonly ProtectedPathRule[];
  policyBaseCwd?: string;
  timeoutMs: number;
}): Promise<string[]> {
  // With an empty temp index, --others --exclude-standard lists all non-ignored files
  // without hashing or writing any blob objects into the shadow object store.
  const { stdout } = await runGit(
    ["--git-dir", params.shadowDir, "--work-tree", params.repoRoot, "ls-files", "--others", "--exclude-standard", "-z"],
    { cwd: params.repoRoot, env: params.gitEnv, timeoutMs: params.timeoutMs },
  );
  if (!stdout) return [];
  const canonicalize = createSnapshotPathCanonicalizer(params.repoRoot);
  const protectedMatcher = createProtectedPathFileMatcher(params.protectedPaths, params.repoRoot, params.policyBaseCwd);
  const safeFiles: string[] = [];
  for (const relPath of stdout.split("\0")) {
    // Skip empty tokens and nested git repo directories (which ls-files reports with a trailing '/').
    if (!relPath || relPath.endsWith("/")) continue;
    if (!isSafeRepoRelativePath(relPath)) continue;
    const absPath = join(params.repoRoot, relPath);
    const canonicalAbs = canonicalize(absPath);
    if (isVerifiedTwlRunStatePath(absPath, params.repoRoot, canonicalAbs)) continue;
    if (protectedMatcher.match(absPath, canonicalAbs) !== null) continue;
    safeFiles.push(relPath);
  }
  return safeFiles;
}

export async function captureRewindSnapshot(params: {
  teaHome: string;
  repoRoot: string;
  protectedPaths?: readonly ProtectedPathRule[];
  policyBaseCwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<RewindSnapshot> {
  const env = params.env ?? process.env;
  const timeoutMs = params.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const shadowDir = resolveShadowGitDir(params.teaHome, params.repoRoot);
  await ensureShadowRepo(shadowDir, params.repoRoot, env, timeoutMs);

  const indexPath = makeTempIndexPath(shadowDir);
  const gitEnv = buildGitEnv(env, indexPath);
  try {
    const [safeFiles, headCommit] = await Promise.all([
      listSafeSnapshotFiles({
        shadowDir,
        repoRoot: params.repoRoot,
        gitEnv,
        protectedPaths: params.protectedPaths ?? [],
        policyBaseCwd: params.policyBaseCwd,
        timeoutMs,
      }),
      readHeadCommit(params.repoRoot, env, timeoutMs),
    ]);
    const unchangedSeededMtimeMs = await stageSafeFilesWithIndexCache({
      shadowDir,
      repoRoot: params.repoRoot,
      indexPath,
      safeFiles,
      gitEnv,
      timeoutMs,
      runGit,
      runGitWithStdin,
      cleanupTempIndex,
    });
    const { stdout: treeOut } = await runGit(["--git-dir", shadowDir, "write-tree"], { env: gitEnv, timeoutMs });
    const treeHash = treeOut.trim();
    if (!isValidGitHash(treeHash)) {
      throw new Error(`Invalid rewind tree hash: ${treeHash || "(empty)"}`);
    }
    persistShadowIndexCache(shadowDir, indexPath, safeFiles.length > 0, unchangedSeededMtimeMs);
    return { treeHash, headCommit, repoRoot: params.repoRoot, capturedAt: Date.now() };
  } finally {
    cleanupTempIndex(indexPath);
  }
}

export async function computeSnapshotDiffStats(params: {
  teaHome: string;
  repoRoot: string;
  fromTreeHash: string;
  toTreeHash: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<RewindDiffStats> {
  if (!isValidGitHash(params.fromTreeHash) || !isValidGitHash(params.toTreeHash)) {
    throw new Error("Invalid git tree hash for rewind diff.");
  }
  if (params.fromTreeHash === params.toTreeHash) {
    return { filesChanged: 0, insertions: 0, deletions: 0 };
  }
  const shadowDir = resolveShadowGitDir(params.teaHome, params.repoRoot);
  const { stdout } = await runGit(
    ["--git-dir", shadowDir, "diff", "--numstat", "-z", "--no-renames", params.fromTreeHash, params.toTreeHash, "--"],
    { env: buildGitEnv(params.env ?? process.env), timeoutMs: params.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS },
  );
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const token of stdout.split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(token);
    if (!match) continue;
    filesChanged += 1;
    if (match[1] !== "-") insertions += Number(match[1]);
    if (match[2] !== "-") deletions += Number(match[2]);
  }
  return { filesChanged, insertions, deletions };
}

function parseRawDiffEntries(raw: string): RawDiffEntry[] {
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

function removeWorktreeFileSafely(relPath: string, repoRoot: string): boolean {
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

function isUnsafeCheckoutTarget(entry: RawDiffEntry, repoRoot: string): boolean {
  const absPath = join(repoRoot, entry.path);
  if (hasSymlinkAncestorInsideRepo(absPath, repoRoot)) return true;
  return entry.status !== "T" && entry.newMode !== "120000" && isExistingOnDiskSymlink(absPath);
}

interface InitialRestorePlan {
  readonly checkoutCandidates: RawDiffEntry[];
  readonly toDelete: string[];
  readonly toUnlinkBeforeCheckout: string[];
  readonly skippedProtected: string[];
}

function planInitialRestoreOperations(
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

async function checkoutSnapshotPaths(params: {
  shadowDir: string;
  repoRoot: string;
  targetTreeHash: string;
  paths: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<void> {
  if (params.paths.length === 0) return;
  const indexPath = makeTempIndexPath(params.shadowDir);
  const gitEnv = buildGitEnv(params.env, indexPath);
  try {
    for (let i = 0; i < params.paths.length; i += CHECKOUT_CHUNK_SIZE) {
      const chunk = params.paths.slice(i, i + CHECKOUT_CHUNK_SIZE);
      await runGit(
        [
          "--git-dir",
          params.shadowDir,
          "--work-tree",
          params.repoRoot,
          "--literal-pathspecs",
          "checkout",
          params.targetTreeHash,
          "--",
          ...chunk,
        ],
        { cwd: params.repoRoot, env: gitEnv, timeoutMs: params.timeoutMs },
      );
    }
  } finally {
    cleanupTempIndex(indexPath);
  }
}

export async function restoreRewindSnapshot(params: {
  teaHome: string;
  repoRoot: string;
  targetTreeHash: string;
  protectedPaths?: readonly ProtectedPathRule[];
  policyBaseCwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<RewindRestoreResult> {
  if (!isValidGitHash(params.targetTreeHash)) {
    throw new Error("Invalid target tree hash for rewind restore.");
  }
  const env = params.env ?? process.env;
  const timeoutMs = params.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const protectedPaths = params.protectedPaths ?? [];
  const shadowDir = resolveShadowGitDir(params.teaHome, params.repoRoot);

  const preRewindSnapshot = await captureRewindSnapshot({
    teaHome: params.teaHome,
    repoRoot: params.repoRoot,
    protectedPaths,
    policyBaseCwd: params.policyBaseCwd,
    env,
    timeoutMs,
  });
  if (preRewindSnapshot.treeHash === params.targetTreeHash) {
    return { restored: true, changedFiles: 0, removedFiles: 0, skippedProtected: [], preRewindSnapshot };
  }

  const { stdout } = await runGit(
    ["--git-dir", shadowDir, "diff", "--raw", "-z", "--no-renames", preRewindSnapshot.treeHash, params.targetTreeHash, "--"],
    { env: buildGitEnv(env), timeoutMs },
  );
  const plan = planInitialRestoreOperations(parseRawDiffEntries(stdout), params.repoRoot, protectedPaths, params.policyBaseCwd);

  // Execute safe deletions before symlink-checking checkout targets so directory->file->rewind
  // removes the conflicting regular file first instead of hitting ENOTDIR on lstatSync.
  let removedFiles = 0;
  for (const relPath of plan.toDelete) {
    if (removeWorktreeFileSafely(relPath, params.repoRoot)) removedFiles += 1;
  }
  for (const relPath of plan.toUnlinkBeforeCheckout) {
    removeWorktreeFileSafely(relPath, params.repoRoot);
  }

  const toCheckout: string[] = [];
  const skippedProtected = [...plan.skippedProtected];
  for (const entry of plan.checkoutCandidates) {
    if (isUnsafeCheckoutTarget(entry, params.repoRoot)) {
      skippedProtected.push(entry.path);
    } else {
      toCheckout.push(entry.path);
    }
  }
  await checkoutSnapshotPaths({
    shadowDir,
    repoRoot: params.repoRoot,
    targetTreeHash: params.targetTreeHash,
    paths: toCheckout,
    env,
    timeoutMs,
  });

  return {
    restored: true,
    changedFiles: toCheckout.length,
    removedFiles,
    skippedProtected,
    preRewindSnapshot,
  };
}
