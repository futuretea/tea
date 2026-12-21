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
    expect(widePlain1).toBe("   in 1.2k · out 840 (think 320) · cache R 18k / W 2.1k (85%) · 48.2 tok/s · $0.024");
    expect(widePlain1.indexOf("in 1.2k")).toBe(3);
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
});
