import { describe, expect, it } from "vitest";
import {
  GateBypassManager,
  applyDefaultBashTimeout,
  detectGitWriteSubcommand,
  evaluateToolCallGuardrail,
  evaluateWorkflowStateGuard,
  hasTeaGuardConfig,
  isShellMutatingCommand,
  isVerifiedTwlRunStatePath,
  matchesProtectedPath,
  redactHighConfidenceSecrets,
  resolveGateExecutionCwd,
  resolveGateProjectRoot,
  scanHighConfidenceSecrets,
  verifyGateTrust,
} from "../../src/index.js";

describe("S4 guardrails, gate-engine, and workflow run-guard public facade characterization", () => {
  it("preserves root package exports for secret scanning/redaction across all 5 rule classes", () => {
    const ghToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const awsKey = ["AKIA", "0123456789ABCDEF"].join("");
    const openaiKey = ["sk-proj-", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("");
    const slackToken = ["xoxb-", "1234567890-abcdef"].join("");
    const pemKey = [
      ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7test",
      ["-----END", "PRIVATE KEY-----"].join(" "),
    ].join("\n");

    const sample = `${pemKey}\n${awsKey}\n${ghToken}\n${openaiKey}\n${slackToken}`;
    const hits = scanHighConfidenceSecrets(sample);
    expect(hits).toEqual([
      "secret/pem-private-key",
      "secret/aws-access-key",
      "secret/github-token",
      "secret/openai-anthropic-key",
      "secret/slack-token",
    ]);

    const redacted = redactHighConfidenceSecrets(sample);
    expect(redacted.matchedRuleIds).toEqual(hits);
    expect(redacted.text).not.toContain(awsKey);
    expect(redacted.text).not.toContain(ghToken);
    expect(redacted.text).not.toContain(openaiKey);
    expect(redacted.text).not.toContain(slackToken);
    expect(redacted.text).not.toContain("MIIEvQIBADANBgkqhkiG9w0");
    expect(redacted.text).toContain("[REDACTED:secret/github-token]");
  });

  it("preserves root package exports for guardrails, workflow run-guard, and gate-engine helpers", () => {
    expect(typeof resolveGateProjectRoot).toBe("function");
    expect(typeof resolveGateExecutionCwd).toBe("function");
    expect(typeof verifyGateTrust).toBe("function");
    expect(hasTeaGuardConfig(process.cwd())).toBe(true);
    expect(matchesProtectedPath(".env", { glob: ".env", reason: "secrets", sourceLayer: "default" })).toBe(true);
    expect(isShellMutatingCommand("git status")).toBe(false);
    expect(isShellMutatingCommand("rm -rf tmp")).toBe(true);
    expect(detectGitWriteSubcommand("git commit -m test")).toEqual({
      isGitWrite: true,
      isGitCommit: true,
      subcommand: "commit",
    });

    const bashInput: Record<string, unknown> = { command: "echo hi" };
    applyDefaultBashTimeout("bash", bashInput, {});
    expect(bashInput.timeout).toBe(120);

    const wfDecision = evaluateWorkflowStateGuard(
      { toolName: "write", input: { path: ".tea-workflow/runs/r1/run.json" }, cwd: process.cwd() },
      [],
    );
    expect(wfDecision?.action).toBe("block");
    expect(isVerifiedTwlRunStatePath("/nonexistent/run.json")).toBe(false);

    const guardrailBlock = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: ".tea-workflow/runs/r1/run.json", content: "x" }, cwd: process.cwd() },
      { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(guardrailBlock.action).toBe("block");
  });

  it("locks GateBypassManager single-use scope matching and fail-closed audit refusal", () => {
    const mgr = new GateBypassManager();
    expect(() => mgr.issueOnce("   ")).toThrow(/non-empty reason/i);

    mgr.issueOnce("urgent hotfix", "pre_commit");
    expect(mgr.getActive()?.triggerScope).toBe("pre_commit");

    // Non-matching trigger must not consume token
    const mismatch = mgr.tryConsume("before_settle", ["g1"], () => {});
    expect(mismatch.bypassed).toBe(false);
    expect(mgr.getActive()).not.toBeNull();

    // Audit failure must refuse bypass and clear active token fail-closed
    const failedAudit = mgr.tryConsume("pre_commit", ["g1"], () => {
      throw new Error("disk full");
    });
    expect(failedAudit.bypassed).toBe(false);
    expect(failedAudit.error).toContain("disk full");
    expect(mgr.getActive()).toBeNull();

    // Valid matching consume records audit and clears token
    const records: unknown[] = [];
    mgr.issueOnce("verified override", "any");
    const ok = mgr.tryConsume("before_settle", ["g1"], (rec) => records.push(rec));
    expect(ok.bypassed).toBe(true);
    expect(records).toHaveLength(1);
    expect(mgr.getActive()).toBeNull();
  });
});
