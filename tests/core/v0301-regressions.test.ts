import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearEffectiveConfigCache } from "../../src/core/config/config-cache.js";
import { createPlanId } from "../../src/core/config/plan-store.js";
import {
  type RouteDefinitionConfig,
  type RoutingModelDescriptor,
  VIRTUAL_MODEL_API,
  VIRTUAL_ROUTE_PROVIDER,
} from "../../src/core/config/routing/config.js";
import type { TeaRouteBranchState } from "../../src/core/config/routing/engine.js";
import { cleanupSpilledOutputs } from "../../src/core/guard/output-truncation.js";
import { runParallelReadonlySubagents } from "../../src/core/subagent-parallel.js";
import type { SubagentRequest, SubagentResult } from "../../src/core/subagent-policy.js";
import { renderSubagentDashboard } from "../../src/core/subagent/panel-render.js";
import { SubagentDashboardState } from "../../src/core/subagent/panel-state.js";
import {
  ParallelRateLimitController,
  resolveParallelRateLimitScopeKey,
} from "../../src/core/subagent/parallel-scheduler.js";
import {
  MAX_PERSISTED_SUBAGENT_PROMPT_CHARS,
  MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS,
  MAX_SUBAGENT_ARTIFACTS,
  SubagentPersistenceStore,
  SubagentRunHistoryStore,
  formatDuplicateDispatchMessage,
  isSubagentArtifactAvailable,
} from "../../src/core/subagent/run-history.js";
import { stripAnsi } from "../../src/core/tui/tui-primitives.js";
import { registerPlanExtension } from "../../src/extensions/plan/index.js";
import {
  restorePlanLeaderModel,
  restorePlanLeaderModelIfNeeded,
} from "../../src/extensions/plan/plan-handoff.js";
import { PLAN_STATE_ENTRY_TYPE } from "../../src/extensions/plan/plan-state.js";
import {
  ADVISOR_OVERRIDE_ENTRY_TYPE,
  readSessionAdvisorOverride,
  resolveEffectiveAdvisorState,
} from "../../src/extensions/router/advisor/state.js";
import {
  getRouterHealthTracker,
  registerRouterExtension,
} from "../../src/extensions/router/index.js";
import {
  TEAM_ENV_VAR,
  TEAM_SESSION_CHANGED_EVENT,
  TEAM_SESSION_ENTRY_TYPE,
  TEAM_STATUS_KEY,
  readSessionTeamSelection,
  registerTeamExtension,
  resolveSessionTeam,
  switchSessionToTeamProfile,
} from "../../src/extensions/router/team/index.js";
import { handleTeamProfileAction } from "../../src/extensions/router/team/profile-actions.js";
import { buildTeamPanelSnapshot } from "../../src/extensions/router/team/panel-snapshot.js";
import { TeamPanelState } from "../../src/core/tui/team/panel-state.js";
import { BackgroundSubagentManager } from "../../src/extensions/subagent/background-manager.js";
import { recordUnwrappedRouteSubagentHealth } from "../../src/extensions/subagent/subagent-overrides.js";
import { buildSubagentDashboardData } from "../../src/extensions/subagent/subagent-panel.js";
import { loadSubagentRuntimeContext, prepareSubagentRequest } from "../../src/extensions/subagent/subagent-request.js";
import {
  formatHistoryEntryDetail,
  handleSubagentSlashCommand,
  prepareSubagentOutputBody,
} from "../../src/extensions/subagent/subagent-slash.js";
import { persistRunHistory } from "../../src/extensions/subagent/subagent-ui.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  cleanupSpilledOutputs();
  clearEffectiveConfigCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const OPUS: RoutingModelDescriptor = {
  provider: "anthropic",
  id: "claude-opus-4-6",
  api: "anthropic-messages",
  reasoning: true,
};
const GPT5: RoutingModelDescriptor = {
  provider: "openai",
  id: "gpt-5.4",
  api: "openai-responses",
  reasoning: true,
};
const CODEX: RoutingModelDescriptor = {
  provider: "openai",
  id: "gpt-5.4-codex",
  api: "openai-responses",
  reasoning: true,
};
const MINI: RoutingModelDescriptor = {
  provider: "openai",
  id: "gpt-5-mini",
  api: "openai-responses",
  reasoning: false,
};
const GEMINI: RoutingModelDescriptor = {
  provider: "google",
  id: "gemini-2.5-pro",
  api: "google-generative-ai",
  reasoning: true,
};

const PLAIN_THEME = {
  fg: (_c: string, text: string) => text,
  bold: (text: string) => text,
};

class MockModelRegistry {
  constructor(
    private readonly models: RoutingModelDescriptor[],
    readonly authed: Set<string>,
  ) {}

  getAll(): RoutingModelDescriptor[] {
    return this.models;
  }

  find(provider: string, id: string): RoutingModelDescriptor | undefined {
    return this.models.find((m) => m.provider === provider && m.id === id);
  }

  hasConfiguredAuth(model: RoutingModelDescriptor): boolean {
    return this.authed.has(model.provider);
  }
}

function createSessionHarness(opts: {
  cwd: string;
  models: RoutingModelDescriptor[];
  authedProviders: Iterable<string>;
  initialModel: RoutingModelDescriptor;
  initialEffort?: string;
  initialEntries?: Array<{ type: string; customType: string; data: unknown }>;
  setModelImpl?: (m: RoutingModelDescriptor) => Promise<boolean>;
}) {
  const authed = new Set(opts.authedProviders);
  let currentModel = opts.initialModel;
  let currentEffort = opts.initialEffort ?? "high";
  const entries = [...(opts.initialEntries ?? [])];
  const statuses = new Map<string, string | undefined>();
  const notifications: Array<{ msg: string; level?: string }> = [];
  const emitted: Array<{ name: string; payload: unknown }> = [];
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
  const setModelCalls: RoutingModelDescriptor[] = [];

  const modelRegistry = new MockModelRegistry(opts.models, authed);

  const pi = {
    registerFlag: () => {},
    registerTool: () => {},
    registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => {
      commands.set(name, def);
    },
    on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
    setModel: async (m: RoutingModelDescriptor) => {
      setModelCalls.push(m);
      if (opts.setModelImpl) {
        const ok = await opts.setModelImpl(m);
        if (ok) currentModel = m;
        return ok;
      }
      currentModel = m;
      return true;
    },
    setThinkingLevel: (level: string) => {
      currentEffort = level;
    },
    getThinkingLevel: () => currentEffort,
    events: {
      emit: (name: string, payload?: unknown) => emitted.push({ name, payload }),
      on: () => () => {},
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: opts.cwd,
    hasUI: true,
    mode: "tui",
    get model() {
      return currentModel;
    },
    get thinkingLevel() {
      return currentEffort;
    },
    modelRegistry,
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
    },
    ui: {
      setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
      notify: (msg: string, level?: string) => notifications.push({ msg, level }),
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    authed,
    entries,
    statuses,
    notifications,
    emitted,
    commands,
    handlers,
    setModelCalls,
    getModel: () => currentModel,
    getEffort: () => currentEffort,
  };
}

describe("P0-1: atomic session team switching", () => {
  it("preserves prior team selection, badge, advisor override, model, and events when switching to an unauthenticated team", async () => {
    const teaHome = makeTempDir("tea-p01-unauth-home-");
    const repo = makeTempDir("tea-p01-unauth-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          default: "claude",
          profiles: {
            claude: { leader: { model: "anthropic/claude-opus-4-6", effort: "high" } },
            broken: { leader: { model: "openai/gpt-5.4", effort: "medium" } },
          },
        },
      }),
    );

    const h = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic"], // openai intentionally unauthenticated
      initialModel: OPUS,
      initialEffort: "high",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "claude" } },
        { type: "custom", customType: ADVISOR_OVERRIDE_ENTRY_TYPE, data: { enabled: true, model: "anthropic/claude-opus-4-6" } },
      ],
    });
    h.statuses.set(TEAM_STATUS_KEY, "team: claude");
    registerTeamExtension(h.pi, env);

    const res = await switchSessionToTeamProfile({ pi: h.pi, ctx: h.ctx, env, teamId: "broken" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/no configured authentication/i);

    // Zero side effects: model, selection entry, advisor override, badge, and event remain untouched
    expect(h.setModelCalls).toHaveLength(0);
    expect(h.getModel()).toBe(OPUS);
    expect(readSessionTeamSelection(h.ctx)).toEqual({ teamId: "claude" });
    expect(readSessionAdvisorOverride(h.ctx)).toEqual({ enabled: true, model: "anthropic/claude-opus-4-6" });
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: claude");
    expect(h.emitted.filter((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toHaveLength(0);

    // `/team use broken` surfaces error notification without mutating state
    await h.commands.get("team")!.handler("use broken", h.ctx);
    expect(h.notifications.at(-1)?.level).toBe("error");
    expect(h.notifications.at(-1)?.msg).toMatch(/no configured authentication/i);
    expect(readSessionTeamSelection(h.ctx)).toEqual({ teamId: "claude" });

    // Once openai is authenticated, switching commits model + selection + advisor reset (preserving enabled) + badge + event
    h.authed.add("openai");
    const okRes = await switchSessionToTeamProfile({ pi: h.pi, ctx: h.ctx, env, teamId: "broken" });
    expect(okRes.ok).toBe(true);
    expect(h.getModel()).toBe(GPT5);
    expect(h.getEffort()).toBe("medium");
    expect(readSessionTeamSelection(h.ctx)).toEqual({ teamId: "broken" });
    expect(readSessionAdvisorOverride(h.ctx)).toEqual({ enabled: true });
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: broken");
    expect(h.emitted.filter((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toHaveLength(1);
  });

  it("keeps prior state intact when pi.setModel returns false or throws, and validates eagerly during /plan worker mode", async () => {
    const teaHome = makeTempDir("tea-p01-setmodel-home-");
    const repo = makeTempDir("tea-p01-setmodel-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          default: "claude",
          profiles: {
            claude: { leader: { model: "anthropic/claude-opus-4-6", effort: "high" } },
            codex: { leader: { model: "openai/gpt-5.4", effort: "medium" } },
          },
        },
      }),
    );

    // 1. setModel returns false
    const hFalse = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEntries: [{ type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "claude" } }],
      setModelImpl: async () => false,
    });
    hFalse.statuses.set(TEAM_STATUS_KEY, "team: claude");
    const resFalse = await switchSessionToTeamProfile({ pi: hFalse.pi, ctx: hFalse.ctx, env, teamId: "codex" });
    expect(resFalse.ok).toBe(false);
    if (!resFalse.ok) expect(resFalse.error).toMatch(/Failed to switch main session model/i);
    expect(readSessionTeamSelection(hFalse.ctx)).toEqual({ teamId: "claude" });
    expect(hFalse.statuses.get(TEAM_STATUS_KEY)).toBe("team: claude");
    expect(hFalse.emitted.filter((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toHaveLength(0);

    // 2. setModel throws
    const hThrow = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic", "openai"],
      initialModel: OPUS,
      initialEntries: [{ type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "claude" } }],
      setModelImpl: async () => {
        throw new Error("provider rejected token");
      },
    });
    const resThrow = await switchSessionToTeamProfile({ pi: hThrow.pi, ctx: hThrow.ctx, env, teamId: "codex" });
    expect(resThrow.ok).toBe(false);
    if (!resThrow.ok) expect(resThrow.error).toContain("provider rejected token");
    expect(readSessionTeamSelection(hThrow.ctx)).toEqual({ teamId: "claude" });

    // 3. Even while in /plan worker execution, switching to an unauthenticated team fails closed without committing state
    const planId = createPlanId();
    const hPlan = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX],
      authedProviders: ["anthropic"],
      initialModel: CODEX,
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "claude" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: { phase: "executing", planId, revision: 1, switchedToWorker: true, previousMainModel: { provider: "anthropic", id: "claude-opus-4-6" } },
        },
      ],
    });
    const resPlan = await switchSessionToTeamProfile({ pi: hPlan.pi, ctx: hPlan.ctx, env, teamId: "codex" });
    expect(resPlan.ok).toBe(false);
    expect(readSessionTeamSelection(hPlan.ctx)).toEqual({ teamId: "claude" });
    expect(hPlan.entries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE)).toHaveLength(1);

    // 4. Deleting the currently active profile when the global default leader is unauthenticated warns and still detaches the deleted profile
    const delHome = makeTempDir("tea-p01-del-home-");
    const delEnv = { ...process.env, TEA_HOME: delHome };
    writeFileSync(
      join(delHome, "tea.local.json"),
      JSON.stringify({
        team: {
          leader: { model: "openai/gpt-5.4" },
          profiles: { temp: { leader: { model: "anthropic/claude-opus-4-6" } } },
        },
      }),
    );
    clearEffectiveConfigCache();
    const hDel = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic"], // global default openai leader is unauthenticated
      initialModel: OPUS,
      initialEntries: [{ type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "temp" } }],
    });
    registerTeamExtension(hDel.pi, delEnv);
    await hDel.commands.get("team")!.handler("delete temp", hDel.ctx);
    expect(hDel.notifications.at(-1)?.level).toBe("warning");
    expect(hDel.notifications.at(-1)?.msg).toMatch(/Deleted team profile "temp".*no configured authentication/i);
    expect(readSessionTeamSelection(hDel.ctx)).toEqual({ teamId: null });

    // 5. Failed TEA_TEAM startup activation pins branch to default (null) instead of resurrecting broken team until Turn 1
    const envTeamEnv = { ...env, [TEAM_ENV_VAR]: "codex" };
    const hEnvStart = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5],
      authedProviders: ["anthropic"], // codex openai leader unauthenticated
      initialModel: OPUS,
    });
    registerTeamExtension(hEnvStart.pi, envTeamEnv);
    for (const fn of hEnvStart.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, hEnvStart.ctx);
    expect(readSessionTeamSelection(hEnvStart.ctx)).toEqual({ teamId: null });
    expect(hEnvStart.statuses.get(TEAM_STATUS_KEY)).toBe("team: claude");
    expect(resolveSessionTeam(hEnvStart.ctx, { default: "claude", profiles: { claude: { leader: { model: "anthropic/claude-opus-4-6" } }, codex: { leader: { model: "openai/gpt-5.4" } } } }, envTeamEnv).key).toBe("claude");

    // 6. TUI /team panel use_profile action preserves state and shows error banner on unauthenticated switch
    const banners: Array<{ level: string; text: string }> = [];
    const panelState = new TeamPanelState(buildTeamPanelSnapshot({ ctx: hEnvStart.ctx, env, saveTarget: "local" }));
    await handleTeamProfileAction(
      {
        pi: hEnvStart.pi,
        ctx: hEnvStart.ctx,
        env,
        saveTarget: "local",
        state: panelState,
        isCurrent: () => true,
        refreshPanel: (banner) => { if (banner) banners.push(banner); },
      },
      { kind: "use_profile", teamId: "codex" },
    );
    expect(banners.at(-1)?.level).toBe("error");
    expect(readSessionTeamSelection(hEnvStart.ctx)).toEqual({ teamId: null });
  });
});

describe("P0-2: per-provider rate-limit isolation and parent-child route health sharing", () => {
  it("isolates 429 cooldowns and AIMD throttling per provider scope while enforcing global maxConcurrency", async () => {
    vi.useFakeTimers();
    let nowMs = 10_000;
    const now = () => nowMs;

    // Scope key verification across provider / baseUrl / virtual route
    const provA1 = { provider: "prov-a", id: "m1", api: "openai-responses", baseUrl: "https://API.A.example/v1/" };
    const provA2 = { provider: "prov-a", id: "m2", api: "openai-responses", baseUrl: "https://api.a.example/v1" };
    const provAOtherUrl = { provider: "prov-a", id: "m3", api: "openai-responses", baseUrl: "https://eu.a.example/v1" };
    const provB = { provider: "prov-b", id: "m1", api: "anthropic-messages", baseUrl: "https://api.b.example/v1" };
    const provCProxy = { provider: "prov-c", id: "m1", api: "openai-responses", baseUrl: "https://api.a.example/v1" };
    expect(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provA1 }))
      .toBe(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provA2 }));
    expect(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provA1 }))
      .not.toBe(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provAOtherUrl }));
    expect(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provA1 }))
      .not.toBe(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provB }));
    expect(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provA1 }))
      .not.toBe(resolveParallelRateLimitScopeKey({ prompt: "x", cwd: "/tmp", agentDir: "/tmp", model: provCProxy }));
    expect(
      resolveParallelRateLimitScopeKey({
        prompt: "x",
        cwd: "/tmp",
        agentDir: "/tmp",
        model: provA1,
        virtualModelTarget: { provider: "tea-subagent", id: "auto--1234", displayRef: "tea/auto" },
      }),
    ).toBe("route:tea/auto");

    // Direct controller check: FIFO cross-scope wakeup without deadlock & global concurrency cap
    const ctrl = new ParallelRateLimitController({ maxConcurrency: 2, retryBaseDelayMs: 100, retryMaxDelayMs: 2_000, now });
    expect(ctrl.tryAcquire("provider:prov-a")).toBe(true);
    expect(ctrl.tryAcquire("provider:prov-b")).toBe(true);
    // Global ceiling reached (2/2)
    expect(ctrl.tryAcquire("provider:prov-c")).toBe(false);
    // prov-a hits 429 Retry-After: 800ms -> drops prov-a limit to 1, prov-b stays at 2
    expect(ctrl.recordRateLimit("HTTP 429 Retry-After: 800ms", "provider:prov-a")).toBe(800);
    ctrl.release("provider:prov-a");
    expect(ctrl.getConcurrencyLimit("provider:prov-a")).toBe(1);
    expect(ctrl.getConcurrencyLimit("provider:prov-b")).toBe(2);
    expect(ctrl.canAcquireNow("provider:prov-a")).toBe(false);
    expect(ctrl.canAcquireNow("provider:prov-b")).toBe(true);
    // Re-acquire second slot for prov-b while prov-a is cooling
    expect(ctrl.tryAcquire("provider:prov-b")).toBe(true);
    // Queue a waiter for prov-a FIRST, then a waiter for prov-b SECOND while prov-a is throttled (limit=1) and busy.
    // Releasing one prov-b slot MUST wake the prov-b waiter even though prov-a waiter is ahead in FIFO order (zero deadlock)!
    nowMs += 800; // prov-a cooldown expires, limit is still 1
    ctrl.release("provider:prov-b");
    expect(ctrl.tryAcquire("provider:prov-a")).toBe(true); // active: A=1 (at limit 1), B=1, total=2 (at max 2)
    let wokeA = false;
    let wokeB = false;
    const waitA = ctrl.acquire(undefined, "provider:prov-a").then((ok) => { wokeA = ok; return ok; });
    const waitB = ctrl.acquire(undefined, "provider:prov-b").then((ok) => { wokeB = ok; return ok; });
    ctrl.release("provider:prov-b"); // total=1, A still at limit 1/1, B at 0/2 -> MUST wake waitB, NOT deadlock on waitA!
    expect(await waitB).toBe(true);
    expect(wokeB).toBe(true);
    expect(wokeA).toBe(false);
    ctrl.release("provider:prov-a");
    expect(await waitA).toBe(true);
    ctrl.release("provider:prov-a");
    ctrl.release("provider:prov-b");

    // Regression: queued waiter on scope S when active slot hits 429 cooldown + release() MUST NOT deadlock!
    const dlCtrl = new ParallelRateLimitController({ maxConcurrency: 1, retryBaseDelayMs: 100, retryMaxDelayMs: 2_000, now });
    expect(dlCtrl.tryAcquire("provider:prov-a")).toBe(true);
    let queuedAcquired = false;
    const queuedWaiter = dlCtrl.acquire(undefined, "provider:prov-a").then((ok) => {
      queuedAcquired = ok;
      return ok;
    });
    expect(dlCtrl.recordRateLimit("HTTP 429 Retry-After: 500ms", "provider:prov-a")).toBe(500);
    dlCtrl.release("provider:prov-a");
    await vi.advanceTimersByTimeAsync(200);
    nowMs += 200;
    expect(queuedAcquired).toBe(false);
    nowMs += 300;
    await vi.advanceTimersByTimeAsync(300);
    expect(await queuedWaiter).toBe(true);
    expect(queuedAcquired).toBe(true);
    // Abort-after-wake race: aborting a woken waiter before resumption hands the freed slot to the next waiter
    const ac1 = new AbortController();
    const abortedWoken = dlCtrl.acquire(ac1.signal, "provider:prov-a");
    const secondWaiter = dlCtrl.acquire(undefined, "provider:prov-a");
    dlCtrl.release("provider:prov-a");
    ac1.abort();
    expect(await abortedWoken).toBe(false);
    expect(await secondWaiter).toBe(true);
    dlCtrl.release("provider:prov-a");

    // Full parallel scheduler run with deterministic fake timers:
    // prov-a returns 429 Retry-After 800ms; independent prov-b tasks start immediately (at t=20ms) instead of waiting 800ms!
    let activeGlobal = 0;
    let peakGlobal = 0;
    let activeA = 0;
    let peakAAfter429 = 0;
    let a1Attempts = 0;
    let saw429 = false;
    const startTimes = new Map<string, number>();

    const makeResult = (req: SubagentRequest, overrides: Partial<SubagentResult> = {}): SubagentResult => ({
      status: "completed",
      summary: `ok:${req.prompt}`,
      turnsUsed: 1,
      durationMs: 10,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
      ...overrides,
    });

    const batchStartMs = nowMs;
    const runPromise = runParallelReadonlySubagents({
      maxConcurrency: 2,
      staggerMs: 0,
      retryBaseDelayMs: 100,
      maxRateLimitRetries: 1,
      now,
      tasks: [
        { id: "a1", request: { prompt: "a1", cwd: "/tmp", agentDir: "/tmp", model: provA1 } },
        { id: "a2", request: { prompt: "a2", cwd: "/tmp", agentDir: "/tmp", model: provA2 } },
        { id: "a3", request: { prompt: "a3", cwd: "/tmp", agentDir: "/tmp", model: { ...provA1, id: "m3" } } },
        { id: "b1", request: { prompt: "b1", cwd: "/tmp", agentDir: "/tmp", model: provB } },
        { id: "b2", request: { prompt: "b2", cwd: "/tmp", agentDir: "/tmp", model: { ...provB, id: "m2" } } },
      ],
      runner: async (req) => {
        const tag = req.prompt;
        const isA = (req.model as { provider?: string })?.provider === "prov-a";
        activeGlobal += 1;
        peakGlobal = Math.max(peakGlobal, activeGlobal);
        if (isA) {
          activeA += 1;
          if (saw429) peakAAfter429 = Math.max(peakAAfter429, activeA);
        }
        try {
          if (tag === "a1") {
            a1Attempts += 1;
            startTimes.set(`a1#${a1Attempts}`, nowMs - batchStartMs);
            if (a1Attempts === 1) {
              saw429 = true;
              return makeResult(req, { status: "error", summary: "", error: "HTTP 429 Retry-After: 800ms" });
            }
          } else {
            startTimes.set(tag, nowMs - batchStartMs);
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
          return makeResult(req);
        } finally {
          activeGlobal -= 1;
          if (isA) activeA -= 1;
        }
      },
    });

    // Advance virtual clock in deterministic 20ms steps up to 1200ms
    for (let elapsed = 0; elapsed < 1_200; elapsed += 20) {
      nowMs += 20;
      await vi.advanceTimersByTimeAsync(20);
    }

    const res = await runPromise;
    expect(res.completed).toBe(5);
    expect(res.failed).toBe(0);
    // Global concurrency ceiling strictly preserved
    expect(peakGlobal).toBeLessThanOrEqual(2);
    // Independent prov-b tasks were NOT blocked by prov-a's 800ms Retry-After cooldown!
    expect(startTimes.get("b1")).toBeLessThanOrEqual(40);
    expect(startTimes.get("b2")).toBeLessThanOrEqual(60);
    // prov-a tasks (retry a1#2 and queued a3) waited for prov-a's 800ms cooldown AND stayed throttled to concurrency=1
    expect(startTimes.get("a3")).toBeGreaterThanOrEqual(800);
    expect(startTimes.get("a1#2")).toBeGreaterThanOrEqual(800);
    expect(peakAAfter429).toBe(1);

    // Regression: staggerMs > 0 + shared cache warmup + 429 during stagger MUST yield worker to healthy Provider B (no head-of-line block)
    const staggerStartMs = nowMs;
    const staggerTimes = new Map<string, number>();
    let leadA2Fail = true;
    const staggerPromise = runParallelReadonlySubagents({
      maxConcurrency: 3,
      staggerMs: 200,
      warmupTimeoutMs: 1_000,
      retryBaseDelayMs: 100,
      maxRateLimitRetries: 1,
      now,
      tasks: [
        { id: "sa-1", request: { prompt: "sa-1", cwd: "/tmp", agentDir: "/tmp", model: provA1 } },
        { id: "sa-2", request: { prompt: "sa-2", cwd: "/tmp", agentDir: "/tmp", model: provA1 } },
        { id: "sa-3", request: { prompt: "sa-3", cwd: "/tmp", agentDir: "/tmp", model: provA1 } },
        { id: "sb-1", request: { prompt: "sb-1", cwd: "/tmp", agentDir: "/tmp", model: provB } },
      ],
      runner: async (req) => {
        staggerTimes.set(req.prompt, staggerTimes.get(req.prompt) ?? (nowMs - staggerStartMs));
        if (req.prompt === "sa-1") {
          req.onActivity?.({ kind: "text_delta", turn: 1, preview: "warmed" });
          await new Promise<void>((r) => setTimeout(r, 100));
          return makeResult(req);
        }
        if (req.prompt === "sa-2" && leadA2Fail) {
          leadA2Fail = false;
          // Fails with 429 Retry-After: 800ms while sa-3 is sleeping in 200ms stagger!
          return makeResult(req, { status: "error", summary: "", error: "HTTP 429 Retry-After: 800ms" });
        }
        await new Promise<void>((r) => setTimeout(r, 20));
        return makeResult(req);
      },
    });
    for (let elapsed = 0; elapsed < 1_400; elapsed += 20) {
      nowMs += 20;
      await vi.advanceTimersByTimeAsync(20);
    }
    const staggerRes = await staggerPromise;
    expect(staggerRes.completed).toBe(4);
    expect(staggerTimes.get("sb-1")).toBeLessThanOrEqual(40);
    expect(staggerTimes.get("sa-3")).toBeGreaterThanOrEqual(800);
  });

  it("shares RouteModelHealthTracker between parent session, explicit virtual-route subagents, and unwrapped inherited-route subagents without cross-parent leakage", async () => {
    const teaHome = makeTempDir("tea-p02-health-home-");
    const repo = makeTempDir("tea-p02-health-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    const haRoute: RouteDefinitionConfig = {
      id: "ha",
      name: "HA",
      primary: { model: "prov-a/model-1", effort: "high" },
      fallback: ["prov-b/model-2"],
      primarySkills: [],
      primaryPatterns: [],
    };
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: { routes: [haRoute] },
        team: {
          leader: { model: "tea/ha" },
          reviewer: { model: "tea/ha" },
        },
      }),
    );

    const mA: RoutingModelDescriptor = { provider: "prov-a", id: "model-1", api: "openai-responses", reasoning: true };
    const mB: RoutingModelDescriptor = { provider: "prov-b", id: "model-2", api: "anthropic-messages", reasoning: true };
    const virtualTeaHa: RoutingModelDescriptor = {
      provider: VIRTUAL_ROUTE_PROVIDER,
      id: "ha",
      api: VIRTUAL_MODEL_API,
      reasoning: false,
    };

    function createParentRouterHarness() {
      const virtualDefs: Array<{ route: (req: ModelRouteRequest<TeaRouteBranchState>, ctx: ExtensionContext) => Promise<{ model: RoutingModelDescriptor }> }> = [];
      const hooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>();
      const pi = {
        registerVirtualModel: (def: (typeof virtualDefs)[number]) => virtualDefs.push(def),
        unregisterVirtualModel: () => {},
        registerCommand: () => {},
        on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => void) => {
          const list = hooks.get(name) ?? [];
          list.push(fn);
          hooks.set(name, list);
        },
      } as unknown as ExtensionAPI;
      registerRouterExtension(pi, env);
      const registry = {
        getAll: () => [mA, mB, virtualTeaHa],
        find: (p: string, id: string) => [mA, mB, virtualTeaHa].find((m) => m.provider === p && m.id === id),
        hasConfiguredAuth: () => true,
      };
      const ctx = {
        cwd: repo,
        model: virtualTeaHa,
        modelRegistry: registry,
        sessionManager: { getBranch: () => [], getEntries: () => [] },
        ui: { notify: () => {}, setStatus: () => {} },
      } as unknown as ExtensionContext;
      return { pi, ctx, hooks, parentRoute: virtualDefs[0]! };
    }

    const parent1 = createParentRouterHarness();
    const parent2 = createParentRouterHarness();

    // 1. Parent 1 hits 429 on prov-a/model-1 -> cools prov-a/model-1 and fails over to prov-b/model-2
    const parentRetry = await parent1.parentRoute.route(
      {
        reason: "retry",
        messages: [{ role: "user", content: "audit code" }],
        failed: { model: mA as never, message: { stopReason: "error", errorMessage: "HTTP 429 Retry-After: 60" } as never },
      } as unknown as ModelRouteRequest<TeaRouteBranchState>,
      parent1.ctx,
    );
    expect(`${parentRetry.model.provider}/${parentRetry.model.id}`).toBe("prov-b/model-2");
    expect(getRouterHealthTracker(parent1.pi)?.isCooling("prov-a/model-1")).toBe(true);
    // Separate parent 2 stays completely isolated
    expect(getRouterHealthTracker(parent2.pi)?.isCooling("prov-a/model-1")).toBe(false);

    // 2. Child subagent with explicit tea/ha route prepared from parent 1 skips cooled prov-a/model-1 on Turn 1!
    const runtime = loadSubagentRuntimeContext(repo, env);
    const preparedRouteChild = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "review diff" },
      mode: "configured",
      teaHome,
      effective: runtime.effective,
      mounted: runtime.mounted,
      readonlyModeEnabled: true,
      ctx: parent1.ctx,
      pi: parent1.pi,
      env,
    });
    expect(preparedRouteChild.ok).toBe(true);
    if (!preparedRouteChild.ok) return;
    expect(preparedRouteChild.request.extraExtensionFactories?.length).toBe(1);

    const childVirtuals: Array<{ route: (req: ModelRouteRequest<TeaRouteBranchState>, ctx: ExtensionContext) => Promise<{ model: RoutingModelDescriptor }> }> = [];
    const childHooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>();
    const childPi = {
      registerVirtualModel: (def: (typeof childVirtuals)[number]) => childVirtuals.push(def),
      on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => void) => {
        const list = childHooks.get(name) ?? [];
        list.push(fn);
        childHooks.set(name, list);
      },
    } as unknown as ExtensionAPI;
    preparedRouteChild.request.extraExtensionFactories![0]!(childPi);

    const childTurn1 = await childVirtuals[0]!.route(
      { reason: "user", messages: [{ role: "user", content: "review diff" }] } as unknown as ModelRouteRequest<TeaRouteBranchState>,
      parent1.ctx,
    );
    expect(`${childTurn1.model.provider}/${childTurn1.model.id}`).toBe("prov-b/model-2");

    // 3. Child session_shutdown MUST NOT clear parent's shared health state!
    for (const fn of childHooks.get("session_shutdown") ?? []) fn({}, parent1.ctx);
    expect(getRouterHealthTracker(parent1.pi)?.isCooling("prov-a/model-1")).toBe(true);

    // 4. Unwrapped inherited virtual-route subagent (anonymous readonly subagent) ALSO skips cooled prov-a/model-1!
    const preparedInherited = prepareSubagentRequest({
      task: { prompt: "read README.md" },
      mode: "configured",
      teaHome,
      effective: runtime.effective,
      mounted: runtime.mounted,
      readonlyModeEnabled: true,
      ctx: parent1.ctx,
      pi: parent1.pi,
      env,
    });
    expect(preparedInherited.ok).toBe(true);
    if (preparedInherited.ok) {
      expect(preparedInherited.request.virtualModelTarget).toBeUndefined();
      const picked = preparedInherited.request.model as RoutingModelDescriptor;
      expect(`${picked.provider}/${picked.id}`).toBe("prov-b/model-2");
    }

    // 5. Reverse propagation (child -> parent): child failure in parent 2 cools prov-a/model-1 for parent 2 AND sibling children!
    const preparedChildInP2 = prepareSubagentRequest({
      task: { agent: "code-reviewer", prompt: "audit" },
      mode: "configured",
      teaHome,
      effective: runtime.effective,
      mounted: runtime.mounted,
      readonlyModeEnabled: true,
      ctx: parent2.ctx,
      pi: parent2.pi,
      env,
    });
    expect(preparedChildInP2.ok).toBe(true);
    if (!preparedChildInP2.ok) return;
    const p2ChildVirtuals: typeof childVirtuals = [];
    const p2ChildHooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>();
    preparedChildInP2.request.extraExtensionFactories![0]!({
      registerVirtualModel: (def: (typeof p2ChildVirtuals)[number]) => p2ChildVirtuals.push(def),
      on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => void) => {
        const list = p2ChildHooks.get(name) ?? [];
        list.push(fn);
        p2ChildHooks.set(name, list);
      },
    } as unknown as ExtensionAPI);
    // Child records unretried 503 failure on prov-a/model-1
    for (const fn of p2ChildHooks.get("message_end") ?? []) {
      fn({ message: { role: "assistant", provider: "prov-a", model: "model-1", stopReason: "error", errorMessage: "HTTP 503 Service Unavailable" } }, parent2.ctx);
    }
    for (const fn of p2ChildHooks.get("agent_settled") ?? []) fn({}, parent2.ctx);
    expect(getRouterHealthTracker(parent2.pi)?.isCooling("prov-a/model-1")).toBe(true);
    // Parent 2's next user turn skips prov-a/model-1 -> routes directly to prov-b/model-2
    const p2Next = await parent2.parentRoute.route(
      { reason: "user", messages: [{ role: "user", content: "next task" }] } as unknown as ModelRouteRequest<TeaRouteBranchState>,
      parent2.ctx,
    );
    expect(`${p2Next.model.provider}/${p2Next.model.id}`).toBe("prov-b/model-2");

    // 6. Unwrapped inherited subagent feedback updates shared tracker too (and skips double-counting virtual route children)
    recordUnwrappedRouteSubagentHealth(
      parent2.pi,
      parent2.ctx,
      { virtualModelTarget: undefined },
      { status: "completed", model: "prov-a/model-1" },
    );
    expect(getRouterHealthTracker(parent2.pi)?.isCooling("prov-a/model-1")).toBe(false);
    recordUnwrappedRouteSubagentHealth(
      parent2.pi,
      parent2.ctx,
      { virtualModelTarget: undefined },
      { status: "error", model: "prov-b/model-2", error: "HTTP 429 rate limit exceeded" },
    );
    expect(getRouterHealthTracker(parent2.pi)?.isCooling("prov-b/model-2")).toBe(true);
  });
});

describe("P1-1: Plan exit leader model restoration after deferred team switch", () => {
  it("restores settings.json default Opus when switching from GPT-leader Team to leaderless Team during Worker execution, preserves non-switch semantics, and surfaces auth errors", async () => {
    const teaHome = makeTempDir("tea-p11-home-");
    const repo = makeTempDir("tea-p11-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-6", defaultThinkingLevel: "high" }),
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: {
          profiles: {
            codex: {
              leader: { model: "openai/gpt-5.4", effort: "medium" },
              worker: { model: "openai/gpt-5.4-codex", effort: "low" },
            },
            light: {
              worker: { model: "openai/gpt-5-mini" },
            },
            alt: {
              leader: { model: "google/gemini-2.5-pro", effort: "high" },
              worker: { model: "openai/gpt-5-mini" },
            },
          },
        },
      }),
    );

    const planId1 = createPlanId();
    const h = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX, MINI, GEMINI],
      authedProviders: ["anthropic", "openai", "google"],
      initialModel: CODEX,
      initialEffort: "low",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "codex" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: {
            phase: "executing",
            planId: planId1,
            revision: 1,
            switchedToWorker: true,
            previousMainModel: { provider: "openai", id: "gpt-5.4", thinkingLevel: "medium" },
          },
        },
      ],
    });
    registerTeamExtension(h.pi, env);
    registerPlanExtension(h.pi, env);

    // 1. Switch to leaderless "light" while in Worker execution -> defers model switch and records deferred intent
    const sw1 = await switchSessionToTeamProfile({ pi: h.pi, ctx: h.ctx, env, teamId: "light" });
    expect(sw1.ok).toBe(true);
    if (sw1.ok) expect(sw1.deferredForPlanWorker).toBe(true);
    expect(h.getModel()).toBe(CODEX); // stays on Worker during execution
    // Advisor fallback during deferred switch to leaderless team resolves settings.json Opus, NOT stale GPT previousMainModel!
    expect(resolveEffectiveAdvisorState(h.ctx, env).model).toBe("anthropic/claude-opus-4-6");

    // Switch to "alt" then back to "light" -> exit resolves CURRENT active team ("light" -> settings.json Opus!)
    await switchSessionToTeamProfile({ pi: h.pi, ctx: h.ctx, env, teamId: "alt" });
    await switchSessionToTeamProfile({ pi: h.pi, ctx: h.ctx, env, teamId: "light" });
    expect(h.getModel()).toBe(CODEX);

    // /plan exit MUST restore Opus (high), NOT stale GPT-5.4!
    await h.commands.get("plan")!.handler("exit", h.ctx);
    expect(h.getModel()).toBe(OPUS);
    expect(h.getEffort()).toBe("high");
    expect(h.notifications.at(-1)?.msg).toContain("anthropic/claude-opus-4-6 (high)");

    // 2. Subsequent Plan #2 on leaderless "light" WITHOUT team switch preserves original previousMainModel semantics!
    // User manually switched to GEMINI before /plan approve -> Worker MINI -> /plan exit MUST restore GEMINI (NOT settings.json Opus)!
    await h.pi.setModel(GEMINI as never);
    h.pi.setThinkingLevel("medium");
    const planId2 = createPlanId();
    h.entries.push({
      type: "custom",
      customType: PLAN_STATE_ENTRY_TYPE,
      data: {
        phase: "executing",
        planId: planId2,
        revision: 1,
        switchedToWorker: true,
        previousMainModel: { provider: "google", id: "gemini-2.5-pro", thinkingLevel: "medium" },
      },
    });
    await h.pi.setModel(MINI as never);
    await h.commands.get("plan")!.handler("exit", h.ctx);
    expect(h.getModel()).toBe(GEMINI);
    expect(h.getEffort()).toBe("medium");

    // 3. Auth error during /plan exit is NEVER silently swallowed and NEVER falls back to stale previousMainModel!
    const planId3 = createPlanId();
    const hAuth = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX],
      authedProviders: ["anthropic", "openai"],
      initialModel: CODEX,
      initialEffort: "low",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "codex" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: {
            phase: "executing",
            planId: planId3,
            revision: 1,
            switchedToWorker: true,
            previousMainModel: { provider: "openai", id: "gpt-5.4", thinkingLevel: "medium" },
          },
        },
      ],
    });
    registerPlanExtension(hAuth.pi, env);
    await switchSessionToTeamProfile({ pi: hAuth.pi, ctx: hAuth.ctx, env, teamId: "light" });
    // Revoke anthropic auth before /plan exit
    hAuth.authed.delete("anthropic");

    const restoreRes = await restorePlanLeaderModel(hAuth.pi, hAuth.ctx, {
      phase: "executing",
      planId: planId3,
      revision: 1,
      switchedToWorker: true,
      deferredLeaderSwitch: true,
      previousMainModel: { provider: "openai", id: "gpt-5.4", thinkingLevel: "medium" },
    }, env);
    expect(restoreRes.kind).toBe("error");
    if (restoreRes.kind === "error") expect(restoreRes.error).toMatch(/no configured authentication/i);
    expect(hAuth.getModel()).toBe(CODEX); // did NOT silently fall back to GPT!

    // restorePlanLeaderModelIfNeeded throws rather than silently returning undefined
    await expect(
      restorePlanLeaderModelIfNeeded(hAuth.pi, hAuth.ctx, {
        phase: "executing",
        planId: planId3,
        revision: 1,
        switchedToWorker: true,
        deferredLeaderSwitch: true,
        previousMainModel: { provider: "openai", id: "gpt-5.4", thinkingLevel: "medium" },
      }, env),
    ).rejects.toThrow(/no configured authentication/i);

    // `/plan start` from executing phase when target leader lost auth fails loudly instead of starting Plan mode on Worker
    await hAuth.commands.get("plan")!.handler("start", hAuth.ctx);
    expect(hAuth.notifications.at(-1)?.msg).toMatch(/Cannot restore Leader model/i);
    expect(hAuth.getModel()).toBe(CODEX);

    // `/plan exit` reports error explicitly and does NOT falsely claim restored GPT
    await hAuth.commands.get("plan")!.handler("exit", hAuth.ctx);
    expect(hAuth.notifications.at(-1)?.level).toBe("error");
    expect(hAuth.notifications.at(-1)?.msg).toMatch(/failed to restore Leader model/i);
    expect(hAuth.getModel()).toBe(CODEX);

    // 4. Async rejection from pi.setModel during `/plan exit` MUST NOT trap session in `executing` phase
    const planId4 = createPlanId();
    const hReject = createSessionHarness({
      cwd: repo,
      models: [OPUS, GPT5, CODEX],
      authedProviders: ["anthropic", "openai"],
      initialModel: CODEX,
      initialEffort: "low",
      initialEntries: [
        { type: "custom", customType: TEAM_SESSION_ENTRY_TYPE, data: { teamId: "codex" } },
        {
          type: "custom",
          customType: PLAN_STATE_ENTRY_TYPE,
          data: {
            phase: "executing",
            planId: planId4,
            revision: 1,
            switchedToWorker: true,
            previousMainModel: { provider: "openai", id: "gpt-5.4", thinkingLevel: "medium" },
          },
        },
      ],
      setModelImpl: async () => {
        throw new Error("No API key for openai");
      },
    });
    registerPlanExtension(hReject.pi, env);
    await hReject.commands.get("plan")!.handler("exit", hReject.ctx);
    expect(hReject.notifications.at(-1)?.level).toBe("error");
    expect(hReject.notifications.at(-1)?.msg).toContain("No API key for openai");
    const lastPlanEntry = hReject.entries.filter((e) => e.customType === PLAN_STATE_ENTRY_TYPE).at(-1)?.data as { phase?: string } | undefined;
    expect(lastPlanEntry?.phase).toBe("idle");
  });
});

describe("P1-2: unified subagent history display, expired spill detection, and bounded storage", () => {
  function makeLongResult(tag: string, chars = 20_000): SubagentResult {
    return {
      status: "completed",
      summary: `HEAD_${tag}\n${"x".repeat(chars)}\nTAIL_${tag}`,
      turnsUsed: 1,
      durationMs: 25,
      toolsAllowed: ["read"],
      capability: "readonly",
      agent: "research",
      loadedSkills: [],
      mutated: false,
      messages: [
        { role: "user", content: `inspect ${tag}` },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
      ],
    };
  }

  it("unifies in-memory and persisted history display, marks cleaned-up output.log as expired without showing dead paths, and retains bounded summaries", async () => {
    const teaHome = makeTempDir("tea-p12-home-");
    const repo = makeTempDir("tea-p12-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const persistence1 = new SubagentPersistenceStore(teaHome);
    const store1 = new SubagentRunHistoryStore({ persistence: persistence1 });

    const raw = makeLongResult("LONG20K", 20_000);
    const prepared = prepareSubagentOutputBody(raw);
    expect(prepared.spillArtifact?.path).toMatch(/tea-subagent-[A-Za-z0-9._-]+\/output\.log$/);
    const spillPath = prepared.spillArtifact!.path;
    expect(existsSync(spillPath)).toBe(true);

    const saved = persistRunHistory(store1, raw, {
      prompt: "inspect repo",
      cwd: repo,
      artifacts: [prepared.spillArtifact!],
    });
    const runId = saved.runId!;

    // Before cleanup: BOTH in-memory and reloaded persisted history show the live output.log path + retained summary
    const storeBeforeCleanup = new SubagentRunHistoryStore({ persistence: new SubagentPersistenceStore(teaHome) });
    const inMemDetailLive = formatHistoryEntryDetail(store1.getWithPersisted(runId)!);
    const persistedDetailLive = formatHistoryEntryDetail(storeBeforeCleanup.getWithPersisted(runId)!);
    expect(inMemDetailLive).toContain(spillPath);
    expect(persistedDetailLive).toContain(spillPath);
    expect(inMemDetailLive).toContain("HEAD_LONG20K");
    expect(inMemDetailLive).toContain("TAIL_LONG20K");
    expect(persistedDetailLive).toContain("HEAD_LONG20K");
    expect(persistedDetailLive).toContain("TAIL_LONG20K");

    // Simulate session exit cleanup -> output.log is removed
    cleanupSpilledOutputs();
    expect(existsSync(spillPath)).toBe(false);

    // Reloaded `/agents history <id>` AND in-memory `/agents history <id>` both omit dead path, mark expired, and retain summary
    const storeAfterReload = new SubagentRunHistoryStore({ persistence: new SubagentPersistenceStore(teaHome) });
    const reloadNotices: string[] = [];
    await handleSubagentSlashCommand({
      rawArgs: `history ${runId}`,
      ctx: { cwd: repo, hasUI: false, ui: { notify: (m: string) => reloadNotices.push(m) } } as unknown as ExtensionContext,
      historyStore: storeAfterReload,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      runTask: async () => ({ text: "" }),
    });
    const inMemNotices: string[] = [];
    await handleSubagentSlashCommand({
      rawArgs: `history ${runId}`,
      ctx: { cwd: repo, hasUI: false, ui: { notify: (m: string) => inMemNotices.push(m) } } as unknown as ExtensionContext,
      historyStore: store1,
      loadMounted: () => ({ agents: [], byName: new Map(), warnings: [] }),
      runTask: async () => ({ text: "" }),
    });

    for (const output of [reloadNotices.join("\n"), inMemNotices.join("\n")]) {
      expect(output).not.toContain(spillPath);
      expect(output).toMatch(/expired/i);
      expect(output).toContain("HEAD_LONG20K");
      expect(output).toContain("TAIL_LONG20K");
    }

    // TUI Dashboard Detail view also unifies persisted history, marks expired artifact, and hides dead path
    const runtime = loadSubagentRuntimeContext(repo, env);
    const dashData = buildSubagentDashboardData({
      ctx: {
        cwd: repo,
        hasUI: true,
        mode: "tui",
        model: OPUS,
        modelRegistry: { getAll: () => [OPUS], hasConfiguredAuth: () => true },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
        ui: { setStatus: () => {}, notify: () => {} },
      } as unknown as ExtensionContext,
      effective: runtime.effective,
      mounted: runtime.mounted,
      historyStore: storeAfterReload,
      bgManager: new BackgroundSubagentManager(new Map()),
      env,
    });
    expect(dashData.history.some((h) => h.id === runId)).toBe(true);
    const dashState = new SubagentDashboardState(dashData, runId);
    const renderedTail = renderSubagentDashboard(dashState, 100, PLAIN_THEME, () => Date.now(), { terminalRows: 60 })
      .map(stripAnsi)
      .join("\n");
    expect(renderedTail).not.toContain(spillPath);
    expect(renderedTail).toMatch(/expired/i);
    expect(renderedTail).toContain("Artifacts:");
    expect(renderedTail).toContain("TAIL_LONG20K");
    dashState.handleInput("g");
    const renderedTop = renderSubagentDashboard(dashState, 100, PLAIN_THEME, () => Date.now(), { terminalRows: 60 })
      .map(stripAnsi)
      .join("\n");
    expect(renderedTop).not.toContain(spillPath);
    expect(renderedTop).toContain("HEAD_LONG20K");

    // Zero-checkpoint terminal error runs remain visible in listWithPersisted (parity with getWithPersisted)
    const errRun = store1.record({
      role: "research",
      capability: "readonly",
      cwd: repo,
      prompt: "turn 1 crash",
      status: "error",
      summary: "Error: upstream 500",
      turnsUsed: 1,
      durationMs: 12,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [],
      mutated: false,
      completedAt: Date.now(),
      messages: [],
    });
    const reloadedWithErr = new SubagentRunHistoryStore({ persistence: new SubagentPersistenceStore(teaHome) });
    expect(reloadedWithErr.getWithPersisted(errRun.id)?.status).toBe("error");
    const listedErr = reloadedWithErr.listWithPersisted(repo).find((e) => e.id === errRun.id);
    expect(listedErr?.status).toBe("error");
    expect(listedErr?.messages).toEqual([]);
  });

  it("handles same-process 33-output spill eviction, inline dead spill paths, symlink rejection, and bounded stored summary/prompt/artifacts", () => {
    const teaHome = makeTempDir("tea-p12-33-home-");
    const repo = makeTempDir("tea-p12-33-repo-");
    const persistence = new SubagentPersistenceStore(teaHome);
    const store = new SubagentRunHistoryStore({ persistence });

    const runIds: string[] = [];
    const spillPaths: string[] = [];
    for (let i = 1; i <= 33; i += 1) {
      const raw = makeLongResult(`RUN_${i}`, 20_000);
      const prepared = prepareSubagentOutputBody(raw);
      spillPaths.push(prepared.spillArtifact!.path);
      const saved = persistRunHistory(store, raw, {
        prompt: `run #${i}`,
        cwd: repo,
        artifacts: [prepared.spillArtifact!],
      });
      runIds.push(saved.runId!);
    }

    // 33rd output evicted the 1st spill dir while keeping the 33rd live
    expect(existsSync(spillPaths[0]!)).toBe(false);
    expect(existsSync(spillPaths[32]!)).toBe(true);

    const firstDetail = formatHistoryEntryDetail(store.getWithPersisted(runIds[0]!)!);
    expect(firstDetail).not.toContain(spillPaths[0]!);
    expect(firstDetail).toMatch(/expired/i);
    expect(firstDetail).toContain("HEAD_RUN_1");
    expect(firstDetail).toContain("TAIL_RUN_1");

    const latestDetail = formatHistoryEntryDetail(store.getWithPersisted(runIds[32]!)!);
    expect(latestDetail).toContain(spillPaths[32]!);
    expect(latestDetail).not.toMatch(/expired/i);

    // Symlinked artifact path is rejected as unavailable
    const symDir = makeTempDir("tea-p12-sym-");
    const realTarget = join(symDir, "real.log");
    const symPath = join(symDir, "link.log");
    writeFileSync(realTarget, "data", "utf8");
    symlinkSync(realTarget, symPath);
    expect(isSubagentArtifactAvailable(realTarget)).toBe(true);
    expect(isSubagentArtifactAvailable(symPath)).toBe(false);

    // Inline dead spill path inside summary is rewritten while preserving summary text,
    // and oversized prompt/summary/artifacts are strictly bounded with secrets redacted first
    const fakeSecret = `ghp_${"S".repeat(36)}`;
    const deadInlinePath = "/tmp/tea-subagent-dead999/output.log";
    const extraArtifacts = Array.from({ length: 24 }, (_, idx) => ({
      kind: "spill" as const,
      path: `/tmp/tea-subagent-extra-${idx}/output.log`,
      label: "spilled output",
    }));
    const hugePrompt = `PROMPT_HEAD_${"p".repeat(12_000)}_PROMPT_TAIL`;
    const hugeSummary = `SUMMARY_HEAD ${fakeSecret} full output saved to ${deadInlinePath} ${"s".repeat(30_000)} SUMMARY_TAIL`;
    const bounded = store.record(
      {
        role: "research",
        capability: "readonly",
        cwd: repo,
        prompt: hugePrompt,
        status: "completed",
        summary: hugeSummary,
        turnsUsed: 1,
        durationMs: 10,
        toolCalls: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        steps: [],
        mutated: false,
        completedAt: Date.now(),
        messages: [],
      },
      { artifacts: extraArtifacts },
    );

    expect(bounded.summary.length).toBeLessThanOrEqual(MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS);
    expect(bounded.prompt.length).toBeLessThanOrEqual(MAX_PERSISTED_SUBAGENT_PROMPT_CHARS);
    expect((bounded.artifacts ?? []).length).toBeLessThanOrEqual(MAX_SUBAGENT_ARTIFACTS);
    expect(bounded.summary).not.toContain(fakeSecret);
    expect(bounded.summary).toContain("SUMMARY_HEAD");
    expect(bounded.summary).toContain("SUMMARY_TAIL");

    const persistedRec = persistence.getRecord(bounded.id);
    expect(persistedRec).toBeDefined();
    expect(persistedRec!.summary.length).toBeLessThanOrEqual(MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS);
    expect(persistedRec!.prompt.length).toBeLessThanOrEqual(MAX_PERSISTED_SUBAGENT_PROMPT_CHARS);
    expect(persistedRec!.artifacts.length).toBeLessThanOrEqual(MAX_SUBAGENT_ARTIFACTS);

    const indexRaw = readFileSync(join(teaHome, "subagent-runs", "index.json"), "utf8");
    expect(indexRaw).not.toContain(fakeSecret);

    const boundedDetail = formatHistoryEntryDetail(bounded);
    expect(boundedDetail).not.toContain(deadInlinePath);
    expect(boundedDetail).toMatch(/expired/i);
    expect(boundedDetail).toContain("SUMMARY_HEAD");
    expect(boundedDetail).toContain("SUMMARY_TAIL");

    // Boundary-straddling secret across the 16k truncation cut (~7,171 chars) is redacted BEFORE truncation (Pitfall #10)
    const boundarySecret = `ghp_${"B".repeat(36)}`;
    const straddlingSummary = `${"a".repeat(7_150)} ${boundarySecret} ${"b".repeat(14_000)}`;
    const straddlingRun = store.record({
      role: "research",
      capability: "readonly",
      cwd: repo,
      prompt: "boundary check",
      status: "completed",
      summary: straddlingSummary,
      turnsUsed: 1,
      durationMs: 5,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [],
      mutated: false,
      completedAt: Date.now(),
      messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "a" }] }],
    });
    expect(straddlingRun.summary).not.toContain("ghp_B");
    expect(straddlingRun.summary).toContain("[REDACTED:");

    // updateResumed also caps artifacts & bounds summary
    const resumed = store.updateResumed(
      straddlingRun.id,
      {
        capability: "readonly",
        prompt: hugePrompt,
        status: "completed",
        summary: hugeSummary,
        turnsUsed: 1,
        durationMs: 10,
        toolCalls: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        steps: [],
        mutated: false,
        completedAt: Date.now(),
        messages: [{ role: "user", content: "q2" }, { role: "assistant", content: [{ type: "text", text: "a2" }] }],
      },
      { artifacts: extraArtifacts },
    );
    expect(resumed).toBeDefined();
    expect(resumed!.summary.length).toBeLessThanOrEqual(MAX_PERSISTED_SUBAGENT_SUMMARY_CHARS);
    expect((resumed!.artifacts ?? []).length).toBeLessThanOrEqual(MAX_SUBAGENT_ARTIFACTS);

    // formatDuplicateDispatchMessage rewrites expired spill paths in persisted summaries
    const dupMsg = formatDuplicateDispatchMessage(persistedRec!, "tc-dup");
    expect(dupMsg).not.toContain(deadInlinePath);
    expect(dupMsg).toMatch(/expired/i);
  });
});
