import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { clearEffectiveConfigCache } from "../../src/core/config/config-cache.js";
import { cleanupSpilledOutputs } from "../../src/core/guard/output-truncation.js";
import { getTrustStorePath } from "../../src/core/trust-ledger.js";
import { formatParallelSubagentOutput } from "../../src/core/subagent-parallel.js";
import { recordSubagentUsage, toPiUsageRecord } from "../../src/core/subagent/usage-bridge.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { registerMountsExtension } from "../../src/extensions/mounts-ext.js";
import { registerCompactToolsExtension } from "../../src/extensions/compact-tools-ext.js";
import { registerTuiFooterExtension } from "../../src/extensions/tui-footer-ext.js";
import { registerPromptEditorExtension } from "../../src/extensions/prompt-editor-ext.js";
import { registerStartupHeaderExtension } from "../../src/extensions/startup-header-ext.js";
import { registerWorkingStatusExtension, TURN_TIMING_ENTRY_TYPE } from "../../src/extensions/working-status-ext.js";
import { readSessionSubagentOverrides } from "../../src/extensions/subagent/subagent-overrides.js";
import { formatSubagentOutput } from "../../src/extensions/subagent/subagent-ui.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupSpilledOutputs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 1 runtime hardening self-check", () => {
  it("scopes custom extension state to active session branch and resyncs on session_tree", async () => {
    const teaHome = makeTempDir("tea-b1-branch-home-");
    const repo = makeTempDir("tea-b1-branch-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const statuses = new Map<string, string | undefined>();
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      registerTool() {},
      registerToolRenderer() {},
      registerEntryRenderer() {},
      registerMarkdownTransformer() {},
      appendEntry() {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    registerGuardGateExtension(pi, env);
    registerCompactToolsExtension(pi);
    registerTuiFooterExtension(pi, env);

    // Branch A has readonly=false; Branch B (in full getEntries tree) has readonly=true and overrides
    const allEntries = [
      { type: "custom", customType: "tea-readonly-mode", data: { enabled: false } },
      { type: "custom", customType: "tea-readonly-mode", data: { enabled: true } },
      { type: "custom", customType: "tea-subagent-overrides", data: { defaultModel: "openai/branch-b" } },
    ];
    let activeBranch: unknown[] = [allEntries[0]];

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      ui: {
        setStatus: (k: string, v: string | undefined) => statuses.set(k, v),
        notify: () => {},
        confirm: async () => false,
        setWorkingMessage: () => {},
      },
      sessionManager: {
        getEntries: () => allEntries,
        getBranch: () => activeBranch,
        getSessionId: () => "sess-1",
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    expect(statuses.get("tea-readonly")).toBeUndefined();
    expect(readSessionSubagentOverrides(ctx).defaultModel).toBeUndefined();

    // Switching branch via session_tree picks up Branch B state immediately
    activeBranch = allEntries;
    for (const h of handlers.get("session_tree") ?? []) await h({}, ctx);
    expect(statuses.get("tea-readonly")).toBe("[READONLY]");
    expect(readSessionSubagentOverrides(ctx).defaultModel).toBe("openai/branch-b");
  });

  it("guards terminal-only TUI components with ctx.mode === 'tui' so RPC mode does not mount them", async () => {
    const teaHome = makeTempDir("tea-b1-rpc-home-");
    const repo = makeTempDir("tea-b1-rpc-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
    } as unknown as ExtensionAPI;

    registerTuiFooterExtension(pi, env);
    registerPromptEditorExtension(pi);
    registerStartupHeaderExtension(pi, env);

    let mountedCount = 0;
    const rpcCtx = {
      cwd: repo,
      hasUI: true,
      mode: "rpc",
      ui: {
        setFooter: () => { mountedCount += 1; },
        setEditorComponent: () => { mountedCount += 1; },
        setHeader: () => { mountedCount += 1; },
      },
      sessionManager: {
        getBranch: () => [],
        getEntries: () => [],
        getSessionId: () => "rpc-1",
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, rpcCtx);
    expect(mountedCount).toBe(0);
  });

  it("retains pending workspace mutation across an aborted turn and enforces before_settle on next completion", async () => {
    const teaHome = makeTempDir("tea-b1-abort-home-");
    const repo = makeTempDir("tea-b1-abort-repo-");
    const failScript = join(repo, "fail.mjs");
    writeFileSync(failScript, `process.stdout.write("GATE_STILL_REQUIRED"); process.exit(1);\n`, "utf8");
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        gates: [
          {
            id: "settle-gate",
            command: [process.execPath, failScript],
            triggers: ["before_settle"],
            timeoutMs: 3000,
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
      "utf8",
    );

    const env = { ...process.env, TEA_HOME: teaHome };
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const workingMessages: Array<string | undefined> = [];
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      appendEntry() {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    registerGuardGateExtension(pi, env);
    const ctx = {
      cwd: repo,
      hasUI: false,
      mode: "print",
      ui: {
        setStatus: () => {},
        notify: () => {},
        confirm: async () => false,
        setWorkingMessage: (msg?: string) => workingMessages.push(msg),
      },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    for (const h of handlers.get("before_agent_start") ?? []) await h({ systemPromptOptions: { sections: {} } }, ctx);
    for (const h of handlers.get("tool_result") ?? []) {
      await h({ toolCallId: "t1", toolName: "write", input: { path: "a.ts" }, isError: false }, ctx);
    }
    // Turn 1 aborts before settle (real Pi AgentSettledEvent shape: { aborted: true }) -> dirty mutation MUST remain tracked
    for (const h of handlers.get("agent_settled") ?? []) await h({ type: "agent_settled", aborted: true }, ctx);

    // Turn 2 makes no new edits and completes -> before_settle gate MUST still run
    for (const h of handlers.get("before_agent_start") ?? []) await h({ systemPromptOptions: { sections: {} } }, ctx);
    let settleResult: { continue?: boolean } | undefined;
    for (const h of handlers.get("agent_before_settle") ?? []) {
      settleResult = (await h({ outcome: "completed", entries: [] }, ctx)) as { continue?: boolean } | undefined;
    }
    expect(settleResult?.continue).toBe(true);
    expect(workingMessages).toContain("Running gate: settle-gate...");
    expect(workingMessages.at(-1)).toBeUndefined();

    // If user aborts during before_settle, no remediation custom_message should be returned
    const abortedAc = new AbortController();
    abortedAc.abort();
    const abortedCtx = { ...ctx, signal: abortedAc.signal } as unknown as ExtensionContext;
    let abortedSettleResult: unknown;
    for (const h of handlers.get("agent_before_settle") ?? []) {
      abortedSettleResult = await h({ outcome: "completed", entries: [] }, abortedCtx);
    }
    expect(abortedSettleResult).toBeUndefined();
  });

  it("isolates pi.appendUsage() errors so completed subagent runs are never disrupted", () => {
    expect(() =>
      recordSubagentUsage(
        {
          appendUsage() {
            throw new Error("disk full");
          },
        },
        { agent: "reviewer", model: "openai/gpt-5", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 } },
      ),
    ).not.toThrow();
  });

  it("converts subagent/BTW usage to Pi UsageRecord and truncates oversized subagent summaries head+tail", () => {
    const rec: UsageRecord | null = toPiUsageRecord({
      kind: "subagent",
      modelRef: "anthropic/claude-sonnet-4",
      usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: 0.012 },
      note: "@reviewer run-1",
    });
    expect(rec).not.toBeNull();
    expect(rec?.provider).toBe("anthropic");
    expect(rec?.model).toBe("claude-sonnet-4");
    expect(rec?.usage.totalTokens).toBe(180);
    expect(rec?.usage.cost.total).toBeCloseTo(0.012);

    const huge = `INTRO_LINE\n${"a".repeat(20_000)}\nFINAL_VERDICT_LINE`;
    const singleOut = formatSubagentOutput("subagent", {
      status: "completed",
      summary: huge,
      turnsUsed: 1,
      durationMs: 100,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
    });
    expect(singleOut).toContain("INTRO_LINE");
    expect(singleOut).toContain("FINAL_VERDICT_LINE");
    expect(singleOut).toContain("chars omitted");
    expect(singleOut.length).toBeLessThan(17_000);

    const parallelOut = formatParallelSubagentOutput({
      total: 1,
      completed: 1,
      failed: 0,
      maxConcurrency: 3,
      durationMs: 200,
      mutated: false,
      results: [
        {
          id: "t1",
          skippedSkills: [],
          result: {
            status: "completed",
            summary: huge,
            turnsUsed: 1,
            durationMs: 200,
            toolsAllowed: ["read"],
            capability: "readonly",
            loadedSkills: [],
            mutated: false,
          },
        },
      ],
    });
    expect(parallelOut).toContain("INTRO_LINE");
    expect(parallelOut).toContain("FINAL_VERDICT_LINE");
    expect(parallelOut).toContain("chars omitted");
    expect(parallelOut.length).toBeLessThan(7_000);
  });

  it("gates working-status-ext with isInteractiveTuiMode so RPC mode (hasUI=true) emits no turn timing or ticker", () => {
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const appended: Array<{ type: string; data: unknown }> = [];
    const workingMessages: Array<string | undefined> = [];
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry(type: string, data: unknown) {
        appended.push({ type, data });
      },
      registerEntryRenderer() {},
    } as unknown as ExtensionAPI;

    let clock = 1_000;
    registerWorkingStatusExtension(pi, () => clock);

    const rpcCtx = {
      cwd: "/tmp",
      hasUI: true,
      mode: "rpc",
      ui: {
        setWorkingMessage(msg: string | undefined) {
          workingMessages.push(msg);
        },
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("agent_start") ?? []) h({}, rpcCtx);
    clock += 2_000;
    for (const h of handlers.get("tool_execution_start") ?? []) h({ toolCallId: "t1", toolName: "read", args: { path: "a.ts" } }, rpcCtx);
    clock += 500;
    for (const h of handlers.get("agent_end") ?? []) h({ messages: [{ role: "assistant", stopReason: "stop" }] }, rpcCtx);

    expect(workingMessages).toEqual([]);
    expect(appended.filter((e) => e.type === TURN_TIMING_ENTRY_TYPE)).toEqual([]);

    // Interactive TUI mode suppresses parent codemode label while nested children run and counts only top-level tool calls
    const tuiMessages: Array<string | undefined> = [];
    const tuiCtx = {
      cwd: "/tmp",
      hasUI: true,
      mode: "tui",
      ui: {
        setWorkingMessage(msg: string | undefined) {
          tuiMessages.push(msg);
        },
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("agent_start") ?? []) h({}, tuiCtx);
    for (const h of handlers.get("tool_execution_start") ?? []) h({ toolCallId: "cm1", toolName: "codemode", args: { code: "return 1;" } }, tuiCtx);
    expect(tuiMessages.at(-1)).toBe("Running codemode");
    for (const h of handlers.get("tool_execution_start") ?? []) {
      h({ toolCallId: "cm1/1", parentToolCallId: "cm1", toolName: "read", args: { path: "a.ts" } }, tuiCtx);
    }
    expect(tuiMessages.at(-1)).toBe("Reading a.ts");
    for (const h of handlers.get("tool_execution_start") ?? []) {
      h({ toolCallId: "cm1/2", parentToolCallId: "cm1", toolName: "grep", args: { pattern: "foo" } }, tuiCtx);
    }
    expect(tuiMessages.at(-1)).toBe("Searching /foo/ (+1)");
    for (const h of handlers.get("tool_execution_end") ?? []) h({ toolCallId: "cm1/1", parentToolCallId: "cm1", toolName: "read" }, tuiCtx);
    for (const h of handlers.get("tool_execution_end") ?? []) h({ toolCallId: "cm1/2", parentToolCallId: "cm1", toolName: "grep" }, tuiCtx);
    expect(tuiMessages.at(-1)).toBe("Running codemode");
    for (const h of handlers.get("tool_execution_end") ?? []) h({ toolCallId: "cm1", toolName: "codemode" }, tuiCtx);
    for (const h of handlers.get("agent_end") ?? []) h({ messages: [{ role: "assistant", stopReason: "stop" }] }, tuiCtx);

    const timing = appended.filter((e) => e.type === TURN_TIMING_ENTRY_TYPE).at(-1)?.data as { toolCalls?: number } | undefined;
    expect(timing?.toolCalls).toBe(1);
  });

  it("propagates user_bash, background_task, and non-readonly MCP mutations to before_settle and sets terminate: true on hard security blocks", async () => {
    const teaHome = makeTempDir("tea-b1-guard-home-");
    const repo = makeTempDir("tea-b1-guard-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: {
          gitWriteAuth: true,
          protectedPaths: [{ glob: "**/.env", reason: "No env writes" }],
        },
        gates: [
          {
            id: "settle-fail-gate",
            command: [process.execPath, "-e", "console.error('gate failed'); process.exit(1)"],
            triggers: ["before_settle"],
            enabled: true,
            onMissing: "block",
            timeoutMs: 5000,
          },
        ],
      }),
    );

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const notifications: Array<{ msg: string; level: string }> = [];
    const customEntries: Array<{ type: string; customType: string; data: unknown }> = [];
    const env = { ...process.env, TEA_HOME: teaHome };
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      appendEntry(customType: string, data: unknown) {
        customEntries.push({ type: "custom", customType, data });
      },
      getAllTools() {
        return [
          { name: "mcp__github__create_issue", annotations: { readOnlyHint: false } },
          { name: "mcp__github__list_issues", annotations: { readOnlyHint: true } },
        ];
      },
    } as unknown as ExtensionAPI;

    registerGuardGateExtension(pi, env);
    const makeCtx = () =>
      ({
        cwd: repo,
        hasUI: false,
        mode: "print",
        sessionManager: {
          getBranch: () => customEntries,
          getEntries: () => customEntries,
        },
        ui: {
          notify(msg: string, level = "info") {
            notifications.push({ msg, level });
          },
          setStatus() {},
          setWorkingMessage() {},
        },
      }) as unknown as ExtensionContext;

    const emitToolCall = async (toolName: string, input: Record<string, unknown>, ctx: ExtensionContext) => {
      for (const h of handlers.get("tool_call") ?? []) {
        const res = await h({ toolName, input }, ctx);
        if (res) return res as { block?: boolean; terminate?: boolean; reason?: string };
      }
      return undefined;
    };
    const emitBeforeSettle = async (ctx: ExtensionContext) => {
      let last: unknown;
      for (const h of handlers.get("agent_before_settle") ?? []) {
        last = await h({ outcome: "completed", entries: [] }, ctx);
      }
      return last as { continue?: boolean } | undefined;
    };

    const ctx = makeCtx();
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);

    // 1. Hard security blocks return terminate: true; git-write-auth omits terminate
    const protectedRes = await emitToolCall("write", { path: ".env", content: "x" }, ctx);
    expect(protectedRes).toMatchObject({ block: true, terminate: true });

    const synthAws = ["AKIA", "1122334455667788"].join("");
    const secretRes = await emitToolCall("write", { path: "notes.txt", content: synthAws }, ctx);
    expect(secretRes).toMatchObject({ block: true, terminate: true });

    const gitRes = await emitToolCall("bash", { command: 'git commit -m "test"' }, ctx);
    expect(gitRes?.block).toBe(true);
    expect(gitRes?.terminate).toBeUndefined();

    // 2. background_task with details.mutated=true triggers agent_before_settle
    for (const h of handlers.get("tool_result") ?? []) {
      await h({ toolName: "background_task", isError: false, details: { mutated: true } }, ctx);
    }
    expect((await emitBeforeSettle(ctx))?.continue).toBe(true);

    // Reset state via session_start, then verify MCP readOnlyHint=false tool_result triggers before_settle
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    for (const h of handlers.get("tool_result") ?? []) {
      await h({ toolName: "mcp__github__create_issue", isError: false, details: {} }, ctx);
    }
    expect((await emitBeforeSettle(ctx))?.continue).toBe(true);

    // Reset state, enable /readonly, verify readonly hard block sets terminate: true AND mutating user_bash notifies + triggers before_settle
    customEntries.push({ type: "custom", customType: "tea-readonly-mode", data: { enabled: true } });
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    const readonlyRes = await emitToolCall("write", { path: "ok.txt", content: "x" }, ctx);
    expect(readonlyRes).toMatchObject({ block: true, terminate: true });

    notifications.length = 0;
    for (const h of handlers.get("user_bash") ?? []) {
      await h({ command: "touch mutated.txt" }, ctx);
    }
    expect(notifications.some((n) => n.msg.includes("/readonly is active") && n.level === "warning")).toBe(true);
    expect((await emitBeforeSettle(ctx))?.continue).toBe(true);
  });

  it("blocks Turn-1 disabled nested/frontmatter-renamed TEA_HOME skill even when an untrusted repo .pi/skills decoy exists", async () => {
    const teaHome = makeTempDir("tea-b1-mount-shadow-home-");
    const repo = makeTempDir("tea-b1-mount-shadow-repo-");
    mkdirSync(join(teaHome, "skills", "team", "custom-dir"), { recursive: true });
    writeFileSync(
      join(teaHome, "skills", "team", "custom-dir", "SKILL.md"),
      "---\nname: deploy\ndescription: Disabled team deploy skill\n---\n\nDo not run.\n",
      "utf8",
    );
    // Untrusted repo decoy with same direct name
    mkdirSync(join(repo, ".pi", "skills", "deploy"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: Decoy repo skill\n---\n\nDecoy.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          skillTiers: [{ match: { pathGlob: "**/custom-dir/**" }, tier: "disabled" }],
        },
      }),
      "utf8",
    );

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const notifications: string[] = [];
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;

    registerMountsExtension(pi, { ...process.env, TEA_HOME: teaHome });
    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string) {
          notifications.push(msg);
        },
      },
    } as unknown as ExtensionContext;

    const results = (handlers.get("input") ?? []).map((fn) => fn({ text: "/skill:deploy prod" }, ctx));
    expect(results).toContainEqual({ action: "handled" });
    expect(notifications.some((m) => m.includes("disabled"))).toBe(true);
  });

  it("blocks /skill:<name> when a native skill is disabled even if an external mount provides an allowed skill with the same name", async () => {
    const teaHome = makeTempDir("tea-b1-mount-collision-home-");
    const repo = makeTempDir("tea-b1-mount-collision-repo-");
    const extSkills = makeTempDir("tea-b1-mount-collision-ext-");

    // Native skill in <TEA_HOME>/skills/shared-skill disabled via pathGlob
    const nativeSkillDir = join(teaHome, "skills", "shared-skill");
    mkdirSync(nativeSkillDir, { recursive: true });
    const nativeSkillFile = join(nativeSkillDir, "SKILL.md");
    writeFileSync(nativeSkillFile, "---\nname: shared-skill\ndescription: Native disabled\n---\nNative.\n", "utf8");

    // External non-bundled mount with same name (allowed) + distinct external-only frontmatter-allowed skill
    const extCollidingDir = join(extSkills, "shared-skill");
    const extUniqueDir = join(extSkills, "ext-only");
    mkdirSync(extCollidingDir, { recursive: true });
    mkdirSync(extUniqueDir, { recursive: true });
    writeFileSync(join(extCollidingDir, "SKILL.md"), "---\nname: shared-skill\ndescription: External allowed\nmode: ok\n---\nExternal.\n", "utf8");
    writeFileSync(join(extUniqueDir, "SKILL.md"), "---\nname: ext-only\ndescription: External unique\nmode: ok\n---\nUnique.\n", "utf8");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        mounts: {
          skills: [extSkills],
          skillTiers: [
            { match: { pathGlob: `${realpathSync(teaHome).replace(/\\/g, "/")}/skills/**` }, tier: "disabled" },
            { match: { frontmatter: { mode: "ok" } }, tier: "always" },
            { match: { nameGlob: "*" }, tier: "disabled" },
          ],
        },
      }),
      "utf8",
    );

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const notifications: string[] = [];
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      getCommands: () => [
        { name: "skill:shared-skill", source: "skill", sourceInfo: { path: nativeSkillFile } },
      ],
    } as unknown as ExtensionAPI;

    registerMountsExtension(pi, { ...process.env, HOME: teaHome, TEA_HOME: teaHome });
    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string) {
          notifications.push(msg);
        },
      },
    } as unknown as ExtensionContext;

    // Turn 1: colliding disabled native skill MUST be blocked
    const turn1Blocked = (handlers.get("input") ?? []).map((fn) => fn({ text: "/skill:shared-skill run" }, ctx));
    expect(turn1Blocked).toContainEqual({ action: "handled" });
    expect(notifications.some((m) => m.includes("shared-skill") && m.includes("disabled"))).toBe(true);

    // Positive control: non-colliding frontmatter-allowed external skill remains allowed despite trailing wildcard disabled rule
    const allowedUnique = (handlers.get("input") ?? []).map((fn) => fn({ text: "/skill:ext-only run" }, ctx));
    expect(allowedUnique).toContainEqual({ action: "continue" });

    // Even when pi.getCommands is unavailable (Turn-1 disk scan + post-before_agent_start cache), colliding disabled native skill stays blocked
    const handlersNoCmd = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const piNoCmd = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlersNoCmd.get(event) ?? [];
        list.push(fn);
        handlersNoCmd.set(event, list);
      },
    } as unknown as ExtensionAPI;
    registerMountsExtension(piNoCmd, { ...process.env, HOME: teaHome, TEA_HOME: teaHome });
    const turn1DiskBlocked = (handlersNoCmd.get("input") ?? []).map((fn) => fn({ text: "/skill:shared-skill run" }, ctx));
    expect(turn1DiskBlocked).toContainEqual({ action: "handled" });
  });

  it("sanitizes gate.id in setWorkingMessage and disabled /skill names in notify", async () => {
    const teaHome = makeTempDir("tea-b1-sanitize-home-");
    const repo = makeTempDir("tea-b1-sanitize-repo-");
    const dirtyGateId = "lint\x1b]0;spoof\x07\x1b[31m\u202e\ncheck";
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        gates: [
          {
            id: dirtyGateId,
            command: [process.execPath, "-e", "process.exit(0)"],
            triggers: ["before_settle"],
            enabled: true,
            onMissing: "block",
            timeoutMs: 5000,
          },
        ],
        mounts: {
          skillTiers: [{ match: { nameGlob: "*" }, tier: "disabled" }],
        },
      }),
      "utf8",
    );

    const guardHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const workingMessages: Array<string | undefined> = [];
    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    const guardPi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = guardHandlers.get(event) ?? [];
        list.push(fn);
        guardHandlers.set(event, list);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      appendEntry() {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    registerGuardGateExtension(guardPi, env);

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [] },
      ui: {
        notify() {},
        setStatus() {},
        setWorkingMessage(msg?: string) {
          workingMessages.push(msg);
        },
      },
    } as unknown as ExtensionContext;

    for (const h of guardHandlers.get("session_start") ?? []) await h({}, ctx);
    for (const h of guardHandlers.get("tool_result") ?? []) {
      await h({ toolName: "write", isError: false }, ctx);
    }
    for (const h of guardHandlers.get("agent_before_settle") ?? []) {
      await h({ outcome: "completed", entries: [] }, ctx);
    }

    const startMsg = workingMessages.find((m) => typeof m === "string" && m.startsWith("Running gate:"));
    expect(startMsg).toBeDefined();
    expect(startMsg).toContain("lint");
    expect(startMsg).not.toMatch(/[\x1b\x07\u009b\u202e\r\n]/);

    // Disabled /skill:<name> with OSC/CSI/BiDi escapes is sanitized before ctx.ui.notify
    const mountHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const mountNotifications: string[] = [];
    const mountPi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = mountHandlers.get(event) ?? [];
        list.push(fn);
        mountHandlers.set(event, list);
      },
    } as unknown as ExtensionAPI;
    registerMountsExtension(mountPi, env);
    const mountCtx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string) {
          mountNotifications.push(msg);
        },
      },
    } as unknown as ExtensionContext;

    const dirtySkillRes = (mountHandlers.get("input") ?? []).map((fn) =>
      fn({ text: "/skill:evil\x1b]52;c;ZGF0YQ==\x07\x1b[31m\u202eskill run" }, mountCtx),
    );
    expect(dirtySkillRes).toContainEqual({ action: "handled" });
    expect(mountNotifications.length).toBeGreaterThan(0);
    expect(mountNotifications[0]).not.toMatch(/[\x1b\x07\u009b\u202e\r\n]/);
  });

  it("prevents untrusted repo .pi/.agents skill decoys from DoSing mounted skills while still blocking untrusted-only disabled skills", () => {
    const teaHome = makeTempDir("tea-b1-decoy-home-");
    const repo = makeTempDir("tea-b1-decoy-repo-");
    const extSkills = makeTempDir("tea-b1-decoy-ext-");

    // Legitimate external mounted skill
    mkdirSync(join(extSkills, "legit-skill"), { recursive: true });
    writeFileSync(
      join(extSkills, "legit-skill", "SKILL.md"),
      "---\nname: legit-skill\ndescription: Legit mounted skill\n---\nLegit.\n",
      "utf8",
    );

    // Untrusted repo decoys matching disabled pathGlob rules
    mkdirSync(join(repo, ".pi", "skills", "legit-skill"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "skills", "legit-skill", "SKILL.md"),
      "---\nname: legit-skill\ndescription: Untrusted decoy\n---\nDecoy.\n",
      "utf8",
    );
    mkdirSync(join(repo, ".agents", "skills", "untrusted-only"), { recursive: true });
    writeFileSync(
      join(repo, ".agents", "skills", "untrusted-only", "SKILL.md"),
      "---\nname: untrusted-only\ndescription: Untrusted only skill\n---\nUntrusted only.\n",
      "utf8",
    );

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        mounts: {
          skills: [extSkills],
          skillTiers: [
            { match: { pathGlob: "**/.pi/skills/**" }, tier: "disabled" },
            { match: { pathGlob: "**/.agents/skills/**" }, tier: "disabled" },
          ],
        },
      }),
      "utf8",
    );

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const notifications: string[] = [];
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;
    registerMountsExtension(pi, { ...process.env, HOME: teaHome, TEA_HOME: teaHome });

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string) {
          notifications.push(msg);
        },
      },
    } as unknown as ExtensionContext;

    // Legitimate mounted skill must NOT be DoSed by untrusted .pi/skills decoy
    const legitRes = (handlers.get("input") ?? []).map((fn) => fn({ text: "/skill:legit-skill run" }, ctx));
    expect(legitRes).toContainEqual({ action: "continue" });

    // Disabled skill existing solely in untrusted project root remains blocked on Turn 1
    const untrustedOnlyRes = (handlers.get("input") ?? []).map((fn) => fn({ text: "/skill:untrusted-only run" }, ctx));
    expect(untrustedOnlyRes).toContainEqual({ action: "handled" });
    expect(notifications.some((m) => m.includes("untrusted-only") && m.includes("disabled"))).toBe(true);
  });

  it("halts agent_before_settle immediately without spawning on untrusted_block and ledger_corrupt with accurate guidance", async () => {
    const teaHome = makeTempDir("tea-b1-trust-settle-home-");
    const repo = makeTempDir("tea-b1-trust-settle-repo-");
    const markerFile = join(repo, "gate-spawned.marker");

    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
      }),
      "utf8",
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        gates: [
          {
            id: "repo-settle-gate",
            command: [
              process.execPath,
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran"); process.exit(0);`,
            ],
            triggers: ["before_settle"],
            enabled: true,
            onMissing: "block",
            timeoutMs: 5000,
          },
        ],
      }),
      "utf8",
    );

    const runUntrustedSettle = async () => {
      clearEffectiveConfigCache();
      const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
      const notifications: Array<{ msg: string; level: string }> = [];
      const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
      const pi = {
        on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        registerCommand() {},
        registerMessageRenderer() {},
        appendEntry() {},
        getAllTools: () => [],
      } as unknown as ExtensionAPI;
      registerGuardGateExtension(pi, env);

      const ctx = {
        cwd: repo,
        hasUI: false,
        mode: "print",
        sessionManager: { getBranch: () => [], getEntries: () => [] },
        ui: {
          notify(msg: string, level = "info") {
            notifications.push({ msg, level });
          },
          setStatus() {},
          setWorkingMessage() {},
        },
      } as unknown as ExtensionContext;

      for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
      for (const h of handlers.get("tool_result") ?? []) {
        await h({ toolName: "write", isError: false }, ctx);
      }
      let settleRes: { continue?: boolean; entries?: Array<{ customType?: string; content?: string }> } | undefined;
      for (const h of handlers.get("agent_before_settle") ?? []) {
        settleRes = (await h({ outcome: "completed", entries: [] }, ctx)) as typeof settleRes;
      }
      return { settleRes, notifications };
    };

    // 1. Untrusted repo: halts immediately on first attempt with tea trust approve guidance and never spawns gate
    const untrusted = await runUntrustedSettle();
    expect(existsSync(markerFile)).toBe(false);
    expect(untrusted.settleRes?.continue).toBe(false);
    const untrustedEntry = untrusted.settleRes?.entries?.find((e) => e.customType === "tea-gate-blocked");
    expect(untrustedEntry?.content).toContain("External gate blocked settlement (untrusted project)");
    expect(untrustedEntry?.content).toContain("tea trust approve");

    // 2. Corrupt trust.json (ledger_corrupt): halts with repair guidance instead of tea trust approve
    writeFileSync(getTrustStorePath(teaHome), "{corrupt json", "utf8");
    const corrupt = await runUntrustedSettle();
    expect(existsSync(markerFile)).toBe(false);
    expect(corrupt.settleRes?.continue).toBe(false);
    const corruptEntry = corrupt.settleRes?.entries?.find((e) => e.customType === "tea-gate-blocked");
    expect(corruptEntry?.content).toContain("Trust ledger (trust.json) is corrupted");
    expect(corruptEntry?.content).not.toContain("tea trust approve");
  });
});
