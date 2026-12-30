import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FLOW_RAIL_COLS,
  FLOW_RAIL_IDLE_WARN_MS,
  FLOW_RAIL_MIN_PANEL_WIDTH,
  FLOW_RAIL_SURGE_DURATION_MS,
  hasActiveFlowRailAnimation,
  renderSubagentFlowRail,
} from "../../src/core/subagent/flow-rail.js";
import { runSubagent } from "../../src/core/subagent-policy.js";
import {
  type SubagentLiveProgress,
  SubagentRunHistoryStore,
  clipRedactedPreview,
  createEmptySubagentUsage,
} from "../../src/core/subagent-activity.js";
import { renderSubagentResultLines } from "../../src/core/subagent-render.js";
import type { ActiveSubagentWidgetEntry } from "../../src/core/subagent/parallel-render.js";
import type { SessionModelRuntimeCache } from "../../src/core/guard/session/usage-bridge.js";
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
  registerBackgroundSubagentRenderer,
} from "../../src/extensions/subagent/background-manager.js";
import {
  ForegroundSubagentTracker,
  instrumentParallelSpecsForTracker,
  trackSingleSubagentActivity,
} from "../../src/extensions/subagent/foreground-tracker.js";
import { getSubagentArgumentCompletions, handleSubagentSlashCommand } from "../../src/extensions/subagent/subagent-slash.js";
import {
  TeaSubagentDashboard,
  buildSubagentDashboardData,
  openSubagentDashboard,
} from "../../src/extensions/subagent/subagent-panel.js";
import { parseOverrideCommandArgs } from "../../src/extensions/subagent/subagent-override-commands.js";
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

    // Runs tab (explicit running/done/error/aborted status badges at 60/80/120 cols)
    for (const cols of [60, 80, 120]) {
      const lines = renderSubagentDashboard(state, cols, ANSI_THEME);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      const rendered = vt.rows.join("\n");
      expect(rendered).toContain("● running");
      expect(rendered).toContain("#bg-1");
      expect(rendered).toContain("✓ done");
      expect(rendered).toContain("#1");
    }

    // Abnormal history statuses also display explicit status badges
    const baseFixture = makeDashboardFixture();
    const multiStatusState = new SubagentDashboardState({
      ...baseFixture,
      history: [
        ...baseFixture.history,
        { ...baseFixture.history[0]!, id: "2", status: "error", summary: "Provider failed" },
        { ...baseFixture.history[0]!, id: "3", status: "aborted", summary: "Stopped by user" },
      ],
    });
    for (const cols of [60, 80, 120]) {
      const lines = renderSubagentDashboard(multiStatusState, cols, ANSI_THEME);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      const rendered = vt.rows.join("\n");
      expect(rendered).toContain("● running");
      expect(rendered).toContain("✓ done");
      expect(rendered).toContain("✗ error");
      expect(rendered).toContain("○ aborted");
    }

    // Move to completed run #1 and enter scrollable detail view (starts at tail, PageUp scrolls up)
    state.handleInput("\x1b[B"); // down -> #1
    state.handleInput("\r"); // Enter -> detail view (tail mode)
    expect(state.snapshot.view).toBe("detail");
    for (const cols of [60, 80, 120]) {
      const lines = renderSubagentDashboard(state, cols, ANSI_THEME);
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
      const rendered = vt.rows.join("\n");
      expect(rendered).toContain("Subagent #1");
      expect(rendered).toContain("✓ done");
      expect(rendered).toContain("Finding line 24");
    }
    const tailScroll = state.snapshot.detailScroll;
    expect(tailScroll).toBeGreaterThan(0);
    state.handleInput("\x1b[5~"); // PageUp scrolls up from tail
    expect(state.snapshot.detailScroll).toBeLessThan(tailScroll);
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

    // Strips ANSI / OSC 52 / C1 CSI / bidi overrides and multi-line PEM private keys from previews and detail views
    expect(clipRedactedPreview("ok \x1b]52;c;YWJj\x07\x1b[2J\u009b31m\u202espoof", 100)).toBe("ok 31mspoof");
    const dirtyData = makeDashboardFixture();
    const fakeToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7dashSecretBody";
    const pemHeader = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const pemFooter = ["-----END", "PRIVATE KEY-----"].join(" ");
    const pemBlock = [pemHeader, pemBody, pemFooter].join("\n");
    const dirtyRun = {
      ...dirtyData.running[0]!,
      prompt: `secret ${fakeToken} \x1b[31mred\x1b[0m`,
      detail: "\x1b]52;c;YWJj\x07live",
      streamLines: [pemHeader, pemBody, pemFooter],
    };
    const dirtyState = new SubagentDashboardState({ ...dirtyData, running: [dirtyRun] }, "bg-1");
    const detailText = renderSubagentDashboard(dirtyState, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(detailText).toContain("[redacted secret]");
    expect(detailText).not.toContain("YWJj");
    expect(detailText).not.toContain("ghp_");
    expect(detailText).not.toContain(pemBody);

    const dirtyHistory = { ...dirtyData.history[0]!, summary: `Leaked:\n${pemBlock}` };
    const dirtyHistState = new SubagentDashboardState({ ...dirtyData, history: [dirtyHistory] }, "1");
    const histDetailText = renderSubagentDashboard(dirtyHistState, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(histDetailText).not.toContain(pemBody);
  });

  it("mounts inline dashboard with capturesViewportInput=true, respects sessionEpoch, and executes prefill/stop/clear actions", async () => {
    const activeRuns = new Map();
    const bgManager = new BackgroundSubagentManager(activeRuns);
    let capturedOpts: unknown = "unset";
    let capturedPanel: TeaSubagentDashboard | undefined;
    let editorText = "";

    const ctx = {
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => [], getEntries: () => [] },
      ui: {
        notify: () => {},
        setStatus: () => {},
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
    expect(editorText).toBe("/agents resume #1 ");

    // Stale sessionEpoch suppresses done() actions (prefill_resume, stop_bg) and in-place async override writes
    let epoch = 1;
    let staleEditorText = "";
    let staleAppends = 0;
    let staleCustomCalls = 0;
    let stopCalls: string[] = [];
    const origStop = bgManager.stop.bind(bgManager);
    bgManager.stop = (id: string) => {
      stopCalls.push(id);
      return origStop(id);
    };
    const staleCtx = {
      hasUI: true,
      mode: "tui",
      modelRegistry: { getAll: () => [{ provider: "openai", id: "gpt-5" }], hasConfiguredAuth: () => true },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
      ui: {
        notify: () => {},
        setStatus: () => {},
        setEditorText: (text: string) => { staleEditorText = text; },
        select: async () => {
          epoch += 1; // session switches while select is in-flight
          return "high";
        },
        custom: async (factory: (...args: unknown[]) => unknown) => {
          staleCustomCalls += 1;
          if (staleCustomCalls > 1) {
            epoch += 1; // session switches while nested inline effort picker is in-flight
            return await new Promise((resolve) => {
              const picker = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as { handleInput(data: string): void };
              picker.handleInput("\x1b[C");
              picker.handleInput("\r");
            });
          }
          return await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaSubagentDashboard;
            panel.handleInput("2"); // Agents tab
            panel.handleInput("e"); // in-place effort picker (increments epoch)
            queueMicrotask(() => {
              panel.handleInput("1"); // back to Runs tab
              panel.handleInput("\x1b[B"); // select #1
              panel.handleInput("r"); // done() runs under stale epoch
            });
          });
        },
      },
    } as unknown as ExtensionContext;
    await openSubagentDashboard({
      pi: { appendEntry: () => { staleAppends += 1; } } as unknown as ExtensionAPI,
      ctx: staleCtx,
      bgManager,
      getEpoch: () => epoch,
      loadData: () => makeDashboardFixture(),
    });
    expect(staleEditorText).toBe("");
    expect(staleAppends).toBe(0);

    // Current epoch executes live in-place 'x' (stop_bg) and 'c' (clear_overrides)
    stopCalls = [];
    const liveAppends: Array<{ customType: string; data: unknown }> = [];
    const liveCtx = {
      hasUI: true,
      mode: "tui",
      sessionManager: {
        getBranch: () => [{ id: "e0", type: "custom", customType: "tea-subagent-overrides", data: { defaultModel: "openai/gpt-5", profiles: {} } }],
        getEntries: () => [{ id: "e0", type: "custom", customType: "tea-subagent-overrides", data: { defaultModel: "openai/gpt-5", profiles: {} } }],
      },
      ui: {
        notify: () => {},
        setStatus: () => {},
        setEditorText: () => {},
        custom: async (factory: (...args: unknown[]) => unknown) => {
          return await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {} }, ANSI_THEME, {}, resolve) as TeaSubagentDashboard;
            panel.handleInput("x"); // stop running #bg-1 in-place
            panel.handleInput("3"); // Settings tab
            panel.handleInput("c"); // clear session overrides in-place
            panel.handleInput("q"); // close
          });
        },
      },
    } as unknown as ExtensionContext;
    await openSubagentDashboard({
      pi: { appendEntry: (customType: string, data: unknown) => { liveAppends.push({ customType, data }); } } as unknown as ExtensionAPI,
      ctx: liveCtx,
      bgManager,
      getEpoch: () => epoch,
      loadData: () => makeDashboardFixture(),
    });
    expect(stopCalls).toEqual(["bg-1"]);
    expect(liveAppends.some((e) => e.customType === "tea-subagent-overrides")).toBe(true);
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

    // resetSession() aborts in-flight background run and prevents stale history, usage, activeRuns, or followUp leakage
    let resetSignalAborted = false;
    let releaseLateResolve: (() => void) | undefined;
    let appendUsageCount = 0;
    const isolatedPi = {
      sendMessage(msg: unknown, opts: unknown) {
        sentMessages.push({ msg, opts });
      },
      appendUsage() {
        appendUsageCount += 1;
      },
    } as unknown as ExtensionAPI;
    const isolatedHistory = new SubagentRunHistoryStore();
    const beforeResetSent = sentMessages.length;
    const epochRun = bgManager.launch({
      request: {
        prompt: "cross-session isolation check",
        cwd: repo,
        agentDir,
        capability: "readonly-shell",
        model,
        streamFn: (m: unknown, _c: unknown, opts: unknown) => {
          const mod = m as { api: string; provider: string; id: string };
          const sig = (opts as { signal?: AbortSignal } | undefined)?.signal;
          sig?.addEventListener("abort", () => {
            resetSignalAborted = true;
          }, { once: true });
          const p = new Promise<Record<string, unknown>>((resolveMsg) => {
            releaseLateResolve = () =>
              resolveMsg({
                role: "assistant",
                content: [{ type: "text", text: "Late stale output after reset" }],
                api: mod.api,
                provider: mod.provider,
                model: mod.id,
                usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
                stopReason: "stop",
                timestamp: Date.now(),
              });
          });
          return {
            async *[Symbol.asyncIterator]() {
              const msg = await p;
              yield { type: "done", reason: "stop", message: msg };
            },
            result: () => p,
          };
        },
      },
      skipped: [],
      ctx,
      pi: isolatedPi,
      historyStore: isolatedHistory,
      runtimeCache,
    });
    expect(epochRun.ok).toBe(true);
    const waitStart = Date.now() + 3000;
    while (!releaseLateResolve && Date.now() < waitStart) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseLateResolve).toBeDefined();
    bgManager.resetSession();
    expect(resetSignalAborted).toBe(true);
    releaseLateResolve!();
    await new Promise((r) => setTimeout(r, 40));
    expect(isolatedHistory.list()).toEqual([]);
    expect(appendUsageCount).toBe(0);
    expect(sentMessages.length).toBe(beforeResetSent);
    expect(activeRuns.size).toBe(0);

    // readonly-shell background subagent enforces readonlyModeEnabled: true (blocks mutating bash)
    writeFileSync(join(repo, "bg-keep.txt"), "safe\n", "utf8");
    let roBgTurn = 0;
    const roBgBefore = sentMessages.length;
    const roBg = bgManager.launch({
      request: {
        prompt: "try mutating bash in readonly-shell bg",
        cwd: repo,
        agentDir,
        capability: "readonly-shell",
        model,
        streamFn: (m: unknown) => {
          roBgTurn += 1;
          const mod = m as { api: string; provider: string; id: string };
          const msg =
            roBgTurn === 1
              ? {
                  role: "assistant",
                  content: [{ type: "toolCall", id: "bg-ro-1", name: "bash", arguments: { command: "rm -f bg-keep.txt" } }],
                  api: mod.api,
                  provider: mod.provider,
                  model: mod.id,
                  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: "toolUse",
                  timestamp: Date.now(),
                }
              : {
                  role: "assistant",
                  content: [{ type: "text", text: "Blocked mutating bash." }],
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
      },
      skipped: [],
      ctx,
      pi,
      historyStore,
      runtimeCache,
    });
    expect(roBg.ok).toBe(true);
    const roDeadline = Date.now() + 5000;
    while (sentMessages.length === roBgBefore && Date.now() < roDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentMessages.length).toBe(roBgBefore + 1);
    expect(readFileSync(join(repo, "bg-keep.txt"), "utf8")).toBe("safe\n");
  });

  it("prefills /agents model with @<role> prefix and executes live in-place effort cycling without closing panel", async () => {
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
    expect(await runSelection(false)).toBe("/agents model ");
    const rolePrefill = await runSelection(true, true);
    expect(rolePrefill).toBe("/agents model @code-reviewer ");
    expect(appended.some((e) => e.customType === "tea-subagent-overrides")).toBe(true);
    const bareArg = rolePrefill.replace(/^\/agents model\s+/, "");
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

  it("renders live background steps/usage/preview, supports in-place model picker, /agents bg, timeline cards, and live ID completions", async () => {
    // 1) Running background item renders live tokens in Runs tab and live Steps + Live preview in Detail view
    const fixture = makeDashboardFixture();
    const liveRunning = {
      ...fixture.running[0]!,
      usage: { input: 2000, output: 500, cacheRead: 1500, cacheWrite: 0, cost: 0.01 },
      steps: [
        { toolName: "grep", detail: "/auth/ src/", status: "done" as const, durationMs: 40 },
        { toolName: "read", detail: "src/core/auth.ts", status: "running" as const },
      ],
      preview: "Inspecting auth token boundary...",
    };
    const state = new SubagentDashboardState({ ...fixture, running: [liveRunning] });
    for (const cols of [60, 80, 120]) {
      const listLines = renderSubagentDashboard(state, cols, ANSI_THEME);
      expect(listLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const listVt = await renderInVirtualTerminal(listLines, { cols, rows: listLines.length + 2 });
      expect(listVt.wrappedRows).toEqual([]);
      expect(listVt.rows.join("\n")).toContain("4.0k");
    }
    state.handleInput("\r"); // inspect running background item
    for (const cols of [60, 80, 120]) {
      const detailLines = renderSubagentDashboard(state, cols, ANSI_THEME);
      expect(detailLines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const detailVt = await renderInVirtualTerminal(detailLines, { cols, rows: detailLines.length + 2 });
      expect(detailVt.wrappedRows).toEqual([]);
      const rendered = detailVt.rows.join("\n");
      expect(rendered).toContain("● running");
      expect(rendered).toContain("Steps (5):");
      expect(rendered).toContain("3 earlier step(s) omitted");
      expect(rendered).toContain("Inspecting auth token boundary...");
      expect(rendered).toContain("LIVE");
    }

    // 1b) Running detail auto-tails new steps/preview, pauses on scroll-up, resumes on End/G, and re-anchors by ID
    const makeSteps = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        toolName: "read",
        detail: `src/file-${idx + 1}.ts`,
        status: idx === count - 1 ? ("running" as const) : ("done" as const),
      }));
    const otherRunning = { ...fixture.running[0]!, id: "bg-0", role: "research", toolCalls: 1 };
    const manyStepsRunning = {
      ...liveRunning,
      id: "bg-2",
      toolCalls: 18,
      steps: makeSteps(18),
      preview: "Streaming step 18 tail...",
    };
    const tailState = new SubagentDashboardState({
      ...fixture,
      running: [otherRunning, manyStepsRunning],
    });
    tailState.handleInput("j"); // move to bg-2
    tailState.handleInput("\r"); // enter detail -> followTail=true by default for running
    expect(tailState.snapshot.followTail).toBe(true);
    let tailRendered = renderSubagentDashboard(tailState, 90, ANSI_THEME).join("\n");
    expect(tailRendered).toContain("LIVE");
    expect(tailRendered).toContain("src/file-18.ts");
    expect(tailRendered).toContain("Streaming step 18 tail...");
    const scrollAt18 = tailState.snapshot.detailScroll;
    expect(scrollAt18).toBeGreaterThan(0);

    // When bg-0 finishes and bg-2 gets step 19, bg-2 stays anchored and auto-follows to the new bottom
    tailState.updateData({
      ...fixture,
      running: [{ ...manyStepsRunning, toolCalls: 19, steps: makeSteps(19), preview: "Streaming step 19 tail..." }],
    });
    expect(tailState.snapshot.selectedRun?.item.id).toBe("bg-2");
    tailRendered = renderSubagentDashboard(tailState, 90, ANSI_THEME).join("\n");
    expect(tailRendered).toContain("src/file-19.ts");
    expect(tailRendered).toContain("Streaming step 19 tail...");
    expect(tailState.snapshot.detailScroll).toBeGreaterThan(scrollAt18);

    // Scrolling up pauses followTail; new steps do not yank scroll; pressing End/G resumes live tail
    tailState.handleInput("k");
    expect(tailState.snapshot.followTail).toBe(false);
    const pausedScroll = tailState.snapshot.detailScroll;
    tailState.updateData({
      ...fixture,
      running: [{ ...manyStepsRunning, toolCalls: 20, steps: makeSteps(20), preview: "Streaming step 20 tail..." }],
    });
    tailRendered = renderSubagentDashboard(tailState, 90, ANSI_THEME).join("\n");
    expect(tailState.snapshot.detailScroll).toBe(pausedScroll);
    expect(tailRendered).not.toContain("· LIVE");
    tailState.handleInput("G");
    expect(tailState.snapshot.followTail).toBe(true);
    tailRendered = renderSubagentDashboard(tailState, 90, ANSI_THEME).join("\n");
    expect(tailRendered).toContain("LIVE");
    expect(tailRendered).toContain("Streaming step 20 tail...");

    // Multi-line streamLines render cleanly and running->history completion stays anchored at tail
    tailState.updateData({
      ...fixture,
      running: [
        {
          ...manyStepsRunning,
          toolCalls: 20,
          steps: makeSteps(20),
          streamLines: ["○ Checking module boundaries", "Line 1 finding", "Line 2 final finding"],
        },
      ],
    });
    const streamRendered = renderSubagentDashboard(tailState, 90, ANSI_THEME).join("\n");
    expect(streamRendered).toContain("Live output:");
    expect(streamRendered).toContain("Line 2 final finding");
    tailState.updateData({
      ...fixture,
      running: [],
      history: [
        {
          ...fixture.history[0]!,
          id: "code-reviewer-99",
          summary: [
            ...Array.from({ length: 18 }, (_, i) => `Completed finding ${i + 1}`),
            "Completed tail line A",
            "Completed tail line B",
          ].join("\n"),
        },
        ...fixture.history,
      ],
      completedIdMap: { "bg-2": "code-reviewer-99" },
    });
    expect(tailState.snapshot.selectedRun?.kind).toBe("history");
    expect(tailState.snapshot.selectedRun?.item.id).toBe("code-reviewer-99");
    const handoffRendered = renderSubagentDashboard(tailState, 90, ANSI_THEME).join("\n");
    expect(handoffRendered).toContain("Completed tail line B");

    // Mouse wheel up pauses followTail and scrolls up
    const beforeWheel = tailState.snapshot.detailScroll;
    tailState.scrollDetailByDelta(-3);
    expect(tailState.snapshot.detailScroll).toBeLessThan(beforeWheel);
    expect(tailState.snapshot.followTail).toBe(false);

    // 2) In-place 'm' opens grouped picker -> cascades effort -> prompts save-where once; 'e' prompts effort -> save-where
    const dashboardTeaHome = makeTempDir("tea-sub-dash-save-");
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      appendEntry(customType: string, data: unknown) {
        appended.push({ customType, data });
      },
    } as unknown as ExtensionAPI;
    const selectHistory: Array<{ title: string; options: string[] }> = [];
    const selectAnswers = [
      "Current session only",
      "Save to tea.local.json (local override)",
    ];
    let closedCount = 0;
    let customCallCount = 0;
    let activePanel: { handleInput(data: string): void } | undefined;
    let modelCommitCount = 0;
    const inPlaceCtx = {
      hasUI: true,
      mode: "tui",
      modelRegistry: {
        getAll: () => [
          { provider: "openai", id: "gpt-5", reasoning: true },
          { provider: "anthropic", id: "claude-sonnet-4", reasoning: true },
        ],
        hasConfiguredAuth: () => true,
      },
      sessionManager: {
        getBranch: () => appended.map((e, i) => ({ id: `e${i}`, type: "custom", customType: e.customType, data: e.data })),
        getEntries: () => appended.map((e, i) => ({ id: `e${i}`, type: "custom", customType: e.customType, data: e.data })),
      },
      ui: {
        notify() {
          modelCommitCount += 1;
          if (modelCommitCount === 1) {
            setImmediate(() => activePanel?.handleInput("e"));
          } else if (modelCommitCount === 2) {
            setImmediate(() => {
              expect(closedCount).toBe(0);
              activePanel?.handleInput("q");
            });
          }
        },
        setStatus() {},
        setEditorText() {},
        async select(title: string, options: string[], opts?: { signal?: AbortSignal }) {
          selectHistory.push({ title, options });
          expect(opts?.signal).toBeInstanceOf(AbortSignal);
          return selectAnswers.shift();
        },
        async custom<T>(factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => { handleInput(data: string): void }): Promise<T> {
          customCallCount += 1;
          if (customCallCount === 1) {
            return await new Promise<T>((resolve) => {
              const panel = factory({ requestRender() {} }, ANSI_THEME, {}, (val) => { closedCount += 1; resolve(val); });
              activePanel = panel;
              panel.handleInput("2"); // Agents tab
              panel.handleInput("j"); // @code-reviewer
              panel.handleInput("m"); // triggers grouped model picker + cascaded effort + save-where
            });
          }
          // Nested custom call 2: grouped model picker -> filter "sonnet" -> adjust inline effort -> select anthropic/claude-sonnet-4
          if (customCallCount === 2) {
            return await new Promise<T>((resolve) => {
              const picker = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
              for (const ch of "sonnet") picker.handleInput(ch);
              picker.handleInput("\x1b[D"); // step effort inline -> low
              picker.handleInput("\r"); // select anthropic/claude-sonnet-4 + low
            });
          }
          // Nested custom call 3: standalone inline effort slider -> select "high" (key "5") -> Enter
          return await new Promise<T>((resolve) => {
            const effortPicker = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
            effortPicker.handleInput("5"); // off(1), minimal(2), low(3), medium(4), high(5)
            effortPicker.handleInput("\r");
          });
        },
      },
    } as unknown as ExtensionContext;

    await openSubagentDashboard({
      pi,
      ctx: inPlaceCtx,
      env: { ...process.env, TEA_HOME: dashboardTeaHome },
      bgManager: new BackgroundSubagentManager(new Map()),
      loadData: () => makeDashboardFixture(),
    });
    expect(customCallCount).toBe(3);
    expect(selectHistory.map((s) => s.title)).toEqual([
      "Where should this change apply?",
      "Where should this change apply?",
    ]);
    expect(appended.some((e) => e.customType === "tea-subagent-overrides")).toBe(true);
    const lastOverride = appended.at(-1)?.data as { profiles?: Record<string, { model?: string; effort?: string }> };
    expect(lastOverride.profiles?.["code-reviewer"]?.model).toBe("anthropic/claude-sonnet-4");
    expect(lastOverride.profiles?.["code-reviewer"]?.effort).toBeUndefined();
    const savedLocal = JSON.parse(readFileSync(join(dashboardTeaHome, "tea.local.json"), "utf8")) as {
      subagents?: { profiles?: Record<string, { effort?: string }> };
    };
    expect(savedLocal.subagents?.profiles?.["code-reviewer"]?.effort).toBe("high");

    // 3) Live completions for bg / stop / resume / history
    const cache = { roles: ["code-reviewer", "research"], models: ["openai/gpt-5"] };
    const sources = {
      listRunning: () => [{ id: "sa-1", role: "research" }],
      listHistory: () => fixture.history,
    };
    expect(getSubagentArgumentCompletions("bg @co", cache, sources)?.[0]?.value).toBe("bg @code-reviewer");
    expect(getSubagentArgumentCompletions("stop sa", cache, sources)?.[0]?.value).toBe("stop sa-1");
    expect(getSubagentArgumentCompletions("resume 1", cache, sources)?.[0]?.value).toBe("resume 1");
    expect(getSubagentArgumentCompletions("history 1", cache, sources)?.[0]?.value).toBe("history 1");

    // 4) /agents bg launches background run & manual /agents publishes settled timeline card instead of toast wall
    const notices: Array<{ text: string; level: string }> = [];
    const publishedCards: Array<{ text: string; result: unknown }> = [];
    const bgCalls: Array<{ agent?: string; prompt: string }> = [];
    const slashCtx = {
      hasUI: true,
      mode: "tui",
      ui: { notify: (text: string, level = "info") => notices.push({ text, level }) },
    } as unknown as ExtensionContext;
    const historyStore = new SubagentRunHistoryStore();
    await handleSubagentSlashCommand({
      rawArgs: "bg @research check cache",
      ctx: slashCtx,
      historyStore,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      launchBackground: (task) => {
        bgCalls.push(task);
        return { ok: true, bgId: "sa-9", role: task.agent ?? "subagent", capability: "readonly" };
      },
      runTask: async () => ({ text: "unused" }),
    });
    expect(bgCalls).toEqual([{ agent: "research", prompt: "check cache" }]);
    expect(notices.some((n) => n.text.includes("#sa-9"))).toBe(true);

    notices.length = 0;
    await handleSubagentSlashCommand({
      rawArgs: "@research summarize architecture",
      ctx: slashCtx,
      historyStore,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      publishResultCard: (text, result) => {
        publishedCards.push({ text, result });
        return true;
      },
      runTask: async () => ({
        text: "[subagent] ok",
        result: {
          status: "completed",
          summary: "Architecture looks clean.",
          turnsUsed: 2,
          durationMs: 400,
          toolsAllowed: ["read"],
          capability: "readonly",
          agent: "research",
          loadedSkills: [],
          mutated: false,
        },
      }),
    });
    expect(publishedCards).toHaveLength(1);
    expect(notices.map((n) => n.text)).toEqual(["Starting isolated subagent @research..."]);

    // When publishResultCard fails (returns false), slash command falls back to notify
    notices.length = 0;
    await handleSubagentSlashCommand({
      rawArgs: "@research fallback check",
      ctx: slashCtx,
      historyStore,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      publishResultCard: () => false,
      runTask: async () => ({
        text: "[subagent] fallback text",
        result: {
          status: "completed",
          summary: "Fallback ok.",
          turnsUsed: 1,
          durationMs: 100,
          toolsAllowed: ["read"],
          capability: "readonly",
          agent: "research",
          loadedSkills: [],
          mutated: false,
        },
      }),
    });
    expect(notices.some((n) => n.text.includes("[subagent] fallback text"))).toBe(true);

    // 5) Force-closing dashboard aborts in-flight nested inline effort picker & ctx.ui.select signal cleanly
    let capturedSignal: AbortSignal | undefined;
    let activeCloser: (() => void) | null = null;
    let abortCustomCalls = 0;
    const abortCtx = {
      hasUI: true,
      mode: "tui",
      modelRegistry: {
        getAll: () => [{ provider: "openai", id: "gpt-5" }],
        hasConfiguredAuth: () => true,
      },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
      ui: {
        notify() {},
        setStatus() {},
        setEditorText() {},
        select(_title: string, _options: string[], opts?: { signal?: AbortSignal }) {
          capturedSignal = opts?.signal;
          return new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
            queueMicrotask(() => activeCloser?.()); // deterministically force-close once select is active
          });
        },
        async custom<T>(factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => TeaSubagentDashboard): Promise<T> {
          abortCustomCalls += 1;
          if (abortCustomCalls > 1) {
            return await new Promise<T>((resolve) => {
              const ep = factory({ requestRender() {} }, ANSI_THEME, {}, resolve);
              ep.handleInput("\r"); // confirm effort -> proceeds to in-flight save-target ui.select
            });
          }
          return await new Promise<T>((resolve) => {
            const panel = factory({ requestRender() {} }, ANSI_THEME, {}, (val) => resolve(val));
            panel.handleInput("2"); // Agents tab
            panel.handleInput("j"); // @code-reviewer (role-scoped effort prompts save-target select)
            panel.handleInput("e"); // start in-flight effort picker -> save-target select
          });
        },
      },
    } as unknown as ExtensionContext;

    await openSubagentDashboard({
      pi,
      ctx: abortCtx,
      bgManager: new BackgroundSubagentManager(new Map()),
      loadData: () => makeDashboardFixture(),
      setActiveCloser: (closer) => {
        activeCloser = closer;
      },
    });
    expect(capturedSignal?.aborted).toBe(true);

    // 5b) Force-closing dashboard while nested inline effort picker itself is open cancels it immediately
    let effortModalResult: unknown = null;
    let modalAbortCalls = 0;
    let activeCloser2: (() => void) | null = null;
    const abortPickerCtx = {
      ...abortCtx,
      ui: {
        ...abortCtx.ui,
        async custom<T>(factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => TeaSubagentDashboard): Promise<T> {
          modalAbortCalls += 1;
          if (modalAbortCalls > 1) {
            return await new Promise<T>((resolve) => {
              factory({ requestRender() {} }, ANSI_THEME, {}, (val) => {
                effortModalResult = val;
                resolve(val);
              });
              queueMicrotask(() => activeCloser2?.());
            });
          }
          return await new Promise<T>((resolve) => {
            const panel = factory({ requestRender() {} }, ANSI_THEME, {}, (val) => resolve(val));
            panel.handleInput("2");
            panel.handleInput("e");
          });
        },
      },
    } as unknown as ExtensionContext;
    await openSubagentDashboard({
      pi,
      ctx: abortPickerCtx,
      bgManager: new BackgroundSubagentManager(new Map()),
      loadData: () => makeDashboardFixture(),
      setActiveCloser: (closer) => {
        activeCloser2 = closer;
      },
    });
    expect(effortModalResult).toEqual({ kind: "cancel" });

    // 6) Unknown initialRunId in interactive TUI notifies warning instead of silently opening list tab
    const missingNotices: Array<{ text: string; level: string }> = [];
    let customOpened = false;
    await openSubagentDashboard({
      pi,
      ctx: {
        ...abortCtx,
        ui: {
          ...abortCtx.ui,
          notify(text: string, level = "info") {
            missingNotices.push({ text, level });
          },
          async custom() {
            customOpened = true;
            return { kind: "close" };
          },
        },
      } as unknown as ExtensionContext,
      bgManager: new BackgroundSubagentManager(new Map()),
      loadData: () => makeDashboardFixture(),
      initialRunId: "nonexistent-run",
    });
    expect(customOpened).toBe(false);
    expect(missingNotices).toEqual([{ text: 'No subagent run found with id "nonexistent-run".', level: "warning" }]);
  });

  it("renders unnumbered tabs and tracks foreground single & parallel runs live in /agents dashboard", async () => {
    const tracker = new ForegroundSubagentTracker();
    const bgManager = new BackgroundSubagentManager(new Map());
    const historyStore = new SubagentRunHistoryStore();
    const effective = {
      subagents: { defaultCapability: "readonly", profiles: {} },
    } as never;
    const mounted = { agents: [], byName: new Map(), warnings: [] };
    const ctx = {
      model: { provider: "openai", id: "gpt-5" },
      sessionManager: { getEntries: () => [], getBranch: () => [] },
    } as unknown as ExtensionContext;

    // 1) Foreground single run appears in /agents Runs tab (not 0), preserves maxTurns, stoppable=false, unnumbered tabs
    const handle = tracker.start({
      role: "code-reviewer",
      capability: "readonly-shell",
      prompt: "Audit live diff",
      model: "openai/gpt-5",
      effort: "high",
      maxTurns: 12,
      detail: "grep /auth/ src/",
    });
    handle.updateFromProgress({
      kind: "subagent_progress",
      turn: 2,
      toolCalls: 3,
      usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [{ toolName: "read", detail: "src/index.ts", status: "running" }],
      preview: "Reviewing diff live...",
    });

    const data = buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker: tracker });
    expect(data.running).toHaveLength(1);
    expect(data.running[0]?.id).toBe(handle.id);
    expect(data.running[0]?.maxTurns).toBe(12);
    expect(data.running[0]?.stoppable).toBe(false);

    const state = new SubagentDashboardState(data);
    const rendered = renderSubagentDashboard(state, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(rendered).toContain("[Runs (1 running/1)]");
    expect(rendered).toContain("Agents (1)");
    expect(rendered).toContain("Settings");
    expect(rendered).not.toContain("1 Runs");
    expect(rendered).not.toContain("2 Agents");
    expect(rendered).not.toContain("3 Settings");
    expect(rendered).toContain(`#${handle.id}`);
    expect(rendered).not.toContain("x stop");
    // Pressing 'x' on non-stoppable foreground run does nothing
    expect(state.handleInput("x")).toBeNull();
    // Detail view shows live steps/preview and also omits 'x stop'
    state.handleInput("\r");
    const detail = renderSubagentDashboard(state, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(detail).toContain("Reviewing diff live...");
    expect(detail).not.toContain("x stop");
    expect(state.handleInput("x")).toBeNull();

    // Finishing foreground run removes it from running and maps completedIdMap for detail handoff
    handle.finish("run-42");
    expect(tracker.listRunning()).toEqual([]);
    expect(tracker.getCompletedHistoryIdMap()[handle.id]).toBe("run-42");

    // 2) Parallel workers appear individually, stay anchored across terminal syncProgress, and hand off to history on finishAll
    const parallelSpecs = [
      { id: "sec", request: { prompt: "audit auth", cwd: "/repo", agentDir: "/tea", capability: "readonly" as const, agentName: "security" } },
      { id: "perf", request: { prompt: "audit perf", cwd: "/repo", agentDir: "/tea", capability: "readonly" as const } },
    ];
    const instrumented = instrumentParallelSpecsForTracker(tracker, parallelSpecs);
    instrumented.syncProgress({
      total: 2,
      completed: 0,
      failed: 0,
      running: 1,
      queued: 1,
      startedAt: Date.now(),
      tasks: [
        { id: "sec", agent: "security", capability: "readonly", state: "running" },
        { id: "perf", capability: "readonly", state: "queued" },
      ],
    });
    expect(tracker.listRunning().map((r) => r.role)).toEqual(["security"]);
    const secFgId = tracker.listRunning()[0]!.id;
    instrumented.specs[0]?.request.onActivity?.({
      kind: "tool_call",
      turn: 1,
      toolName: "grep",
      detail: "/secret/ src/",
    });
    expect(tracker.listRunning()[0]?.toolCalls).toBe(1);

    // Inspect running parallel worker in detail view; terminal syncProgress keeps it anchored until finishAll hands off
    const parallelDash = new SubagentDashboardState(
      buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker: tracker }),
    );
    parallelDash.handleInput("\r");
    expect(parallelDash.snapshot.view).toBe("detail");
    expect(parallelDash.snapshot.selectedRun?.item.id).toBe(secFgId);

    instrumented.syncProgress({
      total: 2,
      completed: 1,
      failed: 0,
      running: 1,
      queued: 0,
      startedAt: Date.now(),
      tasks: [
        { id: "sec", agent: "security", capability: "readonly", state: "completed" },
        { id: "perf", capability: "readonly", state: "running" },
      ],
    });
    parallelDash.updateData(
      buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker: tracker }),
    );
    expect(parallelDash.snapshot.view).toBe("detail");
    expect(parallelDash.snapshot.selectedRun?.item.id).toBe(secFgId);

    // Persist history then finishAll -> detail view smoothly hands off from fg-id to persisted history run id
    const savedSec = historyStore.record({
      role: "security",
      agent: "security",
      capability: "readonly",
      cwd: "/repo",
      prompt: "audit auth",
      status: "completed",
      summary: "Security audit clean.",
      turnsUsed: 1,
      durationMs: 250,
      toolCalls: 1,
      usage: createEmptySubagentUsage(),
      steps: [],
      mutated: false,
      completedAt: Date.now(),
      messages: [],
    });
    instrumented.finishAll([savedSec.id, undefined]);
    expect(tracker.listRunning()).toEqual([]);
    parallelDash.updateData(
      buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker: tracker }),
    );
    expect(parallelDash.snapshot.view).toBe("detail");
    expect(parallelDash.snapshot.selectedRun?.kind).toBe("history");
    expect(parallelDash.snapshot.selectedRun?.item.id).toBe(savedSec.id);

    // 3) Stale callbacks after resetSession() never resurrect running entries or pollute completedHistoryIds
    const staleSingle = trackSingleSubagentActivity(tracker, parallelSpecs[0]!.request, "wf:node-1");
    const staleParallel = instrumentParallelSpecsForTracker(tracker, parallelSpecs);
    tracker.resetSession();
    expect(tracker.listRunning()).toEqual([]);
    staleSingle.onActivity({ kind: "tool_call", turn: 1, toolName: "read", detail: "a.ts" });
    staleSingle.handle.finish("stale-run-id");
    staleParallel.syncProgress({
      total: 2,
      completed: 0,
      failed: 0,
      running: 1,
      queued: 1,
      startedAt: Date.now(),
      tasks: [
        { id: "sec", agent: "security", capability: "readonly", state: "running" },
        { id: "perf", capability: "readonly", state: "queued" },
      ],
    });
    staleParallel.specs[0]?.request.onActivity?.({ kind: "tool_call", turn: 1, toolName: "read", detail: "b.ts" });
    staleParallel.finishAll(["stale-parallel-id", undefined]);
    expect(tracker.listRunning()).toEqual([]);
    expect(tracker.getCompletedHistoryIdMap()).toEqual({});

    // 4) ForegroundSubagentTracker.createScopedSignal aborts on resetSession() and marks scope stale
    const parentCtrl = new AbortController();
    const scopedA = tracker.createScopedSignal(parentCtrl.signal);
    const scopedB = tracker.createScopedSignal(undefined);
    expect(scopedA.signal.aborted).toBe(false);
    expect(scopedB.signal.aborted).toBe(false);
    expect(scopedB.isCurrent()).toBe(true);
    tracker.resetSession();
    expect(scopedA.signal.aborted).toBe(true);
    expect(scopedB.signal.aborted).toBe(true);
    expect(scopedB.isCurrent()).toBe(false);
    scopedA.dispose();
    scopedB.dispose();
  });

  it("scales detail viewport with terminal height, adapts PageDown step, and preserves Esc on 60-col panes", () => {
    const summaryLines = Array.from({ length: 100 }, (_, i) => `summary-line-${i + 1}`).join("\n");
    const data: SubagentDashboardData = {
      running: [],
      history: [
        {
          id: "run-1",
          role: "explorer",
          capability: "readonly",
          cwd: "/repo",
          prompt: "inspect architecture",
          status: "done",
          summary: summaryLines,
          turnsUsed: 2,
          durationMs: 1200,
          toolCalls: 3,
          usage: createEmptySubagentUsage(),
          steps: [],
          mutated: false,
          resumedCount: 0,
          completedAt: Date.now() - 1000,
          messages: [{ role: "user", content: "inspect architecture" }],
        },
      ],
      agents: [
        {
          name: "default",
          isDefault: true,
          capability: "readonly",
          modelLabel: "openai/gpt-5",
          effortLabel: "medium",
          effortPolicy: "config",
          description: "default",
        },
      ],
      settings: {
        defaultModelLabel: "openai/gpt-5",
        defaultEffortLabel: "medium",
        sessionOverrideCount: 1,
        defaultTimeoutSec: 3600,
      },
    };

    const state = new SubagentDashboardState(data, "run-1");
    const tall = renderSubagentDashboard(state, 80, ANSI_THEME, () => Date.now(), { terminalRows: 56 });
    const short = renderSubagentDashboard(state, 80, ANSI_THEME, () => Date.now(), { terminalRows: 14 });
    expect(tall.length).toBeGreaterThan(28);
    expect(short.length).toBeLessThanOrEqual(12);

    // Dynamic PageDown steps by tall detail viewport rather than hardcoded 8
    renderSubagentDashboard(state, 80, ANSI_THEME, () => Date.now(), { terminalRows: 56 });
    state.handleInput("g");
    expect(state.snapshot.detailScroll).toBe(0);
    state.handleInput("\x1b[6~"); // PageDown
    expect(state.snapshot.detailScroll).toBeGreaterThan(20);

    // Narrow 60-col detail and agents tabs preserve Esc
    const narrowDetail = renderSubagentDashboard(state, 60, ANSI_THEME, () => Date.now(), { terminalRows: 24 });
    expect(narrowDetail.every((l) => measureVisibleWidth(l) <= 60)).toBe(true);
    expect(stripAnsi(narrowDetail.at(-2) ?? "")).toContain("Esc back");

    state.handleInput("\x1b"); // list
    state.handleInput("2"); // agents tab
    const narrowAgents = renderSubagentDashboard(state, 60, ANSI_THEME, () => Date.now(), { terminalRows: 24 });
    expect(narrowAgents.every((l) => measureVisibleWidth(l) <= 60)).toBe(true);
    expect(stripAnsi(narrowAgents.at(-2) ?? "")).toContain("Esc close");

    // Non-positive terminalRows falls back to default 5 agents; short 12-row terminal stays bounded
    const manyAgentsData: SubagentDashboardData = {
      ...data,
      agents: Array.from({ length: 10 }, (_, i) => ({
        name: `role-${i + 1}`,
        isDefault: false,
        capability: "readonly",
        modelLabel: "openai/gpt-5",
        effortLabel: "medium",
        effortPolicy: "config",
        description: `Agent description ${i + 1}`,
      })),
    };
    const manyState = new SubagentDashboardState(manyAgentsData);
    manyState.handleInput("2"); // agents tab
    const defaultAgents = renderSubagentDashboard(manyState, 80, ANSI_THEME, () => Date.now());
    const zeroRowAgents = renderSubagentDashboard(manyState, 80, ANSI_THEME, () => Date.now(), { terminalRows: 0 });
    expect(zeroRowAgents).toEqual(defaultAgents);
    const short12Agents = renderSubagentDashboard(manyState, 80, ANSI_THEME, () => Date.now(), { terminalRows: 12 });
    expect(short12Agents.length).toBeLessThanOrEqual(10);
  });

  it("supports tab bar click, list wheel/PageDown/Home/End, run row drill-in click, and agent focus-then-launch click", () => {
    const data: SubagentDashboardData = {
      running: [],
      history: Array.from({ length: 10 }, (_, i) => ({
        id: `run-${i + 1}`,
        role: "explorer",
        capability: "readonly" as const,
        cwd: "/repo",
        prompt: `task ${i + 1}`,
        status: "done",
        summary: `result ${i + 1}`,
        turnsUsed: 1,
        durationMs: 500,
        toolCalls: 1,
        usage: createEmptySubagentUsage(),
        steps: [],
        mutated: false,
        resumedCount: 0,
        completedAt: Date.now() - 1000,
        messages: [],
      })),
      agents: [
        { name: "default", isDefault: true, capability: "readonly", modelLabel: "openai/gpt-5", effortLabel: "medium", effortPolicy: "config", description: "Default role" },
        { name: "reviewer", isDefault: false, capability: "readonly", modelLabel: "openai/gpt-5", effortLabel: "high", effortPolicy: "config", description: "Code reviewer" },
      ],
      settings: { defaultModelLabel: "openai/gpt-5", defaultEffortLabel: "medium", sessionOverrideCount: 0, defaultTimeoutSec: 3600 },
    };
    let action: unknown = null;
    const panel = new TeaSubagentDashboard(data, { requestRender: () => {}, terminal: { rows: 30 } }, ANSI_THEME, (a) => {
      action = a;
    });

    const runLines = panel.render(80).map(stripAnsi);
    panel.handleInput("G");
    expect(panel.state.snapshot.runIndex).toBe(9);
    panel.handleInput("g");
    expect(panel.state.snapshot.runIndex).toBe(0);
    expect(panel.handleMouse({ type: "wheel", wheelDelta: 1 })).toEqual({ handled: true });
    expect(panel.state.snapshot.runIndex).toBe(1);

    // Hover moves › cursor to run-3 without opening detail, then click run-2 opens detail view
    const rowRun3 = runLines.findIndex((l) => l.includes("#run-3"));
    expect(rowRun3).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "move", button: "none", x: 10, y: rowRun3 })).toEqual({ handled: true, render: true });
    expect(panel.state.snapshot.runIndex).toBe(2);
    expect(panel.state.snapshot.view).toBe("list");
    const rowRun2 = runLines.findIndex((l) => l.includes("#run-2"));
    expect(rowRun2).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "click", button: "left", x: 10, y: rowRun2 })).toEqual({ handled: true });
    expect(panel.state.snapshot.view).toBe("detail");
    expect(panel.state.snapshot.selectedRun?.item.id).toBe("run-2");

    // Back to list and click Agents tab on row 1
    panel.handleInput("b");
    const listLines = panel.render(80).map(stripAnsi);
    const agentsTabX = listLines[1]!.indexOf("Agents");
    expect(agentsTabX).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "click", button: "left", x: agentsTabX + 1, y: 1 })).toEqual({ handled: true });
    expect(panel.state.snapshot.tab).toBe("agents");

    // Click @reviewer once to focus, click again to prefill_launch
    const agentLines = panel.render(80).map(stripAnsi);
    const reviewerRow = agentLines.findIndex((l) => l.includes("@reviewer"));
    expect(reviewerRow).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "click", button: "left", x: 8, y: reviewerRow })).toEqual({ handled: true });
    expect(panel.state.snapshot.agentIndex).toBe(1);
    expect(action).toBeNull();
    expect(panel.handleMouse({ type: "click", button: "left", x: 8, y: reviewerRow })).toEqual({ handled: true });
    expect(action).toEqual({ kind: "prefill_launch", agentName: "reviewer" });
    panel.dispose();
  });

  it("passes dashboardRunId (not widget key) when clicking tea-subagents dock rows", async () => {
    const { registerSubagentWidgetOpener, syncActiveSubagentsWidget } = await import("../../src/extensions/subagent/subagent-ui.js");
    const activated: Array<string | undefined> = [];
    let widget: { render(w: number): string[]; handleMouse?(e: unknown): unknown; dispose?(): void } | undefined;
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        setStatus: () => {},
        setWidget: (_key: string, factory: unknown) => {
          if (typeof factory === "function") widget = factory({ requestRender: () => {} }, ANSI_THEME);
        },
      },
    } as unknown as ExtensionContext;
    registerSubagentWidgetOpener(ctx, (_c, runId) => activated.push(runId));
    const activeRuns = new Map([
      ["bg:sa-1", { id: "bg:sa-1", dashboardRunId: "sa-1", role: "@explorer [sa-1]", detail: "reading", startedAt: Date.now() }],
      ["call-par", { id: "call-par", role: "parallel(2)", detail: "1/2 done", startedAt: Date.now() }],
    ]);
    syncActiveSubagentsWidget(ctx, activeRuns);
    expect(widget).toBeDefined();
    expect(widget!.handleMouse?.({ type: "click", button: "left", x: 4, y: 0 })).toEqual({ handled: true });
    expect(widget!.handleMouse?.({ type: "click", button: "left", x: 4, y: 1 })).toEqual({ handled: true });
    expect(activated).toEqual(["sa-1", undefined]);
    widget?.dispose?.();
  });

  it("supports live steering via dashboard 's' key (in-place input & prefill fallback) and /agents steer command + completions", async () => {
    const baseFixture = makeDashboardFixture();
    const fixture: SubagentDashboardData = {
      ...baseFixture,
      running: [{ ...baseFixture.running[0]!, steerable: true }],
    };

    // State machine & render hints for steerable running subagent
    const state = new SubagentDashboardState(fixture);
    const listPlain = renderSubagentDashboard(state, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(listPlain).toContain("s steer");
    expect(state.handleInput("s")).toEqual({ kind: "steer_running", runId: "bg-1", role: "code-reviewer" });

    // Also works inside Detail view
    state.openRunDetailAt(0);
    const detailPlain = renderSubagentDashboard(state, 90, ANSI_THEME).map(stripAnsi).join("\n");
    expect(detailPlain).toContain("s steer");
    expect(state.handleInput("s")).toEqual({ kind: "steer_running", runId: "bg-1", role: "code-reviewer" });

    // Non-steerable running item ignores 's'
    const nonSteerable = makeDashboardFixture();
    const stateNoSteer = new SubagentDashboardState(nonSteerable);
    expect(stateNoSteer.handleInput("s")).toBeNull();

    // ForegroundSubagentTracker attachSteer + steer + completions + /agents steer command
    const fgTracker = new ForegroundSubagentTracker();
    const steeredMessages: string[] = [];
    const handle = fgTracker.start({ role: "scout", capability: "readonly", prompt: "Audit src/" });
    expect(fgTracker.listRunning()[0]?.steerable).toBe(false);
    expect(await fgTracker.steer(handle.id, "narrow scope")).toEqual({
      ok: false,
      error: `Subagent #${handle.id} is still initializing; retry in a moment.`,
    });
    handle.attachSteer({
      steer: async (text) => {
        steeredMessages.push(text);
        return { ok: true };
      },
    });
    expect(fgTracker.listRunning()[0]?.steerable).toBe(true);

    const completions = getSubagentArgumentCompletions(
      "steer ",
      { roles: ["scout"], models: [] },
      { listSteerable: () => fgTracker.listRunning().filter((r) => r.steerable) },
    );
    expect(completions?.map((c) => c.value)).toEqual([`steer ${handle.id}`]);

    const notices: Array<{ msg: string; level: string }> = [];
    const mockCtx = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      ui: {
        notify: (msg: string, level = "info") => notices.push({ msg, level }),
        setEditorText: () => {},
      },
    } as unknown as ExtensionContext;

    await handleSubagentSlashCommand({
      rawArgs: `steer #${handle.id} focus on auth.ts`,
      ctx: mockCtx,
      historyStore: new SubagentRunHistoryStore(),
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      steerRunning: (id, text) => fgTracker.steer(id, text),
      runTask: async () => ({ text: "" }),
    });
    expect(steeredMessages).toEqual(["focus on auth.ts"]);
    expect(notices.some((n) => n.msg.includes(`Queued steering message for #${handle.id}`))).toBe(true);

    // Dashboard in-place ctx.ui.input keeps panel open while steering
    const bgManager = new BackgroundSubagentManager(new Map());
    const editorPrefills: string[] = [];
    let panelInstance: TeaSubagentDashboard | null = null;
    const tuiCtxWithInput = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      ui: {
        notify: (msg: string, level = "info") => notices.push({ msg, level }),
        setEditorText: (t: string) => editorPrefills.push(t),
        input: async () => "check edge cases too",
        custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaSubagentDashboard) =>
          new Promise((resolve) => {
            panelInstance = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, resolve);
          }),
      },
    } as unknown as ExtensionContext;
    const openPromise = openSubagentDashboard({
      pi: {} as ExtensionAPI,
      ctx: tuiCtxWithInput,
      bgManager,
      foregroundTracker: fgTracker,
      loadData: () => ({
        running: fgTracker.listRunning(),
        history: [],
        agents: [],
        settings: { defaultModelLabel: "m", defaultEffortLabel: "medium", sessionOverrideCount: 0, defaultTimeoutSec: 3600 },
      }),
    });
    expect(panelInstance).not.toBeNull();
    panelInstance!.handleInput("s");
    await new Promise((r) => setTimeout(r, 20));
    expect(steeredMessages).toEqual(["focus on auth.ts", "check edge cases too"]);
    expect(editorPrefills).toEqual([]);
    panelInstance!.forceClose();
    await openPromise;

    // Without ctx.ui.input, pressing 's' closes and prefills `/agents steer #<id> `
    const tuiCtxNoInput = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      ui: {
        notify: () => {},
        setEditorText: (t: string) => editorPrefills.push(t),
        custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaSubagentDashboard) =>
          new Promise((resolve) => {
            panelInstance = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, resolve);
          }),
      },
    } as unknown as ExtensionContext;
    const prefillPromise = openSubagentDashboard({
      pi: {} as ExtensionAPI,
      ctx: tuiCtxNoInput,
      bgManager,
      foregroundTracker: fgTracker,
      loadData: () => ({
        running: fgTracker.listRunning(),
        history: [],
        agents: [],
        settings: { defaultModelLabel: "m", defaultEffortLabel: "medium", sessionOverrideCount: 0, defaultTimeoutSec: 3600 },
      }),
    });
    panelInstance!.handleInput("s");
    await prefillPromise;
    expect(editorPrefills).toEqual([`/agents steer #${handle.id} `]);

    // Sanitizes escape-only & secret-bearing steer errors in slash and dashboard modal paths
    const errNotices: string[] = [];
    const secretToken = `ghp_${"S".repeat(36)}`;
    const errCtx = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      ui: {
        notify: (msg: string) => errNotices.push(msg),
        setEditorText: () => {},
        input: async () => { throw new Error(`\x1b[31m\u202eboom ${secretToken}`); },
        custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaSubagentDashboard) =>
          new Promise((resolve) => {
            panelInstance = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, resolve);
          }),
      },
    } as unknown as ExtensionContext;
    await handleSubagentSlashCommand({
      rawArgs: `steer #${handle.id} hello`,
      ctx: errCtx,
      historyStore: new SubagentRunHistoryStore(),
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      steerRunning: async () => ({ ok: false, error: "\x1b]0;pwn\x07" }),
      runTask: async () => ({ text: "" }),
    });
    expect(errNotices[0]).toBe("Failed to steer subagent.");

    const errModalPromise = openSubagentDashboard({
      pi: {} as ExtensionAPI,
      ctx: errCtx,
      bgManager,
      foregroundTracker: fgTracker,
      loadData: () => ({
        running: fgTracker.listRunning(),
        history: [],
        agents: [],
        settings: { defaultModelLabel: "m", defaultEffortLabel: "medium", sessionOverrideCount: 0, defaultTimeoutSec: 3600 },
      }),
    });
    panelInstance!.handleInput("s");
    await new Promise((r) => setTimeout(r, 20));
    panelInstance!.forceClose();
    await errModalPromise;
    expect(errNotices[1]).toContain("Failed to steer subagent");
    expect(errNotices[1]).not.toContain("\x1b[");
    expect(errNotices[1]).not.toContain("\u202e");
    expect(errNotices[1]).not.toContain(secretToken);

    // Detached liveController reports no longer accepting steering instead of still initializing
    handle.attachSteer(null);
    expect(await fgTracker.steer(handle.id, "after detach")).toEqual({
      ok: false,
      error: `Subagent #${handle.id} is no longer accepting steering.`,
    });

    handle.finish();
  });

  it("batches busy background subagent completions via turn_end steer, renders batch cards, parks on abort, and suppresses consumed resume runs", async () => {
    const repo = makeTempDir("tea-bg-sub-proj-");
    const agentDir = makeTempDir("tea-bg-sub-home-");
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
    const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = { get: async () => runtime } as unknown as SessionModelRuntimeCache;

    let idle = false;
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const sent: Array<{ msg: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    const renderers = new Map<string, (message: unknown, options: unknown, theme: unknown) => { render(w: number): string[] }>();
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      sendMessage(msg: Record<string, unknown>, opts: Record<string, unknown>) {
        sent.push({ msg, opts });
      },
      appendUsage() {},
      registerMessageRenderer(
        customType: string,
        renderer: (message: unknown, options: unknown, theme: unknown) => { render(w: number): string[] },
      ) {
        renderers.set(customType, renderer);
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: repo,
      mode: "tui",
      hasUI: true,
      isIdle: () => idle,
      ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
    } as unknown as ExtensionContext;

    const emit = async (event: string, payload: unknown = {}) => {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    };

    registerBackgroundSubagentRenderer(pi);
    const bgManager = new BackgroundSubagentManager(activeRuns, { pi });
    const makeStreamFn = (text: string) => (m: unknown) => {
      const mod = m as { api: string; provider: string; id: string };
      const msg = {
        role: "assistant",
        content: [{ type: "text", text }],
        api: mod.api,
        provider: mod.provider,
        model: mod.id,
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "done", reason: "stop", message: msg };
        },
        result: async () => msg,
      };
    };

    bgManager.launch({
      request: { prompt: "audit one", cwd: repo, agentDir, agentName: "explorer", capability: "readonly", model, streamFn: makeStreamFn("Finding Alpha.") },
      skipped: [],
      ctx,
      pi,
      historyStore,
      runtimeCache,
    });
    bgManager.launch({
      request: { prompt: "audit two", cwd: repo, agentDir, agentName: "reviewer", capability: "readonly", model, streamFn: makeStreamFn("Finding Beta.") },
      skipped: [],
      ctx,
      pi,
      historyStore,
      runtimeCache,
    });

    const deadline = Date.now() + 5000;
    while (bgManager.listRunning().length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bgManager.listRunning()).toEqual([]);
    // Busy session does not fire followUp immediately.
    expect(sent).toHaveLength(0);

    // Completed turn_end merges both into one steer batch.
    await emit("turn_end", { outcome: "completed" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "steer" });
    expect(sent[0]!.msg.customType).toBe(BG_SUBAGENT_RESULT_MESSAGE_TYPE);
    expect(String(sent[0]!.msg.content)).toContain("Finding Alpha.");
    expect(String(sent[0]!.msg.content)).toContain("Finding Beta.");
    expect(sent[0]!.msg.details).toMatchObject({ batch: true, count: 2 });

    // Batch renderer draws both subagent cards cleanly when collapsed and expanded.
    const renderer = renderers.get(BG_SUBAGENT_RESULT_MESSAGE_TYPE)!;
    const expandedText = renderer(sent[0]!.msg, { expanded: true }, ANSI_THEME).render(100).map(stripAnsi).join("\n");
    expect(expandedText).toContain("Finding Alpha.");
    expect(expandedText).toContain("Finding Beta.");

    // Esc abort before message_end parks the batch quietly via nextTurn.
    await emit("agent_settled", { aborted: true });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.opts).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });
    await emit("message_end", {
      message: { role: "custom", customType: BG_SUBAGENT_RESULT_MESSAGE_TYPE, details: sent[1]!.msg.details },
    });

    // Launching a 3rd run while busy and marking its runId consumed (simulating resume) suppresses notification.
    const third = bgManager.launch({
      request: { prompt: "audit three", cwd: repo, agentDir, agentName: "explorer", capability: "readonly", model, streamFn: makeStreamFn("Finding Gamma.") },
      skipped: [],
      ctx,
      pi,
      historyStore,
      runtimeCache,
    });
    expect(third.ok).toBe(true);
    const deadline3 = Date.now() + 5000;
    while (bgManager.listRunning().length > 0 && Date.now() < deadline3) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const runId3 = third.ok ? bgManager.getCompletedHistoryIdMap()[third.bgId] : undefined;
    expect(runId3).toBeTruthy();
    bgManager.markConsumedByRunId(runId3);
    idle = true;
    await emit("turn_end", { outcome: "completed" });
    await emit("agent_settled", { aborted: false });
    expect(sent).toHaveLength(2);
  });

  it("renders a 1:1 box-drawing light-flow tree rail alongside wide Runs lists, collapses on narrow panes, and gates animation ticks on effectsMode", async () => {
    const now = 100_000;
    const base = makeDashboardFixture();
    const runningActive = { ...base.running[0]!, id: "bg-1", startedAt: now - 8_000, lastActivityAt: now - 1_000 };
    const runningIdle = { ...base.running[0]!, id: "bg-2", role: "explorer", startedAt: now - 45_000, lastActivityAt: now - FLOW_RAIL_IDLE_WARN_MS - 5_000 };
    const doneRecent = { ...base.history[0]!, id: "10", status: "completed" as const, completedAt: now - 400 };
    const errored = { ...base.history[0]!, id: "11", status: "error" as const, completedAt: now - 30_000 };
    const state = new SubagentDashboardState({
      ...base,
      running: [runningActive, runningIdle],
      history: [doneRecent, errored],
    });

    // TrueColor theme adapter exercises OKLCH palette adaptation for both dark and light appearances
    const makeTruecolorTheme = (appearance: "dark" | "light"): FooterThemeAdapter => ({
      appearance,
      fg(color, text) {
        const map: Record<FooterThemeColor, string> = {
          accent: "255;59;48",
          border: "185;48;39",
          borderAccent: "255;59;48",
          borderMuted: "120;37;33",
          success: "164;198;172",
          error: "255;125;136",
          warning: "255;192;116",
          muted: "191;180;179",
          dim: "153;148;151",
          text: appearance === "light" ? "34;30;30" : "232;230;229",
        };
        return `\x1b[38;2;${map[color] ?? "232;230;229"}m${text}\x1b[0m`;
      },
      bold: (text) => `\x1b[1m${text}\x1b[0m`,
    });

    // Narrow width (< 84) omits the flow rail; ultra-narrow (< 20) never overflows; wide widths (>= 84) render crisp box-drawing tree with zero wrapped rows
    const narrow = renderSubagentDashboard(state, FLOW_RAIL_MIN_PANEL_WIDTH - 4, ANSI_THEME, () => now);
    expect(narrow.map(stripAnsi).join("\n")).not.toContain("◈━┳");
    const ultraNarrow = renderSubagentDashboard(state, 16, ANSI_THEME, () => now);
    expect(ultraNarrow.every((l) => measureVisibleWidth(l) <= 16)).toBe(true);

    for (const appearance of ["dark", "light"] as const) {
      const theme = makeTruecolorTheme(appearance);
      for (const cols of [FLOW_RAIL_MIN_PANEL_WIDTH, 100, 128]) {
        const lines = renderSubagentDashboard(state, cols, theme, () => now, { effectsMode: "power" });
        expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
        const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
        expect(vt.wrappedRows).toEqual([]);
        const plain = vt.rows.join("\n");
        expect(plain).not.toMatch(/[\u2801-\u28ff]/u);
        expect(plain).toContain("◈━┳");
        expect(plain).toContain("═◈═");
        expect(plain).toContain("╰ · · · · ×");
        expect(plain).toContain("#bg-1");
        expect(plain).toContain("#bg-2");
        expect(plain).toContain("#10");
        expect(plain).toContain("#11");
      }
    }

    // Active running rows advance between timestamps when enabled, and stay completely static when effectsMode === "off"
    const rows = state.snapshot.runRows;
    const darkTheme = makeTruecolorTheme("dark");
    const frameA = renderSubagentFlowRail({ rows, focusedIndex: 0, nowMs: now, theme: darkTheme, effectsMode: "power" });
    const frameB = renderSubagentFlowRail({ rows, focusedIndex: 0, nowMs: now + 320, theme: darkTheme, effectsMode: "power" });
    expect(frameA).toHaveLength(rows.length);
    expect(frameA.every((l) => measureVisibleWidth(l) === FLOW_RAIL_COLS)).toBe(true);
    expect(frameA.join("\n")).not.toBe(frameB.join("\n"));

    // Single-row layout omits vertical splitter and maintains exact column width
    const singleFrame = renderSubagentFlowRail({ rows: [rows[0]!], focusedIndex: 0, nowMs: now, theme: darkTheme, effectsMode: "power" });
    expect(singleFrame).toHaveLength(1);
    expect(measureVisibleWidth(singleFrame[0]!)).toBe(FLOW_RAIL_COLS);
    expect(stripAnsi(singleFrame[0]!)).toMatch(/^◈[━●]+▸ $/u);

    const offA = renderSubagentFlowRail({ rows, focusedIndex: 0, nowMs: now, theme: darkTheme, effectsMode: "off" });
    const offB = renderSubagentFlowRail({ rows, focusedIndex: 0, nowMs: now + 320, theme: darkTheme, effectsMode: "off" });
    expect(offA).toEqual(offB);
    expect(hasActiveFlowRailAnimation(rows, now, "power")).toBe(true);
    expect(hasActiveFlowRailAnimation(rows, now, "off")).toBe(false);
    expect(hasActiveFlowRailAnimation([rows[2]!], now, "power")).toBe(true);
    expect(hasActiveFlowRailAnimation([rows[2]!], now + FLOW_RAIL_SURGE_DURATION_MS + 50, "power")).toBe(false);

    // Dashboard ticker uses 80ms while animating wide active Runs, drops to 1000ms on < 84 cols or effectsMode="off", and clears on dispose
    vi.useFakeTimers();
    try {
      let renderCount = 0;
      const dash = new TeaSubagentDashboard(
        state.snapshot.data,
        { requestRender: () => { renderCount += 1; }, terminal: { rows: 32, columns: 100 } },
        darkTheme,
        () => {},
        undefined,
        undefined,
        "power",
      );
      vi.advanceTimersByTime(400);
      expect(renderCount).toBeGreaterThanOrEqual(4);

      // Narrow render (< 84 cols) drops back to 1000ms elapsed ticker even with effectsMode="power"
      dash.render(76);
      renderCount = 0;
      vi.advanceTimersByTime(400);
      expect(renderCount).toBe(0);
      vi.advanceTimersByTime(700);
      expect(renderCount).toBe(1);

      // Widening restores 80ms ticker; effectsMode="off" drops back to 1000ms
      dash.render(100);
      renderCount = 0;
      vi.advanceTimersByTime(320);
      expect(renderCount).toBeGreaterThanOrEqual(3);

      dash.setEffectsMode("off");
      renderCount = 0;
      vi.advanceTimersByTime(400);
      expect(renderCount).toBe(0);
      vi.advanceTimersByTime(700);
      expect(renderCount).toBe(1);

      // Modal pause suspends background ticks completely and resumes cleanly on unpause
      dash.setEffectsMode("power");
      dash.setModalPaused(true);
      renderCount = 0;
      vi.advanceTimersByTime(1500);
      expect(renderCount).toBe(0);
      dash.setModalPaused(false);
      renderCount = 0;
      vi.advanceTimersByTime(320);
      expect(renderCount).toBeGreaterThanOrEqual(3);

      dash.dispose();
      expect(vi.getTimerCount()).toBe(0);

      // Scrolled Runs window (active runs scrolled off-screen) drops 80ms flow tick to 1000ms while preserving rail alignment
      const scrolledData: SubagentDashboardData = {
        ...base,
        running: [runningActive],
        history: Array.from({ length: 12 }, (_, idx) => ({
          ...base.history[0]!,
          id: `h-${idx + 1}`,
          status: idx % 3 === 0 ? ("error" as const) : ("completed" as const),
          completedAt: now - 60_000 - idx * 1000,
        })),
      };
      let scrolledRenders = 0;
      const scrolledDash = new TeaSubagentDashboard(
        scrolledData,
        { requestRender: () => { scrolledRenders += 1; }, terminal: { rows: 16, columns: 100 } },
        darkTheme,
        () => {},
        undefined,
        undefined,
        "power",
      );
      scrolledDash.render(100);
      // Scroll cursor down to the bottom history row so running row #bg-1 is above win.start
      scrolledDash.handleInput("G");
      const scrolledLines = scrolledDash.render(100);
      expect(scrolledLines.every((l) => measureVisibleWidth(l) <= 100)).toBe(true);
      expect(scrolledLines.map(stripAnsi).join("\n")).toContain("above");
      scrolledRenders = 0;
      vi.advanceTimersByTime(400);
      expect(scrolledRenders).toBe(0);
      vi.advanceTimersByTime(700);
      expect(scrolledRenders).toBe(1);
      scrolledDash.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    // openSubagentDashboard honors NO_COLOR (stays muted even on live effects bus events) and applies bus updates when unmuted
    const busHandlers = new Map<string, (payload: unknown) => void>();
    const fakePi = {
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          busHandlers.set(name, fn);
          return () => { busHandlers.delete(name); };
        },
      },
    } as unknown as ExtensionAPI;
    const bgManager = new BackgroundSubagentManager(new Map());
    const makeDashCtx = (onPanel: (panel: TeaSubagentDashboard, done: (a: { kind: "close" }) => void) => void) =>
      ({
        cwd: process.cwd(),
        hasUI: true,
        mode: "tui",
        sessionManager: { getBranch: () => [], getEntries: () => [] },
        ui: {
          notify: () => {},
          setStatus: () => {},
          setEditorText: () => {},
          custom: async (factory: (...args: unknown[]) => unknown) =>
            await new Promise((resolve) => {
              const panel = factory({ requestRender: () => {}, terminal: { rows: 32, columns: 100 } }, darkTheme, {}, resolve) as TeaSubagentDashboard;
              onPanel(panel, resolve as (a: { kind: "close" }) => void);
            }),
        },
      }) as unknown as ExtensionContext;

    // With NO_COLOR=1, dashboard never subscribes to effects bus and stays static
    await openSubagentDashboard({
      pi: fakePi,
      ctx: makeDashCtx((panel, done) => {
        expect(busHandlers.size).toBe(0);
        const a = panel.render(100);
        expect(a.map(stripAnsi).join("\n")).toContain("◈━┳");
        done({ kind: "close" });
      }),
      bgManager,
      env: { NO_COLOR: "1", TERM: "xterm-256color" },
      loadData: () => state.snapshot.data,
    });

    // Without NO_COLOR, dashboard subscribes to effects bus and cleans up subscription on close
    await openSubagentDashboard({
      pi: fakePi,
      ctx: makeDashCtx((_panel, done) => {
        expect(busHandlers.size).toBe(1);
        const handler = [...busHandlers.values()][0]!;
        handler({ mode: "off" });
        handler({ mode: "power" });
        done({ kind: "close" });
      }),
      bgManager,
      env: { TERM: "xterm-256color" },
      loadData: () => state.snapshot.data,
    });
    expect(busHandlers.size).toBe(0);
  });
});
