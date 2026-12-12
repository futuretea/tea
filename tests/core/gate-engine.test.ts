import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
import {
  approveTrust,
  computeGateTrustTarget,
  listTrustedEntries,
  revokeTrust,
  verifyTrust,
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

  it("enforces SHA-256 trust ledger drift, symlink swap, argv drift, corrupt ledger fail-closed, and list/revoke", async () => {
    const teaHome = makeTempDir("tea-gate-trust-home-");
    const repo = makeTempDir("tea-gate-trust-repo-");
    const scriptA = join(repo, "gate-a.mjs");
    const scriptB = join(repo, "gate-b.mjs");
    const linkPath = join(repo, "gate-link.mjs");

    writeFileSync(scriptA, "process.exit(0);\n", "utf8");
    writeFileSync(scriptB, "process.exit(0);\n// altered\n", "utf8");
    symlinkSync(scriptA, linkPath);

    const gate: GateConfig = {
      id: "repo-gate",
      command: [process.execPath, "./gate-link.mjs"],
      triggers: ["pre_commit"],
      timeoutMs: 5000,
      enabled: true,
      onMissing: "block",
      sourceLayer: "project",
      requiresTrust: true,
    };

    const target = computeGateTrustTarget(gate, repo);
    expect("error" in target).toBe(false);
    if ("error" in target) return;

    expect(verifyTrust(teaHome, target).status).toBe("untrusted");
    await approveTrust(teaHome, target);
    expect(verifyTrust(teaHome, target).status).toBe("trusted");
    expect(listTrustedEntries(teaHome).entries).toHaveLength(1);

    // 1-byte script drift -> hash_drift
    writeFileSync(scriptA, "process.exit(0);\n ", "utf8");
    const driftedTarget = computeGateTrustTarget(gate, repo);
    expect("error" in driftedTarget).toBe(false);
    if (!("error" in driftedTarget)) {
      expect(verifyTrust(teaHome, driftedTarget).status).toBe("hash_drift");
    }

    // Symlink swap -> hash_drift
    unlinkSync(linkPath);
    symlinkSync(scriptB, linkPath);
    const swappedTarget = computeGateTrustTarget(gate, repo);
    expect("error" in swappedTarget).toBe(false);
    if (!("error" in swappedTarget)) {
      expect(verifyTrust(teaHome, swappedTarget).status).toBe("hash_drift");
    }

    // Argv modification -> hash_drift
    const alteredTarget = computeGateTrustTarget({ ...gate, command: [process.execPath, "./gate-link.mjs", "--extra"] }, repo);
    expect("error" in alteredTarget).toBe(false);
    if (!("error" in alteredTarget)) {
      expect(verifyTrust(teaHome, alteredTarget).status).toBe("hash_drift");
    }

    // Revoke by relative script path against explicit cwd -> untrusted
    const revoked = await revokeTrust(teaHome, "./gate-a.mjs", repo);
    expect(revoked).toBe(true);
    expect(verifyTrust(teaHome, target).status).toBe("untrusted");

    // Direct executable + positional data file MUST hash executable AND data file (preventing bypass via gate.sh edit)
    const directExec = join(repo, "gate.sh");
    const dataFile = join(repo, "data.json");
    writeFileSync(directExec, "#!/bin/sh\nexit 0\n", "utf8");
    writeFileSync(dataFile, '{"ok":true}\n', "utf8");
    const directGate: GateConfig = {
      ...gate,
      id: "direct-exec-gate",
      command: ["./gate.sh", "./data.json"],
    };
    const directTarget = computeGateTrustTarget(directGate, repo);
    expect("error" in directTarget).toBe(false);
    if (!("error" in directTarget)) {
      await approveTrust(teaHome, directTarget);
      expect(verifyTrust(teaHome, directTarget).status).toBe("trusted");
      writeFileSync(directExec, "#!/bin/sh\necho tampered\nexit 0\n", "utf8");
      const tamperedDirect = computeGateTrustTarget(directGate, repo);
      expect("error" in tamperedDirect).toBe(false);
      if (!("error" in tamperedDirect)) {
        expect(verifyTrust(teaHome, tamperedDirect).status).toBe("hash_drift");
      }
    }

    // Multi-file & --flag=path interpreter args MUST hash ALL referenced scripts
    const preloadScript = join(repo, "preload.mjs");
    const mainScript = join(repo, "main-gate.mjs");
    writeFileSync(preloadScript, "export const x = 1;\n", "utf8");
    writeFileSync(mainScript, "process.exit(0);\n", "utf8");
    const multiGate: GateConfig = {
      ...gate,
      id: "multi-arg-gate",
      command: [process.execPath, "--import=./preload.mjs", "./main-gate.mjs"],
    };
    const multiTarget = computeGateTrustTarget(multiGate, repo);
    expect("error" in multiTarget).toBe(false);
    if (!("error" in multiTarget)) {
      await approveTrust(teaHome, multiTarget);
      expect(verifyTrust(teaHome, multiTarget).status).toBe("trusted");
      // Tampering --import=./preload.mjs triggers hash_drift
      writeFileSync(preloadScript, "export const x = 2;\n", "utf8");
      const preloadDrift = computeGateTrustTarget(multiGate, repo);
      if (!("error" in preloadDrift)) expect(verifyTrust(teaHome, preloadDrift).status).toBe("hash_drift");
      // Restore preload and tamper main-gate.mjs -> triggers hash_drift
      writeFileSync(preloadScript, "export const x = 1;\n", "utf8");
      writeFileSync(mainScript, "process.exit(1);\n", "utf8");
      const mainDrift = computeGateTrustTarget(multiGate, repo);
      if (!("error" in mainDrift)) expect(verifyTrust(teaHome, mainDrift).status).toBe("hash_drift");
    }

    // Missing executable path fails closed in computeGateTrustTarget and runSingleGate
    const missingGate: GateConfig = { ...gate, id: "missing-exec", command: ["./nonexistent-gate.sh"] };
    expect("error" in computeGateTrustTarget(missingGate, repo)).toBe(true);
    const missingRes = await runSingleGate(missingGate, { teaHome, cwd: repo, trigger: "pre_commit" });
    expect(missingRes.blocked).toBe(true);
    expect(missingRes.status).toBe("untrusted_block");

    // Legacy v1 ledger containing a well-formed kind:"adapter" entry stays valid (does NOT corrupt approved gates)
    const ledgerPath = join(teaHome, "trust-ledger.json");
    const freshTarget = computeGateTrustTarget(directGate, repo);
    expect("error" in freshTarget).toBe(false);
    if (!("error" in freshTarget)) {
      await approveTrust(teaHome, freshTarget);
      const rawLedger = JSON.parse(readFileSync(ledgerPath, "utf8")) as { version: 1; entries: Record<string, unknown> };
      rawLedger.entries["adapter:legacy:/tmp/old.mjs"] = {
        key: "adapter:legacy:/tmp/old.mjs",
        approvedAt: "2026-01-01T00:00:00.000Z",
        target: { kind: "adapter", id: "legacy", realPath: "/tmp/old.mjs", command: ["node", "/tmp/old.mjs"], sha256: "abc" },
      };
      writeFileSync(ledgerPath, JSON.stringify(rawLedger, null, 2), "utf8");
      expect(listTrustedEntries(teaHome).corrupt).toBe(false);
      expect(verifyTrust(teaHome, freshTarget).status).toBe("trusted");
    }

    // Corrupt ledger JSON -> ledger_corrupt (fail-closed)
    writeFileSync(ledgerPath, "{broken json", "utf8");
    expect(verifyTrust(teaHome, target).status).toBe("ledger_corrupt");
  });
});
