import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { GuardrailsConfig } from "../../src/core/config-schema.js";
import { isMcpCliReadonlyBlockedHead } from "../../src/core/guard/shell/tea-mcp-guard.js";
import { evaluateToolCallGuardrail, isShellMutatingCommand } from "../../src/core/guardrails.js";
import {
  buildMcpReadonlyConfirmMessage,
  resolveMcpReadonlyPrompt,
} from "../../src/extensions/guard/mcp-readonly-prompt.js";
import { resolveToolCallAuthAndPrefixPrompt } from "../../src/extensions/guard/prefix-rule-prompt.js";
import { GateBypassManager } from "../../src/core/gate-engine.js";
import type { TeaInteractionBridge } from "../../src/extensions/session/interaction-bridge.js";

const DEFAULT_GUARDRAILS: GuardrailsConfig = {
  readonly: false,
  gitWriteAuth: false,
  secretDrop: true,
  protectedPaths: [],
};

const BASE_STATE = {
  readonlyModeEnabled: true,
  gitWriteAuthorizedOnce: false,
};

describe("MCP read-only guardrails (mcp__* annotations & tea-mcp/tea mcp shell seatbelt)", () => {
  it("enforces readOnlyHint and destructiveHint policy on mcp__* tools across /readonly, /plan, /btw-readonly, and subagent", () => {
    // 1. readOnlyHint === true (and not destructive) -> allowed
    expect(
      evaluateToolCallGuardrail(
        { toolName: "mcp__github__list_issues", input: {}, toolAnnotations: { readOnlyHint: true } },
        DEFAULT_GUARDRAILS,
        BASE_STATE,
      ),
    ).toEqual({ action: "allow" });

    // 2. readOnlyHint === false -> hard block (not promptable)
    const hardBlock = evaluateToolCallGuardrail(
      { toolName: "mcp__github__create_issue", input: {}, toolAnnotations: { readOnlyHint: false } },
      DEFAULT_GUARDRAILS,
      BASE_STATE,
    );
    expect(hardBlock.action).toBe("block");
    if (hardBlock.action === "block") {
      expect(hardBlock.ruleId).toBe("guard-readonly");
      expect(hardBlock.mcpReadonlyPrompt).toBeUndefined();
    }

    // 3. destructiveHint === true (even with readOnlyHint: true!) -> promptable block
    const destructive = evaluateToolCallGuardrail(
      {
        toolName: "mcp__db__drop_table",
        input: { table: "users" },
        toolAnnotations: { readOnlyHint: true, destructiveHint: true },
      },
      DEFAULT_GUARDRAILS,
      BASE_STATE,
    );
    expect(destructive.action).toBe("block");
    if (destructive.action === "block") {
      expect(destructive.ruleId).toBe("guard-mcp-readonly-prompt");
      expect(destructive.mcpReadonlyPrompt?.reasonKind).toBe("destructive");
    }

    // 4. Unannotated mcp__* -> promptable block in /readonly and /plan
    const unannotatedReadonly = evaluateToolCallGuardrail(
      { toolName: "mcp__custom__mystery", input: { q: "x" } },
      DEFAULT_GUARDRAILS,
      BASE_STATE,
    );
    expect(unannotatedReadonly.action).toBe("block");
    if (unannotatedReadonly.action === "block") {
      expect(unannotatedReadonly.ruleId).toBe("guard-mcp-readonly-prompt");
      expect(unannotatedReadonly.mcpReadonlyPrompt?.reasonKind).toBe("unannotated");
      expect(unannotatedReadonly.mcpReadonlyPrompt?.mode).toBe("readonly");
    }

    const unannotatedPlan = evaluateToolCallGuardrail(
      { toolName: "mcp__custom__mystery", input: {} },
      DEFAULT_GUARDRAILS,
      {
        readonlyModeEnabled: false,
        gitWriteAuthorizedOnce: false,
        planMode: { active: true, allowPlanFileWrite: true, allowedPlanFilePath: "/tmp/p/plan.md" },
      },
    );
    expect(unannotatedPlan.action).toBe("block");
    if (unannotatedPlan.action === "block") {
      expect(unannotatedPlan.ruleId).toBe("guard-mcp-readonly-prompt");
      expect(unannotatedPlan.mcpReadonlyPrompt?.mode).toBe("plan");
    }

    // 5. Subagent & /btw-readonly fail-closed with source-specific guidance
    const subagentBlock = evaluateToolCallGuardrail(
      { toolName: "mcp__custom__mystery", input: {} },
      DEFAULT_GUARDRAILS,
      { ...BASE_STATE, readonlySource: "subagent" },
    );
    expect(subagentBlock.action).toBe("block");
    if (subagentBlock.action === "block") {
      expect(subagentBlock.reason).toContain("read-only subagent");
    }

    const btwBlock = evaluateToolCallGuardrail(
      { toolName: "mcp__custom__mystery", input: {} },
      DEFAULT_GUARDRAILS,
      { ...BASE_STATE, readonlySource: "btw-readonly" },
    );
    expect(btwBlock.action).toBe("block");
    if (btwBlock.action === "block") {
      expect(btwBlock.reason).toContain("/btw side session");
    }

    // 6. Non-mcp__* unannotated tools remain unaffected
    expect(
      evaluateToolCallGuardrail({ toolName: "codemode", input: {} }, DEFAULT_GUARDRAILS, BASE_STATE),
    ).toEqual({ action: "allow" });
    expect(
      evaluateToolCallGuardrail({ toolName: "tool_search", input: {} }, DEFAULT_GUARDRAILS, BASE_STATE),
    ).toEqual({ action: "allow" });
  });

  it("redacts secrets BEFORE truncation in MCP readonly confirm preview and races TUI + interactionBridge", async () => {
    const secret = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234567890ABCDEFGHIJ"].join("-");
    const msg = buildMcpReadonlyConfirmMessage(
      "mcp__demo__run",
      { padding: "a".repeat(380), token: secret },
      { toolName: "mcp__demo__run", mode: "readonly", reasonKind: "unannotated" },
    );
    expect(msg).not.toContain(secret);
    expect(msg).not.toContain("sk-proj-");

    // Non-interactive fail-closed (no terminate: true)
    const noUiCtx = { hasUI: false, ui: {} } as unknown as ExtensionContext;
    const denied = await resolveMcpReadonlyPrompt({
      toolName: "mcp__demo__run",
      input: {},
      reason: "blocked",
      meta: { toolName: "mcp__demo__run", mode: "readonly", reasonKind: "unannotated" },
      ctx: noUiCtx,
    });
    expect(denied.approved).toBe(false);
    expect(denied.blocked).toEqual({ block: true, reason: "blocked" });

    // Interactive bridge external approval
    const requestConfirm = vi.fn().mockResolvedValue({ source: "external", response: { kind: "approved" } });
    const bridge = { requestConfirm } as unknown as TeaInteractionBridge;
    const decision = evaluateToolCallGuardrail(
      { toolName: "mcp__demo__run", input: { k: "v" } },
      DEFAULT_GUARDRAILS,
      BASE_STATE,
    );
    const res = await resolveToolCallAuthAndPrefixPrompt({
      event: { toolName: "mcp__demo__run", input: { k: "v" } },
      decision,
      prefixRules: [],
      state: { gitWriteAuthorizedOnce: false, pendingBlockedCommit: null, bypassManager: new GateBypassManager() },
      ctx: noUiCtx,
      interactionBridge: bridge,
    });
    expect(res.blocked).toBeUndefined();
    expect(requestConfirm).toHaveBeenCalledWith(expect.objectContaining({ category: "mcp-readonly-prompt" }));
  });

  it("classifies tea-mcp and tea mcp shell invocations fail-closed in read-only modes without triggering isShellMutatingCommand", () => {
    // Allowed read-only CLI forms
    const allowedCmds = [
      "tea-mcp --json",
      "tea-mcp -s demo tool list",
      "tea-mcp --color never grep foo",
      "tea-mcp grep --tools search",
      "tea-mcp grep -E pattern --json",
      "tea-mcp grep -m 5 pattern",
      "tea-mcp help --skill",
      "tea-mcp grep search --json",
      "tea-mcp tool list -s demo --json",
      "tea-mcp tool get -s demo search_docs --json",
      "tea-mcp session list --json",
      "tea-mcp session show demo --json",
      "tea-mcp session ping demo",
      "tea-mcp session logs demo -n 20",
      "tea-mcp resource list -s demo",
      "tea-mcp resource templates -s demo",
      "tea-mcp resource read -s demo file:///a.txt",
      "tea-mcp resource complete -s demo file:///a",
      "tea-mcp prompt list -s demo",
      "tea-mcp prompt get -s demo p1",
      "tea-mcp auth list",
      "tea-mcp auth status https://mcp.example",
      "tea-mcp auth provider list --json",
      "tea-mcp auth provider ls",
      "tea-mcp auth provider show obot --json",
      "tea-mcp auth provider --help",
      "tea mcp auth provider list --json",
      "tea mcp auth provider show obot --json",
      "tea-mcp registry list --json",
      "tea-mcp registry ls",
      "tea-mcp registry search github --registry obot --json",
      "tea-mcp registry show io.obot/github --registry obot --json",
      "tea mcp list --json",
      "tea mcp --help",
      "tea mcp grep query",
      "tea mcp registry search --json",
      "/usr/local/bin/tea-mcp tool list -s demo",
    ];
    for (const cmd of allowedCmds) {
      const dec = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: cmd } },
        DEFAULT_GUARDRAILS,
        BASE_STATE,
      );
      expect(dec, `expected allowed in readonly: ${cmd}`).toEqual({ action: "allow" });
    }

    // Blocked mutating / stateful / unknown CLI forms in readonly & plan modes
    const blockedCmds = [
      "tea-mcp tool call -s demo search q:=1",
      "tea mcp tool call -s demo search q:=1",
      "tea-mcp session connect https://mcp.example --name d",
      "tea-mcp session ensure --from-stdin --json",
      "tea-mcp session attach demo --stdio",
      "tea-mcp session close demo",
      "tea-mcp session restart demo",
      "tea-mcp session log-level demo debug",
      "tea-mcp resource subscribe -s demo file:///a ./a",
      "tea-mcp resource unsubscribe -s demo file:///a",
      "tea-mcp resource read -s demo file:///a -o ./out.txt",
      "tea-mcp resource read -s demo file:///a --output=./out.txt",
      "tea-mcp resource read -s demo file:///a -vo ./out.txt",
      "tea-mcp --fields list tool call -s prod delete_db",
      "tea-mcp tool --fields list call -s prod delete_db",
      "tea-mcp -s grep tool call -s prod delete_db",
      "tea-mcp --session help session close prod",
      "tea-mcp --unknown-flag list tool call -s prod delete_db",
      "tea-mcp auth login https://mcp.example",
      "tea-mcp auth logout https://mcp.example",
      "tea-mcp auth provider add obot --command tea-mcp-cred-obot",
      "tea-mcp auth provider remove obot",
      "tea-mcp auth provider rm obot",
      "tea-mcp auth provider",
      "tea-mcp auth provider unknown-action",
      "tea mcp auth provider add obot --command tea-mcp-cred-obot",
      "tea mcp auth provider remove obot",
      "tea-mcp registry add obot https://obot.example.com",
      "tea-mcp registry remove obot",
      "tea-mcp registry search --json -o ./dump.json",
      "tea mcp registry add obot https://obot.example.com",
      "tea mcp registry remove obot",
      "tea mcp add demo --url https://mcp.example",
      "tea mcp remove demo",
      "tea mcp login demo",
      "tea mcp logout demo",
      "tea-mcp clean --all --yes",
      'bash -c "tea-mcp tool call -s demo run"',
      "tea-mcp unknown-future-subcommand",
    ];
    for (const cmd of blockedCmds) {
      const roDec = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: cmd } },
        DEFAULT_GUARDRAILS,
        BASE_STATE,
      );
      expect(roDec.action, `expected blocked in readonly: ${cmd}`).toBe("block");

      const planDec = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: cmd } },
        DEFAULT_GUARDRAILS,
        {
          readonlyModeEnabled: false,
          gitWriteAuthorizedOnce: false,
          planMode: { active: true, allowPlanFileWrite: true, allowedPlanFilePath: "/tmp/p/plan.md" },
        },
      );
      expect(planDec.action, `expected blocked in plan: ${cmd}`).toBe("block");
    }

    // Normal writable mode: tea-mcp tool call does NOT count as local workspace mutation for before_settle
    expect(isShellMutatingCommand("tea-mcp tool call -s demo search q:=1")).toBe(false);
    expect(isShellMutatingCommand("tea mcp tool call -s demo search q:=1")).toBe(false);
    expect(isMcpCliReadonlyBlockedHead({ bin: "tea-mcp", args: ["tool", "call", "-s", "demo", "x"] })).toBe(true);
  });
});
