import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GateConfig } from "../../src/core/config-layers.js";
import {
  type GateBypassAuditRecord,
  GateBypassManager,
  runGatesForTrigger,
  runSingleGate,
} from "../../src/core/gate-engine.js";
import { approveTrust, computeGateTrustTarget } from "../../src/core/trust-ledger.js";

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

    const target = computeGateTrustTarget(gate, repo);
    expect("error" in target).toBe(false);
    if (!("error" in target)) await approveTrust(teaHome, target);

    const trusted = await runSingleGate(gate, { teaHome, cwd: repo, trigger: "pre_commit" });
    expect(trusted.status).toBe("passed");
    expect(trusted.blocked).toBe(false);
    expect(existsSync(markerFile)).toBe(true);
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
});
