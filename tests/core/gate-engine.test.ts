import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { type GateConfig, resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  type GateBypassAuditRecord,
  GateBypassManager,
  resolveGateProjectRoot,
  runGatesForTrigger,
  runSingleGate,
} from "../../src/core/gate-engine.js";
import { scrubSubprocessEnv } from "../../src/core/guard/subprocess-env.js";
import {
  approveProjectTrust,
  getTrustStorePath,
  listTrustedProjects,
  revokeProjectTrust,
  verifyProjectTrust,
} from "../../src/core/trust-ledger.js";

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

describe("external gate CLI engine and single-use audited bypass", () => {
  it("classifies 0/1/2 exit codes, timeouts, and ENOENT onMissing warn vs block (S6, I4)", async () => {
    const teaHome = makeTempDir("tea-gate-home-");
    const repo = makeTempDir("tea-gate-repo-");
    const passScript = join(repo, "pass.mjs");
    const violScript = join(repo, "viol.mjs");
    const errScript = join(repo, "err.mjs");
    const slowScript = join(repo, "slow.mjs");

    writeFileSync(passScript, `process.stdout.write("all checks green\\n"); process.exit(0);\n`, "utf8");
    writeFileSync(violScript, `process.stdout.write("rule violation: forbidden import\\n"); process.exit(1);\n`, "utf8");
    writeFileSync(errScript, `process.stderr.write("broken config yaml\\n"); process.exit(2);\n`, "utf8");
    writeFileSync(slowScript, `setTimeout(() => process.exit(0), 5000);\n`, "utf8");

    const base = {
      triggers: ["before_settle" as const],
      timeoutMs: 3000,
      enabled: true,
      onMissing: "block" as const,
      sourceLayer: "local" as const,
      requiresTrust: false,
    };

    const rPass = await runSingleGate({ ...base, id: "g-pass", command: [process.execPath, passScript] }, { teaHome, cwd: repo, trigger: "before_settle" });
    expect(rPass.status).toBe("passed");
    expect(rPass.blocked).toBe(false);

    const rViol = await runSingleGate({ ...base, id: "g-viol", command: [process.execPath, violScript] }, { teaHome, cwd: repo, trigger: "before_settle" });
    expect(rViol.status).toBe("violation");
    expect(rViol.blocked).toBe(true);
    expect(rViol.exitCode).toBe(1);

    const rErr = await runSingleGate({ ...base, id: "g-err", command: [process.execPath, errScript] }, { teaHome, cwd: repo, trigger: "before_settle" });
    expect(rErr.status).toBe("env_error");
    expect(rErr.blocked).toBe(true);
    expect(rErr.exitCode).toBe(2);
    expect(rErr.summary.toLowerCase()).toMatch(/env|config|error/);

    const rTimeout = await runSingleGate(
      { ...base, id: "g-slow", command: [process.execPath, slowScript], timeoutMs: 120 },
      { teaHome, cwd: repo, trigger: "before_settle" },
    );
    expect(rTimeout.status).toBe("env_error");
    expect(rTimeout.blocked).toBe(true);
    expect(rTimeout.summary.toLowerCase()).toContain("timed out");

    const rMissingWarn = await runSingleGate(
      { ...base, id: "tea-guard", command: ["nonexistent-tea-gate-bin-xyz", "check"], onMissing: "warn" },
      { teaHome, cwd: repo, trigger: "before_settle" },
    );
    expect(rMissingWarn.status).toBe("missing_warn");
    expect(rMissingWarn.blocked).toBe(false);

    const rMissingBlock = await runSingleGate(
      { ...base, id: "strict-gate", command: ["nonexistent-tea-gate-bin-xyz", "check"], onMissing: "block" },
      { teaHome, cwd: repo, trigger: "before_settle" },
    );
    expect(rMissingBlock.status).toBe("env_error");
    expect(rMissingBlock.blocked).toBe(true);
  });

  it("refuses untrusted project gates without spawning child process and executes after approval (I3)", async () => {
    const teaHome = makeTempDir("tea-gate-i3-home-");
    const repo = makeTempDir("tea-gate-i3-repo-");
    const markerFile = join(repo, "ran.txt");
    const gateScript = join(repo, "repo-gate.mjs");
    writeFileSync(
      gateScript,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "ran"); process.exit(0);\n`,
      "utf8",
    );

    const gate: GateConfig = {
      id: "project-custom",
      command: [process.execPath, "./repo-gate.mjs"],
      triggers: ["pre_commit"],
      timeoutMs: 3000,
      enabled: true,
      onMissing: "block",
      sourceLayer: "project",
      requiresTrust: true,
    };

    const untrusted = await runSingleGate(gate, { teaHome, cwd: repo, trigger: "pre_commit" });
    expect(untrusted.status).toBe("untrusted_block");
    expect(untrusted.blocked).toBe(true);
    expect(existsSync(markerFile)).toBe(false);

    // Even an active bypass token must NOT bypass untrusted project gates (I3)
    const mgr = new GateBypassManager();
    mgr.issueOnce("attempt bypass untrusted");
    const untrustedSuite = await runGatesForTrigger(
      [gate],
      { teaHome, cwd: repo, trigger: "pre_commit" },
      { manager: mgr, writeAudit: () => {} },
    );
    expect(untrustedSuite.blocked).toBe(true);
    expect(untrustedSuite.bypassed).toBe(false);
    expect(existsSync(markerFile)).toBe(false);

    approveProjectTrust(teaHome, repo);

    const trusted = await runSingleGate(gate, { teaHome, cwd: repo, trigger: "pre_commit" });
    expect(trusted.status).toBe("passed");
    expect(trusted.blocked).toBe(false);
    expect(existsSync(markerFile)).toBe(true);

    // Editing the script inside an already trusted project continues to run without re-approval
    writeFileSync(
      gateScript,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "updated"); process.exit(0);\n`,
      "utf8",
    );
    const updatedRun = await runSingleGate(gate, { teaHome, cwd: repo, trigger: "pre_commit" });
    expect(updatedRun.status).toBe("passed");
    expect(updatedRun.blocked).toBe(false);
  });

  it("enforces single-use audited bypass, rejects empty reason, fails closed on audit error, and blocks replay (I4)", async () => {
    const teaHome = makeTempDir("tea-bypass-home-");
    const repo = makeTempDir("tea-bypass-repo-");
    const failScript = join(repo, "fail.mjs");
    writeFileSync(failScript, `process.stdout.write("lint failed"); process.exit(1);\n`, "utf8");

    const gates: GateConfig[] = [
      {
        id: "lint-gate",
        command: [process.execPath, failScript],
        triggers: ["pre_commit", "before_settle"],
        timeoutMs: 3000,
        enabled: true,
        onMissing: "block",
        sourceLayer: "local",
        requiresTrust: false,
      },
    ];

    const mgr = new GateBypassManager();
    expect(() => mgr.issueOnce("   ")).toThrow(/non-empty reason/);

    // 1. Audit failure must block bypass (fail-closed)
    mgr.issueOnce("hotfix verification", "pre_commit");
    const auditFail = await runGatesForTrigger(
      gates,
      { teaHome, cwd: repo, trigger: "pre_commit" },
      {
        manager: mgr,
        writeAudit: () => {
          throw new Error("disk full");
        },
      },
    );
    expect(auditFail.blocked).toBe(true);
    expect(auditFail.bypassed).toBe(false);
    expect(auditFail.error).toContain("disk full");

    // 2. Trigger mismatch must not consume token
    mgr.issueOnce("pre-commit only", "pre_commit");
    const wrongTrigger = await runGatesForTrigger(
      gates,
      { teaHome, cwd: repo, trigger: "before_settle" },
      { manager: mgr, writeAudit: () => {} },
    );
    expect(wrongTrigger.blocked).toBe(true);
    expect(mgr.getActive()).not.toBeNull();

    // 3. Matching trigger consumes token once and writes audit
    const audits: GateBypassAuditRecord[] = [];
    const firstRun = await runGatesForTrigger(
      gates,
      { teaHome, cwd: repo, trigger: "pre_commit" },
      { manager: mgr, writeAudit: (rec) => audits.push(rec) },
    );
    expect(firstRun.blocked).toBe(false);
    expect(firstRun.bypassed).toBe(true);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.reason).toBe("pre-commit only");
    expect(mgr.getActive()).toBeNull();

    // 4. Replay on second run is blocked
    const replayRun = await runGatesForTrigger(
      gates,
      { teaHome, cwd: repo, trigger: "pre_commit" },
      { manager: mgr, writeAudit: (rec) => audits.push(rec) },
    );
    expect(replayRun.blocked).toBe(true);
    expect(replayRun.bypassed).toBe(false);
    expect(audits).toHaveLength(1);
  });

  it("shares Pi ProjectTrustStore (<TEA_HOME>/trust.json) with ancestor inheritance, symlink canonicalization, revoke override, and fail-closed corruption handling", async () => {
    const teaHome = makeTempDir("tea-gate-trust-home-");
    const parentDir = makeTempDir("tea-gate-trust-parent-");
    const repo = join(parentDir, "repo-a");
    const siblingRepo = join(parentDir, "repo-b");
    const repoLink = join(parentDir, "repo-a-link");
    mkdirSync(repo, { recursive: true });
    mkdirSync(siblingRepo, { recursive: true });
    symlinkSync(repo, repoLink);

    // Unapproved by default without creating trust.json
    expect(verifyProjectTrust(teaHome, repo).status).toBe("untrusted");
    expect(existsSync(getTrustStorePath(teaHome))).toBe(false);

    // Approve via tea -> stored in Pi's trust.json and matches symlinked cwd too
    approveProjectTrust(teaHome, repo);
    expect(verifyProjectTrust(teaHome, repo).status).toBe("trusted");
    expect(verifyProjectTrust(teaHome, repoLink).status).toBe("trusted");
    expect(new ProjectTrustStore(teaHome).get(repo)).toBe(true);
    expect(listTrustedProjects(teaHome).entries).toEqual([{ path: realpathSync(repo), decision: true }]);

    // Direct revoke deletes exact entry -> untrusted again
    const directRevoke = revokeProjectTrust(teaHome, repoLink);
    expect(directRevoke.revoked).toBe(true);
    expect(directRevoke.mode).toBe("removed");
    expect(verifyProjectTrust(teaHome, repo).status).toBe("untrusted");

    // Trusting parent via Pi's native ProjectTrustStore trusts child repos automatically
    new ProjectTrustStore(teaHome).set(parentDir, true);
    expect(verifyProjectTrust(teaHome, repo).status).toBe("trusted");
    expect(verifyProjectTrust(teaHome, siblingRepo).status).toBe("trusted");

    // Revoking child repo under a trusted parent writes explicit false override without untrusting sibling
    const childRevoke = revokeProjectTrust(teaHome, repo);
    expect(childRevoke.revoked).toBe(true);
    expect(childRevoke.mode).toBe("overridden_untrusted");
    expect(verifyProjectTrust(teaHome, repo).status).toBe("untrusted");
    expect(verifyProjectTrust(teaHome, siblingRepo).status).toBe("trusted");

    // Approving both parent and child then revoking child still ensures child ends up untrusted
    approveProjectTrust(teaHome, repo);
    expect(verifyProjectTrust(teaHome, repo).status).toBe("trusted");
    const doubleRevoke = revokeProjectTrust(teaHome, repo);
    expect(doubleRevoke.revoked).toBe(true);
    expect(doubleRevoke.mode).toBe("overridden_untrusted");
    expect(verifyProjectTrust(teaHome, repo).status).toBe("untrusted");

    // Non-existent path and regular files are rejected on approve AND revoke under a trusted ancestor (no bogus false entries!)
    const fileUnderParent = join(siblingRepo, "script.mjs");
    writeFileSync(fileUnderParent, "process.exit(0);\n", "utf8");
    expect(() => approveProjectTrust(teaHome, join(parentDir, "missing-dir"))).toThrow(/not found/);
    expect(() => revokeProjectTrust(teaHome, join(siblingRepo, "typo-gate-id"))).toThrow(/not found/);
    expect(() => revokeProjectTrust(teaHome, fileUnderParent)).toThrow(/not a directory/);
    expect(listTrustedProjects(teaHome).entries.some((e) => e.path.includes("typo-gate-id") || e.path.includes("script.mjs"))).toBe(false);

    // Revoking an already-deleted directory whose exact path WAS stored in trust.json cleans it up
    const doomedRepo = join(parentDir, "doomed-repo");
    mkdirSync(doomedRepo, { recursive: true });
    const doomedReal = realpathSync(doomedRepo);
    approveProjectTrust(teaHome, doomedRepo);
    rmSync(doomedRepo, { recursive: true, force: true });
    // Revoke parent first so doomedRepo is only trusted via its exact stored entry
    revokeProjectTrust(teaHome, parentDir);
    const cleanupRevoke = revokeProjectTrust(teaHome, doomedReal);
    expect(cleanupRevoke.revoked).toBe(true);
    expect(cleanupRevoke.mode).toBe("removed");

    // Trailing-slash key in trust.json is recognized as an exact match and removed (not overridden as ancestor)
    writeFileSync(getTrustStorePath(teaHome), JSON.stringify({ [`${realpathSync(siblingRepo)}/`]: true }), "utf8");
    const slashRevoke = revokeProjectTrust(teaHome, siblingRepo);
    expect(slashRevoke.revoked).toBe(true);
    expect(slashRevoke.mode).toBe("removed");
    expect(verifyProjectTrust(teaHome, siblingRepo).status).toBe("untrusted");

    // Corrupt trust.json fails closed (ledger_corrupt) for verify, list, and revoke
    writeFileSync(getTrustStorePath(teaHome), "{broken json", "utf8");
    expect(verifyProjectTrust(teaHome, siblingRepo).status).toBe("ledger_corrupt");
    expect(listTrustedProjects(teaHome).corrupt).toBe(true);
    expect(() => revokeProjectTrust(teaHome, siblingRepo)).toThrow(/corrupted/);
  });

  it("scrubs sensitive provider env vars, preserves head+tail summaries, and honors AbortSignal cancellation", async () => {
    const teaHome = makeTempDir("tea-gate-env-home-");
    const repo = makeTempDir("tea-gate-env-repo-");
    const envScript = join(repo, "check-env.mjs");
    const longScript = join(repo, "long-out.mjs");
    const hangScript = join(repo, "hang.mjs");

    writeFileSync(
      envScript,
      `process.stdout.write(JSON.stringify({ openai: process.env.OPENAI_API_KEY ?? null, gh: process.env.GH_TOKEN ?? null })); process.exit(0);\n`,
      "utf8",
    );
    writeFileSync(
      longScript,
      `process.stdout.write("HEAD_MARKER\\n" + "x".repeat(4000) + "\\nTAIL_FAILURE_SUMMARY\\n"); process.exit(1);\n`,
      "utf8",
    );
    writeFileSync(hangScript, `setInterval(() => {}, 1000);\n`, "utf8");

    const base: Omit<GateConfig, "id" | "command"> = {
      triggers: ["manual"],
      timeoutMs: 10_000,
      enabled: true,
      onMissing: "block",
      sourceLayer: "local",
      requiresTrust: false,
    };

    const envRes = await runSingleGate(
      { ...base, id: "env-gate", command: [process.execPath, envScript] },
      {
        teaHome,
        cwd: repo,
        trigger: "manual",
        env: { ...process.env, OPENAI_API_KEY: "should-be-scrubbed", GH_TOKEN: "gh-preserved" },
      },
    );
    expect(envRes.status).toBe("passed");
    expect(JSON.parse(envRes.output)).toEqual({ openai: null, gh: "gh-preserved" });

    const longRes = await runSingleGate(
      { ...base, id: "long-gate", command: [process.execPath, longScript] },
      { teaHome, cwd: repo, trigger: "manual" },
    );
    expect(longRes.status).toBe("violation");
    expect(longRes.output).toContain("HEAD_MARKER");
    expect(longRes.output).toContain("TAIL_FAILURE_SUMMARY");
    expect(longRes.output).toContain("chars omitted");

    const ac = new AbortController();
    const startedIds: string[] = [];
    setTimeout(() => ac.abort(), 80);
    const abortRes = await runSingleGate(
      { ...base, id: "abort-gate", command: [process.execPath, hangScript] },
      {
        teaHome,
        cwd: repo,
        trigger: "manual",
        signal: ac.signal,
        onGateStart: (g) => startedIds.push(g.id),
      },
    );
    expect(startedIds).toEqual(["abort-gate"]);
    expect(abortRes.status).toBe("aborted");
    expect(abortRes.blocked).toBe(true);
    expect(abortRes.summary).toContain("cancelled");

    // Aborted gate must NOT consume a pending bypass token or invoke subsequent gates
    const mgr = new GateBypassManager();
    mgr.issueOnce("do not consume on abort", "pre_commit");
    const preAborted = new AbortController();
    preAborted.abort();
    const afterAbortIds: string[] = [];
    const abortedSuite = await runGatesForTrigger(
      [
        { ...base, id: "g1", triggers: ["pre_commit"], command: [process.execPath, hangScript] },
        { ...base, id: "g2", triggers: ["pre_commit"], command: [process.execPath, hangScript] },
      ],
      { teaHome, cwd: repo, trigger: "pre_commit", signal: preAborted.signal, onGateStart: (g) => afterAbortIds.push(g.id) },
      { manager: mgr, writeAudit: () => { throw new Error("audit must not run on abort"); } },
    );
    expect(abortedSuite.blocked).toBe(true);
    expect(abortedSuite.bypassed).toBe(false);
    expect(mgr.getActive()).not.toBeNull();
    expect(afterAbortIds).toEqual([]);
  });

  it("resolves gate cwd to the canonical project root with symlink, monorepo, ceiling, file-path, and dual-trust safety", async () => {
    const teaHome = makeTempDir("tea-gate-root-home-");
    const repo = makeTempDir("tea-gate-root-repo-");
    const subDir = join(repo, "packages", "app", "src");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(repo, "tea-guard.yaml"), "version: 1\n", "utf8");
    // When repo root owns tea-guard.yaml, root wins over a nested tea-guard.yaml
    writeFileSync(join(repo, "packages", "tea-guard.yaml"), "version: 1\n", "utf8");

    expect(resolveGateProjectRoot(subDir)).toBe(realpathSync(repo));

    // Monorepo without root tea-guard.yaml keeps the nested package's tea-guard.yaml
    const mono = makeTempDir("tea-gate-mono-");
    const monoSvc = join(mono, "packages", "service-a");
    const monoSvcSrc = join(monoSvc, "src");
    mkdirSync(join(mono, ".git"), { recursive: true });
    mkdirSync(monoSvcSrc, { recursive: true });
    writeFileSync(join(monoSvc, "tea-guard.yaml"), "version: 1\n", "utf8");
    expect(resolveGateProjectRoot(monoSvcSrc)).toBe(realpathSync(monoSvc));

    // Worktree-style .git file resolves to canonical repo root
    const worktree = makeTempDir("tea-gate-worktree-");
    const wtSub = join(worktree, "nested", "dir");
    mkdirSync(wtSub, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /tmp/fake-gitdir\n", "utf8");
    expect(resolveGateProjectRoot(wtSub)).toBe(realpathSync(worktree));

    // Symlink to nested repo subdir resolves to the target repo's canonical root (not the link's parent)
    const linkHost = makeTempDir("tea-gate-link-host-");
    const linkToSub = join(linkHost, "app-link");
    symlinkSync(subDir, linkToSub);
    expect(resolveGateProjectRoot(linkToSub)).toBe(realpathSync(repo));

    // Symlink inside repo A pointing to a standalone non-git dir does NOT escape into repo A
    const standalone = makeTempDir("tea-gate-standalone-");
    const linkInsideRepo = join(repo, "external-link");
    symlinkSync(standalone, linkInsideRepo);
    expect(resolveGateProjectRoot(linkInsideRepo)).toBe(realpathSync(standalone));

    // Regular file path does not climb into its parent directory
    const regularFile = join(repo, "README.md");
    writeFileSync(regularFile, "# readme\n", "utf8");
    expect(resolveGateProjectRoot(regularFile)).toBe(regularFile);

    // Non-git directory falls back to ancestor with tea-guard.yaml, but never escapes into a ceiling dir
    const ceiling = makeTempDir("tea-gate-ceiling-");
    writeFileSync(join(ceiling, "tea-guard.yaml"), "version: 1\n", "utf8");
    mkdirSync(join(ceiling, ".git"), { recursive: true });
    const nonGit = join(ceiling, "workspace");
    const nonGitSub = join(nonGit, "deep", "pkg");
    mkdirSync(nonGitSub, { recursive: true });
    expect(resolveGateProjectRoot(nonGitSub, { ceilingDirs: [ceiling] })).toBe(realpathSync(nonGitSub));
    writeFileSync(join(nonGit, "tea-guard.yaml"), "version: 1\n", "utf8");
    expect(resolveGateProjectRoot(nonGitSub, { ceilingDirs: [ceiling] })).toBe(realpathSync(nonGit));

    // Spawning default/global gate from a nested subdir executes with cwd === project root
    const cwdScript = join(repo, "print-cwd.mjs");
    writeFileSync(cwdScript, `process.stdout.write(process.cwd()); process.exit(0);\n`, "utf8");
    const defaultGate: GateConfig = {
      id: "tea-guard",
      command: [process.execPath, cwdScript],
      triggers: ["before_settle"],
      timeoutMs: 3000,
      enabled: true,
      onMissing: "warn",
      sourceLayer: "default",
      requiresTrust: false,
    };
    const subRun = await runSingleGate(defaultGate, { teaHome, cwd: subDir, trigger: "before_settle" });
    expect(subRun.status).toBe("passed");
    expect(realpathSync(subRun.output.trim())).toBe(realpathSync(repo));

    // Project-layer gate defined in subDir/.tea/config.json keeps subDir as cwd
    mkdirSync(join(subDir, ".tea"), { recursive: true });
    writeFileSync(join(subDir, ".tea", "config.json"), JSON.stringify({ gates: [] }), "utf8");
    const projectGate: GateConfig = {
      id: "sub-project-gate",
      command: [process.execPath, cwdScript],
      triggers: ["manual"],
      timeoutMs: 3000,
      enabled: true,
      onMissing: "block",
      sourceLayer: "project",
      requiresTrust: true,
    };
    approveProjectTrust(teaHome, repo);
    const subProjectRun = await runSingleGate(projectGate, { teaHome, cwd: subDir, trigger: "manual" });
    expect(subProjectRun.status).toBe("passed");
    expect(realpathSync(subProjectRun.output.trim())).toBe(realpathSync(subDir));

    // Revoking subDir under a trusted repo root fails closed
    rmSync(join(subDir, ".tea"), { recursive: true, force: true });
    revokeProjectTrust(teaHome, subDir);
    const revokedRun = await runSingleGate(projectGate, { teaHome, cwd: subDir, trigger: "manual" });
    expect(revokedRun.status).toBe("untrusted_block");
    expect(revokedRun.blocked).toBe(true);

    // Trusting only subDir while ancestor execCwd (repo) is untrusted also fails closed without spawning
    const markerFile = join(repo, "should-not-run.txt");
    const markerScript = join(repo, "write-marker.mjs");
    writeFileSync(markerScript, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "ran");\n`, "utf8");
    const teaHomeSubOnly = makeTempDir("tea-gate-subonly-home-");
    approveProjectTrust(teaHomeSubOnly, subDir);
    const subOnlyRun = await runSingleGate(
      { ...projectGate, command: [process.execPath, markerScript] },
      { teaHome: teaHomeSubOnly, cwd: subDir, trigger: "manual" },
    );
    expect(subOnlyRun.status).toBe("untrusted_block");
    expect(subOnlyRun.blocked).toBe(true);
    expect(existsSync(markerFile)).toBe(false);
  });

  it("skips tea-guard check gates without spawning when no tea-guard.yaml/.tea-guard.yaml exists, and runs when configured", async () => {
    const teaHome = makeTempDir("tea-gate-skip-home-");
    const repo = makeTempDir("tea-gate-skip-repo-");
    const subDir = join(repo, "src", "nested");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });

    const markerFile = join(repo, "guard-ran.txt");
    const isWin = process.platform === "win32";
    const fakeGuard = join(repo, isWin ? "fake-tea-guard.mjs" : "fake-tea-guard.sh");
    const shSingleQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    writeFileSync(
      fakeGuard,
      isWin
        ? `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerFile)}, "ran");\nprocess.stdout.write("guard-ok\\n");\nprocess.exit(0);\n`
        : `#!/bin/sh\nprintf "ran" > ${shSingleQuote(markerFile)}\nprintf "guard-ok\\n"\nexit 0\n`,
      "utf8",
    );
    chmodSync(fakeGuard, 0o755);

    const env = { ...process.env, TEA_GUARD_BIN: fakeGuard };
    const defaultGuardGate: GateConfig = {
      id: "tea-guard",
      command: ["tea-guard", "check", "--format", "agent"],
      triggers: ["before_settle", "pre_commit", "manual"],
      timeoutMs: 15_000,
      enabled: true,
      onMissing: "warn",
      sourceLayer: "default",
      requiresTrust: false,
    };

    // 1. No tea-guard.yaml / .tea-guard.yaml -> skipped without spawning or calling onGateStart
    const startedIds: string[] = [];
    const skipped = await runSingleGate(defaultGuardGate, {
      teaHome,
      cwd: subDir,
      trigger: "before_settle",
      env,
      onGateStart: (g) => startedIds.push(g.id),
    });
    expect(skipped.status).toBe("skipped");
    expect(skipped.blocked).toBe(false);
    expect(startedIds).toEqual([]);
    expect(existsSync(markerFile)).toBe(false);

    // 2. Explicit --config still executes even without repo root tea-guard.yaml
    const customCfg = join(repo, "custom-guard.yaml");
    writeFileSync(customCfg, "version: 1\n", "utf8");
    const explicitRun = await runSingleGate(
      { ...defaultGuardGate, command: ["tea-guard", "check", "--config", customCfg] },
      { teaHome, cwd: subDir, trigger: "manual", env },
    );
    expect(explicitRun.status).toBe("passed");
    expect(existsSync(markerFile)).toBe(true);
    rmSync(markerFile, { force: true });

    // 3. Adding .tea-guard.yaml at repo root resolves from nested subdir and executes
    writeFileSync(join(repo, ".tea-guard.yaml"), "version: 1\n", "utf8");
    expect(resolveGateProjectRoot(subDir)).toBe(realpathSync(repo));
    const dotRun = await runSingleGate(defaultGuardGate, { teaHome, cwd: subDir, trigger: "pre_commit", env });
    expect(dotRun.status).toBe("passed");
    expect(existsSync(markerFile)).toBe(true);
    rmSync(markerFile, { force: true });

    // 4. --root (both after and before 'check') pointing to a subdir without tea-guard config skips;
    //    malformed --root values fail closed by invoking tea-guard instead of silently skipping
    const rootSkip = await runSingleGate(
      { ...defaultGuardGate, command: ["tea-guard", "check", "--root", "src/nested"] },
      { teaHome, cwd: repo, trigger: "manual", env },
    );
    expect(rootSkip.status).toBe("skipped");
    expect(existsSync(markerFile)).toBe(false);

    const preSubcmdRootSkip = await runSingleGate(
      { ...defaultGuardGate, command: ["tea-guard", "--root", "src/nested", "check"] },
      { teaHome, cwd: repo, trigger: "manual", env },
    );
    expect(preSubcmdRootSkip.status).toBe("skipped");
    expect(existsSync(markerFile)).toBe(false);

    for (const badCmd of [
      ["tea-guard", "check", "--root"],
      ["tea-guard", "check", "--root="],
      ["tea-guard", "check", "--root", "--format", "agent"],
    ]) {
      rmSync(markerFile, { force: true });
      const malformedRes = await runSingleGate(
        { ...defaultGuardGate, command: badCmd },
        { teaHome, cwd: repo, trigger: "manual", env },
      );
      expect(malformedRes.status, badCmd.join(" ")).not.toBe("skipped");
      expect(existsSync(markerFile), badCmd.join(" ")).toBe(true);
    }
    rmSync(markerFile, { force: true });

    // 5. Directory named tea-guard.yaml is NOT treated as a config file
    rmSync(join(repo, ".tea-guard.yaml"), { force: true });
    mkdirSync(join(repo, "tea-guard.yaml"), { recursive: true });
    const dirCollisionSkip = await runSingleGate(defaultGuardGate, { teaHome, cwd: repo, trigger: "before_settle", env });
    expect(dirCollisionSkip.status).toBe("skipped");
    expect(existsSync(markerFile)).toBe(false);
    rmSync(join(repo, "tea-guard.yaml"), { recursive: true, force: true });

    // 6. Pre-aborted AbortSignal returns aborted/blocked BEFORE skip so multi-gate suites never fail open
    const preAborted = new AbortController();
    preAborted.abort();
    const failScript = join(repo, "always-fail.mjs");
    writeFileSync(failScript, "process.exit(1);\n", "utf8");
    const abortedSuite = await runGatesForTrigger(
      [
        defaultGuardGate,
        {
          id: "custom-blocker",
          command: [process.execPath, failScript],
          triggers: ["pre_commit"],
          timeoutMs: 3000,
          enabled: true,
          onMissing: "block",
          sourceLayer: "local",
          requiresTrust: false,
        },
      ],
      { teaHome, cwd: repo, trigger: "pre_commit", env, signal: preAborted.signal },
    );
    expect(abortedSuite.blocked).toBe(true);
    expect(abortedSuite.passed).toBe(false);
    expect(abortedSuite.results[0]?.status).toBe("aborted");

    // 7. Untrusted project-layer tea-guard gate still fails closed with untrusted_block before skip
    const untrustedRepoGuard = await runSingleGate(
      { ...defaultGuardGate, sourceLayer: "project", requiresTrust: true },
      { teaHome, cwd: repo, trigger: "pre_commit", env },
    );
    expect(untrustedRepoGuard.status).toBe("untrusted_block");
    expect(untrustedRepoGuard.blocked).toBe(true);
  });

  it("aligns tea doctor gate trust check with gate-engine when execCwd differs from cwd (P1-13)", async () => {
    const teaHome = makeTempDir("tea-doc-trust-home-");
    const repo = makeTempDir("tea-doc-trust-repo-");
    const sub = join(repo, "sub");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(sub, ".tea"), { recursive: true });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        gates: [{ id: "custom-check", command: [process.execPath, "-e", "process.exit(0)"], triggers: ["manual"] }],
      }),
      "utf8",
    );
    writeFileSync(
      join(sub, ".tea", "config.json"),
      JSON.stringify({ gates: [{ id: "custom-check", triggers: ["pre_commit"] }] }),
      "utf8",
    );

    approveProjectTrust(teaHome, sub);
    const env = { ...process.env, TEA_HOME: teaHome };
    const gate = resolveEffectiveConfig(teaHome, sub, env).effective.gates.find((g) => g.id === "custom-check")!;
    const runBlocked = await runSingleGate(gate, { teaHome, cwd: sub, trigger: "pre_commit", env });
    expect(runBlocked.status).toBe("untrusted_block");

    const docUntrusted = buildDoctorReport(sub, env);
    expect(docUntrusted.gates.find((g) => g.id === "custom-check")?.trustStatus).toBe("untrusted");

    approveProjectTrust(teaHome, repo);
    const docTrusted = buildDoctorReport(sub, env);
    expect(docTrusted.gates.find((g) => g.id === "custom-check")?.trustStatus).toBe("trusted");
    const runPassed = await runSingleGate(gate, { teaHome, cwd: sub, trigger: "pre_commit", env });
    expect(runPassed.status).toBe("passed");
  });

  it("scrubSubprocessEnv strips all built-in Moonshot and Zhipu/Z.ai provider keys case-insensitively while preserving developer tokens", () => {
    const scrubbed = scrubSubprocessEnv({
      MOONSHOT_API_KEY: "ms-secret",
      zhipu_api_key: "zp-secret",
      ZAI_API_KEY: "zai-secret",
      ZAI_CODING_CN_API_KEY: "zai-cn-secret",
      DEEPSEEK_API_KEY: "ds-secret",
      GH_TOKEN: "gh-keep",
      NPM_TOKEN: "npm-keep",
      PATH: "/usr/bin",
    });
    expect(scrubbed.MOONSHOT_API_KEY).toBeUndefined();
    expect(scrubbed.zhipu_api_key).toBeUndefined();
    expect(scrubbed.ZAI_API_KEY).toBeUndefined();
    expect(scrubbed.ZAI_CODING_CN_API_KEY).toBeUndefined();
    expect(scrubbed.DEEPSEEK_API_KEY).toBeUndefined();
    expect(scrubbed.GH_TOKEN).toBe("gh-keep");
    expect(scrubbed.NPM_TOKEN).toBe("npm-keep");
    expect(scrubbed.PATH).toBe("/usr/bin");
  });
});
