import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TUI_EFFECTS_CHANGED_EVENT, TUI_POWER_BURST_EVENT } from "../../src/core/config/display-config.js";
import { type FooterThemeAdapter, measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";
import {
  WORKFLOW_COMPLETED_EFFECT_DURATION_MS,
  WORKFLOW_NODE_EFFECT_DURATION_MS,
  WORKFLOW_PANEL_FLASH_DURATION_MS,
  detectWorkflowCompletionEffect,
  evaluateWorkflowEffectFrame,
  formatWorkflowEffectCacheKey,
  getWorkflowEffectNextDelayMs,
  shouldClearExistingWorkflowEffect,
} from "../../src/core/workflow/effects.js";
import { renderWorkflowRunTabLines } from "../../src/core/workflow/panel-render.js";
import { renderWorkflowActiveWidgetLines, renderWorkflowNodeRail } from "../../src/core/workflow/run-render.js";
import { type WorkflowRunSnapshot, readWorkflowRunSnapshot } from "../../src/core/workflow/run-snapshot.js";
import { registerWorkflowObserverExtension } from "../../src/extensions/workflow/workflow-observer-ext.js";
import { WorkflowDashboardOverlay } from "../../src/extensions/workflow/workflow-panel.js";
import { WORKFLOW_WIDGET_KEY } from "../../src/extensions/workflow/workflow-widget-host.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const ANSI_COLORS: Record<string, string> = {
  accent: "\x1b[36m",
  success: "\x1b[32m",
  warning: "\x1b[33m",
  error: "\x1b[31m",
  text: "\x1b[37m",
  muted: "\x1b[90m",
  dim: "\x1b[2m",
  borderMuted: "\x1b[90m",
};

const ANSI_THEME: FooterThemeAdapter = {
  fg: (color, text) => `${ANSI_COLORS[color] ?? "\x1b[39m"}${text}\x1b[39m`,
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
};

const PLAIN_THEME: FooterThemeAdapter = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function makeSnapshot(overrides: Partial<WorkflowRunSnapshot> = {}): WorkflowRunSnapshot {
  return {
    runPath: "/tmp/repo/.tea-workflow/runs/wf/r1/run.json",
    runRef: ".tea-workflow/runs/wf/r1/run.json",
    workflowId: "review-cycle",
    runId: "r1",
    repoRoot: "/tmp/repo",
    runsDir: ".tea-workflow/runs",
    status: "active",
    revision: 2,
    finishReached: false,
    budget: { used: 1, limit: 4 },
    nodeStats: { total: 3, done: 1, running: 1, ready: 0, waitingDecision: 0, pending: 1 },
    nodes: [
      { nodeId: "write", status: "done", executionMode: "coordinator", readonly: false, visits: 1, maxVisits: 3 },
      {
        nodeId: "review",
        status: "running",
        executionMode: "delegated",
        readonly: true,
        visits: 1,
        maxVisits: 3,
        lastExecutor: "code-reviewer",
      },
      { nodeId: "gate", status: "pending", executionMode: "coordinator", readonly: false, visits: 0, maxVisits: 2 },
    ],
    activeAttempts: [
      {
        nodeId: "review",
        attemptId: "review#1",
        status: "bound",
        executionMode: "delegated",
        executor: "code-reviewer",
        readonly: true,
        writeScope: [],
      },
    ],
    readyNodes: [],
    pendingDecisions: [],
    updatedAt: "2026-12-27T00:00:00Z",
    ...overrides,
  };
}

function writeRunJson(
  runPath: string,
  params: {
    workflowId?: string;
    status: "active" | "completed" | "blocked" | "stopped";
    revision: number;
    nodes: Record<string, { status: string; visits?: number; execution?: string; readonly?: boolean; executor?: string }>;
    blockReason?: string;
    updatedAt?: string;
  },
): WorkflowRunSnapshot {
  const nodesObj: Record<string, unknown> = {};
  for (const [id, spec] of Object.entries(params.nodes)) {
    const visits = spec.visits ?? (spec.status === "pending" || spec.status === "ready" ? 0 : 1);
    const attempts = Array.from({ length: visits }, (_, idx) => ({
      id: `${id}#${idx + 1}`,
      status: idx === visits - 1 && spec.status === "running" ? "bound" : "completed",
      execution: spec.executor ? { body: `tea-subagent:${spec.executor}:openai/gpt-5` } : undefined,
    }));
    nodesObj[id] = {
      id,
      status: spec.status,
      spec: {
        execution: spec.execution ?? "coordinator",
        readonly: spec.readonly ?? false,
        max_visits: 3,
      },
      attempts,
    };
  }
  writeFileSync(
    runPath,
    JSON.stringify({
      schema_version: "twl.run.v1",
      workflow_id: params.workflowId ?? "ship-flow",
      run_id: "r1",
      run_ref: runPath,
      repo_root: "",
      runs_dir: ".tea-workflow/runs",
      status: params.status,
      revision: params.revision,
      finish_reached: params.status === "completed",
      ...(params.blockReason ? { block_reason: params.blockReason } : {}),
      budget: { used: params.revision, limit: 5 },
      nodes: nodesObj,
      decisions: {},
      updated_at: params.updatedAt ?? `2026-12-27T00:00:0${params.revision}Z`,
    }),
    "utf8",
  );
  return readWorkflowRunSnapshot(runPath)!;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflow status spacing & completion micro-effects", () => {
  it("renders spacious glyph-to-text rhythm across node rail, active widget, and Run tab at 160/120/80/60/40 cols", () => {
    const waitingSnap = makeSnapshot({
      nodes: [
        { nodeId: "write", status: "done", executionMode: "coordinator", readonly: false, visits: 1, maxVisits: 3 },
        {
          nodeId: "review",
          status: "waiting_decision",
          executionMode: "delegated",
          readonly: true,
          visits: 1,
          maxVisits: 3,
          lastExecutor: "code-reviewer",
        },
        { nodeId: "gate", status: "pending", executionMode: "coordinator", readonly: false, visits: 0, maxVisits: 2 },
      ],
      activeAttempts: [],
      pendingDecisions: [{ id: "dec-1", nodeId: "review", promptPreview: "Approve release?" }],
    });

    const rail = renderWorkflowNodeRail(waitingSnap.nodes, PLAIN_THEME);
    expect(rail).toBe("✓ write  →  ◐ review  →  · gate");

    for (const width of [160, 120, 80, 60, 40]) {
      const widgetLines = renderWorkflowActiveWidgetLines(waitingSnap, width, PLAIN_THEME);
      expect(widgetLines).toHaveLength(2);
      for (const line of widgetLines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
      if (width >= 120) {
        expect(widgetLines[0]).toContain("▸ /wf  review-cycle  1/3   ◐  waiting: review   budget 1/4");
        expect(widgetLines[0]).toContain("✓ write  →  ◐ review  →  · gate");
      }
      if (width >= 80) {
        expect(widgetLines[1]).toContain("⎿ Waiting decision (dec-1) on review  Approve release?");
      }
    }

    const runTabWide = renderWorkflowRunTabLines(waitingSnap, 100, PLAIN_THEME);
    expect(runTabWide.join("\n")).toContain("✓ write  →  ◐ review  →  · gate");
    expect(runTabWide.join("\n")).toContain("waiting decision");
    expect(runTabWide.join("\n")).not.toContain("waiting_decision");
    expect(runTabWide.join("\n")).toContain("✓  write");
    expect(runTabWide.join("\n")).toContain("◐  review");
    expect(runTabWide.join("\n")).toContain("visits 1/3  @code-reviewer");
    for (const width of [100, 60, 40]) {
      const tabLines = renderWorkflowRunTabLines(waitingSnap, width, PLAIN_THEME);
      for (const line of tabLines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
    }

    // Delegated node with long @executor keeps visits visible at 80-100 cols while dropping @executor first
    const delegatedSnap = makeSnapshot({
      nodes: [
        { nodeId: "write", status: "done", executionMode: "coordinator", readonly: false, visits: 1, maxVisits: 3 },
        {
          nodeId: "review",
          status: "running",
          executionMode: "delegated",
          skill: "review-code",
          readonly: true,
          visits: 1,
          maxVisits: 4,
          lastExecutor: "tea-subagent:code-reviewer:openai/gpt-5",
        },
      ],
    });
    const delegated80 = renderWorkflowRunTabLines(delegatedSnap, 80, PLAIN_THEME).join("\n");
    expect(delegated80).toContain("visits 1/4");
    expect(delegated80).not.toContain("@tea-subagent:code-reviewer:openai/gpt-5");
    const delegated120 = renderWorkflowRunTabLines(delegatedSnap, 120, PLAIN_THEME).join("\n");
    expect(delegated120).toContain("visits 1/4  @tea-subagent:code-reviewer:openai/gpt-5");

    const blockedSnap = makeSnapshot({ status: "blocked", blockReason: "budget_exhausted" });
    const blockedLines = renderWorkflowActiveWidgetLines(blockedSnap, 100, PLAIN_THEME);
    expect(blockedLines[1]).toContain("⎿ Blocked  budget_exhausted");
  });

  it("detects genuine node_done (including rework visits) and run_done while refusing initial load, switch, rollback, blocked, and stopped", () => {
    const s0 = makeSnapshot({
      revision: 1,
      nodeStats: { total: 2, done: 0, running: 1, ready: 0, waitingDecision: 0, pending: 1 },
      nodes: [
        { nodeId: "write", status: "running", executionMode: "coordinator", readonly: false, visits: 1, maxVisits: 3 },
        { nodeId: "review", status: "pending", executionMode: "delegated", readonly: true, visits: 0, maxVisits: 3 },
      ],
    });
    const s1 = makeSnapshot({
      revision: 2,
      nodeStats: { total: 2, done: 1, running: 1, ready: 0, waitingDecision: 0, pending: 0 },
      nodes: [
        { nodeId: "write", status: "done", executionMode: "coordinator", readonly: false, visits: 1, maxVisits: 3 },
        { nodeId: "review", status: "running", executionMode: "delegated", readonly: true, visits: 1, maxVisits: 3 },
      ],
    });
    const s1ReworkDone = makeSnapshot({
      revision: 3,
      nodeStats: { total: 2, done: 1, running: 1, ready: 0, waitingDecision: 0, pending: 0 },
      nodes: [
        { nodeId: "write", status: "done", executionMode: "coordinator", readonly: false, visits: 2, maxVisits: 3 },
        { nodeId: "review", status: "running", executionMode: "delegated", readonly: true, visits: 1, maxVisits: 3 },
      ],
    });
    const sAllNodesDoneActive = makeSnapshot({
      revision: 4,
      finishReached: true,
      nodeStats: { total: 2, done: 2, running: 0, ready: 0, waitingDecision: 0, pending: 0 },
      nodes: [
        { nodeId: "write", status: "done", executionMode: "coordinator", readonly: false, visits: 2, maxVisits: 3 },
        { nodeId: "review", status: "done", executionMode: "delegated", readonly: true, visits: 1, maxVisits: 3 },
      ],
    });
    const sCompleted = makeSnapshot({
      ...sAllNodesDoneActive,
      revision: 5,
      status: "completed",
    });

    // No false triggers on initial load, same snapshot, different runPath, rollback, blocked, or stopped
    expect(detectWorkflowCompletionEffect(null, s1, 1000)).toBeNull();
    expect(detectWorkflowCompletionEffect(s1, null, 1000)).toBeNull();
    expect(detectWorkflowCompletionEffect(s1, s1, 1000)).toBeNull();
    expect(detectWorkflowCompletionEffect(s0, { ...s1, runPath: "/tmp/other/run.json" }, 1000)).toBeNull();
    expect(detectWorkflowCompletionEffect(s1, { ...s0, revision: 0 }, 1000)).toBeNull();
    expect(detectWorkflowCompletionEffect(s0, { ...s1, status: "blocked" }, 1000)).toBeNull();
    expect(detectWorkflowCompletionEffect(s0, { ...s1, status: "stopped" }, 1000)).toBeNull();

    // Node completion
    const nodeFx = detectWorkflowCompletionEffect(s0, s1, 1000);
    expect(nodeFx?.kind).toBe("node_done");
    expect(nodeFx?.durationMs).toBe(WORKFLOW_NODE_EFFECT_DURATION_MS);
    expect([...(nodeFx?.completedIds ?? [])]).toEqual(["write"]);
    expect(nodeFx?.headlineNodeId).toBe("write");
    expect(nodeFx?.completedCount).toBe(1);

    // Rework loop revisit done (visits 1 -> 2)
    const reworkFx = detectWorkflowCompletionEffect(s1, s1ReworkDone, 2000);
    expect(reworkFx?.kind).toBe("node_done");
    expect([...(reworkFx?.completedIds ?? [])]).toEqual(["write"]);

    // Separate finish transition (all nodes already done, status active -> completed)
    const finishFx = detectWorkflowCompletionEffect(sAllNodesDoneActive, sCompleted, 3000);
    expect(finishFx?.kind).toBe("run_done");
    expect(finishFx?.durationMs).toBe(WORKFLOW_COMPLETED_EFFECT_DURATION_MS);
    expect(finishFx?.completedCount).toBe(1);
    expect(finishFx?.headlineNodeId).toBe("review-cycle");

    // Frame progression and cache key transitions
    expect(evaluateWorkflowEffectFrame(nodeFx, 1000)?.sparkGlyph).toBe("✧");
    expect(evaluateWorkflowEffectFrame(nodeFx, 1180)?.sparkGlyph).toBe("✦");
    expect(evaluateWorkflowEffectFrame(nodeFx, 1450)?.sparkGlyph).toBe("✓");
    expect(evaluateWorkflowEffectFrame(nodeFx, 1450)?.isBurstBright).toBe(true);
    expect(evaluateWorkflowEffectFrame(nodeFx, 1700)?.isBurstBright).toBe(false);
    expect(evaluateWorkflowEffectFrame(nodeFx, 2200)).toBeNull();
    expect(formatWorkflowEffectCacheKey(nodeFx, 1000)).toContain("fx:node_done:0:✧:1");
    expect(formatWorkflowEffectCacheKey(nodeFx, 2200)).toBe("bar");
    expect(getWorkflowEffectNextDelayMs(nodeFx, 2195)).toBe(16);
    expect(getWorkflowEffectNextDelayMs(nodeFx, 2200)).toBeNull();
  });

  it("animates node_done and run_done across widget & Run tab with terminal escape sanitization", () => {
    const activeSnap = makeSnapshot({
      workflowId: "wf\x1b]52;c;abc\x07\u202e-ok",
      nodes: [
        { nodeId: "step\x1b[31m-a", status: "done", executionMode: "coordinator", readonly: false, visits: 1 },
        { nodeId: "step-b", status: "running", executionMode: "coordinator", readonly: false, visits: 1 },
      ],
      nodeStats: { total: 2, done: 1, running: 1, ready: 0, waitingDecision: 0, pending: 0 },
    });
    const prevSnap = makeSnapshot({
      ...activeSnap,
      revision: 1,
      nodes: [
        { nodeId: "step\x1b[31m-a", status: "running", executionMode: "coordinator", readonly: false, visits: 1 },
        { nodeId: "step-b", status: "pending", executionMode: "coordinator", readonly: false, visits: 0 },
      ],
      nodeStats: { total: 2, done: 0, running: 1, ready: 0, waitingDecision: 0, pending: 1 },
    });

    const nodeFx = detectWorkflowCompletionEffect(prevSnap, activeSnap, 1000)!;
    const f0 = evaluateWorkflowEffectFrame(nodeFx, 1000)!;
    const f1 = evaluateWorkflowEffectFrame(nodeFx, 1180)!;
    const w0 = renderWorkflowActiveWidgetLines(activeSnap, 120, ANSI_THEME, f0);
    const w1 = renderWorkflowActiveWidgetLines(activeSnap, 120, ANSI_THEME, f1);
    expect(w0[0]).toContain("\x1b[1m\x1b[36m✧\x1b[39m\x1b[22m");
    expect(w0[0]).toContain("\x1b[1m\x1b[32m1/2\x1b[39m\x1b[22m");
    expect(w0[0]).toContain("\x1b[1m\x1b[32mstep-a\x1b[39m\x1b[22m");
    expect(stripAnsi(w0[0]!)).not.toContain("\x1b");
    expect(stripAnsi(w0[0]!)).not.toContain("\u202e");
    expect(w1[0]).toContain("\x1b[1m\x1b[32m✦\x1b[39m\x1b[22m");

    const doneSnap = makeSnapshot({
      ...activeSnap,
      revision: 3,
      status: "completed",
      finishReached: true,
      nodes: [
        { nodeId: "step\x1b[31m-a", status: "done", executionMode: "coordinator", readonly: false, visits: 1 },
        { nodeId: "step-b", status: "done", executionMode: "coordinator", readonly: false, visits: 1 },
      ],
      nodeStats: { total: 2, done: 2, running: 0, ready: 0, waitingDecision: 0, pending: 0 },
    });
    const runFx = detectWorkflowCompletionEffect(activeSnap, doneSnap, 2000)!;
    const rf0 = evaluateWorkflowEffectFrame(runFx, 2000)!;
    const rf2 = evaluateWorkflowEffectFrame(runFx, 2240)!;
    const doneWide0 = renderWorkflowActiveWidgetLines(doneSnap, 120, ANSI_THEME, rf0);
    const doneWide2 = renderWorkflowActiveWidgetLines(doneSnap, 120, ANSI_THEME, rf2);
    expect(stripAnsi(doneWide0[0]!)).toContain("✦ /wf  wf-ok  2/2 done   Workflow complete");
    expect(stripAnsi(doneWide0[0]!)).not.toContain("\x1b");
    expect(stripAnsi(doneWide2[0]!)).toContain("✓ /wf  wf-ok  2/2 done   Workflow complete");
    // Wave moves onto rail nodes on later frames (t+120ms = frame 1 -> idx 1 peak)
    const rfWave = evaluateWorkflowEffectFrame(runFx, 2000 + 120)!;
    const waveRail = renderWorkflowNodeRail(doneSnap.nodes, ANSI_THEME, 6, rfWave);
    expect(waveRail).toContain("✦");

    // Run tab flashes completed node within 720ms and settles BOTH node rows and rail wave after 720ms
    const tabFlash = renderWorkflowRunTabLines(activeSnap, 90, ANSI_THEME, f1).join("\n");
    const tabSettled = renderWorkflowRunTabLines(activeSnap, 90, ANSI_THEME, evaluateWorkflowEffectFrame(nodeFx, 1000 + WORKFLOW_PANEL_FLASH_DURATION_MS)!).join("\n");
    expect(tabFlash).toContain("\x1b[1m\x1b[32m✦\x1b[39m\x1b[22m");
    expect(tabSettled).not.toContain("✦");
    const tabRunDoneAfter720 = renderWorkflowRunTabLines(
      doneSnap,
      90,
      ANSI_THEME,
      evaluateWorkflowEffectFrame(runFx, 2000 + WORKFLOW_PANEL_FLASH_DURATION_MS)!,
    ).join("\n");
    expect(tabRunDoneAfter720).not.toContain("✦");
    expect(shouldClearExistingWorkflowEffect(nodeFx, prevSnap)).toBe(true); // revision rollback clears active effect
    expect(shouldClearExistingWorkflowEffect(runFx, activeSnap)).toBe(true); // run_done -> active clears effect
  });

  it("drives observer widget effects, preserves node_done across rapid next-step updates, auto-dismisses run_done, hides widget while panel open, and emits Power Mode bursts", async () => {
    vi.useFakeTimers();
    let nowMs = 5000;
    const advance = (ms: number) => {
      nowMs += ms;
      vi.advanceTimersByTime(ms);
    };

    const teaHome = makeTempDir("tea-wf-fx-home-");
    const repo = makeTempDir("tea-wf-fx-repo-");
    const runDir = join(repo, ".tea-workflow", "runs", "ship-flow", "r1");
    mkdirSync(runDir, { recursive: true });
    const runPath = join(runDir, "run.json");
    writeRunJson(runPath, {
      status: "active",
      revision: 1,
      nodes: { write: { status: "running" }, review: { status: "pending" } },
    });

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const bus = new Map<string, Set<(payload: unknown) => void>>();
    const bursts: unknown[] = [];
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
    const widgets = new Map<string, unknown>();
    let renderCalls = 0;
    let mountedWidget: { render(w: number): string[]; dispose?: () => void } | null = null;
    const panelDoneRef: { close?: (res: unknown) => void } = {};
    const entries: unknown[] = [];

    const pi = {
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
        commands.set(name, def);
      },
      registerTool() {},
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      events: {
        on(channel: string, fn: (payload: unknown) => void) {
          const set = bus.get(channel) ?? new Set();
          set.add(fn);
          bus.set(channel, set);
          return () => set.delete(fn);
        },
        emit(channel: string, payload: unknown) {
          if (channel === TUI_POWER_BURST_EVENT) bursts.push(payload);
          for (const fn of bus.get(channel) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "s-fx", getLeafId: () => null },
      ui: {
        notify: () => {},
        setStatus: () => {},
        setWidget: (key: string, factory: unknown) => {
          if (factory === undefined) {
            mountedWidget?.dispose?.();
            mountedWidget = null;
            widgets.delete(key);
          } else {
            widgets.set(key, factory);
            mountedWidget = (factory as (tui: { requestRender(): void }, theme: FooterThemeAdapter) => { render(w: number): string[]; dispose?: () => void })(
              { requestRender: () => { renderCalls += 1; } },
              ANSI_THEME,
            );
          }
        },
        custom: <T,>(factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (r: T) => void) => unknown) =>
          new Promise<T>((resolve) => {
            panelDoneRef.close = (res) => resolve(res as T);
            factory({ requestRender: () => {} }, ANSI_THEME, {}, (res) => resolve(res));
          }),
      },
    } as unknown as ExtensionContext;

    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;
    registerWorkflowObserverExtension(pi, env, undefined, () => nowMs);

    const emit = async (name: string, ev: unknown = {}) => {
      for (const fn of handlers.get(name) ?? []) await fn(ev, ctx);
    };

    // Initial session_start discovers active run without triggering false celebration
    await emit("session_start");
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(true);
    expect(bursts).toEqual([]);
    expect(stripAnsi(mountedWidget!.render(120)[0]!)).toContain("●  write");

    // Node "write" completes -> plays node_done burst and emits workflow_node power burst
    writeRunJson(runPath, {
      status: "active",
      revision: 2,
      nodes: { write: { status: "done" }, review: { status: "ready" } },
    });
    await emit("agent_settled", { aborted: false });
    expect(bursts).toEqual([{ kind: "workflow_node", count: 1 }]);
    expect(mountedWidget!.render(120)[0]).toContain("✧");

    // Rapid next-step start (review -> running at t+180ms) preserves ongoing node_done highlight
    advance(180);
    writeRunJson(runPath, {
      status: "active",
      revision: 3,
      nodes: { write: { status: "done" }, review: { status: "running", executor: "reviewer" } },
    });
    await emit("before_agent_start");
    expect(mountedWidget!.render(120)[0]).toContain("✦");
    expect(stripAnsi(mountedWidget!.render(120)[0]!)).toContain("● review");

    // After 1.2s total, widget settles cleanly to the running review step
    advance(WORKFLOW_NODE_EFFECT_DURATION_MS);
    expect(stripAnsi(mountedWidget!.render(120)[0]!)).toContain("●  review (@tea-subagent:reviewer:openai/gpt-5)");

    // Opening /wf panel hides tea-workflow-active; closing restores it
    const panelPromise = commands.get("wf")!.handler("", ctx);
    await Promise.resolve();
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);
    panelDoneRef.close?.({ kind: "close" });
    await panelPromise;
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(true);

    // Run completes -> emits workflow_complete burst, stays visible for 1.8s celebration, then auto-dismisses
    writeRunJson(runPath, {
      status: "completed",
      revision: 4,
      nodes: { write: { status: "done" }, review: { status: "done", executor: "reviewer" } },
    });
    await emit("agent_settled", { aborted: false });
    expect(bursts).toEqual([
      { kind: "workflow_node", count: 1 },
      { kind: "workflow_complete", count: 1 },
    ]);
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(true);
    expect(stripAnsi(mountedWidget!.render(120)[0]!)).toContain("Workflow complete");
    const rendersBeforeTicks = renderCalls;
    advance(240);
    expect(renderCalls).toBeGreaterThan(rendersBeforeTicks);
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(true);
    advance(WORKFLOW_COMPLETED_EFFECT_DURATION_MS);
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);

    // Live /effects off cancels active run_done celebration immediately
    writeRunJson(runPath, {
      status: "active",
      revision: 5,
      nodes: { write: { status: "done" }, review: { status: "running" } },
    });
    await emit("before_agent_start");
    writeRunJson(runPath, {
      status: "completed",
      revision: 6,
      nodes: { write: { status: "done" }, review: { status: "done" } },
    });
    await emit("agent_settled", { aborted: false });
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(true);
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { enabled: false });
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);

    // session_shutdown unsubscribes event bus
    await emit("session_shutdown");
    expect(bus.get(TUI_EFFECTS_CHANGED_EVENT)?.size ?? 0).toBe(0);
  });

  it("flashes newly completed node inside an open WorkflowDashboardOverlay and cleans up timers on dispose", () => {
    vi.useFakeTimers();
    let nowMs = 10_000;
    const advance = (ms: number) => {
      nowMs += ms;
      vi.advanceTimersByTime(ms);
    };

    const s1 = makeSnapshot({
      revision: 1,
      nodes: [
        { nodeId: "write", status: "running", executionMode: "coordinator", readonly: false, visits: 1 },
        { nodeId: "review", status: "pending", executionMode: "delegated", readonly: true, visits: 0 },
      ],
      nodeStats: { total: 2, done: 0, running: 1, ready: 0, waitingDecision: 0, pending: 1 },
    });
    const s2 = makeSnapshot({
      revision: 2,
      nodes: [
        { nodeId: "write", status: "done", executionMode: "coordinator", readonly: false, visits: 1 },
        { nodeId: "review", status: "running", executionMode: "delegated", readonly: true, visits: 1 },
      ],
      nodeStats: { total: 2, done: 1, running: 1, ready: 0, waitingDecision: 0, pending: 0 },
    });

    let current = s1;
    let renders = 0;
    const overlay = new WorkflowDashboardOverlay(
      { requestRender: () => { renders += 1; }, terminal: { rows: 24, columns: 90 } },
      ANSI_THEME,
      {
        activeRun: s1,
        discoveredRuns: [s1],
        catalog: [],
        refreshSnapshot: () => ({ activeRun: current, discoveredRuns: [current] }),
        loadPreview: async () => "",
        isEffectsEnabled: () => true,
        now: () => nowMs,
      },
      () => {},
    );

    expect(overlay.render(90).join("\n")).not.toContain("✧");
    current = s2;
    advance(1500); // triggers live refresh interval -> detects write node_done
    const atFlashStart = overlay.render(90).join("\n");
    expect(atFlashStart).toContain("\x1b[1m\x1b[36m✧\x1b[39m\x1b[22m");
    expect(atFlashStart).toContain("\x1b[1m\x1b[32mwrite\x1b[39m\x1b[22m");

    advance(180);
    expect(overlay.render(90).join("\n")).toContain("\x1b[1m\x1b[32m✦\x1b[39m\x1b[22m");

    advance(WORKFLOW_PANEL_FLASH_DURATION_MS);
    expect(overlay.render(90).join("\n")).not.toContain("✦");
    expect(overlay.render(90).join("\n")).not.toContain("✧");

    // dispose() prevents any future timer ticks
    const rendersAtDispose = renders;
    overlay.dispose();
    advance(5000);
    expect(renders).toBe(rendersAtDispose);
  });

  it("stays silent under NO_COLOR, TERM=dumb, or display.effects=false in tea.local.json", async () => {
    for (const variant of ["no-color", "term-dumb", "config-off"] as const) {
      const teaHome = makeTempDir(`tea-wf-${variant}-home-`);
      const repo = makeTempDir(`tea-wf-${variant}-repo-`);
      if (variant === "config-off") {
        writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { effects: false } }), "utf8");
      }
      const runDir = join(repo, ".tea-workflow", "runs", "quiet-flow", "r1");
      mkdirSync(runDir, { recursive: true });
      const runPath = join(runDir, "run.json");
      writeRunJson(runPath, {
        workflowId: "quiet-flow",
        status: "active",
        revision: 1,
        nodes: { step1: { status: "running" } },
      });

      const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
      const bursts: unknown[] = [];
      const widgets = new Map<string, unknown>();
      const pi = {
        on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
          handlers.set(name, [...(handlers.get(name) ?? []), fn]);
        },
        registerCommand() {},
        registerTool() {},
        appendEntry() {},
        events: {
          on: () => () => {},
          emit: (ch: string, p: unknown) => { if (ch === TUI_POWER_BURST_EVENT) bursts.push(p); },
        },
      } as unknown as ExtensionAPI;

      const ctx = {
        cwd: repo,
        hasUI: true,
        mode: "tui",
        sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s-q", getLeafId: () => null },
        ui: {
          notify: () => {},
          setStatus: () => {},
          setWidget: (k: string, v: unknown) => { if (v === undefined) widgets.delete(k); else widgets.set(k, v); },
        },
      } as unknown as ExtensionContext;

      const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: variant === "term-dumb" ? "dumb" : "xterm-256color" };
      delete env.NO_COLOR;
      if (variant === "no-color") env.NO_COLOR = "1";

      registerWorkflowObserverExtension(pi, env);
      for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

      writeRunJson(runPath, {
        workflowId: "quiet-flow",
        status: "completed",
        revision: 2,
        nodes: { step1: { status: "done" } },
      });
      for (const fn of handlers.get("agent_settled") ?? []) await fn({ aborted: false }, ctx);
      expect(bursts).toEqual([]);
      expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);
    }
  });

  it("guards stale panel deregistration across session_tree, handles widget mouse click safely, cancels effects on detach/rollback/blocked/reload, and clears open panel flash on /effects off", async () => {
    vi.useFakeTimers();
    let nowMs = 20_000;
    const advance = (ms: number) => {
      nowMs += ms;
      vi.advanceTimersByTime(ms);
    };

    const teaHome = makeTempDir("tea-wf-race-home-");
    const repo = makeTempDir("tea-wf-race-repo-");
    const runDir = join(repo, ".tea-workflow", "runs", "race-flow", "r1");
    mkdirSync(runDir, { recursive: true });
    const runPath = join(runDir, "run.json");
    writeRunJson(runPath, {
      workflowId: "race-flow",
      status: "active",
      revision: 1,
      nodes: { write: { status: "running" }, review: { status: "pending" } },
    });

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const bus = new Map<string, Set<(payload: unknown) => void>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
    const widgets = new Map<string, unknown>();
    let mountedWidget: {
      render(w: number): string[];
      handleMouse?: (ev: { type: string; button: string; y: number }) => unknown;
      dispose?: () => void;
    } | null = null;
    const mountedPanels: Array<{ overlay: WorkflowDashboardOverlay; resolve: (res: unknown) => void }> = [];
    let customShouldThrow = false;
    let lastCustomCtxCwd: string | null = null;
    const entries: unknown[] = [];

    const pi = {
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
        commands.set(name, def);
      },
      registerTool() {},
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      events: {
        on(channel: string, fn: (payload: unknown) => void) {
          const set = bus.get(channel) ?? new Set();
          set.add(fn);
          bus.set(channel, set);
          return () => set.delete(fn);
        },
        emit(channel: string, payload: unknown) {
          for (const fn of bus.get(channel) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    const sharedUi = {
      notify: () => {},
      setStatus: () => {},
      setWidget: (key: string, factory: unknown) => {
        if (factory === undefined) {
          mountedWidget?.dispose?.();
          mountedWidget = null;
          widgets.delete(key);
        } else {
          widgets.set(key, factory);
          mountedWidget = (factory as (tui: { requestRender(): void }, theme: FooterThemeAdapter) => typeof mountedWidget)(
            { requestRender: () => {} },
            ANSI_THEME,
          );
        }
      },
      custom: <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (r: T) => void) => unknown) => {
        if (customShouldThrow) return Promise.reject(new Error("boom"));
        return new Promise<T>((resolve) => {
          const overlay = factory(
            { requestRender: () => {}, terminal: { rows: 24 } },
            ANSI_THEME,
            {},
            (res) => resolve(res),
          ) as WorkflowDashboardOverlay;
          mountedPanels.push({ overlay, resolve: (res) => resolve(res as T) });
        });
      },
    };

    const makeCtx = (cwd: string): ExtensionContext =>
      ({
        cwd,
        hasUI: true,
        mode: "tui",
        sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "s-race", getLeafId: () => null },
        ui: {
          ...sharedUi,
          custom: <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (r: T) => void) => unknown) => {
            lastCustomCtxCwd = cwd;
            return sharedUi.custom(factory);
          },
        },
      }) as unknown as ExtensionContext;

    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;
    registerWorkflowObserverExtension(pi, env, undefined, () => nowMs);
    const ctx1 = makeCtx(repo);
    const emit = async (name: string, ctx: ExtensionContext, ev: unknown = {}) => {
      for (const fn of handlers.get(name) ?? []) await fn(ev, ctx);
    };

    await emit("session_start", ctx1);
    expect(bus.get(TUI_EFFECTS_CHANGED_EVENT)?.size).toBe(1);

    // 1. Open panel1 -> session_tree closes panel1 synchronously -> immediately open panel2 before panel1's finally runs
    const p1 = commands.get("wf")!.handler("", ctx1);
    expect(mountedPanels).toHaveLength(1);
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);
    await emit("session_tree", ctx1);
    const p2 = commands.get("wf")!.handler("", ctx1);
    expect(mountedPanels).toHaveLength(2);
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);
    await p1; // panel1's finally runs now — must NOT clear panel2's closer/clearEffect or remount widget!
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);

    // Live node completion flashes inside panel2, and /effects off clears panel2's flash immediately
    writeRunJson(runPath, {
      workflowId: "race-flow",
      status: "active",
      revision: 2,
      nodes: { write: { status: "done" }, review: { status: "running" } },
    });
    advance(1500);
    expect(mountedPanels[1]!.overlay.render(90).join("\n")).toContain("\x1b[1m\x1b[36m✧\x1b[39m\x1b[22m");
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { enabled: false });
    expect(mountedPanels[1]!.overlay.render(90).join("\n")).not.toContain("✧");

    // Subsequent session_tree still closes panel2 (closer was NOT wiped by panel1's finally!)
    await emit("session_tree", ctx1);
    await p2;
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(true);

    // Re-enable effects and verify widget mouse click uses latest activeCtx (even when ctx.ui is reused) and catches rejections
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { enabled: true });
    mountedWidget!.render(120);
    const widgetBeforeRefresh = mountedWidget;
    const ac2 = new AbortController();
    const ctx2 = {
      ...ctx1,
      signal: ac2.signal,
    } as ExtensionContext;
    await emit("before_agent_start", ctx2);
    expect(mountedWidget).toBe(widgetBeforeRefresh); // same ui object -> widget reused, activeCtx updated
    // Aborting ctx2.signal (while ctx1 had no signal) proves handleMouse dispatches with activeCtx (ctx2), skipping ui.custom
    ac2.abort();
    const panelsBeforeAbortedClick = mountedPanels.length;
    expect(mountedWidget!.handleMouse?.({ type: "click", button: "left", y: 0 })).toEqual({ handled: true });
    await Promise.resolve();
    expect(mountedPanels.length).toBe(panelsBeforeAbortedClick);
    // With a fresh non-aborted activeCtx, ui.custom rejection is caught cleanly without unhandled rejection
    const ctx3 = { ...ctx1, signal: new AbortController().signal } as ExtensionContext;
    await emit("before_agent_start", ctx3);
    customShouldThrow = true;
    expect(mountedWidget!.handleMouse?.({ type: "click", button: "left", y: 0 })).toEqual({ handled: true });
    await Promise.resolve();
    expect(lastCustomCtxCwd).toBe(repo);
    customShouldThrow = false;

    // Revision rollback and blocked status both cancel active node_done effect immediately
    writeRunJson(runPath, {
      workflowId: "race-flow",
      status: "active",
      revision: 3,
      nodes: { write: { status: "done", visits: 2 }, review: { status: "running" } },
    });
    await emit("agent_settled", ctx2, { aborted: false });
    expect(mountedWidget!.render(120)[0]).toContain("✧");
    writeRunJson(runPath, {
      workflowId: "race-flow",
      status: "active",
      revision: 2,
      nodes: { write: { status: "done", visits: 1 }, review: { status: "running" } },
    });
    await emit("before_agent_start", ctx2);
    expect(mountedWidget!.render(120)[0]).not.toContain("✧");

    writeRunJson(runPath, {
      workflowId: "race-flow",
      status: "active",
      revision: 4,
      nodes: { write: { status: "done", visits: 2 }, review: { status: "running" } },
    });
    await emit("agent_settled", ctx2, { aborted: false });
    expect(mountedWidget!.render(120)[0]).toContain("✧");
    writeRunJson(runPath, {
      workflowId: "race-flow",
      status: "blocked",
      revision: 5,
      blockReason: "budget_exhausted",
      nodes: { write: { status: "done", visits: 2 }, review: { status: "running" } },
    });
    await emit("agent_settled", ctx2, { aborted: false });
    expect(mountedWidget!.render(120)[0]).not.toContain("✧");

    // Detach cancels widget & effects cleanly, and /reload (shutdown -> session_start) keeps exactly 1 bus listener
    await commands.get("wf")!.handler("detach", ctx2);
    expect(widgets.has(WORKFLOW_WIDGET_KEY)).toBe(false);
    await emit("session_shutdown", ctx2);
    expect(bus.get(TUI_EFFECTS_CHANGED_EVENT)?.size ?? 0).toBe(0);
    await emit("session_start", ctx2);
    expect(bus.get(TUI_EFFECTS_CHANGED_EVENT)?.size).toBe(1);
    await emit("session_shutdown", ctx2);
    expect(bus.get(TUI_EFFECTS_CHANGED_EVENT)?.size ?? 0).toBe(0);
  });
});
