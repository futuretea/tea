/**
 * Isolated Git worktree, single-writer process/lease wx lock, dist/ safe rollback,
 * and promotion/quarantine branch primitives for @futuretea/tea self-improvement.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { loadLocalDenylist, redactAndTruncate } from "./redact.mjs";

const MAX_GIT_BUFFER = 50 * 1024 * 1024;
const PROCESS_LOCK_STALE_MS = 10_000;
const GIT_IDENTITY_ARGS = ["-c", "user.name=tea-self-improve", "-c", "user.email=self-improve@local"];

export function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: MAX_GIT_BUFFER, shell: false }).trim();
}

export function splitCommandArgv(cmdString) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (const ch of cmdString.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export function runShellFreeCommand(cmdString, cwd, env = process.env, timeoutMs = 300_000) {
  const argv = splitCommandArgv(cmdString);
  if (argv.length === 0) throw new Error("Empty command string");
  return spawnSync(argv[0], argv.slice(1), { cwd, env, encoding: "utf8", shell: false, timeout: timeoutMs });
}

export function assertProjectIgnored(repoRoot) {
  const probe = spawnSync("git", ["check-ignore", "-q", ".project/self-improve"], {
    cwd: repoRoot,
    encoding: "utf8",
    shell: false,
  });
  if (probe.status !== 0) {
    throw new Error(
      'Refusing to write .project/self-improve: path is not git-ignored. Add ".project/" to $(git rev-parse --git-path info/exclude) without modifying .gitignore.',
    );
  }
}

export function resolveBaseCommit(repoRoot, baseRef = "HEAD") {
  return runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
}

export function branchLockPath(repoRoot, branch) {
  const digest = createHash("sha256").update(branch).digest("hex").slice(0, 16);
  return join(repoRoot, ".project", "self-improve", "locks", `${digest}.lock`);
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function isLockStale(lockData, now = Date.now()) {
  if (!lockData || typeof lockData !== "object") return true;
  if (lockData.mode === "lease") {
    const ttl = typeof lockData.leaseTtlMs === "number" ? lockData.leaseTtlMs : 30 * 60_000;
    const refTs = typeof lockData.updatedAt === "number" ? lockData.updatedAt : lockData.startedAt ?? 0;
    return now - refTs > ttl;
  }
  const alive = isPidAlive(lockData.pid);
  const age = now - (lockData.startedAt ?? 0);
  return !alive && age > PROCESS_LOCK_STALE_MS;
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch (err) {
    void err;
    return resolve(p);
  }
}

function isInsideWorktreesDir(repoRoot, targetDir) {
  if (!targetDir || typeof targetDir !== "string") return false;
  const realRoot = safeRealpath(repoRoot);
  const base = resolve(realRoot, ".project", "self-improve", "worktrees");
  const abs = safeRealpath(targetDir);
  const rel = relative(base, abs);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export function removeEvolutionWorktree(repoRoot, worktreeDir) {
  if (worktreeDir && existsSync(worktreeDir)) {
    if (!isInsideWorktreesDir(repoRoot, worktreeDir)) {
      throw new Error(`Refusing to remove worktree path outside .project/self-improve/worktrees: ${worktreeDir}`);
    }
    spawnSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: repoRoot, shell: false, encoding: "utf8" });
    if (existsSync(worktreeDir)) {
      try {
        rmSync(worktreeDir, { recursive: true, force: true });
      } catch (err) {
        void err;
      }
    }
  }
  spawnSync("git", ["worktree", "prune"], { cwd: repoRoot, shell: false, encoding: "utf8" });
}

function writeLockPayloadAtomic(lockPath, payload) {
  const tmpPath = `${lockPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, lockPath);
}

function tryCreateWxLock(lockPath, payload) {
  const fd = openSync(lockPath, "wx", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readLockJson(lockPath) {
  if (!existsSync(lockPath)) return null;
  try {
    return JSON.parse(readFileSync(lockPath, "utf8"));
  } catch (err) {
    void err;
    return null;
  }
}

function isUnparseableLockFresh(lockPath, now = Date.now()) {
  try {
    return now - statSync(lockPath).mtimeMs <= PROCESS_LOCK_STALE_MS;
  } catch (err) {
    void err;
    return false;
  }
}

export function acquireBranchLock(options) {
  const { repoRoot, branch, mode = "process", runId, worktreeDir, leaseTtlMs = 30 * 60_000 } = options;
  assertProjectIgnored(repoRoot);
  const lockPath = branchLockPath(repoRoot, branch);
  mkdirSync(join(repoRoot, ".project", "self-improve", "locks"), { recursive: true });
  const now = Date.now();
  const payload = { mode, pid: process.pid, runId, worktreeDir, branch, startedAt: now, updatedAt: now, leaseTtlMs };

  try {
    tryCreateWxLock(lockPath, payload);
    return { lockPath, payload, reclaimed: null };
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }

  const existing = readLockJson(lockPath);
  if (!existing && isUnparseableLockFresh(lockPath, now)) {
    throw new Error(`Evolution branch "${branch}" is currently being acquired by a concurrent process.`);
  }
  if (existing && !isLockStale(existing, now)) {
    throw new Error(
      `Evolution branch "${branch}" is locked by active ${existing.mode} run "${existing.runId}" (pid=${existing.pid}). Use "cli.mjs clean --force-run ${existing.runId}" only if abandoned.`,
    );
  }
  if (existing?.worktreeDir && isInsideWorktreesDir(repoRoot, existing.worktreeDir)) {
    removeEvolutionWorktree(repoRoot, existing.worktreeDir);
  }
  try {
    unlinkSync(lockPath);
  } catch (err) {
    void err;
  }
  tryCreateWxLock(lockPath, payload);
  return { lockPath, payload, reclaimed: existing };
}

export function assertAndRenewLock(repoRoot, branch, runId) {
  const lockPath = branchLockPath(repoRoot, branch);
  const existing = readLockJson(lockPath);
  if (!existing || existing.runId !== runId) {
    throw new Error(`Lock ownership mismatch for branch "${branch}" (expected runId="${runId}", found="${existing?.runId ?? "none"}")`);
  }
  existing.updatedAt = Date.now();
  writeLockPayloadAtomic(lockPath, existing);
  return existing;
}

export function releaseBranchLock(repoRoot, branch, runId, { force = false } = {}) {
  const lockPath = branchLockPath(repoRoot, branch);
  const existing = readLockJson(lockPath);
  if (!existing) return false;
  if (!force && existing.runId !== runId) {
    throw new Error(`Refusing to release lock owned by "${existing.runId}" (caller="${runId}")`);
  }
  try {
    unlinkSync(lockPath);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

export function runWorktreeBuild(worktreeDir, buildCmd, repoRoot = worktreeDir) {
  const res = buildCmd
    ? runShellFreeCommand(buildCmd, worktreeDir)
    : spawnSync("pnpm", ["build"], { cwd: worktreeDir, encoding: "utf8", shell: false, timeout: 180_000 });
  if (res.status !== 0) {
    const safeOut = redactAndTruncate(res.stderr || res.stdout || "", 600, loadLocalDenylist(repoRoot)).text;
    throw new Error(`Worktree build failed (exit ${res.status}): ${safeOut}`);
  }
}

function installWorktreeDeps(worktreeDir, repoRoot = worktreeDir) {
  const offline = spawnSync("pnpm", ["install", "--frozen-lockfile", "--offline"], {
    cwd: worktreeDir,
    encoding: "utf8",
    shell: false,
    timeout: 180_000,
  });
  if (offline.status === 0) return;
  const online = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
    cwd: worktreeDir,
    encoding: "utf8",
    shell: false,
    timeout: 300_000,
  });
  if (online.status !== 0) {
    const safeOut = redactAndTruncate(online.stderr || online.stdout || "", 600, loadLocalDenylist(repoRoot)).text;
    throw new Error(`pnpm install failed in evolution worktree: ${safeOut}`);
  }
}

export function hashDirectoryTree(rootDir) {
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        hash.update(relative(rootDir, full).replace(/\\/g, "/"));
        hash.update("\0");
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return hash.digest("hex");
}

export function snapshotTrustedRuntime(worktreeDir, trustedDir) {
  const srcDist = join(worktreeDir, "dist");
  if (!existsSync(srcDist)) throw new Error(`Cannot snapshot trusted runtime: missing ${srcDist}`);
  rmSync(trustedDir, { recursive: true, force: true });
  mkdirSync(trustedDir, { recursive: true });
  const dstDist = join(trustedDir, "dist");
  cpSync(srcDist, dstDist, { recursive: true, dereference: false });
  const pkgPath = join(worktreeDir, "package.json");
  if (existsSync(pkgPath)) cpSync(pkgPath, join(trustedDir, "package.json"));
  for (const dirName of ["packs", "themes", "node_modules"]) {
    const src = join(worktreeDir, dirName);
    if (existsSync(src)) symlinkSync(src, join(trustedDir, dirName), "dir");
  }
  return {
    trustedDir,
    trustedDriverBin: join(dstDist, "cli", "main.js"),
    trustedDistHash: hashDirectoryTree(dstDist),
  };
}

export function prepareEvolutionWorktree({ repoRoot, baseSha, branch, worktreeDir, skipInstall = false, buildCmd }) {
  const refProbe = spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repoRoot,
    shell: false,
  });
  if (refProbe.status !== 0) {
    runGit(repoRoot, ["branch", branch, baseSha]);
  }
  removeEvolutionWorktree(repoRoot, worktreeDir);
  mkdirSync(join(repoRoot, ".project", "self-improve", "worktrees"), { recursive: true });
  runGit(repoRoot, ["worktree", "add", worktreeDir, branch]);
  try {
    if (!skipInstall) installWorktreeDeps(worktreeDir, repoRoot);
    runWorktreeBuild(worktreeDir, buildCmd, repoRoot);
  } catch (err) {
    removeEvolutionWorktree(repoRoot, worktreeDir);
    throw err;
  }
  const headSha = runGit(worktreeDir, ["rev-parse", "HEAD"]);
  return { worktreeDir, branch, headSha };
}

export function assertWorktreeHead(worktreeDir, expectedSha, expectedBranch) {
  const curSha = runGit(worktreeDir, ["rev-parse", "HEAD"]);
  const curBranch = runGit(worktreeDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (curSha !== expectedSha || curBranch !== expectedBranch) {
    throw new Error(
      `Worktree HEAD tampered (expected ${expectedBranch}@${expectedSha}, observed ${curBranch}@${curSha})`,
    );
  }
}

export function resetWorktreeToHead({ worktreeDir, expectedSha, expectedBranch, rebuildDist = true, buildCmd }) {
  runGit(worktreeDir, ["checkout", "-f", expectedBranch]);
  runGit(worktreeDir, ["reset", "--hard", expectedSha]);
  runGit(worktreeDir, ["clean", "-fd", "-e", "node_modules"]);
  if (rebuildDist) {
    rmSync(join(worktreeDir, "dist"), { recursive: true, force: true });
    runWorktreeBuild(worktreeDir, buildCmd);
  }
}

export function commitPromotion({ worktreeDir, expectedSha, expectedBranch, message }) {
  assertWorktreeHead(worktreeDir, expectedSha, expectedBranch);
  runGit(worktreeDir, ["add", "-A"]);
  runGit(worktreeDir, [...GIT_IDENTITY_ARGS, "commit", "-q", "-m", message]);
  return runGit(worktreeDir, ["rev-parse", "HEAD"]);
}

export function commitQuarantine({ worktreeDir, baseBranch, expectedSha, quarantineBranch, message, buildCmd }) {
  assertWorktreeHead(worktreeDir, expectedSha, baseBranch);
  runGit(worktreeDir, ["checkout", "-b", quarantineBranch]);
  try {
    runGit(worktreeDir, ["add", "-A"]);
    runGit(worktreeDir, [...GIT_IDENTITY_ARGS, "commit", "-q", "-m", message]);
    return runGit(worktreeDir, ["rev-parse", "HEAD"]);
  } finally {
    resetWorktreeToHead({ worktreeDir, expectedSha, expectedBranch: baseBranch, rebuildDist: true, buildCmd });
  }
}

export function cleanStaleLocksAndWorktrees(repoRoot, { forceRunId } = {}) {
  const locksDir = join(repoRoot, ".project", "self-improve", "locks");
  const cleaned = [];
  if (!existsSync(locksDir)) return cleaned;
  for (const name of readdirSync(locksDir).filter((f) => f.endsWith(".lock"))) {
    const lockPath = join(locksDir, name);
    const data = readLockJson(lockPath);
    const shouldForce = Boolean(forceRunId && data?.runId === forceRunId);
    if (!shouldForce && !data && isUnparseableLockFresh(lockPath)) continue;
    if (!shouldForce && data && !isLockStale(data)) continue;
    if (data?.worktreeDir && isInsideWorktreesDir(repoRoot, data.worktreeDir)) {
      removeEvolutionWorktree(repoRoot, data.worktreeDir);
    }
    try {
      unlinkSync(lockPath);
    } catch (err) {
      void err;
    }
    cleaned.push({ lockFile: name, runId: data?.runId ?? null, worktreeDir: data?.worktreeDir ?? null });
  }
  spawnSync("git", ["worktree", "prune"], { cwd: repoRoot, shell: false, encoding: "utf8" });
  return cleaned;
}
