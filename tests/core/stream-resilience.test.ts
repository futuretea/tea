import { VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventLoopLagMonitor,
  StreamInactivityWatchdog,
  isProviderKeepaliveEvent,
  isStreamActivityDeltaEvent,
  resolveStreamWatchdogPolicy,
} from "../../src/core/guard/stream/inactivity-watchdog.js";
import {
  CacheControlFallbackTracker,
  extractProviderStreamErrorText,
  isCacheControlRejectionError,
  stripCacheControlFromPayload,
} from "../../src/core/guard/stream/cache-control-fallback.js";
import {
  computeReplyOverlapRatio,
  isNearDuplicateReply,
} from "../../src/core/guard/stream/duplicate-reply.js";
import {
  RtkCommandBridge,
  isSimpleRtkEligibleCommand,
} from "../../src/core/guard/stream/rtk-bridge.js";
import { registerStreamResilienceExtension } from "../../src/extensions/guard/stream-resilience-ext.js";

describe("inactivity-watchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts after idleMs when keepalives arrive without real model deltas", () => {
    const onTimeout = vi.fn();
    const watchdog = new StreamInactivityWatchdog();
    watchdog.arm({ idleMs: 10_000, keepaliveDeadMs: 4_000, onTimeout });

    // Periodic keepalives keep keepalive timer alive but MUST NOT reset delta timer
    vi.advanceTimersByTime(3_000);
    watchdog.onProviderStreamEvent({ type: "ping" });
    vi.advanceTimersByTime(3_000);
    watchdog.onProviderStreamEvent({ type: "ping" });
    vi.advanceTimersByTime(3_000);
    watchdog.onProviderStreamEvent({ type: "ping" });
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[0]?.tier).toBe("delta_idle");
    expect(onTimeout.mock.calls[0]?.[0]?.localStall).toBe(false);
    watchdog.dispose();
  });

  it("fires keepalive_dead_socket sooner once periodic keepalives stop, without treating OpenAI Responses one-shot lifecycle events as keepalives", () => {
    const onTimeout = vi.fn();
    const watchdog = new StreamInactivityWatchdog();
    watchdog.arm({ idleMs: 30_000, keepaliveDeadMs: 5_000, onTimeout });

    // One-shot OpenAI Responses lifecycle events MUST NOT arm keepalive_dead_socket
    expect(isProviderKeepaliveEvent({ type: "response.in_progress" })).toBe(false);
    expect(isProviderKeepaliveEvent({ type: "response.queued" })).toBe(false);
    expect(isProviderKeepaliveEvent({ type: "ping" })).toBe(true);
    expect(isProviderKeepaliveEvent({ type: "keepalive" })).toBe(true);
    expect(isProviderKeepaliveEvent({ type: "keep_alive" })).toBe(true);
    expect(isProviderKeepaliveEvent(": ping")).toBe(true);

    watchdog.onProviderStreamEvent({ type: "response.queued" });
    watchdog.onProviderStreamEvent({ type: "response.in_progress" });
    vi.advanceTimersByTime(10_000);
    expect(onTimeout).not.toHaveBeenCalled();

    // Genuine periodic keepalive arms keepalive_dead_socket and fires after keepaliveDeadMs silence
    watchdog.onProviderStreamEvent({ type: "ping" });
    vi.advanceTimersByTime(4_999);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[0]?.tier).toBe("keepalive_dead_socket");
    watchdog.dispose();
  });

  it("preserves full 480s reasoning idleMs after OpenAI Responses response.in_progress / response.queued", () => {
    const onTimeout = vi.fn();
    const watchdog = new StreamInactivityWatchdog();
    watchdog.arm({ idleMs: 480_000, keepaliveDeadMs: 60_000, onTimeout });

    watchdog.onProviderStreamEvent({ type: "response.created" });
    watchdog.onProviderStreamEvent({ type: "response.queued" });
    watchdog.onProviderStreamEvent({ type: "response.in_progress" });

    vi.advanceTimersByTime(479_999);
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[0]?.tier).toBe("delta_idle");
    watchdog.dispose();
  });

  it("pauses during tool execution and blocking UI prompts and re-arms on local stall", () => {
    const onTimeout = vi.fn();
    let simulatedClock = 0;
    const lagMonitor = new EventLoopLagMonitor({ intervalMs: 2_000, now: () => simulatedClock });
    const watchdog = new StreamInactivityWatchdog({ lagMonitor, now: () => simulatedClock });
    watchdog.arm({ idleMs: 10_000, keepaliveDeadMs: 4_000, onTimeout });

    // Tool execution pause prevents timeout even over long durations
    watchdog.pauseToolExecution();
    vi.advanceTimersByTime(30_000);
    expect(onTimeout).not.toHaveBeenCalled();
    watchdog.resumeToolExecution();

    // UI prompt pause prevents timeout
    watchdog.pauseUiPrompt();
    vi.advanceTimersByTime(30_000);
    expect(onTimeout).not.toHaveBeenCalled();
    watchdog.resumeUiPrompt();

    // Simulate a sudden laptop sleep / event-loop stall (clock jumps by 15s) -> re-arms up to 3 times
    simulatedClock += 15_000;
    vi.advanceTimersByTime(10_000);
    expect(onTimeout).not.toHaveBeenCalled();

    // Normal expiry without lag trips on next window
    simulatedClock += 2_000;
    vi.advanceTimersByTime(10_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    watchdog.dispose();
  });

  it("resets delta timer on text_delta and re-arms both tiers on local stall after keepalive (P0-1 & P1-2)", () => {
    expect(isStreamActivityDeltaEvent({ type: "text_delta" })).toBe(true);
    expect(isStreamActivityDeltaEvent({ type: "thinking_delta" })).toBe(true);
    expect(isStreamActivityDeltaEvent({ type: "toolcall_delta" })).toBe(true);

    const onTimeout = vi.fn();
    let simulatedClock = 0;
    const lagMonitor = new EventLoopLagMonitor({ intervalMs: 2_000, now: () => simulatedClock });
    const watchdog = new StreamInactivityWatchdog({ lagMonitor, now: () => simulatedClock });
    // Both timers expire on the same tick (4s): keepaliveTimer fires first and must re-arm BOTH tiers.
    watchdog.arm({ idleMs: 4_000, keepaliveDeadMs: 4_000, onTimeout });
    watchdog.onProviderStreamEvent({ type: "ping" });

    simulatedClock += 15_000;
    vi.advanceTimersByTime(4_000);
    expect(onTimeout).not.toHaveBeenCalled();

    // text_delta resets delta timer and keeps healthy stream alive across subsequent windows
    watchdog.onModelDelta();
    simulatedClock += 2_000;
    vi.advanceTimersByTime(3_000);
    expect(onTimeout).not.toHaveBeenCalled();
    watchdog.dispose();
  });

  it("resolves policy defaults and custom overrides", () => {
    expect(resolveStreamWatchdogPolicy(undefined).enabled).toBe(true);
    expect(resolveStreamWatchdogPolicy(false).enabled).toBe(false);
    expect(resolveStreamWatchdogPolicy({ enabled: true, idleMs: 20_000 }).idleMs).toBe(20_000);
  });
});

describe("cache-control-fallback", () => {
  it("matches explicit cache_control rejections and strips cache_control recursively copy-on-write", () => {
    expect(isCacheControlRejectionError("Invalid parameter: cache_control is not supported")).toBe(true);
    expect(isCacheControlRejectionError("extra_forbidden: messages.0.content.0.cache_control")).toBe(true);
    expect(isCacheControlRejectionError("Rate limit exceeded")).toBe(false);

    expect(extractProviderStreamErrorText({ error: { message: "unknown field cache_control" } })).toContain("cache_control");

    const tracker = new CacheControlFallbackTracker();
    const ep = { provider: "compat", baseUrl: "https://proxy.example/v1", modelId: "m1" };
    expect(tracker.shouldStrip(ep)).toBe(false);
    expect(tracker.recordRejectionIfMatched(ep, "unsupported field: cache_control")).toBe(true);
    expect(tracker.shouldStrip(ep)).toBe(true);
    expect(tracker.shouldStrip({ ...ep, modelId: "m2" })).toBe(false);

    const payload = {
      model: "m1",
      cache_control: { type: "ephemeral" },
      messages: [
        { role: "system", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
      ],
    };
    const stripped = stripCacheControlFromPayload(payload);
    expect(stripped.changed).toBe(true);
    expect(stripped.payload).toEqual({
      model: "m1",
      messages: [{ role: "system", content: [{ type: "text", text: "hi" }] }],
    });
    // Original payload untouched (copy-on-write)
    expect("cache_control" in payload).toBe(true);
  });

  it("wires provider_stream_event error detection into before_provider_request stripping", () => {
    const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
    const pi = {
      on: (event: string, fn: (e: unknown, c: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    const tmp = mkdtempSync(join(tmpdir(), "tea-stream-res-"));
    try {
      registerStreamResilienceExtension(pi as never, { TEA_HOME: tmp });
      const ctx = {
        cwd: tmp,
        hasUI: false,
        model: { provider: "openai", baseUrl: "https://gw.test/v1", id: "gpt-compat", reasoning: false },
        ui: { notify: vi.fn() },
        abort: vi.fn(),
      };
      const streamFn = handlers.get("provider_stream_event")?.[0]!;
      const reqFn = handlers.get("before_provider_request")?.[0]!;
      streamFn({ provider: "openai", model: "gpt-compat", data: { error: { message: "cache_control is not allowed" } } }, ctx);
      const patched = reqFn({ payload: { messages: [{ content: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }] }] } }, ctx) as {
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
      expect(patched.messages[0]?.content[0]).toEqual({ type: "text", text: "a" });

      // P1-3 regression: under virtual tea/<id> route with shared model IDs across multiple providers,
      // route branch state disambiguates the active physical provider without cross-poisoning.
      const physModels = [
        { provider: "compat", baseUrl: "https://gw.test/v1", id: "gpt-5", reasoning: false },
        { provider: "openai", baseUrl: "https://api.openai.com/v1", id: "gpt-5", reasoning: true },
        { provider: "anthropic", baseUrl: "https://api.anthropic.com", id: "claude-sonnet", reasoning: true },
      ];
      const virtualCtx = {
        cwd: tmp,
        hasUI: false,
        model: { provider: "tea", api: "pi-virtual", id: "smart", reasoning: false },
        modelRegistry: {
          find: (p: string, id: string) => physModels.find((m) => m.provider === p && m.id === id),
          getAll: () => physModels,
        },
        sessionManager: {
          getBranch: () => [
            {
              type: "custom",
              customType: VIRTUAL_MODEL_STATE_ENTRY,
              data: {
                provider: "tea",
                modelId: "smart",
                state: {
                  tier: "economy",
                  modelRef: "compat/gpt-5",
                  thinkingLevel: "off",
                  pin: "auto",
                  lastReason: "lookup",
                  lastSource: "heuristic",
                  history: [],
                },
              },
            },
          ],
        },
        ui: { notify: vi.fn() },
        abort: vi.fn(),
      };
      streamFn({ provider: "compat", model: "gpt-5", data: { error: { message: "cache_control is unsupported" } } }, virtualCtx);
      const ecoPatched = reqFn(
        { payload: { model: "gpt-5", cache_control: { type: "ephemeral" } } },
        virtualCtx,
      ) as Record<string, unknown>;
      expect("cache_control" in ecoPatched).toBe(false);
      // Primary physical model must NOT be cross-poisoned
      const primaryUnchanged = reqFn(
        { payload: { model: "claude-sonnet", cache_control: { type: "ephemeral" } } },
        virtualCtx,
      );
      expect(primaryUnchanged).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("duplicate-reply", () => {
  it("detects near-duplicate Chinese and English restatements while ignoring short or distinct replies", () => {
    const a = "接下来我会先检查 src/extensions/guard-gate-ext.ts 的实现逻辑，然后补充完整的单元测试用例并运行验证。";
    const b = "接下来我会先检查 src/extensions/guard-gate-ext.ts 的实现逻辑，然后补充完整的单元测试并运行验证。";
    const c = "我已经定位到问题根因位于 compaction-cache-ext.ts 的信号判断顺序，正在修复并验证测试。";
    expect(computeReplyOverlapRatio(a, b)).toBeGreaterThanOrEqual(0.7);
    expect(isNearDuplicateReply(a, b)).toBe(true);
    expect(isNearDuplicateReply(a, c)).toBe(false);
    expect(isNearDuplicateReply("short text", "short text")).toBe(false);
  });
});

describe("rtk-bridge", () => {
  it("rewrites via rtk runner with LRU caching, dedupes in-flight calls, and disables cleanly on ENOENT", async () => {
    expect(isSimpleRtkEligibleCommand("git diff HEAD~1")).toBe(true);
    expect(isSimpleRtkEligibleCommand("git diff | head")).toBe(false);
    expect(isSimpleRtkEligibleCommand("rtk git diff")).toBe(false);

    const runner = vi.fn(async (cmd: string) => ({ ok: true, stdout: `rtk ${cmd}` }));
    const bridge = new RtkCommandBridge(runner);
    const [r1, r2] = await Promise.all([bridge.maybeRewrite("git status"), bridge.maybeRewrite("git status")]);
    expect(r1).toBe("rtk git status");
    expect(r2).toBe("rtk git status");
    expect(runner).toHaveBeenCalledTimes(1);

    // Cached hit
    expect(await bridge.maybeRewrite("git status")).toBe("rtk git status");
    expect(runner).toHaveBeenCalledTimes(1);

    // Declining rewrite (empty or identical stdout) must NOT force `rtk ` prefix (P1-4b)
    const declineRunner = vi.fn(async (cmd: string) => ({ ok: true, stdout: cmd }));
    const declineBridge = new RtkCommandBridge(declineRunner);
    expect(await declineBridge.maybeRewrite("git status --porcelain")).toBeUndefined();

    // Missing binary disables future spawns
    const missingRunner = vi.fn(async () => ({ ok: false, stdout: "", enoent: true }));
    const missingBridge = new RtkCommandBridge(missingRunner);
    expect(await missingBridge.maybeRewrite("git diff")).toBeUndefined();
    expect(await missingBridge.maybeRewrite("git status")).toBeUndefined();
    expect(missingRunner).toHaveBeenCalledTimes(1);
  });
});

describe("registerStreamResilienceExtension watchdog & message_end lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setupStreamResilienceHarness(teaHome: string) {
    const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
    const pi = {
      on: (event: string, fn: (e: unknown, c: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    registerStreamResilienceExtension(pi as never, { TEA_HOME: teaHome });
    const emit = (event: string, payload: unknown, ctx: unknown) => {
      let last: unknown;
      for (const fn of handlers.get(event) ?? []) last = fn(payload, ctx);
      return last;
    };
    return { emit };
  }

  it("arms standard vs reasoning idleMs (including virtual route lookup), resets on delta, pauses on tool/UI, and aborts on timeout", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tea-stream-ext-wd-"));
    try {
      const { emit } = setupStreamResilienceHarness(tmp);
      const notify = vi.fn();
      const abort = vi.fn();
      const stdCtx = {
        cwd: tmp,
        hasUI: true,
        model: { provider: "openai", baseUrl: "https://api.openai.com/v1", id: "gpt-4o-mini", reasoning: false },
        ui: { notify },
        abort,
      };

      // 1. Non-reasoning model: turn_start arms 120s idleMs, message_update resets timer, tool & UI prompts pause timer
      emit("turn_start", {}, stdCtx);
      vi.advanceTimersByTime(100_000);
      emit("message_update", { assistantMessageEvent: { type: "text_delta" } }, stdCtx);
      vi.advanceTimersByTime(100_000);
      expect(abort).not.toHaveBeenCalled();

      // Pause during long tool execution + UI prompt
      emit("tool_execution_start", {}, stdCtx);
      vi.advanceTimersByTime(200_000);
      expect(abort).not.toHaveBeenCalled();
      emit("tool_execution_end", {}, stdCtx);

      emit("ui_prompt_start", {}, stdCtx);
      vi.advanceTimersByTime(200_000);
      expect(abort).not.toHaveBeenCalled();
      emit("ui_prompt_end", {}, stdCtx);

      // Idle 120s after resume trips watchdog -> notify + ctx.abort()
      vi.advanceTimersByTime(119_999);
      expect(abort).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(abort).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.stringContaining("Stream watchdog aborted stalled request"), "warning");

      // 2. Virtual route resolving to reasoning physical model uses 480s reasoningIdleMs and disarms on message_end
      abort.mockClear();
      notify.mockClear();
      const physReasoning = { provider: "anthropic", baseUrl: "https://api.anthropic.com", id: "claude-opus-4-6", reasoning: true };
      const virtualCtx = {
        cwd: tmp,
        hasUI: true,
        model: { provider: "tea", api: "pi-virtual", id: "smart", reasoning: false },
        modelRegistry: {
          find: (p: string, id: string) => (p === "anthropic" && id === "claude-opus-4-6" ? physReasoning : undefined),
          getAll: () => [physReasoning],
        },
        sessionManager: {
          getBranch: () => [
            {
              type: "custom",
              customType: VIRTUAL_MODEL_STATE_ENTRY,
              data: {
                provider: "tea",
                modelId: "smart",
                state: {
                  tier: "primary",
                  modelRef: "anthropic/claude-opus-4-6",
                  thinkingLevel: "high",
                  pin: "auto",
                  lastReason: "complex",
                  lastSource: "heuristic",
                  history: [],
                },
              },
            },
          ],
        },
        ui: { notify },
        abort,
      };
      emit("message_start", { message: { role: "assistant" } }, virtualCtx);
      vi.advanceTimersByTime(479_000);
      expect(abort).not.toHaveBeenCalled();
      // message_end disarms cleanly before 480s
      emit("message_end", { message: { role: "assistant", stopReason: "stop" } }, virtualCtx);
      vi.advanceTimersByTime(60_000);
      expect(abort).not.toHaveBeenCalled();

      // 3. agent_settled disarms an armed watchdog cleanly
      emit("turn_start", {}, stdCtx);
      emit("agent_settled", {}, stdCtx);
      vi.advanceTimersByTime(200_000);
      expect(abort).not.toHaveBeenCalled();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("records HTTP 4xx cache_control rejection in message_end, honors disabled watchdog config, and clears tracker on session_shutdown", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tea-stream-ext-4xx-"));
    try {
      writeFileSync(
        join(tmp, "tea.config.json"),
        JSON.stringify({ guardrails: { streamInactivityWatchdog: false } }),
        "utf8",
      );
      const { emit } = setupStreamResilienceHarness(tmp);
      const abort = vi.fn();
      const ctx = {
        cwd: tmp,
        hasUI: false,
        model: { provider: "compat", baseUrl: "https://gw.test/v1", id: "gpt-compat", reasoning: false },
        ui: { notify: vi.fn() },
        abort,
      };

      // Disabled watchdog config never arms or aborts
      emit("turn_start", {}, ctx);
      vi.advanceTimersByTime(600_000);
      expect(abort).not.toHaveBeenCalled();

      // Non-SSE HTTP 4xx cache_control rejection arrives via message_end -> before_provider_request strips cache_control
      emit(
        "message_end",
        {
          message: {
            role: "assistant",
            provider: "compat",
            model: "gpt-compat",
            stopReason: "error",
            errorMessage: "400 Bad Request: unknown field cache_control in messages[0]",
          },
        },
        ctx,
      );
      const stripped = emit(
        "before_provider_request",
        { payload: { model: "gpt-compat", cache_control: { type: "ephemeral" } } },
        ctx,
      ) as Record<string, unknown> | undefined;
      expect(stripped).toBeDefined();
      expect("cache_control" in stripped!).toBe(false);

      // session_shutdown clears tracker so subsequent request is no longer stripped
      emit("session_shutdown", {}, ctx);
      const afterShutdown = emit(
        "before_provider_request",
        { payload: { model: "gpt-compat", cache_control: { type: "ephemeral" } } },
        ctx,
      );
      expect(afterShutdown).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
