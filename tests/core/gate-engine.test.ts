import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { GateConfig } from "../../src/core/config-layers.js";
import {
  type GateBypassAuditRecord,
  GateBypassManager,
  runGatesForTrigger,
  runSingleGate,
} from "../../src/core/gate-engine.js";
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
});
