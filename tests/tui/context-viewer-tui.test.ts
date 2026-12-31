import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { TUI_OPEN_CONTEXT_PANEL_EVENT } from "../../src/core/config/display-config.js";
import { renderContextViewerPanel } from "../../src/core/tui/context/panel-render.js";
import { type ContextViewerHitMap, ContextViewerPanelState } from "../../src/core/tui/context/panel-state.js";
import { buildContextViewerSnapshot } from "../../src/core/tui/context/snapshot.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui/tui-primitives.js";
import { registerContextViewerExtension } from "../../src/extensions/tui/context/index.js";
import { TeaContextViewerPanel } from "../../src/extensions/tui/context/panel-host.js";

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

function makeSnapshot() {
  return buildContextViewerSnapshot({
    modelLabel: "anthropic/claude-sonnet-4",
    usage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
    activeToolNames: ["read", "bash"],
    allTools: [
      {
        name: "read",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" } } } as never,
        exposure: "direct",
        sourceInfo: { source: "builtin", scope: "builtin" } as never,
      },
      {
        name: "bash",
        description: "Execute shell command with long description ".repeat(15),
        parameters: { type: "object", properties: { command: { type: "string" } } } as never,
        exposure: "direct",
        sourceInfo: { source: "builtin", scope: "builtin" } as never,
      },
    ],
    sessionMessages: [
      {
        role: "system",
        sections: {
          preamble: "You are a coding assistant.",
          project_context: '<project_instructions path="/repo/AGENTS.md">\nRule line 1\nRule line 2\n</project_instructions>',
        },
        content: "",
        timestamp: 1,
      },
      { role: "user", content: "Short question" },
      { role: "assistant", content: [{ type: "text", text: "Line\n".repeat(40) }] },
    ],
  });
}

describe("/context inline TUI panel", () => {
  it("keeps usage and remaining capacity ahead of long model and tool labels", () => {
    const data = {
      ...makeSnapshot(),
      modelLabel: "anthropic/claude-sonnet-4-20250514",
      activeToolCount: 18, inactiveToolCount: 8,
      usage: { tokens: 128_000, contextWindow: 200_000, percent: null },
    };
    const state = new ContextViewerPanelState(data);
    for (const width of [60, 80, 100, 120, 160]) {
      const lines = renderContextViewerPanel(state, width, ANSI_THEME, { terminalRows: 24 }).map(stripAnsi);
      expect(lines[1]).toContain("128k / 200k tok (64.0%)");
      expect(lines[1]).toContain("72k remaining");
      expect(lines.join("\n")).toContain(data.modelLabel);
      const firstRow = lines.findIndex((line) => line.includes("› System Prompt"));
      expect(lines[firstRow - 1]).toBe("");
      expect(lines.at(-3)).toBe("");
      expect(lines.at(-2)).toContain("Esc close");
      expect(lines.at(-1)).toMatch(/^ ╌+$/);
      if (width >= 80) expect(lines.join("\n")).toContain("18 active tools (8 inactive)");
      expect(lines.every((line) => measureVisibleWidth(line) <= width)).toBe(true);
    }
  });

  it("keeps the selection and exit hint visible in a short overview", () => {
    const state = new ContextViewerPanelState(makeSnapshot());
    for (let i = 0; i < 3; i++) state.handleInput("j");
    const rows = renderContextViewerPanel(state, 60, ANSI_THEME, { terminalRows: 8 }).map(stripAnsi);
    // Fullscreen reserves a transcript row and two detailed footer rows.
    expect(rows.length).toBeLessThanOrEqual(5);
    expect(rows[1]).toContain("180k remaining");
    expect(rows.join("\n")).toContain("› Tools (2)");
    expect(rows.join("\n")).toContain("Esc close");
  });

  it("distinguishes local estimates, a zero reading, and unknown capacity", () => {
    const data = { ...makeSnapshot(), estimatedTotalTokens: 10_000 };
    const render = (usage?: typeof data.usage) => renderContextViewerPanel(
      new ContextViewerPanelState({ ...data, usage }), 60, ANSI_THEME,
    ).map(stripAnsi);
    const unknown = render();
    expect(unknown[1]).toContain("~10k tok (est)");
    expect(unknown[1]).toContain("Capacity unknown");
    expect(unknown.join("\n")).not.toMatch(/[█▓▒░]|remaining/);
    const estimated = render({ tokens: null, contextWindow: 100_000, percent: null });
    expect(estimated[1]).toContain("~10k / 100k tok (10.0% est)");
    expect(estimated[1]).toContain("~90k remaining");
    expect(estimated[2]).toMatch(/[█▓▒░]/);
    const empty = render({ tokens: 0, contextWindow: 100_000, percent: 0 });
    expect(empty[1]).toContain("0 / 100k tok (0.0%)");
    expect(empty[2]).not.toMatch(/[█▓▒░]/);
    expect(render({ tokens: 110_000, contextWindow: 100_000, percent: 110 })[1]).toContain(" 0 remaining");
  });

  it("supports Overview -> Category -> Detail navigation, sort toggle, mouse hover/click, and width clamping", () => {
    const state = new ContextViewerPanelState(makeSnapshot());
    const hitMapRef: { current: { readonly rowMap: ReadonlyMap<number, number> } | null } = { current: null };
    const overviewLines = renderContextViewerPanel(state, 72, ANSI_THEME, {
      terminalRows: 24,
      onHitMap: (m) => { hitMapRef.current = m; },
    });
    expect(overviewLines.every((l) => measureVisibleWidth(l) <= 72)).toBe(true);
    const plainOverview = overviewLines.map(stripAnsi).join("\n");
    expect(plainOverview).toContain("Context Breakdown");
    expect(plainOverview).toContain("20k / 200k tok (10.0%)");
    expect(plainOverview).toContain("Tools (2)");

    // Cannot open empty category (Skills has 0 items)
    const skillsIdx = state.snapshot.data.categories.findIndex((c) => c.id === "skills");
    expect(state.openCategoryAt(skillsIdx)).toBe(false);
    expect(state.snapshot.view).toBe("overview");

    // Click Tools category via hitMap
    const toolsIdx = state.snapshot.data.categories.findIndex((c) => c.id === "tools");
    const toolsRow = [...(hitMapRef.current?.rowMap.entries() ?? [])].find(([, idx]) => idx === toolsIdx)?.[0];
    expect(toolsRow).toBeDefined();
    const clickRes = state.handleMouse({ type: "click", button: "left", x: 5, y: toolsRow }, hitMapRef.current);
    expect(clickRes.render).toBe(true);
    expect(state.snapshot.view).toBe("category");

    // Default sort is by tokens desc: bash has a longer description than read
    expect(state.snapshot.sortedItems.map((i) => i.label)).toEqual(["bash", "read"]);
    // Press 'o' to switch to chronological order
    state.handleInput("o");
    expect(state.snapshot.sortMode).toBe("order");
    expect(state.snapshot.sortedItems.map((i) => i.label)).toEqual(["read", "bash"]);

    // Drill into item detail
    state.handleInput("\r");
    expect(state.snapshot.view).toBe("detail");
    const detailLines = renderContextViewerPanel(state, 60, ANSI_THEME, { terminalRows: 20 });
    expect(detailLines.every((l) => measureVisibleWidth(l) <= 60)).toBe(true);
    expect(detailLines.map(stripAnsi).join("\n")).toContain("Tools · read");

    // Esc steps back Detail -> Category -> Overview -> close
    expect(state.handleInput("\x1b")).toBeNull();
    expect(state.snapshot.view).toBe("category");
    expect(state.handleInput("\x1b")).toBeNull();
    expect(state.snapshot.view).toBe("overview");
    expect(state.handleInput("\x1b")).toEqual({ kind: "close" });
  });

  it("mounts inline ui.custom with capturesViewportInput=true, falls back outside TUI, and cleans up on session_tree/abort", async () => {
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, spec);
      },
      getActiveTools: () => ["read"],
      getAllTools: () => [
        {
          name: "read",
          description: "Read file",
          parameters: { type: "object" } as never,
          exposure: "direct",
          sourceInfo: { source: "builtin", scope: "builtin" } as never,
        },
      ],
    } as unknown as ExtensionAPI;

    registerContextViewerExtension(pi);
    const cmd = commands.get("context");
    expect(cmd).toBeDefined();

    // Non-TUI mode falls back to plain-text notification
    const notices: string[] = [];
    const printCtx = {
      mode: "print",
      hasUI: false,
      model: { provider: "test", id: "m1" },
      getSystemPrompt: () => "Prompt",
      getContextUsage: () => undefined,
      sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
      ui: { notify: (msg: string) => notices.push(msg) },
    } as unknown as ExtensionContext;
    await cmd!.handler("", printCtx);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("[context] test/m1");

    // Interactive TUI mode mounts inline panel without overlay and closes cleanly on session_tree
    let mountedPanel: TeaContextViewerPanel | null = null;
    let customDone: ((v: unknown) => void) | null = null;
    let customOptions: unknown;
    const tuiCtx = {
      mode: "tui",
      hasUI: true,
      model: { provider: "test", id: "m1" },
      getSystemPrompt: () => "Prompt",
      getContextUsage: () => ({ tokens: 500, contextWindow: 100_000, percent: 0.5 }),
      sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
      ui: {
        notify: (msg: string) => notices.push(msg),
        custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaContextViewerPanel, opts?: unknown) => {
          customOptions = opts;
          return new Promise((resolve) => {
            customDone = resolve;
            mountedPanel = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, resolve);
          });
        },
      },
    } as unknown as ExtensionContext;

    const runPromise = cmd!.handler("", tuiCtx);
    expect(mountedPanel).toBeInstanceOf(TeaContextViewerPanel);
    expect(mountedPanel!.capturesViewportInput).toBe(true);
    expect(customOptions).toBeUndefined();
    expect(customDone).not.toBeNull();

    // Emitting session_tree force-closes the active panel
    for (const fn of handlers.get("session_tree") ?? []) fn({}, tuiCtx);
    await runPromise;

    const noModel = cmd!.handler("", {
      ...tuiCtx, model: { provider: "unknown", id: "unknown", api: "unknown" }, getContextUsage: () => undefined,
    } as unknown as ExtensionContext);
    const overview = mountedPanel!.render(80).map(stripAnsi).join("\n");
    expect(overview).not.toContain("unknown/unknown");
    expect(overview).toContain("Capacity unknown");
    mountedPanel!.handleInput("q");
    await noModel;

    // Pre-aborted signal returns immediately without mounting
    const ac = new AbortController();
    ac.abort();
    let mountCount = 0;
    const abortedCtx = {
      ...tuiCtx,
      signal: ac.signal,
      ui: {
        notify: () => {},
        custom: async () => { mountCount += 1; },
      },
    } as unknown as ExtensionContext;
    await cmd!.handler("", abortedCtx);
    expect(mountCount).toBe(0);
  });

  it("renders dual tabs (Context Breakdown + Usage & Cache), bar color legend, sparkline, expandable sources, and footer event toggling", async () => {
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: 1_700_000_000_000,
          usage: { input: 500, cacheRead: 0, cacheWrite: 19_500, output: 400, cost: { input: 0.001, cacheRead: 0, cacheWrite: 0.07, output: 0.006, total: 0.077 } },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: 1_700_000_060_000,
          usage: { input: 1_000, cacheRead: 20_000, cacheWrite: 1_000, output: 500, cost: { input: 0.003, cacheRead: 0.006, cacheWrite: 0.00375, output: 0.0075, total: 0.02025 } },
        },
      },
      {
        type: "usage",
        kind: "subagent",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        note: "@explorer r1",
        usage: { input: 3_000, cacheRead: 0, cacheWrite: 0, output: 400, cost: { total: 0.004 } },
      },
    ];
    const snapshot = buildContextViewerSnapshot({
      modelLabel: "anthropic/claude-sonnet-4-6",
      usage: { tokens: 150_000, contextWindow: 200_000, percent: 75 },
      activeToolNames: ["read", "bash"],
      sessionMessages: [
        { role: "user", content: "Investigate cache hit rate" },
        { role: "assistant", content: [{ type: "text", text: "Checking now." }] },
      ],
      sessionEntries: entries,
    });
    const state = new ContextViewerPanelState(snapshot);
    const hitMapRef: { current: ContextViewerHitMap | null } = { current: null };

    // Tab 1: Context tab shows clickable tabs, bar legend, and >=70% /compact hint
    const ctxLines = renderContextViewerPanel(state, 96, ANSI_THEME, {
      terminalRows: 24,
      onHitMap: (m) => { hitMapRef.current = m; },
    });
    const ctxPlain = ctxLines.map(stripAnsi).join("\n");
    expect(ctxPlain).toContain("● Context Breakdown");
    expect(ctxPlain).toContain("Usage & Cache");
    expect(ctxPlain).toContain("/compact");
    expect(ctxPlain).toMatch(/[█▓▒░] \w+ \d+%/);
    expect(ctxLines.every((l) => measureVisibleWidth(l) <= 96)).toBe(true);

    // Hovering Usage tab highlights without switching; clicking switches to Usage & Cache tab
    const usageTabHit = hitMapRef.current?.tabHits?.find((t) => t.value === "usage");
    expect(usageTabHit).toBeDefined();
    state.handleMouse({ type: "move", x: usageTabHit!.startX + 1, y: 0 }, hitMapRef.current);
    expect(state.snapshot.tab).toBe("context");
    expect(state.snapshot.hoveredTab).toBe("usage");

    state.handleMouse({ type: "click", button: "left", x: usageTabHit!.startX + 1, y: 0 }, hitMapRef.current);
    expect(state.snapshot.tab).toBe("usage");

    for (const width of [40, 60, 80, 100, 120]) {
      const usageLines = renderContextViewerPanel(state, width, ANSI_THEME, {
        terminalRows: 24,
        onHitMap: (m) => { hitMapRef.current = m; },
      });
      expect(usageLines.every((l) => measureVisibleWidth(l) <= width)).toBe(true);
      if (width >= 80) {
        const plainUsage = usageLines.map(stripAnsi).join("\n");
        expect(plainUsage).toContain("Session ");
        expect(plainUsage).toContain("Main cached 20k");
        expect(plainUsage).toContain("steady ");
        expect(plainUsage).toContain("Cache trend");
        expect(plainUsage).toContain("Main");
        expect(plainUsage).toContain("Side");
        expect(plainUsage).toContain("Subagents");
      }
    }

    // Expand sidecar source row via click
    const sideRow = [...(hitMapRef.current?.rowMap.entries() ?? [])].find(([, idx]) => idx === 1)?.[0];
    expect(sideRow).toBeDefined();
    state.handleMouse({ type: "click", button: "left", x: 4, y: sideRow }, hitMapRef.current);
    const expandedPlain = renderContextViewerPanel(state, 96, ANSI_THEME, { terminalRows: 24 }).map(stripAnsi).join("\n");
    expect(expandedPlain).toContain("@explorer r1");

    // Tab key toggles back to Context tab
    state.handleInput("\t");
    expect(state.snapshot.tab).toBe("context");

    // Extension event bus: footer clicks open, switch tabs live, toggle closed, and respect active modals
    const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
    const busListeners = new Map<string, Array<(payload: unknown) => void>>();
    const pi = {
      on: (name: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      getActiveTools: () => ["read"],
      getAllTools: () => [],
      events: {
        on: (name: string, fn: (payload: unknown) => void) => {
          const list = busListeners.get(name) ?? [];
          list.push(fn);
          busListeners.set(name, list);
          return () => {};
        },
        emit: (name: string, payload: unknown) => {
          for (const fn of busListeners.get(name) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    registerContextViewerExtension(pi);

    const panelRef: { current: TeaContextViewerPanel | null } = { current: null };
    let openCount = 0;
    let closedCount = 0;
    const tuiCtx = {
      mode: "tui",
      hasUI: true,
      model: { provider: "anthropic", id: "claude-sonnet-4-6" },
      getSystemPrompt: () => "Prompt",
      getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
      sessionManager: {
        buildSessionProjection: () => ({ messages: [] }),
        getEntries: () => entries,
      },
      ui: {
        notify: () => {},
        custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaContextViewerPanel) => {
          openCount += 1;
          return new Promise<void>((resolve) => {
            panelRef.current = factory({ requestRender: () => {}, terminal: { rows: 24 } }, ANSI_THEME, {}, () => {
              closedCount += 1;
              panelRef.current = null;
              resolve();
            });
          });
        },
      },
    } as unknown as ExtensionContext;

    // Blocked while an unrelated modal prompt is active
    for (const fn of handlers.get("ui_prompt_start") ?? []) fn({}, tuiCtx);
    pi.events.emit(TUI_OPEN_CONTEXT_PANEL_EVENT, { tab: "usage", ctx: tuiCtx });
    expect(openCount).toBe(0);
    for (const fn of handlers.get("ui_prompt_end") ?? []) fn({}, tuiCtx);

    // Click usage pill -> opens directly on Usage tab
    pi.events.emit(TUI_OPEN_CONTEXT_PANEL_EVENT, { tab: "usage", ctx: tuiCtx });
    expect(openCount).toBe(1);
    expect(panelRef.current?.activeTab).toBe("usage");

    // Click ctx pill while open -> switches live to Context tab without remounting
    pi.events.emit(TUI_OPEN_CONTEXT_PANEL_EVENT, { tab: "context", ctx: tuiCtx });
    expect(openCount).toBe(1);
    expect(panelRef.current?.activeTab).toBe("context");

    // Buried panel (focused -> blurred by a stacked blocking prompt) ignores footer clicks safely
    panelRef.current!.focused = true;
    panelRef.current!.focused = false;
    pi.events.emit(TUI_OPEN_CONTEXT_PANEL_EVENT, { tab: "context", ctx: tuiCtx });
    expect(closedCount).toBe(0);
    expect(panelRef.current).not.toBeNull();

    // Regaining focus restores normal click-to-toggle close
    panelRef.current!.focused = true;
    pi.events.emit(TUI_OPEN_CONTEXT_PANEL_EVENT, { tab: "context", ctx: tuiCtx });
    expect(closedCount).toBe(1);
    expect(panelRef.current).toBeNull();
  });

  it("hides sparkline on non-caching sessions and keeps selected lower source visible when an upper source expands many details", () => {
    const noCacheSnap = buildContextViewerSnapshot({
      modelLabel: "local/llama",
      sessionEntries: [
        { type: "message", message: { role: "assistant", provider: "local", model: "llama", usage: { input: 4_000, cacheRead: 0, cacheWrite: 0, output: 300 } } },
        { type: "message", message: { role: "assistant", provider: "local", model: "llama", usage: { input: 6_000, cacheRead: 0, cacheWrite: 0, output: 400 } } },
      ],
    });
    const noCachePlain = renderContextViewerPanel(new ContextViewerPanelState(noCacheSnap, "usage"), 90, ANSI_THEME, { terminalRows: 20 })
      .map(stripAnsi)
      .join("\n");
    expect(noCachePlain).toContain("no cache activity reported");
    expect(noCachePlain).not.toContain("Cache trend");

    // Many sidecar details inside sources[1] must never hide sources[2] when navigating down, and total lines stay bounded
    const manyEntries = [
      { type: "message", message: { role: "assistant", provider: "anthropic", model: "claude", usage: { input: 2_000, cacheRead: 18_000, cacheWrite: 0, output: 500 } } },
      ...Array.from({ length: 10 }, (_, idx) => ({
        type: "usage",
        kind: "subagent",
        provider: "anthropic",
        model: "haiku",
        note: `@worker-${idx}`,
        usage: { input: 1_000, cacheRead: 0, cacheWrite: 0, output: 100 },
      })),
      { type: "usage", kind: "advisor", provider: "anthropic", model: "opus", usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 200 } },
    ];
    const snap = buildContextViewerSnapshot({ modelLabel: "anthropic/claude", sessionEntries: manyEntries });
    const state = new ContextViewerPanelState(snap, "usage");
    // Move to Subagents (index 1) and expand all 10 worker details
    state.handleInput("j");
    state.handleInput("\r");
    // Move down to Advisor (index 2)
    state.handleInput("j");
    const lines = renderContextViewerPanel(state, 96, ANSI_THEME, { terminalRows: 18 }).map(stripAnsi);
    expect(lines.length).toBeLessThanOrEqual(16);
    expect(lines.join("\n")).toContain("› ▸ Side Advisor (1)");
    expect(lines.join("\n")).toContain("… 10 above");
  });

  it("renders the 3rd Shake tab across narrow/wide panes and supports Space/d/a/Enter/u live in-place mutations", async () => {
    const entries: Array<Record<string, unknown>> = [
      { type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "Inspect files" } },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:01Z",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/foo.ts" } }] },
      },
      {
        type: "message",
        id: "m3",
        parentId: "m2",
        timestamp: "2026-01-01T00:00:02Z",
        message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "line\n".repeat(200) }], isError: false },
      },
      {
        type: "message",
        id: "m4",
        parentId: "m3",
        timestamp: "2026-01-01T00:00:03Z",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "src/foo.ts" } }] },
      },
      {
        type: "message",
        id: "m5",
        parentId: "m4",
        timestamp: "2026-01-01T00:00:04Z",
        message: { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "newer small" }], isError: false },
      },
    ];

    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const pi = {
      on: () => {},
      registerCommand: (name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
        commands.set(name, spec);
      },
      appendEntry: (customType: string, data: unknown) => {
        const prev = entries.at(-1)?.id as string | undefined;
        entries.push({ type: "custom", id: `c-${entries.length + 1}`, parentId: prev ?? null, timestamp: new Date().toISOString(), customType, data });
      },
      getActiveTools: () => ["read"],
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    registerContextViewerExtension(pi);

    let panel: TeaContextViewerPanel | null = null;
    let renderCalls = 0;
    const tuiCtx = {
      cwd: process.cwd(),
      mode: "tui",
      hasUI: true,
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      getSystemPrompt: () => "Prompt",
      getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
      sessionManager: {
        getSessionId: () => "ctx-shake-test",
        getBranch: () => entries,
        getEntries: () => entries,
        getLeafId: () => entries.at(-1)?.id as string,
        buildSessionProjection: () => ({
          messages: entries.filter((e) => e.type === "message").map((e) => e.message),
        }),
      },
      ui: {
        notify: () => {},
        custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaContextViewerPanel) =>
          new Promise<void>((resolve) => {
            panel = factory(
              { requestRender: () => { renderCalls += 1; }, terminal: { rows: 24 } },
              ANSI_THEME,
              {},
              () => resolve(),
            );
          }),
      },
    } as unknown as ExtensionContext;

    const openPromise = commands.get("context")!.handler("shake", tuiCtx);
    expect(panel).not.toBeNull();
    expect(panel!.activeTab).toBe("shake");

    // Width clamping across narrow/regular/wide panes
    for (const width of [40, 60, 80, 100, 120]) {
      const rendered = panel!.render(width);
      expect(rendered.every((l) => measureVisibleWidth(l) <= width)).toBe(true);
      if (width >= 60) {
        const plain = rendered.map(stripAnsi).join("\n");
        expect(plain).toContain("Shake");
        expect(plain).toContain("Selected ");
        expect(plain).toContain("[superseded]");
      }
    }

    // Press 'd' (dead-only) then Enter -> applies live in-place without closing panel
    const tokensBeforeShake = panel!.state.snapshot.data.estimatedTotalTokens;
    panel!.handleInput("d");
    expect(panel!.state.snapshot.selectedShakeIds.size).toBeGreaterThan(0);
    const beforeRender = renderCalls;
    panel!.handleInput("\r");
    expect(renderCalls).toBeGreaterThan(beforeRender);
    expect(panel!.state.snapshot.data.shake?.activeDeltaCount).toBe(1);
    expect(panel!.state.snapshot.shakeStatusMessage).toContain("Shaken");
    // Context Breakdown immediately reflects anchored post-shake usage and reduced local estimate
    const freed = panel!.state.snapshot.data.shake?.cumulativeFreedTokens ?? 0;
    expect(freed).toBeGreaterThan(0);
    expect(panel!.state.snapshot.data.estimatedTotalTokens).toBeLessThan(tokensBeforeShake);
    expect(panel!.state.snapshot.data.usage?.tokens).toBe(20_000 - freed);
    expect(panel!.state.snapshot.data.usage?.percent).toBeCloseTo(((20_000 - freed) / 200_000) * 100, 5);
    // Short pane (terminalRows: 8) still shows the status feedback
    expect(panel!.render(60).map(stripAnsi).join("\n")).toContain("Shaken");

    // Press 'u' -> undoes losslessly live in-place without closing panel, restoring both estimated tokens and exact provider usage
    panel!.handleInput("u");
    expect(panel!.state.snapshot.data.shake?.activeDeltaCount).toBe(0);
    expect(panel!.state.snapshot.shakeStatusMessage).toContain("Undid shake");
    expect(panel!.state.snapshot.data.estimatedTotalTokens).toBe(tokensBeforeShake);
    expect(panel!.state.snapshot.data.usage?.tokens).toBe(20_000);
    expect(panel!.state.snapshot.data.usage?.percent).toBe(10);

    panel!.handleInput("\x1b");
    await openPromise;
  });
});
