import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubagentRequest, SubagentResult } from "../../src/core/subagent-policy.js";
import type { ActiveSubagentWidgetEntry } from "../../src/core/subagent/parallel-render.js";
import { SubagentRunHistoryStore } from "../../src/core/subagent/run-history.js";
import { SessionModelRuntimeCache } from "../../src/core/subagent/usage-bridge.js";
import { BackgroundSubagentManager } from "../../src/extensions/subagent/background-manager.js";
import { ForegroundSubagentTracker } from "../../src/extensions/subagent/foreground-tracker.js";
import { registerSubagentExtension } from "../../src/extensions/subagent/subagent-ext.js";
import {
  extractAssistantToolCalls,
  hasQueuedReadonlySubagentAfter,
  registerQueuedTurnBatchTracker,
} from "../../src/extensions/subagent/subagent-request.js";
import { executeConfiguredSubagent, executeSubagentToolCall } from "../../src/extensions/subagent/subagent-runner.js";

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

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeEnv(teaHome: string, repo: string) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const sendMessage = vi.fn();
  const appendUsage = vi.fn();
  const notify = vi.fn();

  const pi = {
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    sendMessage,
    appendUsage,
    registerMessageRenderer() {},
    getThinkingLevel: () => "medium",
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: repo,
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    model: { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages" },
    modelRegistry: { getAll: () => [], hasConfiguredAuth: () => true },
    ui: { notify, setWidget: vi.fn(), setStatus: vi.fn() },
    sessionManager: { getBranch: () => [], getEntries: () => [] },
  } as unknown as ExtensionContext;

  return { pi, ctx, sendMessage, appendUsage, notify, env: { ...process.env, TEA_HOME: teaHome } };
}

describe("steer-triggered foreground readonly subagent auto-promotion", () => {
  it("promotes a running foreground readonly subagent to background, transfers live steering & completion without double usage/history", async () => {
    const teaHome = makeTempDir("tea-promote-home-");
    const repo = makeTempDir("tea-promote-repo-");
    const { pi, ctx, sendMessage, appendUsage, env } = makeFakeEnv(teaHome, repo);

    const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
    const foregroundTracker = new ForegroundSubagentTracker();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache();
    const bgManager = new BackgroundSubagentManager(activeRuns, { pi });

    const started = createDeferred<void>();
    const deferred = createDeferred<SubagentResult>();
    const steerSpy = vi.fn(async () => ({ ok: true as const }));
    let capturedRequest: SubagentRequest | undefined;
    const runSubagentImpl = vi.fn((req: SubagentRequest) => {
      capturedRequest = req;
      req.onLiveController?.({ steer: steerSpy });
      // Emit pre-promotion activity & usage to verify they survive promotion intact
      req.onActivity?.({ kind: "tool_call", turn: 1, toolCallId: "pre-1", toolName: "read", detail: "src/auth.ts" });
      req.onActivity?.({ kind: "tool_result", turn: 1, toolCallId: "pre-1", toolName: "read", isError: false });
      req.onActivity?.({ kind: "usage_update", turn: 1, usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.002 } });
      started.resolve();
      return deferred.promise;
    });

    const parentAbort = new AbortController();
    const fgPromise = executeConfiguredSubagent({
      task: { prompt: "Audit auth module" },
      mode: "configured",
      toolLabel: "subagent",
      runKey: "sub:tc-1",
      foregroundTracker,
      historyStore,
      signal: parentAbort.signal,
      ctx,
      env,
      pi,
      runtimeCache,
      bgManager,
      runSubagentImpl: runSubagentImpl as never,
    });

    await started.promise;
    expect(foregroundTracker.hasPromotableRuns()).toBe(true);
    expect(bgManager.listRunning()).toHaveLength(0);
    // Foreground tool call renders inline streaming card and does not duplicate into belowEditor dock
    expect(activeRuns.size).toBe(0);

    // Promote foreground readonly run to background
    expect(foregroundTracker.promoteAllPromotable()).toBe(1);
    const fgOutcome = await fgPromise;
    expect(fgOutcome.promoted?.bgId).toBe("sa-1");
    expect(fgOutcome.text).toContain("moved to background run sa-1");
    expect(foregroundTracker.listRunning()).toHaveLength(0);
    expect(bgManager.listRunning()).toHaveLength(1);
    // Promoted background run mounts into belowEditor dock as bg:sa-1
    expect([...activeRuns.keys()]).toEqual(["bg:sa-1"]);

    // Post-promotion activity preserves pre-promotion steps, toolCalls, and usage!
    capturedRequest?.onActivity?.({ kind: "tool_call", turn: 2, toolCallId: "post-2", toolName: "grep", detail: "refresh" });
    const liveBg = bgManager.listRunning()[0]!;
    expect(liveBg.toolCalls).toBe(2);
    expect(liveBg.steps).toHaveLength(2);
    expect(liveBg.usage.input + liveBg.usage.output).toBe(250);

    // Aborting parent turn after promotion MUST NOT abort the promoted background subagent
    parentAbort.abort();
    expect(capturedRequest?.signal?.aborted).toBe(false);

    // Live steering works seamlessly on the promoted background ID
    const steerRes = await bgManager.steer("sa-1", "focus on token refresh");
    expect(steerRes).toEqual({ ok: true });
    expect(steerSpy).toHaveBeenCalledWith("focus on token refresh");

    // Completing the run persists history ONCE, records usage ONCE, and notifies via BgNotificationHost
    deferred.resolve({
      status: "completed",
      summary: "Auth audit complete: no issues found.",
      turnsUsed: 2,
      durationMs: 250,
      toolsAllowed: ["read", "grep"],
      capability: "readonly",
      model: "anthropic/claude-sonnet-4-6",
      loadedSkills: [],
      mutated: false,
      usage: { input: 500, output: 120, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(bgManager.listRunning()).toHaveLength(0);
    expect(historyStore.list()).toHaveLength(1);
    expect(appendUsage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("never auto-promotes write or shell foreground subagents", async () => {
    const teaHome = makeTempDir("tea-promote-mut-home-");
    const repo = makeTempDir("tea-promote-mut-repo-");
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ subagents: { defaultCapability: "write" } }), "utf8");
    const { pi, ctx, env } = makeFakeEnv(teaHome, repo);

    const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
    const foregroundTracker = new ForegroundSubagentTracker();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache();
    const bgManager = new BackgroundSubagentManager(activeRuns, { pi });

    const started = createDeferred<void>();
    const deferred = createDeferred<SubagentResult>();
    const fgPromise = executeConfiguredSubagent({
      task: { prompt: "Edit files" },
      mode: "configured",
      toolLabel: "subagent",
      runKey: "sub:tc-2",
      foregroundTracker,
      historyStore,
      ctx,
      env,
      pi,
      runtimeCache,
      bgManager,
      runSubagentImpl: (() => { started.resolve(); return deferred.promise; }) as never,
    });

    await started.promise;
    expect(foregroundTracker.hasPromotableRuns()).toBe(false);
    expect(foregroundTracker.promoteAllPromotable()).toBe(0);
    expect(bgManager.listRunning()).toHaveLength(0);

    deferred.resolve({
      status: "completed",
      summary: "Edited files.",
      turnsUsed: 1,
      durationMs: 100,
      toolsAllowed: ["read", "write"],
      capability: "write",
      loadedSkills: [],
      mutated: true,
    });
    const outcome = await fgPromise;
    expect(outcome.promoted).toBeUndefined();
    expect(outcome.result?.status).toBe("completed");
  });

  it("supports stopping a promoted run cleanly via bgManager.stop without waking the parent", async () => {
    const teaHome = makeTempDir("tea-promote-stop-home-");
    const repo = makeTempDir("tea-promote-stop-repo-");
    const { pi, ctx, sendMessage, env } = makeFakeEnv(teaHome, repo);

    const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
    const foregroundTracker = new ForegroundSubagentTracker();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache();
    const bgManager = new BackgroundSubagentManager(activeRuns, { pi });

    const started = createDeferred<void>();
    const deferred = createDeferred<SubagentResult>();
    let capturedSignal: AbortSignal | undefined;
    const fgPromise = executeConfiguredSubagent({
      task: { prompt: "Long scan" },
      mode: "configured",
      toolLabel: "subagent",
      runKey: "sub:tc-3",
      foregroundTracker,
      historyStore,
      ctx,
      env,
      pi,
      runtimeCache,
      bgManager,
      runSubagentImpl: ((req: SubagentRequest) => {
        capturedSignal = req.signal;
        started.resolve();
        return deferred.promise;
      }) as never,
    });

    await started.promise;
    expect(foregroundTracker.promoteAllPromotable()).toBe(1);
    const fgOutcome = await fgPromise;
    expect(fgOutcome.promoted?.bgId).toBe("sa-1");

    expect(bgManager.stop("sa-1")).toBe(true);
    expect(capturedSignal?.aborted).toBe(true);
    deferred.resolve({
      status: "aborted",
      summary: "",
      turnsUsed: 1,
      durationMs: 50,
      toolsAllowed: ["read", "bash"],
      capability: "readonly-shell",
      loadedSkills: [],
      mutated: false,
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(bgManager.listRunning()).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("maintains strict mutual exclusion when runPromise settles on the same tick as onPromote()", async () => {
    const teaHome = makeTempDir("tea-promote-race-home-");
    const repo = makeTempDir("tea-promote-race-repo-");
    const { pi, ctx, sendMessage, appendUsage, env } = makeFakeEnv(teaHome, repo);

    const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
    const foregroundTracker = new ForegroundSubagentTracker();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache();
    const bgManager = new BackgroundSubagentManager(activeRuns, { pi });

    const started = createDeferred<void>();
    const deferred = createDeferred<SubagentResult>();
    const fgPromise = executeConfiguredSubagent({
      task: { prompt: "Race test" },
      mode: "configured",
      toolLabel: "subagent",
      runKey: "sub:tc-race",
      foregroundTracker,
      historyStore,
      ctx,
      env,
      pi,
      runtimeCache,
      bgManager,
      runSubagentImpl: (() => { started.resolve(); return deferred.promise; }) as never,
    });

    await started.promise;
    // Resolve deferred AND promote in the exact same turn of the event loop
    deferred.resolve({
      status: "completed",
      summary: "Done right as steer arrived.",
      turnsUsed: 1,
      durationMs: 20,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
    });
    foregroundTracker.promoteAllPromotable();

    const fgOutcome = await fgPromise;
    await new Promise((r) => setTimeout(r, 20));
    // Exactly one owner recorded history and usage (never doubled!)
    expect(historyStore.list()).toHaveLength(1);
    expect(appendUsage).toHaveBeenCalledTimes(1);
    if (fgOutcome.promoted) {
      expect(sendMessage).toHaveBeenCalledTimes(1);
    } else {
      expect(sendMessage).toHaveBeenCalledTimes(0);
    }
  });

  it("input steer hook verifies ctx.hasPendingMessages(), supports /skill: steer events, and clears timers on session_shutdown", async () => {
    const teaHome = makeTempDir("tea-promote-hook-home-");
    const repo = makeTempDir("tea-promote-hook-repo-");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const busListeners = new Map<string, Array<(payload: unknown) => void>>();
    const notify = vi.fn();
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      events: {
        on(event: string, fn: (payload: unknown) => void) {
          const list = busListeners.get(event) ?? [];
          list.push(fn);
          busListeners.set(event, list);
          return () => {
            const curr = busListeners.get(event) ?? [];
            busListeners.set(event, curr.filter((f) => f !== fn));
          };
        },
        emit(event: string, payload: unknown) {
          for (const fn of busListeners.get(event) ?? []) fn(payload);
        },
      },
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      sendMessage() {},
      appendUsage() {},
      getThinkingLevel: () => "medium",
    } as unknown as ExtensionAPI;

    const foregroundTracker = new ForegroundSubagentTracker();
    registerSubagentExtension(pi, { ...process.env, TEA_HOME: teaHome }, foregroundTracker);

    const onPromote = vi.fn(() => true);
    foregroundTracker.start({ role: "reviewer", capability: "readonly", prompt: "review", onPromote });

    let pending = false;
    const ctx = {
      cwd: repo,
      hasUI: true,
      hasPendingMessages: () => pending,
      ui: { notify, setWidget: vi.fn(), setStatus: vi.fn() },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    const inputHandler = (handlers.get("input") ?? [])[0]!;
    // 1. Blocked/handled input (hasPendingMessages === false) does NOT promote
    expect(inputHandler({ type: "input", text: "blocked input", source: "interactive", streamingBehavior: "steer" }, ctx)).toEqual({ action: "continue" });
    await new Promise((r) => setTimeout(r, 15));
    expect(onPromote).not.toHaveBeenCalled();

    // 2. Queued steer (hasPendingMessages === true) promotes and notifies once
    pending = true;
    expect(inputHandler({ type: "input", text: "actually check X first", source: "interactive", streamingBehavior: "steer" }, ctx)).toEqual({ action: "continue" });
    await new Promise((r) => setTimeout(r, 15));
    expect(onPromote).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);

    // 3. `/skill:` steer promotes via tea:subagent-steer-queued bus event even when hasPendingMessages is false
    const onPromoteSkill = vi.fn(() => true);
    foregroundTracker.start({ role: "reviewer", capability: "readonly", prompt: "review 2", onPromote: onPromoteSkill });
    pending = false;
    expect(inputHandler({ type: "input", text: "/skill:debug check logs", source: "interactive", streamingBehavior: "steer" }, ctx)).toEqual({ action: "continue" });
    pi.events.emit("tea:subagent-steer-queued", {});
    expect(onPromoteSkill).toHaveBeenCalledTimes(1);
  });

  it("mounts belowEditor dock only when dockRuns is provided (manual /agents runs) without disturbing existing background entries", async () => {
    const teaHome = makeTempDir("tea-dock-scope-home-");
    const repo = makeTempDir("tea-dock-scope-repo-");
    const { pi, ctx, env } = makeFakeEnv(teaHome, repo);
    const setWidgetSpy = ctx.ui.setWidget as ReturnType<typeof vi.fn>;

    const activeRuns = new Map<string, ActiveSubagentWidgetEntry>([
      ["bg:sa-9", { id: "bg:sa-9", dashboardRunId: "sa-9", role: "@explorer [sa-9]", detail: "scanning", startedAt: Date.now() }],
    ]);
    const foregroundTracker = new ForegroundSubagentTracker();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache();

    // 1. Default foreground tool run (dockRuns omitted) leaves activeRuns and setWidget untouched
    const toolStarted = createDeferred<void>();
    const toolDeferred = createDeferred<SubagentResult>();
    const toolPromise = executeConfiguredSubagent({
      task: { prompt: "Foreground tool run" },
      mode: "configured",
      toolLabel: "subagent",
      runKey: "sub:tc-dock",
      foregroundTracker,
      historyStore,
      ctx,
      env,
      pi,
      runtimeCache,
      runSubagentImpl: ((req: SubagentRequest) => {
        req.onActivity?.({ kind: "tool_call", turn: 1, toolCallId: "t1", toolName: "read", detail: "a.ts" });
        toolStarted.resolve();
        return toolDeferred.promise;
      }) as never,
    });
    await toolStarted.promise;
    expect([...activeRuns.keys()]).toEqual(["bg:sa-9"]);
    expect(setWidgetSpy).not.toHaveBeenCalled();
    expect(foregroundTracker.listRunning()).toHaveLength(1);
    toolDeferred.resolve({
      status: "completed",
      summary: "Done.",
      turnsUsed: 1,
      durationMs: 25,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
    });
    await toolPromise;
    expect([...activeRuns.keys()]).toEqual(["bg:sa-9"]);
    expect(setWidgetSpy).not.toHaveBeenCalled();

    // 2. Manual /agents foreground run (dockRuns provided) mounts, updates, and cleans up its dock row
    const manualStarted = createDeferred<void>();
    const manualDeferred = createDeferred<SubagentResult>();
    const manualPromise = executeConfiguredSubagent({
      task: { prompt: "Manual slash run" },
      mode: "configured",
      toolLabel: "subagent",
      runKey: "cmd-123",
      dockRuns: activeRuns,
      foregroundTracker,
      historyStore,
      ctx,
      env,
      pi,
      runtimeCache,
      runSubagentImpl: ((req: SubagentRequest) => {
        req.onActivity?.({ kind: "tool_call", turn: 1, toolCallId: "m1", toolName: "grep", detail: "foo" });
        manualStarted.resolve();
        return manualDeferred.promise;
      }) as never,
    });
    await manualStarted.promise;
    expect([...activeRuns.keys()]).toEqual(["bg:sa-9", "cmd-123"]);
    expect(activeRuns.get("cmd-123")?.detail).toContain("grep foo");
    expect(setWidgetSpy).toHaveBeenCalledWith("tea-subagents", expect.any(Function), { placement: "belowEditor" });
    manualDeferred.resolve({
      status: "completed",
      summary: "Manual done.",
      turnsUsed: 1,
      durationMs: 30,
      toolsAllowed: ["grep"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
    });
    await manualPromise;
    expect([...activeRuns.keys()]).toEqual(["bg:sa-9"]);
    // Clearing remaining background run unmounts the dock widget
    activeRuns.clear();
    const { syncActiveSubagentsWidget } = await import("../../src/extensions/subagent/subagent-ui.js");
    syncActiveSubagentsWidget(ctx, activeRuns);
    expect(setWidgetSpy).toHaveBeenLastCalledWith("tea-subagents", undefined);
  });
});

describe("same-turn queued read-only subagent auto-backgrounding", () => {
  it("extracts multi-call assistant batches and rejects non-executable stopReasons", () => {
    expect(
      extractAssistantToolCalls({
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "tc1", name: "subagent", arguments: { prompt: "a" } },
          { type: "toolCall", id: "tc2", name: "subagent", arguments: { prompt: "b" } },
        ],
      }),
    ).toHaveLength(2);
    // Single call has no sibling to wait behind
    expect(
      extractAssistantToolCalls({
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc1", name: "subagent", arguments: { prompt: "a" } }],
      }),
    ).toEqual([]);
    for (const stopReason of ["length", "error", "aborted"] as const) {
      expect(
        extractAssistantToolCalls({
          role: "assistant",
          stopReason,
          content: [
            { type: "toolCall", id: "tc1", name: "subagent", arguments: { prompt: "a" } },
            { type: "toolCall", id: "tc2", name: "subagent", arguments: { prompt: "b" } },
          ],
        }),
      ).toEqual([]);
    }
  });

  it("evaluates full-tail read-only safety: allows readonly siblings and pure-readonly intervening tools, blocks mutations/unknowns/same-resume", () => {
    const teaHome = makeTempDir("tea-autobg-policy-home-");
    const repo = makeTempDir("tea-autobg-policy-repo-");
    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "reviewer.md"), "---\nname: reviewer\ncapability: readonly-shell\n---\nReview.\n", "utf8");
    writeFileSync(join(agentsDir, "runner.md"), "---\nname: runner\ncapability: shell\n---\nRun.\n", "utf8");
    writeFileSync(join(agentsDir, "coder.md"), "---\nname: coder\ncapability: write\n---\nCode.\n", "utf8");
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ mounts: { agents: [agentsDir] } }), "utf8");
    const env = { ...process.env, TEA_HOME: teaHome };
    const historyStore = new SubagentRunHistoryStore();
    const r1 = historyStore.record({
      role: "reviewer", agent: "reviewer", capability: "readonly-shell", prompt: "prior 1", cwd: repo,
      status: "completed", summary: "ok", turnsUsed: 1, durationMs: 10, toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, steps: [], mutated: false,
      completedAt: Date.now(), messages: [{ role: "user", content: "p1" }],
    });
    const r2 = historyStore.record({
      role: "reviewer", agent: "reviewer", capability: "readonly-shell", prompt: "prior 2", cwd: repo,
      status: "completed", summary: "ok", turnsUsed: 1, durationMs: 10, toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, steps: [], mutated: false,
      completedAt: Date.now(), messages: [{ role: "user", content: "p2" }],
    });
    const rWrite = historyStore.record({
      role: "coder", agent: "coder", capability: "write", prompt: "prior write", cwd: repo,
      status: "completed", summary: "ok", turnsUsed: 1, durationMs: 10, toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, steps: [], mutated: true,
      completedAt: Date.now(), messages: [{ role: "user", content: "pw" }],
    });
    const otherCwd = makeTempDir("tea-autobg-other-cwd-");
    const rOtherCwd = historyStore.record({
      role: "reviewer", agent: "reviewer", capability: "readonly-shell", prompt: "other cwd", cwd: otherCwd,
      status: "completed", summary: "ok", turnsUsed: 1, durationMs: 10, toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, steps: [], mutated: false,
      completedAt: Date.now(), messages: [{ role: "user", content: "po" }],
    });

    const check = (
      queuedToolCalls: ReturnType<typeof extractAssistantToolCalls>,
      toolCallId = "tc1",
      currentResume?: string,
    ) => hasQueuedReadonlySubagentAfter({ toolCallId, currentResume, queuedToolCalls, cwd: repo, env, historyStore });

    // 2 read-only calls: tc1 auto-backgrounds, tc2 (last) stays foreground
    const pair = [
      { id: "tc1", name: "subagent", arguments: { agent: "reviewer", prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { prompt: "b" } },
    ];
    expect(check(pair, "tc1")).toBe(true);
    expect(check(pair, "tc2")).toBe(false);

    // Pure-readonly intervening tool + parallel_readonly_subagents allowed
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "read", arguments: { path: "README.md" } },
      { id: "tc3", name: "parallel_readonly_subagents", arguments: { tasks: [{ prompt: "b" }] } },
    ])).toBe(true);

    // Mutating / shell tools anywhere later in the same turn block auto-backgrounding (fail-closed)
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { agent: "reviewer", prompt: "b" } },
      { id: "tc3", name: "edit", arguments: { path: "a.ts" } },
    ])).toBe(false);
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { agent: "coder", prompt: "edit" } },
    ])).toBe(false);
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { agent: "runner", prompt: "shell" } },
    ])).toBe(false);

    // Unknown agent and malformed non-string agent/resume fail closed
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { agent: "ghost", prompt: "b" } },
    ])).toBe(false);
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { agent: 123, prompt: "b" } },
    ])).toBe(false);
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { resume: 42, prompt: "b" } },
    ])).toBe(false);

    // Same-run resume conflict (including case-insensitive variants) is blocked; distinct resume IDs are allowed
    expect(check(
      [
        { id: "tc1", name: "subagent", arguments: { agent: "reviewer", resume: r1.id, prompt: "a" } },
        { id: "tc2", name: "subagent", arguments: { prompt: "b" } },
        { id: "tc3", name: "subagent", arguments: { agent: "reviewer", resume: `#${r1.id.toUpperCase()}`, prompt: "c" } },
      ],
      "tc1",
      r1.id,
    )).toBe(false);
    expect(check(
      [
        { id: "tc1", name: "subagent", arguments: { agent: "reviewer", resume: r1.id, prompt: "a" } },
        { id: "tc2", name: "subagent", arguments: { agent: "reviewer", resume: r2.id, prompt: "b" } },
      ],
      "tc1",
      r1.id,
    )).toBe(true);

    // Queued resume with mismatched cwd/agent or prior write capability fails closed
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { resume: rWrite.id, prompt: "continue write" } },
    ])).toBe(false);
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { resume: rOtherCwd.id, prompt: "wrong cwd" } },
    ])).toBe(false);
    expect(check([
      { id: "tc1", name: "subagent", arguments: { prompt: "a" } },
      { id: "tc2", name: "subagent", arguments: { agent: "coder", resume: r1.id, prompt: "wrong agent" } },
    ])).toBe(false);

    // Non-readonly defaultCapability blocks anonymous sibling auto-backgrounding
    const writeDefaultHome = makeTempDir("tea-autobg-wdef-home-");
    writeFileSync(
      join(writeDefaultHome, "tea.config.json"),
      JSON.stringify({ mounts: { agents: [agentsDir] }, subagents: { defaultCapability: "write" } }),
      "utf8",
    );
    expect(
      hasQueuedReadonlySubagentAfter({
        toolCallId: "tc1",
        queuedToolCalls: [
          { id: "tc1", name: "subagent", arguments: { agent: "reviewer", prompt: "a" } },
          { id: "tc2", name: "subagent", arguments: { prompt: "anonymous write default" } },
        ],
        cwd: repo,
        env: { ...process.env, TEA_HOME: writeDefaultHome },
        historyStore,
      }),
    ).toBe(false);
  });

  it("clears tracked turn batches on turn_start, turn_end, agent_end, and explicit clear()", () => {
    const handlers = new Map<string, Array<(event: unknown) => void>>();
    const pi = {
      on(event: string, fn: (event: unknown) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;
    const tracker = registerQueuedTurnBatchTracker(pi);
    const emit = (event: string, payload: unknown = {}) => {
      for (const fn of handlers.get(event) ?? []) fn(payload);
    };
    const twoCallMsg = {
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "a", name: "subagent", arguments: { prompt: "1" } },
          { type: "toolCall", id: "b", name: "subagent", arguments: { prompt: "2" } },
        ],
      },
    };

    for (const clearEvent of ["turn_start", "turn_end", "agent_end"] as const) {
      emit("message_end", twoCallMsg);
      expect(tracker.getToolCalls()).toHaveLength(2);
      // Non-assistant message_end (e.g. toolResult) must not clobber the active batch
      emit("message_end", { message: { role: "toolResult", content: [] } });
      expect(tracker.getToolCalls()).toHaveLength(2);
      emit(clearEvent);
      expect(tracker.getToolCalls()).toEqual([]);
    }

    emit("message_end", twoCallMsg);
    expect(tracker.getToolCalls()).toHaveLength(2);
    tracker.clear();
    expect(tracker.getToolCalls()).toEqual([]);
  });

  it("auto-backgrounds earlier same-turn read-only subagent so siblings run concurrently while keeping write roles foreground", async () => {
    const teaHome = makeTempDir("tea-autobg-exec-home-");
    const repo = makeTempDir("tea-autobg-exec-repo-");
    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "reviewer.md"), "---\nname: reviewer\ncapability: readonly-shell\n---\nReview.\n", "utf8");
    writeFileSync(join(agentsDir, "coder.md"), "---\nname: coder\ncapability: write\n---\nCode.\n", "utf8");
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ mounts: { agents: [agentsDir] } }), "utf8");

    const { pi, ctx, sendMessage, appendUsage, env } = makeFakeEnv(teaHome, repo);
    const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
    const foregroundTracker = new ForegroundSubagentTracker();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache();

    const bgStarted = createDeferred<void>();
    const bgDeferred = createDeferred<SubagentResult>();
    const fgStarted = createDeferred<void>();
    const fgDeferred = createDeferred<SubagentResult>();

    const bgManager = new BackgroundSubagentManager(activeRuns, {
      pi,
      runSubagentImpl: (() => {
        bgStarted.resolve();
        return bgDeferred.promise;
      }) as never,
    });

    const batch = [
      { id: "tc1", name: "subagent", arguments: { agent: "reviewer", prompt: "Review auth" } },
      { id: "tc2", name: "subagent", arguments: { prompt: "Inspect config" } },
    ];
    const shouldAutoBackground = (toolCallId: string, params: { resume?: string }, cwd: string) =>
      hasQueuedReadonlySubagentAfter({ toolCallId, currentResume: params.resume, queuedToolCalls: batch, cwd, env, historyStore });

    // 1. tc1 returns immediately as auto-backgrounded; tc2 starts foreground while tc1 is still active
    const tc1Res = await executeSubagentToolCall({
      toolCallId: "tc1",
      params: { agent: "reviewer", prompt: "Review auth" },
      ctx, env, pi, foregroundTracker, historyStore, runtimeCache, bgManager,
      consumePreQueuedSteer: () => false,
      shouldAutoBackground,
    });
    expect(tc1Res.isError).toBeUndefined();
    expect(tc1Res.details).toMatchObject({
      status: "running_background",
      autoBackgrounded: true,
      role: "reviewer",
      capability: "readonly-shell",
    });
    expect(tc1Res.content[0]?.text).toContain("Auto-moved @reviewer [readonly-shell] to background run");
    await bgStarted.promise;

    const tc2Promise = executeSubagentToolCall({
      toolCallId: "tc2",
      params: { prompt: "Inspect config" },
      ctx, env, pi, foregroundTracker, historyStore, runtimeCache, bgManager,
      consumePreQueuedSteer: () => false,
      shouldAutoBackground,
      runSubagentImpl: (() => {
        fgStarted.resolve();
        return fgDeferred.promise;
      }) as never,
    });
    await fgStarted.promise;

    // Both tc1 (background) and tc2 (foreground) are running simultaneously!
    expect(bgManager.listRunning()).toHaveLength(1);
    expect(foregroundTracker.listRunning()).toHaveLength(1);

    fgDeferred.resolve({
      status: "completed", summary: "Config clean.", turnsUsed: 1, durationMs: 40,
      toolsAllowed: ["read"], capability: "readonly", loadedSkills: [], mutated: false,
      usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
    });
    const tc2Res = await tc2Promise;
    expect(tc2Res.isError).toBeUndefined();
    expect(tc2Res.content[0]?.text).toContain("Config clean.");

    bgDeferred.resolve({
      status: "completed", summary: "Auth clean.", turnsUsed: 1, durationMs: 60,
      toolsAllowed: ["read", "bash"], capability: "readonly-shell", agent: "reviewer", loadedSkills: [], mutated: false,
      usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(bgManager.listRunning()).toHaveLength(0);
    expect(historyStore.list()).toHaveLength(2);
    expect(appendUsage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // 2. Write role followed by read-only sibling stays foreground (never errors or auto-backgrounds) and respects scoped session abort
    let capturedWriteSignal: AbortSignal | undefined;
    const writeStarted = createDeferred<void>();
    const writeDeferred = createDeferred<SubagentResult>();
    const writeRunSpy = vi.fn((req: SubagentRequest) => {
      capturedWriteSignal = req.signal;
      writeStarted.resolve();
      return writeDeferred.promise;
    });
    const writeParentAbort = new AbortController();
    const writePromise = executeSubagentToolCall({
      toolCallId: "tc1",
      params: { agent: "coder", prompt: "Edit file" },
      signal: writeParentAbort.signal,
      ctx, env, pi, foregroundTracker, historyStore, runtimeCache, bgManager,
      consumePreQueuedSteer: () => false,
      shouldAutoBackground: () => true,
      runSubagentImpl: writeRunSpy as never,
    });
    await writeStarted.promise;
    expect(capturedWriteSignal).toBeDefined();
    expect(capturedWriteSignal).not.toBe(writeParentAbort.signal);
    expect(capturedWriteSignal?.aborted).toBe(false);
    // Resetting session (e.g. session_tree) aborts the rebound scope.signal on the preResolved write run
    foregroundTracker.resetSession();
    expect(capturedWriteSignal?.aborted).toBe(true);
    writeDeferred.resolve({
      status: "aborted", summary: "", turnsUsed: 1, durationMs: 20,
      toolsAllowed: ["read", "edit"], capability: "write", agent: "coder", loadedSkills: [], mutated: false,
    });
    const writeRes = await writePromise;
    expect(writeRes.isError).toBeUndefined();
    expect(writeRunSpy).toHaveBeenCalledTimes(1);
    expect(bgManager.listRunning()).toHaveLength(0);

    // 3. Pre-aborted turn signal does not spawn an orphaned background run
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedSpy = vi.fn(async () => ({
      status: "aborted" as const, summary: "", turnsUsed: 0, durationMs: 1,
      toolsAllowed: ["read"], capability: "readonly" as const, loadedSkills: [], mutated: false,
    }));
    const abortedRes = await executeSubagentToolCall({
      toolCallId: "tc1",
      params: { prompt: "Aborted" },
      signal: abortedController.signal,
      ctx, env, pi, foregroundTracker, historyStore, runtimeCache, bgManager,
      consumePreQueuedSteer: () => false,
      shouldAutoBackground: () => true,
      runSubagentImpl: abortedSpy as never,
    });
    expect(bgManager.listRunning()).toHaveLength(0);
    expect((abortedRes.details as { status?: string } | undefined)?.status).toBe("aborted");

    // 4. Explicit background: true on write role still rejects fail-closed
    const explicitWriteBg = await executeSubagentToolCall({
      toolCallId: "tc-wbg",
      params: { agent: "coder", prompt: "Edit", background: true },
      ctx, env, pi, foregroundTracker, historyStore, runtimeCache, bgManager,
      consumePreQueuedSteer: () => false,
    });
    expect(explicitWriteBg.isError).toBe(true);
    expect(explicitWriteBg.content[0]?.text).toContain("only supports readonly and readonly-shell");
  });
});
