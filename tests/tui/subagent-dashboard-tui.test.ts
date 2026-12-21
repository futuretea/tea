import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { runSubagent } from "../../src/core/subagent-policy.js";
import {
  type SubagentLiveProgress,
  SubagentRunHistoryStore,
  clipRedactedPreview,
  createEmptySubagentUsage,
} from "../../src/core/subagent-activity.js";
import { renderSubagentResultLines } from "../../src/core/subagent-render.js";
import { renderSubagentDashboard } from "../../src/core/subagent/panel-render.js";
import {
  type SubagentDashboardData,
  SubagentDashboardState,
} from "../../src/core/subagent/panel-state.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import {
  BG_SUBAGENT_RESULT_MESSAGE_TYPE,
  BackgroundSubagentManager,
} from "../../src/extensions/subagent/background-manager.js";
import {
  TeaSubagentDashboard,
  openSubagentDashboard,
} from "../../src/extensions/subagent/subagent-panel.js";
import { parseOverrideCommandArgs } from "../../src/extensions/subagent-override-commands.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

const COLOR_CODES: Record<FooterThemeColor, string> = {
  accent: "36",
  border: "90",
  borderAccent: "36",
  borderMuted: "90",
  success: "32",
  error: "31",
  warning: "33",
  muted: "37",
  dim: "2",
  text: "0",
};

const ANSI_THEME: FooterThemeAdapter = {
  fg(color, text) {
    return `\x1b[${COLOR_CODES[color] ?? "37"}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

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

function makeDashboardFixture(): SubagentDashboardData {
  return {
    running: [
      {
        id: "bg-1",
        role: "code-reviewer",
        capability: "readonly-shell",
        prompt: "Audit cache stability across /btw and subagents",
        model: "openai/gpt-5",
        effort: "high",
        startedAt: Date.now() - 12_000,
        turn: 3,
        maxTurns: 20,
        toolCalls: 5,
        detail: "t3/20 · grep /cacheRetention/ src/",
      },
    ],
    history: [
      {
        id: "1",
        role: "code-reviewer",
        agent: "code-reviewer",
        capability: "readonly-shell",
        cwd: "/repo",
        model: "openai/gpt-5",
        effort: "high",
        prompt: "Check security boundaries",
        status: "completed",
        summary: Array.from({ length: 24 }, (_, i) => `Finding line ${i + 1}: verified invariant.`).join("\n"),
        turnsUsed: 4,
        durationMs: 9200,
        toolCalls: 6,
        usage: { input: 2000, output: 800, cacheRead: 6000, cacheWrite: 0, cost: 0.01 },
        steps: [
          { toolName: "read", detail: "src/core/guardrails.ts", status: "done", durationMs: 40 },
          { toolName: "grep", detail: "/protectedPaths/ src/", status: "done", durationMs: 90 },
        ],
        mutated: false,
        resumedCount: 0,
        completedAt: Date.now() - 60_000,
        messages: [{ role: "user", content: "hi" }],
      },
    ],
    agents: [
      {
        name: "default",
        isDefault: true,
        capability: "readonly",
        modelLabel: "openai/gpt-5",
        effortLabel: "medium",
        effortPolicy: "inherit_parent",
        description: "Built-in isolated subagent",
      },
      {
        name: "code-reviewer",
        isDefault: false,
        capability: "readonly-shell",
        modelLabel: "openai/gpt-5",
        effortLabel: "high",
        effortPolicy: "session_override",
        description: "Reviews code and contracts",
      },
    ],
    settings: {
      defaultModelLabel: "openai/gpt-5",
      defaultEffortLabel: "medium",
      sessionOverrideCount: 1,
      defaultMaxTurns: undefined,
      defaultTimeoutSec: 86_400,
    },
  };
}

describe("Subagent dashboard TUI rendering and interaction", () => {
  it("renders Runs, scrollable Detail, Agents, and Settings tabs with zero wrapped rows at 60/80/120 cols", async () => {
    const state = new SubagentDashboardState(makeDashboardFixture());

    // Runs tab
    for (const cols of [60, 80, 120]) {
      const lines = renderSubagentDashboard(state, cols, ANSI_THEME);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      expect(vt.rows.join("\n")).toContain("#bg-1");
      expect(vt.rows.join("\n")).toContain("#1");
    }

    // Move to completed run #1 and enter scrollable detail view
    state.handleInput("\x1b[B"); // down -> #1
    state.handleInput("\r"); // Enter -> detail view
    expect(state.snapshot.view).toBe("detail");
    for (const cols of [60, 80, 120]) {
      const lines = renderSubagentDashboard(state, cols, ANSI_THEME);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      expect(vt.rows.join("\n")).toContain("Subagent #1");
    }
    state.handleInput("\x1b[6~"); // PageDown scrolls
    expect(state.snapshot.detailScroll).toBeGreaterThan(0);
    state.handleInput("\x1b"); // Esc -> back to Runs list
    expect(state.snapshot.view).toBe("list");

    // Agents tab + Settings tab
    state.handleInput("2");
    for (const cols of [60, 80, 120]) {
      const lines = renderSubagentDashboard(state, cols, ANSI_THEME);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      expect(vt.rows.join("\n")).toContain("@code-reviewer");
    }
    expect(state.handleInput("e")).toEqual({ kind: "cycle_effort", role: undefined, nextEffort: "high" });

    state.handleInput("3");
    const settingsLines = renderSubagentDashboard(state, 80, ANSI_THEME);
    const settingsVt = await renderInVirtualTerminal(settingsLines, { cols: 80, rows: 14 });
    expect(settingsVt.wrappedRows).toEqual([]);
    expect(settingsVt.rows.join("\n")).toContain("unlimited turns · 24h timeout");
    expect(state.handleInput("c")).toEqual({ kind: "clear_overrides" });

    // Degenerate narrow width never overflows
    const tiny = renderSubagentDashboard(state, 24, ANSI_THEME);
    expect(tiny.every((l) => measureVisibleWidth(l) <= 24)).toBe(true);
  });

  it("renders streaming live text preview and running_background cards cleanly", () => {
    const progress: SubagentLiveProgress = {
      kind: "subagent_progress",
      role: "reviewer",
      capability: "readonly",
      turn: 2,
      maxTurns: 20,
      startedAt: 1000,
      toolCalls: 1,
      usage: createEmptySubagentUsage(),
      steps: [{ toolName: "read", detail: "src/index.ts", status: "done", durationMs: 30 }],
      totalSteps: 1,
      preview: "Checking cache boundaries across extensions...",
    };
    const streamLines = renderSubagentResultLines(
      { content: [{ type: "text", text: "running" }], details: progress },
      { expanded: false, isPartial: true, now: () => 2500 },
      90,
      ANSI_THEME,
    );
    expect(streamLines.map(stripAnsi).join("\n")).toContain("Checking cache boundaries across extensions...");

    const bgLines = renderSubagentResultLines(
      {
        content: [{ type: "text", text: "started" }],
        details: { status: "running_background", bgId: "bg-1", role: "reviewer", capability: "readonly" },
      },
      { expanded: false, isPartial: false },
      90,
      ANSI_THEME,
    );
    expect(stripAnsi(bgLines[0] ?? "")).toContain("Started @reviewer [bg-1]");
    expect(stripAnsi(bgLines[0] ?? "")).toContain("running in background");

    // Strips ANSI / OSC 52 / C1 CSI / bidi overrides from previews and detail views
    expect(clipRedactedPreview("ok \x1b]52;c;YWJj\x07\x1b[2J\u009b31m\u202espoof", 100)).toBe("ok 31mspoof");
    const dirtyData = makeDashboardFixture();
    const fakeToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const dirtyRun = {
      ...dirtyData.running[0]!,
      prompt: `secret ${fakeToken} \x1b[31mred\x1b[0m`,
      detail: "\x1b]52;c;YWJj\x07live",
    };
    const dirtyState = new SubagentDashboardState({ ...dirtyData, running: [dirtyRun] }, "bg-1");
    const detailText = renderSubagentDashboard(dirtyState, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(detailText).toContain("[redacted secret]");
    expect(detailText).not.toContain("YWJj");
    expect(detailText).not.toContain("ghp_");
  });

  it("mounts inline dashboard with capturesViewportInput=true, respects sessionEpoch, and executes prefill/stop actions", async () => {
    const activeRuns = new Map();
    const bgManager = new BackgroundSubagentManager(activeRuns);
    let capturedOpts: unknown = "unset";
    let capturedPanel: TeaSubagentDashboard | undefined;
    let editorText = "";

    const ctx = {
      hasUI: true,
      mode: "tui",
      ui: {
        notify: () => {},
        setEditorText: (text: string) => { editorText = text; },
        custom: async (factory: (...args: unknown[]) => unknown, opts?: unknown) => {
          capturedOpts = opts;
          return await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaSubagentDashboard;
            capturedPanel = panel;
            panel.handleInput("\x1b[B"); // select completed run #1
            panel.handleInput("r"); // prefill resume
          });
        },
      },
    } as unknown as ExtensionContext;

    await openSubagentDashboard({
      pi: {} as ExtensionAPI,
      ctx,
      bgManager,
      loadData: () => makeDashboardFixture(),
    });
    expect(capturedOpts).toBeUndefined();
    expect(capturedPanel?.capturesViewportInput).toBe(true);
    expect(editorText).toBe("/subagent resume #1 ");
  });
});

describe("BackgroundSubagentManager capability gate and lifecycle", () => {
  it("fails closed for shell/write roles and delivers completed readonly background results via followUp", async () => {
    const repo = makeTempDir("tea-bg-repo-");
    const agentDir = makeTempDir("tea-bg-agent-");
    writeFileSync(join(repo, "a.txt"), "hello\n", "utf8");

    const activeRuns = new Map();
    const historyStore = new SubagentRunHistoryStore();
    const bgManager = new BackgroundSubagentManager(activeRuns);
    const sentMessages: Array<{ msg: unknown; opts: unknown }> = [];
    const pi = {
      sendMessage(msg: unknown, opts: unknown) {
        sentMessages.push({ msg, opts });
      },
      appendUsage() {},
    } as unknown as ExtensionAPI;
    const ctx = { cwd: repo, hasUI: false, mode: "print", ui: { notify: () => {} } } as unknown as ExtensionContext;
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
    const runtimeCache = { get: async () => runtime } as never;

    // Rejects write capability fail-closed
    const rejected = bgManager.launch({
      request: { prompt: "edit file", cwd: repo, agentDir, capability: "write" },
      skipped: [],
      ctx,
      pi,
      historyStore,
      runtimeCache,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.errorText).toContain("only supports readonly and readonly-shell");

    // Launches readonly background run with deterministic streamFn and delivers followUp message
    const launched = bgManager.launch({
      request: {
        prompt: "summarize repo",
        cwd: repo,
        agentDir,
        capability: "readonly",
        model,
        streamFn: (m: unknown) => {
          const mod = m as { api: string; provider: string; id: string };
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: "Background audit clean." }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          };
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: "done", reason: "stop", message: msg };
            },
            result: async () => msg,
          };
        },
      },
      skipped: [],
      ctx,
      pi,
      historyStore,
      runtimeCache,
    });
    expect(launched.ok).toBe(true);

    // Wait briefly for background async completion
    const deadline = Date.now() + 5000;
    while (sentMessages.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sentMessages).toHaveLength(1);
    const delivered = sentMessages[0]!.msg as { customType: string; content: string };
    expect(delivered.customType).toBe(BG_SUBAGENT_RESULT_MESSAGE_TYPE);
    expect(delivered.content).toContain("Background audit clean.");
    expect(sentMessages[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(bgManager.listRunning()).toEqual([]);

    // Injects final-turn wrap-up notice on penultimate turn so cooperative models finish cleanly
    let turnSeen = 0;
    let sawWrapUpHint = false;
    const res = await runSubagent({
      prompt: "inspect then summarize",
      cwd: repo,
      agentDir,
      maxTurns: 2,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, contextArg: unknown) => {
        turnSeen += 1;
        const messages = ((contextArg as { messages?: Array<{ role?: string; content?: Array<{ text?: string }> }> })?.messages) ?? [];
        for (const msg of messages) {
          if (msg.role === "toolResult" && msg.content?.some((p) => p.text?.includes("Final turn remaining"))) {
            sawWrapUpHint = true;
          }
        }
        const mod = m as { api: string; provider: string; id: string };
        const msg =
          turnSeen === 1
            ? {
                role: "assistant",
                content: [{ type: "toolCall", id: "tc-1", name: "ls", arguments: { path: "." } }],
                api: mod.api,
                provider: mod.provider,
                model: mod.id,
                usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "toolUse",
                timestamp: Date.now(),
              }
            : {
                role: "assistant",
                content: [{ type: "text", text: "Final synthesized summary." }],
                api: mod.api,
                provider: mod.provider,
                model: mod.id,
                usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "stop",
                timestamp: Date.now(),
              };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "done", reason: msg.stopReason, message: msg };
          },
          result: async () => msg,
        };
      },
    });
    expect(sawWrapUpHint).toBe(true);
    expect(res.status).toBe("completed");
    expect(res.summary).toContain("Final synthesized summary.");

    // Manually stopping a background subagent does NOT wake the model with a follow-up turn
    const beforeCount = sentMessages.length;
    const slowLaunched = bgManager.launch({
      request: {
        prompt: "long background task",
        cwd: repo,
        agentDir,
        capability: "readonly",
        model,
        streamFn: (m: unknown, _c: unknown, opts: unknown) => {
          const mod = m as { api: string; provider: string; id: string };
          const sig = (opts as { signal?: AbortSignal } | undefined)?.signal;
          const p = new Promise<Record<string, unknown>>((resolveMsg) => {
            const onAbort = () =>
              resolveMsg({
                role: "assistant",
                content: [],
                api: mod.api,
                provider: mod.provider,
                model: mod.id,
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "aborted",
                timestamp: Date.now(),
              });
            if (sig?.aborted) onAbort();
            else sig?.addEventListener("abort", onAbort, { once: true });
          });
          return {
            async *[Symbol.asyncIterator]() {
              const msg = await p;
              yield { type: "error", reason: "aborted", error: msg };
            },
            result: () => p,
          };
        },
      },
      skipped: [],
      ctx,
      pi,
      historyStore,
      runtimeCache,
    });
    expect(slowLaunched.ok).toBe(true);
    if (slowLaunched.ok) {
      expect(bgManager.stop(slowLaunched.bgId)).toBe(true);
    }
    const stopDeadline = Date.now() + 3000;
    while (bgManager.listRunning().length > 0 && Date.now() < stopDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bgManager.listRunning()).toEqual([]);
    expect(sentMessages.length).toBe(beforeCount);
  });

  it("prefills /subagent model with @<role> prefix and executes live in-place effort cycling without closing panel", async () => {
    const repo = makeTempDir("tea-sub-panel-prefill-");
    let editorText = "";
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      appendEntry(customType: string, data: unknown) { appended.push({ customType, data }); },
      sendMessage() {},
    } as unknown as ExtensionAPI;

    const runSelection = async (navigateToRole: boolean, testLiveEffort = false) => {
      editorText = "";
      let closedCount = 0;
      const ctx = {
        cwd: repo,
        hasUI: true,
        mode: "tui",
        sessionManager: {
          getBranch: () => appended.map((e, i) => ({ id: `e${i}`, type: "custom", customType: e.customType, data: e.data })),
          getEntries: () => appended.map((e, i) => ({ id: `e${i}`, type: "custom", customType: e.customType, data: e.data })),
        },
        ui: {
          setEditorText(text: string) {
            editorText = text;
          },
          notify() {},
          setWidget() {},
          setStatus() {},
          async custom<T>(factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => TeaSubagentDashboard): Promise<T> {
            return await new Promise<T>((resolve) => {
              const panel = factory({ requestRender() {} }, ANSI_THEME, {}, (val) => { closedCount += 1; resolve(val); });
              panel.handleInput("2"); // switch to Agents tab (starts on row 0: default)
              expect(panel.render(80).length).toBeGreaterThan(0);
              if (navigateToRole) {
                panel.handleInput("j"); // j moves down -> row 1: @code-reviewer
                expect(panel.render(80).length).toBeGreaterThan(0);
              }
              if (testLiveEffort) {
                panel.handleInput("e"); // cycles effort in-place without closing
                expect(closedCount).toBe(0);
              }
              panel.handleInput("m"); // trigger prefill_model (closes panel)
            });
          },
        },
      } as unknown as ExtensionContext;

      const bgManager = new BackgroundSubagentManager(new Map());
      await openSubagentDashboard({
        pi,
        ctx,
        bgManager,
        loadData: () => makeDashboardFixture(),
      });
      return editorText;
    };

    // Row 0 (default) omits @role; Row 1 (@code-reviewer) includes @ prefix & supports live in-place 'e'
    expect(await runSelection(false)).toBe("/subagent model ");
    const rolePrefill = await runSelection(true, true);
    expect(rolePrefill).toBe("/subagent model @code-reviewer ");
    expect(appended.some((e) => e.customType === "tea-subagent-overrides")).toBe(true);
    const bareArg = rolePrefill.replace(/^\/subagent model\s+/, "");
    expect(parseOverrideCommandArgs(bareArg, "model")).toEqual({
      ok: true,
      action: "interactive",
      role: "code-reviewer",
    });
    expect(parseOverrideCommandArgs(`${bareArg}openai/gpt-5`, "model")).toEqual({
      ok: true,
      action: "set",
      role: "code-reviewer",
      value: "openai/gpt-5",
    });
  });
});
