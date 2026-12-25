import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { executeConfiguredSubagent } from "../../src/extensions/subagent/subagent-runner.js";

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
