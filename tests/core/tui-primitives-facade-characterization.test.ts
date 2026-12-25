import { describe, expect, it } from "vitest";
import {
  type FooterThemeAdapter,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
  formatCompactTokens,
  formatFooterCwd,
  measureVisibleWidth,
  renderTeaFooterLines,
  stripAnsi,
  truncateAnsiToWidth,
} from "../../src/index.js";
import { TURN_HEADER_ENTRY_TYPE, formatTurnHeaderLines } from "../../src/extensions/prompt-editor-ext.js";

const PLAIN_THEME: FooterThemeAdapter = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

describe("S2 TUI primitives and footer public facade characterization", () => {
  it("preserves public root package exports for tui-footer primitives and rendering", () => {
    expect(stripAnsi("\x1b[32mhello\x1b[0m")).toBe("hello");
    expect(measureVisibleWidth("\x1b[32m你好\x1b[0m")).toBe(4);
    expect(truncateAnsiToWidth("abcdefghij", 6)).toBe("abcde…");
    expect(truncateAnsiToWidth("abc", 0)).toBe("");
    expect(truncateAnsiToWidth("你好世界", 5)).toBe("你好…");
    expect(truncateAnsiToWidth("\x1b[36mabcdefghij\x1b[0m", 6)).toContain("\x1b[36m");
    expect(truncateAnsiToWidth("plain-long-text", 6)).not.toContain("\x1b[");

    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(-5)).toBe("0");
    expect(formatCompactTokens(999)).toBe("999");
    expect(formatCompactTokens(1500)).toBe("1.5k");
    expect(formatCompactTokens(12_400)).toBe("12k");
    expect(formatCompactTokens(1_500_000)).toBe("1.5M");
    expect(formatCompactTokens(12_400_000)).toBe("12M");

    expect(formatFooterCwd("/Users/dev/project", "/Users/dev")).toBe("~/project");
    const lines = renderTeaFooterLines(
      {
        width: 80,
        cwd: "/Users/dev/project",
        homeDir: "/Users/dev",
        gitBranch: "main",
        modelId: "gpt-5",
        usageTotals: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
      },
      PLAIN_THEME,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("project");
    expect(lines[0]).toContain("gpt-5");
  });

  it("locks TokenRateTracker and session usage accumulation behavior", () => {
    let now = 1000;
    const tracker = new TokenRateTracker(() => now);
    tracker.onStreamStart();
    expect(tracker.getSnapshot()).toEqual({ active: true, tokensPerSec: null, estimated: false, ttftMs: null });

    now = 1400;
    tracker.onStreamDelta("abcd".repeat(10));
    const mid = tracker.getSnapshot();
    expect(mid.active).toBe(true);
    expect(mid.estimated).toBe(true);
    expect(mid.ttftMs).toBe(400);
    expect(mid.tokensPerSec).toBeGreaterThan(0);

    now = 2400;
    tracker.onStreamEnd(100);
    const done = tracker.getSnapshot();
    expect(done).toEqual({ active: false, tokensPerSec: 100, estimated: false, ttftMs: 400 });

    tracker.reset();
    expect(tracker.getSnapshot()).toEqual({ active: false, tokensPerSec: null, estimated: false, ttftMs: null });

    const totals = extractSessionUsageTotals([
      { type: "usage", usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, cost: { total: 0.01 } } },
      {
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 100, cost: { total: 0.02 } },
        },
      },
      { type: "message", message: { role: "toolResult", usage: { input: 10, output: 5 } } },
    ]);
    expect(totals.input).toBe(210);
    expect(totals.output).toBe(75);
    expect(totals.cacheRead).toBe(500);
    expect(totals.cacheWrite).toBe(100);
    expect(totals.cost).toBeCloseTo(0.03, 6);
    expect(totals.latestCacheHitRate).toBeCloseTo(60, 5);

    const incremented = accumulateSessionUsageEntries(
      { ...totals },
      [
        { type: "usage", usage: { input: 999 } },
        { type: "compaction", usage: { input: 40, output: 10 } },
      ],
      1,
    );
    expect(incremented.input).toBe(250);
    expect(incremented.output).toBe(85);
  });

  it("locks TURN_HEADER_ENTRY_TYPE and formatTurnHeaderLines compatibility", () => {
    expect(TURN_HEADER_ENTRY_TYPE).toBe("tea-turn-header");
    const lines = formatTurnHeaderLines("hello world", 60, PLAIN_THEME, undefined, { showRule: false, outputPad: 0 });
    expect(lines.join("\n")).toContain("hello world");
  });
});
