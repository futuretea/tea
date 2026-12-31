import { describe, expect, it } from "vitest";
import type { GuardrailsConfig } from "../../src/core/config-schema.js";
import {
  extractLensRenameTargetFile,
  isLensCliMutatingHead,
  isLensCliReadonlyBlockedHead,
  isMutatingLensToolCall,
} from "../../src/core/guard/shell/tea-lens-guard.js";
import { evaluateToolCallGuardrail, isShellMutatingCommand } from "../../src/core/guardrails.js";

const BASE_GUARDRAILS: GuardrailsConfig = {
  readonly: false,
  gitWriteAuth: false,
  secretDrop: false,
  protectedPaths: [{ glob: "secrets/**", reason: "Protected secrets directory", sourceLayer: "shared" }],
  prefixRules: [],
};

describe("tea-lens-guard shell & tool guardrails", () => {
  it("allows read-only tea-lens and tea lens CLI commands in readonly mode", () => {
    const allowedCommands = [
      "tea-lens outline src/ --exported --format agent",
      "tea-lens inspect src/app.ts::AuthService.login",
      "tea-lens impact src/app.ts::AuthService --json",
      "tea-lens check src/app.ts --delta --quiet-when-clean",
      "tea-lens rename src/app.ts::oldFn newFn",
      "tea-lens doctor --json",
      "tea-lens daemon status",
      "tea-lens daemon logs --lines 40",
      "tea-lens daemon endpoint --json",
      "tea lens outline src/",
      "tea --agent-dir /tmp/a lens rename src/app.ts::oldFn newFn",
      "tea-lens --root /tmp/ws --format json check src/app.ts --delta",
      "tea-lens --allow-workspace-bins doctor",
      "tea lens --allow-workspace-bins outline src/",
      "tea-lens rename --help",
    ];

    for (const cmd of allowedCommands) {
      expect(isShellMutatingCommand(cmd), `expected non-mutating: ${cmd}`).toBe(false);
      const decision = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: cmd }, cwd: "/repo" },
        BASE_GUARDRAILS,
        { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
      );
      expect(decision.action, `expected readonly allow: ${cmd}`).toBe("allow");
    }
  });

  it("blocks mutating or state-changing tea-lens CLI commands and marks rename --apply as mutating", () => {
    const mutatingCommands = [
      "tea-lens rename src/app.ts::oldFn newFn --apply",
      "tea-lens --allow-workspace-bins rename src/app.ts::oldFn newFn --apply",
      "tea lens rename src/app.ts::oldFn newFn --apply --force",
      "tea-lens --unknown-flag outline src/",
    ];
    for (const cmd of mutatingCommands) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
      const decision = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: cmd }, cwd: "/repo" },
        BASE_GUARDRAILS,
        { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
      );
      expect(decision.action, `expected readonly block: ${cmd}`).toBe("block");
    }

    const readonlyOnlyBlocked = [
      "tea-lens daemon stop",
      "tea-lens --allow-workspace-bins daemon stop",
      "tea-lens daemon reload --all",
      "tea-lens daemon warm",
      "tea-lens check --reset-baseline --session s1",
      "tea lens daemon stop",
    ];
    for (const cmd of readonlyOnlyBlocked) {
      expect(isShellMutatingCommand(cmd), `expected non-workspace-mutating: ${cmd}`).toBe(false);
      const decision = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: cmd }, cwd: "/repo" },
        BASE_GUARDRAILS,
        { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
      );
      expect(decision.action, `expected readonly block: ${cmd}`).toBe("block");
    }
  });

  it("gates native lens tool rename apply=true under /readonly, /plan, and protectedPaths while allowing dry-run and reads", () => {
    expect(isMutatingLensToolCall("lens", { action: "rename", apply: true })).toBe(true);
    expect(isMutatingLensToolCall("lens", { action: "rename", apply: false })).toBe(false);
    expect(isMutatingLensToolCall("lens", { action: "impact", apply: true })).toBe(false);
    expect(extractLensRenameTargetFile({ target: "secrets/keys.ts:42::API_KEY" })).toBe("secrets/keys.ts");
    expect(extractLensRenameTargetFile({ target: "BareSymbol" })).toBe("");

    // Read-only lens queries & rename dry-run pass in /readonly and /plan.
    for (const input of [
      { action: "outline", path: "src" },
      { action: "inspect", target: "src/a.ts::foo" },
      { action: "rename", target: "src/a.ts::foo", new_name: "bar", apply: false },
    ]) {
      const ro = evaluateToolCallGuardrail(
        { toolName: "lens", input, cwd: "/repo" },
        BASE_GUARDRAILS,
        { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
      );
      expect(ro.action).toBe("allow");
      const plan = evaluateToolCallGuardrail(
        { toolName: "lens", input, cwd: "/repo" },
        BASE_GUARDRAILS,
        {
          readonlyModeEnabled: false,
          gitWriteAuthorizedOnce: false,
          planMode: { active: true, allowPlanFileWrite: true, allowedPlanFilePath: "/tmp/plan.md" },
        },
      );
      expect(plan.action).toBe("allow");
    }

    // Mutating lens rename (apply=true) is blocked in /readonly, /plan, and protectedPaths.
    const roBlock = evaluateToolCallGuardrail(
      { toolName: "lens", input: { action: "rename", target: "src/a.ts::foo", new_name: "bar", apply: true }, cwd: "/repo" },
      BASE_GUARDRAILS,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
    );
    expect(roBlock.action).toBe("block");
    if (roBlock.action === "block") expect(roBlock.ruleId).toBe("guard-readonly");

    const planBlock = evaluateToolCallGuardrail(
      { toolName: "lens", input: { action: "rename", target: "src/a.ts::foo", new_name: "bar", apply: true }, cwd: "/repo" },
      BASE_GUARDRAILS,
      {
        readonlyModeEnabled: false,
        gitWriteAuthorizedOnce: false,
        planMode: { active: true, allowPlanFileWrite: true, allowedPlanFilePath: "/tmp/plan.md" },
      },
    );
    expect(planBlock.action).toBe("block");
    if (planBlock.action === "block") expect(planBlock.ruleId).toBe("guard-plan-readonly");

    const protBlock = evaluateToolCallGuardrail(
      { toolName: "lens", input: { action: "rename", target: "secrets/keys.ts:10::KEY", new_name: "TOKEN", apply: true }, cwd: "/repo" },
      BASE_GUARDRAILS,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(protBlock.action).toBe("block");
    if (protBlock.action === "block") expect(protBlock.ruleId).toBe("guard-protected-paths");
    // Mutating tea-lens shell commands are blocked when protectedPaths are configured (even for unprotected target symbols)
    // while ordinary redirections to unprotected paths remain allowed.
    for (const allowedCmd of ["echo ok > src/out.txt", "tea-lens outline src/ > /tmp/out.txt"]) {
      const allowed = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: allowedCmd }, cwd: "/repo" },
        BASE_GUARDRAILS,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
      );
      expect(allowed.action, `expected allow for unprotected redir: ${allowedCmd}`).toBe("allow");
    }
    const protRedir = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "echo ok > secrets/a.env" }, cwd: "/repo" },
      BASE_GUARDRAILS,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(protRedir.action).toBe("block");
    if (protRedir.action === "block") expect(protRedir.ruleId).toBe("guard-protected-paths");

    const protShell = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "tea-lens rename src/app.ts::SHARED NEW_SHARED --apply" }, cwd: "/repo" },
      BASE_GUARDRAILS,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(protShell.action).toBe("block");
    if (protShell.action === "block") expect(protShell.ruleId).toBe("guard-protected-paths");

    const synthToken = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
    const secretShell = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: `tea-lens rename src/app.ts::foo ${synthToken} --apply` }, cwd: "/repo" },
      { ...BASE_GUARDRAILS, protectedPaths: [], secretDrop: true },
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(secretShell.action).toBe("block");
    if (secretShell.action === "block") expect(secretShell.ruleId).toBe("guard-secret-drop");
  });

  it("handles direct helper edge cases cleanly", () => {
    expect(isLensCliMutatingHead({ bin: "git", args: ["status"] })).toBe(false);
    expect(isLensCliReadonlyBlockedHead({ bin: "tea-lens", args: ["unknown-cmd"] })).toBe(true);
    expect(isLensCliReadonlyBlockedHead({ bin: "tea-lens", args: ["daemon"] })).toBe(true);
  });
});
