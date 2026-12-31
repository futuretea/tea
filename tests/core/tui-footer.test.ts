import { type ExtensionAPI, type ExtensionContext, VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  type VirtualRouteFooterInfo,
  VIRTUAL_MODEL_API,
  formatVirtualRouteFooterModel,
} from "../../src/core/config/routing/config.js";
import { TEA_SHAKE_CHANGED_EVENT, TEA_SHAKE_DELTA_ENTRY_TYPE } from "../../src/core/guard/shake/types.js";
import { registerTuiFooterExtension } from "../../src/extensions/tui-footer-ext.js";
import {
  buildFooterRenderKey,
  extractDeltaFromAssistantEvent,
} from "../../src/core/tui/footer-usage.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  type TeaFooterRenderInput,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
  formatCompactTokens,
  measureVisibleWidth,
  renderTeaFooterLines,
  stripAnsi,
  truncateAnsiToWidth,
} from "../../src/core/tui-footer.js";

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

const COLOR_THEME: FooterThemeAdapter = {
  fg(color: FooterThemeColor, text: string) {
    return `\x1b[${COLOR_CODES[color]}m${text}\x1b[0m`;
  },
  bold(text: string) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

describe("tui-footer core", () => {
  it("tracks live streaming tok/s (excluding TTFT), prefers exact usage.output, and preserves last rate after turn", () => {
    let now = 1000;
    const tracker = new TokenRateTracker(() => now);

    expect(tracker.getSnapshot()).toEqual({ active: false, tokensPerSec: null, estimated: false, ttftMs: null });

    // Request starts at t=1000, first token arrives at t=1500 (TTFT = 500ms)
    tracker.onStreamStart();
    now = 1500;
    tracker.onStreamDelta("abcd".repeat(10)); // 40 chars ~= 10 tokens
    now = 2500; // 1.0s since first token
    tracker.onStreamDelta("abcd".repeat(30)); // +120 chars -> total 160 chars ~= 40 tokens
    const midSnap = tracker.getSnapshot();
    expect(midSnap.active).toBe(true);
    expect(midSnap.estimated).toBe(true);
    expect(midSnap.ttftMs).toBe(500);
    expect(midSnap.tokensPerSec).toBeCloseTo(40, 1);

    // Provider starts reporting exact output tokens
    now = 3500; // 2.0s since first token
    tracker.onStreamDelta("", 120);
    const exactMid = tracker.getSnapshot();
    expect(exactMid.estimated).toBe(false);
    expect(exactMid.tokensPerSec).toBeCloseTo(60, 1);

    // Final message ends at t=4000 (2.5s since first token) with 200 output tokens -> 80 tok/s
    now = 4000;
    tracker.onStreamEnd(200);
    const doneSnap = tracker.getSnapshot();
    expect(doneSnap.active).toBe(false);
    expect(doneSnap.estimated).toBe(false);
    expect(doneSnap.tokensPerSec).toBeCloseTo(80, 1);

    // Aborted empty turn preserves previous valid rate instead of zeroing it
    now = 5000;
    tracker.onStreamStart();
    now = 5200;
    tracker.onStreamEnd(0);
    expect(tracker.getSnapshot().tokensPerSec).toBeCloseTo(80, 1);

    tracker.reset();
    expect(tracker.getSnapshot().tokensPerSec).toBeNull();
  });

  it("extracts cumulative session usage totals and latest cache hit rate", () => {
    const totals = extractSessionUsageTotals([
      {
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, cost: { total: 0.012 } },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 200, output: 300, cacheRead: 1800, cacheWrite: 0, cost: { total: 0.008 } },
        },
      },
      { type: "usage", usage: { input: 100, output: 50, cost: { total: 0.005 } } },
    ]);

    expect(totals.input).toBe(1300);
    expect(totals.output).toBe(550);
    expect(totals.cacheRead).toBe(4800);
    expect(totals.cost).toBeCloseTo(0.025, 5);
    expect(totals.latestCacheHitRate).toBeCloseTo(90, 1);
    expect(formatCompactTokens(84_600)).toBe("85k");
    expect(formatCompactTokens(4_250)).toBe("4.3k");
  });

  it.each([24, 80])("fits styled session names and clipped statuses in Pi's %i columns", (width) => {
    for (const sessionName of ["\u2705", "中文", "e\u0301", "\u{1f469}\u200d\u{1f4bb}"]) {
      const status = sessionName.repeat(100);
      const lines = renderTeaFooterLines({
        width, cwd: "/work", gitBranch: "main", sessionName, modelId: "model",
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map([["status", COLOR_THEME.fg("accent", status)]]),
        layout: "detailed",
      }, COLOR_THEME);
      const statusRow = lines[lines.length - 1]!;
      expect(stripAnsi(lines[0]!)).toContain(sessionName);
      expect(visibleWidth(lines[0]!)).toBe(width);
      expect(visibleWidth(statusRow)).toBeLessThanOrEqual(width);
      const graphemes = Array.from(new Intl.Segmenter().segment(status), ({ segment }) => segment);
      const innerWidth = width - 2;
      const count = Math.floor((innerWidth - 1) / visibleWidth(graphemes[0]!));
      expect(stripAnsi(statusRow)).toBe(` ${graphemes.slice(0, count).join("")}… `);
    }
  });

  it("keeps plain text free of terminal codes when clipping a label", () => {
    expect(truncateAnsiToWidth("e\u0301long", 2)).toBe("e\u0301…");
    expect(truncateAnsiToWidth("long", 2, "...")).toBe("");
  });

  it.each([16, 24, 32, 48, 80])("keeps context percentage and read-only status visible at %i columns", (width) => {
    const lines = renderTeaFooterLines({
      width, cwd: "/repo", gitBranch: "main",
      usageTotals: { input: 100, output: 80, cacheRead: 0, cacheWrite: 0, cost: 0 },
      contextUsage: { percent: 95, tokens: 190000, contextWindow: 200000 },
      tokenRate: { active: true, tokensPerSec: 90, estimated: false, ttftMs: 20 },
      extensionStatuses: new Map([["plan-mode", "PLAN mode: verify the changes with a long title"], ["tea-readonly", "[READONLY]"]]),
      layout: "detailed",
    }, COLOR_THEME);
    const ctxRow = stripAnsi(lines[width >= 72 ? 2 : 1]!);
    const statusRow = stripAnsi(lines[lines.length - 1]!);
    expect.soft(ctxRow).toContain("95%");
    expect.soft(ctxRow).not.toContain("…");
    expect.soft(statusRow).toContain("[READONLY]");
    for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
  });

  it("renders minimal 1-line footer by default with clean alignment, no idle clutter, and live streaming tok/s", () => {
    const idleLines = renderTeaFooterLines(
      {
        width: 96,
        cwd: "/Users/dev/futuretea/tea",
        homeDir: "/Users/dev",
        gitBranch: "main",
        modelId: "claude-sonnet-4-5",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        usageTotals: { input: 12400, output: 3100, cacheRead: 45000, cacheWrite: 0, cost: 0.042, latestCacheHitRate: 88 },
        contextUsage: { tokens: 84600, contextWindow: 200000, percent: 42.3 },
        tokenRate: { active: false, tokensPerSec: 52.1, estimated: false, ttftMs: 300 },
        extensionStatuses: new Map(),
      },
      COLOR_THEME,
    );
    expect(idleLines).toHaveLength(1);
    const plainIdle = stripAnsi(idleLines[0]!);
    expect(plainIdle.startsWith(" tea │ main")).toBe(true);
    expect(plainIdle.endsWith("claude-sonnet-4-5 · high │ ◈ 78% · 61k │ █▊░░ 42% ")).toBe(true);
    expect(plainIdle).not.toContain("tok/s");
    expect(plainIdle).not.toContain("$0.042");
    expect(measureVisibleWidth(idleLines[0]!)).toBe(96);

    // Streaming shows live tok/s; unknown context omits "ctx ?" clutter
    const streamingLines = renderTeaFooterLines(
      {
        width: 96,
        cwd: "/Users/dev/futuretea/tea",
        homeDir: "/Users/dev",
        gitBranch: "main",
        modelId: "claude-sonnet-4-5",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: null, contextWindow: 200000, percent: null },
        tokenRate: { active: true, tokensPerSec: 84.2, estimated: false, ttftMs: 200 },
        extensionStatuses: new Map([["tea-readonly", "[READONLY]"]]),
      },
      COLOR_THEME,
    );
    const plainStream = stripAnsi(streamingLines[0]!);
    expect(plainStream).toContain("[READONLY]");
    expect(plainStream).toContain("84.2 tok/s");
    expect(plainStream).not.toContain("ctx ?");
  });

  it("keeps compact context warnings intact and the working branch stable during streaming", () => {
    const input: TeaFooterRenderInput = {
      width: 80, cwd: "/work/tea", gitBranch: "main", provider: "anthropic", availableProviderCount: 2,
      modelId: "claude-sonnet-4-5", modelSupportsReasoning: true, thinkingLevel: "high",
      usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      contextUsage: { tokens: 93000, contextWindow: 100000, percent: 93 },
      tokenRate: { active: true, tokensPerSec: 72.9, estimated: false, ttftMs: 20 },
      extensionStatuses: new Map([["tea-readonly", "[READONLY]"]]),
    };
    for (const width of [24, 40, 56, 80, 96]) {
      const [line] = renderTeaFooterLines({ ...input, width }, COLOR_THEME);
      const plain = stripAnsi(line!);
      expect(visibleWidth(line!)).toBeLessThanOrEqual(width);
      expect(plain).toContain("[READONLY]");
      expect(plain).toMatch(/93% $/);
      if (width >= 40) expect(plain).toContain("claude-");
      if (width >= 80) expect(plain).toContain("tea │ main │ [READONLY]");
      if (width === 96) expect(plain).toContain("72.9 tok/s");
    }
    const [short] = renderTeaFooterLines({ ...input, width: 30, provider: "openai", modelId: "gpt-5" }, COLOR_THEME);
    expect(stripAnsi(short!)).toMatch(/\[READONLY\] +gpt-5 │ [█▏▎▍▌▋▊▉░ ]*93% $/);
  });

  it("renders 3-row Telemetry Deck with color-coded context bar, live tok/s, model/effort, cache health, and extension statuses without ever exceeding width", () => {
    const statuses = new Map<string, string>([
      ["tea-readonly", "[READONLY]"],
      ["tea-git-allow", "[GIT-ALLOW once]"],
      ["tea-gate-bypass", "[GATE-BYPASS once:pre_commit]"],
      ["plan-mode", "PLAN"],
    ]);

    const normalLines = renderTeaFooterLines(
      {
        width: 110,
        cwd: "/Users/dev/project",
        homeDir: "/Users/dev",
        gitBranch: "main",
        provider: "anthropic",
        modelId: "claude-sonnet-4",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        availableProviderCount: 2,
        usageTotals: {
          input: 12400, output: 3100, cacheRead: 45000, cacheWrite: 0, cost: 0.042,
          latestCacheHitRate: 88, mainRequestCount: 4, mainCacheHitRate: 78,
        },
        contextUsage: { tokens: 84600, contextWindow: 200000, percent: 42.3 },
        tokenRate: { active: true, tokensPerSec: 84.2, estimated: false, ttftMs: 420 },
        extensionStatuses: statuses,
        layout: "detailed",
      },
      COLOR_THEME,
    );

    // 3-row Telemetry Deck + overflow row for the 4 combined badges
    expect(normalLines).toHaveLength(4);
    expect(stripAnsi(normalLines[0] ?? "")).toContain("~/project │ main");
    expect(stripAnsi(normalLines[0] ?? "")).toContain("claude-sonnet-4");
    expect(normalLines[0]).toContain("\x1b[33m● high\x1b[0m");
    expect(stripAnsi(normalLines[1] ?? "")).toContain("STREAM");
    expect(stripAnsi(normalLines[1] ?? "")).toContain("84.2 tok/s");
    expect(stripAnsi(normalLines[1] ?? "")).toContain("TTFT 420ms");
    expect(stripAnsi(normalLines[1] ?? "")).toContain("in 57k · out 3.1k │ $0.042");
    expect(stripAnsi(normalLines[2] ?? "")).toContain("Cache 78%");
    expect(normalLines[2]).toContain("\x1b[32m█████▏\x1b[0m\x1b[2m░░░░░░\x1b[0m");
    expect(stripAnsi(normalLines[2] ?? "")).toContain(" 42% · 85k/200k");
    expect(stripAnsi(normalLines[3] ?? "")).toContain("PLAN");
    expect(normalLines[3]).toContain("\x1b[33m[READONLY]\x1b[0m");
    expect(normalLines[3]).toContain("\x1b[33m[GIT-ALLOW once]\x1b[0m");
    expect(normalLines[3]).toContain("\x1b[33m[GATE-BYPASS once:pre_commit]\x1b[0m");
    // Anti-slop: no em dash, no decorative diamond, no ambiguous-width lightning emoji
    for (const line of normalLines) {
      expect(stripAnsi(line)).not.toMatch(/[—◆⚡]/);
    }

    // Single concise badge fits inline on Row 1 keeping the deck strictly 3 rows
    const inlineBadgeLines = renderTeaFooterLines(
      {
        width: 120,
        cwd: "/Users/dev/project",
        homeDir: "/Users/dev",
        gitBranch: "main",
        provider: "anthropic",
        modelId: "claude-sonnet-4",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        usageTotals: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
        contextUsage: { tokens: 20000, contextWindow: 200000, percent: 10 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map([["tea-readonly", "[READONLY]"]]),
        layout: "detailed",
      },
      COLOR_THEME,
    );
    expect(inlineBadgeLines).toHaveLength(3);
    expect(stripAnsi(inlineBadgeLines[0]!)).toContain("~/project │ main │ [READONLY]");

    // Warning (>=70%) and error (>=90%) context thresholds + /compact cue + post-compaction unknown (?)
    const warnLines = renderTeaFooterLines(
      {
        width: 100,
        cwd: "/repo",
        gitBranch: null,
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: 150000, contextWindow: 200000, percent: 75 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      COLOR_THEME,
    );
    expect(warnLines).toHaveLength(3);
    expect(stripAnsi(warnLines[1] ?? "")).toContain("-- tok/s");
    expect(warnLines[2]).toContain("\x1b[33m███████▌\x1b[0m\x1b[2m░░\x1b[0m");
    expect(stripAnsi(warnLines[2] ?? "")).toContain("/compact");

    const errLines = renderTeaFooterLines(
      {
        width: 100,
        cwd: "/repo",
        gitBranch: null,
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: 190000, contextWindow: 200000, percent: 95 },
        tokenRate: { active: false, tokensPerSec: 125.4, estimated: true, ttftMs: null },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      COLOR_THEME,
    );
    expect(errLines[2]).toContain("\x1b[31m█████████▌\x1b[0m");
    expect(stripAnsi(errLines[1] ?? "")).toContain("~125 tok/s");

    // Low usage on 1M context window (1.4%) shows fractional progress and 1 decimal place instead of empty bar
    const lowCtxLines = renderTeaFooterLines(
      {
        width: 120,
        cwd: "/repo",
        gitBranch: null,
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: 14_000, contextWindow: 1_000_000, percent: 1.4 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      COLOR_THEME,
    );
    expect(lowCtxLines[2]).toContain("\x1b[32m▏\x1b[0m\x1b[2m░░░░░░░░░░░\x1b[0m");
    expect(stripAnsi(lowCtxLines[2] ?? "")).toContain("1.4% · 14k/1.0M (986k free)");

    // Path truncation preserves the leaf repo directory name rather than keeping only boring prefix
    const deepPathLines = renderTeaFooterLines(
      {
        width: 72,
        cwd: "/Users/dev/org/deeply/nested/workspace/my-target-repo",
        homeDir: "/Users/dev",
        gitBranch: "main",
        modelId: "claude-sonnet-4",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: 10000, contextWindow: 200000, percent: 5 },
        tokenRate: { active: true, tokensPerSec: 8.4, estimated: false, ttftMs: 200 },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      COLOR_THEME,
    );
    expect(stripAnsi(deepPathLines[0] ?? "")).toContain("my-target-repo");
    expect(stripAnsi(deepPathLines[0] ?? "")).toContain("│ main");
    expect(measureVisibleWidth(deepPathLines[0] ?? "")).toBeLessThanOrEqual(72);

    // Tabular stability: Turn-0 empty stats vs populated stats, and 1/2/3-digit tok/s keep tok/s pinned to the exact same column
    const rateA = stripAnsi(
      renderTeaFooterLines(
        {
          width: 100,
          cwd: "/repo",
          gitBranch: null,
          usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
          contextUsage: { tokens: 80000, contextWindow: 200000, percent: 40 },
          tokenRate: { active: true, tokensPerSec: 8.4, estimated: false, ttftMs: 100 },
          extensionStatuses: new Map(),
          layout: "detailed",
        },
        COLOR_THEME,
      )[1] ?? "",
    );
    const rateB = stripAnsi(
      renderTeaFooterLines(
        {
          width: 100,
          cwd: "/repo",
          gitBranch: null,
          usageTotals: { input: 12000, output: 3000, cacheRead: 40000, cacheWrite: 0, cost: 0.05, latestCacheHitRate: 85 },
          contextUsage: { tokens: 80000, contextWindow: 200000, percent: 40 },
          tokenRate: { active: true, tokensPerSec: 125.4, estimated: true, ttftMs: 100 },
          extensionStatuses: new Map(),
          layout: "detailed",
        },
        COLOR_THEME,
      )[1] ?? "",
    );
    expect(rateA.indexOf("tok/s")).toBe(rateB.indexOf("tok/s"));
    expect(rateA.indexOf("tok/s")).toBeGreaterThan(15);

    // Narrow 60-col auto-folds to 2 rows and drops trailing stat segments cleanly without mid-token truncation
    const narrowLines = renderTeaFooterLines(
      {
        width: 60,
        cwd: "/repo",
        gitBranch: null,
        usageTotals: { input: 98000, output: 24000, cacheRead: 310000, cacheWrite: 0, cost: 0.41, latestCacheHitRate: 76 },
        contextUsage: { tokens: 188000, contextWindow: 200000, percent: 94 },
        tokenRate: { active: true, tokensPerSec: 125.4, estimated: true, ttftMs: 410 },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      COLOR_THEME,
    );
    expect(narrowLines).toHaveLength(2);
    const narrowRow2 = stripAnsi(narrowLines[1] ?? "");
    expect(narrowRow2).not.toContain("…");
    expect(measureVisibleWidth(narrowRow2)).toBeLessThanOrEqual(60);

    const unknownCtxLines = renderTeaFooterLines(
      {
        width: 100,
        cwd: "/repo",
        gitBranch: null,
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: null, contextWindow: 200000, percent: null },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      COLOR_THEME,
    );
    expect(stripAnsi(unknownCtxLines[2] ?? "")).toContain("?/200k");

    // Width invariance across narrow and CJK inputs (never exceed width!)
    for (const w of [32, 48, 72, 120]) {
      const lines = renderTeaFooterLines(
        {
          width: w,
          cwd: "/very/long/nested/workspace/path/中文目录/subproject",
          gitBranch: "feature/very-long-branch-name",
          sessionName: "中文会话测试名称",
          provider: "provider-long",
          modelId: "claude-opus-4-6-extended",
          modelSupportsReasoning: true,
          thinkingLevel: "xhigh",
          availableProviderCount: 3,
          usageTotals: { input: 120000, output: 45000, cacheRead: 900000, cacheWrite: 5000, cost: 1.234, latestCacheHitRate: 92 },
          contextUsage: { tokens: 120000, contextWindow: 200000, percent: 60 },
          tokenRate: { active: true, tokensPerSec: 92.5, estimated: true, ttftMs: 300 },
          extensionStatuses: statuses,
        },
        COLOR_THEME,
      );
      for (const line of lines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
      }
    }

    // Truncating ANSI text resets escape cleanly
    const truncated = truncateAnsiToWidth("\x1b[31mhello world\x1b[0m", 6);
    expect(measureVisibleWidth(truncated)).toBeLessThanOrEqual(6);
    expect(truncated).toContain("\x1b[0m");
  });

  it("accumulates session usage incrementally via accumulateSessionUsageEntries across all entry kinds and startIndex bounds", () => {
    const initialEntries = [
      null,
      { type: "usage", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } } },
      { type: "message", message: { role: "assistant", usage: { input: 200, output: 50, cacheRead: 800, cacheWrite: 0, cost: { total: 0.005 } } } },
    ];
    const appendedEntries = [
      ...initialEntries,
      { type: "branch_summary", usage: { input: 50, output: 10, cost: { total: 0.0005 } } },
      { type: "compaction", usage: { input: 30, output: 5, cost: { total: 0.0002 } } },
      { type: "message", message: { role: "toolResult", usage: { input: 40, output: 15, cost: { total: 0.0003 } } } },
      { type: "message", message: { role: "assistant", usage: { input: 100, output: 60, cacheRead: 300, cacheWrite: 100, cost: { total: 0.004 } } } },
    ];

    const totals = extractSessionUsageTotals(initialEntries);
    expect(totals.latestCacheHitRate).toBeCloseTo(80, 5);

    // Incremental accumulate from startIndex = initialEntries.length matches full extraction exactly
    accumulateSessionUsageEntries(totals, appendedEntries, initialEntries.length);
    const fullTotals = extractSessionUsageTotals(appendedEntries);
    expect(totals).toEqual(fullTotals);
    expect(totals.input).toBe(520);
    expect(totals.output).toBe(160);
    expect(totals.cacheRead).toBe(1100);
    expect(totals.cacheWrite).toBe(100);
    expect(totals.cost).toBeCloseTo(0.011, 6);
    expect(totals.latestCacheHitRate).toBeCloseTo(60, 5);

    // Past-end startIndex is a no-op; negative startIndex clamps to 0
    const beforePastEnd = { ...totals };
    accumulateSessionUsageEntries(totals, appendedEntries, appendedEntries.length + 5);
    expect(totals).toEqual(beforePastEnd);

    const fromNeg = accumulateSessionUsageEntries(
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      initialEntries,
      -10,
    );
    expect(fromNeg).toEqual(extractSessionUsageTotals(initialEntries));
  });

  it("sanitizes terminal escapes and BiDi controls across footer fields while preserving SGR on non-priority statuses", () => {
    const evilCwd = "/tmp/ws\x1b]52;c;YWJj\x07\u202erepo";
    const statuses = new Map<string, string>([
      ["tea-readonly", "\x1b]0;pwn\x07\x1b[31m[READONLY]\u202e"],
      ["custom-badge", "\x1b[32mOK\x1b[0m \x1b]52;c;ZGF0YQ==\x07\u200f\u009b2J"],
    ]);

    for (const layout of ["compact", "detailed"] as const) {
      const lines = renderTeaFooterLines(
        {
          width: 140,
          cwd: evilCwd,
          gitBranch: "feat/\x1b]0;title\x07\u202emain",
          sessionName: "sess\x1b[2J\u061c1",
          provider: "acme\x1b]8;;http://evil\x07",
          modelId: "gpt\x1b[31m-5\u202e",
          modelSupportsReasoning: true,
          thinkingLevel: "high\x1b]0;lvl\x07",
          availableProviderCount: 2,
          usageTotals: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
          tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
          extensionStatuses: statuses,
          layout,
          enableHyperlinks: true,
        },
        COLOR_THEME,
      );
      const joined = lines.join("\n");
      // No OSC 52, OSC 0, CSI clear screen, 8-bit CSI, or BiDi controls survive
      expect(joined).not.toContain("\x1b]52;");
      expect(joined).not.toContain("\x1b]0;");
      expect(joined).not.toContain("\x1b[2J");
      expect(joined).not.toMatch(/[\u009b\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
      // Non-priority status preserves its safe SGR styling while priority badge strips inner SGR before bold-warning
      expect(joined).toContain("\x1b[32mOK\x1b[0m");
      expect(joined).toContain("\x1b[1m\x1b[33m[READONLY]\x1b[0m\x1b[0m");
      // OSC 8 hyperlink uses raw cwd pathToFileURL (percent-encoded, no raw ESC inside URL)
      expect(joined).toContain("\x1b]8;;file://");
      expect(stripAnsi(joined)).toContain("gpt-5");
    }
  });
});

type FooterInputWithVirtualRoute = TeaFooterRenderInput & { virtualRoute?: VirtualRouteFooterInfo };

function makeVirtualRouteFooterInput(overrides: Partial<FooterInputWithVirtualRoute>): FooterInputWithVirtualRoute {
  return {
    width: 110,
    cwd: "/Users/dev/futuretea/tea",
    homeDir: "/Users/dev",
    gitBranch: "main",
    provider: "tea",
    modelId: "auto",
    modelSupportsReasoning: false,
    thinkingLevel: "off",
    availableProviderCount: 2,
    usageTotals: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
    contextUsage: { tokens: 20000, contextWindow: 200000, percent: 10 },
    tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
    extensionStatuses: new Map(),
    ...overrides,
  };
}

describe("tui-footer virtual route rendering", () => {
  it("renders routed physical model and effort in formatter and both compact and detailed footer layouts", () => {
    const virtualRoute: VirtualRouteFooterInfo = {
      routeId: "auto",
      physicalProvider: "anthropic",
      physicalModelId: "claude-sonnet-4-6",
      thinkingLevel: "high",
      pin: "auto",
    };

    expect(stripAnsi(formatVirtualRouteFooterModel(virtualRoute, COLOR_THEME))).toBe("auto → claude-sonnet-4-6 · high");

    for (const layout of ["compact", "detailed"] as const) {
      const lines = renderTeaFooterLines(makeVirtualRouteFooterInput({ layout, virtualRoute }), COLOR_THEME);
      const plain = stripAnsi(lines[0] ?? "");
      expect(plain).toContain("auto → claude-sonnet-4-6 · high");
      expect(plain).not.toContain("tea/auto");
      expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(110);
    }
  });

  it("appends primary and economy pin badges and omits badge in auto mode", () => {
    const primaryRoute: VirtualRouteFooterInfo = {
      routeId: "auto",
      physicalModelId: "claude-sonnet-4-6",
      thinkingLevel: "high",
      pin: "primary",
    };
    const economyRoute: VirtualRouteFooterInfo = {
      routeId: "auto",
      physicalModelId: "claude-haiku-4-5",
      thinkingLevel: "low",
      pin: "economy",
    };
    const autoRoute: VirtualRouteFooterInfo = {
      routeId: "auto",
      physicalModelId: "claude-sonnet-4-6",
      thinkingLevel: "high",
      pin: "auto",
    };

    expect(stripAnsi(formatVirtualRouteFooterModel(primaryRoute, COLOR_THEME))).toBe(
      "auto → claude-sonnet-4-6 · high [pin:pri]",
    );
    expect(stripAnsi(formatVirtualRouteFooterModel(economyRoute, COLOR_THEME))).toBe(
      "auto → claude-haiku-4-5 · low [pin:eco]",
    );
    const autoFormatted = stripAnsi(formatVirtualRouteFooterModel(autoRoute, COLOR_THEME));
    expect(autoFormatted).toBe("auto → claude-sonnet-4-6 · high");
    expect(autoFormatted).not.toContain("[pin:");

    for (const layout of ["compact", "detailed"] as const) {
      const priLines = renderTeaFooterLines(makeVirtualRouteFooterInput({ layout, virtualRoute: primaryRoute }), COLOR_THEME);
      const ecoLines = renderTeaFooterLines(makeVirtualRouteFooterInput({ layout, virtualRoute: economyRoute }), COLOR_THEME);
      const autoLines = renderTeaFooterLines(makeVirtualRouteFooterInput({ layout, virtualRoute: autoRoute }), COLOR_THEME);
      expect(stripAnsi(priLines[0] ?? "")).toContain("auto → claude-sonnet-4-6 · high [pin:pri]");
      expect(stripAnsi(ecoLines[0] ?? "")).toContain("auto → claude-haiku-4-5 · low [pin:eco]");
      expect(stripAnsi(autoLines[0] ?? "")).toContain("auto → claude-sonnet-4-6 · high");
      expect(stripAnsi(autoLines[0] ?? "")).not.toContain("[pin:");
    }
  });

  it.each(["primary", "economy"] as const)("fits the %s pin beside a compact context warning", (pin) => {
    for (const width of [40, 52, 80]) {
      const input = makeVirtualRouteFooterInput({
        width,
        virtualRoute: { routeId: "auto", physicalModelId: "claude-sonnet-4-6", thinkingLevel: "high", pin },
        contextUsage: { tokens: 93000, contextWindow: 100000, percent: 93 },
      });
      const [line] = renderTeaFooterLines(input, COLOR_THEME);
      const plain = stripAnsi(line!);
      expect(visibleWidth(line!)).toBeLessThanOrEqual(width);
      expect(plain).toContain(pin === "primary" ? "[pin:pri]" : "[pin:eco]");
      expect(plain).toMatch(/│ [█▏▎▍▌▋▊▉░ ]*93% $/);
      expect(plain).toContain(width >= 52 ? "auto → claude-sonnet-4-6" : "auto → clau");
      if (width === 80) expect(plain).toContain(" · high");
    }
  });

  it("falls back to the route id without an arrow before the first routed turn", () => {
    const initialRoute: VirtualRouteFooterInfo = { routeId: "auto", pin: "auto" };
    const pinnedInitialRoute: VirtualRouteFooterInfo = { routeId: "auto", pin: "primary" };

    expect(stripAnsi(formatVirtualRouteFooterModel(initialRoute, COLOR_THEME))).toBe("auto");
    expect(stripAnsi(formatVirtualRouteFooterModel(pinnedInitialRoute, COLOR_THEME))).toBe("auto [pin:pri]");

    for (const layout of ["compact", "detailed"] as const) {
      const initialLines = renderTeaFooterLines(makeVirtualRouteFooterInput({ layout, virtualRoute: initialRoute }), COLOR_THEME);
      const initialPlain = stripAnsi(initialLines[0] ?? "");
      expect(initialPlain).toContain("auto");
      expect(initialPlain).not.toContain("→");
      expect(initialPlain).not.toContain("tea/auto");
      expect(initialPlain).not.toContain("[pin:");

      const pinnedLines = renderTeaFooterLines(makeVirtualRouteFooterInput({ layout, virtualRoute: pinnedInitialRoute }), COLOR_THEME);
      const pinnedPlain = stripAnsi(pinnedLines[0] ?? "");
      expect(pinnedPlain).toContain("auto [pin:pri]");
      expect(pinnedPlain).not.toContain("→");
      expect(pinnedPlain).not.toContain("tea/auto");
    }
  });

  it("fits routed labels within narrow terminal widths and strips unsafe terminal control sequences", () => {
    const unsafeRoute: VirtualRouteFooterInfo = {
      routeId: "auto\x1b]52;c;YWJj\x07\u202e",
      physicalModelId: "claude\x1b]0;pwn\x07-sonnet-4-6\x1b[2J\u200f",
      thinkingLevel: "high",
      pin: "primary",
    };

    const formatted = formatVirtualRouteFooterModel(unsafeRoute, COLOR_THEME);
    expect(formatted).not.toContain("\x1b]52;");
    expect(formatted).not.toContain("\x1b]0;");
    expect(formatted).not.toContain("\x1b[2J");
    expect(formatted).not.toMatch(/[\u009b\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(stripAnsi(formatted)).toBe("auto → claude-sonnet-4-6 · high [pin:pri]");

    for (const layout of ["compact", "detailed"] as const) {
      for (const width of [110, 36, 24]) {
        const lines = renderTeaFooterLines(makeVirtualRouteFooterInput({ width, layout, virtualRoute: unsafeRoute }), COLOR_THEME);
        const joined = lines.join("\n");
        expect(joined).not.toContain("\x1b]52;");
        expect(joined).not.toContain("\x1b]0;");
        expect(joined).not.toContain("\x1b[2J");
        expect(joined).not.toMatch(/[\u009b\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
        const plainRow0 = stripAnsi(lines[0] ?? "");
        expect(plainRow0).toContain("auto →");
        if (width === 110) {
          expect(plainRow0).toContain("auto → claude-sonnet-4-6 · high [pin:pri]");
        }
      }
    }
  });

  it("reads branch virtual-model state, invalidates render cache on changes, and redraws on tea:route-state-changed", () => {
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => void>>();
    const eventListeners = new Map<string, Set<(data: unknown) => void>>();
    let unsubscribed = false;

    const pi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand() {},
      appendEntry() {},
      events: {
        on(channel: string, handler: (data: unknown) => void) {
          const set = eventListeners.get(channel) ?? new Set();
          set.add(handler);
          eventListeners.set(channel, set);
          return () => {
            unsubscribed = true;
            set.delete(handler);
          };
        },
        emit(channel: string, data: unknown) {
          for (const fn of eventListeners.get(channel) ?? []) fn(data);
        },
      },
    } as unknown as ExtensionAPI;

    registerTuiFooterExtension(pi, {});

    let branch: Array<Record<string, unknown>> = [];
    let footerFactory: ((
      tui: { requestRender(): void },
      theme: FooterThemeAdapter,
      data: { getGitBranch(): string | null; getExtensionStatuses(): Map<string, string>; getAvailableProviderCount(): number; onBranchChange(): () => void },
    ) => { render(w: number): string[]; dispose?(): void }) | undefined;

    const ctx = {
      cwd: "/Users/dev/futuretea/tea",
      hasUI: true,
      mode: "tui",
      model: { provider: "tea", id: "auto", api: VIRTUAL_MODEL_API, reasoning: false },
      sessionManager: {
        getSessionId: () => "s-route",
        getBranch: () => branch,
        getEntries: () => branch,
      },
      getContextUsage: () => undefined,
      ui: {
        setFooter(factory: typeof footerFactory) {
          footerFactory = factory;
        },
        notify() {},
      },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    expect(typeof footerFactory).toBe("function");

    let renderRequests = 0;
    const component = footerFactory!(
      { requestRender: () => { renderRequests += 1; } },
      COLOR_THEME,
      { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 2, onBranchChange: () => () => {} },
    );

    // Before first routed turn: routeId only, no arrow
    const initial = stripAnsi(component.render(110)[0] ?? "");
    expect(initial).toContain("auto");
    expect(initial).not.toContain("→");

    // Routed turn updates branch state -> render key invalidates cache
    branch = [
      {
        type: "custom",
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: {
          provider: "tea",
          modelId: "auto",
          state: {
            tier: "primary",
            modelRef: "anthropic/claude-sonnet-4-6",
            thinkingLevel: "high",
            pin: "auto",
            lastReason: "complex task",
            lastSource: "heuristic",
            history: [],
          },
        },
      },
    ];
    const routed = stripAnsi(component.render(110)[0] ?? "");
    expect(routed).toContain("auto → claude-sonnet-4-6 · high");

    // /route pin emits tea:route-state-changed and updates branch state (bare modelRef without "/" also handled)
    branch = [
      ...branch,
      {
        type: "custom",
        customType: VIRTUAL_MODEL_STATE_ENTRY,
        data: {
          provider: "tea",
          modelId: "auto",
          state: {
            tier: "economy",
            modelRef: "claude-haiku-4-5",
            thinkingLevel: "low",
            pin: "economy",
            lastReason: "pinned to economy",
            lastSource: "pin",
            history: [],
          },
        },
      },
    ];
    const beforeEmit = renderRequests;
    pi.events.emit("tea:route-state-changed", { routeId: "auto" });
    expect(renderRequests).toBe(beforeEmit + 1);
    const pinned = stripAnsi(component.render(110)[0] ?? "");
    expect(pinned).toContain("auto → claude-haiku-4-5 · low [pin:eco]");

    // session_shutdown unsubscribes from tea:route-state-changed
    for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
    expect(unsubscribed).toBe(true);
    const afterShutdown = renderRequests;
    pi.events.emit("tea:route-state-changed", { routeId: "auto" });
    expect(renderRequests).toBe(afterShutdown);
    component.dispose?.();
  });

  it("replaces Pi's placeholder with an actionable hint without masking a real model or a registry error", () => {
    let start!: (event: unknown, ctx: unknown) => void;
    let footer!: { render(width: number): string[]; dispose(): void };
    let providers = 0;
    const statuses = new Map<string, string>();
    class Registry {
      error = "";
      available: string[] = [];
      getError() { return this.error; }
      getAvailable() { return this.available; }
    }
    const pi = {
      on(event: string, handler: typeof start) { if (event === "session_start") start = handler; },
      registerCommand() {},
    } as unknown as ExtensionAPI;
    registerTuiFooterExtension(pi, {});
    const ctx = {
      cwd: "/repo", mode: "tui", hasUI: true,
      model: { provider: "unknown", id: "unknown", api: "unknown" },
      modelRegistry: new Registry(),
      sessionManager: { getSessionId: () => "fresh", getEntries: () => [] },
      ui: {
        setFooter(factory: (tui: unknown, theme: FooterThemeAdapter, data: unknown) => typeof footer) {
          footer = factory({ requestRender() {} }, COLOR_THEME, {
            getGitBranch: () => null, getExtensionStatuses: () => statuses,
            getAvailableProviderCount: () => providers, onBranchChange: () => () => {},
          });
        },
      },
    };
    start({}, ctx);
    const render = () => stripAnsi(footer.render(60)[0]!);
    expect(render()).toContain("No model · /login");
    ctx.modelRegistry.error = "invalid models.json";
    expect(render()).not.toContain("/login");
    ctx.modelRegistry.error = "";
    // /model refresh changes the registry before Pi updates its provider count.
    ctx.modelRegistry.available = ["demo/preview"];
    expect(render()).toContain("No model · /model");
    providers = 1;
    expect(render()).toContain("No model · /model");
    ctx.modelRegistry.available = [];
    expect(render()).toContain("No model · /login");
    ctx.model.api = "openai-completions";
    expect(render()).toContain("unknown");
    expect(render()).not.toContain("No model");
    ctx.model.api = "unknown";
    const advisor = "[Advisor: example/extended-model-preview]";
    statuses.set("tea-advisor", advisor);
    expect(render()).toContain(advisor);
    expect(render()).toContain("/login");
    ctx.modelRegistry.available = ["demo/preview"];
    expect(render()).toContain("/model");
    footer.dispose();
  });

  it("caches getContextUsage and getBranch across repeated renders when session leaf/model are unchanged", () => {
    let contextUsageCalls = 0;
    let branchCalls = 0;
    let leafId = "leaf-1";
    let entryCount = 2;
    let installedFactory:
      | ((tui: { requestRender(): void }, theme: typeof COLOR_THEME, footerData: unknown) => {
          render(width: number): string[];
          dispose?(): void;
        })
      | undefined;

    const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => void>>();
    const pi = {
      on(event: string, fn: (e: unknown, ctx: unknown) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      appendEntry() {},
      getThinkingLevel: () => "off",
      events: { on: () => () => {} },
    };
    registerTuiFooterExtension(pi as never, {});

    const ctx = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      model: { provider: "tea", id: "auto", api: "pi-virtual" },
      sessionManager: {
        getSessionId: () => "s-cache",
        getLeafId: () => leafId,
        getEntryCount: () => entryCount,
        getEntries: () => [],
        getBranch: () => {
          branchCalls += 1;
          return [];
        },
      },
      getContextUsage: () => {
        contextUsageCalls += 1;
        return { tokens: 1000, contextWindow: 100000, percent: 1 };
      },
      ui: {
        setFooter(fn: typeof installedFactory) {
          installedFactory = fn;
        },
      },
    };
    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    const comp = installedFactory!(
      { requestRender() {} },
      COLOR_THEME,
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map(),
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      },
    );

    const beforeBranch = branchCalls;
    comp.render(100);
    comp.render(100);
    comp.render(120);
    expect(branchCalls - beforeBranch).toBe(1);
    expect(contextUsageCalls).toBeGreaterThan(0);

    // Advancing leaf/entryCount invalidates cached virtualRoute branch scan cleanly
    leafId = "leaf-2";
    entryCount = 3;
    comp.render(100);
    expect(branchCalls - beforeBranch).toBe(2);
    comp.dispose?.();
  });

  it("keeps priority safety badges ([READONLY], [GIT-ALLOW], [GATE-BYPASS]) visible in compact footer at 40-60 cols even with wide model/virtual-route labels", () => {
    const badges: Array<[string, string]> = [
      ["tea-readonly", "[READONLY]"],
      ["tea-git-allow", "[GIT-ALLOW once]"],
      ["tea-gate-bypass", "[GATE-BYPASS once]"],
    ];
    for (const [key, badge] of badges) {
      for (const width of [40, 48, 54, 60]) {
        const linesLongModel = renderTeaFooterLines(
          {
            width,
            layout: "compact",
            cwd: "/workspace/my-project",
            gitBranch: "feature/narrow-pane",
            modelId: "claude-sonnet-4-5-20250929",
            provider: "anthropic",
            availableProviderCount: 2,
            modelSupportsReasoning: true,
            thinkingLevel: "high",
            usageTotals: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0 },
            tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
            extensionStatuses: new Map([[key, badge]]),
          },
          COLOR_THEME,
        );
        expect(linesLongModel).toHaveLength(1);
        expect(measureVisibleWidth(linesLongModel[0]!)).toBeLessThanOrEqual(width);
        const longPlain = stripAnsi(linesLongModel[0]!);
        expect(longPlain).toContain(badge);
        expect(longPlain).toContain("anthropic/");
        if (width <= 54) expect(longPlain).toContain("…");

        const linesVirtual = renderTeaFooterLines(
          {
            width,
            layout: "compact",
            cwd: "/workspace/my-project",
            gitBranch: "main",
            modelId: "smart",
            provider: "tea",
            availableProviderCount: 2,
            thinkingLevel: "off",
            virtualRoute: {
              routeId: "smart",
              physicalProvider: "anthropic",
              physicalModelId: "claude-sonnet-4-5-20250929",
              thinkingLevel: "medium",
              pin: "primary",
            },
            usageTotals: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0 },
            tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
            extensionStatuses: new Map([[key, badge]]),
          },
          COLOR_THEME,
        );
        expect(linesVirtual).toHaveLength(1);
        expect(measureVisibleWidth(linesVirtual[0]!)).toBeLessThanOrEqual(width);
        const virtualPlain = stripAnsi(linesVirtual[0]!);
        expect(virtualPlain).toContain(badge);
        expect(virtualPlain).toContain("smart →");
        expect(virtualPlain).toContain("…");
      }
    }
  });

  it("preserves newer footer requestRender when an older footer instance disposes out of order, and builds sensitive render keys", () => {
    const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => void>>();
    const routeListeners = new Set<() => void>();
    const factories: Array<
      (tui: { requestRender(): void }, theme: typeof COLOR_THEME, footerData: unknown) => {
        render(width: number): string[];
        dispose?(): void;
      }
    > = [];
    const pi = {
      on(event: string, fn: (e: unknown, ctx: unknown) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      appendEntry() {},
      getThinkingLevel: () => "medium",
      events: {
        on(_name: string, fn: () => void) {
          routeListeners.add(fn);
          return () => routeListeners.delete(fn);
        },
      },
    };
    registerTuiFooterExtension(pi as never, {});

    const ctx = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      model: { provider: "openai", id: "gpt-5", reasoning: true },
      sessionManager: {
        getSessionId: () => "s-dispose-race",
        getEntries: () => [],
        getBranch: () => [],
      },
      ui: {
        setFooter(fn: (typeof factories)[number] | undefined) {
          if (fn) factories.push(fn);
        },
      },
    };
    const footerData = {
      getGitBranch: () => "main",
      getExtensionStatuses: () => new Map(),
      getAvailableProviderCount: () => 1,
      onBranchChange: () => () => {},
    };

    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    let rendersA = 0;
    let rendersB = 0;
    const compA = factories[0]!({ requestRender: () => { rendersA += 1; } }, COLOR_THEME, footerData);
    // Simulate host mounting replacement component B before disposing old component A
    const compB = factories[0]!({ requestRender: () => { rendersB += 1; } }, COLOR_THEME, footerData);
    compA.dispose?.();

    for (const fn of handlers.get("message_start") ?? []) fn({ message: { role: "assistant" } }, ctx);
    for (const cb of routeListeners) cb();
    expect(rendersA).toBe(0);
    expect(rendersB).toBe(2);

    // Disposing the active component B stops subsequent renders cleanly
    compB.dispose?.();
    for (const cb of routeListeners) cb();
    expect(rendersB).toBe(2);

    // Extracted helpers keep delta extraction and render key invalidation exact
    expect(
      extractDeltaFromAssistantEvent({
        type: "text_delta",
        delta: "abc",
        partial: { role: "assistant", usage: { output: 42 } },
      }),
    ).toEqual({ delta: "abc", partialOutput: 42 });
    const baseKeyInput = {
      cwd: "/repo",
      gitBranch: "main",
      provider: "tea",
      modelId: "smart",
      availableProviderCount: 1,
      usageTotals: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
      tokenRate: { active: false, tokensPerSec: 12.34, estimated: false, ttftMs: 100 },
      extensionStatuses: new Map<string, string>(),
      layout: "compact",
    };
    expect(buildFooterRenderKey(baseKeyInput)).not.toBe(
      buildFooterRenderKey({
        ...baseKeyInput,
        virtualRoute: { routeId: "smart", physicalModelId: "gpt-5", pin: "primary" },
      }),
    );
  });

  it("updates compact and detailed footer context window immediately on TEA_SHAKE_CHANGED_EVENT, restores on undo, and unsubscribes on shutdown", () => {
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>();
    const bus = new Map<string, Set<(payload: unknown) => void>>();
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      appendEntry() {},
      getThinkingLevel: () => "off",
      events: {
        on(channel: string, fn: (payload: unknown) => void) {
          const set = bus.get(channel) ?? new Set();
          set.add(fn);
          bus.set(channel, set);
          return () => set.delete(fn);
        },
        emit(channel: string, payload: unknown) {
          for (const fn of bus.get(channel) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    registerTuiFooterExtension(pi, { NO_COLOR: "1" });

    let footerFactory: ((
      tui: { requestRender(): void; terminal?: { rows?: number } },
      theme: FooterThemeAdapter,
      data: { getGitBranch(): string | null; getExtensionStatuses(): Map<string, string>; getAvailableProviderCount(): number; onBranchChange(): () => void },
    ) => { render(w: number): string[]; dispose?(): void }) | undefined;

    const branch: Array<Record<string, unknown>> = [
      { type: "message", id: "u1", message: { role: "user", content: "inspect" } },
      {
        type: "message",
        id: "a1",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], usage: { input: 2_000, cacheRead: 157_500, output: 500 } },
      },
    ];
    let rawContextUsage = { tokens: 160_000, contextWindow: 200_000, percent: 80 };

    const ctx = {
      cwd: "/Users/dev/futuretea/tea",
      hasUI: true,
      mode: "tui",
      model: { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: false },
      sessionManager: {
        getSessionId: () => "s-shake-footer",
        getLeafId: () => branch.at(-1)?.id as string,
        getEntryCount: () => branch.length,
        getBranch: () => branch,
        getEntries: () => branch,
      },
      getContextUsage: () => rawContextUsage,
      ui: {
        setFooter(factory: typeof footerFactory) { footerFactory = factory; },
        notify() {},
      },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    let renderRequests = 0;
    const footerData = {
      getGitBranch: () => "main",
      getExtensionStatuses: () => new Map<string, string>(),
      getAvailableProviderCount: () => 1,
      onBranchChange: () => () => {},
    };
    const comp = footerFactory!(
      { requestRender: () => { renderRequests += 1; }, terminal: { rows: 30 } },
      COLOR_THEME,
      footerData,
    );

    // Pre-shake compact footer shows 80%
    expect(stripAnsi(comp.render(110)[0] ?? "")).toContain("80%");

    // Apply /shake freeing 60k tokens -> immediate requestRender and drop to 50%
    branch.push({
      type: "custom",
      id: "sh-1",
      customType: TEA_SHAKE_DELTA_ENTRY_TYPE,
      data: {
        kind: "apply",
        deltaId: "d1",
        at: 1000,
        mode: "auto",
        reason: "manual",
        ops: [{ kind: "thinking", fingerprint: "fp1" }],
        tokensBefore: 120_000,
        tokensAfter: 60_000,
        tokensFreed: 60_000,
      },
    });
    const beforeApply = renderRequests;
    pi.events.emit(TEA_SHAKE_CHANGED_EVENT, { kind: "apply", deltaId: "d1", reason: "manual", tokensFreed: 60_000 });
    expect(renderRequests).toBe(beforeApply + 1);
    const compactAfterShake = stripAnsi(comp.render(110)[0] ?? "");
    expect(compactAfterShake).toContain("50%");
    expect(compactAfterShake).not.toContain("80%");

    // Detailed footer also reflects 50% · 100k/200k (no stale 80% /compact warning)
    branch.push({ type: "custom", id: "fm-1", customType: "tea-footer-mode", data: { enabled: true, layout: "detailed" } });
    for (const fn of handlers.get("session_tree") ?? []) fn({}, ctx);
    const detailedComp = footerFactory!(
      { requestRender: () => { renderRequests += 1; }, terminal: { rows: 30 } },
      COLOR_THEME,
      footerData,
    );
    const detailedAfterShake = detailedComp.render(120).map(stripAnsi).join("\n");
    expect(detailedAfterShake).toContain("50%");
    expect(detailedAfterShake).toContain("100k/200k");
    expect(detailedAfterShake).not.toContain("/compact");

    // Undo /shake restores 80% · 160k/200k · /compact immediately
    branch.push({
      type: "custom",
      id: "sh-undo-1",
      customType: TEA_SHAKE_DELTA_ENTRY_TYPE,
      data: { kind: "undo", at: 2000, targetDeltaId: "d1" },
    });
    const beforeUndo = renderRequests;
    pi.events.emit(TEA_SHAKE_CHANGED_EVENT, { kind: "undo", targetDeltaId: "d1" });
    expect(renderRequests).toBe(beforeUndo + 1);
    const detailedAfterUndo = detailedComp.render(120).map(stripAnsi).join("\n");
    expect(detailedAfterUndo).toContain("80%");
    expect(detailedAfterUndo).toContain("160k/200k");
    expect(detailedAfterUndo).toContain("/compact");

    // Re-apply shake then receive fresh post-shake assistant usage -> exact provider reading without double subtraction
    branch.push({
      type: "custom",
      id: "sh-2",
      customType: TEA_SHAKE_DELTA_ENTRY_TYPE,
      data: {
        kind: "apply",
        deltaId: "d2",
        at: 3000,
        mode: "auto",
        reason: "manual",
        ops: [{ kind: "thinking", fingerprint: "fp2" }],
        tokensBefore: 120_000,
        tokensAfter: 60_000,
        tokensFreed: 60_000,
      },
    });
    branch.push({
      type: "message",
      id: "a2",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "fresh" }], usage: { input: 2_000, cacheRead: 102_000, output: 400 } },
    });
    rawContextUsage = { tokens: 104_400, contextWindow: 200_000, percent: 52.2 };
    const detailedAfterReply = detailedComp.render(120).map(stripAnsi).join("\n");
    expect(detailedAfterReply).toContain("52%");
    expect(detailedAfterReply).toContain("104k/200k");

    // session_shutdown unsubscribes TEA_SHAKE_CHANGED_EVENT cleanly (/reload hygiene)
    expect(bus.get(TEA_SHAKE_CHANGED_EVENT)?.size).toBe(1);
    for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
    expect(bus.get(TEA_SHAKE_CHANGED_EVENT)?.size).toBe(0);
    comp.dispose?.();
    detailedComp.dispose?.();
  });

  it("triggers and cleans up FooterEffectsTracker animation ticks on TEA_SHAKE_CHANGED_EVENT when effects are enabled", () => {
    vi.useFakeTimers();
    try {
      const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>();
      const bus = new Map<string, Set<(payload: unknown) => void>>();
      const pi = {
        on(event: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        registerCommand() {},
        appendEntry() {},
        getThinkingLevel: () => "off",
        events: {
          on(channel: string, fn: (payload: unknown) => void) {
            const set = bus.get(channel) ?? new Set();
            set.add(fn);
            bus.set(channel, set);
            return () => set.delete(fn);
          },
          emit(channel: string, payload: unknown) {
            for (const fn of bus.get(channel) ?? []) fn(payload);
          },
        },
      } as unknown as ExtensionAPI;

      registerTuiFooterExtension(pi, {});
      let footerFactory: ((
        tui: { requestRender(): void; terminal?: { rows?: number } },
        theme: FooterThemeAdapter,
        data: { getGitBranch(): string | null; getExtensionStatuses(): Map<string, string>; getAvailableProviderCount(): number; onBranchChange(): () => void },
      ) => { render(w: number): string[]; dispose?(): void }) | undefined;

      const branch: Array<Record<string, unknown>> = [
        {
          type: "message",
          id: "a1",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }], usage: { input: 2_000, cacheRead: 158_000, output: 0 } },
        },
      ];
      const ctx = {
        cwd: "/Users/dev/futuretea/tea",
        hasUI: true,
        mode: "tui",
        model: { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: false },
        sessionManager: {
          getSessionId: () => "s-shake-fx",
          getLeafId: () => branch.at(-1)?.id as string,
          getEntryCount: () => branch.length,
          getBranch: () => branch,
          getEntries: () => branch,
        },
        getContextUsage: () => ({ tokens: 160_000, contextWindow: 200_000, percent: 80 }),
        ui: {
          setFooter(factory: typeof footerFactory) { footerFactory = factory; },
          notify() {},
        },
      } as unknown as ExtensionContext;

      for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
      let renderRequests = 0;
      const comp = footerFactory!(
        { requestRender: () => { renderRequests += 1; }, terminal: { rows: 30 } },
        COLOR_THEME,
        { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
      );

      // Seed effects tracker at 80%
      comp.render(100);
      expect(vi.getTimerCount()).toBe(0);

      // Shake drops context from 80% to 50% -> triggers compact sweep animation frames that stop once finished
      branch.push({
        type: "custom",
        id: "sh-fx-1",
        customType: TEA_SHAKE_DELTA_ENTRY_TYPE,
        data: {
          kind: "apply",
          deltaId: "d-fx",
          at: Date.now(),
          mode: "auto",
          reason: "manual",
          ops: [{ kind: "thinking", fingerprint: "fp-fx" }],
          tokensBefore: 120_000,
          tokensAfter: 60_000,
          tokensFreed: 60_000,
        },
      });
      const before = renderRequests;
      pi.events.emit(TEA_SHAKE_CHANGED_EVENT, { kind: "apply", deltaId: "d-fx", reason: "manual", tokensFreed: 60_000 });
      expect(renderRequests).toBe(before + 1);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      vi.advanceTimersByTime(600);
      expect(renderRequests).toBeGreaterThan(before + 1);
      expect(vi.getTimerCount()).toBe(0);
      expect(stripAnsi(comp.render(100)[0] ?? "")).toContain("50%");

      for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
      expect(vi.getTimerCount()).toBe(0);
      comp.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });
});
