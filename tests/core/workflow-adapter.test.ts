import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AdapterConfig, GateConfig } from "../../src/core/config-layers.js";
import {
  approveTrust,
  computeAdapterTrustTarget,
  computeGateTrustTarget,
  listTrustedEntries,
  revokeTrust,
  verifyTrust,
} from "../../src/core/trust-ledger.js";
import { runWorkflowAdapter } from "../../src/core/workflow-adapter.js";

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

describe("workflow adapter protocol and unified SHA-256 trust ledger", () => {
  it("refuses untrusted adapter, runs after approval, and fails closed on 1-byte drift, symlink swap, or corrupt ledger (I3)", async () => {
    const teaHome = makeTempDir("tea-trust-home-");
    const repo = makeTempDir("tea-trust-repo-");
    const scriptA = join(repo, "adapter-a.mjs");
    const scriptB = join(repo, "adapter-b.mjs");
    const linkPath = join(repo, "adapter-link.mjs");

    const validScript = `
      let buf = "";
      process.stdin.on("data", (d) => (buf += d));
      process.stdin.on("end", () => {
        const req = JSON.parse(buf);
        process.stdout.write(JSON.stringify({
          ok: true,
          statusText: "phase=active",
          promptSection: { name: "workflow_hint", content: "Hook=" + req.hook },
          diagnostics: [{ level: "info", message: "ok" }],
          blockSettle: false
        }));
      });
    `;
    writeFileSync(scriptA, validScript, "utf8");
    writeFileSync(scriptB, `${validScript}\n// different file\n`, "utf8");
    symlinkSync(scriptA, linkPath);

    const adapter: AdapterConfig = {
      id: "sample-adapter",
      scriptPath: linkPath,
      command: [process.execPath, linkPath],
      hooks: ["status", "prompt", "verify"],
      timeoutMs: 5000,
      enabled: true,
      sourceLayer: "project",
      requiresTrust: true,
    };

    const req = { protocolVersion: "1" as const, hook: "prompt" as const, cwd: repo, sessionId: "s1", mode: "tui" };

    // 1. Untrusted -> blocked
    const untrustedRes = await runWorkflowAdapter(teaHome, adapter, req);
    expect(untrustedRes.status).toBe("untrusted");
    expect(untrustedRes.trustCheck?.displaySummary).toContain("sha256");

    // 2. Approve and run -> ok
    const computed = computeAdapterTrustTarget(adapter, repo);
    expect("error" in computed).toBe(false);
    if ("error" in computed) return;
    await approveTrust(teaHome, computed);

    const okRes = await runWorkflowAdapter(teaHome, adapter, req);
    expect(okRes.status).toBe("ok");
    expect(okRes.response?.statusText).toBe("phase=active");
    expect(okRes.response?.promptSection?.name).toBe("workflow_hint");
    expect(okRes.response?.promptSection?.content).toBe("Hook=prompt");

    // 3. 1-byte modification -> hash_drift (fail-closed)
    writeFileSync(scriptA, `${validScript} `, "utf8");
    const driftRes = await runWorkflowAdapter(teaHome, adapter, req);
    expect(driftRes.status).toBe("hash_drift");

    // 4. Symlink repointed to scriptB -> untrusted/hash_drift (fail-closed)
    unlinkSync(linkPath);
    symlinkSync(scriptB, linkPath);
    const swapRes = await runWorkflowAdapter(teaHome, adapter, req);
    expect(["untrusted", "hash_drift"]).toContain(swapRes.status);

    // 5. Corrupt trust ledger JSON -> ledger_corrupt (fail-closed)
    writeFileSync(join(teaHome, "trust-ledger.json"), "{broken json", "utf8");
    const corruptRes = await runWorkflowAdapter(teaHome, adapter, req);
    expect(corruptRes.status).toBe("ledger_corrupt");
  });

  it("tracks and verifies repo-declared custom gates and supports list/revoke", async () => {
    const teaHome = makeTempDir("tea-gate-trust-home-");
    const repo = makeTempDir("tea-gate-trust-repo-");
    const gateScript = join(repo, "custom-gate.mjs");
    writeFileSync(gateScript, "process.exit(0);\n", "utf8");

    const gate: GateConfig = {
      id: "repo-gate",
      command: [process.execPath, "./custom-gate.mjs"],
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

    // Modifying gate argv causes drift
    const alteredTarget = computeGateTrustTarget({ ...gate, command: [process.execPath, "./custom-gate.mjs", "--extra"] }, repo);
    expect("error" in alteredTarget).toBe(false);
    if (!("error" in alteredTarget)) {
      expect(verifyTrust(teaHome, alteredTarget).status).toBe("hash_drift");
    }

    const revoked = await revokeTrust(teaHome, verifyTrust(teaHome, target).targetKey);
    expect(revoked).toBe(true);
    expect(verifyTrust(teaHome, target).status).toBe("untrusted");
  });

  it("rejects invalid promptSection names like preamble and enforces timeout", async () => {
    const teaHome = makeTempDir("tea-bad-adapter-home-");
    const repo = makeTempDir("tea-bad-adapter-repo-");
    const badSectionScript = join(repo, "bad-section.mjs");
    writeFileSync(
      badSectionScript,
      `process.stdout.write(JSON.stringify({ ok: true, promptSection: { name: "preamble", content: "hijack" } }));`,
      "utf8",
    );
    const adapter: AdapterConfig = {
      id: "bad-sec",
      scriptPath: badSectionScript,
      command: [process.execPath, badSectionScript],
      hooks: ["prompt"],
      timeoutMs: 3000,
      enabled: true,
      sourceLayer: "project",
      requiresTrust: true,
    };
    const t = computeAdapterTrustTarget(adapter, repo);
    if (!("error" in t)) await approveTrust(teaHome, t);

    const res = await runWorkflowAdapter(teaHome, adapter, {
      protocolVersion: "1",
      hook: "prompt",
      cwd: repo,
      sessionId: "s1",
      mode: "tui",
    });
    expect(res.status).toBe("error");

    const slowScript = join(repo, "slow-adapter.mjs");
    writeFileSync(slowScript, "setTimeout(() => {}, 5000);\n", "utf8");
    const slowAdapter: AdapterConfig = {
      id: "slow-adapter",
      scriptPath: slowScript,
      command: [process.execPath, slowScript],
      hooks: ["status"],
      timeoutMs: 150,
      enabled: true,
      sourceLayer: "project",
      requiresTrust: true,
    };
    const slowTarget = computeAdapterTrustTarget(slowAdapter, repo);
    if (!("error" in slowTarget)) await approveTrust(teaHome, slowTarget);
    const slowRes = await runWorkflowAdapter(teaHome, slowAdapter, {
      protocolVersion: "1",
      hook: "status",
      cwd: repo,
      sessionId: "s1",
      mode: "tui",
    });
    expect(slowRes.status).toBe("timeout");
  });
});
