import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Terminal, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { TeaPromptEditor } from "../../src/extensions/prompt-editor-component.js";
import { registerPromptEditorExtension, registerTurnHeaders } from "../../src/extensions/prompt-editor-ext.js";
import {
  TranscriptViewportController,
  evaluateLongAssistantReply,
  handleViewportScrollKey,
  measureAssistantReplyRows,
  resolveLongReplyThresholdRows,
} from "../../src/extensions/tui/terminal-ux/viewport-scroll.js";

const EDITOR_THEME = {
  borderColor: (s: string) => s,
  selectList: {
    selectedPrefix: (s: string) => s,
    selectedText: (s: string) => s,
    description: (s: string) => s,
    scrollInfo: (s: string) => s,
    noMatch: (s: string) => s,
  },
};

function createFakeTerminal(columns = 60, rows = 12): {
  terminal: Terminal;
  writes: string[];
  emitInput: (data: string) => void;
} {
  let onInputCb: ((data: string) => void) | undefined;
  const writes: string[] = [];
  const terminal: Terminal = {
    start(onInput) { onInputCb = onInput; },
    stop() {},
    async drainInput() {},
    write(data) { writes.push(data); },
    get columns() { return columns; },
    get rows() { return rows; },
    get kittyProtocolActive() { return false; },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  return { terminal, writes, emitInput: (data) => onInputCb?.(data) };
}

describe("TranscriptViewportController and fullscreen scroll navigation", () => {
  it("scrolls half-pages, jumps to exact reply top via screenY, re-measures on resize, and handles Shift+Home/End cleanly", () => {
    const scrollDeltas: number[] = [];
    let bottomCalls = 0;
    let following = true;
    let columns = 80;
    const viewport = new TranscriptViewportController();

    // Unattached or regular-mode TUI returns false without throwing
    expect(viewport.isFullscreenScrollable()).toBe(false);
    expect(handleViewportScrollKey("\x1b[1;2A", viewport)).toBe(false);
    viewport.attachTui({ mode: "regular", terminal: { rows: 30, columns: 80 } });
    expect(viewport.isFullscreenScrollable()).toBe(false);

    // Attach fullscreen TUI (rows=35 => viewportRows=28, halfPage=14)
    viewport.attachTui({
      mode: "fullscreen",
      terminal: { get rows() { return 35; }, get columns() { return columns; } },
      get isFollowingOutput() { return following; },
      scrollBy: (d) => scrollDeltas.push(d),
      scrollToBottom: () => { bottomCalls += 1; },
    });
    expect(viewport.isFullscreenScrollable()).toBe(true);
    expect(viewport.getViewportRows()).toBe(28);
    expect(resolveLongReplyThresholdRows(28)).toBe(29);
    expect(resolveLongReplyThresholdRows(6)).toBe(7);
    expect(resolveLongReplyThresholdRows(Number.NaN)).toBe(7);

    // Shift+Up / Shift+Down scroll half-page
    expect(handleViewportScrollKey("\x1b[1;2A", viewport)).toBe(true);
    expect(handleViewportScrollKey("\x1b[1;2B", viewport)).toBe(true);
    expect(scrollDeltas).toEqual([-14, 14]);

    // Shift+Home at bottom of a 90-line reply jumps straight to exact reply top (leading Spacer)
    scrollDeltas.length = 0;
    viewport.setLatestReply({ messageId: "m1", width: 78, rowCount: 90, hasBar: true });
    expect(handleViewportScrollKey("\x1b[1;2H", viewport)).toBe(true);
    // viewportRows=28, tailRows=4 (bar 2 + timing 2) => 28 - 4 - (90 + 1) = -67
    expect(scrollDeltas).toEqual([-67]);

    // Without resolveText, terminal width change falls back to full-page scroll instead of stale rowCount
    columns = 40;
    scrollDeltas.length = 0;
    expect(handleViewportScrollKey("\x1b[1;2H", viewport)).toBe(true);
    expect(scrollDeltas).toEqual([-26]);

    // With resolveText (set by evaluateLongAssistantReply), terminal resize re-measures wrapped rows accurately
    columns = 80;
    const wrappable = Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1}: ${"word ".repeat(14).trim()}`).join("\n\n");
    const eval80 = evaluateLongAssistantReply({
      viewport, text: wrappable, hasToolCalls: false, messageId: "m-wrap", hasCodeBlocks: false,
    });
    expect(eval80.longReply).toBe(true);
    columns = 40;
    const expected38 = measureAssistantReplyRows(wrappable, 38);
    expect(expected38).toBeGreaterThan(eval80.replyLines!);
    scrollDeltas.length = 0;
    expect(handleViewportScrollKey("\x1b[1;2H", viewport)).toBe(true);
    expect(scrollDeltas).toEqual([28 - 4 - (expected38 + 1)]);
    expect(viewport.getLatestReply()?.width).toBe(38);

    // Tool-call or empty turn clears latestReply so Shift+Home does not jump by a previous turn's height
    evaluateLongAssistantReply({
      viewport, text: wrappable, hasToolCalls: true, messageId: "m-tool", hasCodeBlocks: false,
    });
    expect(viewport.getLatestReply()).toBeUndefined();

    // Shift+Home when already scrolled away from bottom scrolls up a full page
    following = false;
    scrollDeltas.length = 0;
    expect(handleViewportScrollKey("\x1b[1;2H", viewport)).toBe(true);
    expect(scrollDeltas).toEqual([-26]);

    // Shift+End jumps directly to bottom
    expect(handleViewportScrollKey("\x1b[1;2F", viewport)).toBe(true);
    expect(bottomCalls).toBe(1);

    // scrollToReplyTop uses exact screenY geometry and no-ops if reply top is already visible
    scrollDeltas.length = 0;
    expect(viewport.scrollToReplyTop({ replyRows: 60, barScreenY: 20 })).toBe(true);
    expect(scrollDeltas).toEqual([20 - 62]);
    expect(viewport.scrollToReplyTop({ replyRows: 10, barScreenY: 20 })).toBe(false);

    // Unrelated keys are not consumed
    expect(handleViewportScrollKey("a", viewport)).toBe(false);
    expect(handleViewportScrollKey("\x1b[A", viewport)).toBe(false);

    // detach clears cached reply rows and detaches TUI
    viewport.detach();
    expect(viewport.isFullscreenScrollable()).toBe(false);
    expect(viewport.getReplyRows("m1", 78)).toBeUndefined();
    expect(viewport.getLatestReply()).toBeUndefined();
  });

  it("triggers longReply strictly when reply rows exceed the live viewport height across tall and short panes", () => {
    const scrollDeltas: number[] = [];
    let rows = 50;
    const viewport = new TranscriptViewportController();
    viewport.attachTui({
      mode: "fullscreen",
      terminal: { get rows() { return rows; }, columns: 80 },
      isFollowingOutput: true,
      scrollBy: (d) => scrollDeltas.push(d),
      scrollToBottom: () => {},
    });

    const makeParagraphLines = (count: number) =>
      Array.from({ length: count }, (_, i) => `- item ${i + 1}`).join("\n");

    // Tall terminal (rows=50 -> viewportRows=43): 43 lines fits, 44 lines overflows and shows [↑ Top]
    expect(viewport.getViewportRows()).toBe(43);
    const tallFit = evaluateLongAssistantReply({
      viewport, text: makeParagraphLines(43), hasToolCalls: false, messageId: "tall-43", hasCodeBlocks: false,
    });
    expect(tallFit).toEqual({ longReply: false });
    const tallOverflow = evaluateLongAssistantReply({
      viewport, text: makeParagraphLines(44), hasToolCalls: false, messageId: "tall-44", hasCodeBlocks: false,
    });
    expect(tallOverflow).toEqual({ longReply: true, replyLines: 44 });
    // Even at the lowest possible bar position inside a 4-row minimal dock (barScreenY = viewportRows + 2), click still scrolls
    expect(viewport.scrollToReplyTop({ replyRows: 44, barScreenY: 45 })).toBe(true);
    expect(scrollDeltas).toEqual([-1]);

    // Short split pane (rows=18 -> viewportRows=11): 11 lines fits, 12 lines overflows (not blocked by a 14-row floor)
    rows = 18;
    expect(viewport.getViewportRows()).toBe(11);
    const shortFit = evaluateLongAssistantReply({
      viewport, text: makeParagraphLines(11), hasToolCalls: false, messageId: "short-11", hasCodeBlocks: false,
    });
    expect(shortFit).toEqual({ longReply: false });
    const shortOverflow = evaluateLongAssistantReply({
      viewport, text: makeParagraphLines(12), hasToolCalls: false, messageId: "short-12", hasCodeBlocks: false,
    });
    expect(shortOverflow).toEqual({ longReply: true, replyLines: 12 });
  });

  it("clears latestReply/session across agent_start, user_bash, and session_compact in registerPromptEditorExtension", () => {
    const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
    const pi = {
      on(ev: string, fn: (e: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand() {},
      events: { on: () => () => {} },
    } as unknown as ExtensionAPI;

    const viewport = new TranscriptViewportController();
    viewport.attachTui({ mode: "fullscreen", terminal: { rows: 35, columns: 80 }, scrollBy: () => {}, scrollToBottom: () => {} });
    registerPromptEditorExtension(pi, {}, undefined, undefined, viewport);

    viewport.setLatestReply({ messageId: "m1", width: 78, rowCount: 50, hasBar: true });
    for (const fn of handlers.get("agent_start") ?? []) fn({}, {});
    expect(viewport.getLatestReply()).toBeUndefined();

    viewport.setLatestReply({ messageId: "m2", width: 78, rowCount: 50, hasBar: true });
    for (const fn of handlers.get("user_bash") ?? []) fn({}, { sessionManager: { getEntries: () => [] } });
    expect(viewport.getLatestReply()).toBeUndefined();

    viewport.setLatestReply({ messageId: "m3", width: 78, rowCount: 50, hasBar: true });
    expect(viewport.getReplyRows("m3", 78)).toBe(50);
    for (const fn of handlers.get("session_compact") ?? []) fn({}, {});
    expect(viewport.getLatestReply()).toBeUndefined();
    expect(viewport.getReplyRows("m3", 78)).toBeUndefined();
  });

  it("wires TeaPromptEditor scroll keys cleanly while skipping paste, autocomplete, regular mode, and resetting double-Esc", () => {
    const scrollDeltas: number[] = [];
    const scrollToBottom = vi.fn();
    const submitted: string[] = [];
    let isFullscreen = true;
    const tui = {
      requestRender: vi.fn(),
      terminal: { rows: 31, columns: 80 },
      get mode() { return isFullscreen ? "fullscreen" : "regular"; },
      isFollowingOutput: true,
      get scrollBy() { return isFullscreen ? (d: number) => scrollDeltas.push(d) : undefined; },
      get scrollToBottom() { return isFullscreen ? scrollToBottom : undefined; },
    };
    const viewport = new TranscriptViewportController();
    const editor = new TeaPromptEditor(
      tui as never,
      EDITOR_THEME as never,
      { matches: () => false } as never,
      () => undefined,
      undefined,
      undefined,
      { isIdle: () => true, viewport },
    );
    editor.onSubmit = (text) => submitted.push(text);
    editor.setText("draft text");

    // Shift+Up scrolls without modifying the composer draft
    editor.handleInput("\x1b[1;2A");
    expect(scrollDeltas).toEqual([-12]);
    expect(editor.getText()).toBe("draft text");

    // Shift+End scrolls to bottom
    editor.handleInput("\x1b[1;2F");
    expect(scrollToBottom).toHaveBeenCalledTimes(1);

    // Inside bracketed paste, viewport scroll keys are not intercepted
    scrollDeltas.length = 0;
    editor.handleInput("\x1b[200~\x1b[1;2A\x1b[201~");
    expect(scrollDeltas).toEqual([]);

    // When autocomplete popup is open, Shift+Up is NOT intercepted for viewport scrolling
    vi.spyOn(editor, "isShowingAutocomplete").mockReturnValue(true);
    editor.handleInput("\x1b[1;2A");
    expect(scrollDeltas).toEqual([]);
    vi.restoreAllMocks();

    // Esc -> Shift+Up -> Esc on empty editor resets double-Esc timer and does NOT trigger /rewind
    editor.setText("");
    editor.handleInput("\x1b");
    editor.handleInput("\x1b[1;2A");
    editor.handleInput("\x1b");
    expect(submitted).toEqual([]);
    expect(scrollDeltas).toEqual([-12]);

    // In regular (non-fullscreen) mode, viewport scroll keys are no-ops
    isFullscreen = false;
    scrollDeltas.length = 0;
    editor.handleInput("\x1b[1;2A");
    expect(scrollDeltas).toEqual([]);
  });

  it("emits OSC 133;A prompt anchors on tea-turn-header & queued /skill: banners that TuiAltScreen jumps to and both TUIs strip", () => {
    const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
    const msgRenderers = new Map<string, Function>();
    const entryRenderers = new Map<string, Function>();
    const pi = {
      on(ev: string, fn: (e: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerEntryRenderer(type: string, fn: Function) { entryRenderers.set(type, fn); },
      registerMessageRenderer(type: string, fn: Function) { msgRenderers.set(type, fn); },
      registerMarkdownTransformer() {},
      getSettings: () => ({ markdown: {} }),
    } as unknown as ExtensionAPI;

    registerTurnHeaders(pi, (md) => md);
    const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s };
    const sessionEntries = [
      { id: "h1", type: "custom", customType: "tea-turn-header", data: { text: "First prompt" } },
      { id: "u1", type: "message", message: { role: "user", content: "First prompt" } },
      { id: "h2", type: "custom", customType: "tea-turn-header", data: { text: "Second prompt" } },
      { id: "u2", type: "message", message: { role: "user", content: "Second prompt" } },
    ];
    for (const fn of handlers.get("session_start") ?? []) {
      fn({}, { mode: "tui", hasUI: true, ui: { theme }, sessionManager: { getEntries: () => sessionEntries, getLeafId: () => "u2" } });
    }

    const turnRenderer = entryRenderers.get("tea-turn-header")!;
    const turn1 = turnRenderer({ id: "h1", data: { text: "First prompt" } }, { expanded: false }, theme) as { render(w: number): string[] };
    const turn2 = turnRenderer({ id: "h2", data: { text: "Second prompt" } }, { expanded: false }, theme) as { render(w: number): string[] };
    expect(turn1.render(60)[0]?.startsWith("\x1b]133;A\x07")).toBe(true);

    const skillRenderer = msgRenderers.get("tea-skill-invocation")!;
    const skillComp = skillRenderer(
      { content: "body", details: { name: "debug", displayText: "/skill:debug fix" } },
      { expanded: false },
      theme,
    ) as { render(w: number): string[] };
    expect(skillComp.render(60)[0]?.startsWith("\x1b]133;A\x07")).toBe(true);

    // Mount into real TuiAltScreen: Ctrl+Shift+Up jumps back to tea-turn-header anchors and output strips OSC 133;A
    const altMock = createFakeTerminal(60, 10);
    const altTui = new TuiAltScreen(altMock.terminal, false);
    altTui.addChild({ render: (w) => turn1.render(w), invalidate() {} });
    altTui.addChild({ render: () => Array.from({ length: 15 }, (_, i) => `Reply 1 line ${i + 1}`), invalidate() {} });
    altTui.addChild({ render: (w) => turn2.render(w), invalidate() {} });
    altTui.addChild({ render: () => Array.from({ length: 15 }, (_, i) => `Reply 2 line ${i + 1}`), invalidate() {} });
    altTui.start();
    altTui.renderNow(true);
    const bottomTop = altTui.viewportTop;
    expect(bottomTop).toBeGreaterThan(15);
    // Ctrl+Shift+Up (\x1b[1;6A) jumps straight to Turn 2's OSC 133;A header row, then Turn 1's row 0
    altMock.emitInput("\x1b[1;6A");
    altTui.renderNow(true);
    const turn2Top = altTui.viewportTop;
    expect(turn2Top).toBeLessThan(bottomTop);
    expect(turn2Top).toBeGreaterThan(0);
    altMock.emitInput("\x1b[1;6A");
    altTui.renderNow(true);
    expect(altTui.viewportTop).toBe(0);
    // Rendered terminal output must never leak raw OSC 133;A markers
    expect(altMock.writes.join("")).not.toContain("\x1b]133;A");
    altTui.stop();

    // Mount into real TuiMainScreen: terminal output also strips OSC 133;A cleanly
    const mainMock = createFakeTerminal(60, 10);
    const mainTui = new TuiMainScreen(mainMock.terminal, false);
    mainTui.addChild({ render: (w) => turn1.render(w), invalidate() {} });
    mainTui.start();
    mainTui.renderNow(true);
    expect(mainMock.writes.join("")).not.toContain("\x1b]133;A");
    mainTui.stop();
  });
});
