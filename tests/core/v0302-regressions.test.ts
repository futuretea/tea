import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlanId } from "../../src/core/config/plan-store.js";
import { runParallelReadonlySubagents } from "../../src/core/subagent-parallel.js";
import type { SubagentRequest, SubagentResult } from "../../src/core/subagent-policy.js";
import { renderSubagentDashboard } from "../../src/core/subagent/panel-render.js";
import { SubagentDashboardState } from "../../src/core/subagent/panel-state.js";
import {
  ParallelRateLimitController,
  ParallelTaskQueue,
} from "../../src/core/subagent/parallel-scheduler.js";
import {
  SubagentPersistenceStore,
  SubagentRunHistoryStore,
  extractSubagentArtifactRefs,
  formatDuplicateDispatchMessage,
  formatSubagentSummaryPreview,
  rewriteExpiredSpillPathsInText,
} from "../../src/core/subagent/run-history.js";
import type { FooterThemeAdapter } from "../../src/core/tui/tui-primitives.js";
import { registerPlanExtension } from "../../src/extensions/plan/index.js";
import { restorePlanLeaderModel } from "../../src/extensions/plan/plan-handoff.js";
import { PLAN_STATE_ENTRY_TYPE, readSessionPlanState } from "../../src/extensions/plan/plan-state.js";
import {
  ADVISOR_OVERRIDE_ENTRY_TYPE,
  readSessionAdvisorOverride,
} from "../../src/extensions/router/advisor/state.js";
import {
  TEAM_SESSION_CHANGED_EVENT,
  TEAM_SESSION_ENTRY_TYPE,
  TEAM_STATUS_KEY,
  readSessionTeamSelection,
} from "../../src/extensions/router/team/session-state.js";
import {
  applyTeamLeaderToCurrentSession,
  switchSessionToTeamProfile,
} from "../../src/extensions/router/team/session-switch.js";
import {
  formatHistoryEntryDetail,
  formatHistorySummaryLine,
  getSubagentArgumentCompletions,
  handleSubagentSlashCommand,
} from "../../src/extensions/subagent/subagent-slash.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface MockModel {
  readonly provider: string;
  readonly id: string;
  readonly baseUrl?: string;
}

const OPUS: MockModel = { provider: "anthropic", id: "claude-opus-4-5" };
const GPT5: MockModel = { provider: "openai", id: "gpt-5.4" };
const CODEX: MockModel = { provider: "openai", id: "gpt-5.3-codex" };
const PLAIN_THEME: FooterThemeAdapter = {
  fg: (_c, s) => s,
  bold: (s) => s,
};

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function makeSubagentResult(partial: Partial<SubagentResult> = {}): SubagentResult {
  return {
    status: "completed",
    summary: "ok",
    turnsUsed: 1,
    durationMs: 1,
    toolsAllowed: ["read", "grep", "find", "ls"],
    capability: "readonly",
    loadedSkills: [],
    mutated: false,
    ...partial,
  };
}

class MockModelRegistry {
  private readonly models: readonly MockModel[];
  private readonly authed: ReadonlySet<string>;

  constructor(models: readonly MockModel[], authed: ReadonlySet<string>) {
    this.models = models;
    this.authed = authed;
  }

  getAll(): readonly MockModel[] {
    return this.models;
  }

  find(provider: string, id: string): MockModel | undefined {
    return this.models.find(
      (m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id.toLowerCase() === id.toLowerCase(),
    );
  }

  hasConfiguredAuth(model: unknown): boolean {
    const m = model as { provider?: string } | undefined;
    return Boolean(m?.provider && this.authed.has(m.provider.toLowerCase()));
  }
}

function createTeamSessionHarness(opts: {
  cwd: string;
  models: readonly MockModel[];
  authedProviders: readonly string[];
  initialModel?: MockModel;
  initialEffort?: string;
  initialEntries?: Array<{ type: string; customType?: string; data?: unknown }>;
  setModelImpl?: (model: unknown, current: { model: MockModel | undefined }) => Promise<boolean>;
  setThinkingLevelImpl?: (level: string, current: { effort: string | undefined }) => void;
  appendEntryImpl?: (customType: string, data: unknown, entries: Array<{ type: string; customType?: string; data?: unknown }>) => void;
}) {
  const state = { model: opts.initialModel, effort: opts.initialEffort };
  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [...(opts.initialEntries ?? [])];
  const statuses = new Map<string, string | undefined>();
  const events: Array<{ name: string; payload: unknown }> = [];
  const notifications: Array<{ msg: string; level?: string }> = [];
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const authed = new Set(opts.authedProviders.map((p) => p.toLowerCase()));
  const registry = new MockModelRegistry(opts.models, authed);

  const pi = {
    setModel: async (m: unknown) => {
      if (opts.setModelImpl) return opts.setModelImpl(m, state);
      state.model = m as MockModel;
      return true;
    },
    setThinkingLevel: (level: string) => {
      if (opts.setThinkingLevelImpl) {
        opts.setThinkingLevelImpl(level, state);
        return;
      }
      state.effort = level;
    },
    getThinkingLevel: () => state.effort,
    appendEntry: (customType: string, data: unknown) => {
      if (opts.appendEntryImpl) {
        opts.appendEntryImpl(customType, data, entries);
        return;
      }
      entries.push({ type: "custom", customType, data });
    },
    events: {
      emit: (name: string, payload?: unknown) => {
        events.push({ name, payload });
      },
      on: () => () => {},
    },
    on: () => {},
    registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => {
      commands.set(name, def);
    },
    registerTool: () => {},
    sendMessage: () => {},
    sendUserMessage: () => {},
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: opts.cwd,
    hasUI: true,
    mode: "tui",
    get model() {
      return state.model;
    },
    get thinkingLevel() {
      return state.effort;
    },
    modelRegistry: registry,
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
    },
    ui: {
      setStatus: (key: string, text: string | undefined) => {
        statuses.set(key, text);
      },
      notify: (msg: string, level?: string) => {
        notifications.push({ msg, level });
      },
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    entries,
    statuses,
    events,
    notifications,
    commands,
    getModel: () => state.model,
    getEffort: () => state.effort,
  };
}

describe("P1-1: rate-limit cooldown persists after retry exhaustion", () => {
  it("enforces Retry-After cooldown for the next same-scope task after a task exhausts 429 retries, without blocking an independent provider", async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const now = () => nowMs;
    const modelA = { provider: "provider-a", id: "model-a", baseUrl: "https://api.a.test/v1" };
    const modelB = { provider: "provider-b", id: "model-b", baseUrl: "https://api.b.test/v1" };

    // Case 1: maxConcurrency=1, maxRateLimitRetries=1 — both t1 & t2 get 429 until t1 exhausts retries;
    // t2 MUST still wait full 250ms after t1's final retry-exhausted 429.
    const log1: Array<{ task: string; at: number }> = [];
    let bAttempts = 0;
    const run1 = runParallelReadonlySubagents({
      maxConcurrency: 1,
      maxRateLimitRetries: 1,
      retryBaseDelayMs: 50,
      now,
      tasks: [
        { id: "t1", request: { cwd: process.cwd(), prompt: "t1", model: modelA } as SubagentRequest },
        { id: "t2", request: { cwd: process.cwd(), prompt: "t2", model: modelA } as SubagentRequest },
      ],
      runner: async (req) => {
        log1.push({ task: req.prompt, at: nowMs });
        if (req.prompt === "t1") {
          return makeSubagentResult({ status: "error", error: "429 Too Many Requests Retry-After: 250ms", summary: "" });
        }
        bAttempts += 1;
        if (bAttempts === 1) {
          return makeSubagentResult({ status: "error", error: "429 Too Many Requests Retry-After: 250ms", summary: "" });
        }
        return makeSubagentResult({ summary: "t2-ok" });
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(log1).toEqual([{ task: "t1", at: 1_000 }]);

    nowMs += 250;
    await vi.advanceTimersByTimeAsync(250);
    expect(log1).toEqual([
      { task: "t1", at: 1_000 },
      { task: "t2", at: 1_250 },
    ]);

    // t1 runs its final retry attempt at 1_500 and exhausts retries with a 250ms 429
    nowMs += 250;
    await vi.advanceTimersByTimeAsync(250);
    expect(log1).toEqual([
      { task: "t1", at: 1_000 },
      { task: "t2", at: 1_250 },
      { task: "t1", at: 1_500 },
    ]);

    // At +249ms after t1's retry-exhausted 429, t2 MUST still be cooling (not started!)
    nowMs += 249;
    await vi.advanceTimersByTimeAsync(249);
    expect(log1).toHaveLength(3);

    // At +250ms, cooldown expires and t2 executes cleanly
    nowMs += 1;
    await vi.advanceTimersByTimeAsync(1);
    const res1 = await run1;
    expect(log1).toEqual([
      { task: "t1", at: 1_000 },
      { task: "t2", at: 1_250 },
      { task: "t1", at: 1_500 },
      { task: "t2", at: 1_750 },
    ]);
    expect(res1.results[0]?.result.status).toBe("error");
    expect(res1.results[1]?.result.status).toBe("completed");

    // Case 2: maxRateLimitRetries=0 with independent Provider B alongside Provider A
    const log2: Array<{ task: string; at: number }> = [];
    const batch2Start = nowMs;
    const run2 = runParallelReadonlySubagents({
      maxConcurrency: 2,
      maxRateLimitRetries: 0,
      retryBaseDelayMs: 50,
      now,
      tasks: [
        { id: "a1", request: { cwd: process.cwd(), prompt: "a1", model: modelA } as SubagentRequest },
        { id: "b1", request: { cwd: process.cwd(), prompt: "b1", model: modelB } as SubagentRequest },
        { id: "a2", request: { cwd: process.cwd(), prompt: "a2", model: modelA } as SubagentRequest },
      ],
      runner: async (req) => {
        log2.push({ task: req.prompt, at: nowMs - batch2Start });
        if (req.prompt === "a1") {
          return makeSubagentResult({ status: "error", error: "429 Retry-After: 250ms", summary: "" });
        }
        return makeSubagentResult({ summary: `${req.prompt}-ok` });
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    // a1 failed with 429 (0 retries -> exhausted) and b1 ran immediately at t=0; a2 MUST NOT run yet
    expect(log2.map((e) => e.task).sort()).toEqual(["a1", "b1"]);
    expect(log2.find((e) => e.task === "b1")?.at).toBe(0);

    nowMs += 249;
    await vi.advanceTimersByTimeAsync(249);
    expect(log2.some((e) => e.task === "a2")).toBe(false);

    nowMs += 1;
    await vi.advanceTimersByTimeAsync(1);
    const res2 = await run2;
    expect(log2.find((e) => e.task === "a2")?.at).toBe(250);
    expect(res2.completed).toBe(2);
    expect(res2.failed).toBe(1);
  });
});

describe("P1-2: cooldown-expiry boundary avoids lost wakeups and busy-spinning", () => {
  it("rescans immediately without hanging when clock crosses cooldown boundary (249ms -> 250ms) between eligibility check and wake calculation", async () => {
    // 1. Direct ParallelTaskQueue (no queue clock) + ParallelRateLimitController stepping 0 -> 249 -> 250
    const times = [0, 249, 250, 250, 250];
    let stepIdx = 0;
    const steppingClock = () => times[Math.min(stepIdx++, times.length - 1)]!;
    const limiter = new ParallelRateLimitController({ maxConcurrency: 1, now: steppingClock });
    limiter.recordRateLimit("429 Retry-After: 250ms", "provider:a"); // reads 0 -> cooldownUntilMs = 250

    const queue = new ParallelTaskQueue(1);
    const ac = new AbortController();
    const picked = await queue.next(
      ac.signal,
      (idx) => (limiter.canAcquireNow("provider:a") ? idx : undefined), // reads 249 -> skipped, records blocked deadline
      (pending) => limiter.getNextCooldownDelayMs(pending.map(() => "provider:a")), // reads 250 -> returns 0 (rescan)
    );
    expect(picked).toEqual({ idx: 0, claim: 0 });
    expect(ac.signal.aborted).toBe(false);

    // 2. Multi-scope boundary: Scope A expires at 250ms while Scope B cools until 5000ms -> Scope A wakes immediately (delay 0, not 4750ms)
    const multiTimes = [0, 0, 249, 249, 250, 250, 250];
    let multiIdx = 0;
    const multiClock = () => multiTimes[Math.min(multiIdx++, multiTimes.length - 1)]!;
    const multiLimiter = new ParallelRateLimitController({ maxConcurrency: 2, now: multiClock });
    multiLimiter.recordRateLimit("429 Retry-After: 250ms", "provider:a"); // reads 0 -> 250
    multiLimiter.recordRateLimit("429 Retry-After: 5000ms", "provider:b"); // reads 0 -> 5000
    expect(multiLimiter.canAcquireNow("provider:a")).toBe(false); // reads 249
    expect(multiLimiter.canAcquireNow("provider:b")).toBe(false); // reads 249
    expect(multiLimiter.getNextCooldownDelayMs(["provider:a", "provider:b"])).toBe(0); // reads 250 -> A just expired!
    // Consuming the one-shot expiry mark means a follow-up check at 250 does NOT busy-spin on A; it reports B's 4750ms
    expect(multiLimiter.getNextCooldownDelayMs(["provider:a", "provider:b"])).toBe(4_750);

    // 3. End-to-end runParallelReadonlySubagents with controlled clock crossing 249 -> 250
    // Call 1 (t1 scan)=0, Call 2 (t1 429 recordRateLimit)=0 -> cooldownUntilMs=250,
    // Call 3 (t2 scan)=249 -> skipped, Call 4 (t2 remainingNow check)=250 -> immediate rescan -> Call 5=250 claims t2!
    const e2eTimes = [0, 0, 249, 250, 250, 250, 250, 250];
    let e2eIdx = 0;
    const e2eClock = () => e2eTimes[Math.min(e2eIdx++, e2eTimes.length - 1)]!;
    const modelA = { provider: "provider-a", id: "m1", baseUrl: "https://a.test" };
    const e2eAc = new AbortController();
    const res = await runParallelReadonlySubagents({
      maxConcurrency: 1,
      maxRateLimitRetries: 0,
      now: e2eClock,
      signal: e2eAc.signal,
      tasks: [
        { id: "t1", request: { cwd: process.cwd(), prompt: "t1", model: modelA } as SubagentRequest },
        { id: "t2", request: { cwd: process.cwd(), prompt: "t2", model: modelA } as SubagentRequest },
      ],
      runner: async (req) =>
        req.prompt === "t1"
          ? makeSubagentResult({ status: "error", error: "429 Retry-After: 250ms", summary: "" })
          : makeSubagentResult({ summary: "t2-done" }),
    });
    expect(e2eAc.signal.aborted).toBe(false);
    expect(res.results[1]?.result.status).toBe("completed");
    expect(res.results[1]?.result.summary).toBe("t2-done");
  });

  it("does not busy-spin when an expired-cooldown scope is blocked by concurrency or when a custom wake callback returns 0 repeatedly", async () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const limiter = new ParallelRateLimitController({ maxConcurrency: 1, now: () => nowMs });
    limiter.recordRateLimit("429 Retry-After: 250ms", "provider:a");
    nowMs = 249;
    expect(limiter.canAcquireNow("provider:a")).toBe(false);

    // Move past cooldown, occupy global slot so scope A is blocked by concurrency (not cooldown)
    nowMs = 250;
    expect(limiter.tryAcquire("provider:other")).toBe(true);
    expect(limiter.getNextCooldownDelayMs(["provider:a"])).toBe(0); // one-shot rescan
    expect(limiter.canAcquireNow("provider:a")).toBe(false); // blocked by global maxConcurrency
    expect(limiter.getNextCooldownDelayMs(["provider:a"])).toBeUndefined(); // sleeps cleanly — no spin!

    // Pathological custom callback always returning 0 yields via timer instead of hanging synchronously
    const queue = new ParallelTaskQueue(1);
    const ac = new AbortController();
    let scans = 0;
    const pendingNext = queue.next(
      ac.signal,
      () => {
        scans += 1;
        return undefined;
      },
      () => 0,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(scans).toBe(2); // initial scan + 1 immediate rescan, then yielded to 1ms timer
    ac.abort();
    expect(await pendingNext).toBeUndefined();
  });
});

describe("P2-1: team switch exception compensation and state calibration", () => {
  it("rolls back model, thinking level, branch entries, and UI when setThinkingLevel or appendEntry throws, and never emits tea:team-changed", async () => {
    const teaHome = makeTempDir("tea-p21-home-");
    const repo = makeTempDir("tea-p21-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          profiles: {
            alpha: { leader: { model: "anthropic/claude-opus-4-5", effort: "medium" } },
            beta: { leader: { model: "openai/gpt-5.4", effort: "high" } },
          },
          default: "alpha",
        },
      }),
    );
    const env = { ...process.env, TEA_HOME: teaHome };

    // 1. setModel succeeds, then setThinkingLevel throws once -> rolls back model & effort completely
    let failThinkingOnce = true;
    const h1 = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEffort: "medium",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "alpha" } },
        { type: "custom", customType: ADVISOR_OVERRIDE_ENTRY_TYPE, data: { enabled: true, model: "openai/gpt-5.4" } },
      ],
      setThinkingLevelImpl: (lvl, st) => {
        if (failThinkingOnce) {
          failThinkingOnce = false;
          throw new Error("thinking-level-fault");
        }
        st.effort = lvl;
      },
    });
    h1.statuses.set(TEAM_STATUS_KEY, "team: alpha");
    const res1 = await switchSessionToTeamProfile({ pi: h1.pi, ctx: h1.ctx, env, teamId: "beta" });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.error).toMatch(/thinking-level-fault.*reverted/i);
    expect(h1.getModel()).toBe(OPUS);
    expect(h1.getEffort()).toBe("medium");
    expect(readSessionTeamSelection(h1.ctx)?.teamId).toBe("alpha");
    expect(readSessionAdvisorOverride(h1.ctx)?.model).toBe("openai/gpt-5.4");
    expect(h1.statuses.get(TEAM_STATUS_KEY)).toBe("team: alpha");
    expect(h1.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    // 2. setModel + setThinkingLevel succeed, then appendEntry("tea-team-selection") throws -> rolls back model & effort
    const h2 = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEffort: "medium",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "alpha" } },
        { type: "custom", customType: ADVISOR_OVERRIDE_ENTRY_TYPE, data: { enabled: true, model: "openai/gpt-5.4" } },
      ],
      appendEntryImpl: (customType) => {
        if (customType === TEAM_SESSION_ENTRY_TYPE) throw new Error("disk-full-team-entry");
      },
    });
    h2.statuses.set(TEAM_STATUS_KEY, "team: alpha");
    const res2 = await switchSessionToTeamProfile({ pi: h2.pi, ctx: h2.ctx, env, teamId: "beta" });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.error).toMatch(/disk-full-team-entry.*reverted/i);
    expect(h2.getModel()).toBe(OPUS);
    expect(h2.getEffort()).toBe("medium");
    expect(readSessionTeamSelection(h2.ctx)?.teamId).toBe("alpha");
    expect(readSessionAdvisorOverride(h2.ctx)?.model).toBe("openai/gpt-5.4");
    expect(h2.statuses.get(TEAM_STATUS_KEY)).toBe("team: alpha");
    expect(h2.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    // 3. appendEntry("tea-team-selection") succeeds, then appendEntry("tea-advisor-override") throws -> rolls back BOTH team entry AND model
    const h3 = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEffort: "medium",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "alpha" } },
        { type: "custom", customType: ADVISOR_OVERRIDE_ENTRY_TYPE, data: { enabled: true, model: "openai/gpt-5.4" } },
      ],
      appendEntryImpl: (customType, data, entries) => {
        if (customType === ADVISOR_OVERRIDE_ENTRY_TYPE) throw new Error("advisor-entry-fault");
        entries.push({ type: "custom", customType, data });
      },
    });
    const res3 = await switchSessionToTeamProfile({ pi: h3.pi, ctx: h3.ctx, env, teamId: "beta" });
    expect(res3.ok).toBe(false);
    if (!res3.ok) expect(res3.error).toMatch(/advisor-entry-fault.*reverted/i);
    expect(h3.getModel()).toBe(OPUS);
    expect(h3.getEffort()).toBe("medium");
    expect(readSessionTeamSelection(h3.ctx)?.teamId).toBe("alpha");
    expect(h3.statuses.get(TEAM_STATUS_KEY)).toBe("team: alpha");
    expect(h3.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    // 4. Rollback ALSO fails (setModel fails on restore + team-selection rollback throws) -> calibrates UI to ACTUAL state, reports explicit error, no success event
    let setModelCalls = 0;
    let teamEntryCalls = 0;
    const h4 = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEffort: "medium",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "alpha" } },
        { type: "custom", customType: ADVISOR_OVERRIDE_ENTRY_TYPE, data: { enabled: true, model: "openai/gpt-5.4" } },
      ],
      setModelImpl: async (m, st) => {
        setModelCalls += 1;
        if (setModelCalls === 1) {
          st.model = m as MockModel;
          return true;
        }
        return false; // rollback setModel fails!
      },
      appendEntryImpl: (customType, data, entries) => {
        if (customType === TEAM_SESSION_ENTRY_TYPE) {
          teamEntryCalls += 1;
          if (teamEntryCalls === 1) {
            entries.push({ type: "custom", customType, data });
            return;
          }
          throw new Error("rollback-team-entry-failed");
        }
        throw new Error("advisor-entry-failed");
      },
    });
    const res4 = await switchSessionToTeamProfile({ pi: h4.pi, ctx: h4.ctx, env, teamId: "beta" });
    expect(res4.ok).toBe(false);
    if (!res4.ok) {
      expect(res4.error).toMatch(/advisor-entry-failed/i);
      expect(res4.error).toMatch(/rollback incomplete/i);
      expect(res4.error).toMatch(/active team: "beta"/i);
      expect(res4.error).toMatch(/openai\/gpt-5\.4/i);
    }
    // UI badge calibrated to the ACTUAL persisted team ("beta") rather than leaving a phantom badge
    expect(h4.statuses.get(TEAM_STATUS_KEY)).toBe("team: beta");
    expect(h4.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    // 5. Direct applyTeamLeaderToCurrentSession with persistent setThinkingLevel failure restores model and reports rollback error
    const h5 = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEffort: "medium",
      setThinkingLevelImpl: () => {
        throw new Error("permanent-thinking-fault");
      },
    });
    const directRes = await applyTeamLeaderToCurrentSession({
      pi: h5.pi,
      ctx: h5.ctx,
      env,
      activeTeam: {
        key: "beta",
        profileId: "beta",
        displayName: "beta",
        isBase: false,
        isDefault: false,
        scope: "session",
        slots: { leader: { model: "openai/gpt-5.4", effort: "high" } },
      },
    });
    expect(directRes.ok).toBe(false);
    if (!directRes.ok) {
      expect(directRes.error).toMatch(/permanent-thinking-fault/i);
      expect(directRes.error).toMatch(/rollback failed/i);
    }
    // Even though thinking rollback threw, setModel(OPUS) ran first so model is back to OPUS!
    expect(h5.getModel()).toBe(OPUS);

    // 6. Happy path preserves advisor enabled flag in single atomic entry and emits tea:team-changed once
    const hOk = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEffort: "medium",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "alpha" } },
        { type: "custom", customType: ADVISOR_OVERRIDE_ENTRY_TYPE, data: { enabled: true, model: "openai/gpt-5.4" } },
      ],
    });
    const resOk = await switchSessionToTeamProfile({ pi: hOk.pi, ctx: hOk.ctx, env, teamId: "beta" });
    expect(resOk.ok).toBe(true);
    expect(hOk.getModel()).toBe(GPT5);
    expect(hOk.getEffort()).toBe("high");
    expect(readSessionAdvisorOverride(hOk.ctx)).toEqual({ enabled: true });
    expect(hOk.events.filter((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toHaveLength(1);
  });
});

describe("P2-2: Plan deferred team switch distinguishes vanished default target from originally targetless and non-switch", () => {
  it("reports restore failure and exits cleanly when deferred settings.json default vanishes, while preserving originally-targetless and non-switch restoration", async () => {
    const teaHome = makeTempDir("tea-p22-home-");
    const repo = makeTempDir("tea-p22-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          profiles: {
            gptTeam: { leader: { model: "openai/gpt-5.4" }, worker: { model: "openai/gpt-5.3-codex" } },
            claudeTeam: { leader: { model: "anthropic/claude-opus-4-5" }, worker: { model: "openai/gpt-5.3-codex" } },
            bareTeam: { worker: { model: "openai/gpt-5.3-codex" } },
          },
          default: "gptTeam",
        },
      }),
    );
    const env = { ...process.env, TEA_HOME: teaHome };

    // Case 1: Deferred target EXISTED (settings.json had Opus) -> cleared before /plan exit -> explicit error, normal exit, NO fallback to old GPT!
    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-5" }),
    );
    const planId1 = createPlanId();
    const hVanished = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX],
      authedProviders: ["anthropic", "openai"],
      initialModel: CODEX,
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "gptteam" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: {
            phase: "executing",
            planId: planId1,
            revision: 1,
            switchedToWorker: true,
            previousMainModel: { provider: "openai", id: "gpt-5.4" },
          },
        },
      ],
    });
    registerPlanExtension(hVanished.pi, env);

    const sw1 = await switchSessionToTeamProfile({ pi: hVanished.pi, ctx: hVanished.ctx, env, teamId: "bareTeam" });
    expect(sw1.ok).toBe(true);
    if (sw1.ok) expect(sw1.deferredForPlanWorker).toBe(true);
    expect(readSessionPlanState(hVanished.ctx).deferredLeaderSwitch).toBe(true);

    // Clear settings.json default model before exiting /plan
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({}));
    const directRestore = await restorePlanLeaderModel(
      hVanished.pi,
      hVanished.ctx,
      readSessionPlanState(hVanished.ctx),
      env,
    );
    expect(directRestore.kind).toBe("error");
    if (directRestore.kind === "error") expect(directRestore.error).toMatch(/no longer available/i);
    expect(hVanished.getModel()).toBe(CODEX);

    // `/plan exit` still exits cleanly to `idle` and notifies error without restoring stale GPT
    await hVanished.commands.get("plan")!.handler("exit", hVanished.ctx);
    expect(readSessionPlanState(hVanished.ctx).phase).toBe("idle");
    expect(hVanished.notifications.at(-1)?.level).toBe("error");
    expect(hVanished.notifications.at(-1)?.msg).toMatch(/failed to restore Leader model/i);
    expect(hVanished.getModel()).toBe(CODEX);

    // Case 2: Originally NO default target (settings.json ALREADY empty at switch time) -> /plan exit exits cleanly & restores previousMainModel (GPT)
    const planId2 = createPlanId();
    const hNoDefault = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX],
      authedProviders: ["anthropic", "openai"],
      initialModel: CODEX,
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "gptteam" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: {
            phase: "executing",
            planId: planId2,
            revision: 1,
            switchedToWorker: true,
            previousMainModel: { provider: "openai", id: "gpt-5.4" },
          },
        },
      ],
    });
    registerPlanExtension(hNoDefault.pi, env);

    const sw2 = await switchSessionToTeamProfile({ pi: hNoDefault.pi, ctx: hNoDefault.ctx, env, teamId: "bareTeam" });
    expect(sw2.ok).toBe(true);
    if (sw2.ok) expect(sw2.deferredForPlanWorker).toBeUndefined();
    expect(readSessionPlanState(hNoDefault.ctx).deferredLeaderSwitch).toBeUndefined();

    await hNoDefault.commands.get("plan")!.handler("exit", hNoDefault.ctx);
    expect(readSessionPlanState(hNoDefault.ctx).phase).toBe("idle");
    expect(hNoDefault.notifications.at(-1)?.level).toBe("info");
    expect(hNoDefault.getModel()).toBe(GPT5);

    // Case 3: No team switch during Worker execution on leaderless bareTeam (settings.json empty) -> preserves previousMainModel (OPUS) restoration
    const planId3 = createPlanId();
    const hNoSwitch = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX],
      authedProviders: ["anthropic", "openai"],
      initialModel: CODEX,
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "bareteam" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: {
            phase: "executing",
            planId: planId3,
            revision: 1,
            switchedToWorker: true,
            previousMainModel: { provider: "anthropic", id: "claude-opus-4-5" },
          },
        },
      ],
    });
    registerPlanExtension(hNoSwitch.pi, env);
    await hNoSwitch.commands.get("plan")!.handler("exit", hNoSwitch.ctx);
    expect(readSessionPlanState(hNoSwitch.ctx).phase).toBe("idle");
    expect(hNoSwitch.notifications.at(-1)?.level).toBe("info");
    expect(hNoSwitch.getModel()).toBe(OPUS);

    // Case 4: Multi-switch during Worker execution (deferred target team -> originally targetless team)
    // clears stale deferredLeaderSwitch so /plan exit restores previousMainModel cleanly instead of failing
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({}));
    const planId4 = createPlanId();
    const hMulti = createTeamSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX],
      authedProviders: ["anthropic", "openai"],
      initialModel: CODEX,
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "gptteam" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: {
            phase: "executing",
            planId: planId4,
            revision: 1,
            switchedToWorker: true,
            previousMainModel: { provider: "openai", id: "gpt-5.4" },
          },
        },
      ],
    });
    registerPlanExtension(hMulti.pi, env);
    const swToClaude = await switchSessionToTeamProfile({ pi: hMulti.pi, ctx: hMulti.ctx, env, teamId: "claudeTeam" });
    expect(swToClaude.ok).toBe(true);
    expect(readSessionPlanState(hMulti.ctx).deferredLeaderSwitch).toBe(true);
    const swToBare = await switchSessionToTeamProfile({ pi: hMulti.pi, ctx: hMulti.ctx, env, teamId: "bareTeam" });
    expect(swToBare.ok).toBe(true);
    expect(readSessionPlanState(hMulti.ctx).deferredLeaderSwitch).toBeUndefined();
    await hMulti.commands.get("plan")!.handler("exit", hMulti.ctx);
    expect(readSessionPlanState(hMulti.ctx).phase).toBe("idle");
    expect(hMulti.notifications.at(-1)?.level).toBe("info");
    expect(hMulti.getModel()).toBe(GPT5);
  });
});

describe("P2-3: unified expired spill-path recognition (CJK punctuation + spaces) before cropping and rendering", () => {
  it("recognizes, preserves when live, and replaces when deleted across detail, CLI list, tab completions, TUI list preview, TUI detail, and duplicate dispatch", async () => {
    const teaHome = makeTempDir("tea-p23-home-");
    const repo = makeTempDir("tea-p23-repo-");
    const tmpBase = makeTempDir("tea-p23-files-");

    // Real temporary spill files: one in a directory with spaces, one plain, one remaining live
    const spaceDir = join(tmpBase, "dir with space", "tea-subagent-space1");
    const cjkDir = join(tmpBase, "tea-subagent-cjk1");
    const liveDir = join(tmpBase, "live dir", "tea-subagent-live1");
    mkdirSync(spaceDir, { recursive: true });
    mkdirSync(cjkDir, { recursive: true });
    mkdirSync(liveDir, { recursive: true });

    const spacePath = join(spaceDir, "output.log");
    const cjkPath = join(cjkDir, "output.log");
    const livePath = join(liveDir, "output.log");
    writeFileSync(spacePath, "full output in spaced dir", "utf8");
    writeFileSync(cjkPath, "full output for cjk punctuation", "utf8");
    writeFileSync(livePath, "still alive output", "utf8");

    const summary = `路径：${cjkPath}。另见 ${spacePath}，以及 ${livePath}，正文保留。`;

    // Artifact extraction recognizes paths with spaces AND adjacent CJK punctuation
    const extracted = extractSubagentArtifactRefs(summary);
    expect(extracted.map((a) => a.path)).toEqual([cjkPath, spacePath, livePath]);

    // While all files exist, live paths are preserved verbatim across rewrite & preview
    expect(rewriteExpiredSpillPathsInText(summary)).toBe(summary);

    const persistence = new SubagentPersistenceStore(teaHome);
    const store = new SubagentRunHistoryStore({ persistence });
    const entry = store.record({
      role: "research",
      capability: "readonly",
      cwd: repo,
      prompt: "inspect logs",
      status: "completed",
      summary,
      turnsUsed: 1,
      durationMs: 25,
      toolCalls: 1,
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [],
      mutated: false,
      completedAt: Date.now(),
      messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "a" }] }],
    });

    // Delete the first two temporary spill files; keep livePath intact
    unlinkSync(cjkPath);
    unlinkSync(spacePath);
    expect(existsSync(cjkPath)).toBe(false);
    expect(existsSync(spacePath)).toBe(false);
    expect(existsSync(livePath)).toBe(true);

    // 1. Direct rewrite preserves CJK punctuation, summary body, and live path while replacing both expired paths
    const rewritten = rewriteExpiredSpillPathsInText(summary);
    expect(rewritten).not.toContain(cjkPath);
    expect(rewritten).not.toContain(spacePath);
    expect(rewritten).toContain(livePath);
    expect(rewritten).toContain("路径：[expired temporary output file]。");
    expect(rewritten).toContain("正文保留。");

    // 2. Detail view (both in-memory and persisted after reload)
    const reloaded = new SubagentRunHistoryStore({ persistence: new SubagentPersistenceStore(teaHome) });
    for (const detail of [
      formatHistoryEntryDetail(store.getWithPersisted(entry.id)!),
      formatHistoryEntryDetail(reloaded.getWithPersisted(entry.id)!),
    ]) {
      expect(detail).not.toContain(cjkPath);
      expect(detail).not.toContain(spacePath);
      expect(detail).toContain(livePath);
      expect(detail).toContain("路径：[expired temporary output file]。");
      expect(detail).toContain("正文保留。");
    }

    // 3. CLI history list (formatHistorySummaryLine + `/agents history` non-UI notification) rewrites BEFORE 64-char crop
    const listLine = formatHistorySummaryLine(reloaded.getWithPersisted(entry.id)!);
    expect(listLine).not.toContain("tea-subagent-cjk1");
    expect(listLine).not.toContain("tea-subagent-space1");
    expect(listLine).toContain("[expired temporary output file]");

    const notices: string[] = [];
    await handleSubagentSlashCommand({
      rawArgs: "history",
      ctx: {
        cwd: repo,
        hasUI: false,
        ui: { notify: (m: string) => notices.push(m) },
      } as unknown as ExtensionContext,
      historyStore: reloaded,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      runTask: async () => ({ text: "" }),
    });
    expect(notices.join("\n")).not.toContain("tea-subagent-cjk1");
    expect(notices.join("\n")).toContain("[expired temporary output file]");

    // 4. Slash completions (`/agents history ` and `/agents resume `) rewrite BEFORE 44-char crop
    const completionEntries = reloaded.listWithPersisted(repo);
    const historyCompletions = getSubagentArgumentCompletions(
      "history ",
      { roles: [], models: [] },
      { listHistory: () => completionEntries },
    );
    const resumeCompletions = getSubagentArgumentCompletions(
      "resume ",
      { roles: [], models: [] },
      { listResumable: () => completionEntries },
    );
    for (const comp of [...(historyCompletions ?? []), ...(resumeCompletions ?? [])]) {
      expect(comp.description).not.toContain("tea-subagent-cjk1");
      expect(comp.description).toContain("[expired");
    }

    // 5. TUI Dashboard Runs list preview AND Detail view both hide expired paths and preserve live path
    const dashState = new SubagentDashboardState({
      running: [],
      history: completionEntries,
      agents: [],
      settings: { defaultModelLabel: "m", defaultEffortLabel: "e", defaultTimeoutSec: 60, sessionOverrideCount: 0 },
    });
    const tuiList = renderSubagentDashboard(dashState, 120, PLAIN_THEME).map(stripAnsi).join("\n");
    expect(tuiList).not.toContain("tea-subagent-cjk1");
    expect(tuiList).not.toContain("tea-subagent-space1");
    expect(tuiList).toContain("[expired");

    dashState.openRunDetailAt(0);
    const tuiDetail = renderSubagentDashboard(dashState, 160, PLAIN_THEME, () => Date.now(), { terminalRows: 60 })
      .map(stripAnsi)
      .join("\n");
    const unwrappedTuiDetail = tuiDetail.replace(/\n\s*/g, "");
    expect(tuiDetail).not.toContain(cjkPath);
    expect(tuiDetail).not.toContain(spacePath);
    expect(unwrappedTuiDetail).toContain(livePath);
    expect(unwrappedTuiDetail).toContain("正文保留。");

    // 6. Duplicate dispatch message also rewrites spaced & CJK-adjacent expired paths
    const dupMsg = formatDuplicateDispatchMessage(persistence.getRecord(entry.id)!, "call-1");
    expect(dupMsg).not.toContain(cjkPath);
    expect(dupMsg).not.toContain(spacePath);
    expect(dupMsg).toContain(livePath);

    // 7. Edge cases: trailing English period (`.log.` / `.txt.`), "full output saved to <spaced path>", prose with earlier slashes, URLs untouched, and secret redaction before crop
    expect(rewriteExpiredSpillPathsInText(`Saved to ${cjkPath}.`)).toBe("Saved to [expired temporary output file].");
    expect(rewriteExpiredSpillPathsInText("Full output saved to /tmp/tea-subagent-legacy1.txt.")).toBe(
      "full output expired (temporary file cleaned up).",
    );
    const phraseSummary = `...[5000 chars omitted — full output saved to ${spacePath}]...`;
    expect(rewriteExpiredSpillPathsInText(phraseSummary)).toBe(
      "...[5000 chars omitted — full output expired (temporary file cleaned up)]...",
    );

    const proseWithEarlierSlashes = `/etc/hosts and A/B 结果${cjkPath} https://example.com/tea-subagent-url/output.log`;
    const rewrittenProse = rewriteExpiredSpillPathsInText(proseWithEarlierSlashes);
    expect(rewrittenProse).toBe(
      "/etc/hosts and A/B 结果[expired temporary output file] https://example.com/tea-subagent-url/output.log",
    );

    const fakeSecret = `ghp_${"X".repeat(36)}`;
    const secretAndSpill = `路径：${cjkPath}。token=${fakeSecret} extra tail text`;
    const clippedSecretPreview = formatSubagentSummaryPreview(secretAndSpill, 72);
    expect(clippedSecretPreview).not.toContain(cjkPath);
    expect(clippedSecretPreview).not.toContain("ghp_X");
    expect(clippedSecretPreview).toBe("[redacted secret]");

    // Long expired path (>44 chars) is rewritten BEFORE 44-char cropping so no partial path prefix leaks
    const clippedLongPathPreview = formatSubagentSummaryPreview(`路径：${spacePath}。正文保留`, 44);
    expect(clippedLongPathPreview).not.toContain("dir with space");
    expect(clippedLongPathPreview).not.toContain("tea-subagent-space1");
    expect(clippedLongPathPreview).toContain("路径：[expired temporary output file]");

    // 8. CJK directory segments inside absolute paths (live & expired), unrooted relative mention after sentence, and repeated anchors (linear time)
    const cjkSubDir = join(tmpBase, "用户 张明", "sub", "tea-subagent-cjkdir1");
    mkdirSync(cjkSubDir, { recursive: true });
    const cjkDirPath = join(cjkSubDir, "output.log");
    writeFileSync(cjkDirPath, "live cjk dir content", "utf8");
    const cjkDirLine = `路径：${cjkDirPath}。`;
    // Live CJK-segment path MUST stay intact and be extracted with full path
    expect(extractSubagentArtifactRefs(cjkDirLine).map((a) => a.path)).toEqual([cjkDirPath]);
    expect(rewriteExpiredSpillPathsInText(cjkDirLine)).toBe(cjkDirLine);
    // Deleted CJK-segment path MUST be replaced completely without leaking `/Users/.../用户 张明`
    unlinkSync(cjkDirPath);
    expect(rewriteExpiredSpillPathsInText(cjkDirLine)).toBe("路径：[expired temporary output file]。");

    // Sentence-separated unrooted relative path must NOT swallow earlier `/etc/hosts.`
    const unrootedSentence = "Checked /etc/hosts. Missing dir/tea-subagent-rel1/output.log";
    expect(rewriteExpiredSpillPathsInText(unrootedSentence)).toBe(unrootedSentence);

    // Repeated partial `tea-subagent-` tokens finish in linear time without backtracking
    const adversarial = `${"tea-subagent-".repeat(2_000)} tail`;
    expect(rewriteExpiredSpillPathsInText(adversarial)).toBe(adversarial);
  });
});
