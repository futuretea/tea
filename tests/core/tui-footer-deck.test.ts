import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  TUI_EFFECTS_CHANGED_EVENT,
  TUI_OPEN_CONTEXT_PANEL_EVENT,
  TUI_OPEN_EFFORT_PICKER_EVENT,
  TUI_OPEN_MODEL_PICKER_EVENT,
} from "../../src/core/config/display-config.js";
import type { EffectsPreset } from "../../src/core/config-schema.js";
import { findMouseHit } from "../../src/core/tui/action-hint.js";
import { FooterEffectsTracker, STATIC_FOOTER_EFFECT_FRAME } from "../../src/core/tui/footer/effects.js";
import { extractPhaseFromAssistantEvent } from "../../src/core/tui/footer-usage.js";
import {
  type FooterHitBox,
  type FooterThemeAdapter,
  type FooterThemeColor,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
  measureVisibleWidth,
  renderTeaFooterLines,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { registerEffortExtension } from "../../src/extensions/effort-ext.js";
import { registerTuiFooterExtension } from "../../src/extensions/tui-footer-ext.js";

const DARK_TC_THEME: FooterThemeAdapter = {
  appearance: "dark",
  fg(color: FooterThemeColor, text: string) {
    const rgb: Record<FooterThemeColor, string> = {
      accent: "99;214;182",
      border: "88;106;118",
      borderAccent: "99;214;182",
      borderMuted: "62;81;90",
      success: "165;207;131",
      error: "255;136;133",
      warning: "244;190;106",
      muted: "178;190;200",
      dim: "150;164;174",
      text: "224;233;235",
    };
    return `\x1b[38;2;${rgb[color]}m${text}\x1b[0m`;
  },
  bold(text: string) {
    return `\x1b[1m${text}\x1b[0m`;
  },
  getFgAnsi(color: FooterThemeColor) {
    return color === "text" ? "\x1b[38;2;224;233;235m" : "\x1b[38;2;99;214;182m";
  },
};

const LIGHT_TC_THEME: FooterThemeAdapter = {
  appearance: "light",
  fg(color: FooterThemeColor, text: string) {
    const rgb: Record<FooterThemeColor, string> = {
      accent: "0;110;93",
      border: "125;147;157",
      borderAccent: "0;110;93",
      borderMuted: "163;181;189",
      success: "64;108;28",
      error: "181;45;59",
      warning: "137;84;0",
      muted: "76;84;85",
      dim: "94;102;103",
      text: "41;47;49",
    };
    return `\x1b[38;2;${rgb[color]}m${text}\x1b[0m`;
  },
  bold(text: string) {
    return `\x1b[1m${text}\x1b[0m`;
  },
  getFgAnsi(color: FooterThemeColor) {
    return color === "text" ? "\x1b[38;2;41;47;49m" : "\x1b[38;2;0;110;93m";
  },
};

describe("detailed footer 3-row Telemetry Deck", () => {
  it("renders rich 3-row deck across 80-160 cols and auto-folds cleanly to 2 rows on narrow panes or short viewports", () => {
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          usage: {
            input: 2_000,
            cacheRead: 0,
            cacheWrite: 38_000,
            output: 1_200,
            cost: { input: 0.006, cacheRead: 0, cacheWrite: 0.1425, output: 0.018, total: 0.1665 },
          },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          usage: {
            input: 2_000,
            cacheRead: 38_000,
            cacheWrite: 4_000,
            output: 2_000,
            cost: { input: 0.006, cacheRead: 0.0114, cacheWrite: 0.015, output: 0.03, total: 0.0624 },
          },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          usage: {
            input: 2_000,
            cacheRead: 42_000,
            cacheWrite: 0,
            output: 1_800,
            cost: { input: 0.006, cacheRead: 0.0126, cacheWrite: 0, output: 0.027, total: 0.0456 },
          },
        },
      },
      {
        type: "usage",
        kind: "subagent",
        usage: { input: 15_000, output: 3_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
      },
    ];
    const totals = extractSessionUsageTotals(entries);
    expect(totals.cacheSavedUsd).toBeGreaterThan(0.2);
    expect(totals.sidecarTokens).toBe(18_000);
    expect(totals.sidecarRequestCount).toBe(1);
    expect(totals.recentCacheSteps).toHaveLength(3);

    // Incremental accumulation matches full extraction across all new telemetry fields
    const inc = extractSessionUsageTotals(entries.slice(0, 2));
    accumulateSessionUsageEntries(inc, entries, 2);
    expect(inc).toEqual(totals);

    // Full 3-row deck at 80, 100, 120, 160 cols
    for (const width of [80, 100, 120, 160]) {
      const lines = renderTeaFooterLines(
        {
          width,
          terminalRows: 30,
          cwd: "/Users/dev/work/tea",
          homeDir: "/Users/dev",
          gitBranch: "main",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          modelSupportsReasoning: true,
          thinkingLevel: "high",
          availableProviderCount: 2,
          usageTotals: totals,
          contextUsage: { tokens: 88_000, contextWindow: 200_000, percent: 44 },
          tokenRate: { active: true, tokensPerSec: 86.4, estimated: false, ttftMs: 280 },
          liveTelemetry: { phase: "streaming", rateSamples: [42, 68, 84, 92, 88, 86], peakRate: 92, activeTools: 0 },
          extensionStatuses: new Map(),
          layout: "detailed",
          effects: { effectsMode: "power", effectsPreset: "jade", hoveredTarget: null, frame: STATIC_FOOTER_EFFECT_FRAME },
        },
        DARK_TC_THEME,
      );
      expect(lines).toHaveLength(3);
      for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      const plain = lines.map(stripAnsi);
      expect(plain[0]).toContain("● high");
      expect(plain[1]).toContain("STREAM");
      expect(plain[1]).toContain("86.4 tok/s");
      expect(plain[1]).toContain("in 143k");
      expect(plain[2]).toContain("Cache");
      expect(plain[2]).toContain("44%");
      if (width >= 120) {
        expect(plain[1]).toContain("3 reqs +1");
        expect(plain[1]).toContain("side 12%");
        expect(plain[2]).toContain("saved $0.22");
        expect(plain[2]).toContain("112k free");
      }
    }

    // Short terminal (< 20 rows) auto-folds cleanly to 2 rows even at 120 cols
    const shortLines = renderTeaFooterLines(
      {
        width: 120,
        terminalRows: 18,
        cwd: "/Users/dev/work/tea",
        homeDir: "/Users/dev",
        gitBranch: "main",
        modelId: "claude-sonnet-4-6",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        usageTotals: totals,
        contextUsage: { tokens: 88_000, contextWindow: 200_000, percent: 44 },
        tokenRate: { active: false, tokensPerSec: 60, estimated: false, ttftMs: 200 },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      DARK_TC_THEME,
    );
    expect(shortLines).toHaveLength(2);
    for (const line of shortLines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(120);

    // Width < 72 auto-folds to 2 rows across 16..71 cols
    for (const width of [16, 32, 40, 60, 71]) {
      const folded = renderTeaFooterLines(
        {
          width,
          cwd: "/Users/dev/work/tea",
          homeDir: "/Users/dev",
          gitBranch: "main",
          modelId: "claude-sonnet-4-6",
          modelSupportsReasoning: true,
          thinkingLevel: "high",
          usageTotals: totals,
          contextUsage: { tokens: 88_000, contextWindow: 200_000, percent: 44 },
          tokenRate: { active: false, tokensPerSec: 60, estimated: false, ttftMs: 200 },
          extensionStatuses: new Map(),
          layout: "detailed",
        },
        DARK_TC_THEME,
      );
      expect(folded).toHaveLength(2);
      for (const line of folded) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  it("surfaces Turn-0 ready baseline, prefix drift & avoidable miss alerts, and never fabricates cache savings without provider cost rates", () => {
    const turn0 = renderTeaFooterLines(
      {
        width: 120,
        cwd: "/repo",
        gitBranch: "main",
        modelId: "claude-sonnet-4-6",
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: null, contextWindow: 200_000, percent: null },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      DARK_TC_THEME,
    );
    expect(turn0).toHaveLength(3);
    expect(stripAnsi(turn0[1]!)).toContain("○ READY");
    expect(stripAnsi(turn0[1]!)).toContain("0 tok · $0.000");
    expect(stripAnsi(turn0[2]!)).toContain("◌ Cache -- · ready");

    // Unitemized, omitted, or unpriced (0) cost.cacheRead must NOT invent cacheSavedUsd
    const unitemized = extractSessionUsageTotals([
      {
        type: "message",
        message: { role: "assistant", provider: "custom", model: "m1", usage: { input: 1000, cacheRead: 50_000, output: 500, cost: { total: 0.05 } } },
      },
    ]);
    expect(unitemized.cacheSavedUsd).toBeUndefined();

    const omittedCacheReadCost = extractSessionUsageTotals([
      {
        type: "message",
        message: { role: "assistant", provider: "custom", model: "m2", usage: { input: 2000, cacheRead: 40_000, output: 500, cost: { input: 0.006, total: 0.02 } } },
      },
    ]);
    expect(omittedCacheReadCost.cacheSavedUsd).toBeUndefined();

    const coldThenCostless = extractSessionUsageTotals([
      {
        type: "message",
        message: { role: "assistant", provider: "custom", model: "m3", usage: { input: 2000, cacheRead: 0, cacheWrite: 38_000, output: 500, cost: { input: 0.006, cacheRead: 0, total: 0.1 } } },
      },
      {
        type: "message",
        message: { role: "assistant", provider: "custom", model: "m3", usage: { input: 0, cacheRead: 40_000, output: 500 } },
      },
    ]);
    expect(coldThenCostless.cacheSavedUsd).toBeUndefined();

    const unpricedZeroCacheRead = extractSessionUsageTotals([
      {
        type: "message",
        message: { role: "assistant", provider: "bedrock", model: "deepseek", usage: { input: 2000, cacheRead: 40_000, output: 500, cost: { input: 0.006, cacheRead: 0, total: 0.01 } } },
      },
    ]);
    expect(unpricedZeroCacheRead.cacheSavedUsd).toBeUndefined();

    // Avoidable miss + prefixDrift surface explicit warnings on Row 3
    const driftTotals = extractSessionUsageTotals([
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", usage: { input: 1_000, cacheRead: 0, cacheWrite: 49_000, output: 500 } },
      },
      {
        type: "message",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", usage: { input: 30_000, cacheRead: 10_000, cacheWrite: 12_000, output: 500 } },
      },
      { type: "custom", customType: "tea-turn-timing", data: { prefixDrift: "tools" } },
    ]);
    expect(driftTotals.latestStepAvoidableMiss).toBe(true);
    expect(driftTotals.latestMissTokens).toBe(40_000);
    expect(driftTotals.latestPrefixDrift).toBe("tools");

    const driftLines = renderTeaFooterLines(
      {
        width: 120,
        cwd: "/repo",
        gitBranch: "main",
        modelId: "claude-sonnet-4-6",
        usageTotals: driftTotals,
        contextUsage: { tokens: 160_000, contextWindow: 200_000, percent: 80 },
        tokenRate: { active: false, tokensPerSec: 45, estimated: false, ttftMs: 300 },
        extensionStatuses: new Map(),
        layout: "detailed",
      },
      DARK_TC_THEME,
    );
    expect(stripAnsi(driftLines[2]!)).toContain("drift:tools");
    expect(stripAnsi(driftLines[2]!)).toContain("miss 40k");
    expect(stripAnsi(driftLines[2]!)).toContain("/compact");
  });

  it("tracks live streaming phases and rolling rate samples while keeping TokenRateTracker.getSnapshot() unchanged", () => {
    let now = 1_000;
    const tracker = new TokenRateTracker(() => now);
    expect(tracker.getLiveTelemetry()).toEqual({ phase: "idle", rateSamples: [], peakRate: 0, activeTools: 0 });
    expect(extractPhaseFromAssistantEvent({ type: "thinking_delta" })).toBe("thinking");
    expect(extractPhaseFromAssistantEvent({ type: "text_delta" })).toBe("streaming");
    expect(extractPhaseFromAssistantEvent({ type: "toolcall_start" })).toBe("tool");

    tracker.onStreamStart();
    expect(tracker.getLiveTelemetry().phase).toBe("waiting");

    now = 1_200;
    tracker.onStreamDelta("think", undefined, "thinking");
    expect(tracker.getLiveTelemetry().phase).toBe("thinking");

    now = 1_450;
    tracker.onStreamDelta("a".repeat(80), 25, "streaming");
    now = 1_700;
    tracker.onStreamDelta("b".repeat(80), 55, "streaming");
    const live = tracker.getLiveTelemetry();
    expect(live.phase).toBe("streaming");
    expect(live.rateSamples.length).toBeGreaterThanOrEqual(2);
    expect(live.peakRate).toBeGreaterThan(0);

    // Tool execution phase tracks active tool count and settles cleanly on onAgentEnd
    tracker.onStreamEnd(60);
    expect(tracker.getLiveTelemetry().phase).toBe("idle");
    tracker.onToolStart();
    tracker.onToolStart();
    expect(tracker.getLiveTelemetry()).toMatchObject({ phase: "tool", activeTools: 2 });
    tracker.onToolEnd();
    expect(tracker.getLiveTelemetry()).toMatchObject({ phase: "tool", activeTools: 1 });
    tracker.onAgentEnd();
    expect(tracker.getLiveTelemetry()).toMatchObject({ phase: "idle", activeTools: 0 });
  });

  it("adapts OKLCH effects across all 4 presets in dark/light themes and enforces zero timers when idle or off", () => {
    let clock = 10_000;
    const fx = new FooterEffectsTracker(() => clock);
    expect(fx.getNextDelayMs("power", clock, false)).toBeNull();
    expect(fx.getNextDelayMs("power", clock, true)).toBe(140);
    expect(fx.getNextDelayMs("subtle", clock, true)).toBe(240);
    expect(fx.getNextDelayMs("off", clock, true)).toBeNull();

    // Effort change flash runs finitely for 420ms then settles back to zero timers
    expect(fx.observeEffortChange("power", clock)).toBe(true);
    expect(fx.getNextDelayMs("power", clock, false)).toBeLessThanOrEqual(72);
    const midEffort = fx.evaluate("power", false, clock + 120);
    expect(midEffort.active).toBe(true);
    expect(midEffort.effortAnimProgress).toBeGreaterThan(0);
    expect(midEffort.effortAnimProgress).toBeLessThan(1);
    expect(fx.getNextDelayMs("power", clock + 500, false)).toBeNull();

    // Distinct OKLCH output across presets in both dark and light themes without width overflow
    const renderedByPreset = new Map<EffectsPreset, string>();
    for (const preset of ["jade", "fireworks", "flames", "magic"] as const) {
      for (const theme of [DARK_TC_THEME, LIGHT_TC_THEME]) {
        const lines = renderTeaFooterLines(
          {
            width: 120,
            cwd: "/work/tea",
            gitBranch: "main",
            modelId: "claude-sonnet-4-6",
            modelSupportsReasoning: true,
            thinkingLevel: "xhigh",
            usageTotals: {
              input: 2_000, output: 1_000, cacheRead: 38_000, cacheWrite: 0, cost: 0.05,
              mainRequestCount: 3, mainCacheHitRate: 95, recentCacheSteps: [{ hitRate: 90 }, { hitRate: 95 }],
            },
            contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
            tokenRate: { active: true, tokensPerSec: 92, estimated: false, ttftMs: 250 },
            liveTelemetry: { phase: "streaming", rateSamples: [40, 70, 92], peakRate: 92, activeTools: 0 },
            extensionStatuses: new Map(),
            layout: "detailed",
            effects: {
              effectsMode: "power",
              effectsPreset: preset,
              hoveredTarget: null,
              frame: { ...midEffort, liveTick: 3, streamPhase: 1 },
            },
          },
          theme,
        );
        expect(lines).toHaveLength(3);
        for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(120);
        expect(lines.join("\n")).toContain("\x1b[38;2;");
        if (theme === DARK_TC_THEME) renderedByPreset.set(preset, lines.join("\n"));
      }
    }
    expect(renderedByPreset.get("jade")).not.toBe(renderedByPreset.get("flames"));
    expect(renderedByPreset.get("fireworks")).not.toBe(renderedByPreset.get("magic"));
  });

  it("emits exact hitboxes for model, effort, usage, and ctx and routes clicks cleanly with modal guard and /reload cleanup", async () => {
    // 1. Verify exact hitbox coordinates across all 4 zones in detailed deck
    let boxes: readonly FooterHitBox[] = [];
    const lines = renderTeaFooterLines(
      {
        width: 120,
        cwd: "/work/tea",
        gitBranch: "main",
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        availableProviderCount: 2,
        usageTotals: {
          input: 4_000, output: 2_000, cacheRead: 36_000, cacheWrite: 0, cost: 0.042,
          mainRequestCount: 3, mainCacheHitRate: 90,
        },
        contextUsage: { tokens: 84_000, contextWindow: 200_000, percent: 42 },
        tokenRate: { active: false, tokensPerSec: 50, estimated: false, ttftMs: 250 },
        extensionStatuses: new Map(),
        layout: "detailed",
        effects: {
          effectsMode: "off",
          hoveredTarget: null,
          frame: STATIC_FOOTER_EFFECT_FRAME,
          onHitBoxes: (b) => { boxes = b; },
        },
      },
      DARK_TC_THEME,
    );

    const modelBox = boxes.find((b) => b.value === "model");
    const effortBox = boxes.find((b) => b.value === "effort");
    const usageBoxes = boxes.filter((b) => b.value === "usage");
    const ctxBox = boxes.find((b) => b.value === "ctx");
    expect(modelBox).toBeDefined();
    expect(effortBox).toBeDefined();
    expect(usageBoxes.length).toBe(2);
    expect(ctxBox).toBeDefined();

    expect(stripAnsi(lines[modelBox!.row]!).slice(modelBox!.startX, modelBox!.endX)).toContain("claude-sonnet-4-6");
    expect(stripAnsi(lines[effortBox!.row]!).slice(effortBox!.startX, effortBox!.endX)).toContain("● high");
    expect(stripAnsi(lines[usageBoxes[0]!.row]!).slice(usageBoxes[0]!.startX, usageBoxes[0]!.endX)).toContain("$0.042");
    expect(stripAnsi(lines[usageBoxes[1]!.row]!).slice(usageBoxes[1]!.startX, usageBoxes[1]!.endX)).toContain("Cache 90%");
    expect(stripAnsi(lines[ctxBox!.row]!).slice(ctxBox!.startX, ctxBox!.endX)).toContain("42%");
    expect(findMouseHit(boxes, modelBox!.startX + 1, modelBox!.row)).toBe("model");
    expect(findMouseHit(boxes, effortBox!.startX + 1, effortBox!.row)).toBe("effort");

    // 2. End-to-end footer -> effort-ext click routing + modal guard + live preset bus + /reload cleanup
    const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
    const bus = new Map<string, Set<(payload: unknown) => void>>();
    const emitted: Array<{ ch: string; payload: unknown }> = [];
    const notifications: string[] = [];
    let footerFactory: ((tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, data: unknown) => {
      render(w: number): string[];
      handleMouse?(ev: unknown): { handled?: boolean; render?: boolean } | undefined;
      dispose?(): void;
    }) | undefined;

    const pi = {
      on: (ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) => {
        handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
      },
      registerCommand() {},
      appendEntry() {},
      getThinkingLevel: () => "high",
      setThinkingLevel() {},
      events: {
        on(ch: string, fn: (payload: unknown) => void) {
          const set = bus.get(ch) ?? new Set();
          set.add(fn);
          bus.set(ch, set);
          return () => set.delete(fn);
        },
        emit(ch: string, payload: unknown) {
          emitted.push({ ch, payload });
          for (const fn of bus.get(ch) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    const env: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color" };
    delete env.NO_COLOR;
    registerEffortExtension(pi, env);
    registerTuiFooterExtension(pi, env);

    const branch = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "detailed" } }];
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: "/work/tea",
      model: { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: false },
      modelRegistry: { getAll: () => [], getAvailable: () => [], hasConfiguredAuth: () => false, getError: () => "" },
      getContextUsage: () => ({ tokens: 84_000, contextWindow: 200_000, percent: 42 }),
      sessionManager: { getSessionId: () => "s-deck", getEntries: () => branch, getBranch: () => branch },
      ui: {
        notify: (msg: string) => { notifications.push(msg); },
        setFooter: (factory: typeof footerFactory) => { footerFactory = factory; },
      },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
    const renderSpy = vi.fn();
    const comp = footerFactory!(
      { requestRender: renderSpy, terminal: { rows: 32 } },
      DARK_TC_THEME,
      { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
    );

    const rendered = comp.render(120);
    expect(rendered).toHaveLength(3);
    const modelX = stripAnsi(rendered[0]!).indexOf("claude-sonnet-4-6");
    expect(modelX).toBeGreaterThan(0);

    // Click model while idle -> emits TUI_OPEN_MODEL_PICKER_EVENT and reaches effort-ext (empty registry notifies /login)
    comp.handleMouse?.({ type: "click", button: "left", x: modelX + 2, y: 0 });
    await Promise.resolve();
    expect(emitted.some((e) => e.ch === TUI_OPEN_MODEL_PICKER_EVENT)).toBe(true);
    expect(notifications.some((m) => m.includes("No models available"))).toBe(true);

    // Modal guard: while unrelated ui_prompt_start is open, clicking model is ignored by effort-ext;
    // overlapping own prompt closing must NOT strand otherPromptDepth when ui_prompt_end arrives
    const notesBeforeModal = notifications.length;
    for (const fn of handlers.get("ui_prompt_start") ?? []) await fn({}, ctx);
    comp.handleMouse?.({ type: "click", button: "left", x: modelX + 2, y: 0 });
    await Promise.resolve();
    expect(notifications.length).toBe(notesBeforeModal);
    let resolveSelect!: () => void;
    const effortCtx = {
      ...ctx,
      model: { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: true },
      ui: {
        ...ctx.ui,
        select: () => new Promise<string | undefined>((resolve) => { resolveSelect = () => resolve(undefined); }),
      },
    } as unknown as ExtensionContext;
    // Close unrelated modal via ui_prompt_end while another own prompt is active via model_select
    const selectPrompts = (handlers.get("model_select") ?? []).map((fn) =>
      fn({ source: "set", model: { provider: "anthropic", id: "claude-sonnet-4-6" } }, effortCtx),
    );
    for (const fn of handlers.get("ui_prompt_end") ?? []) await fn({}, ctx);
    resolveSelect?.();
    await Promise.all(selectPrompts);
    // Subsequent model click must still work (otherPromptDepth drained cleanly to 0)
    const notesAfterModal = notifications.length;
    comp.handleMouse?.({ type: "click", button: "left", x: modelX + 2, y: 0 });
    await Promise.resolve();
    expect(notifications.length).toBeGreaterThan(notesAfterModal);

    // Direct effort click emits TUI_OPEN_EFFORT_PICKER_EVENT and notifies fixed effort cleanly for non-reasoning model
    pi.events.emit(TUI_OPEN_EFFORT_PICKER_EVENT, { ctx });
    await Promise.resolve();
    expect(notifications.some((m) => m.includes("does not support adjustable effort"))).toBe(true);

    // Streaming + session_tree must reset rateSamples/tok/s/phase back to READY/idle and cancel live timers
    vi.useFakeTimers();
    try {
      for (const fn of handlers.get("message_start") ?? []) await fn({ message: { role: "assistant" } }, ctx);
      for (const fn of handlers.get("message_update") ?? []) {
        await fn({ assistantMessageEvent: { type: "text_delta", delta: "hello world".repeat(10) } }, ctx);
      }
      expect(stripAnsi(comp.render(120)[1]!)).toContain("STREAM");
      for (const fn of handlers.get("session_tree") ?? []) await fn({}, ctx);
      const afterTree = comp.render(120);
      expect(stripAnsi(afterTree[1]!)).toContain("READY");
      expect(stripAnsi(afterTree[1]!)).toContain("-- tok/s");
      // Advancing timers after session_tree produces zero leaked ticks on the live TUI handle
      const rendersAfterTree = renderSpy.mock.calls.length;
      vi.advanceTimersByTime(1_000);
      expect(renderSpy.mock.calls.length).toBe(rendersAfterTree);
    } finally {
      vi.useRealTimers();
    }

    // Hovering ctx at critical 95% preserves error hue (does NOT turn accent/green)
    const critLines = renderTeaFooterLines(
      {
        width: 120,
        cwd: "/work/tea",
        gitBranch: "main",
        modelId: "claude-sonnet-4-6",
        usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        contextUsage: { tokens: 190_000, contextWindow: 200_000, percent: 95 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map(),
        layout: "detailed",
        effects: { effectsMode: "off", hoveredTarget: "ctx", frame: STATIC_FOOTER_EFFECT_FRAME },
      },
      {
        fg: (c, t) => `<${c}>${t}</${c}>`,
        bold: (t) => `<b>${t}</b>`,
      },
    );
    expect(critLines[2]).toContain("<b><error> 95%</error></b>");
    expect(critLines[2]).not.toContain("<accent> 95%</accent>");

    // Live preset change via bus re-renders immediately
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { mode: "power", preset: "flames", enabled: true });
    expect(comp.render(120)).toHaveLength(3);

    // Click context hotzone emits TUI_OPEN_CONTEXT_PANEL_EVENT { tab: "context" }
    const ctxX = stripAnsi(rendered[2]!).indexOf("42%");
    comp.handleMouse?.({ type: "click", button: "left", x: ctxX, y: 2 });
    expect(emitted.at(-1)).toMatchObject({ ch: TUI_OPEN_CONTEXT_PANEL_EVENT, payload: { tab: "context" } });

    // session_shutdown unsubscribes all bus listeners cleanly for /reload idempotency
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    expect(bus.get(TUI_OPEN_MODEL_PICKER_EVENT)?.size ?? 0).toBe(0);
    expect(bus.get(TUI_OPEN_EFFORT_PICKER_EVENT)?.size ?? 0).toBe(0);
    expect(bus.get(TUI_EFFECTS_CHANGED_EVENT)?.size ?? 0).toBe(0);
    comp.dispose?.();
  });
});
