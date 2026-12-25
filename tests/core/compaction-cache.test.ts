import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI, type ExtensionContext, VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeThrashReArmThreshold,
  createIdleCompactionThrashState,
  detectModelTokenizerFamily,
  evaluateThresholdCompactionGate,
  isCrossTokenizerFamily,
  recordAnsweredTurnConvergence,
  recordCompactionCompleted,
} from "../../src/core/config/compaction/thrash-breaker.js";
import {
  COMPACTION_CACHE_WATERMARK_ENTRY_TYPE,
  applyMonotonicToolOutputClearing,
  computeToolOutputProtectTokens,
  formatClearedToolOutputNote,
  isClearableToolResultMessage,
  planMonotonicToolOutputClearing,
  readLatestCompactionWatermark,
  readLatestCompactionWatermarkForBranch,
} from "../../src/core/config/compaction/tool-output-clearing.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { registerCompactionCacheExtension } from "../../src/extensions/session/compaction-cache-ext.js";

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

function makeToolResult(
  id: string,
  chars: number,
  toolName = "bash",
  extraBlocks: Array<Record<string, unknown>> = [],
) {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: [{ type: "text", text: "x".repeat(chars) }, ...extraBlocks],
    isError: false,
    timestamp: 1000,
  };
}

describe("compaction tool-output clearing (monotonic watermark)", () => {
  it("computes protectTokens from contextWindow and fails safe on invalid windows", () => {
    expect(computeToolOutputProtectTokens(undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(computeToolOutputProtectTokens(0)).toBe(Number.POSITIVE_INFINITY);
    expect(computeToolOutputProtectTokens(100_000)).toBe(25_000);
    expect(computeToolOutputProtectTokens(1_000_000)).toBe(40_000);
  });

  it("skips short outputs, media outputs, and already-cleared notes, and enforces the 8k minimum savings gate", () => {
    expect(isClearableToolResultMessage(makeToolResult("t1", 599))).toBeNull();
    expect(isClearableToolResultMessage(makeToolResult("t2", 2_000, "read", [{ type: "image", data: "abc", mimeType: "image/png" }]))).toBeNull();
    const clearedMsg = {
      role: "toolResult",
      toolCallId: "t3",
      toolName: "bash",
      content: [{ type: "text", text: formatClearedToolOutputNote(12_000, "bash", "t3") }],
    };
    expect(isClearableToolResultMessage(clearedMsg)).toBeNull();

    // Below 8,000 token savings floor -> returns null so prompt cache prefix stays untouched
    const smallMessages = [
      makeToolResult("old-1", 4_000), // ~1k tokens
      makeToolResult("old-2", 4_000), // ~1k tokens
      makeToolResult("keep-1", 4_000),
      makeToolResult("keep-2", 4_000),
      makeToolResult("keep-3", 4_000),
    ];
    expect(planMonotonicToolOutputClearing(smallMessages, 20_000)).toBeNull();
  });

  it("protects newest 3 results and protectTokens budget, then deterministically projects up through watermark", () => {
    // contextWindow = 40k -> protectTokens = 10k.
    // Newest 3 tool results total 12k tokens (protected by KEEP_LAST_RESULTS = 3), older 2 total 12k tokens (> 8k floor).
    const messages = [
      { role: "user", content: "Inspect build" },
      makeToolResult("tc-1", 24_000, "bash"), // 6k tok
      makeToolResult("tc-2", 24_000, "read"), // 6k tok
      makeToolResult("tc-media", 4_000, "read", [{ type: "image", data: "img", mimeType: "image/png" }]), // non-clearable
      makeToolResult("tc-3", 16_000, "grep"), // protected (newest 3)
      makeToolResult("tc-4", 16_000, "bash"), // protected (newest 3)
      makeToolResult("tc-5", 16_000, "bash"), // protected (newest 3)
    ];

    const plan = planMonotonicToolOutputClearing(messages, 40_000);
    expect(plan).not.toBeNull();
    expect(plan!.watermarkToolCallId).toBe("tc-2");
    expect(plan!.clearedCount).toBe(2);
    expect(plan!.savedTokens).toBeGreaterThanOrEqual(8_000);

    const firstPass = applyMonotonicToolOutputClearing(messages, plan!.watermarkToolCallId);
    const secondPass = applyMonotonicToolOutputClearing(messages, plan!.watermarkToolCallId);
    expect(firstPass.clearedCount).toBe(2);
    expect(JSON.stringify(firstPass.messages)).toBe(JSON.stringify(secondPass.messages));
    // Re-applying on already-cleared messages is a strict no-op (never double-clears)
    expect(applyMonotonicToolOutputClearing(firstPass.messages, plan!.watermarkToolCallId).clearedCount).toBe(0);

    // Cleared entries carry deterministic placeholder; media and post-watermark entries stay verbatim
    const tc1Text = ((firstPass.messages[1] as { content: Array<{ text: string }> }).content[0])!.text;
    expect(tc1Text).toContain("[Output cleared at compaction to save context: 24000 chars from bash (tc-1).");
    expect((firstPass.messages[3] as { content: unknown[] }).content).toHaveLength(2);
    expect(((firstPass.messages[4] as { content: Array<{ text: string }> }).content[0])!.text).toHaveLength(16_000);

    // Missing watermark (folded away by later compaction) is a zero-copy no-op
    const folded = messages.slice(4);
    const noOp = applyMonotonicToolOutputClearing(folded, plan!.watermarkToolCallId);
    expect(noOp.clearedCount).toBe(0);
    expect(noOp.messages).toBe(folded);
  });
});

describe("threshold compaction anti-thrash convergence breaker", () => {
  it("computes hysteresis re-arm thresholds with 10%/50k cap, 95% ceiling, and 25% min growth", () => {
    // 200k window: growth = 20k, ceiling = 190k
    expect(computeThrashReArmThreshold(200_000, 160_000)).toBe(180_000);
    // High baseline (188k): ceiling = 190k, minGrowth = 5k -> max(193k, 190k) = 193k
    expect(computeThrashReArmThreshold(200_000, 188_000)).toBe(193_000);
    // 1M window: growth capped at 50k
    expect(computeThrashReArmThreshold(1_000_000, 800_000)).toBe(850_000);
  });

  it("trips on immediate non-convergent threshold re-trigger, re-arms after growth, and never blocks manual/overflow", () => {
    let state = createIdleCompactionThrashState();

    // First threshold compaction allowed
    const first = evaluateThresholdCompactionGate(state, {
      reason: "threshold",
      tokensBefore: 185_000,
      contextWindow: 200_000,
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(first.allow).toBe(true);
    state = recordCompactionCompleted(first.nextState, {
      reason: "threshold",
      compactionEntryId: "cmp-1",
      modelId: "anthropic/claude-sonnet-4-6",
      contextWindow: 200_000,
    });
    expect(state.phase).toBe("verify");

    // Immediate non-convergent re-trigger trips breaker (verify -> suspended)
    const tripped = evaluateThresholdCompactionGate(state, {
      reason: "threshold",
      tokensBefore: 184_000,
      contextWindow: 200_000,
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(tripped.allow).toBe(false);
    expect(tripped.trippedNow).toBe(true);
    expect(tripped.reArmTokens).toBe(190_000);
    state = tripped.nextState;
    expect(state.phase).toBe("suspended");

    // Subsequent trigger below reArmTokens stays suspended without re-notifying
    const stillSuspended = evaluateThresholdCompactionGate(state, {
      reason: "threshold",
      tokensBefore: 189_000,
      contextWindow: 200_000,
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(stillSuspended.allow).toBe(false);
    expect(stillSuspended.trippedNow).toBe(false);

    // Manual and overflow are NEVER blocked even while suspended, AND keep suspended intact if not yet completed
    const manualGate = evaluateThresholdCompactionGate(state, {
      reason: "manual",
      tokensBefore: 189_000,
      contextWindow: 200_000,
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(manualGate.allow).toBe(true);
    expect(manualGate.nextState).toEqual(state);

    const overflowGate = evaluateThresholdCompactionGate(state, {
      reason: "overflow",
      tokensBefore: 199_000,
      contextWindow: 200_000,
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(overflowGate.allow).toBe(true);
    expect(overflowGate.nextState).toEqual(state);

    // Once context grows to >= reArmTokens (190k), breaker re-arms and allows compaction
    const reArmed = evaluateThresholdCompactionGate(state, {
      reason: "threshold",
      tokensBefore: 191_000,
      contextWindow: 200_000,
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(reArmed.allow).toBe(true);
    expect(reArmed.nextState.phase).toBe("idle");
  });

  it("resets on answered-turn convergence, cross-tokenizer-family switch, and shrinking window", () => {
    expect(detectModelTokenizerFamily("anthropic/claude-sonnet-4-6")).toBe("claude");
    expect(detectModelTokenizerFamily("openai/gpt-5")).toBe("openai");
    expect(isCrossTokenizerFamily("claude", "openai")).toBe(true);

    const suspended = {
      phase: "suspended" as const,
      suspendedAtTokens: 185_000,
      modelFamily: "claude",
      contextWindow: 200_000,
    };

    // Real usage below Pi's threshold (200k - 16384 = 183616) resets to idle
    const converged = recordAnsweredTurnConvergence(suspended, {
      usageTokens: 120_000,
      contextWindow: 200_000,
      modelId: "anthropic/claude-sonnet-4-6",
      compactionSettings: DEFAULT_COMPACTION_SETTINGS,
    });
    expect(converged.phase).toBe("idle");

    // Cross-family switch resets breaker and allows threshold check cleanly
    const crossFamily = evaluateThresholdCompactionGate(suspended, {
      reason: "threshold",
      tokensBefore: 185_000,
      contextWindow: 200_000,
      modelId: "openai/gpt-5",
    });
    expect(crossFamily.allow).toBe(true);
    expect(crossFamily.nextState.phase).toBe("idle");

    // Shrinking context window resets breaker
    const smallerWindow = evaluateThresholdCompactionGate(suspended, {
      reason: "threshold",
      tokensBefore: 115_000,
      contextWindow: 128_000,
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(smallerWindow.allow).toBe(true);
  });
});

describe("compactionCache config layers & Layer 4 sanitization", () => {
  it("defaults enabled, merges Layer 2 -> Layer 3, warns on invalid types, and strips Layer 4", () => {
    const teaHome = makeTempDir("tea-compact-cfg-home-");
    const repo = makeTempDir("tea-compact-cfg-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    expect(resolveEffectiveConfig(teaHome, repo).effective.compactionCache).toEqual({
      toolOutputClearing: true,
      antiThrash: true,
    });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ compactionCache: { toolOutputClearing: false, antiThrash: "bad" } }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ compactionCache: { antiThrash: false } }),
      "utf8",
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ compactionCache: { toolOutputClearing: true, antiThrash: true } }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo);
    expect(resolved.effective.compactionCache).toEqual({
      toolOutputClearing: false,
      antiThrash: false,
    });
    expect(resolved.warnings.some((w) => w.includes("compactionCache.antiThrash"))).toBe(true);
    expect(resolved.warnings.some((w) => w.includes('disallowed project config top-level key "compactionCache"'))).toBe(true);
  });
});

describe("registerCompactionCacheExtension lifecycle", () => {
  function createHarness(teaHome: string, repo: string) {
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const branchEntries: Array<Record<string, unknown>> = [];
    const notify = vi.fn();

    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry(customType: string, data: unknown) {
        branchEntries.push({ type: "custom", id: `custom-${branchEntries.length}`, customType, data });
      },
      getSettings() {
        return { compaction: { ...DEFAULT_COMPACTION_SETTINGS } };
      },
    } as unknown as ExtensionAPI;

    registerCompactionCacheExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const ctx = {
      cwd: repo,
      hasUI: true,
      model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 40_000 },
      ui: { notify },
      sessionManager: {
        getBranch: () => branchEntries,
        getEntries: () => branchEntries,
      },
    } as unknown as ExtensionContext;

    const emit = (eventName: string, payload: unknown) => {
      let last: unknown;
      for (const fn of handlers.get(eventName) ?? []) {
        last = fn(payload, ctx);
      }
      return last;
    };

    return { emit, branchEntries, notify, ctx };
  }

  it("persists watermark on session_compact, clears in context, trips & resets anti-thrash, and resyncs on session_tree", () => {
    const teaHome = makeTempDir("tea-compact-ext-home-");
    const repo = makeTempDir("tea-compact-ext-repo-");
    const { emit, branchEntries, notify, ctx } = createHarness(teaHome, repo);

    // Seed branch entries with heavy kept tool results
    branchEntries.push(
      { type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: makeToolResult("tc-1", 24_000, "bash") },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:01Z", message: makeToolResult("tc-2", 24_000, "read") },
      { type: "message", id: "e3", parentId: "e2", timestamp: "2026-01-01T00:00:02Z", message: makeToolResult("tc-3", 16_000, "grep") },
      { type: "message", id: "e4", parentId: "e3", timestamp: "2026-01-01T00:00:03Z", message: makeToolResult("tc-4", 16_000, "bash") },
      { type: "message", id: "e5", parentId: "e4", timestamp: "2026-01-01T00:00:04Z", message: makeToolResult("tc-5", 16_000, "bash") },
      { type: "compaction", id: "cmp-1", parentId: "e5", timestamp: "2026-01-01T00:00:05Z", summary: "Summary", firstKeptEntryId: "e1", tokensBefore: 35_000 },
    );

    // 1. Threshold compaction completes -> records watermark & enters verify
    emit("session_compact", {
      type: "session_compact",
      compactionEntry: branchEntries[5],
      fromExtension: false,
      reason: "threshold",
      willRetry: false,
    });
    expect(readLatestCompactionWatermark(branchEntries)).toBe("tc-2");

    // 2. context event projects cleared placeholders deterministically for tc-1..tc-2 only
    const rawMessages = branchEntries
      .filter((e) => e.type === "message")
      .map((e) => e.message);
    const ctxResult = emit("context", { type: "context", messages: rawMessages }) as { messages: unknown[] } | undefined;
    expect(ctxResult).toBeDefined();
    expect(((ctxResult!.messages[0] as { content: Array<{ text: string }> }).content[0])!.text).toContain("Output cleared at compaction");
    expect(((ctxResult!.messages[2] as { content: Array<{ text: string }> }).content[0])!.text).toHaveLength(16_000);

    // 3. Immediate non-convergent threshold re-trigger -> cancelled & notifies once
    const cancel1 = emit("session_before_compact", {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      preparation: { tokensBefore: 35_000 },
      branchEntries,
    });
    expect(cancel1).toEqual({ cancel: true });
    expect(notify).toHaveBeenCalledTimes(1);

    // Second suspended check cancels silently without spamming notify
    const cancel2 = emit("session_before_compact", {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      preparation: { tokensBefore: 36_000 },
      branchEntries,
    });
    expect(cancel2).toEqual({ cancel: true });
    expect(notify).toHaveBeenCalledTimes(1);

    // 4. Convergent answered turn (usage 15k < 40k - 16384 = 23616) resets breaker to idle
    emit("turn_end", {
      type: "turn_end",
      turnIndex: 1,
      message: {
        role: "assistant",
        stopReason: "stop",
        usage: { input: 10_000, output: 1_000, cacheRead: 4_000, cacheWrite: 0, totalTokens: 15_000 },
      },
      toolResults: [],
    });
    expect(
      emit("session_before_compact", {
        type: "session_before_compact",
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore: 35_000 },
        branchEntries,
      }),
    ).toBeUndefined();

    // 5. session_tree switching to an empty branch clears activeWatermark
    branchEntries.length = 0;
    emit("session_tree", { type: "session_tree" });
    expect(emit("context", { type: "context", messages: rawMessages })).toBeUndefined();
    expect(ctx.cwd).toBe(repo);
  });

  it("respects compactionCache disable flags in tea.config.json", () => {
    const teaHome = makeTempDir("tea-compact-off-home-");
    const repo = makeTempDir("tea-compact-off-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ compactionCache: { toolOutputClearing: false, antiThrash: false } }),
      "utf8",
    );
    const { emit, branchEntries } = createHarness(teaHome, repo);

    branchEntries.push(
      { type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: makeToolResult("tc-1", 24_000, "bash") },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:01Z", message: makeToolResult("tc-2", 24_000, "read") },
      { type: "message", id: "e3", parentId: "e2", timestamp: "2026-01-01T00:00:02Z", message: makeToolResult("tc-3", 16_000, "grep") },
      { type: "message", id: "e4", parentId: "e3", timestamp: "2026-01-01T00:00:03Z", message: makeToolResult("tc-4", 16_000, "bash") },
      { type: "message", id: "e5", parentId: "e4", timestamp: "2026-01-01T00:00:04Z", message: makeToolResult("tc-5", 16_000, "bash") },
      { type: "compaction", id: "cmp-1", parentId: "e5", timestamp: "2026-01-01T00:00:05Z", summary: "Summary", firstKeptEntryId: "e1", tokensBefore: 35_000 },
    );

    emit("session_compact", {
      type: "session_compact",
      compactionEntry: branchEntries[5],
      fromExtension: false,
      reason: "threshold",
      willRetry: false,
    });
    expect(readLatestCompactionWatermark(branchEntries)).toBeUndefined();
    expect(
      emit("session_before_compact", {
        type: "session_before_compact",
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore: 35_000 },
        branchEntries,
      }),
    ).toBeUndefined();
  });

  it("keeps existing watermark on second compaction without incremental 8k savings, and drops it once folded away", () => {
    const teaHome = makeTempDir("tea-compact-mono-home-");
    const repo = makeTempDir("tea-compact-mono-repo-");
    const { emit, branchEntries } = createHarness(teaHome, repo);

    branchEntries.push(
      { type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: makeToolResult("tc-1", 24_000, "bash") },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:01Z", message: makeToolResult("tc-2", 24_000, "read") },
      { type: "message", id: "e3", parentId: "e2", timestamp: "2026-01-01T00:00:02Z", message: makeToolResult("tc-3", 16_000, "grep") },
      { type: "message", id: "e4", parentId: "e3", timestamp: "2026-01-01T00:00:03Z", message: makeToolResult("tc-4", 16_000, "bash") },
      { type: "message", id: "e5", parentId: "e4", timestamp: "2026-01-01T00:00:04Z", message: makeToolResult("tc-5", 16_000, "bash") },
      { type: "compaction", id: "cmp-1", parentId: "e5", timestamp: "2026-01-01T00:00:05Z", summary: "S1", firstKeptEntryId: "e1", tokensBefore: 35_000 },
    );

    emit("session_compact", {
      type: "session_compact",
      compactionEntry: branchEntries[5],
      fromExtension: false,
      reason: "manual",
      willRetry: false,
    });
    const watermarkEntriesAfterFirst = branchEntries.filter(
      (e) => e.type === "custom" && e.customType === COMPACTION_CACHE_WATERMARK_ENTRY_TYPE,
    );
    expect(watermarkEntriesAfterFirst).toHaveLength(1);

    // Second compaction keeps e2..e5 (tc-2 still present, no new 8k savings) -> does NOT append duplicate watermark, keeps tc-2 active
    const cmp2 = { type: "compaction", id: "cmp-2", parentId: "e5", timestamp: "2026-01-01T00:00:06Z", summary: "S2", firstKeptEntryId: "e2", tokensBefore: 30_000 };
    branchEntries.push(cmp2);
    emit("session_compact", {
      type: "session_compact",
      compactionEntry: cmp2,
      fromExtension: false,
      reason: "manual",
      willRetry: false,
    });
    expect(
      branchEntries.filter((e) => e.type === "custom" && e.customType === COMPACTION_CACHE_WATERMARK_ENTRY_TYPE),
    ).toHaveLength(1);

    // Third compaction folds tc-2 away (firstKeptEntryId = e3) -> activeWatermark clears cleanly
    const cmp3 = { type: "compaction", id: "cmp-3", parentId: "e5", timestamp: "2026-01-01T00:00:07Z", summary: "S3", firstKeptEntryId: "e3", tokensBefore: 20_000 };
    branchEntries.push(cmp3);
    emit("session_compact", {
      type: "session_compact",
      compactionEntry: cmp3,
      fromExtension: false,
      reason: "manual",
      willRetry: false,
    });
    const keptAfter3 = branchEntries.filter((e) => e.type === "message").map((e) => e.message);
    expect(emit("context", { type: "context", messages: keptAfter3 })).toBeUndefined();
  });

  it("isolates branched watermarks via leafId traversal, honors virtual route physical models, per-model compaction overrides, and context_edit omissions", () => {
    // 1. Branched tree: active branch A ends at a-leaf (watermark tc-a); sibling branch B ends at b-leaf (watermark tc-b).
    const treeEntries = [
      { type: "message", id: "root", parentId: null },
      { type: "custom", id: "a-wm", parentId: "root", customType: COMPACTION_CACHE_WATERMARK_ENTRY_TYPE, data: { watermarkToolCallId: "tc-a", clearedCount: 1, savedTokens: 9_000 } },
      { type: "message", id: "a-leaf", parentId: "a-wm" },
      { type: "custom", id: "b-wm", parentId: "root", customType: COMPACTION_CACHE_WATERMARK_ENTRY_TYPE, data: { watermarkToolCallId: "tc-b", clearedCount: 1, savedTokens: 9_000 } },
      { type: "message", id: "b-leaf", parentId: "b-wm" },
      { type: "message", id: "c-leaf", parentId: "root" },
    ];
    expect(readLatestCompactionWatermarkForBranch(treeEntries, "a-leaf")).toBe("tc-a");
    expect(readLatestCompactionWatermarkForBranch(treeEntries, "b-leaf")).toBe("tc-b");
    expect(readLatestCompactionWatermarkForBranch(treeEntries, "c-leaf")).toBeUndefined();

    // 2. Virtual route model (api: pi-virtual, contextWindow: 0) + per-model compaction.modelOverrides + context_edit omission
    const teaHome = makeTempDir("tea-compact-virt-home-");
    const repo = makeTempDir("tea-compact-virt-repo-");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const branchEntries: Array<Record<string, unknown>> = [];
    const notify = vi.fn();

    const physicalClaude = { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages", contextWindow: 40_000 };
    const physicalOpenAI = { provider: "openai", id: "gpt-5", api: "openai-responses", contextWindow: 40_000 };
    class FakeRegistry {
      private readonly map = new Map([
        ["anthropic/claude-sonnet-4-6", physicalClaude],
        ["openai/gpt-5", physicalOpenAI],
      ]);
      find(provider: string, id: string) {
        return this.map.get(`${provider}/${id}`);
      }
    }

    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry(customType: string, data: unknown) {
        branchEntries.push({ type: "custom", id: `custom-${branchEntries.length}`, parentId: String(branchEntries.at(-1)?.id ?? ""), customType, data });
      },
      getSettings() {
        return {
          compaction: {
            enabled: true,
            reserveTokens: 5_000,
            keepRecentTokens: 8_000,
            // Larger per-model override reserveTokens (18k -> trigger at 22k, NOT 35k!)
            modelOverrides: {
              "anthropic/claude-sonnet-4-6": { reserveTokens: 18_000, keepRecentTokens: 8_000 },
            },
          },
        };
      },
    } as unknown as ExtensionAPI;

    registerCompactionCacheExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const ctx = {
      cwd: repo,
      hasUI: true,
      model: { provider: "tea", id: "auto", api: "pi-virtual", contextWindow: 0 },
      modelRegistry: new FakeRegistry(),
      ui: { notify },
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
    } as unknown as ExtensionContext;

    const emit = (name: string, payload: unknown) => {
      let last: unknown;
      for (const fn of handlers.get(name) ?? []) last = fn(payload, ctx);
      return last;
    };

    // Route state records anthropic/claude-sonnet-4-6; context_edit omits e2 (tc-2) so watermark must select tc-1 instead of omitted tc-2!
    branchEntries.push(
      { type: "message", id: "e0", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: makeToolResult("tc-0", 24_000, "bash") },
      { type: "message", id: "e1", parentId: "e0", timestamp: "2026-01-01T00:00:01Z", message: makeToolResult("tc-1", 24_000, "read") },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:02Z", message: makeToolResult("tc-2", 24_000, "read") },
      { type: "context_edit", id: "ce-1", parentId: "e2", timestamp: "2026-01-01T00:00:02Z", targetId: "e2", replacement: null },
      { type: "message", id: "e3", parentId: "ce-1", timestamp: "2026-01-01T00:00:03Z", message: makeToolResult("tc-3", 16_000, "grep") },
      { type: "message", id: "e4", parentId: "e3", timestamp: "2026-01-01T00:00:04Z", message: makeToolResult("tc-4", 16_000, "bash") },
      { type: "message", id: "e5", parentId: "e4", timestamp: "2026-01-01T00:00:05Z", message: makeToolResult("tc-5", 16_000, "bash") },
      {
        type: "custom",
        id: "rt-1",
        parentId: "e5",
        timestamp: "2026-01-01T00:00:05Z",
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: {
          provider: "tea",
          modelId: "auto",
          state: {
            tier: "primary",
            modelRef: "anthropic/claude-sonnet-4-6",
            thinkingLevel: "high",
            pin: "auto",
            lastReason: "user",
            lastSource: "heuristic",
            history: [],
          },
        },
      },
      { type: "compaction", id: "cmp-v1", parentId: "rt-1", timestamp: "2026-01-01T00:00:06Z", summary: "S", firstKeptEntryId: "e0", tokensBefore: 30_000 },
    );

    emit("session_compact", {
      type: "session_compact",
      compactionEntry: branchEntries.at(-1),
      fromExtension: false,
      reason: "threshold",
      willRetry: false,
    });
    // Watermark resolved physical contextWindow (40k) AND skipped omitted e2 -> selected tc-1!
    expect(readLatestCompactionWatermark(branchEntries)).toBe("tc-1");

    // Turn usage of 25k is ABOVE override trigger (40k - 18k = 22k) even though below global (35k) -> must NOT reset verify!
    emit("turn_end", {
      type: "turn_end",
      turnIndex: 1,
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        stopReason: "stop",
        usage: { input: 20_000, output: 1_000, cacheRead: 4_000, cacheWrite: 0, totalTokens: 25_000 },
      },
      toolResults: [],
    });
    // Immediate threshold re-trigger MUST trip breaker under virtual route model
    expect(
      emit("session_before_compact", {
        type: "session_before_compact",
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore: 25_000 },
        branchEntries,
      }),
    ).toEqual({ cancel: true });
    expect(notify).toHaveBeenCalledTimes(1);

    // Cross-family tier switch on virtual route (openai/gpt-5) resets suspended breaker cleanly
    emit("turn_end", {
      type: "turn_end",
      turnIndex: 2,
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-5",
        stopReason: "stop",
        usage: { input: 24_000, output: 1_000, cacheRead: 0, cacheWrite: 0, totalTokens: 25_000 },
      },
      toolResults: [],
    });
    expect(
      emit("session_before_compact", {
        type: "session_before_compact",
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore: 25_000 },
        branchEntries,
      }),
    ).toBeUndefined();
  });
});
