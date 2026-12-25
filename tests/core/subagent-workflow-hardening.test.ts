import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { registerSubagentCompactionGuard } from "../../src/core/subagent/subagent-compaction.js";
import { renderSubagentDashboard } from "../../src/core/subagent/panel-render.js";
import { SubagentDashboardState } from "../../src/core/subagent/panel-state.js";
import { validateDelegatedReviewSettlement } from "../../src/core/workflow/review-grading.js";

const PLAIN_THEME = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

describe("subagent-compaction anti-thrash guard", () => {
  it("cancels immediate non-convergent threshold re-compaction, ignores manual/overflow, and respects PM-469 abort", () => {
    const handlers = new Map<string, Array<(e: unknown) => unknown>>();
    const pi = {
      on: (event: string, fn: (e: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    registerSubagentCompactionGuard(pi as never, { id: "gpt-5", contextWindow: 100_000 });

    const beforeCompact = handlers.get("session_before_compact")?.[0]!;
    const onCompact = handlers.get("session_compact")?.[0]!;
    const onTurnEnd = handlers.get("turn_end")?.[0]!;

    // First threshold compaction succeeds -> enters verify phase
    expect(beforeCompact({ reason: "threshold", preparation: { tokensBefore: 85_000 } })).toBeUndefined();
    onCompact({ reason: "threshold", compactionEntry: { id: "c1" } });

    // PM-469: aborted signal cancels without tripping state
    const ac = new AbortController();
    ac.abort();
    expect(beforeCompact({ reason: "threshold", signal: ac.signal, preparation: { tokensBefore: 86_000 } })).toEqual({ cancel: true });

    // Non-convergent threshold re-trigger trips anti-thrash -> cancel
    expect(beforeCompact({ reason: "threshold", preparation: { tokensBefore: 86_000 } })).toEqual({ cancel: true });

    // Overflow and manual compactions are NEVER cancelled
    expect(beforeCompact({ reason: "overflow", preparation: { tokensBefore: 98_000 } })).toBeUndefined();
    expect(beforeCompact({ reason: "manual", preparation: { tokensBefore: 86_000 } })).toBeUndefined();

    // Answered turn below threshold resets state to idle
    onTurnEnd({
      message: {
        role: "assistant",
        stopReason: "stop",
        usage: { input: 20_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 20_500 },
      },
    });
    expect(beforeCompact({ reason: "threshold", preparation: { tokensBefore: 86_000 } })).toBeUndefined();
  });
});

describe("subagent dashboard lastActivityAt idle badge", () => {
  it("renders idle duration when a running subagent has been silent for >= 30s", () => {
    const now = 1_700_000_000_000;
    const state = new SubagentDashboardState({
      running: [
        {
          id: "sa-1",
          role: "code-reviewer",
          capability: "readonly-shell",
          prompt: "review code",
          startedAt: now - 120_000,
          lastActivityAt: now - 45_000,
          turn: 2,
          toolCalls: 4,
          detail: "running...",
        },
      ],
      history: [],
      agents: [],
      settings: {
        defaultModelLabel: "gpt-5",
        defaultEffortLabel: "medium",
        sessionOverrideCount: 0,
        defaultTimeoutSec: 86_400,
      },
    });
    const rendered = renderSubagentDashboard(state, 100, PLAIN_THEME as never, () => now);
    expect(rendered.join("\n")).toContain("idle 45.0s");
  });
});

describe("guardrails config layers for new hardening switches", () => {
  it("merges Layer 2-3 hardening switches with clamping and strips Layer 4 guardrails", () => {
    const teaHome = mkdtempSync(join(tmpdir(), "tea-cfg-hard-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "tea-cfg-hard-repo-"));
    try {
      writeFileSync(
        join(teaHome, "tea.config.json"),
        JSON.stringify({
          guardrails: {
            toolCallRepair: false,
            deferredToolAutoActivate: false,
            toolOutputCapBytes: 32_768,
            streamInactivityWatchdog: { enabled: true, idleMs: 60_000, reasoningIdleMs: 240_000 },
            cacheControlFallback: false,
            rtkBridge: true,
          },
        }),
      );
      mkdirSync(join(cwd, ".tea"), { recursive: true });
      writeFileSync(
        join(cwd, ".tea", "config.json"),
        JSON.stringify({
          guardrails: {
            toolCallRepair: true,
            rtkBridge: false,
          },
        }),
      );
      const res = resolveEffectiveConfig(teaHome, cwd, {});
      expect(res.effective.guardrails.toolCallRepair).toBe(false);
      expect(res.effective.guardrails.deferredToolAutoActivate).toBe(false);
      expect(res.effective.guardrails.toolOutputCapBytes).toBe(32_768);
      expect(res.effective.guardrails.streamInactivityWatchdog).toEqual({
        enabled: true,
        idleMs: 60_000,
        reasoningIdleMs: 240_000,
      });
      expect(res.effective.guardrails.cacheControlFallback).toBe(false);
      expect(res.effective.guardrails.rtkBridge).toBe(true);
      expect(res.warnings.some((w) => w.includes('disallowed project config top-level key "guardrails"'))).toBe(true);
    } finally {
      rmSync(teaHome, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("workflow delegated review settlement grading", () => {
  it("blocks pass settlement on abnormal delegated status, nonzero blockers, or failed/duplicate criteria", () => {
    expect(
      validateDelegatedReviewSettlement({
        attemptId: "att-1",
        lastDelegatedStatus: "timeout",
        outcome: "ok",
        facts: { verdict: "pass", blockers: 0 },
      }).ok,
    ).toBe(false);

    expect(
      validateDelegatedReviewSettlement({
        attemptId: "att-1",
        lastDelegatedStatus: "completed",
        outcome: "ok",
        facts: { verdict: "pass", blockers: 2 },
      }).ok,
    ).toBe(false);

    expect(
      validateDelegatedReviewSettlement({
        attemptId: "att-1",
        lastDelegatedStatus: "completed",
        outcome: "ok",
        facts: {
          verdict: "pass",
          blockers: 0,
          criteria: [
            { id: "security", passed: true, score: 8, threshold: 9 },
          ],
        },
      }).ok,
    ).toBe(false);

    expect(
      validateDelegatedReviewSettlement({
        attemptId: "att-1",
        lastDelegatedStatus: "completed",
        outcome: "ok",
        facts: {
          verdict: "pass",
          blockers: 0,
          criteria: [
            { id: "c1", passed: true },
            { id: "c1", passed: true },
          ],
        },
      }).ok,
    ).toBe(false);

    expect(
      validateDelegatedReviewSettlement({
        attemptId: "att-1",
        lastDelegatedStatus: "completed",
        outcome: "ok",
        facts: {
          verdict: "pass",
          blockers: 0,
          criteria: [
            { id: "security", passed: true, score: 10, threshold: 9 },
            { id: "tests", passed: true },
          ],
        },
      }).ok,
    ).toBe(true);
  });
});
