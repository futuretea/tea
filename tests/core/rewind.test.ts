import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REWIND_CHECKPOINT_ENTRY_TYPE,
  REWIND_UNDO_ENTRY_TYPE,
  buildRewindCandidates,
  extractUserPromptDisplayText,
} from "../../src/core/tui/rewind/checkpoint-index.js";
import { RewindPanelState } from "../../src/core/tui/rewind/panel-state.js";
import {
  captureRewindSnapshot,
  computeSnapshotDiffStats,
  hasSymlinkAncestorInsideRepo,
  resolveRewindRepoRoot,
  resolveShadowGitDir,
  restoreRewindSnapshot,
} from "../../src/core/tui/rewind/snapshot-store.js";
import {
  isSafeRepoRelativePath,
  planInitialRestoreOperations,
} from "../../src/core/tui/rewind/restore-safety.js";
import { resolveShadowIndexCachePath, seedTempIndexFromCache } from "../../src/core/tui/rewind/index-cache.js";
import { createProtectedPathFileMatcher, matchesProtectedPath } from "../../src/core/protected-paths.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), ".env\nnode_modules/\n", "utf8");
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  writeFileSync(join(dir, "keep.ts"), "export const k = true;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("rewind Git shadow-tree snapshot store", () => {
  it("resolves Git repo roots from subdirs and returns null for non-Git dirs", async () => {
    const repo = makeTempDir("tea-rewind-repo-");
    const nonGit = makeTempDir("tea-rewind-nongit-");
    initGitRepo(repo);
    const sub = join(repo, "nested", "dir");
    mkdirSync(sub, { recursive: true });

    const rootFromSub = await resolveRewindRepoRoot(sub);
    expect(rootFromSub).toBeTruthy();
    expect(await resolveRewindRepoRoot(nonGit)).toBeNull();
  });

  it("captures, diffs, restores, and undoes workspace changes without touching .git, .gitignore, protectedPaths, or .tea-workflow/runs", async () => {
    const repo = makeTempDir("tea-rewind-work-");
    const teaHome = makeTempDir("tea-rewind-home-");
    initGitRepo(repo);
    const repoRoot = (await resolveRewindRepoRoot(repo))!;

    // Seed gitignored files, protected file, and TWL run state before checkpoint 1
    writeFileSync(join(repoRoot, ".env"), "SECRET_V1=keep\n", "utf8");
    mkdirSync(join(repoRoot, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repoRoot, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    writeFileSync(join(repoRoot, "vault.txt"), "protected-v1\n", "utf8");
    mkdirSync(join(repoRoot, ".tea-workflow", "runs", "demo", "r1"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".tea-workflow", "runs", "demo", "r1", "run.json"),
      JSON.stringify({ schema_version: "twl.run.v1", status: "active" }),
      "utf8",
    );

    const protectedPaths = [{ glob: "vault.txt", reason: "protected", sourceLayer: "shared" as const }];
    const snap1 = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    expect(snap1.treeHash).toMatch(/^[0-9a-f]{40}$/);
    expect(snap1.headCommit).toMatch(/^[0-9a-f]{40}$/);

    // Simulate turn mutations: edit app.ts, delete keep.ts, create nested untracked file, mutate .env, vault.txt, and run.json
    writeFileSync(join(repoRoot, "app.ts"), "export const v = 2;\nexport const extra = 3;\n", "utf8");
    unlinkSync(join(repoRoot, "keep.ts"));
    mkdirSync(join(repoRoot, "src", "temp"), { recursive: true });
    writeFileSync(join(repoRoot, "src", "temp", "added.ts"), "export const added = 1;\n", "utf8");
    writeFileSync(join(repoRoot, ".env"), "SECRET_V2=must-stay\n", "utf8");
    writeFileSync(join(repoRoot, "vault.txt"), "protected-v2\n", "utf8");
    writeFileSync(
      join(repoRoot, ".tea-workflow", "runs", "demo", "r1", "run.json"),
      JSON.stringify({ schema_version: "twl.run.v1", status: "done" }),
      "utf8",
    );

    // Real .git index/stash stays untouched
    expect(execFileSync("git", ["stash", "list"], { cwd: repoRoot, encoding: "utf8" }).trim()).toBe("");
    // Protected file blob must NEVER be written into shadow git objects
    const shadowDir = resolveShadowGitDir(teaHome, repoRoot);
    const allShadowObjects = execFileSync("git", ["--git-dir", shadowDir, "rev-list", "--all", "--objects"], {
      encoding: "utf8",
    });
    expect(allShadowObjects).not.toContain("vault.txt");
    const catOut = execFileSync("git", ["--git-dir", shadowDir, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], {
      encoding: "utf8",
    }).trim().split("\n").filter(Boolean);
    for (const oid of catOut) {
      const content = execFileSync("git", ["--git-dir", shadowDir, "cat-file", "-p", oid], { encoding: "utf8" });
      expect(content).not.toContain("protected-v1");
      expect(content).not.toContain("protected-v2");
    }

    const snap2 = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    const diff = await computeSnapshotDiffStats({
      teaHome,
      repoRoot,
      fromTreeHash: snap1.treeHash,
      toTreeHash: snap2.treeHash,
    });
    expect(diff.filesChanged).toBe(3); // app.ts, keep.ts, src/temp/added.ts
    expect(diff.insertions).toBeGreaterThan(0);
    expect(diff.deletions).toBeGreaterThan(0);

    // Restore back to snap1
    const restored = await restoreRewindSnapshot({
      teaHome,
      repoRoot,
      targetTreeHash: snap1.treeHash,
      protectedPaths,
    });
    expect(restored.restored).toBe(true);
    expect(restored.changedFiles).toBe(2); // app.ts + keep.ts
    expect(restored.removedFiles).toBe(1); // src/temp/added.ts
    expect(readFileSync(join(repoRoot, "app.ts"), "utf8")).toBe("export const v = 1;\n");
    expect(readFileSync(join(repoRoot, "keep.ts"), "utf8")).toBe("export const k = true;\n");
    expect(existsSync(join(repoRoot, "src", "temp", "added.ts"))).toBe(false);
    expect(existsSync(join(repoRoot, "src"))).toBe(false); // emptied dirs pruned

    // Ignored, protected, and TWL run state files were NEVER clobbered
    expect(readFileSync(join(repoRoot, ".env"), "utf8")).toBe("SECRET_V2=must-stay\n");
    expect(readFileSync(join(repoRoot, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(readFileSync(join(repoRoot, "vault.txt"), "utf8")).toBe("protected-v2\n");
    expect(readFileSync(join(repoRoot, ".tea-workflow", "runs", "demo", "r1", "run.json"), "utf8")).toContain('"done"');

    // Undo the rewind using preRewindSnapshot
    const undone = await restoreRewindSnapshot({
      teaHome,
      repoRoot,
      targetTreeHash: restored.preRewindSnapshot.treeHash,
      protectedPaths,
    });
    expect(undone.restored).toBe(true);
    expect(readFileSync(join(repoRoot, "app.ts"), "utf8")).toBe("export const v = 2;\nexport const extra = 3;\n");
    expect(existsSync(join(repoRoot, "keep.ts"))).toBe(false);
    expect(readFileSync(join(repoRoot, "src", "temp", "added.ts"), "utf8")).toBe("export const added = 1;\n");
  });

  it("never rewrites Git HEAD when restoring across commits and skips nested submodule gitlinks", async () => {
    const repo = makeTempDir("tea-rewind-head-");
    const teaHome = makeTempDir("tea-rewind-head-home-");
    initGitRepo(repo);
    const repoRoot = (await resolveRewindRepoRoot(repo))!;

    const snap1 = await captureRewindSnapshot({ teaHome, repoRoot });
    const head1 = snap1.headCommit!;

    // Make a new commit AND add a nested git repo directory
    writeFileSync(join(repoRoot, "app.ts"), "export const v = 99;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-q", "-m", "second"], { cwd: repoRoot });
    const head2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    expect(head2).not.toBe(head1);

    const nestedRepo = join(repoRoot, "nested-sub");
    mkdirSync(nestedRepo, { recursive: true });
    initGitRepo(nestedRepo);

    const restored = await restoreRewindSnapshot({ teaHome, repoRoot, targetTreeHash: snap1.treeHash });
    expect(restored.restored).toBe(true);
    expect(readFileSync(join(repoRoot, "app.ts"), "utf8")).toBe("export const v = 1;\n");
    // HEAD was NOT rewritten and nested repo was NOT deleted
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()).toBe(head2);
    expect(existsSync(join(nestedRepo, "app.ts"))).toBe(true);
  });

  it("rejects tampered git-option treeHash values and guards symlink ancestors on checkout", async () => {
    const repo = makeTempDir("tea-rewind-sec-");
    const teaHome = makeTempDir("tea-rewind-sec-home-");
    const outside = makeTempDir("tea-rewind-outside-");
    initGitRepo(repo);
    const repoRoot = (await resolveRewindRepoRoot(repo))!;

    // 1) Defense-in-depth rejection of option-injection treeHash values
    const evilHash = `--output=${join(outside, "pwned.txt")}`;
    await expect(
      computeSnapshotDiffStats({ teaHome, repoRoot, fromTreeHash: evilHash, toTreeHash: "a".repeat(40) }),
    ).rejects.toThrow(/Invalid git tree hash/i);
    await expect(
      restoreRewindSnapshot({ teaHome, repoRoot, targetTreeHash: evilHash }),
    ).rejects.toThrow(/Invalid target tree hash/i);
    expect(existsSync(join(outside, "pwned.txt"))).toBe(false);

    // Tampered session entries are dropped by buildRewindCandidates
    const tampered = buildRewindCandidates({
      currentRepoRoot: repoRoot,
      branchEntries: [{ id: "u1", type: "message", message: { role: "user", content: "hi" } }],
      allEntries: [
        {
          id: "bad-cp",
          type: "custom",
          customType: REWIND_CHECKPOINT_ENTRY_TYPE,
          data: { userEntryId: "u1", treeHash: evilHash, headCommit: null, repoRoot, capturedAt: 1 },
        },
        {
          id: "bad-undo",
          type: "custom",
          customType: REWIND_UNDO_ENTRY_TYPE,
          data: { treeHash: evilHash, headCommit: null, repoRoot, capturedAt: 2 },
        },
      ],
    });
    expect(tampered).toHaveLength(1);
    expect(tampered[0]?.snapshot).toBeUndefined();

    // 2) Symlink ancestor check continues past missing intermediate dirs and blocks checkout over ignored symlinks
    mkdirSync(join(repoRoot, "sub", "deep"), { recursive: true });
    writeFileSync(join(repoRoot, "sub", "deep", "item.txt"), "orig\n", "utf8");
    const snap = await captureRewindSnapshot({ teaHome, repoRoot });

    rmSync(join(repoRoot, "sub"), { recursive: true, force: true });
    writeFileSync(join(repoRoot, ".gitignore"), ".env\nnode_modules/\nsub\n", "utf8");
    symlinkSync(outside, join(repoRoot, "sub"));

    expect(hasSymlinkAncestorInsideRepo(join(repoRoot, "sub", "nonexistent", "item.txt"), repoRoot)).toBe(true);
    const res = await restoreRewindSnapshot({ teaHome, repoRoot, targetTreeHash: snap.treeHash });
    expect(res.skippedProtected).toContain("sub/deep/item.txt");
    expect(existsSync(join(outside, "deep", "item.txt"))).toBe(false);
  });

  it("enforces cwd-relative protectedPaths from a Git subdirectory without snapshotting or overwriting protected files", async () => {
    const teaHome = makeTempDir("tea-rw-subdir-home-");
    const repoRoot = makeTempDir("tea-rw-subdir-repo-");
    initGitRepo(repoRoot);
    const subDir = join(repoRoot, "packages", "app");
    mkdirSync(join(subDir, "secrets"), { recursive: true });
    const vaultPath = join(subDir, "vault.txt");
    const secretKeyPath = join(subDir, "secrets", "api.key");
    const normalPath = join(subDir, "index.ts");
    writeFileSync(vaultPath, "vault-v1\n");
    writeFileSync(secretKeyPath, "secret-v1\n");
    writeFileSync(normalPath, "export const v = 1;\n");

    const protectedPaths = [
      { glob: "vault.txt", sourceLayer: "project" as const },
      { glob: "secrets/**", sourceLayer: "project" as const },
    ];
    const snap = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths, policyBaseCwd: subDir });

    // Mutate both protected files and normal file
    writeFileSync(vaultPath, "vault-v2\n");
    writeFileSync(secretKeyPath, "secret-v2\n");
    writeFileSync(normalPath, "export const v = 2;\n");

    // Verify protected files were NOT written into the shadow Git tree
    const shadowDir = resolveShadowGitDir(teaHome, repoRoot);
    const treeEntries = execFileSync("git", ["--git-dir", shadowDir, "ls-tree", "-r", "--name-only", snap.treeHash], {
      encoding: "utf8",
    });
    expect(treeEntries).toContain("packages/app/index.ts");
    expect(treeEntries).not.toContain("vault.txt");
    expect(treeEntries).not.toContain("api.key");

    const restored = await restoreRewindSnapshot({
      teaHome,
      repoRoot,
      targetTreeHash: snap.treeHash,
      protectedPaths,
      policyBaseCwd: subDir,
    });
    expect(restored.changedFiles).toBe(1);
    expect(readFileSync(normalPath, "utf8")).toBe("export const v = 1;\n");
    expect(readFileSync(vaultPath, "utf8")).toBe("vault-v2\n");
    expect(readFileSync(secretKeyPath, "utf8")).toBe("secret-v2\n");
  });

  it("restores directory files cleanly when a turn replaced a directory with a regular file at the same path", async () => {
    const teaHome = makeTempDir("tea-rw-dir2file-home-");
    const repoRoot = makeTempDir("tea-rw-dir2file-repo-");
    initGitRepo(repoRoot);
    mkdirSync(join(repoRoot, "foo", "sub"), { recursive: true });
    writeFileSync(join(repoRoot, "foo", "index.ts"), "export const x = 1;\n");
    writeFileSync(join(repoRoot, "foo", "sub", "nested.ts"), "export const y = 2;\n");

    const snap = await captureRewindSnapshot({ teaHome, repoRoot });

    // Replace directory foo/ with regular file foo
    rmSync(join(repoRoot, "foo"), { recursive: true, force: true });
    writeFileSync(join(repoRoot, "foo"), "now a regular file\n");

    const restored = await restoreRewindSnapshot({ teaHome, repoRoot, targetTreeHash: snap.treeHash });
    expect(restored.skippedProtected).toEqual([]);
    expect(restored.removedFiles).toBe(1);
    expect(restored.changedFiles).toBe(2);
    expect(readFileSync(join(repoRoot, "foo", "index.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(repoRoot, "foo", "sub", "nested.ts"), "utf8")).toBe("export const y = 2;\n");
  });

  it("handles warm index.cache safely across rapid same-length edits, newly protected files, symlinks, and corrupt cache", async () => {
    const teaHome = makeTempDir("tea-rw-cache-home-");
    const repoRoot = makeTempDir("tea-rw-cache-repo-");
    const outside = makeTempDir("tea-rw-cache-outside-");
    initGitRepo(repoRoot);

    writeFileSync(join(repoRoot, "vault.txt"), "secret-1\n");
    writeFileSync(join(outside, "ext-secret.key"), "ext-secret\n");
    symlinkSync(join(outside, "ext-secret.key"), join(repoRoot, "link-secret.txt"));

    // 1) Initial snapshot seeds index.cache (vault.txt not yet protected)
    const snap1 = await captureRewindSnapshot({ teaHome, repoRoot });
    const shadowDir = resolveShadowGitDir(teaHome, repoRoot);
    const cachePath = resolveShadowIndexCachePath(shadowDir);
    expect(existsSync(cachePath)).toBe(true);

    // 2) Rapid same-byte-length edit must still be detected (racy-git mtime preservation)
    writeFileSync(join(repoRoot, "app.ts"), "export const v = 2;\n");
    const snap2 = await captureRewindSnapshot({ teaHome, repoRoot });
    expect(snap2.treeHash).not.toBe(snap1.treeHash);

    // 3) Newly protected file + symlink to protected external file must be purged from warm index.cache
    const protectedPaths = [
      { glob: "vault.txt", reason: "protected", sourceLayer: "shared" as const },
      { glob: "**/*.key", reason: "key", sourceLayer: "shared" as const },
    ];
    const snap3 = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    const treeEntries = execFileSync("git", ["--git-dir", shadowDir, "ls-tree", "-r", "--name-only", snap3.treeHash], {
      encoding: "utf8",
    });
    expect(treeEntries).not.toContain("vault.txt");
    expect(treeEntries).not.toContain("link-secret.txt");

    // 4) Corrupt index.cache transparently falls back to a fresh index and succeeds
    writeFileSync(cachePath, "NOT_A_VALID_GIT_INDEX_FILE\x00\xff", "utf8");
    const snap4 = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    expect(snap4.treeHash).toBe(snap3.treeHash);

    // 5) Clean snapshots must never drift index.cache mtime backwards (stays equal or advances on racy refresh)
    const mtimeBeforeClean = lstatSync(cachePath).mtimeMs;
    const snap4Clean = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    expect(snap4Clean.treeHash).toBe(snap4.treeHash);
    expect(lstatSync(cachePath).mtimeMs).toBeGreaterThanOrEqual(mtimeBeforeClean);

    // 6) File -> directory (D/F) transition under warm index.cache succeeds cleanly
    writeFileSync(join(repoRoot, "shape"), "regular-file\n");
    const snapFile = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    unlinkSync(join(repoRoot, "shape"));
    mkdirSync(join(repoRoot, "shape"), { recursive: true });
    writeFileSync(join(repoRoot, "shape", "nested.ts"), "export const nested = 1;\n");
    const snapDir = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    expect(snapDir.treeHash).not.toBe(snapFile.treeHash);

    // 7) Symlinked index.cache is refused and never followed
    unlinkSync(cachePath);
    symlinkSync(join(outside, "ext-secret.key"), cachePath);
    const tmpProbe = join(shadowDir, "probe-tmp-idx");
    expect(seedTempIndexFromCache(shadowDir, tmpProbe)).toBeNull();
    expect(existsSync(tmpProbe)).toBe(false);
    const snapAfterSymlinkCache = await captureRewindSnapshot({ teaHome, repoRoot, protectedPaths });
    expect(snapAfterSymlinkCache.treeHash).toBe(snapDir.treeHash);
  });

  it("keeps createProtectedPathFileMatcher semantically equivalent to matchesProtectedPath across edge cases", () => {
    const repo = makeTempDir("tea-matcher-repo-");
    const subDir = join(repo, "apps", "web");
    const outside = makeTempDir("tea-matcher-out-");
    mkdirSync(join(subDir, "secrets"), { recursive: true });
    const envFile = join(subDir, ".env.local");
    const keyFile = join(subDir, "secrets", "prod.pem");
    const normalFile = join(subDir, "index.ts");
    const extTarget = join(outside, "real.pem");
    const linkFile = join(subDir, "alias.txt");
    writeFileSync(envFile, "A=1\n");
    writeFileSync(keyFile, "KEY\n");
    writeFileSync(normalFile, "export {};\n");
    writeFileSync(extTarget, "KEY\n");
    symlinkSync(extTarget, linkFile);

    const rules = [
      { glob: "secrets/**", reason: "first-rule", sourceLayer: "project" as const },
      { glob: "**/*.pem", reason: "second-rule", sourceLayer: "shared" as const },
      { glob: "**/.env.*", reason: "env-rule", sourceLayer: "shared" as const },
    ];
    const matcher = createProtectedPathFileMatcher(rules, repo, subDir);
    const samples = [
      envFile,
      `"${envFile}"`,
      keyFile,
      "apps/web/secrets/prod.pem",
      normalFile,
      linkFile,
      "",
    ];
    for (const sample of samples) {
      const expected = rules.find((r) => matchesProtectedPath(sample, r, repo, subDir)) ?? null;
      expect(matcher.match(sample)).toBe(expected);
    }
    // Verify rule precedence: secrets/prod.pem matches first-rule before second-rule
    expect(matcher.match(keyFile)?.reason).toBe("first-rule");
  });
});

describe("rewind checkpoint indexing and panel state machine", () => {
  it("formats /skill: XML prompts cleanly and builds newest-first candidate list with undo snapshot", () => {
    const skillXml = `<skill name="debug" location="/tmp/SKILL.md">\nbody\n</skill>\n\nfix cache miss`;
    expect(extractUserPromptDisplayText(skillXml)).toBe("/skill:debug fix cache miss");

    const candidates = buildRewindCandidates({
      currentRepoRoot: "/repo",
      branchEntries: [
        { id: "u1", type: "message", message: { role: "user", content: "First prompt", timestamp: 1000 } },
        { id: "a1", type: "message", message: { role: "assistant", content: "Done" } },
        { id: "u2", type: "message", message: { role: "user", content: skillXml, timestamp: 2000 } },
      ],
      allEntries: [
        {
          id: "cp1",
          type: "custom",
          customType: REWIND_CHECKPOINT_ENTRY_TYPE,
          data: { userEntryId: "u1", treeHash: "a".repeat(40), headCommit: null, repoRoot: "/repo", capturedAt: 999 },
        },
        {
          id: "un1",
          type: "custom",
          customType: REWIND_UNDO_ENTRY_TYPE,
          data: { treeHash: "b".repeat(40), headCommit: null, repoRoot: "/repo", capturedAt: 3000 },
        },
      ],
    });
    expect(candidates.map((c) => `${c.kind}:${c.userEntryId ?? "undo"}`)).toEqual([
      "undo:undo",
      "turn:u2",
      "turn:u1",
    ]);
    expect(candidates[1]?.displayPrompt).toBe("/skill:debug fix cache miss");
    expect(candidates[2]?.snapshot?.treeHash).toBe("a".repeat(40));
  });

  it("pairs interactive TUI tea-turn-header /skill: entries (with args and argless) and ignores stale headers", () => {
    const candidates = buildRewindCandidates({
      currentRepoRoot: "/repo",
      branchEntries: [
        // 1) TUI idle /skill:debug with args
        {
          id: "h1",
          type: "custom",
          customType: "tea-turn-header",
          data: { text: "fix main.ts", displayText: "/skill:debug fix main.ts", skillName: "debug" },
        },
        { id: "sys1", type: "message", message: { role: "system", content: "ignored" } },
        { id: "u1", type: "message", message: { role: "user", content: "fix main.ts", timestamp: 1000 } },
        // 2) TUI idle argless /skill:review-code -> role:'user' holds "Use skill: review-code"
        {
          id: "h2",
          type: "custom",
          customType: "tea-turn-header",
          data: { text: "Use skill: review-code", displayText: "/skill:review-code", skillName: "review-code" },
        },
        { id: "u2", type: "message", message: { role: "user", content: "Use skill: review-code", timestamp: 2000 } },
        // 3) Abandoned header cleared by branch_summary must not taint next plain turn
        {
          id: "h3",
          type: "custom",
          customType: "tea-turn-header",
          data: { text: "plain turn", displayText: "/skill:stale plain turn", skillName: "stale" },
        },
        { id: "bs1", type: "branch_summary", summary: "branched" },
        { id: "u3", type: "message", message: { role: "user", content: "plain turn", timestamp: 3000 } },
        // 4) Non-skill header must clear prior skill header and keep normal prompt
        {
          id: "h4",
          type: "custom",
          customType: "tea-turn-header",
          data: { text: "other prompt", displayText: "/skill:abandoned other prompt", skillName: "abandoned" },
        },
        {
          id: "h5",
          type: "custom",
          customType: "tea-turn-header",
          data: { text: "other prompt" },
        },
        { id: "u4", type: "message", message: { role: "user", content: "other prompt", timestamp: 4000 } },
      ],
      allEntries: [],
    });

    // Newest-first: u4, u3, u2, u1
    expect(candidates.map((c) => c.userEntryId)).toEqual(["u4", "u3", "u2", "u1"]);
    expect(candidates[0]?.displayPrompt).toBe("other prompt");
    expect(candidates[0]?.pairedSkillText).toBeUndefined();
    expect(candidates[1]?.displayPrompt).toBe("plain turn");
    expect(candidates[1]?.pairedSkillText).toBeUndefined();
    expect(candidates[2]?.displayPrompt).toBe("/skill:review-code");
    expect(candidates[2]?.pairedSkillText).toBe("Use skill: review-code");
    expect(candidates[3]?.displayPrompt).toBe("/skill:debug fix main.ts");
    expect(candidates[3]?.pairedSkillText).toBe("fix main.ts");
  });

  it("navigates checkpoint -> action phases, respects readonly mode, and supports Esc back/cancel", () => {
    const state = new RewindPanelState({
      isGitRepo: true,
      readonlyActive: true,
      candidates: [
        {
          kind: "turn",
          id: "u1",
          userEntryId: "u1",
          turnNumber: 1,
          displayPrompt: "Fix bug",
          snapshot: { treeHash: "a".repeat(40), headCommit: null, repoRoot: "/repo" },
        },
      ],
    });

    // Enter selects checkpoint -> enters action phase; readonly disables code actions so default cursor lands on restore_conversation (idx 1)
    expect(state.handleInput("\r")).toBeNull();
    expect(state.snapshot.phase).toBe("select_action");
    expect(state.snapshot.actionIndex).toBe(1);
    expect(state.snapshot.actions[0]?.enabled).toBe(false);
    expect(state.snapshot.actions[1]?.enabled).toBe(true);

    // Trying to press '1' (disabled restore_code_and_conversation) does not commit
    expect(state.handleInput("1")).toBeNull();
    // Esc goes back to checkpoint list; Esc again cancels
    expect(state.handleInput("\x1b")).toBeNull();
    expect(state.snapshot.phase).toBe("select_checkpoint");

    // Re-enter and press '4' for summarize
    expect(state.handleInput("1")).toBeNull();
    expect(state.handleInput("4")).toEqual({
      kind: "selected",
      candidate: state.snapshot.candidates[0],
      action: "summarize",
    });
  });

  it("uses literal pathspecs so bracketed filenames restore and glob-like names never overwrite protected siblings", async () => {
    const teaHome = makeTempDir("tea-rw-lit-home-");
    const repoRoot = makeTempDir("tea-rw-lit-repo-");
    initGitRepo(repoRoot);

    mkdirSync(join(repoRoot, "app", "users", "[id]"), { recursive: true });
    mkdirSync(join(repoRoot, "dir"), { recursive: true });
    const bracketedPath = join(repoRoot, "app", "users", "[id]", "page.tsx");
    const globNamedPath = join(repoRoot, "dir", "[a]");
    const protectedSibling = join(repoRoot, "dir", "a");
    writeFileSync(bracketedPath, "export default 1;\n", "utf8");
    writeFileSync(globNamedPath, "literal-v1\n", "utf8");
    writeFileSync(protectedSibling, "secret-v1\n", "utf8");

    // Initial snapshot without protection captures all three files in shadow tree
    const snap = await captureRewindSnapshot({ teaHome, repoRoot });

    // Mutate all three; now dir/a is protected while dir/[a] and [id]/page.tsx are unprotected
    writeFileSync(bracketedPath, "export default 2;\n", "utf8");
    writeFileSync(globNamedPath, "literal-v2\n", "utf8");
    writeFileSync(protectedSibling, "secret-v2\n", "utf8");

    const protectedPaths = [{ glob: "dir/a", sourceLayer: "project" as const }];
    const restored = await restoreRewindSnapshot({
      teaHome,
      repoRoot,
      targetTreeHash: snap.treeHash,
      protectedPaths,
      env: { ...process.env, GIT_GLOB_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1" },
    });
    expect(restored.skippedProtected).toContain("dir/a");
    expect(readFileSync(bracketedPath, "utf8")).toBe("export default 1;\n");
    expect(readFileSync(globNamedPath, "utf8")).toBe("literal-v1\n");
    expect(readFileSync(protectedSibling, "utf8")).toBe("secret-v2\n");
  });

  it("skips rewriting unchanged shadow info/exclude across consecutive snapshots and syncs immediately when repo exclude changes", async () => {
    const teaHome = makeTempDir("tea-rw-excl-home-");
    const repoRoot = makeTempDir("tea-rw-excl-repo-");
    initGitRepo(repoRoot);

    await captureRewindSnapshot({ teaHome, repoRoot });
    const shadowDir = resolveShadowGitDir(teaHome, repoRoot);
    const shadowExcludePath = join(shadowDir, "info", "exclude");
    const stat1 = lstatSync(shadowExcludePath);

    // Consecutive snapshot with unchanged exclude must not replace the file inode
    await captureRewindSnapshot({ teaHome, repoRoot });
    const stat2 = lstatSync(shadowExcludePath);
    expect(stat2.ino).toBe(stat1.ino);
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);

    // Updating repo .git/info/exclude must immediately propagate into shadow exclude and omit the newly excluded file
    writeFileSync(join(repoRoot, ".git", "info", "exclude"), "ignored-local.tmp\n", "utf8");
    writeFileSync(join(repoRoot, "ignored-local.tmp"), "do-not-capture\n", "utf8");
    const snap3 = await captureRewindSnapshot({ teaHome, repoRoot });
    expect(readFileSync(shadowExcludePath, "utf8")).toContain("ignored-local.tmp");
    const treeEntries = execFileSync("git", ["--git-dir", shadowDir, "ls-tree", "-r", "--name-only", snap3.treeHash], {
      encoding: "utf8",
    });
    expect(treeEntries).not.toContain("ignored-local.tmp");
  });

  it("recovers automatically when index.cache references a missing loose object during git write-tree (P1-11)", async () => {
    const teaHome = makeTempDir("tea-rw-corrupt-wt-home-");
    const repoRoot = makeTempDir("tea-rw-corrupt-wt-repo-");
    initGitRepo(repoRoot);
    const helloPath = join(repoRoot, "hello.txt");
    writeFileSync(helloPath, "hello world\n", "utf8");
    // Set mtime strictly in the past so git's stat cache hits (not racy-git) on the second capture
    const past = new Date(Date.now() - 10_000);
    utimesSync(helloPath, past, past);

    const snap1 = await captureRewindSnapshot({ teaHome, repoRoot });
    const shadowDir = resolveShadowGitDir(teaHome, repoRoot);

    // Delete all loose objects under shadowDir/objects and add b.txt so cache-tree invalidates and write-tree fails on missing blob OID
    rmSync(join(shadowDir, "objects"), { recursive: true, force: true });
    mkdirSync(join(shadowDir, "objects"), { recursive: true });
    writeFileSync(join(repoRoot, "b.txt"), "second\n", "utf8");

    // Recovery must delete corrupt index.cache, re-stage cold, and produce a valid snapshot containing both files
    const snap2 = await captureRewindSnapshot({ teaHome, repoRoot });
    const entries2 = execFileSync("git", ["--git-dir", shadowDir, "ls-tree", "-r", "--name-only", snap2.treeHash], {
      encoding: "utf8",
    });
    expect(entries2).toContain("hello.txt");
    expect(entries2).toContain("b.txt");

    // Bidirectional positive: subsequent capture on healthy rebuilt cache succeeds
    const snap3 = await captureRewindSnapshot({ teaHome, repoRoot });
    expect(snap3.treeHash).toBe(snap2.treeHash);
  });

  it("blocks case-variant .git and .tea-workflow/runs paths in restore-safety and counts newline filenames in numstat", async () => {
    // Case-insensitive .git (root or nested) and .tea-workflow/runs must be rejected
    for (const badPath of [
      ".git/config",
      ".GIT/hooks/pre-commit",
      "nested/.Git/HEAD",
      ".tea-workflow/runs/demo/r1/run.json",
      ".TEA-WORKFLOW/Runs/demo/r1/run.json",
      "../escape.txt",
      "a/\0/b",
    ]) {
      expect(isSafeRepoRelativePath(badPath)).toBe(false);
    }
    for (const goodPath of [".gitignore", ".github/workflows/ci.yml", "src/app.ts", ".tea-workflow/templates/demo.twl"]) {
      expect(isSafeRepoRelativePath(goodPath)).toBe(true);
    }

    const plan = planInitialRestoreOperations(
      [
        { oldMode: "160000", newMode: "160000", status: "M", path: "submod" },
        { oldMode: "100644", newMode: "100644", status: "M", path: ".GIT/config" },
        { oldMode: "100644", newMode: "100644", status: "M", path: ".TEA-WORKFLOW/runs/x/run.json" },
        { oldMode: "100644", newMode: "120000", status: "T", path: "src/link.ts" },
        { oldMode: "100644", newMode: "000000", status: "D", path: "src/deleted.ts" },
      ],
      "/repo",
      [],
    );
    expect(plan.skippedProtected).toEqual([".GIT/config", ".TEA-WORKFLOW/runs/x/run.json"]);
    expect(plan.toUnlinkBeforeCheckout).toEqual(["src/link.ts"]);
    expect(plan.toDelete).toEqual(["src/deleted.ts"]);
    expect(plan.checkoutCandidates.map((e) => e.path)).toEqual(["src/link.ts"]);

    if (process.platform !== "win32") {
      const teaHome = makeTempDir("tea-rw-nl-home-");
      const repoRoot = makeTempDir("tea-rw-nl-repo-");
      initGitRepo(repoRoot);
      const snap1 = await captureRewindSnapshot({ teaHome, repoRoot });
      writeFileSync(join(repoRoot, "line1\nline2.txt"), "a\nb\nc\n", "utf8");
      const snap2 = await captureRewindSnapshot({ teaHome, repoRoot });
      const stats = await computeSnapshotDiffStats({
        teaHome,
        repoRoot,
        fromTreeHash: snap1.treeHash,
        toTreeHash: snap2.treeHash,
      });
      expect(stats.filesChanged).toBe(1);
      expect(stats.insertions).toBe(3);
      expect(stats.deletions).toBe(0);
    }
  });
});
