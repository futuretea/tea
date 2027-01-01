import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  TUI_OPEN_CONTEXT_PANEL_EVENT,
  normalizeFooterDisplayMode,
  persistDisplayConfig,
} from "../../src/core/config/display-config.js";
import {
  type FooterHitBox,
  type FooterThemeAdapter,
  type FooterThemeColor,
  extractSessionUsageTotals,
  measureVisibleWidth,
  renderTeaFooterLines,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { findMouseHit } from "../../src/core/tui/action-hint.js";
import { analyzeSessionUsage } from "../../src/core/tui/context/usage-analytics.js";
import { readCachedUsageTotals } from "../../src/core/tui/footer-usage.js";
import { FooterEffectsTracker, STATIC_FOOTER_EFFECT_FRAME } from "../../src/core/tui/footer/effects.js";
import { registerTuiFooterExtension } from "../../src/extensions/tui-footer-ext.js";

const dirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const COLOR_CODES: Record<FooterThemeColor, string> = {
  accent: "36",
  border: "90",
  borderAccent: "36",
  borderMuted: "90",
  success: "32",
  error: "31",
  warning: "33",
  muted: "37",
  dim: "2",
  text: "0",
};

const ANSI_THEME: FooterThemeAdapter = {
  fg: (color, text) => `\x1b[${COLOR_CODES[color] ?? "37"}m${text}\x1b[0m`,
  bold: (text) => `\x1b[1m${text}\x1b[0m`,
};

const TRUECOLOR_DARK_THEME: FooterThemeAdapter = {
  appearance: "dark",
  fg: (color, text) => `\x1b[38;2;120;200;220m${text}\x1b[0m`,
  bold: (text) => `\x1b[1m${text}\x1b[0m`,
  getFgAnsi: (color) => (color === "text" ? "\x1b[38;2;235;235;240m" : "\x1b[38;2;90;200;220m"),
};

describe("session usage & cache health analytics", () => {
  it("separates billed totals from main-only cumulative and steady cache hit rates and reconciles sources", () => {
    const t0 = 1_700_000_000_000;
    const entries = [
      // Turn 1: cold write (should not dilute steady hit rate)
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
      // Turn 2: warm hit (100% of prior 20k reused)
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
      // Sidecar with cacheRetention: "none" (0% cache read) — MUST NOT dilute main hit rate!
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
      // Turn 3: avoidable cache miss after 12m idle (re-billed 19k out of 22k) + prefixDrift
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
      {
        type: "custom",
        customType: "tea-turn-timing",
        data: { durationMs: 4200, steps: 1, toolCalls: 0, outcome: "completed", prefixDrift: "tools" },
      },
    ];

    const analytics = analyzeSessionUsage(entries);

    // Total billed includes main + sidecars
    expect(analytics.totals.promptTokens).toBe(20_000 + 22_000 + 10_000 + 6_000 + 25_000);
    expect(analytics.totals.output).toBe(400 + 600 + 80 + 500 + 500);
    expect(analytics.totals.cost).toBeCloseTo(0.0806 + 0.02175 + 0.002 + 0.008 + 0.0894, 5);

    // Main-only cumulative cache hit rate = (0 + 20k + 3k) / (20k + 22k + 25k) = 23k / 67k
    expect(analytics.mainTotals.promptTokens).toBe(67_000);
    expect(analytics.cumulativeCacheHitRate).toBeCloseTo((23_000 / 67_000) * 100, 1);
    // Steady hit rate excludes Turn 1 cold start = (20k + 3k) / (22k + 25k) = 23k / 47k
    expect(analytics.steadyCacheHitRate).toBeCloseTo((23_000 / 47_000) * 100, 1);
    expect(analytics.steadyRequests).toBe(2);

    // Avoidable miss detected (> 1024 floor) and attributed to prefixDrift ("tools")
    expect(analytics.cacheWaste.missCount).toBe(1);
    expect(analytics.cacheWaste.missedTokens).toBe(19_000);
    expect(analytics.cacheWaste.missedCost).toBeGreaterThan(0.05);
    expect(analytics.cacheWaste.latestMissReason).toBe("prefix changed (tools)");
    expect(analytics.latestAvoidableMiss).toBe(true);
    expect(analytics.latestPrefixDrift).toBe("tools");
    expect(analytics.recentSteps).toHaveLength(3);
    expect(analytics.recentSteps[0]?.cold).toBe(true);
    expect(analytics.recentSteps[2]?.avoidableMiss).toBe(true);

    // Sources reconcile 100% with session totals
    const sumSourceTokens = analytics.sources.reduce((acc, s) => acc + s.totalTokens, 0);
    expect(sumSourceTokens).toBe(analytics.totals.totalTokens);
    expect(analytics.sources[0]?.category).toBe("main");
    expect(analytics.sources.some((s) => s.category === "sidecar" && s.label === "Subagents")).toBe(true);
    expect(analytics.sources.some((s) => s.category === "sidecar" && s.label === "Prompt suggestions")).toBe(true);

    // Footer incremental accumulator matches main-only hit rate & miss flags
    const footerTotals = extractSessionUsageTotals(entries);
    expect(footerTotals.mainCacheHitRate).toBeCloseTo((23_000 / 67_000) * 100, 1);
    expect(footerTotals.latestStepAvoidableMiss).toBe(true);
    expect(footerTotals.latestPrefixDrift).toBe("tools");
  });

  it("omits cache hit rate for non-caching providers and resets cache baseline after compaction", () => {
    const nonCaching = analyzeSessionUsage([
      {
        type: "message",
        message: { role: "assistant", provider: "local", model: "llama", usage: { input: 5000, cacheRead: 0, cacheWrite: 0, output: 200 } },
      },
      {
        type: "message",
        message: { role: "assistant", provider: "local", model: "llama", usage: { input: 8000, cacheRead: 0, cacheWrite: 0, output: 300 } },
      },
    ]);
    expect(nonCaching.hasCacheActivity).toBe(false);
    expect(nonCaching.cumulativeCacheHitRate).toBeUndefined();
    expect(nonCaching.cacheWaste.missCount).toBe(0);

    // Post-compaction first step is legitimately cold, not an avoidable miss
    const afterCompaction = analyzeSessionUsage([
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude", usage: { input: 1000, cacheRead: 40_000, cacheWrite: 0, output: 200 } },
      },
      { type: "compaction", usage: { input: 20_000, cacheRead: 0, cacheWrite: 0, output: 1000 } },
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude", usage: { input: 500, cacheRead: 0, cacheWrite: 12_000, output: 300 } },
      },
    ]);
    expect(afterCompaction.cacheWaste.missCount).toBe(0);
    expect(afterCompaction.latestIsCold).toBe(true);
  });

  it("renders Turn-1 cold cache writes as cold (not 0%), never labels non-caching Turn-1 as cold, and tracks cache capability per model", () => {
    const anthropicTurn1 = [
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", usage: { input: 500, cacheRead: 0, cacheWrite: 19_500, output: 400 } },
      },
    ];
    const anthTotals = extractSessionUsageTotals(anthropicTurn1);
    const [anthCompact] = renderTeaFooterLines(
      {
        width: 100, cwd: "/work/tea", gitBranch: "main", modelId: "claude-sonnet-4-6",
        usageTotals: anthTotals, tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
      },
      ANSI_THEME,
    );
    expect(stripAnsi(anthCompact!)).toContain("◌ cold · 20k");
    expect(stripAnsi(anthCompact!)).not.toContain("0%");
    const anthDetailed = renderTeaFooterLines(
      {
        width: 100, cwd: "/work/tea", gitBranch: "main", modelId: "claude-sonnet-4-6",
        usageTotals: anthTotals, tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(), layout: "detailed",
      },
      ANSI_THEME,
    );
    expect(anthDetailed).toHaveLength(3);
    expect(stripAnsi(anthDetailed[1]!)).toContain("in 20k · out 400");
    expect(stripAnsi(anthDetailed[2]!)).toContain("◌ Cache cold");
    expect(stripAnsi(anthDetailed[2]!)).toContain("W 20k");
    expect(stripAnsi(anthDetailed.join("\n"))).not.toContain("0%");

    const nonCachingTurn1 = [
      {
        type: "message",
        message: { role: "assistant", provider: "local", model: "llama", usage: { input: 5_000, cacheRead: 0, cacheWrite: 0, output: 200 } },
      },
    ];
    const ncTotals = extractSessionUsageTotals(nonCachingTurn1);
    expect(ncTotals.latestCacheHitRate).toBeUndefined();
    const [ncCompact] = renderTeaFooterLines(
      {
        width: 100, cwd: "/work/tea", gitBranch: "main", modelId: "llama",
        usageTotals: ncTotals, tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
      },
      ANSI_THEME,
    );
    expect(stripAnsi(ncCompact!)).toContain("5.2k tok");
    expect(stripAnsi(ncCompact!)).not.toContain("cold");
    expect(stripAnsi(ncCompact!)).not.toContain("0%");

    // Switching from caching Anthropic -> non-caching local/llama must NOT latch reportedCache onto local/llama
    const switchedEntries = [
      ...anthropicTurn1,
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", usage: { input: 1_000, cacheRead: 20_000, cacheWrite: 0, output: 300 } },
      },
      // Switch to non-caching local/llama (counts once as model switch)
      {
        type: "message",
        message: { role: "assistant", provider: "local", model: "llama", usage: { input: 22_000, cacheRead: 0, cacheWrite: 0, output: 200 } },
      },
      // Subsequent same-model turns on local/llama must NOT be counted as avoidable misses or dilute steady hit rate
      {
        type: "message",
        message: { role: "assistant", provider: "local", model: "llama", usage: { input: 25_000, cacheRead: 0, cacheWrite: 0, output: 300 } },
      },
      {
        type: "message",
        message: { role: "assistant", provider: "local", model: "llama", usage: { input: 28_000, cacheRead: 0, cacheWrite: 0, output: 300 } },
      },
    ];
    const switchedAnalytics = analyzeSessionUsage(switchedEntries);
    expect(switchedAnalytics.cacheWaste.missCount).toBe(1);
    expect(switchedAnalytics.cacheWaste.latestMissReason).toBe("model switch");
    expect(switchedAnalytics.steadyRequests).toBe(1);
    expect(switchedAnalytics.steadyCacheHitRate).toBeCloseTo((20_000 / 21_000) * 100, 1);
    const switchedFooter = extractSessionUsageTotals(switchedEntries);
    expect(switchedFooter.latestStepAvoidableMiss).toBe(false);
  });

  it("correlates prefixDrift to the first avoidable-miss step in multi-step tool turns, aligns error/aborted hit rates, and maps voice-polish", () => {
    const t0 = 1_700_000_000_000;
    const entries = [
      // Turn 1: warm baseline
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude", timestamp: t0, usage: { input: 1_000, cacheRead: 20_000, cacheWrite: 0, output: 200 } },
      },
      { type: "custom", customType: "tea-turn-timing", data: { durationMs: 1000, steps: 1, toolCalls: 0, outcome: "completed" } },
      // Turn 2 (2-step tool turn): Step 1 misses cache due to tools drift, Step 2 warms back up to 96% hit
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude", timestamp: t0 + 10_000, usage: { input: 1_000, cacheRead: 0, cacheWrite: 21_000, output: 150 } },
      },
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude", timestamp: t0 + 15_000, usage: { input: 1_000, cacheRead: 22_000, cacheWrite: 0, output: 300 } },
      },
      { type: "custom", customType: "tea-turn-timing", data: { durationMs: 5000, steps: 2, toolCalls: 1, outcome: "completed", prefixDrift: "tools" } },
      // Aborted zero-step timing entry must NOT re-tag Turn 2
      { type: "custom", customType: "tea-turn-timing", data: { durationMs: 100, steps: 0, toolCalls: 0, outcome: "aborted", prefixDrift: "system" } },
      // Errored assistant message must be billed in totals/sources but excluded from cumulativeCacheHitRate in BOTH analytics & footer
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude", stopReason: "error", usage: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 0 } },
      },
      {
        type: "usage",
        kind: "voice-polish",
        provider: "openai",
        model: "gpt-4o-mini",
        usage: { input: 1_000, cacheRead: 0, cacheWrite: 0, output: 100, cost: { total: 0.001 } },
      },
    ];

    const analytics = analyzeSessionUsage(entries);
    const footerTotals = extractSessionUsageTotals(entries);

    expect(analytics.recentSteps[1]?.avoidableMiss).toBe(true);
    expect(analytics.recentSteps[1]?.prefixDrift).toBe("tools");
    expect(analytics.recentSteps[1]?.missReason).toBe("prefix changed (tools)");
    expect(analytics.recentSteps[2]?.prefixDrift).toBeUndefined();
    expect(analytics.cacheWaste.latestMissReason).toBe("prefix changed (tools)");
    // Parity on latestPrefixDrift (zero-step aborted tea-turn-timing must NOT overwrite prior turn drift)
    expect(analytics.latestPrefixDrift).toBe("tools");
    expect(footerTotals.latestPrefixDrift).toBe("tools");
    expect(footerTotals.latestPrefixDrift).toBe(analytics.latestPrefixDrift);
    // Parity on cumulativeCacheHitRate excluding stopReason=error
    expect(analytics.cumulativeCacheHitRate).toBeCloseTo(footerTotals.mainCacheHitRate!, 5);
    expect(analytics.mainCacheTotals.promptTokens).toBe(footerTotals.mainPromptTokens);
    expect(footerTotals.latestCacheHitRate).toBeCloseTo((22_000 / 23_000) * 100, 1);
    expect(analytics.sources.some((s) => s.category === "sidecar" && s.label === "Prompt polish")).toBe(true);

    // Incremental readCachedUsageTotals parity across appended zero-step & subsequent valid-step turn timings
    const liveEntries: unknown[] = entries.slice(0, 5); // up to Turn 2 timing (prefixDrift: "tools")
    const sm = {
      getSessionId: () => "sess-drift-inc",
      getEntries: () => liveEntries,
      getEntryCount: () => liveEntries.length,
      getLeafId: () => `leaf-${liveEntries.length}`,
    };
    const snap1 = readCachedUsageTotals(sm, null);
    expect(snap1.totals.latestPrefixDrift).toBe("tools");

    // Append zero-step aborted timing + errored assistant + zero-step timing -> must stay "tools"
    liveEntries.push(entries[5]!, entries[6]!, {
      type: "custom",
      customType: "tea-turn-timing",
      data: { durationMs: 50, steps: 0, toolCalls: 0, outcome: "error", prefixDrift: "system+tools" },
    });
    const snap2 = readCachedUsageTotals(sm, snap1);
    expect(snap2.totals.latestPrefixDrift).toBe("tools");
    expect(snap2.totals.latestPrefixDrift).toBe(analyzeSessionUsage(liveEntries).latestPrefixDrift);

    // Subsequent valid assistant step + timing updates latestPrefixDrift cleanly to "system"
    liveEntries.push(
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude", timestamp: t0 + 25_000, usage: { input: 1_000, cacheRead: 22_000, cacheWrite: 0, output: 200 } },
      },
      { type: "custom", customType: "tea-turn-timing", data: { durationMs: 1200, steps: 1, toolCalls: 0, outcome: "completed", prefixDrift: "system" } },
    );
    const snap3 = readCachedUsageTotals(sm, snap2);
    expect(snap3.totals.latestPrefixDrift).toBe("system");
    expect(snap3.totals.latestPrefixDrift).toBe(analyzeSessionUsage(liveEntries).latestPrefixDrift);
  });
});

describe("footer micro-effects, hitboxes, clicks, and display.footer persistence", () => {
  it("drives finite event-driven ctx/cache animations and stays zero-timer static when effects are off", () => {
    let clock = 1000;
    const tracker = new FooterEffectsTracker(() => clock);

    // Initial seed never false-triggers animations
    expect(tracker.observe({ contextPercent: 30, mainRequestCount: 1, latestHitRate: 85, effectsMode: "power" })).toBe(false);
    expect(tracker.getNextDelayMs("power")).toBeNull();

    // Context growth + high cache hit triggers both smooth interpolation & hit shimmer
    clock = 2000;
    expect(tracker.observe({ contextPercent: 45, mainRequestCount: 2, latestHitRate: 90, effectsMode: "power" })).toBe(true);
    expect(tracker.getNextDelayMs("power")).not.toBeNull();
    clock = 2080;
    const mid = tracker.evaluate("power", false);
    expect(mid.active).toBe(true);
    expect(mid.ctxDisplayPercent).toBeGreaterThan(30);
    expect(mid.ctxDisplayPercent).toBeLessThan(45);
    expect(mid.cacheAnimKind).toBe("hit");
    expect(mid.cacheSparkGlyph).toBe("✧");

    // Settles cleanly back to idle with zero timers
    clock = 3000;
    const settled = tracker.evaluate("power", false);
    expect(settled.active).toBe(false);
    expect(tracker.getNextDelayMs("power")).toBeNull();

    // /compact drop triggers compact sweep animation
    clock = 4000;
    expect(tracker.observe({ contextPercent: 20, mainRequestCount: 2, effectsMode: "power" })).toBe(true);
    clock = 4150;
    const compactFrame = tracker.evaluate("power", false);
    expect(compactFrame.ctxAnimKind).toBe("compact");

    // Truecolor render produces OKLCH escapes without breaking width
    const hitBoxes: FooterHitBox[] = [];
    const [tcLine] = renderTeaFooterLines(
      {
        width: 100,
        cwd: "/work/tea",
        gitBranch: "main",
        modelId: "claude-sonnet-4-6",
        usageTotals: { input: 2000, output: 1000, cacheRead: 40_000, cacheWrite: 0, cost: 0.05, mainRequestCount: 2, mainCacheHitRate: 95 },
        contextUsage: { tokens: 40_000, contextWindow: 200_000, percent: 20 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
        effects: {
          effectsMode: "power",
          hoveredTarget: null,
          frame: compactFrame,
          onHitBoxes: (boxes) => hitBoxes.push(...boxes),
        },
      },
      TRUECOLOR_DARK_THEME,
    );
    expect(measureVisibleWidth(tcLine!)).toBe(100);
    expect(tcLine).toContain("\x1b[38;2;");
    expect(hitBoxes.map((b) => b.value).sort()).toEqual(["ctx", "usage"]);

    // Off mode forces static zero-timer frame
    expect(tracker.getNextDelayMs("off")).toBeNull();
    expect(tracker.evaluate("off", true)).toEqual(STATIC_FOOTER_EFFECT_FRAME);

    // Late prefixDrift transition (after mainRequestCount already incremented) still triggers miss pulse
    clock = 5000;
    expect(tracker.observe({ contextPercent: 20, mainRequestCount: 2, latestPrefixDrift: "tools", effectsMode: "power" })).toBe(true);
    clock = 5100;
    const driftFrame = tracker.evaluate("power", false);
    expect(driftFrame.cacheAnimKind).toBe("miss");
    expect(driftFrame.cacheSparkGlyph).toBe("△");
  });

  it("emits exact clickable ctx & usage hitboxes in compact and detailed footers and wires handleMouse + /footer persistence", async () => {
    const teaHome = makeTempDir("tea-footer-persist-home-");
    const repo = makeTempDir("tea-footer-persist-repo-");
    const env = { ...process.env, TEA_HOME: teaHome, NO_COLOR: "1" };

    expect(normalizeFooterDisplayMode("detailed")).toBe("detailed");
    expect(normalizeFooterDisplayMode("default")).toBe("compact");
    await persistDisplayConfig(join(teaHome, "tea.local.json"), "local", { footer: "compact" });
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.display.footer).toBe("compact");

    // Verify hitbox coordinates match actual rendered column positions in both layouts
    for (const layout of ["compact", "detailed"] as const) {
      let boxes: readonly FooterHitBox[] = [];
      const lines = renderTeaFooterLines(
        {
          width: 100,
          cwd: "/work/tea",
          gitBranch: "main",
          modelId: "claude-sonnet-4-6",
          usageTotals: {
            input: 4_000,
            output: 2_000,
            cacheRead: 36_000,
            cacheWrite: 0,
            cost: 0.042,
            mainRequestCount: 3,
            mainCacheHitRate: 90,
          },
          contextUsage: { tokens: 84_000, contextWindow: 200_000, percent: 42 },
          tokenRate: { active: false, tokensPerSec: 50, estimated: false, ttftMs: 250 },
          extensionStatuses: new Map(),
          layout,
          effects: {
            effectsMode: "off",
            hoveredTarget: "usage",
            frame: STATIC_FOOTER_EFFECT_FRAME,
            onHitBoxes: (b) => { boxes = b; },
          },
        },
        ANSI_THEME,
      );
      const ctxBox = boxes.find((b) => b.value === "ctx");
      const usageBox = boxes.find((b) => b.value === "usage");
      expect(ctxBox).toBeDefined();
      expect(usageBox).toBeDefined();
      const targetRow = stripAnsi(lines[ctxBox!.row]!);
      expect(targetRow.slice(ctxBox!.startX, ctxBox!.endX)).toContain("42%");
      expect(findMouseHit(boxes, ctxBox!.startX + 1, ctxBox!.row)).toBe("ctx");
      expect(findMouseHit(boxes, usageBox!.startX + 1, usageBox!.row)).toBe("usage");
    }

    // End-to-end footer extension: mouse click emits TUI_OPEN_CONTEXT_PANEL_EVENT and /footer detailed persists to tea.local.json
    const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const emittedEvents: Array<{ name: string; payload: unknown }> = [];
    const appendedEntries: Array<{ type: string; data: unknown }> = [];
    let footerFactory: ((tui: { requestRender(): void }, theme: FooterThemeAdapter, data: unknown) => {
      render(w: number): string[];
      handleMouse?(ev: unknown): { handled?: boolean; render?: boolean } | undefined;
      dispose?(): void;
    }) | undefined;

    const pi = {
      on: (name: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: (name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
        commands.set(name, spec);
      },
      appendEntry: (type: string, data: unknown) => { appendedEntries.push({ type, data }); },
      events: {
        on: () => () => {},
        emit: (name: string, payload: unknown) => { emittedEvents.push({ name, payload }); },
      },
      getThinkingLevel: () => "high",
    } as unknown as ExtensionAPI;

    registerTuiFooterExtension(pi, env);

    const entries = [
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", usage: { input: 2000, cacheRead: 18000, cacheWrite: 0, output: 500, cost: { total: 0.02 } } },
      },
    ];
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: repo,
      model: { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: true },
      getContextUsage: () => ({ tokens: 84_000, contextWindow: 200_000, percent: 42 }),
      sessionManager: {
        getSessionId: () => "s-click",
        getEntries: () => entries,
        getBranch: () => entries,
        getLeafId: () => "leaf-1",
        getEntryCount: () => entries.length,
      },
      ui: {
        notify: () => {},
        setFooter: (factory: typeof footerFactory) => { footerFactory = factory; },
      },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    expect(footerFactory).toBeTypeOf("function");

    let renders = 0;
    const comp = footerFactory!(
      { requestRender: () => { renders += 1; } },
      ANSI_THEME,
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map(),
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      },
    );
    const rendered = comp.render(100);
    const plain = stripAnsi(rendered[0]!);
    const ctxIdx = plain.indexOf("42%");
    const usageIdx = plain.indexOf("90%");
    expect(ctxIdx).toBeGreaterThan(0);
    expect(usageIdx).toBeGreaterThan(0);

    // Hover triggers re-render, non-hit press clears stale hover without swallowing click, click emits event for the right tab
    const hoverRes = comp.handleMouse?.({ type: "move", x: usageIdx, y: 0 });
    expect(hoverRes?.handled).toBe(true);
    expect(renders).toBeGreaterThan(0);

    const nonHitPress = comp.handleMouse?.({ type: "press", button: "left", x: 1, y: 0 });
    expect(nonHitPress).toBeUndefined();

    const clickUsage = comp.handleMouse?.({ type: "click", button: "left", x: usageIdx, y: 0 });
    expect(clickUsage?.handled).toBe(true);
    expect(emittedEvents.at(-1)).toMatchObject({ name: TUI_OPEN_CONTEXT_PANEL_EVENT, payload: { tab: "usage" } });

    const clickCtx = comp.handleMouse?.({ type: "click", button: "left", x: ctxIdx, y: 0 });
    expect(clickCtx?.handled).toBe(true);
    expect(emittedEvents.at(-1)).toMatchObject({ name: TUI_OPEN_CONTEXT_PANEL_EVENT, payload: { tab: "context" } });

    // /footer detailed persists display.footer to Layer 3 tea.local.json
    await commands.get("footer")!.handler("detailed", ctx);
    const persisted = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as { display?: { footer?: string } };
    expect(persisted.display?.footer).toBe("detailed");
    expect(appendedEntries.some((e) => e.type === "tea-footer-mode")).toBe(true);
    comp.dispose?.();
  });
});
