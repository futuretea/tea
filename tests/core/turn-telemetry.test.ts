import { describe, expect, it } from "vitest";
import {
  type TeaTurnTimingData,
  type TurnTelemetryTheme,
  computeTurnCacheHitRate,
  formatClockTime,
  formatTurnCost,
  formatTurnDuration,
  formatTurnHeaderRule,
  formatTurnTimingLine,
  formatTurnTimingLines,
  parseTurnTimingData,
  wrapPlainLineToWidth,
} from "../../src/core/tui/turn-telemetry.js";
import { TurnTelemetryTracker, hasAssistantDeltaContent } from "../../src/core/tui/turn-telemetry-tracker.js";
import { measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";

const PLAIN_THEME: TurnTelemetryTheme = {
  fg: (_color, text) => text,
};

const ANSI_THEME: TurnTelemetryTheme = {
  fg: (color, text) => {
    const code =
      color === "accent"
        ? "36"
        : color === "warning"
          ? "33"
          : color === "error"
            ? "31"
            : color === "muted"
              ? "37"
              : color === "borderMuted"
                ? "90"
                : "2";
    return `\x1b[${code}m${text}\x1b[0m`;
  },
};

describe("turn-telemetry core", () => {
  it("tracks multi-step TTFT, active generation tok/s (excluding tool wait), and usage breakdown", () => {
    const tracker = new TurnTelemetryTracker();
    const startTs = new Date(2026, 11, 20, 17, 42, 2).getTime();

    tracker.startTurn(startTs);
    // Step 1: request starts at +100ms, first token at +1300ms (TTFT = 1200ms), finishes at +3300ms (gen = 2.0s)
    tracker.onAssistantStart(startTs + 100);
    expect(hasAssistantDeltaContent({ type: "thinking_delta", delta: "plan" })).toBe(true);
    expect(hasAssistantDeltaContent({ type: "text_delta", delta: "" })).toBe(false);
    tracker.onAssistantDelta(startTs + 1300);
    tracker.onAssistantEnd(startTs + 3300, {
      input: 900,
      output: 200,
      reasoning: 120,
      cacheRead: 8000,
      cacheWrite: 1500,
      cost: { total: 0.011 },
    });
    // Tool runs for 10 seconds (must NOT dilute tok/s)
    tracker.onToolStart(startTs + 3400);
    tracker.onStepEnd();

    // Step 2: starts at +13400ms, first token at +13900ms, finishes at +17900ms (gen = 4.0s)
    tracker.onAssistantStart(startTs + 13400);
    tracker.onAssistantDelta(startTs + 13900);
    tracker.onAssistantEnd(startTs + 17900, {
      input: 300,
      output: 640,
      reasoning: 200,
      cacheRead: 10400,
      cacheWrite: 600,
      cost: { total: 0.013 },
    });
    tracker.onStepEnd();

    const data = tracker.finish(startTs + 17900, "completed");
    expect(data).toBeDefined();
    expect(data?.durationMs).toBe(17900);
    expect(data?.ttftMs).toBe(1200);
    expect(data?.steps).toBe(2);
    expect(data?.toolCalls).toBe(1);
    expect(data?.finishedAt).toBe(startTs + 17900);
    // Active generation was 2.0s + 4.0s = 6.0s for 840 total output tokens -> 140 tok/s
    expect(data?.tokensPerSec).toBeCloseTo(140, 1);
    expect(data?.usage).toEqual({
      input: 1200,
      output: 840,
      reasoning: 320,
      cacheRead: 18400,
      cacheWrite: 2100,
      cost: 0.024,
    });
    expect(computeTurnCacheHitRate(data!.usage!)).toBeCloseTo((18400 / 21700) * 100, 1);
  });

  it("falls back to aggregating agent_end assistant messages when message_end was not emitted", () => {
    const tracker = new TurnTelemetryTracker();
    tracker.startTurn(1000);
    tracker.onStepEnd();
    const data = tracker.finish(3500, "completed", [
      { role: "user", content: "hi" },
      { role: "assistant", usage: { input: 500, output: 120, cacheRead: 1500, cacheWrite: 0, cost: { total: 0.004 } } },
    ]);
    expect(data?.usage).toEqual({ input: 500, output: 120, cacheRead: 1500, cacheWrite: 0, cost: 0.004 });
    expect(data?.tokensPerSec).toBeUndefined();
    expect(data?.ttftMs).toBeUndefined();
  });

  it("formats turn header rules with left-aligned col-3 start clock and preserves legacy plain dashed rules", () => {
    const ts = new Date(2026, 11, 20, 17, 42, 2).getTime();
    const withClock = formatTurnHeaderRule(60, ANSI_THEME, ts);
    const plain = stripAnsi(withClock);
    expect(measureVisibleWidth(withClock)).toBe(60);
    expect(plain.startsWith(" ╌ 17:42:02 ╌╌╌")).toBe(true);
    expect(plain.indexOf("17:42:02")).toBe(3);

    // Narrow rule switches to HH:MM and never overflows
    const narrowClock = formatTurnHeaderRule(22, PLAIN_THEME, ts);
    expect(measureVisibleWidth(narrowClock)).toBe(22);
    expect(narrowClock.startsWith(" ╌ 17:42 ╌╌╌")).toBe(true);
    expect(narrowClock.indexOf("17:42")).toBe(3);

    // Very narrow rule drops clock cleanly
    const tiny = formatTurnHeaderRule(16, PLAIN_THEME, ts);
    expect(measureVisibleWidth(tiny)).toBe(16);
    expect(tiny).toBe(` ${"╌".repeat(14)} `);

    // Out-of-range finite timestamps are ignored instead of rendering NaN:NaN:NaN
    expect(formatTurnHeaderRule(40, PLAIN_THEME, 1e20)).toBe(` ${"╌".repeat(38)} `);
    expect(parseTurnTimingData({ durationMs: 1200, steps: 1, toolCalls: 0, outcome: "completed", finishedAt: 1e20 })?.finishedAt).toBeUndefined();

    // Legacy entry without startedAt renders exact plain rule
    const legacy = formatTurnHeaderRule(40, PLAIN_THEME);
    expect(legacy).toBe(` ${"╌".repeat(38)} `);
  });

  it("formats 2-line structured turn telemetry at wide width and degrades cleanly across narrow widths", () => {
    const finishedAt = new Date(2026, 11, 20, 17, 42, 20).getTime();
    const full: TeaTurnTimingData = {
      durationMs: 17900,
      ttftMs: 1200,
      steps: 6,
      toolCalls: 5,
      outcome: "completed",
      finishedAt,
      tokensPerSec: 48.2,
      usage: {
        input: 1200,
        output: 840,
        reasoning: 320,
        cacheRead: 18400,
        cacheWrite: 2100,
        cost: 0.024,
      },
    };

    const wide = formatTurnTimingLines(full, 100, ANSI_THEME);
    expect(wide).toHaveLength(2);
    const widePlain0 = stripAnsi(wide[0]!);
    const widePlain1 = stripAnsi(wide[1]!);
    expect(widePlain0).toBe(" ╌ 17:42:20 · 17.9s · TTFT 1.2s · 6 steps · 5 tools");
    expect(widePlain0.indexOf("17:42:20")).toBe(3);
    expect(widePlain1).toBe("   in 22k · out 840 (think 320) · cache R 18k / W 2.1k (85%) · 48.2 tok/s · $0.024");
    expect(widePlain1.indexOf("in 22k")).toBe(3);
    expect(measureVisibleWidth(wide[0]!)).toBeLessThanOrEqual(100);
    expect(measureVisibleWidth(wide[1]!)).toBeLessThanOrEqual(100);

    // Progressive width degradation: never wraps or exceeds width
    for (const width of [80, 68, 56, 40, 24]) {
      const lines = formatTurnTimingLines(full, width, ANSI_THEME);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      for (const line of lines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
      const compact = formatTurnTimingLine(full, width, ANSI_THEME);
      expect(measureVisibleWidth(compact)).toBeLessThanOrEqual(width);
    }

    // Legacy entry without usage/finishedAt renders crisp single line
    const legacy = formatTurnTimingLines({ durationMs: 2400, steps: 1, toolCalls: 0, outcome: "completed" }, 80, PLAIN_THEME);
    expect(legacy).toEqual([" ╌ 2.4s"]);

    // Aborted and error outcomes keep clear semantic labels
    expect(formatTurnTimingLines({ durationMs: 6200, steps: 2, toolCalls: 1, outcome: "aborted" }, 80, PLAIN_THEME)).toEqual([
      " ╌ Interrupted 6.2s · 2 steps · 1 tool",
    ]);
    expect(formatTurnTimingLines({ durationMs: 1300, steps: 1, toolCalls: 0, outcome: "error" }, 80, PLAIN_THEME)).toEqual([
      " ╌ Failed 1.3s",
    ]);
  });

  it("parses both legacy and enriched turn-timing records and formats clocks/costs/durations", () => {
    expect(parseTurnTimingData(null)).toBeUndefined();
    expect(parseTurnTimingData({ durationMs: -1 })).toBeUndefined();
    expect(parseTurnTimingData({ durationMs: 1200, steps: 1, toolCalls: 0, outcome: "completed" })).toEqual({
      durationMs: 1200,
      steps: 1,
      toolCalls: 0,
      outcome: "completed",
    });
    const parsed = parseTurnTimingData({
      durationMs: 5000,
      steps: 2,
      toolCalls: 1,
      outcome: "completed",
      ttftMs: 420,
      finishedAt: 1700000000000,
      tokensPerSec: 62.5,
      usage: { input: 300, output: 150, reasoning: 40, cacheRead: 1200, cacheWrite: 0, cost: 0.0025 },
    });
    expect(parsed?.usage?.reasoning).toBe(40);
    expect(parsed?.ttftMs).toBe(420);
    expect(formatTurnCost(0.0002)).toBe("<$0.001");
    expect(formatTurnCost(0.0045)).toBe("$0.0045");
    expect(formatTurnCost(0.024)).toBe("$0.024");
    expect(formatTurnDuration(420)).toBe("420ms");
    expect(formatClockTime(new Date(2026, 0, 1, 9, 5, 7).getTime(), true)).toBe("09:05:07");
    expect(formatClockTime(new Date(2026, 0, 1, 9, 5, 7).getTime(), false)).toBe("09:05");
  });

  it("wraps ASCII, CJK, surrogate emoji, combining marks, tabs, preserveSpaces, narrow, and non-integer widths accurately", () => {
    // Empty, whitespace, ultra-narrow, and non-finite widths
    expect(wrapPlainLineToWidth("", 10)).toEqual([""]);
    expect(wrapPlainLineToWidth("   ", 10, true)).toEqual(["   "]);
    expect(wrapPlainLineToWidth("abcdef", 0)).toEqual(["abcdef"]);
    expect(wrapPlainLineToWidth("abcdef", 1)).toEqual(["abcdef"]);
    expect(wrapPlainLineToWidth("abcdef", Number.NaN)).toEqual(["abcdef"]);
    expect(wrapPlainLineToWidth("abcdef", Number.POSITIVE_INFINITY)).toEqual(["abcdef"]);

    // Non-integer maxWidth floors cleanly (4.5 -> 4)
    expect(wrapPlainLineToWidth("abcdefgh", 4.5)).toEqual(["abcd", "efgh"]);

    // ASCII word wrap vs preserveSpaces
    expect(wrapPlainLineToWidth("alpha beta gamma", 10, false)).toEqual(["alpha", "beta gamma"]);
    expect(wrapPlainLineToWidth("alpha beta gamma", 11, false)).toEqual(["alpha beta", "gamma"]);
    expect(wrapPlainLineToWidth("  indented   line", 10, true)).toEqual(["  indented", "   line"]);
    expect(wrapPlainLineToWidth("supercalifragilistic", 6, false)).toEqual(["superc", "alifra", "gilist", "ic"]);

    // CJK width preservation & exact content reconstruction
    const cjkInput = "中文测试长句示例";
    const cjkWrapped = wrapPlainLineToWidth(cjkInput, 6);
    expect(cjkWrapped).toEqual(["中文测", "试长句", "示例"]);
    expect(cjkWrapped.join("")).toBe(cjkInput);
    expect(cjkWrapped.every((l) => measureVisibleWidth(l) <= 6)).toBe(true);

    // Surrogate emoji (cp > 0xffff) must never split UTF-16 pairs and must terminate at maxWidth = 2
    const emojiWrapped = wrapPlainLineToWidth("🚀🔥✅", 4);
    expect(emojiWrapped).toEqual(["🚀🔥", "✅"]);
    expect(wrapPlainLineToWidth("🚀🔥", 2)).toEqual(["🚀", "🔥"]);

    // Combining mark stays attached to its base character at wrap boundary
    expect(wrapPlainLineToWidth("abce\u0301fg", 4)).toEqual(["abce\u0301", "fg"]);

    // Tabs (width 3 in pi-tui) terminate cleanly even when maxWidth = 2 < tab width (fit === pos guard)
    expect(wrapPlainLineToWidth("a\tb\tc", 2, true)).toEqual(["a", "\t", "b", "\t", "c"]);
    expect(wrapPlainLineToWidth("a\tb\tc", 4, false)).toEqual(["a", "b", "c"]);
    expect(wrapPlainLineToWidth("a\tb", 5, true)).toEqual(["a\tb"]);

    // Large ASCII input preserves all words linearly without truncation
    const bigAscii = "word ".repeat(5000).trim();
    const wrappedBig = wrapPlainLineToWidth(bigAscii, 80);
    expect(wrappedBig.length).toBeGreaterThan(200);
    expect(wrappedBig.every((line) => line.length <= 80)).toBe(true);
    expect(wrappedBig.join(" ")).toBe(bigAscii);
  });

  it("includes concise token/cache summary and prefixDrift warning in minimal mode without misreporting non-caching providers", () => {
    const cachedTurn: TeaTurnTimingData = {
      durationMs: 4200,
      steps: 3,
      toolCalls: 2,
      outcome: "completed",
      usage: { input: 2_000, output: 1_000, cacheRead: 45_000, cacheWrite: 0, cost: 0.03 },
    };
    const [cachedLine] = formatTurnTimingLines(cachedTurn, 100, ANSI_THEME, { minimal: true });
    const plainCached = stripAnsi(cachedLine!);
    expect(plainCached).toContain("4.2s · 3 steps · 2 tools · 48k tok · 96% cached");
    expect(measureVisibleWidth(cachedLine!)).toBeLessThanOrEqual(100);

    const coldDriftTurn: TeaTurnTimingData = {
      durationMs: 3100,
      steps: 1,
      toolCalls: 0,
      outcome: "completed",
      prefixDrift: "tools",
      usage: { input: 500, output: 300, cacheRead: 0, cacheWrite: 15_000 },
    };
    const [coldLine] = formatTurnTimingLines(coldDriftTurn, 100, ANSI_THEME, { minimal: true });
    const plainCold = stripAnsi(coldLine!);
    expect(plainCold).toContain("16k tok");
    expect(plainCold).toContain("cold");
    expect(plainCold).toContain("prefix changed (tools)");

    const noCacheTurn: TeaTurnTimingData = {
      durationMs: 1800,
      steps: 1,
      toolCalls: 0,
      outcome: "completed",
      usage: { input: 4_000, output: 500, cacheRead: 0, cacheWrite: 0 },
    };
    const [noCacheLine] = formatTurnTimingLines(noCacheTurn, 80, ANSI_THEME, { minimal: true });
    const plainNoCache = stripAnsi(noCacheLine!);
    expect(plainNoCache).toContain("4.5k tok");
    expect(plainNoCache).not.toContain("cached");
    expect(plainNoCache).not.toContain("0%");
  });
});
