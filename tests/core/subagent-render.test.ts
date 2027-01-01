import { ToolExecutionComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_SUBAGENT_STORED_STEPS,
  SubagentActivityLog,
  type SubagentLiveProgress,
  SubagentRunHistoryStore,
  extractAssistantSummary,
  extractResumableMessages,
  extractSanitizedStreamTail,
  sumSubagentUsageTokens,
} from "../../src/core/subagent-activity.js";
import { TeaSubagentDashboard } from "../../src/extensions/subagent/subagent-panel.js";
import type { ParallelReadonlySubagentsResult, ParallelSubagentsProgress } from "../../src/core/subagent-parallel.js";
import type { SubagentResult } from "../../src/core/subagent-policy.js";
import {
  formatSubagentDuration,
  renderActiveSubagentsWidgetLines,
  renderParallelCallLines,
  renderParallelResultLines,
  renderSubagentCallLines,
  renderSubagentResultLines,
} from "../../src/core/subagent-render.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { registerSubagentExtension } from "../../src/extensions/subagent/subagent-ext.js";
import {
  createSingleActivityUpdater,
  createSubagentBlinkController,
  formatHistoryEntryDetail,
  handleSubagentSlashCommand,
  normalizeTaskId,
  renderParallelCallComponent,
  renderSubagentCallComponent,
  renderSubagentResultComponent,
  syncActiveSubagentsWidget,
} from "../../src/extensions/subagent/subagent-ui.js";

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

const THEME: FooterThemeAdapter = {
  fg(color, text) {
    return `\x1b[${COLOR_CODES[color]}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

describe("subagent activity log and tree card renderer", () => {
  it("tracks bounded redacted tool steps, step durations, and cumulative assistant usage", () => {
    let now = 1000;
    const log = new SubagentActivityLog({ now: () => now, maxStoredSteps: 4 });
    const fakeSecret = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");

    for (let i = 1; i <= 6; i += 1) {
      log.recordToolCall("read", i === 6 ? `token=${fakeSecret}` : `src/file-${i}.ts`, `tc-${i}`);
      now += 150;
      log.recordToolResult("read", i === 5, `tc-${i}`);
    }

    expect(log.getTotalSteps()).toBe(6);
    const steps = log.getSteps();
    expect(steps).toHaveLength(4);
    expect(steps[0]?.detail).toBe("src/file-3.ts");
    expect(steps[2]?.status).toBe("error");
    expect(steps[2]?.durationMs).toBe(150);
    expect(steps[3]?.detail).toBe("[redacted secret]");
    expect(steps[3]?.detail).not.toContain(fakeSecret);

    expect(
      log.addMessageUsage({
        role: "assistant",
        usage: { input: 1200, output: 300, cacheRead: 4000, cacheWrite: 500, cost: { total: 0.015 } },
      }),
    ).toBe(true);
    expect(log.addMessageUsage({ role: "user", usage: { input: 999 } })).toBe(false);
    expect(sumSubagentUsageTokens(log.getUsage())).toBe(6000);
    expect(MAX_SUBAGENT_STORED_STEPS).toBe(20);
  });

  it("renders single subagent call, streaming tree card (+N earlier), collapsed card, and expanded card cleanly across widths", () => {
    const callLines = renderSubagentCallLines({ agent: "code-review", prompt: "Audit src/core/trust-ledger.ts" }, 90, THEME);
    expect(stripAnsi(callLines[0] ?? "")).toContain("○ Running @code-review");
    expect(stripAnsi(callLines[0] ?? "")).toContain("Audit src/core/trust-ledger.ts");
    const callFilled = renderSubagentCallLines({ agent: "code-review", prompt: "Audit" }, 90, THEME, { runningFilled: true });
    expect(callFilled[0]).toContain("\x1b[33m●\x1b[0m");

    const progress: SubagentLiveProgress = {
      kind: "subagent_progress",
      role: "code-review",
      capability: "readonly-shell",
      model: "prov/strong",
      effort: "xhigh",
      turn: 2,
      maxTurns: 8,
      startedAt: 1000,
      toolCalls: 5,
      usage: { input: 3000, output: 800, cacheRead: 10000, cacheWrite: 0, cost: 0.02 },
      steps: [
        { toolName: "read", detail: "src/a.ts", status: "done", durationMs: 80 },
        { toolName: "read", detail: "src/b.ts", status: "done", durationMs: 90 },
        { toolName: "grep", detail: "/verify/ src/", status: "done", durationMs: 120 },
        { toolName: "bash", detail: "git diff HEAD~1", status: "running" },
      ],
      totalSteps: 5,
    };

    const streaming = renderSubagentResultLines(
      { content: [{ type: "text", text: "running..." }], details: progress },
      { isPartial: true, expanded: false, now: () => 5200 },
      100,
      THEME,
    );
    expect(stripAnsi(streaming[0] ?? "")).toContain("○ Running @code-review");
    expect(stripAnsi(streaming[0] ?? "")).toContain("4.2s");
    expect(stripAnsi(streaming[1] ?? "")).toContain("+2 earlier tool uses");
    expect(stripAnsi(streaming[4] ?? "")).toContain("bash git diff HEAD~1");
    expect(stripAnsi(streaming[4] ?? "")).toContain("running");

    const settled: SubagentResult = {
      status: "completed",
      summary: "No P0/P1 findings.\nLine 2 detail.",
      turnsUsed: 2,
      durationMs: 8300,
      toolsAllowed: ["read", "grep", "find", "ls", "bash"],
      capability: "readonly-shell",
      agent: "code-review",
      model: "prov/strong",
      effort: "xhigh",
      loadedSkills: [],
      mutated: true,
      toolCalls: 4,
      usage: { input: 3000, output: 1200, cacheRead: 10000, cacheWrite: 0, cost: 0.03 },
      steps: progress.steps.map((s) => ({ ...s, status: "done", durationMs: 100 })),
    };

    const collapsed = renderSubagentResultLines(
      { content: [{ type: "text", text: "raw" }], details: settled },
      { isPartial: false, expanded: false },
      100,
      THEME,
    );
    expect(collapsed.length).toBeGreaterThanOrEqual(2);
    expect(collapsed[0]).toContain("\x1b[32m●\x1b[0m");
    expect(stripAnsi(collapsed[0] ?? "")).toContain("Ran @code-review");
    expect(stripAnsi(collapsed[0] ?? "")).toContain("4 tools");
    expect(stripAnsi(collapsed[0] ?? "")).toContain("14k tok");
    expect(stripAnsi(collapsed[0] ?? "")).toContain("[mutated]");
    expect(collapsed.map(stripAnsi).join("\n")).toContain("No P0/P1 findings.");

    const expanded = renderSubagentResultLines(
      { content: [{ type: "text", text: "raw" }], details: settled },
      { isPartial: false, expanded: true },
      100,
      THEME,
    );
    expect(expanded.length).toBeGreaterThan(5);
    expect(expanded.some((l) => stripAnsi(l).includes("Line 2 detail."))).toBe(true);

    // Strict width invariance and anti-slop (no em dash) across narrow & wide terminals
    for (const w of [48, 60, 80, 110]) {
      for (const batch of [streaming, collapsed, expanded]) {
        const rerendered =
          batch === streaming
            ? renderSubagentResultLines({ content: [], details: progress }, { isPartial: true, expanded: false, now: () => 5200 }, w, THEME)
            : renderSubagentResultLines({ content: [], details: settled }, { isPartial: false, expanded: batch === expanded }, w, THEME);
        for (const line of rerendered) {
          expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
          expect(stripAnsi(line)).not.toContain("—");
        }
      }
    }
  });

  it("renders parallel tree cards (streaming, collapsed, expanded) and transient active widget within width bounds", () => {
    const pCall = renderParallelCallLines({ tasks: [{ id: "rev", agent: "code-review" }, { id: "sec", agent: "security" }] }, 80, THEME);
    expect(stripAnsi(pCall[0] ?? "")).toContain("○ Running 2 agents (rev, sec)");

    const liveProgress: ParallelSubagentsProgress = {
      total: 3,
      queued: 0,
      running: 1,
      completed: 2,
      failed: 0,
      startedAt: 1000,
      tasks: [
        { id: "code-review", agent: "code-review", capability: "readonly-shell", state: "completed", toolCalls: 7, totalTokens: 14200, durationMs: 5100, summaryPreview: "No P0/P1 findings" },
        { id: "security", agent: "security", capability: "readonly", state: "completed", toolCalls: 4, totalTokens: 8900, durationMs: 4300, summaryPreview: "Clean boundary check" },
        { id: "structure", agent: "structure", capability: "readonly", state: "running", toolCalls: 3, totalTokens: 3200, startedAt: 1000, lastActivity: "turn 2/8 · read src/core/tui-footer.ts" },
      ],
    };
    const liveLines = renderParallelResultLines(
      { content: [], details: liveProgress },
      { isPartial: true, expanded: false, now: () => 7400 },
      100,
      THEME,
    );
    expect(liveLines).toHaveLength(4);
    expect(stripAnsi(liveLines[0] ?? "")).toContain("2/3 done");
    expect(stripAnsi(liveLines[1] ?? "")).toContain("├─");
    expect(stripAnsi(liveLines[3] ?? "")).toContain("└─");
    expect(stripAnsi(liveLines[3] ?? "")).toContain("running");

    const finalRes: ParallelReadonlySubagentsResult = {
      total: 2,
      completed: 2,
      failed: 0,
      maxConcurrency: 3,
      durationMs: 6400,
      mutated: false,
      usage: { input: 6000, output: 1500, cacheRead: 16000, cacheWrite: 0, cost: 0.04 },
      results: [
        {
          id: "rev",
          skippedSkills: [],
          result: {
            status: "completed",
            summary: "Looks clean",
            turnsUsed: 2,
            durationMs: 5100,
            toolsAllowed: ["read"],
            capability: "readonly",
            agent: "code-review",
            loadedSkills: [],
            mutated: false,
            toolCalls: 3,
            usage: { input: 3000, output: 800, cacheRead: 8000, cacheWrite: 0, cost: 0.02 },
            steps: [{ toolName: "read", detail: "src/a.ts", status: "done", durationMs: 50 }],
          },
        },
        {
          id: "sec",
          skippedSkills: [],
          result: {
            status: "completed",
            summary: "No leaks",
            turnsUsed: 1,
            durationMs: 4300,
            toolsAllowed: ["read"],
            capability: "readonly",
            agent: "security",
            loadedSkills: [],
            mutated: false,
            toolCalls: 2,
            usage: { input: 3000, output: 700, cacheRead: 8000, cacheWrite: 0, cost: 0.02 },
            steps: [],
          },
        },
      ],
    };

    for (const w of [60, 100]) {
      const collapsed = renderParallelResultLines({ content: [], details: finalRes }, { isPartial: false, expanded: false }, w, THEME);
      const expanded = renderParallelResultLines({ content: [], details: finalRes }, { isPartial: false, expanded: true }, w, THEME);
      expect(expanded.length).toBeGreaterThan(collapsed.length);
      if (w === 100) expect(stripAnsi(collapsed[0] ?? "")).toContain("ctrl+o to expand");
      for (const line of [...collapsed, ...expanded]) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
      }
    }

    expect(renderActiveSubagentsWidgetLines([], 80, THEME)).toEqual([]);
    const widget = renderActiveSubagentsWidgetLines(
      [{ id: "1", role: "code-review", model: "openai/gpt-5", detail: "read src/core/tui-footer.ts", startedAt: 1000 }],
      80,
      THEME,
      () => 5200,
    );
    expect(widget).toHaveLength(2);
    expect(stripAnsi(widget[0] ?? "")).toMatch(/^ ● Agent\(code-review\) · gpt-5/);
    expect(stripAnsi(widget[0] ?? "")).toContain("/agents");
    expect(stripAnsi(widget[1] ?? "")).toContain("╶─");
    for (const line of widget) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(80);

    // 2+ active subagents stack cleanly belowEditor with bottom hairline and stay within width
    const multiWidget = renderActiveSubagentsWidgetLines(
      [
        { id: "1", role: "code-review", model: "anthropic/claude-sonnet-4", detail: "read src/core/subagent-policy.ts", startedAt: 1000 },
        { id: "2", role: "parallel(3)", detail: "1/3 done, 2 running", startedAt: 2000 },
      ],
      70,
      THEME,
      () => 9400,
    );
    expect(multiWidget).toHaveLength(3);
    expect(stripAnsi(multiWidget[0] ?? "")).toContain("● Agent(code-review)");
    expect(stripAnsi(multiWidget[1] ?? "")).toContain("● Agent(parallel(3))");
    expect(stripAnsi(multiWidget[2] ?? "")).toContain("╶─");
    for (const line of multiWidget) {
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(70);
    }

    // syncActiveSubagentsWidget mounts belowEditor with ticking dispose() and suppresses duplicate footer status badge in interactive TUI
    const subWidgetCalls: Array<{ key: string; mounted: boolean; placement?: string }> = [];
    const subStatuses = new Map<string, string | undefined>();
    let subWidgetComp: { render(w: number): string[]; dispose?(): void } | undefined;
    const mockCtxObj = {
      hasUI: true,
      mode: "tui",
      ui: {
        setStatus(key: string, text: string | undefined) { subStatuses.set(key, text); },
        setWidget(
          key: string,
          factory: ((tui: { requestRender(): void }, theme: FooterThemeAdapter) => { render(w: number): string[]; dispose?(): void }) | undefined,
          opts?: { placement?: string },
        ) {
          if (subWidgetComp) subWidgetComp.dispose?.();
          if (!factory) {
            subWidgetComp = undefined;
            subWidgetCalls.push({ key, mounted: false });
            return;
          }
          subWidgetComp = factory({ requestRender() {} }, THEME);
          subWidgetCalls.push({ key, mounted: true, placement: opts?.placement });
        },
      },
    };
    const mockCtx = mockCtxObj as never;
    const runs = new Map([[
      "r1",
      { id: "r1", role: "research", model: "openai/gpt-5", detail: "grep /auth/ src/", startedAt: Date.now() - 5000 },
    ]]);
    syncActiveSubagentsWidget(mockCtx, runs);
    expect(subWidgetCalls.at(-1)).toEqual({ key: "tea-subagents", mounted: true, placement: "belowEditor" });
    expect(subStatuses.get("tea-subagents-active")).toBeUndefined();
    expect(stripAnsi(subWidgetComp!.render(80)[0] ?? "")).toContain("● Agent(research) · gpt-5");
    runs.clear();
    syncActiveSubagentsWidget(mockCtx, runs);
    expect(subWidgetCalls.at(-1)).toEqual({ key: "tea-subagents", mounted: false });
    expect(subStatuses.get("tea-subagents-active")).toBeUndefined();

    // Non-widget fallback UI keeps tea-subagents-active status badge synced when setWidget is unavailable
    const fallbackStatuses = new Map<string, string | undefined>();
    const fallbackCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        setStatus(key: string, text: string | undefined) { fallbackStatuses.set(key, text); },
      },
    } as never;
    const fallbackRuns = new Map([[
      "r1",
      { id: "r1", role: "research", model: "openai/gpt-5", detail: "grep /auth/ src/", startedAt: Date.now() - 5000 },
    ]]);
    syncActiveSubagentsWidget(fallbackCtx, fallbackRuns);
    expect(fallbackStatuses.get("tea-subagents-active")).toBe("1 subagent · /agents");
    fallbackRuns.set("r2", { id: "r2", role: "reviewer", model: "openai/gpt-5", detail: "read a.ts", startedAt: Date.now() - 2000 });
    syncActiveSubagentsWidget(fallbackCtx, fallbackRuns);
    expect(fallbackStatuses.get("tea-subagents-active")).toBe("2 subagents · /agents");
    fallbackRuns.clear();
    syncActiveSubagentsWidget(fallbackCtx, fallbackRuns);
    expect(fallbackStatuses.get("tea-subagents-active")).toBeUndefined();

    // RPC mode (mode: "rpc" with setWidget function present) skips widget mounting and keeps tea-subagents-active status badge
    const rpcStatuses = new Map<string, string | undefined>();
    let rpcWidgetCalls = 0;
    const rpcCtx = {
      hasUI: true,
      mode: "rpc",
      ui: {
        setStatus(key: string, text: string | undefined) { rpcStatuses.set(key, text); },
        setWidget() { rpcWidgetCalls += 1; },
      },
    } as never;
    const rpcRuns = new Map([[
      "r1",
      { id: "r1", role: "research", model: "openai/gpt-5", detail: "grep /auth/ src/", startedAt: Date.now() - 5000 },
    ]]);
    syncActiveSubagentsWidget(rpcCtx, rpcRuns);
    expect(rpcWidgetCalls).toBe(0);
    expect(rpcStatuses.get("tea-subagents-active")).toBe("1 subagent · /agents");
    rpcRuns.clear();
    syncActiveSubagentsWidget(rpcCtx, rpcRuns);
    expect(rpcWidgetCalls).toBe(0);
    expect(rpcStatuses.get("tea-subagents-active")).toBeUndefined();

    // Narrow (< 6 cols), 60-col long-detail elapsed preservation, and ANSI/OSC/bidi/secret sanitization
    const dirtyToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const dirtyEntries = [
      {
        id: "d1",
        role: "rev\x1b]52;c;YWJj\x07\u202eiew",
        model: "prov/mod\x1b[31mel",
        detail: `token ${dirtyToken} very long running command output detail here`,
        startedAt: 1000,
      },
    ];
    const clipped60 = renderActiveSubagentsWidgetLines(dirtyEntries, 60, THEME, () => 53_000);
    const plain60 = stripAnsi(clipped60[0] ?? "");
    expect(plain60).toContain("52.0s");
    expect(plain60).not.toContain("YWJj");
    expect(plain60).not.toContain(dirtyToken);
    for (const w of [1, 2, 4, 5, 60]) {
      for (const line of renderActiveSubagentsWidgetLines(dirtyEntries, w, THEME, () => 53_000)) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
      }
    }

    // session_tree clears belowEditor tea-subagents widget and tea-subagents-active status badge
    const extHandlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
    const mockPi = {
      on(ev: string, fn: (e: unknown, c: unknown) => unknown) {
        const list = extHandlers.get(ev) ?? [];
        list.push(fn);
        extHandlers.set(ev, list);
      },
      registerCommand() {},
      registerTool() {},
      registerMessageRenderer() {},
    } as never;
    registerSubagentExtension(mockPi, { ...process.env });
    subWidgetCalls.length = 0;
    subStatuses.set("tea-subagents-active", "1 subagent · /agents");
    for (const fn of extHandlers.get("session_tree") ?? []) {
      fn({ type: "session_tree" }, {
        ...mockCtxObj,
        cwd: process.cwd(),
        sessionManager: { getEntries: () => [], getBranch: () => [] },
      });
    }
    expect(subWidgetCalls.some((c) => c.key === "tea-subagents" && c.mounted === false)).toBe(true);
    expect(subStatuses.get("tea-subagents-active")).toBeUndefined();

    // Tabular duration formatting never produces 60.0s or 1m60s
    expect(formatSubagentDuration(59_990)).toBe("1m00s");
    expect(formatSubagentDuration(65_000)).toBe("1m05s");
    expect(formatSubagentDuration(119_990)).toBe("2m00s");

    // Narrow 56-col settled header drops Ctrl+O hint before ever truncating status or [mutated]
    const narrowMutated: SubagentResult = {
      status: "turn_budget_exceeded",
      runId: "code-review-12",
      resumedFrom: "code-review-12",
      agent: "code-review",
      capability: "readonly-shell",
      summary: "Checked auth.ts",
      turnsUsed: 8,
      durationMs: 65_200,
      toolsAllowed: ["read", "bash"],
      loadedSkills: [],
      mutated: true,
      toolCalls: 14,
      usage: { input: 9400, output: 2800, cacheRead: 22100, cacheWrite: 0, cost: 0.08 },
      steps: [],
    };
    const narrowLines = renderSubagentResultLines({ content: [], details: narrowMutated }, { isPartial: false, expanded: false }, 56, THEME);
    expect(stripAnsi(narrowLines[0] ?? "")).toContain("max-turns");
    expect(stripAnsi(narrowLines[0] ?? "")).toContain("[mutated]");
    expect(measureVisibleWidth(narrowLines[0] ?? "")).toBeLessThanOrEqual(56);
  });

  it("extracts resumable messages safely (preserving complete tool chains while trimming incomplete/aborted tails) and bounds SubagentRunHistoryStore", () => {
    const cleaned = extractResumableMessages([
      { role: "user", content: "review auth.ts" },
      { role: "assistant", content: [{ type: "text", text: "Looks good." }], stopReason: "stop" },
      { role: "user", content: "also check foo.ts" },
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], stopReason: "toolUse" },
      { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "file body" }], isError: false },
      { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "read", arguments: {} }], stopReason: "aborted" },
    ]);
    expect(cleaned).toHaveLength(5);
    expect((cleaned[4] as { role: string }).role).toBe("toolResult");

    const trimmedUnanswered = extractResumableMessages([
      { role: "user", content: "review auth.ts" },
      { role: "assistant", content: [{ type: "text", text: "Looks good." }], stopReason: "stop" },
      { role: "user", content: "also check foo.ts" },
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], stopReason: "toolUse" },
    ]);
    expect(trimmedUnanswered).toHaveLength(2);
    expect((trimmedUnanswered[1] as { role: string }).role).toBe("assistant");

    const store = new SubagentRunHistoryStore({ maxRecentEntries: 2, maxResumableEntries: 2 });
    const e1 = store.record({
      role: "code-review",
      agent: "code-review",
      capability: "readonly",
      cwd: "/repo",
      prompt: "first",
      status: "completed",
      summary: "clean",
      turnsUsed: 1,
      durationMs: 500,
      toolCalls: 2,
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
      steps: [],
      mutated: false,
      completedAt: 1000,
      messages: cleaned,
    });
    expect(e1.id).toMatch(/^code-review-1-[0-9a-f]{6}$/);
    expect(store.get(`#${e1.id.toUpperCase()}`)?.id).toBe(e1.id);

    store.updateResumed(e1.id, {
      capability: "readonly",
      prompt: "second",
      status: "completed",
      summary: "re-verified",
      turnsUsed: 2,
      durationMs: 700,
      toolCalls: 3,
      usage: { input: 200, output: 80, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
      steps: [],
      mutated: false,
      completedAt: 2000,
      messages: cleaned,
    });
    const updated = store.get(e1.id);
    expect(updated?.turnsUsed).toBe(3);
    expect(updated?.toolCalls).toBe(5);
    expect(updated?.resumedCount).toBe(1);

    // Resuming an older entry refreshes its LRU recency so the untouched entry is evicted first
    const e2 = store.record({ ...e1, role: "research", prompt: "r2", messages: cleaned });
    store.updateResumed(e1.id, {
      capability: "readonly",
      prompt: "third",
      status: "completed",
      summary: "kept warm",
      turnsUsed: 1,
      durationMs: 300,
      toolCalls: 1,
      usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.005 },
      steps: [],
      mutated: false,
      completedAt: 2500,
      messages: cleaned,
    });
    store.record({ ...e1, role: "security", prompt: "r3", messages: cleaned });
    expect(store.list()).toHaveLength(2);
    expect(store.get(e1.id)).toBeDefined();
    expect(store.get(e2.id)).toBeUndefined();
    store.clear();
    expect(store.list()).toEqual([]);

    // Call card shows resume tag, and settled error cards always surface error text even alongside summary
    const resumeCall = renderSubagentCallLines({ prompt: "check billing", resume: "#code-review-1" }, 80, THEME);
    expect(stripAnsi(resumeCall[0] ?? "")).toContain("resume #code-review-1");

    const errorSettled: SubagentResult = {
      status: "error",
      summary: "Partial interim output",
      error: "provider 503",
      turnsUsed: 1,
      durationMs: 400,
      toolsAllowed: ["read"],
      capability: "readonly",
      agent: "code-review",
      loadedSkills: [],
      mutated: false,
      toolCalls: 1,
      steps: [],
    };
    const errCollapsed = renderSubagentResultLines({ content: [], details: errorSettled }, { isPartial: false, expanded: false }, 90, THEME);
    const errExpanded = renderSubagentResultLines({ content: [], details: errorSettled }, { isPartial: false, expanded: true }, 90, THEME);
    expect(stripAnsi(errCollapsed[1] ?? "")).toContain("Error: provider 503");
    expect(errExpanded.map(stripAnsi).join("\n")).toContain("Partial interim output");
    expect(errExpanded.map(stripAnsi).join("\n")).toContain("Error: provider 503");
  });

  it("soft-wraps long ASCII and CJK paragraphs on Ctrl+O expansion without losing text, and preserves live usage across non-usage events", () => {
    const longProse =
      "Verified authentication middleware across src/cli/init.ts and src/extensions/guard-gate-ext.ts; confirmed zero credential leakage and full session boundary cleanup. " +
      "同时检查了中文长段落在窄终端宽度下的软折行表现，确保按 Ctrl+O 展开后所有结论文本都能完整阅读而不被裁切。";
    const settledLong: SubagentResult = {
      status: "completed",
      summary: longProse,
      turnsUsed: 2,
      durationMs: 2400,
      toolsAllowed: ["read"],
      capability: "readonly",
      agent: "code-review",
      loadedSkills: [],
      mutated: false,
      toolCalls: 1,
      steps: [{ toolName: "read", detail: "src/cli/init.ts", status: "done", durationMs: 30 }],
    };
    const wrapped = renderSubagentResultLines({ content: [], details: settledLong }, { isPartial: false, expanded: true }, 60, THEME);
    for (const line of wrapped) {
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(60);
    }
    const joined = wrapped.map((l) => stripAnsi(l).trim()).join(" ");
    expect(joined).toContain("full session boundary cleanup.");
    expect(joined).toContain("完整阅读而不被裁切。");

    // createSingleActivityUpdater preserves cumulative usage across subsequent tool_call / tool_result / turn_start events
    const updates: SubagentLiveProgress[] = [];
    const details: string[] = [];
    const onActivity = createSingleActivityUpdater({
      toolLabel: "subagent",
      role: "code-review",
      capability: "readonly",
      maxTurns: 4,
      startedAt: 1000,
      onUpdate: (partial) => updates.push(partial.details as SubagentLiveProgress),
      onDetailChange: (d) => details.push(d),
    });
    onActivity({ kind: "usage_update", turn: 1, maxTurns: 4, usage: { input: 4000, output: 1000, cacheRead: 9000, cacheWrite: 0, cost: 0.02 } });
    onActivity({ kind: "turn_start", turn: 2, maxTurns: 4 });
    onActivity({ kind: "tool_call", turn: 2, maxTurns: 4, toolCallId: "c1", toolName: "read", detail: "src/a.ts" });
    onActivity({ kind: "tool_result", turn: 2, maxTurns: 4, toolCallId: "c1", toolName: "read", isError: false });
    expect(updates).toHaveLength(4);
    for (const u of updates) {
      expect(sumSubagentUsageTokens(u.usage)).toBe(14_000);
    }
    expect(updates[3]?.steps[0]?.status).toBe("done");
    expect(details).toContain("read src/a.ts");
  });

  it("default-expands abnormal single and parallel subagent failures with focus step, partial summary, and resume hint", () => {
    const abortedWithPartial: SubagentResult = {
      status: "aborted",
      runId: "subagent-3",
      summary: "Reviewed 2/4 files; guard-gate-ext.ts passed.",
      error: "Aborted by parent session while auditing mounts-ext.ts",
      turnsUsed: 2,
      durationMs: 12_400,
      toolsAllowed: ["read", "bash"],
      capability: "readonly-shell",
      agent: "code-review",
      loadedSkills: [],
      mutated: false,
      toolCalls: 2,
      steps: [
        { toolName: "read", detail: "src/extensions/guard-gate-ext.ts", status: "done", durationMs: 40 },
        { toolName: "bash", detail: "git diff --stat", status: "error", durationMs: 400 },
      ],
    };

    for (const width of [48, 60, 80, 110]) {
      const lines = renderSubagentResultLines(
        { content: [], details: abortedWithPartial },
        { isPartial: false, expanded: false },
        width,
        THEME,
      );
      expect(lines.length).toBeGreaterThanOrEqual(4);
      for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      const plain = lines.map((l) => stripAnsi(l)).join("\n");
      expect(plain).toContain("aborted");
      expect(plain).toContain("bash git diff");
      expect(plain).toContain("Error: Aborted by parent session");
      expect(plain).toContain("Partial: Reviewed 2/4 files");
      expect(plain).toContain("Next: /agents resume #subagent-3");
    }

    const parallelMixed: ParallelReadonlySubagentsResult = {
      total: 2,
      completed: 1,
      failed: 1,
      maxConcurrency: 2,
      durationMs: 8200,
      mutated: false,
      results: [
        {
          id: "audit-auth",
          skippedSkills: [],
          result: {
            status: "completed",
            summary: "No privilege issues found",
            turnsUsed: 1,
            durationMs: 3100,
            toolsAllowed: ["read"],
            capability: "readonly",
            agent: "security",
            loadedSkills: [],
            mutated: false,
            toolCalls: 2,
            steps: [],
          },
        },
        {
          id: "audit-gates",
          skippedSkills: [],
          result: {
            status: "timeout",
            summary: "Checked pre_commit ordering before timeout",
            error: "Timed out after 8000ms",
            turnsUsed: 3,
            durationMs: 8200,
            toolsAllowed: ["read"],
            capability: "readonly",
            agent: "code-review",
            loadedSkills: [],
            mutated: false,
            toolCalls: 4,
            steps: [],
          },
        },
      ],
    };

    const parallelLines = renderParallelResultLines(
      { content: [], details: parallelMixed },
      { isPartial: false, expanded: false },
      90,
      THEME,
    );
    expect(parallelLines.length).toBeGreaterThan(3);
    for (const line of parallelLines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(90);
    const parallelPlain = parallelLines.map((l) => stripAnsi(l)).join("\n");
    expect(parallelPlain).toContain("1/2 done, 1 failed");
    expect(parallelPlain).toContain("[audit-gates] Error: Timed out after 8000ms");
    expect(parallelPlain).toContain("Partial: Checked pre_commit ordering");
    expect(parallelLines[2]).toContain("\x1b[33m");
  });

  it("sanitizes terminal escapes and redacts secrets/multi-line PEM across call, collapsed, expanded, parallel, history, and list outputs", async () => {
    const fakeToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const pemSecretBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7testBodyLine1";
    const pemBlock = [
      ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
      pemSecretBody,
      ["-----END", "RSA PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const dirtyId = "audit\x1b]52;c;YWJj\x07\u009b31m\u202e\nid";

    // Call renderers & normalizeTaskId strip untrusted ANSI/OSC/C1/bidi/newlines
    const callLines = renderSubagentCallLines({ agent: dirtyId, resume: "#run\x1b]52;c;YWJj\x071", prompt: `secret ${fakeToken}` }, 80, THEME);
    const callPlain = callLines.map(stripAnsi).join("\n");
    expect(callPlain).not.toContain("YWJj");
    expect(callPlain).not.toContain("\u202e");
    expect(callPlain).not.toContain(fakeToken);
    expect(measureVisibleWidth(callLines[0] ?? "")).toBeLessThanOrEqual(80);

    const pCallLines = renderParallelCallLines({ tasks: [{ id: dirtyId, agent: "sec\x1b[31m" }] }, 80, THEME);
    expect(pCallLines.map(stripAnsi).join("\n")).not.toContain("YWJj");
    expect(pCallLines.map(stripAnsi).join("\n")).not.toContain("\u202e");
    expect(normalizeTaskId(dirtyId, undefined, 0, new Set())).toBe("audit31m id");

    const dirtyResult: SubagentResult = {
      status: "error",
      runId: "run\x1b]52;c;YWJj\x07-9",
      agent: dirtyId,
      capability: "readonly",
      summary: `Found key:\n${pemBlock}\nToken=${fakeToken}\nOSC:\x1b]52;c;YWJj\x07\u009b31m\u202espoof`,
      error: `Auth err \x1b]52;c;YWJj\x07 ${fakeToken}`,
      turnsUsed: 1,
      durationMs: 1200,
      toolsAllowed: ["read"],
      loadedSkills: [],
      mutated: false,
      toolCalls: 1,
      steps: [{ toolName: "bash\x1b]52;c;YWJj\x07", detail: `token=${fakeToken}\u202e`, status: "error", durationMs: 50 }],
    };

    for (const expanded of [false, true]) {
      const singleLines = renderSubagentResultLines({ content: [], details: dirtyResult }, { isPartial: false, expanded }, 72, THEME);
      const rawJoined = singleLines.join("\n");
      expect(rawJoined).not.toContain("\x1b]52;");
      expect(rawJoined).not.toContain("YWJj");
      expect(rawJoined).not.toContain("\u202e");
      expect(rawJoined).not.toContain("\u009b");
      expect(rawJoined).not.toContain(fakeToken);
      expect(rawJoined).not.toContain(pemSecretBody);
      for (const line of singleLines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(72);

      const parallelRes: ParallelReadonlySubagentsResult = {
        total: 1,
        completed: 0,
        failed: 1,
        maxConcurrency: 1,
        durationMs: 1200,
        mutated: false,
        results: [{ id: dirtyId, skippedSkills: [], result: dirtyResult }],
      };
      const parallelLines = renderParallelResultLines({ content: [], details: parallelRes }, { isPartial: false, expanded }, 72, THEME);
      const parallelRaw = parallelLines.join("\n");
      expect(parallelRaw).not.toContain("\x1b]52;");
      expect(parallelRaw).not.toContain("YWJj");
      expect(parallelRaw).not.toContain("\u202e");
      expect(parallelRaw).not.toContain("\u009b");
      expect(parallelRaw).not.toContain(fakeToken);
      expect(parallelRaw).not.toContain(pemSecretBody);
      for (const line of parallelLines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(72);
    }

    // /agents history detail and /agents list sanitize & redact notifications
    const store = new SubagentRunHistoryStore();
    const entry = store.record({
      role: dirtyId,
      agent: dirtyId,
      capability: "readonly",
      cwd: "/repo",
      prompt: "inspect",
      status: "completed",
      summary: `${pemBlock}\n${fakeToken}\n\x1b]52;c;YWJj\x07\u202e`,
      turnsUsed: 1,
      durationMs: 100,
      toolCalls: 1,
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [{ toolName: "read\x1b]52;c;YWJj\x07", detail: `secret=${fakeToken}`, status: "done" }],
      mutated: false,
      completedAt: Date.now(),
      messages: [],
    });
    const detail = formatHistoryEntryDetail(entry);
    expect(detail).not.toContain("\x1b]52;");
    expect(detail).not.toContain("YWJj");
    expect(detail).not.toContain("\u202e");
    expect(detail).not.toContain(fakeToken);
    expect(detail).not.toContain(pemSecretBody);

    const listNotices: string[] = [];
    await handleSubagentSlashCommand({
      rawArgs: "list",
      ctx: { hasUI: false, mode: "print", ui: { notify: (t: string) => listNotices.push(t) } } as never,
      historyStore: store,
      loadMounted: () => ({
        agents: [{
          name: "rev\x1b]52;c;YWJj\x07",
          description: "desc\x1b]52;c;YWJj\x07\u202e\nline2",
          capability: "readonly",
          filePath: "/tmp/rev.md",
          body: "sys",
          frontmatter: {},
        }],
        byName: new Map(),
        warnings: [],
      }),
      runTask: async () => ({ text: "" }),
    });
    expect(listNotices.join("\n")).not.toContain("YWJj");
    expect(listNotices.join("\n")).not.toContain("\u202e");

    // Fallback notify path (when publishResultCard returns false) sanitizes terminal escapes and redacts secrets/PEM
    const fallbackNotices: string[] = [];
    await handleSubagentSlashCommand({
      rawArgs: "@rev inspect",
      ctx: { hasUI: false, mode: "print", ui: { notify: (t: string) => fallbackNotices.push(t) } } as never,
      historyStore: store,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      publishResultCard: () => false,
      runTask: async () => ({
        text: `[subagent] key:\n${pemBlock}\n${fakeToken}\n\x1b]52;c;YWJj\x07\u202e`,
        result: dirtyResult,
      }),
    });
    const fallbackJoined = fallbackNotices.join("\n");
    expect(fallbackJoined).not.toContain("\x1b]52;");
    expect(fallbackJoined).not.toContain("YWJj");
    expect(fallbackJoined).not.toContain("\u202e");
    expect(fallbackJoined).not.toContain(fakeToken);
    expect(fallbackJoined).not.toContain(pemSecretBody);
  });

  it("updates mounted subagent widget in-place, caches dashboard detail wraps across scrolls, and extracts stream tails efficiently", () => {
    // 1. syncActiveSubagentsWidget updates entries in-place without recreating widget/timer on streaming updates
    let mountCount = 0;
    let unmountCount = 0;
    let renderRequests = 0;
    let mountedComp: { render(w: number): string[]; dispose?(): void } | undefined;
    const mockCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        setStatus() {},
        setWidget(
          _key: string,
          factory: ((tui: { requestRender(): void }, theme: FooterThemeAdapter) => { render(w: number): string[]; dispose?(): void }) | undefined,
        ) {
          if (!factory) {
            mountedComp?.dispose?.();
            mountedComp = undefined;
            unmountCount += 1;
            return;
          }
          mountCount += 1;
          mountedComp = factory({ requestRender: () => { renderRequests += 1; } }, THEME);
        },
      },
    } as never;

    const active = new Map([["r1", { id: "r1", role: "research", detail: "step 1", startedAt: Date.now() }]]);
    syncActiveSubagentsWidget(mockCtx, active);
    expect(mountCount).toBe(1);
    expect(stripAnsi(mountedComp!.render(80)[0] ?? "")).toContain("step 1");

    active.set("r1", { id: "r1", role: "research", detail: "step 2", startedAt: Date.now() });
    syncActiveSubagentsWidget(mockCtx, active);
    expect(mountCount).toBe(1);
    expect(renderRequests).toBe(1);
    expect(stripAnsi(mountedComp!.render(80)[0] ?? "")).toContain("step 2");

    active.clear();
    syncActiveSubagentsWidget(mockCtx, active);
    expect(unmountCount).toBe(1);

    // 2. TeaSubagentDashboard caches detail body wrapping across scroll/timer ticks and invalidates on width/invalidate/refreshLiveRuns
    let fgCalls = 0;
    const countingTheme: FooterThemeAdapter = {
      fg(c, text) { fgCalls += 1; return THEME.fg(c, text); },
      bold: THEME.bold,
    };
    const longSummary = Array.from({ length: 80 }, (_, i) => `Finding ${i + 1}: verified cache invalidation across dashboard scroll ticks`).join("\n");
    const historyEntry = {
      id: "rev-1",
      role: "code-review",
      agent: "code-review",
      capability: "readonly" as const,
      cwd: "/repo",
      prompt: "audit",
      status: "completed",
      summary: longSummary,
      turnsUsed: 2,
      durationMs: 1200,
      toolCalls: 1,
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [],
      mutated: false,
      resumedCount: 0,
      completedAt: Date.now(),
      messages: [],
    };
    const dash = new TeaSubagentDashboard(
      {
        running: [],
        history: [historyEntry],
        agents: [{ name: "default", isDefault: true, capability: "readonly", modelLabel: "m", effortLabel: "low", effortPolicy: "default" }],
        settings: { defaultModelLabel: "m", defaultEffortLabel: "low", sessionOverrideCount: 0, defaultTimeoutSec: 3600 },
      },
      { requestRender() {} },
      countingTheme,
      () => {},
      "rev-1",
    );
    dash.render(80);
    expect(fgCalls).toBeGreaterThan(70);
    const beforeScroll = fgCalls;
    dash.handleInput("j");
    dash.render(80);
    expect(fgCalls - beforeScroll).toBeLessThan(35);

    const beforeInv = fgCalls;
    dash.invalidate();
    dash.render(80);
    expect(fgCalls - beforeInv).toBeGreaterThan(70);

    const beforeResize = fgCalls;
    dash.render(56);
    expect(fgCalls - beforeResize).toBeGreaterThan(70);

    // refreshLiveRuns updates running/history while preserving agents & settings and invalidating detail cache
    dash.refreshLiveRuns({
      running: [],
      history: [{ ...historyEntry, summary: "Updated summary text" }],
      completedIdMap: {},
    });
    expect(dash.state.snapshot.data.agents).toHaveLength(1);
    expect(dash.render(80).map(stripAnsi).join("\n")).toContain("Updated summary text");
    dash.dispose();

    // 3. extractSanitizedStreamTail handles long multi-line + whitespace buffers and extractAssistantSummary picks latest text
    const manyLines = Array.from({ length: 120 }, (_, i) => `line-${i + 1} ${"x".repeat(25)}`).join("\n");
    const tail = extractSanitizedStreamTail({ role: "assistant", content: [{ type: "text", text: `${manyLines}   ` }] }, 5, 40);
    expect(tail.streamLines).toHaveLength(5);
    expect(tail.streamLines?.[0]).toContain("line-116");
    expect(tail.streamLines?.[4]).toContain("line-120");
    expect(tail.preview?.startsWith("...")).toBe(true);
    expect(tail.preview?.length).toBeLessThanOrEqual(40);
    expect(tail.preview).toContain("line-120");

    // Degenerate large trailing whitespace still falls back to earlier content cleanly
    const paddedThink = extractSanitizedStreamTail({ role: "assistant", content: [{ type: "thinking", thinking: `short thought${" ".repeat(2000)}end` }] }, 5, 40);
    expect(paddedThink.preview).toBe("○ short thought end");

    expect(
      extractAssistantSummary([
        { role: "assistant", content: [{ type: "text", text: "first" }] },
        { role: "toolResult", content: [{ type: "text", text: "tool" }] },
        { role: "assistant", content: [{ type: "text", text: "   " }] },
        { role: "assistant", content: [{ type: "text", text: "final-a" }, { type: "text", text: "final-b" }] },
      ]),
    ).toBe("final-a\nfinal-b");
  });

  it("renders unstarted/queued sequential subagent and parallel calls as static Queued without blinking", () => {
    vi.useFakeTimers();
    const blink = createSubagentBlinkController();
    try {
      const queuedState: Record<string, unknown> = {};
      const activeState: Record<string, unknown> = {};
      let queuedInvalidations = 0;
      let activeInvalidations = 0;

      // 1. Before executionStarted flips true, single subagent renders static muted Queued and does not register in blink
      const queuedComp = renderSubagentCallComponent(
        { agent: "code-review", prompt: "Audit terminal reviewer output" },
        THEME,
        { state: queuedState, executionStarted: false, outputPad: 1, invalidate: () => { queuedInvalidations += 1; } },
        blink,
      );
      expect(blink.activeCount()).toBe(0);
      const queuedInitial = queuedComp.render(100);
      expect(stripAnsi(queuedInitial[0] ?? "")).toContain("○ Queued @code-review (Audit terminal reviewer output)");
      expect(queuedInitial[0]).toContain("\x1b[2m○\x1b[0m");
      expect(queuedInitial[0]).toContain("\x1b[37mQueued @code-review\x1b[0m");

      // 2. While a sibling call is actively running and blinking (filled === true), the queued call remains static ○ Queued
      const activeComp = renderSubagentCallComponent(
        { agent: "code-review", prompt: "First call" },
        THEME,
        { state: activeState, executionStarted: true, outputPad: 1, invalidate: () => { activeInvalidations += 1; } },
        blink,
      );
      expect(blink.activeCount()).toBe(1);
      vi.advanceTimersByTime(500);
      expect(blink.isFilled()).toBe(true);
      expect(activeInvalidations).toBe(1);
      expect(queuedInvalidations).toBe(0);
      expect(activeComp.render(100)[0]).toContain("\x1b[33m●\x1b[0m");
      expect(stripAnsi(activeComp.render(100)[0] ?? "")).toContain("Running @code-review");
      // Re-rendering the queued call during a filled blink frame must still stay static dim ○ Queued
      expect(queuedComp.render(100)[0]).toContain("\x1b[2m○\x1b[0m");
      expect(stripAnsi(queuedComp.render(100)[0] ?? "")).toContain("○ Queued @code-review");

      // 3. Parallel tool call also stays static Queued while executionStarted is false and transitions to Running once started
      const parallelState: Record<string, unknown> = {};
      let parallelInvalidations = 0;
      const queuedParallel = renderParallelCallComponent(
        { tasks: [{ id: "rev", agent: "code-review" }, { id: "sec", agent: "security" }] },
        THEME,
        { state: parallelState, executionStarted: false, outputPad: 1, invalidate: () => { parallelInvalidations += 1; } },
        blink,
      );
      expect(blink.activeCount()).toBe(1);
      expect(queuedParallel.render(100)[0]).toContain("\x1b[2m○\x1b[0m");
      expect(stripAnsi(queuedParallel.render(100)[0] ?? "")).toContain("○ Queued 2 agents (rev, sec)");

      const startedParallel = renderParallelCallComponent(
        { tasks: [{ id: "rev", agent: "code-review" }, { id: "sec", agent: "security" }] },
        THEME,
        { state: parallelState, executionStarted: true, outputPad: 1, invalidate: () => { parallelInvalidations += 1; } },
        blink,
      );
      expect(blink.activeCount()).toBe(2);
      expect(stripAnsi(startedParallel.render(100)[0] ?? "")).toContain("Running 2 agents (rev, sec)");
      vi.advanceTimersByTime(500);
      expect(parallelInvalidations).toBe(1);
      expect(queuedInvalidations).toBe(0);

      // 4. Width bounds across repository target widths (40..160) for queued calls
      for (const w of [40, 60, 80, 100, 120, 160]) {
        for (const line of [...queuedComp.render(w), ...queuedParallel.render(w)]) {
          expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
        }
      }

      // 5. Transitioning the queued call to started + settled cleans up blink deterministically
      const startedSecond = renderSubagentCallComponent(
        { agent: "code-review", prompt: "Audit terminal reviewer output" },
        THEME,
        { state: queuedState, executionStarted: true, outputPad: 1, invalidate: () => { queuedInvalidations += 1; } },
        blink,
      );
      expect(blink.activeCount()).toBe(3);
      expect(stripAnsi(startedSecond.render(100)[0] ?? "")).toContain("Running @code-review");
      const settledSecond = renderSubagentResultComponent(
        {
          content: [{ type: "text", text: "ok" }],
          details: {
            status: "completed",
            summary: "Done",
            turnsUsed: 1,
            durationMs: 400,
            toolsAllowed: ["read"],
            capability: "readonly",
            agent: "code-review",
            loadedSkills: [],
            mutated: false,
            toolCalls: 1,
          } satisfies SubagentResult,
        },
        { expanded: false, isPartial: false },
        THEME,
        { state: queuedState, outputPad: 1, invalidate: () => { queuedInvalidations += 1; } },
        blink,
      );
      expect(queuedState.__teaHasSubagentResult).toBe(true);
      expect(startedSecond.render(100)).toEqual([]);
      expect(stripAnsi(settledSecond.render(100)[0] ?? "")).toContain("Ran @code-review");
      expect(blink.activeCount()).toBe(2);
    } finally {
      blink.stop();
      vi.useRealTimers();
    }
  });

  it("distinguishes active vs queued sequential subagent ToolExecutionComponents through Pi's lifecycle", () => {
    vi.useFakeTimers();
    initTheme(undefined, false);
    const tools = new Map<string, { renderShell?: "self" | "default"; renderCall?: unknown; renderResult?: unknown }>();
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const pi = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool: (def: { name: string; renderShell?: "self" | "default"; renderCall?: unknown; renderResult?: unknown }) => {
        tools.set(def.name, def);
      },
      registerCommand: () => {},
      registerMessageRenderer: () => {},
      events: { on: () => () => {} },
    };
    registerSubagentExtension(pi as never);

    const subTool = tools.get("subagent");
    expect(subTool?.renderShell).toBe("self");
    const uiStub = { requestRender() {} };

    try {
      const comp1 = new ToolExecutionComponent(
        "subagent",
        "tc-1",
        { agent: "code-review", prompt: "Independent review slice 1" },
        { outputPad: 1 },
        subTool as never,
        uiStub as never,
        process.cwd(),
      );
      const comp2 = new ToolExecutionComponent(
        "subagent",
        "tc-2",
        { agent: "code-review", prompt: "Independent review slice 2" },
        { outputPad: 1 },
        subTool as never,
        uiStub as never,
        process.cwd(),
      );

      // After message_end (argsComplete), before sequential execution starts, both show Queued
      comp1.setArgsComplete();
      comp2.setArgsComplete();
      expect(stripAnsi(comp1.render(100).join("\n"))).toContain("○ Queued @code-review (Independent review slice 1)");
      expect(stripAnsi(comp2.render(100).join("\n"))).toContain("○ Queued @code-review (Independent review slice 2)");

      // Call #1 starts and streams progress; Call #2 stays Queued (not Running) even across blink ticks
      comp1.markExecutionStarted();
      comp1.updateResult(
        {
          content: [{ type: "text", text: "running" }],
          details: {
            kind: "subagent_progress",
            role: "code-review",
            capability: "write",
            model: "prov/fast",
            effort: "xhigh",
            turn: 1,
            startedAt: Date.now() - 5000,
            toolCalls: 2,
            usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0 },
            steps: [{ toolName: "read", detail: "src/a.ts", status: "done", durationMs: 12 }],
            totalSteps: 2,
          } satisfies SubagentLiveProgress,
          isError: false,
        },
        true,
      );

      vi.advanceTimersByTime(500);
      const comp1Text = stripAnsi(comp1.render(100).join("\n"));
      const comp2Text = stripAnsi(comp2.render(100).join("\n"));
      expect(comp1Text).toContain("● Running @code-review");
      expect(comp1Text).toContain("read src/a.ts");
      expect(comp2Text).toContain("○ Queued @code-review (Independent review slice 2)");
      expect(comp2Text).not.toContain("Running @code-review");
      expect(comp2Text).not.toContain("●");

      // Call #1 settles and Call #2 starts sequentially
      comp1.updateResult(
        {
          content: [{ type: "text", text: "summary 1" }],
          details: {
            status: "completed",
            summary: "Looks good",
            turnsUsed: 1,
            durationMs: 5200,
            toolsAllowed: ["read"],
            capability: "write",
            agent: "code-review",
            loadedSkills: [],
            mutated: false,
            toolCalls: 2,
          } satisfies SubagentResult,
          isError: false,
        },
        false,
      );
      comp2.markExecutionStarted();
      expect(stripAnsi(comp1.render(100).join("\n"))).toContain("Ran @code-review");
      expect(stripAnsi(comp2.render(100).join("\n"))).toContain("Running @code-review (Independent review slice 2)");
    } finally {
      for (const fn of handlers.get("agent_end") ?? []) fn({});
      vi.useRealTimers();
    }
  });
});
