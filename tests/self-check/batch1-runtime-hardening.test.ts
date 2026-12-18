import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupSpilledOutputs } from "../../src/core/guard/output-truncation.js";
import { formatParallelSubagentOutput } from "../../src/core/subagent-parallel.js";
import { recordSubagentUsage, toPiUsageRecord } from "../../src/core/subagent/usage-bridge.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { registerCompactToolsExtension } from "../../src/extensions/compact-tools-ext.js";
import { registerTuiFooterExtension } from "../../src/extensions/tui-footer-ext.js";
import { registerPromptEditorExtension } from "../../src/extensions/prompt-editor-ext.js";
import { registerStartupHeaderExtension } from "../../src/extensions/startup-header-ext.js";
import { readSessionSubagentOverrides } from "../../src/extensions/subagent-overrides.js";
import { formatSubagentOutput } from "../../src/extensions/subagent-ui.js";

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
});
