import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createPlanId } from "../../src/core/config/plan-store.js";
import { renderSubagentDashboard } from "../../src/core/subagent/panel-render.js";
import { SubagentDashboardState } from "../../src/core/subagent/panel-state.js";
import {
  SubagentPersistenceStore,
  SubagentRunHistoryStore,
  extractSubagentArtifactRefs,
  formatDuplicateDispatchMessage,
  formatSubagentArtifactLine,
  rewriteExpiredSpillPathsInText,
} from "../../src/core/subagent/run-history.js";
import type { FooterThemeAdapter } from "../../src/core/tui/tui-primitives.js";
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
import { switchSessionToTeamProfile } from "../../src/extensions/router/team/session-switch.js";
import {
  formatHistoryEntryDetail,
  formatHistorySummaryLine,
  getSubagentArgumentCompletions,
} from "../../src/extensions/subagent/subagent-slash.js";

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

interface MockModel {
  readonly provider: string;
  readonly id: string;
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

/**
 * Harness backed by a real Pi 1.12.0 `SessionManager` persisted to disk, reproducing
 * `AgentSession`'s real side-effect ordering:
 * 1) `setModel` mutates in-memory `model` BEFORE `sessionManager.appendModelChange` persists to disk;
 * 2) `appendEntry` calls `sessionManager.appendCustomEntry` (writing to memory + JSONL file) BEFORE
 *    notifying `entry_appended` subscribers.
 */
function createRealSessionManagerHarness(opts: {
  cwd: string;
  sessionDir: string;
  models: readonly MockModel[];
  initialModel: MockModel;
  initialEffort: string;
  onBeforeModelPersist?: (model: MockModel) => void;
  onEntryAppended?: (entry: { type: string; customType?: string; data?: unknown }) => void;
  customSetModel?: (model: unknown, state: { model: MockModel; effort: string }) => Promise<boolean>;
}) {
  const sm = SessionManager.create(opts.cwd, opts.sessionDir);
  // Seed a real user message so Pi's SessionManager flushes the JSONL file to disk immediately (matching active sessions)
  sm.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  sm.appendModelChange(opts.initialModel.provider, opts.initialModel.id);
  sm.appendThinkingLevelChange(opts.initialEffort);

  const state = { model: opts.initialModel, effort: opts.initialEffort };
  const statuses = new Map<string, string | undefined>();
  const events: Array<{ name: string; payload: unknown }> = [];
  const registry = new MockModelRegistry(opts.models, new Set(["anthropic", "openai"]));

  const pi = {
    setModel: async (model: unknown) => {
      if (opts.customSetModel) return opts.customSetModel(model, state);
      const next = model as MockModel;
      if (!registry.hasConfiguredAuth(next)) return false;
      // Exact Pi 1.12.0 AgentSession.setModel order: in-memory state updates BEFORE disk append!
      state.model = next;
      opts.onBeforeModelPersist?.(next);
      sm.appendModelChange(next.provider, next.id);
      return true;
    },
    setThinkingLevel: (level: string) => {
      state.effort = level;
      sm.appendThinkingLevelChange(level);
    },
    getThinkingLevel: () => state.effort,
    appendEntry: (customType: string, data: unknown) => {
      // Exact Pi 1.12.0 AgentSession.appendEntry order: appendCustomEntry persists BEFORE entry_appended emits!
      const entryId = sm.appendCustomEntry(customType, data);
      const entry = sm.getEntry(entryId) as { type: string; customType?: string; data?: unknown } | undefined;
      if (entry) opts.onEntryAppended?.(entry);
    },
    events: {
      emit: (name: string, payload?: unknown) => {
        events.push({ name, payload });
      },
      on: () => () => {},
    },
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
    sessionManager: sm,
    ui: {
      setStatus: (key: string, text: string | undefined) => {
        statuses.set(key, text);
      },
      notify: () => {},
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    sm,
    statuses,
    events,
    getModel: () => state.model,
    getEffort: () => state.effort,
    reopenFromDisk: () => {
      const sessionFile = sm.getSessionFile();
      expect(sessionFile).toBeTruthy();
      const reopened = SessionManager.open(sessionFile!, opts.sessionDir);
      const reopenedCtx = { cwd: opts.cwd, sessionManager: reopened } as unknown as ExtensionContext;
      const ctxData = reopened.buildSessionContext();
      return { reopened, reopenedCtx, ctxData };
    },
  };
}

describe("P1: Team switch state-based rollback & readback on post-side-effect throws (real Pi SessionManager)", () => {
  function setupTeamEnv() {
    const teaHome = makeTempDir("tea-v0303-p1-home-");
    const repo = makeTempDir("tea-v0303-p1-repo-");
    const sessionDir = makeTempDir("tea-v0303-p1-sess-");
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
    return { teaHome, repo, sessionDir, env: { ...process.env, TEA_HOME: teaHome } };
  }

  it("rolls back in-memory model when setModel mutates memory then fails persisting to disk, and reports incomplete rollback when disk failure persists", async () => {
    const { repo, sessionDir, env } = setupTeamEnv();

    // 1a. Transient disk-write fault inside setModel (mutates memory to GPT5 before throwing)
    let failModelPersistOnce = true;
    const h1 = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir,
      models: [OPUS, GPT5],
      initialModel: OPUS,
      initialEffort: "medium",
      onBeforeModelPersist: () => {
        if (failModelPersistOnce) {
          failModelPersistOnce = false;
          throw new Error("ENOSPC: session model_change disk write failed");
        }
      },
    });
    h1.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });
    h1.sm.appendCustomEntry(ADVISOR_OVERRIDE_ENTRY_TYPE, { enabled: true, model: "openai/gpt-5.4", effort: "high" });
    h1.statuses.set(TEAM_STATUS_KEY, "team: alpha");

    const res1 = await switchSessionToTeamProfile({ pi: h1.pi, ctx: h1.ctx, env, teamId: "beta" });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.error).toMatch(/ENOSPC.*reverted/i);
    expect(h1.getModel()).toBe(OPUS);
    expect(h1.getEffort()).toBe("medium");
    expect(readSessionTeamSelection(h1.ctx)?.teamId).toBe("alpha");
    expect(readSessionAdvisorOverride(h1.ctx)).toEqual({ enabled: true, model: "openai/gpt-5.4", effort: "high" });
    expect(h1.statuses.get(TEAM_STATUS_KEY)).toBe("team: alpha");
    expect(h1.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    const disk1 = h1.reopenFromDisk();
    expect(disk1.ctxData.model).toEqual({ provider: "anthropic", modelId: "claude-opus-4-5" });
    expect(readSessionTeamSelection(disk1.reopenedCtx)?.teamId).toBe("alpha");
    expect(readSessionAdvisorOverride(disk1.reopenedCtx)).toEqual({
      enabled: true,
      model: "openai/gpt-5.4",
      effort: "high",
    });

    // 1b. Persistent disk-write fault inside setModel (rollback setModel also throws) -> MUST NOT claim reverted!
    const h2 = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir: makeTempDir("tea-v0303-p1-sess2-"),
      models: [OPUS, GPT5],
      initialModel: OPUS,
      initialEffort: "medium",
      onBeforeModelPersist: () => {
        throw new Error("EROFS: read-only session file");
      },
    });
    h2.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });
    const res2 = await switchSessionToTeamProfile({ pi: h2.pi, ctx: h2.ctx, env, teamId: "beta" });
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.error).toMatch(/EROFS/i);
      expect(res2.error).not.toMatch(/reverted to prior model/i);
      expect(res2.error).toMatch(/rollback/i);
    }
    expect(h2.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);
  });

  it("rolls back tea-team-selection, UI badge, and disk transcript when entry_appended subscriber throws AFTER team entry persisted", async () => {
    const { repo, sessionDir, env } = setupTeamEnv();
    let throwTeamSubscriberOnce = true;
    const h = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir,
      models: [OPUS, GPT5],
      initialModel: OPUS,
      initialEffort: "medium",
      onEntryAppended: (entry) => {
        if (entry.customType === TEAM_SESSION_ENTRY_TYPE && throwTeamSubscriberOnce) {
          throwTeamSubscriberOnce = false;
          throw new Error("entry_appended subscriber crash on team");
        }
      },
    });
    h.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });
    h.sm.appendCustomEntry(ADVISOR_OVERRIDE_ENTRY_TYPE, { enabled: true, model: "openai/gpt-5.4", effort: "high" });
    h.statuses.set(TEAM_STATUS_KEY, "team: alpha");

    const res = await switchSessionToTeamProfile({ pi: h.pi, ctx: h.ctx, env, teamId: "beta" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/entry_appended subscriber crash on team.*reverted/i);
    expect(h.getModel()).toBe(OPUS);
    expect(h.getEffort()).toBe("medium");
    expect(readSessionTeamSelection(h.ctx)?.teamId).toBe("alpha");
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: alpha");
    expect(readSessionAdvisorOverride(h.ctx)).toEqual({ enabled: true, model: "openai/gpt-5.4", effort: "high" });
    expect(h.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    // Reopen persisted session from disk -> team, model, thinking level, and advisor override are all intact
    const disk = h.reopenFromDisk();
    expect(disk.ctxData.model).toEqual({ provider: "anthropic", modelId: "claude-opus-4-5" });
    expect(disk.ctxData.thinkingLevel).toBe("medium");
    expect(readSessionTeamSelection(disk.reopenedCtx)?.teamId).toBe("alpha");
    expect(readSessionAdvisorOverride(disk.reopenedCtx)).toEqual({
      enabled: true,
      model: "openai/gpt-5.4",
      effort: "high",
    });
  });

  it("restores original advisor model & effort in memory and on disk when entry_appended subscriber throws AFTER advisor override persisted", async () => {
    const { repo, sessionDir, env } = setupTeamEnv();
    let throwAdvisorSubscriberOnce = true;
    const h = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir,
      models: [OPUS, GPT5],
      initialModel: OPUS,
      initialEffort: "medium",
      onEntryAppended: (entry) => {
        if (entry.customType === ADVISOR_OVERRIDE_ENTRY_TYPE && throwAdvisorSubscriberOnce) {
          throwAdvisorSubscriberOnce = false;
          throw new Error("entry_appended subscriber crash on advisor");
        }
      },
    });
    h.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });
    h.sm.appendCustomEntry(ADVISOR_OVERRIDE_ENTRY_TYPE, { enabled: true, model: "openai/gpt-5.4", effort: "high" });
    h.statuses.set(TEAM_STATUS_KEY, "team: alpha");

    const res = await switchSessionToTeamProfile({ pi: h.pi, ctx: h.ctx, env, teamId: "beta" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/entry_appended subscriber crash on advisor.*reverted/i);
    expect(h.getModel()).toBe(OPUS);
    expect(h.getEffort()).toBe("medium");
    expect(readSessionTeamSelection(h.ctx)?.teamId).toBe("alpha");
    expect(h.statuses.get(TEAM_STATUS_KEY)).toBe("team: alpha");
    expect(readSessionAdvisorOverride(h.ctx)).toEqual({ enabled: true, model: "openai/gpt-5.4", effort: "high" });
    expect(h.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    // Reopen persisted session from disk -> original advisor model AND effort MUST survive!
    const disk = h.reopenFromDisk();
    expect(disk.ctxData.model).toEqual({ provider: "anthropic", modelId: "claude-opus-4-5" });
    expect(disk.ctxData.thinkingLevel).toBe("medium");
    expect(readSessionTeamSelection(disk.reopenedCtx)?.teamId).toBe("alpha");
    expect(readSessionAdvisorOverride(disk.reopenedCtx)).toEqual({
      enabled: true,
      model: "openai/gpt-5.4",
      effort: "high",
    });
  });

  it("rolls back plan deferredLeaderSwitch persisted before subscriber throw and verifies readback mismatch fails loud without claiming rollback succeeded", async () => {
    const { repo, sessionDir, env } = setupTeamEnv();

    // Plan entry written to disk, then entry_appended throws -> plan state & team selection rolled back on disk
    let throwPlanOnce = true;
    const planId = createPlanId();
    const hPlan = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir,
      models: [OPUS, GPT5, CODEX],
      initialModel: CODEX,
      initialEffort: "low",
      onEntryAppended: (entry) => {
        if (entry.customType === PLAN_STATE_ENTRY_TYPE && throwPlanOnce) {
          throwPlanOnce = false;
          throw new Error("entry_appended subscriber crash on plan");
        }
      },
    });
    hPlan.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });
    hPlan.sm.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
      phase: "executing",
      planId,
      revision: 1,
      switchedToWorker: true,
      previousMainModel: { provider: "anthropic", id: "claude-opus-4-5", thinkingLevel: "medium" },
    });

    const planRes = await switchSessionToTeamProfile({ pi: hPlan.pi, ctx: hPlan.ctx, env, teamId: "beta" });
    expect(planRes.ok).toBe(false);
    if (!planRes.ok) expect(planRes.error).toMatch(/entry_appended subscriber crash on plan.*reverted/i);
    expect(readSessionTeamSelection(hPlan.ctx)?.teamId).toBe("alpha");
    expect(readSessionPlanState(hPlan.ctx).deferredLeaderSwitch).toBeUndefined();
    const diskPlan = hPlan.reopenFromDisk();
    expect(readSessionTeamSelection(diskPlan.reopenedCtx)?.teamId).toBe("alpha");
    expect(readSessionPlanState(diskPlan.reopenedCtx).deferredLeaderSwitch).toBeUndefined();

    // Readback guard: rollback setModel returns true silently WITHOUT restoring ctx.model -> MUST NOT claim reverted!
    let setCalls = 0;
    const hReadback = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir: makeTempDir("tea-v0303-p1-sess3-"),
      models: [OPUS, GPT5],
      initialModel: OPUS,
      initialEffort: "medium",
      customSetModel: async (m, st) => {
        setCalls += 1;
        if (setCalls === 1) {
          st.model = m as MockModel;
          return true;
        }
        // Silently returns true on rollback WITHOUT reverting st.model!
        return true;
      },
      onEntryAppended: (entry) => {
        if (entry.customType === TEAM_SESSION_ENTRY_TYPE) throw new Error("team-write-boom");
      },
    });
    hReadback.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });
    const rbRes = await switchSessionToTeamProfile({ pi: hReadback.pi, ctx: hReadback.ctx, env, teamId: "beta" });
    expect(rbRes.ok).toBe(false);
    if (!rbRes.ok) {
      expect(rbRes.error).toMatch(/rollback incomplete/i);
      expect(rbRes.error).toMatch(/model/i);
      expect(rbRes.error).toMatch(/openai\/gpt-5\.4/i);
      expect(rbRes.error).not.toMatch(/reverted to previous team/i);
    }
    expect(hReadback.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);
  });

  it("reports both model and thinkingLevel expected/actual mismatches when double-fault rollback leaves both unrecovered", async () => {
    const { repo, sessionDir, env } = setupTeamEnv();

    // Double fault: forward switch mutates model (OPUS -> GPT5) and thinkingLevel (medium -> high),
    // then team entry persistence throws AND rollback fails to restore either model or thinkingLevel.
    let setModelCalls = 0;
    const hBoth = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir,
      models: [OPUS, GPT5],
      initialModel: OPUS,
      initialEffort: "medium",
      customSetModel: async (m, st) => {
        setModelCalls += 1;
        if (setModelCalls === 1) {
          st.model = m as MockModel;
          return true;
        }
        // Rollback setModel fails, leaving both model (GPT5) and thinkingLevel (high) unrecovered.
        throw new Error("EROFS: rollback setModel failed");
      },
      onEntryAppended: (entry) => {
        if (entry.customType === TEAM_SESSION_ENTRY_TYPE) {
          throw new Error("entry_appended subscriber crash after model+effort switch");
        }
      },
    });
    hBoth.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });

    const resBoth = await switchSessionToTeamProfile({ pi: hBoth.pi, ctx: hBoth.ctx, env, teamId: "beta" });
    expect(resBoth.ok).toBe(false);
    if (!resBoth.ok) {
      expect(resBoth.error).toMatch(/rollback incomplete/i);
      expect(resBoth.error).toContain("model (expected anthropic/claude-opus-4-5, actual openai/gpt-5.4)");
      expect(resBoth.error).toContain("thinkingLevel (expected medium, actual high)");
      expect(resBoth.error).not.toMatch(/reverted to previous team/i);
    }
    expect(hBoth.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);

    // Control case: when only model fails to roll back while thinkingLevel matches expected,
    // only model mismatch is reported (no spurious thinkingLevel mismatch).
    let setModelCallsOnlyModel = 0;
    const hModelOnly = createRealSessionManagerHarness({
      cwd: repo,
      sessionDir: makeTempDir("tea-v0303-p1-sess4-"),
      models: [OPUS, GPT5],
      initialModel: OPUS,
      initialEffort: "high",
      customSetModel: async (m, st) => {
        setModelCallsOnlyModel += 1;
        if (setModelCallsOnlyModel === 1) {
          st.model = m as MockModel;
          return true;
        }
        throw new Error("EROFS: rollback setModel failed");
      },
      onEntryAppended: (entry) => {
        if (entry.customType === TEAM_SESSION_ENTRY_TYPE) {
          throw new Error("entry_appended subscriber crash");
        }
      },
    });
    hModelOnly.sm.appendCustomEntry(TEAM_SESSION_ENTRY_TYPE, { teamId: "alpha" });

    const resModelOnly = await switchSessionToTeamProfile({ pi: hModelOnly.pi, ctx: hModelOnly.ctx, env, teamId: "beta" });
    expect(resModelOnly.ok).toBe(false);
    if (!resModelOnly.ok) {
      expect(resModelOnly.error).toMatch(/rollback incomplete/i);
      expect(resModelOnly.error).toContain("model (expected anthropic/claude-opus-4-5, actual openai/gpt-5.4)");
      expect(resModelOnly.error).not.toContain("thinkingLevel (expected");
    }
    expect(hModelOnly.events.some((e) => e.name === TEAM_SESSION_CHANGED_EVENT)).toBe(false);
  });
});

describe("P2: Subagent spill path recognition (consecutive spaces, parentheses, known artifacts) and TUI detail cache refresh", () => {
  it("handles TMPDIR with consecutive spaces ('temp  files') and parentheses ('temp (copy)') consistently across CLI, TUI, completions, and persisted reload", () => {
    const teaHome = makeTempDir("tea-v0303-p2-home-");
    const repo = makeTempDir("tea-v0303-p2-repo-");
    const tmpBase = makeTempDir("tea-v0303-p2-files-");

    const doubleSpaceDir = join(tmpBase, "temp  files", "tea-subagent-dblsp1");
    const parenDir = join(tmpBase, "temp (copy)", "tea-subagent-paren1");
    const specialKnownDir = join(tmpBase, "dir [v1], (copy)", "tea-subagent-known1");
    mkdirSync(doubleSpaceDir, { recursive: true });
    mkdirSync(parenDir, { recursive: true });
    mkdirSync(specialKnownDir, { recursive: true });

    const doubleSpacePath = join(doubleSpaceDir, "output.log");
    const parenPath = join(parenDir, "output.log");
    const specialKnownPath = join(specialKnownDir, "output.log");
    writeFileSync(doubleSpacePath, "double space content", "utf8");
    writeFileSync(parenPath, "paren dir content", "utf8");
    writeFileSync(specialKnownPath, "known artifact special chars", "utf8");

    // 1. Live files under `temp  files` and `temp (copy)` MUST NOT be falsely marked expired (with or without knownArtifacts)
    const inlineBoth = `路径：${doubleSpacePath}。另见 (${parenPath})，以及 full output saved to ${parenPath}`;
    expect(extractSubagentArtifactRefs(inlineBoth).map((a) => a.path)).toEqual([doubleSpacePath, parenPath]);
    expect(rewriteExpiredSpillPathsInText(inlineBoth)).toBe(inlineBoth);

    // 2. Known artifact priority handles arbitrary special characters (`[v1], (copy)`) without emitting phantom truncated refs
    const specialArtifacts = [{ kind: "spill" as const, path: specialKnownPath, label: "spilled output" }];
    const specialSummary = `Result saved at ${specialKnownPath} — keep body`;
    expect(extractSubagentArtifactRefs(specialSummary, specialArtifacts).map((a) => a.path)).toEqual([specialKnownPath]);
    expect(rewriteExpiredSpillPathsInText(specialSummary, undefined, specialArtifacts)).toBe(specialSummary);

    // Record in persistent history store (one with explicit artifacts, one inline-only)
    const persistence = new SubagentPersistenceStore(teaHome);
    const store = new SubagentRunHistoryStore({ persistence });
    const entryDouble = store.record(
      {
        role: "research",
        capability: "readonly",
        cwd: repo,
        prompt: "inspect double space",
        status: "completed",
        summary: `路径：${doubleSpacePath}。正文一保留。`,
        turnsUsed: 1,
        durationMs: 12,
        toolCalls: 1,
        usage: { input: 5, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 },
        steps: [],
        mutated: false,
        completedAt: Date.now(),
        messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "a" }] }],
      },
      { artifacts: [{ kind: "spill", path: doubleSpacePath, label: "spilled output" }] },
    );
    const entryParen = store.record({
      role: "research",
      capability: "readonly",
      cwd: repo,
      prompt: "inspect paren",
      status: "completed",
      summary: `路径：${parenPath}。正文二保留。`,
      turnsUsed: 1,
      durationMs: 15,
      toolCalls: 1,
      usage: { input: 5, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [],
      mutated: false,
      completedAt: Date.now(),
      messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "a" }] }],
    });

    // While parenPath is LIVE, every surface preserves it verbatim (NOT falsely marked expired!)
    const parenDetailLive = formatHistoryEntryDetail(store.getWithPersisted(entryParen.id)!);
    expect(parenDetailLive).toContain(parenPath);
    expect(parenDetailLive).not.toMatch(/expired/i);

    // Delete doubleSpacePath and specialKnownPath; keep parenPath live
    unlinkSync(doubleSpacePath);
    unlinkSync(specialKnownPath);
    expect(existsSync(doubleSpacePath)).toBe(false);
    expect(existsSync(parenPath)).toBe(true);

    // Inline rewrite without knownArtifacts also handles `temp  files` expired & `temp (copy)` live cleanly
    const rewrittenInline = rewriteExpiredSpillPathsInText(inlineBoth);
    expect(rewrittenInline).not.toContain(doubleSpacePath);
    expect(rewrittenInline).toContain("路径：[expired temporary output file]。");
    expect(rewrittenInline).toContain(`(${parenPath})`);

    // Known artifact priority rewrites deleted specialKnownPath completely
    expect(rewriteExpiredSpillPathsInText(specialSummary, undefined, specialArtifacts)).toBe(
      "Result saved at [expired temporary output file] — keep body",
    );

    // Reloaded persisted history, CLI list, completions, TUI list/detail, and duplicate dispatch ALL agree
    const reloaded = new SubagentRunHistoryStore({ persistence: new SubagentPersistenceStore(teaHome) });
    const reloadedDouble = reloaded.getWithPersisted(entryDouble.id)!;
    const reloadedParen = reloaded.getWithPersisted(entryParen.id)!;

    expect(formatHistoryEntryDetail(reloadedDouble)).not.toContain(doubleSpacePath);
    expect(formatHistoryEntryDetail(reloadedDouble)).toContain("路径：[expired temporary output file]。正文一保留。");
    expect(formatHistorySummaryLine(reloadedDouble)).not.toContain("temp  files");
    expect(formatHistorySummaryLine(reloadedDouble)).toContain("[expired temporary output file]");
    expect(formatHistoryEntryDetail(reloadedParen)).toContain(parenPath);
    expect(formatHistoryEntryDetail(reloadedParen)).not.toMatch(/expired/i);
    expect(formatDuplicateDispatchMessage(persistence.getRecord(entryDouble.id)!, "tc-1")).not.toContain(doubleSpacePath);

    const completions = getSubagentArgumentCompletions(
      "history ",
      { roles: [], models: [] },
      { listHistory: () => reloaded.listWithPersisted(repo) },
    );
    const doubleComp = completions?.find((c) => c.value === `history ${entryDouble.id}`);
    expect(doubleComp?.description).not.toContain("temp  files");
    expect(doubleComp?.description).toContain("[expired");

    // Now delete parenPath too -> inline rewrite without knownArtifacts MUST replace it completely without leaking `temp (copy)`
    unlinkSync(parenPath);
    expect(rewriteExpiredSpillPathsInText(`(see ${parenPath})`)).toBe("(see [expired temporary output file])");
    expect(rewriteExpiredSpillPathsInText(`路径：${parenPath}。`)).toBe("路径：[expired temporary output file]。");
    // Unrelated prose, URLs, and unrooted mentions remain untouched
    expect(rewriteExpiredSpillPathsInText("Step 1)/etc/hosts and https://example.com/tea-subagent-u/output.log")).toBe(
      "Step 1)/etc/hosts and https://example.com/tea-subagent-u/output.log",
    );
    expect(rewriteExpiredSpillPathsInText("Checked /etc/hosts. Missing dir/tea-subagent-rel1/output.log")).toBe(
      "Checked /etc/hosts. Missing dir/tea-subagent-rel1/output.log",
    );
  });

  it("invalidates TUI detail cache when leaving detail ('b' or Esc) and re-entering via Enter after output.log is deleted", () => {
    const tmpBase = makeTempDir("tea-v0303-p2-tui-");
    const spillDir = join(tmpBase, "temp  files", "tea-subagent-tui1");
    mkdirSync(spillDir, { recursive: true });
    const spillPath = join(spillDir, "output.log");
    writeFileSync(spillPath, "live log content", "utf8");

    const store = new SubagentRunHistoryStore();
    const entry = store.record(
      {
        role: "research",
        capability: "readonly",
        cwd: tmpBase,
        prompt: "check tui cache",
        status: "completed",
        summary: `路径：${spillPath}。摘要正文保留。`,
        turnsUsed: 1,
        durationMs: 20,
        toolCalls: 1,
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 },
        steps: [],
        mutated: false,
        completedAt: Date.now(),
        messages: [],
      },
      { artifacts: [{ kind: "spill", path: spillPath, label: "spilled output" }] },
    );

    const dashState = new SubagentDashboardState({
      running: [],
      history: store.list(),
      agents: [],
      settings: { defaultModelLabel: "m", defaultEffortLabel: "e", defaultTimeoutSec: 60, sessionOverrideCount: 0 },
    });

    // 1. Open detail while output.log is LIVE -> detail shows live path
    expect(dashState.openRunDetailAt(0)).toBe(true);
    const detailWhileLive = renderSubagentDashboard(dashState, 160, PLAIN_THEME, () => Date.now(), { terminalRows: 60 })
      .map(stripAnsi)
      .join("\n")
      .replace(/\n\s*/g, "");
    expect(detailWhileLive).toContain(spillPath);
    expect(detailWhileLive).not.toMatch(/expired/i);

    // 2. Delete output.log while detail is open, press 'b' to return to list -> list shows expired
    unlinkSync(spillPath);
    expect(existsSync(spillPath)).toBe(false);
    dashState.handleInput("b");
    expect(dashState.snapshot.view).toBe("list");
    const listAfterDelete = renderSubagentDashboard(dashState, 160, PLAIN_THEME).map(stripAnsi).join("\n");
    expect(listAfterDelete).not.toContain(spillPath);
    expect(listAfterDelete).toContain("[expired");

    // 3. Press Enter to re-enter detail -> detail MUST NOT show stale cached path!
    dashState.handleInput("\r");
    expect(dashState.snapshot.view).toBe("detail");
    expect(dashState.snapshot.selectedRun?.item.id).toBe(entry.id);
    const detailAfterReenter = renderSubagentDashboard(dashState, 160, PLAIN_THEME, () => Date.now(), { terminalRows: 60 })
      .map(stripAnsi)
      .join("\n")
      .replace(/\n\s*/g, "");
    expect(detailAfterReenter).not.toContain(spillPath);
    expect(detailAfterReenter).not.toContain("temp  files");
    expect(detailAfterReenter).toContain("[expired temporary output file]");
    expect(detailAfterReenter).toContain("spilled output expired");
    expect(detailAfterReenter).toContain("摘要正文保留。");
  });

  it("preserves consecutive spaces verbatim in CLI and TUI [spill] artifact lines so rendered paths remain accessible while still stripping control characters", () => {
    const teaHome = makeTempDir("tea-v0303-p2-verbatim-home-");
    const tmpBase = makeTempDir("tea-v0303-p2-verbatim-");
    const spillDir = join(tmpBase, "temp  files", "tea-subagent-verbatim1");
    mkdirSync(spillDir, { recursive: true });
    const spillPath = join(spillDir, "output.log");
    writeFileSync(spillPath, "verbatim path content", "utf8");

    // 1. Direct formatter preserves consecutive spaces verbatim and still strips ANSI/control chars
    expect(formatSubagentArtifactLine({ kind: "spill", path: spillPath, label: "spilled output" })).toBe(
      `[spill] ${spillPath}`,
    );
    expect(
      formatSubagentArtifactLine(
        { kind: "spill", path: "/tmp/temp  \x1b[31mfiles\u0007/output.log", label: "spilled output" },
        () => true,
      ),
    ).toBe("[spill] /tmp/temp  files/output.log");

    // 2. CLI & TUI (both live and after persisted reload) render verbatim accessible path on [spill] line
    const persistence = new SubagentPersistenceStore(teaHome);
    const store = new SubagentRunHistoryStore({ persistence });
    const entry = store.record(
      {
        role: "research",
        capability: "readonly",
        cwd: tmpBase,
        prompt: "verify verbatim spill line",
        status: "completed",
        summary: "Summary without embedded path.",
        turnsUsed: 1,
        durationMs: 18,
        toolCalls: 1,
        usage: { input: 5, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 },
        steps: [],
        mutated: false,
        completedAt: Date.now(),
        messages: [],
      },
      { artifacts: [{ kind: "spill", path: spillPath, label: "spilled output" }] },
    );

    const reloaded = new SubagentRunHistoryStore({ persistence: new SubagentPersistenceStore(teaHome) });
    const reloadedEntry = reloaded.getWithPersisted(entry.id)!;

    // CLI detail [spill] line
    const cliDetail = formatHistoryEntryDetail(reloadedEntry);
    const cliSpillLine = cliDetail.split("\n").find((line) => line.includes("[spill] "));
    expect(cliSpillLine).toBeDefined();
    const cliRenderedPath = cliSpillLine!.split("[spill] ")[1]!;
    expect(cliRenderedPath).toBe(spillPath);
    expect(cliRenderedPath).toContain("temp  files");
    expect(existsSync(cliRenderedPath)).toBe(true);

    // TUI detail [spill] line (wide enough to stay single-line across macOS/Linux TMPDIR lengths)
    const dashState = new SubagentDashboardState({
      running: [],
      history: reloaded.listWithPersisted(tmpBase),
      agents: [],
      settings: { defaultModelLabel: "m", defaultEffortLabel: "e", defaultTimeoutSec: 60, sessionOverrideCount: 0 },
    });
    expect(dashState.openRunDetailAt(0)).toBe(true);
    const renderWidth = Math.max(240, spillPath.length + 32);
    const tuiLines = renderSubagentDashboard(dashState, renderWidth, PLAIN_THEME, () => Date.now(), {
      terminalRows: 60,
    }).map(stripAnsi);
    const tuiSpillLine = tuiLines.find((line) => line.includes("[spill] "));
    expect(tuiSpillLine).toBeDefined();
    const tuiRenderedPath = tuiSpillLine!.split("[spill] ")[1]!.trimEnd();
    expect(tuiRenderedPath).toBe(spillPath);
    expect(tuiRenderedPath).toBe(cliRenderedPath);
    expect(tuiRenderedPath).toContain("temp  files");
    expect(existsSync(tuiRenderedPath)).toBe(true);
  });
});
