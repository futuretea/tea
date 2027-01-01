import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeRouteSessionStats, formatRouteStatusText } from "../../src/core/config/routing/stats.js";
import type { RouteDefinitionConfig } from "../../src/core/config/routing/config.js";
import { readActiveShakeDeltas } from "../../src/core/guard/shake/project.js";
import * as shakeScan from "../../src/core/guard/shake/scan.js";
import { COLLAPSED_EXCHANGE_STUB_TOKENS, DEFAULT_AUTO_SHAKE_CONFIG } from "../../src/core/guard/shake/types.js";
import { runParallelReadonlySubagents } from "../../src/core/subagent-parallel.js";
import type { SubagentRequest, SubagentResult } from "../../src/core/subagent-policy.js";
import { computeParallelCacheGroupKey } from "../../src/core/subagent/parallel-scheduler.js";
import { MAX_SUBAGENT_HISTORY_ENTRIES, SubagentRunHistoryStore } from "../../src/core/subagent/run-history.js";
import { ContextViewerPanelState } from "../../src/core/tui/context/panel-state.js";
import { analyzeSessionUsage } from "../../src/core/tui/context/usage-analytics.js";
import { renderUsageTabView } from "../../src/core/tui/context/usage-render.js";
import { extractSessionUsageTotals } from "../../src/core/tui/footer/usage-accumulator.js";
import { registerCompactionCacheExtension } from "../../src/extensions/session/compaction-cache-ext.js";
import { maybeRunColdResumeAutoShake, maybeRunThresholdTier1Shake } from "../../src/extensions/session/shake/auto-tier.js";
import { commitSessionShakePreview, previewSessionShake } from "../../src/extensions/session/shake/executor.js";
import { registerWireSnapshotHub } from "../../src/extensions/session/wire-snapshot-hub.js";
import { persistRunHistory, resolveResumeTarget } from "../../src/extensions/subagent/subagent-ui.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P0 #1: subagent history & resume", () => {
  it("keeps all 13 and 50 batch runs resumable while capping UI recent list to 12 and never reusing runIds after clear()", () => {
    const store = new SubagentRunHistoryStore();
    const cwd = "/repo";
    const mkResult = (i: number): SubagentResult => ({
      status: "completed",
      summary: `result-${i}`,
      turnsUsed: 1,
      durationMs: 10,
      toolsAllowed: ["read"],
      capability: "readonly",
      agent: "research",
      loadedSkills: [],
      mutated: false,
      messages: [
        { role: "user", content: `task-${i}` },
        { role: "assistant", content: [{ type: "text", text: `result-${i}` }], stopReason: "stop" },
      ],
    });

    // 13-task batch
    const ids13: string[] = [];
    for (let i = 0; i < 13; i += 1) {
      const saved = persistRunHistory(store, mkResult(i), { prompt: `task-${i}`, cwd });
      expect(saved.runId).toBeTruthy();
      ids13.push(saved.runId!);
    }
    expect(store.list()).toHaveLength(MAX_SUBAGENT_HISTORY_ENTRIES);
    const resumable13 = ids13.filter((id) => resolveResumeTarget(id, "research", cwd, store).ok);
    expect(resumable13).toHaveLength(13);

    // 50-task batch
    const ids50: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const saved = persistRunHistory(store, mkResult(100 + i), { prompt: `batch50-${i}`, cwd });
      expect(saved.runId).toBeTruthy();
      ids50.push(saved.runId!);
    }
    expect(store.list()).toHaveLength(MAX_SUBAGENT_HISTORY_ENTRIES);
    const resumable50 = ids50.filter((id) => resolveResumeTarget(id, "research", cwd, store).ok);
    expect(resumable50).toHaveLength(50);

    // clear() must not reuse previously issued runIds
    const beforeClearIds = new Set([...ids13, ...ids50]);
    store.clear();
    expect(store.list()).toHaveLength(0);
    const afterClear = persistRunHistory(store, mkResult(999), { prompt: "after-clear", cwd });
    expect(afterClear.runId).toBeTruthy();
    expect(beforeClearIds.has(afterClear.runId!)).toBe(false);
  });

  it("protects every valid run in a returning batch beyond maxResumableEntries, enforces LRU+TTL expiry, and keeps empty runs out of resumable capacity", () => {
    let nowMs = 1_700_000_000_000;
    const store = new SubagentRunHistoryStore({
      maxRecentEntries: 4,
      maxResumableEntries: 6,
      resumableTtlMs: 60_000,
      now: () => nowMs,
    });
    const cwd = "/repo";
    const mkResult = (i: number, withMessages = true): SubagentResult => ({
      status: "completed",
      summary: `sum-${i}`,
      turnsUsed: 1,
      durationMs: 10,
      toolsAllowed: ["read"],
      capability: "readonly",
      agent: "research",
      loadedSkills: [],
      mutated: false,
      ...(withMessages
        ? {
            messages: [
              { role: "user", content: `task-${i}` },
              { role: "assistant", content: [{ type: "text", text: `ans-${i}` }], stopReason: "stop" },
            ],
          }
        : {}),
    });

    // Oversized returning batch (10 valid tasks > maxResumableEntries 6): all 10 must stay resumable
    const batchId = store.beginBatch();
    const batchIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const saved = persistRunHistory(store, mkResult(i), { prompt: `b-${i}`, cwd, batchId });
      batchIds.push(saved.runId!);
    }
    expect(store.list()).toHaveLength(4);
    expect(store.resumableCount).toBe(10);
    expect(batchIds.every((id) => resolveResumeTarget(id, "research", cwd, store).ok)).toBe(true);

    // Non-resumable empty runs appear in UI recent list but never evict resumable entries
    for (let i = 0; i < 5; i += 1) {
      persistRunHistory(store, mkResult(100 + i, false), { prompt: `empty-${i}`, cwd });
    }
    expect(store.resumableCount).toBe(10);

    // Resuming the oldest batch run refreshes its LRU & promotes it back into UI recent entries
    // without prematurely evicting siblings of the same returning batch.
    const oldestId = batchIds[0]!;
    nowMs += 10_000;
    const updated = persistRunHistory(store, mkResult(999), {
      prompt: "follow-up",
      cwd,
      resumedId: oldestId,
    });
    expect(updated.runId).toBe(oldestId);
    expect(store.list().some((e) => e.id === oldestId)).toBe(true);
    expect(store.resumableCount).toBe(10);
    expect(batchIds.every((id) => resolveResumeTarget(id, "research", cwd, store).ok)).toBe(true);

    // Recording a subsequent single run evicts older-batch LRU entries down to capacity (6), keeping oldestId alive
    const later = persistRunHistory(store, mkResult(200), { prompt: "later", cwd });
    expect(store.resumableCount).toBe(6);
    expect(resolveResumeTarget(oldestId, "research", cwd, store).ok).toBe(true);
    expect(resolveResumeTarget(later.runId!, "research", cwd, store).ok).toBe(true);
    expect(resolveResumeTarget(batchIds[1]!, "research", cwd, store).ok).toBe(false);

    // Advancing past TTL expires remaining runs with explicit expired diagnostics
    nowMs += 65_000;
    const expiredLookup = resolveResumeTarget(oldestId, "research", cwd, store);
    expect(expiredLookup.ok).toBe(false);
    if (!expiredLookup.ok) {
      expect(expiredLookup.error).toMatch(/expired/i);
    }
    expect(store.pruneExpired()).toBeGreaterThanOrEqual(0);
    expect(store.resumableCount).toBe(0);
  });
});

describe("P0 #2: parallel cache warmup grouping", () => {
  it("does not block B/B tasks behind a slow A task on another model, while B2 waits for B1 first output", async () => {
    const modelA = { provider: "anthropic", id: "model-a", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
    const modelB = { provider: "openai", id: "model-b", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
    const startTimes: Record<string, number> = {};
    const t0 = Date.now();

    const makeOk = (req: SubagentRequest): SubagentResult => ({
      status: "completed",
      summary: `ok:${req.prompt}`,
      turnsUsed: 1,
      durationMs: 10,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
    });

    const res = await runParallelReadonlySubagents({
      maxConcurrency: 3,
      warmupTimeoutMs: 2_000,
      staggerMs: 0,
      tasks: [
        { id: "A", request: { prompt: "A", cwd: "/tmp", agentDir: "/tmp", model: modelA } },
        { id: "B1", request: { prompt: "B1", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "B2", request: { prompt: "B2", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
      ],
      runner: async (req) => {
        startTimes[req.prompt] = Date.now() - t0;
        if (req.prompt === "A") {
          await new Promise((r) => setTimeout(r, 250));
          req.onActivity?.({ kind: "text_delta", turn: 1, preview: "A out" });
          return makeOk(req);
        }
        if (req.prompt === "B1") {
          await new Promise((r) => setTimeout(r, 60));
          req.onActivity?.({ kind: "text_delta", turn: 1, preview: "B1 out" });
          await new Promise((r) => setTimeout(r, 40));
          return makeOk(req);
        }
        await new Promise((r) => setTimeout(r, 20));
        return makeOk(req);
      },
    });

    expect(res.completed).toBe(3);
    // B1 MUST start immediately alongside A (not blocked by A's 250ms delay)
    expect(startTimes.B1).toBeLessThan(100);
    // B2 MUST wait for B1's first output (~60ms), NOT for A's 250ms delay
    expect(startTimes.B2).toBeGreaterThanOrEqual(45);
    expect(startTimes.B2).toBeLessThan(180);
  });

  it("groups by endpoint, stable prompt prefix, and toolset, and passes through immediately when cache sharing cannot be confirmed", () => {
    const baseModel = { provider: "anthropic", id: "claude-sonnet-4", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
    const baseReq: SubagentRequest = {
      prompt: "task one",
      cwd: "/repo",
      agentDir: "/tea",
      model: baseModel,
      rolePrompt: "You are a researcher.",
      globalRules: [{ path: "/tea/AGENTS.md", content: "Rule A" }],
      thinkingLevel: "medium",
    };

    const kBase = computeParallelCacheGroupKey(baseReq, "readonly");
    expect(kBase).toBeTruthy();
    // Different task prompt shares the exact same prefix cache key
    expect(computeParallelCacheGroupKey({ ...baseReq, prompt: "task two" }, "readonly")).toBe(kBase);
    // Different endpoint/headers -> different group
    expect(
      computeParallelCacheGroupKey({ ...baseReq, model: { ...baseModel, baseUrl: "https://proxy.example.com" } }, "readonly"),
    ).not.toBe(kBase);
    expect(
      computeParallelCacheGroupKey(
        { ...baseReq, model: { ...baseModel, headers: { "x-tenant": "b" } } },
        "readonly",
      ),
    ).not.toBe(kBase);
    // Different stable prompt prefix -> different group
    expect(computeParallelCacheGroupKey({ ...baseReq, rolePrompt: "You are a reviewer." }, "readonly")).not.toBe(kBase);
    expect(computeParallelCacheGroupKey({ ...baseReq, thinkingLevel: "high" }, "readonly")).not.toBe(kBase);
    expect(computeParallelCacheGroupKey({ ...baseReq, cwd: "/other-repo" }, "readonly")).not.toBe(kBase);
    // Different toolset -> different group
    expect(computeParallelCacheGroupKey(baseReq, "readonly-shell")).not.toBe(kBase);
    expect(
      computeParallelCacheGroupKey(
        {
          ...baseReq,
          extraReadonlyTools: [
            { name: "web_search", label: "Web Search", description: "Search", parameters: { type: "object" }, execute: async () => ({ content: [], details: {} }) } as never,
          ],
        },
        "readonly",
      ),
    ).not.toBe(kBase);

    // Unconfirmable cache sharing -> undefined (direct pass-through)
    expect(computeParallelCacheGroupKey({ ...baseReq, model: undefined }, "readonly")).toBeUndefined();
    expect(
      computeParallelCacheGroupKey({ ...baseReq, model: { provider: "tea", id: "auto", api: "pi-virtual" } }, "readonly"),
    ).toBeUndefined();
    expect(
      computeParallelCacheGroupKey({ ...baseReq, virtualModelTarget: { provider: "tea", id: "auto" } as never }, "readonly"),
    ).toBeUndefined();
    expect(computeParallelCacheGroupKey(baseReq, "readonly", { PI_CACHE_RETENTION: "none" })).toBeUndefined();
    expect(
      computeParallelCacheGroupKey(
        { ...baseReq, model: { ...baseModel, compat: { promptCacheKeyMode: "disabled" } } },
        "readonly",
      ),
    ).toBeUndefined();
    expect(
      computeParallelCacheGroupKey({ ...baseReq, extraExtensionFactories: [() => {}] }, "readonly"),
    ).toBeUndefined();
    expect(
      computeParallelCacheGroupKey({ ...baseReq, resumeMessages: [{ role: "user", content: "hi" }] }, "readonly"),
    ).toBeUndefined();
  });

  it("handles leader pre-output failure handover, avoids head-of-line blocking under tight concurrency, and respects timeout/abort/429", async () => {
    const modelB = { provider: "openai", id: "gpt-5", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
    const modelC = { provider: "anthropic", id: "claude-4", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
    const makeOk = (req: SubagentRequest): SubagentResult => ({
      status: "completed",
      summary: `ok:${req.prompt}`,
      turnsUsed: 1,
      durationMs: 10,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
    });

    // 1. Leader failover: B1 fails before any output -> B2 becomes leader -> B3 waits for B2's first output
    const failoverStarts: Record<string, number> = {};
    const tFail = Date.now();
    const failoverRes = await runParallelReadonlySubagents({
      maxConcurrency: 3,
      warmupTimeoutMs: 2_000,
      staggerMs: 0,
      tasks: [
        { id: "B1", request: { prompt: "B1", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "B2", request: { prompt: "B2", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "B3", request: { prompt: "B3", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
      ],
      runner: async (req) => {
        failoverStarts[req.prompt] = Date.now() - tFail;
        if (req.prompt === "B1") {
          await new Promise((r) => setTimeout(r, 30));
          return { ...makeOk(req), status: "error", error: "network disconnect" };
        }
        if (req.prompt === "B2") {
          await new Promise((r) => setTimeout(r, 70));
          req.onActivity?.({ kind: "text_delta", turn: 1, preview: "B2 warmed" });
          await new Promise((r) => setTimeout(r, 20));
          return makeOk(req);
        }
        return makeOk(req);
      },
    });
    expect(failoverRes.completed).toBe(2);
    expect(failoverRes.failed).toBe(1);
    expect(failoverStarts.B2).toBeGreaterThanOrEqual(20);
    // B3 must wait for B2's output (~30 + 70 = 100ms), proving automatic leader failover
    expect(failoverStarts.B3! - failoverStarts.B2!).toBeGreaterThanOrEqual(50);

    // 2. Tight maxConcurrency: 2 with [B1(slow), B2(same group), C(other group)] -> C runs immediately alongside B1
    const holStarts: Record<string, number> = {};
    const tHol = Date.now();
    const holRes = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      warmupTimeoutMs: 2_000,
      staggerMs: 0,
      tasks: [
        { id: "B1", request: { prompt: "B1", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "B2", request: { prompt: "B2", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "C", request: { prompt: "C", cwd: "/tmp", agentDir: "/tmp", model: modelC } },
      ],
      runner: async (req) => {
        holStarts[req.prompt] = Date.now() - tHol;
        if (req.prompt === "B1") {
          await new Promise((r) => setTimeout(r, 120));
          req.onActivity?.({ kind: "text_delta", turn: 1, preview: "B1 out" });
          return makeOk(req);
        }
        await new Promise((r) => setTimeout(r, 10));
        return makeOk(req);
      },
    });
    expect(holRes.completed).toBe(3);
    expect(holStarts.C).toBeLessThan(60);
    expect(holStarts.B2).toBeGreaterThanOrEqual(100);

    // 3. 429 rate-limit on leader requeues cleanly without deadlocking group siblings
    let b1Attempts = 0;
    const rateRes = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      warmupTimeoutMs: 1_500,
      staggerMs: 0,
      retryBaseDelayMs: 20,
      tasks: [
        { id: "B1", request: { prompt: "B1", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "B2", request: { prompt: "B2", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
      ],
      runner: async (req) => {
        if (req.prompt === "B1" && b1Attempts === 0) {
          b1Attempts += 1;
          return { ...makeOk(req), status: "error", error: "HTTP 429 rate limit exceeded" };
        }
        req.onActivity?.({ kind: "text_delta", turn: 1, preview: "ok" });
        return makeOk(req);
      },
    });
    expect(rateRes.completed).toBe(2);

    // 4. Warmup timeout releases waiting sibling when leader stalls past warmupTimeoutMs
    const timeoutStarts: Record<string, number> = {};
    const tTimeout = Date.now();
    const timeoutRes = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      warmupTimeoutMs: 60,
      staggerMs: 0,
      tasks: [
        { id: "B1", request: { prompt: "B1", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "B2", request: { prompt: "B2", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
      ],
      runner: async (req) => {
        timeoutStarts[req.prompt] = Date.now() - tTimeout;
        if (req.prompt === "B1") {
          await new Promise((r) => setTimeout(r, 180));
        }
        return makeOk(req);
      },
    });
    expect(timeoutRes.completed).toBe(2);
    expect(timeoutStarts.B2).toBeGreaterThanOrEqual(45);
    expect(timeoutStarts.B2).toBeLessThan(150);

    // 5. Unconfirmable cache sharing passes through immediately in parallel without gating
    const passthroughStarts: Record<string, number> = {};
    const tPass = Date.now();
    const passthroughRes = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      warmupTimeoutMs: 1_000,
      staggerMs: 0,
      tasks: [
        { id: "U1", request: { prompt: "U1", cwd: "/tmp", agentDir: "/tmp" } },
        { id: "U2", request: { prompt: "U2", cwd: "/tmp", agentDir: "/tmp" } },
      ],
      runner: async (req) => {
        passthroughStarts[req.prompt] = Date.now() - tPass;
        if (req.prompt === "U1") await new Promise((r) => setTimeout(r, 120));
        return makeOk(req);
      },
    });
    expect(passthroughRes.completed).toBe(2);
    expect(passthroughStarts.U2).toBeLessThan(60);

    // 6. Multi-wave batch with non-zero staggerMs bounds stagger strictly to the initial release wave
    const tWave = Date.now();
    const waveRes = await runParallelReadonlySubagents({
      maxConcurrency: 3,
      warmupTimeoutMs: 1_000,
      staggerMs: 60,
      tasks: Array.from({ length: 10 }, (_, idx) => ({
        id: `W${idx}`,
        request: { prompt: `W${idx}`, cwd: "/tmp", agentDir: "/tmp", model: modelB },
      })),
      runner: async (req) => {
        req.onActivity?.({ kind: "text_delta", turn: 1, preview: "warm" });
        await new Promise((r) => setTimeout(r, 10));
        return makeOk(req);
      },
    });
    expect(waveRes.completed).toBe(10);
    // Unbounded per-task stagger would have slept up to 9 * 60 = 540ms+ per wave; bounded initial wave finishes fast.
    expect(Date.now() - tWave).toBeLessThan(350);

    // 7. AbortSignal cancels waiting siblings cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const abortRes = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      warmupTimeoutMs: 2_000,
      staggerMs: 0,
      signal: ac.signal,
      tasks: [
        { id: "B1", request: { prompt: "B1", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
        { id: "B2", request: { prompt: "B2", cwd: "/tmp", agentDir: "/tmp", model: modelB } },
      ],
      runner: async (req) => {
        await new Promise((r) => setTimeout(r, 80));
        return { ...makeOk(req), status: "aborted" };
      },
    });
    expect(abortRes.completed).toBe(0);
    expect(abortRes.results.every((r) => r.result.status === "aborted")).toBe(true);
  });
});

describe("P0 #3: unified cost accounting across /route status, /context, and footer", () => {
  it("reports identical total cost ($0.20175) and separates main ($0.19175), subagent ($0.008), and auxiliary ($0.002)", () => {
    const t0 = 1_700_000_000_000;
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: t0,
          usage: {
            input: 500,
            cacheRead: 0,
            cacheWrite: 19_500,
            output: 400,
            cost: { input: 0.0015, cacheRead: 0, cacheWrite: 0.0731, output: 0.006, total: 0.0806 },
          },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: t0 + 30_000,
          usage: {
            input: 1_000,
            cacheRead: 20_000,
            cacheWrite: 1_000,
            output: 600,
            cost: { input: 0.003, cacheRead: 0.006, cacheWrite: 0.00375, output: 0.009, total: 0.02175 },
          },
        },
      },
      {
        type: "usage",
        kind: "prompt-suggestion",
        provider: "openai",
        model: "gpt-4o-mini",
        usage: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 80, cost: { total: 0.002 } },
      },
      {
        type: "usage",
        kind: "subagent",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        note: "@research run-1",
        usage: { input: 4_000, cacheRead: 2_000, cacheWrite: 0, output: 500, cost: { total: 0.008 } },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: t0 + 12 * 60_000,
          usage: {
            input: 2_000,
            cacheRead: 3_000,
            cacheWrite: 20_000,
            output: 500,
            cost: { input: 0.006, cacheRead: 0.0009, cacheWrite: 0.075, output: 0.0075, total: 0.0894 },
          },
        },
      },
    ];

    const route: RouteDefinitionConfig = {
      id: "auto",
      name: "Auto",
      economy: { model: "anthropic/claude-haiku-4-5", effort: "low" },
      primary: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
      fallback: [],
      primarySkills: [],
      primaryPatterns: [],
    };

    const contextUsage = analyzeSessionUsage(entries);
    const footerUsage = extractSessionUsageTotals(entries);
    const routeStats = computeRouteSessionStats({
      entries: entries as never,
      route,
      getModelCost: () => ({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
    });

    expect(contextUsage.totals.cost).toBeCloseTo(0.20175, 6);
    expect(contextUsage.mainTotals.cost).toBeCloseTo(0.19175, 6);
    expect(contextUsage.subagentTotals.cost).toBeCloseTo(0.008, 6);
    expect(contextUsage.auxiliaryTotals.cost).toBeCloseTo(0.002, 6);

    expect(footerUsage.cost).toBeCloseTo(0.20175, 6);
    expect(footerUsage.mainCost).toBeCloseTo(0.19175, 6);
    expect(footerUsage.subagentCost).toBeCloseTo(0.008, 6);
    expect(footerUsage.auxiliaryCost).toBeCloseTo(0.002, 6);

    expect(routeStats.totalCost).toBeCloseTo(0.20175, 6);
    expect(routeStats.mainCost).toBeCloseTo(0.19175, 6);
    expect(routeStats.subagentCost).toBeCloseTo(0.008, 6);
    expect(routeStats.auxiliaryCost).toBeCloseTo(0.002, 6);

    // UI render surfaces expose the same unified breakdown
    const routeText = formatRouteStatusText(routeStats, route);
    expect(routeText).toContain(`total cost: $${routeStats.totalCost.toFixed(4)}`);
    expect(routeText).toContain(`main: $${routeStats.mainCost.toFixed(4)}`);
    expect(routeText).toContain("subagents: $0.0080");
    expect(routeText).toContain("auxiliary: $0.0020");

    const panelState = new ContextViewerPanelState(
      {
        modelLabel: "anthropic/claude-sonnet-4-6",
        contextWindow: 200_000,
        usedTokens: 25_000,
        estimatedUsedTokens: 25_000,
        usageSource: "provider",
        percent: 12.5,
        remainingTokens: 175_000,
        categories: [],
        sessionUsage: contextUsage,
        toolCount: 0,
        activeToolCount: 0,
      } as never,
      "usage",
    );
    const usageLines = renderUsageTabView(panelState, 100, {
      fg: (_c: string, t: string) => t,
      bold: (t: string) => t,
      dim: (t: string) => t,
    } as never).join("\n");
    expect(usageLines).toContain("$0.202");
    expect(usageLines).toContain("Main $0.192");
    expect(usageLines).toContain("Subagents $0.0080");
    expect(usageLines).toContain("Auxiliary $0.0020");
  });

  it("estimates routing savings strictly from attributable active-route main turns and parses numeric usage.cost consistently", () => {
    const route: RouteDefinitionConfig = {
      id: "auto",
      name: "Auto",
      economy: { model: "anthropic/claude-haiku-4-5", effort: "low" },
      primary: { model: "anthropic/claude-sonnet-4-6", effort: "high" },
      fallback: [],
      primarySkills: [],
      primaryPatterns: [],
    };

    const entries = [
      // Route active
      { type: "model_change", id: "m1", parentId: null, provider: "tea", modelId: "auto" },
      // Attributable economy turn (numeric cost format): 10k input + 1k output -> actual $0.015, primary would be $0.045 -> saves $0.030
      {
        type: "message",
        id: "a1",
        parentId: "m1",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          usage: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 1_000, cost: 0.015 },
        },
      },
      // Unpriced economy turn (no cost field) -> must NOT distort savings
      {
        type: "message",
        id: "a2",
        parentId: "a1",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          usage: { input: 50_000, cacheRead: 0, cacheWrite: 0, output: 2_000 },
        },
      },
      // Subagent & auxiliary sidecars using economy model -> counted in total/subagent/auxiliary cost, NEVER in routing savings
      {
        type: "usage",
        id: "u1",
        parentId: "a2",
        kind: "subagent",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        usage: { input: 20_000, cacheRead: 0, cacheWrite: 0, output: 1_000, cost: { total: 0.01 } },
      },
      {
        type: "usage",
        id: "u2",
        parentId: "u1",
        kind: "prompt-suggestion",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        usage: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 500, cost: 0.005 },
      },
      // User switches away from tea/auto to a standalone physical model
      { type: "model_change", id: "m2", parentId: "u2", provider: "anthropic", modelId: "claude-haiku-4-5" },
      // Post-switch turn on haiku -> counted in mainCost/totalCost, NOT attributed to tea/auto route savings
      {
        type: "message",
        id: "a3",
        parentId: "m2",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          usage: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 1_000, cost: { total: 0.015 } },
        },
      },
    ];

    const ctxUsage = analyzeSessionUsage(entries);
    const footerUsage = extractSessionUsageTotals(entries);
    const stats = computeRouteSessionStats({
      entries: entries as never,
      route,
      getModelCost: (ref) =>
        ref === "anthropic/claude-sonnet-4-6" ? { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } : undefined,
    });

    // Total cost consistent across all 3 surfaces ($0.015 + $0.01 + $0.005 + $0.015 = $0.045)
    expect(ctxUsage.totals.cost).toBeCloseTo(0.045, 6);
    expect(footerUsage.cost).toBeCloseTo(0.045, 6);
    expect(stats.totalCost).toBeCloseTo(0.045, 6);
    expect(stats.mainCost).toBeCloseTo(0.03, 6);
    expect(stats.subagentCost).toBeCloseTo(0.01, 6);
    expect(stats.auxiliaryCost).toBeCloseTo(0.005, 6);

    // Only a1 is attributable (1 turn): actual $0.015, primary-only $0.045, savings $0.030
    expect(stats.attributableTurns).toBe(1);
    expect(stats.attributableCost).toBeCloseTo(0.015, 6);
    expect(stats.estimatedPrimaryOnlyCost).toBeCloseTo(0.045, 6);
    expect(stats.estimatedSavings).toBeCloseTo(0.03, 6);
  });
});

describe("P0 #4: /shake scan counts (0/1/1) and post-archive budget re-check", () => {
  function repeatBlock(prefix: string, chars: number): string {
    const line = `${prefix}: ${"x".repeat(80)}\n`;
    return line.repeat(Math.max(1, Math.ceil(chars / line.length)));
  }

  function buildBloatedBranch(lastAssistantTsMs: number): Array<Record<string, unknown>> {
    const entries: Array<Record<string, unknown>> = [];
    let prev: string | null = null;
    const push = (id: string, message: Record<string, unknown>) => {
      entries.push({ type: "message", id, parentId: prev, timestamp: new Date(lastAssistantTsMs - 60_000).toISOString(), message });
      prev = id;
    };
    push("u0", { role: "user", content: "Analyze codebase" });
    for (let i = 0; i < 6; i += 1) {
      push(`a${i}`, {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4",
        timestamp: lastAssistantTsMs - (10 - i) * 5_000,
        content: [
          { type: "thinking", thinking: repeatBlock(`thought ${i}`, 12_000) },
          { type: "toolCall", id: `tc-${i}`, name: "read", arguments: { path: "src/big.ts" } },
        ],
        usage: { input: 2_000, cacheRead: 20_000, cacheWrite: 0, output: 300 },
      });
      push(`r${i}`, {
        role: "toolResult",
        toolCallId: `tc-${i}`,
        toolName: "read",
        content: [{ type: "text", text: repeatBlock(`file dump ${i}`, 28_000) }],
        isError: false,
      });
    }
    push("u-last", { role: "user", content: "Continue" });
    push("a-last", {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4",
      timestamp: lastAssistantTsMs,
      content: [{ type: "text", text: "Ready to proceed." }],
      usage: { input: 1_000, cacheRead: 50_000, cacheWrite: 0, output: 200 },
    });
    return entries;
  }

  function makeHarness(teaHome: string, repo: string, branchEntries: Array<Record<string, unknown>>, contextWindow = 100_000) {
    const notify = vi.fn();
    const pi = {
      on: () => {},
      events: { on: () => () => {}, emit: () => {} },
      appendEntry: (customType: string, data: unknown) => {
        branchEntries.push({
          type: "custom",
          id: `e-${branchEntries.length + 1}`,
          parentId: (branchEntries.at(-1)?.id as string | undefined) ?? null,
          timestamp: new Date().toISOString(),
          customType,
          data,
        });
      },
      getSettings: () => ({ compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 10_000 } }),
      getThinkingLevel: () => "off",
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      model: { provider: "anthropic", id: "claude-sonnet-4", contextWindow },
      modelRegistry: { find: () => ({ provider: "anthropic", id: "claude-sonnet-4", contextWindow }) },
      sessionManager: {
        getSessionId: () => "sess-shake-p0",
        getBranch: () => branchEntries,
        getEntries: () => branchEntries,
        getLeafId: () => (branchEntries.at(-1)?.id as string | undefined) ?? null,
      },
      getContextUsage: () => ({ tokens: 80_000, contextWindow, percent: 80 }),
      ui: { notify },
    } as unknown as ExtensionContext;

    return { pi, ctx, env: { ...process.env, TEA_HOME: teaHome }, notify };
  }

  it("reduces scanShakeRegions calls to 0 (warm cache), 1 (cold resume), and 1 (threshold tier1)", () => {
    const teaHome = makeTempDir("tea-shake-scans-home-");
    const repo = makeTempDir("tea-shake-scans-repo-");
    const now = Date.now();
    const scanSpy = vi.spyOn(shakeScan, "scanShakeRegions");

    // 1. Warm cache -> 0 scans
    const warmBranch = buildBloatedBranch(now - 20_000);
    const warm = makeHarness(teaHome, repo, warmBranch);
    scanSpy.mockClear();
    const warmRes = maybeRunColdResumeAutoShake({
      pi: warm.pi,
      ctx: warm.ctx,
      env: warm.env,
      enabled: true,
      contextWindow: 100_000,
      nowMs: now,
    });
    expect(warmRes).toBeUndefined();
    expect(scanSpy).toHaveBeenCalledTimes(0);

    // 2. Cold resume -> 1 scan
    const coldBranch = buildBloatedBranch(now - 10 * 60_000);
    const cold = makeHarness(teaHome, repo, coldBranch);
    scanSpy.mockClear();
    const coldRes = maybeRunColdResumeAutoShake({
      pi: cold.pi,
      ctx: cold.ctx,
      env: cold.env,
      enabled: true,
      contextWindow: 100_000,
      nowMs: now,
    });
    expect(coldRes?.applied).toBe(true);
    expect(scanSpy).toHaveBeenCalledTimes(1);

    // 3. Threshold tier1 -> 1 scan
    const threshBranch = buildBloatedBranch(now - 10_000);
    const thresh = makeHarness(teaHome, repo, threshBranch);
    scanSpy.mockClear();
    const threshRes = maybeRunThresholdTier1Shake({
      pi: thresh.pi,
      ctx: thresh.ctx,
      env: thresh.env,
      enabled: true,
      reason: "threshold",
      tokensBefore: 85_000,
      contextWindow: 100_000,
      reserveTokens: 10_000,
      branchEntries: threshBranch,
      nowMs: now,
    });
    expect(threshRes.action).toBe("applied");
    expect(scanSpy).toHaveBeenCalledTimes(1);
  });

  it("re-checks post-archive projected tokens before committing delta and falls through to LLM compaction when safeCeiling is exceeded", async () => {
    const teaHome = makeTempDir("tea-shake-budget-home-very-long-profile-dir-");
    const repo = makeTempDir("tea-shake-budget-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ compactionCache: { preserveActiveWork: false, archiveTranscript: true, autoShake: true } }),
      "utf8",
    );

    const now = Date.now();
    // Build a branch with large tool results (no thinking) so archive references add measurable replacement tokens
    const branch: Array<Record<string, unknown>> = [];
    let prev: string | null = null;
    const push = (id: string, message: Record<string, unknown>) => {
      branch.push({ type: "message", id, parentId: prev, timestamp: new Date(now - 60_000).toISOString(), message });
      prev = id;
    };
    push("u0", { role: "user", content: "Inspect logs" });
    for (let i = 0; i < 8; i += 1) {
      push(`a${i}`, {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4",
        timestamp: now - (12 - i) * 5_000,
        content: [{ type: "toolCall", id: `tc-${i}`, name: "read", arguments: { path: "src/same.ts" } }],
        usage: { input: 2_000, cacheRead: 20_000, cacheWrite: 0, output: 100 },
      });
      push(`r${i}`, {
        role: "toolResult",
        toolCallId: `tc-${i}`,
        toolName: "read",
        content: [{ type: "text", text: repeatBlock(`line ${i}`, 18_000) }],
        isError: false,
      });
    }
    push("u-last", { role: "user", content: "Next" });
    push("a-last", {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4",
      timestamp: now - 5_000,
      content: [{ type: "text", text: "Done." }],
      usage: { input: 1_000, cacheRead: 50_000, cacheWrite: 0, output: 100 },
    });

    const contextWindow = 80_000;
    const reserveTokens = 10_000;
    // thresholdTokens = 70_000, safeCeiling = 63_000
    const safeCeiling = Math.floor((contextWindow - reserveTokens) * 0.9);
    const { pi, ctx, env } = makeHarness(teaHome, repo, branch, contextWindow);

    // Compute exact pre-archive tokensFreed so effectiveBefore - preArchiveTokensFreed = safeCeiling - 6 (62,994)
    const pre = previewSessionShake(ctx, env, {
      mode: "auto",
      reason: "threshold-tier1",
      branchEntries: branch,
      nowMs: now,
      nearThreshold: true,
    });
    expect(pre.plan.tokensFreed).toBeGreaterThanOrEqual(8_000);
    // Choose tokensBefore right at the edge where pre-archive passes (62,994 <= 63,000) but adding archive paths pushes remaining > 63,000
    const edgeTokensBefore = safeCeiling - 6 + pre.plan.tokensFreed;
    expect(edgeTokensBefore).toBeGreaterThan(pre.plan.tokensBefore);

    const outcome = maybeRunThresholdTier1Shake({
      pi,
      ctx,
      env,
      enabled: true,
      reason: "threshold",
      tokensBefore: edgeTokensBefore,
      contextWindow,
      reserveTokens,
      branchEntries: branch,
      nowMs: now,
    });

    // Must fall through to original LLM compaction instead of committing delta & skipping summarization
    expect(outcome.action).toBe("fallthrough");
    expect(readActiveShakeDeltas(branch)).toHaveLength(0);
    // Must not leave orphaned recovery archive files behind when rejected
    let archiveCount = 0;
    try {
      archiveCount = readdirSync(join(teaHome, "compaction-archive", "sess-shake-p0")).length;
    } catch {
      archiveCount = 0;
    }
    expect(archiveCount).toBe(0);

    // End-to-end check through registerCompactionCacheExtension: session_before_compact falls through (does NOT cancel)
    const handlers = new Map<string, Array<(ev: unknown, c: ExtensionContext) => unknown>>();
    const extPi = {
      ...pi,
      on: (name: string, fn: (ev: unknown, c: ExtensionContext) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      getSettings: () => ({ compaction: { enabled: true, reserveTokens, keepRecentTokens: 10_000 } }),
    } as unknown as ExtensionAPI;
    const hub = registerWireSnapshotHub(extPi);
    registerCompactionCacheExtension(extPi, env, hub);
    let compactResult: unknown;
    for (const fn of handlers.get("session_before_compact") ?? []) {
      const res = await fn({ reason: "threshold", preparation: { tokensBefore: edgeTokensBefore }, branchEntries: branch }, ctx);
      if (res !== undefined) compactResult = res;
    }
    expect(compactResult).toBeUndefined();
    expect(readActiveShakeDeltas(branch)).toHaveLength(0);
  });

  it("accounts for archive path token growth on collapsed tool exchanges and rejects cold-resume when post-archive savings miss floor", () => {
    const teaHome = makeTempDir("tea-shake-collapse-home-very-long-directory-name-");
    const repo = makeTempDir("tea-shake-collapse-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ compactionCache: { preserveActiveWork: false, archiveTranscript: true, autoShake: true } }),
      "utf8",
    );

    const now = Date.now();
    const branch: Array<Record<string, unknown>> = [];
    let prev: string | null = null;
    const push = (id: string, message: Record<string, unknown>) => {
      branch.push({ type: "message", id, parentId: prev, timestamp: new Date(now - 10 * 60_000).toISOString(), message });
      prev = id;
    };
    push("u0", { role: "user", content: "Write large config" });
    push("a0", {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4",
      timestamp: now - 10 * 60_000,
      content: [
        { type: "toolCall", id: "tc-big", name: "write", arguments: { path: "out.txt", content: repeatBlock("payload", 6_000) } },
      ],
      usage: { input: 2_000, cacheRead: 20_000, cacheWrite: 0, output: 100 },
    });
    push("r0", {
      role: "toolResult",
      toolCallId: "tc-big",
      toolName: "write",
      content: [{ type: "text", text: repeatBlock("ok", 1_600) }],
      isError: false,
    });
    push("u-last", { role: "user", content: "Next" });
    push("a-last", {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4",
      timestamp: now - 9 * 60_000,
      content: [{ type: "text", text: "Done." }],
      usage: { input: 1_000, cacheRead: 20_000, cacheWrite: 0, output: 50 },
    });

    const { pi, ctx, env } = makeHarness(teaHome, repo, branch, 80_000);
    const preview = previewSessionShake(ctx, env, {
      mode: "tools",
      reason: "manual",
      config: { ...DEFAULT_AUTO_SHAKE_CONFIG, protectTokens: 0, minSavings: 0, targetTokens: 100 },
      branchEntries: branch,
      nowMs: now,
    });
    const collapsedPre = preview.plan.items.find((item) => item.level === "collapse");
    expect(collapsedPre).toBeDefined();

    // Reject if final plan drops below pre-archive tokensFreed (proving collapsed archive path growth is measured!)
    const rejected = commitSessionShakePreview(pi, ctx, env, preview, {
      reason: "cold-resume",
      nowMs: now,
      validateFinalPlan: (finalPlan) => finalPlan.tokensFreed >= preview.plan.tokensFreed,
    });
    expect(rejected.applied).toBe(false);
    const collapsedPost = rejected.plan.items.find((item) => item.level === "collapse");
    expect(collapsedPost!.replacementTokens).toBeGreaterThan(COLLAPSED_EXCHANGE_STUB_TOKENS);
    expect(rejected.plan.tokensFreed).toBeLessThan(preview.plan.tokensFreed);
    expect(readActiveShakeDeltas(branch)).toHaveLength(0);
    let archiveCount = 0;
    try {
      archiveCount = readdirSync(join(teaHome, "compaction-archive", "sess-shake-p0")).length;
    } catch {
      archiveCount = 0;
    }
    expect(archiveCount).toBe(0);
  });
});
