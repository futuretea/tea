import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { renderContextViewerPanel } from "../../src/core/tui/context/panel-render.js";
import { ContextViewerPanelState } from "../../src/core/tui/context/panel-state.js";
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
});
