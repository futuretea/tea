import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, CURSOR_MARKER } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TUI_EFFECTS_CHANGED_EVENT, TUI_POWER_BURST_EVENT } from "../../src/core/config/display-config.js";
import {
  TYPING_PULSE_BRIGHT_MS,
  TYPING_PULSE_TOTAL_MS,
  TYPING_SWEEP_TOTAL_MS,
  TypingEffectTracker,
  computeComposerCursorBorderColumn,
  renderAnimatedTopBorderHairline,
  resolveSlashCommandSyntaxHint,
  resolveTypingPromptStyle,
} from "../../src/core/tui/terminal-ux.js";
import {
  TODO_ALL_DONE_EFFECT_DURATION_MS,
  TODO_ITEM_EFFECT_DURATION_MS,
  TODO_PANEL_FLASH_DURATION_MS,
  detectTodoCompletionEffect,
  evaluateTodoEffectFrame,
  formatTodoEffectCacheKey,
  getTodoEffectNextDelayMs,
} from "../../src/core/tui/todo/effects.js";
import type { TodoBranchState } from "../../src/core/tui/todo/graph.js";
import { renderTodoActiveWidgetLines, renderTodoPanel } from "../../src/core/tui/todo/panel-render.js";
import { TodoPanelState } from "../../src/core/tui/todo/panel-state.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui/tui-primitives.js";
import { TeaPromptEditor } from "../../src/extensions/prompt-editor-component.js";
import { registerPromptEditorExtension } from "../../src/extensions/prompt-editor-ext.js";
import { registerEffectsCommand } from "../../src/extensions/tui/terminal-ux/effects-command.js";
import {
  POWER_COMBO_TIMEOUT_MS,
  POWER_INK_GLOW_DURATION_MS,
  PowerModeEngine,
} from "../../src/extensions/tui/terminal-ux/power-mode-engine.js";
import {
  applyPowerInkGlowToLine,
  renderPowerSkyRow,
} from "../../src/extensions/tui/terminal-ux/power-mode-render.js";
import { registerTodoExtension } from "../../src/extensions/tui/todo/index.js";
import { TeaTodoPanel } from "../../src/extensions/tui/todo/todo-panel-host.js";
import { TODO_WIDGET_KEY } from "../../src/extensions/tui/todo/todo-state.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const COLOR_TAGS: Record<FooterThemeColor, string> = {
  accent: "ACC",
  border: "BRD",
  borderAccent: "BACC",
  borderMuted: "BMUT",
  success: "SUC",
  error: "ERR",
  warning: "WRN",
  muted: "MUT",
  dim: "DIM",
  text: "TXT",
};

const TAG_THEME: FooterThemeAdapter = {
  fg(color, text) {
    return `\x1b[38;5;${Object.keys(COLOR_TAGS).indexOf(color) + 1}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

const INSPECT_THEME = {
  fg(color: string, text: string): string {
    return `<${color}>${text}</${color}>`;
  },
  bold(text: string): string {
    return `<bold>${text}</bold>`;
  },
};

function createStubTui() {
  let renderCount = 0;
  return {
    terminal: { columns: 100, rows: 30 },
    get renderCount() {
      return renderCount;
    },
    requestRender() {
      renderCount += 1;
    },
  };
}

function createEditorFixture(options?: {
  now?: () => number;
  isEffectsEnabled?: () => boolean;
}) {
  const tui = createStubTui();
  const editorTheme = {
    borderColor: (s: string) => s,
    selectList: {
      selectedPrefix: (s: string) => s,
      selectedText: (s: string) => s,
      description: (s: string) => s,
      scrollInfo: (s: string) => s,
      noMatch: (s: string) => s,
    },
  };
  const keybindings = {
    matches(data: string, action: string) {
      if (action === "tui.input.tab") return data === "\t";
      if (action === "tui.input.submit") return data === "\r";
      return false;
    },
    getKeys(action: string) {
      if (action === "tui.input.submit") return ["enter"];
      return [];
    },
  };
  const editor = new TeaPromptEditor(
    tui as unknown as ConstructorParameters<typeof TeaPromptEditor>[0],
    editorTheme as unknown as ConstructorParameters<typeof TeaPromptEditor>[1],
    keybindings as unknown as ConstructorParameters<typeof TeaPromptEditor>[2],
    () => INSPECT_THEME,
    undefined,
    undefined,
    {
      now: options?.now,
      isEffectsEnabled: options?.isEffectsEnabled ?? (() => true),
    },
  );
  editor.focused = true;
  return { editor, tui };
}

describe("typing micro-effects (pure state, hairline rendering & TeaPromptEditor)", () => {
  it("tracks keystroke pulse decay, submit sweep progression, and idle frame completion", () => {
    const tracker = new TypingEffectTracker();
    expect(tracker.getSnapshot(1000)).toBeNull();
    expect(tracker.getNextFrameDelayMs(1000)).toBeNull();

    tracker.triggerKeystroke(12, 1000);
    expect(tracker.getSnapshot(1000)).toEqual({ kind: "pulse", intensity: "bright", cursorCol: 12 });
    expect(tracker.getNextFrameDelayMs(1000)).toBe(TYPING_PULSE_BRIGHT_MS);
    expect(tracker.getSnapshot(1000 + TYPING_PULSE_BRIGHT_MS)).toEqual({
      kind: "pulse",
      intensity: "soft",
      cursorCol: 12,
    });
    expect(tracker.getNextFrameDelayMs(1000 + TYPING_PULSE_BRIGHT_MS)).toBe(
      TYPING_PULSE_TOTAL_MS - TYPING_PULSE_BRIGHT_MS,
    );
    expect(tracker.getSnapshot(1000 + TYPING_PULSE_TOTAL_MS)).toBeNull();
    expect(tracker.getNextFrameDelayMs(1000 + TYPING_PULSE_TOTAL_MS)).toBeNull();

    tracker.triggerSubmitSweep(2000);
    expect(tracker.getSnapshot(2000)).toEqual({ kind: "sweep", progress: 0 });
    expect(tracker.getSnapshot(2100)).toEqual({ kind: "sweep", progress: 0.5 });
    expect(tracker.getSnapshot(2000 + TYPING_SWEEP_TOTAL_MS)).toBeNull();
  });

  it("preserves exact border glyphs, endcap colors, scroll labels, and /cmd or !bash semantics", () => {
    const plain = `╶${"─".repeat(38)}╴`;
    const normalGlow = renderAnimatedTopBorderHairline({
      plainBorder: plain,
      baseColor: "borderMuted",
      snapshot: { kind: "pulse", intensity: "bright", cursorCol: 10 },
      theme: TAG_THEME,
    });
    expect(stripAnsi(normalGlow)).toBe(plain);
    expect(normalGlow).toContain("\x1b[1m");

    // Endcaps stay baseColor even when cursor is near left edge, and !bash stays warning everywhere
    const shellGlow = renderAnimatedTopBorderHairline({
      plainBorder: plain,
      baseColor: "warning",
      snapshot: { kind: "pulse", intensity: "bright", cursorCol: 1 },
      theme: INSPECT_THEME,
    });
    expect(shellGlow.startsWith("<warning>╶</warning>")).toBe(true);
    expect(shellGlow.endsWith("<warning>╴</warning>")).toBe(false); // merged into trailing warning run
    expect(shellGlow).not.toContain("<accent>");
    expect(shellGlow).toContain("<bold><warning>");

    // Scroll label text stays plain and uncorrupted
    const scrollBorder = "╶─── ↑ 3 more ────────────────────╴";
    const sweep = renderAnimatedTopBorderHairline({
      plainBorder: scrollBorder,
      baseColor: "borderMuted",
      snapshot: { kind: "sweep", progress: 0.25 },
      theme: TAG_THEME,
    });
    expect(stripAnsi(sweep)).toBe(scrollBorder);

    // Narrow border (< 6 chars) degrades cleanly without glow
    const tiny = renderAnimatedTopBorderHairline({
      plainBorder: "╶──╴",
      baseColor: "borderMuted",
      snapshot: { kind: "pulse", intensity: "bright", cursorCol: 1 },
      theme: INSPECT_THEME,
    });
    expect(tiny).toBe("<borderMuted>╶──╴</borderMuted>");

    // Prompt style boosts dim -> accent/text while preserving warning and accent intents
    expect(resolveTypingPromptStyle({ baseColor: "dim", focused: true, snapshot: { kind: "pulse", intensity: "bright", cursorCol: 5 } }))
      .toEqual({ color: "accent", bold: true });
    expect(resolveTypingPromptStyle({ baseColor: "dim", focused: true, snapshot: { kind: "pulse", intensity: "soft", cursorCol: 5 } }))
      .toEqual({ color: "text", bold: false });
    expect(resolveTypingPromptStyle({ baseColor: "warning", focused: true, snapshot: { kind: "pulse", intensity: "bright", cursorCol: 5 } }))
      .toEqual({ color: "warning", bold: true });
  });

  it("pulses prompt & border on normal typing, suppresses on paste, and sweeps on Enter submit", () => {
    vi.useFakeTimers();
    let nowMs = 10_000;
    const { editor, tui } = createEditorFixture({ now: () => nowMs });
    let submitted = "";
    editor.onSubmit = (val) => { submitted = val; };

    // Initial idle render: dim prompt and plain borderMuted top border
    const idleLines = editor.render(60);
    expect(idleLines[0]).toContain("<borderMuted>╶");
    expect(idleLines[0]).not.toContain("<accent>");
    expect(idleLines[1]).toContain("<bold><dim>></dim></bold>");

    // Normal character typing triggers bright pulse
    editor.handleInput("a");
    const brightLines = editor.render(60);
    expect(brightLines[0]).toContain("<bold><accent>");
    expect(brightLines[1]).toContain("<bold><accent>></accent></bold>");

    // Advance past bright -> soft -> idle
    nowMs += TYPING_PULSE_BRIGHT_MS;
    vi.advanceTimersByTime(TYPING_PULSE_BRIGHT_MS);
    const softLines = editor.render(60);
    expect(softLines[1]).toContain("<text>></text>");
    expect(tui.renderCount).toBeGreaterThan(0);

    nowMs += TYPING_PULSE_TOTAL_MS;
    vi.advanceTimersByTime(TYPING_PULSE_TOTAL_MS);
    const settledLines = editor.render(60);
    expect(settledLines[0]).not.toContain("<accent>");
    expect(settledLines[1]).toContain("<bold><dim>></dim></bold>");

    // Bracketed paste must NOT trigger pulse
    editor.handleInput("\x1b[200~pasted text\x1b[201~");
    const afterPaste = editor.render(60);
    expect(afterPaste[0]).not.toContain("<accent>");

    // Submit triggers sweep and survives resetDoubleEscape (as called by agent_start)
    editor.handleInput("\r");
    expect(submitted).toBe("apasted text");
    editor.resetDoubleEscape();
    const sweepLines = editor.render(60);
    expect(sweepLines[0]).toContain("<bold><accent>");
    expect(sweepLines[1]).toContain("<bold><accent>></accent></bold>");

    // disposeEffects clears sweep immediately
    editor.disposeEffects();
    const disposedLines = editor.render(60);
    expect(disposedLines[0]).not.toContain("<accent>");
  });

  it("exposes /effects syntax hint and live command toggle persistence + event bus", async () => {
    expect(resolveSlashCommandSyntaxHint("/effects ")).toBe("/effects [on|off|subtle|power [jade|fireworks|flames|magic]|status]");

    const teaHome = makeTempDir("tea-fx-cmd-home-");
    const cwd = makeTempDir("tea-fx-cmd-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;

    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
    const emitted: Array<{ channel: string; payload: unknown }> = [];
    const notifications: Array<{ msg: string; level: string }> = [];

    const pi = {
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
        commands.set(name, def);
      },
      events: {
        emit(channel: string, payload: unknown) {
          emitted.push({ channel, payload });
        },
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd,
      ui: {
        notify(msg: string, level = "info") {
          notifications.push({ msg, level });
        },
      },
    } as unknown as ExtensionContext;

    registerEffectsCommand(pi, env);
    const cmd = commands.get("effects")!;
    expect(cmd).toBeDefined();

    await cmd.handler("status", ctx);
    expect(notifications.at(-1)?.msg).toContain("TUI micro-effects: power (preset: jade");

    await cmd.handler("off", ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({ display: { effects: false } });
    expect(emitted.at(-1)).toEqual({
      channel: TUI_EFFECTS_CHANGED_EVENT,
      payload: { mode: "off", preset: "jade", enabled: false },
    });

    await cmd.handler("", ctx);
    expect(notifications.at(-1)?.msg).toContain("TUI micro-effects: off");

    await cmd.handler("on", ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({ display: { effects: true } });
    expect(emitted.at(-1)).toEqual({
      channel: TUI_EFFECTS_CHANGED_EVENT,
      payload: { mode: "power", preset: "jade", enabled: true },
    });

    // Power mode + preset selection
    await cmd.handler("power flames", ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({
      display: { effects: "power", effectsPreset: "flames" },
    });
    expect(emitted.at(-1)).toEqual({
      channel: TUI_EFFECTS_CHANGED_EVENT,
      payload: { mode: "power", preset: "flames", enabled: true },
    });
    await cmd.handler("status", ctx);
    expect(notifications.at(-1)?.msg).toContain("power (preset: flames");

    // Switching back to subtle preserves preset
    await cmd.handler("subtle", ctx);
    expect(emitted.at(-1)).toEqual({
      channel: TUI_EFFECTS_CHANGED_EVENT,
      payload: { mode: "subtle", preset: "flames", enabled: true },
    });

    // Invalid arg produces warning and does not mutate file
    await cmd.handler("power unknown", ctx);
    expect(notifications.at(-1)?.level).toBe("warning");
    await cmd.handler("loud", ctx);
    expect(notifications.at(-1)?.level).toBe("warning");
  });

  it("handles slash-command autocomplete submit sweep, Shift+Enter newline, rapid paste burst, double-Esc rewind, and wrapped/CJK cursor alignment", async () => {
    vi.useFakeTimers();
    let nowMs = 20_000;
    const { editor } = createEditorFixture({ now: () => nowMs });
    let submitted = "";
    editor.onSubmit = (val) => { submitted = val; };
    editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(
        [{ name: "effects", description: "Toggle micro-effects" }],
        process.cwd(),
      ),
    );

    // Typing /ef opens slash autocomplete; pressing Enter confirms + submits and MUST trigger submit sweep
    editor.render(60);
    for (const ch of "/ef") {
      nowMs += 30;
      editor.handleInput(ch);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(editor.isShowingAutocomplete()).toBe(true);
    nowMs += 30;
    editor.handleInput("\r");
    expect(submitted).toBe("/effects");
    const sweepMid = editor.render(60);
    // Advance mid-sweep and confirm glow advances rightward (proving sweep, not col-0 pulse)
    nowMs += 100;
    const sweepLater = editor.render(60);
    expect(sweepLater[0]).toContain("<bold><accent>");
    expect(sweepLater[0]).not.toBe(sweepMid[0]);
    editor.disposeEffects();

    // Shift+Enter inserts newline without triggering submit sweep
    editor.setText("line1");
    editor.handleInput("\x1b[13;2u");
    expect(editor.getText()).toContain("\n");
    const afterShiftEnter = editor.render(60);
    // Still shows pulse (text changed), NOT cleared submit
    expect(afterShiftEnter[0]).toContain("<accent>");
    editor.disposeEffects();

    // Non-bracketed rapid paste burst (>= 8 chars) suppresses typing pulse
    editor.setText("");
    nowMs += 500;
    editor.handleInput("pasted-burst-chunk");
    expect(editor.render(60)[0]).not.toContain("<accent>");

    // Double-Esc /rewind on empty editor does NOT trigger submit sweep
    editor.setText("");
    nowMs += 500;
    editor.handleInput("\x1b");
    nowMs += 100;
    editor.handleInput("\x1b");
    expect(submitted).toBe("/rewind");
    expect(editor.render(60)[0]).not.toContain("<accent>");

    // Exact-width, word-wrapped, narrow clamped padding, and CJK border column math
    // renderWidth=40, gutter=3, paddingX=0 => innerWidth=37, layoutWidth=36; exact col=36 stays at right edge (38), NOT col 2!
    expect(computeComposerCursorBorderColumn({
      visualCol: 36, renderWidth: 40, gutterWidth: 3, paddingX: 0, minBorderInsetWidth: 6,
    })).toBe(38);
    // Narrow padding clamp: innerWidth=5 => maxPad=2
    expect(computeComposerCursorBorderColumn({
      visualCol: 0, renderWidth: 8, gutterWidth: 3, paddingX: 10, minBorderInsetWidth: 6,
    })).toBe(4);
    // Word-wrapped line tracks last wrapped line's visible width rather than raw modulo
    const wrappedCol = computeComposerCursorBorderColumn({
      visualCol: 14, renderWidth: 16, gutterWidth: 3, paddingX: 0, minBorderInsetWidth: 6,
      lineBeforeCursor: "alpha beta gam",
    });
    expect(wrappedCol).toBeGreaterThanOrEqual(5);
    expect(wrappedCol).toBeLessThanOrEqual(12);

    // Live TeaPromptEditor with CJK text aligns hairline glow to rendered CURSOR_MARKER column
    editor.setText("");
    editor.render(40);
    nowMs += 500;
    editor.handleInput("中文测试效果");
    const cjkLines = editor.render(40);
    const boldStart = cjkLines[0]!.indexOf("<bold><accent>");
    expect(boldStart).toBeGreaterThan(10);
  });

  it("wires registerPromptEditorExtension lifecycle: NO_COLOR gating, /effects off bus cancel, ui_prompt_start/session_tree/shutdown cleanup", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-prompt-fx-home-");
    const cwd = makeTempDir("tea-prompt-fx-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;

    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const bus = new Map<string, Set<(p: unknown) => void>>();
    let createdEditor: TeaPromptEditor | undefined;
    const tui = createStubTui();

    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      getCommands: () => [],
      events: {
        on(ch: string, fn: (p: unknown) => void) {
          const set = bus.get(ch) ?? new Set();
          set.add(fn);
          bus.set(ch, set);
          return () => set.delete(fn);
        },
        emit(ch: string, p: unknown) {
          for (const fn of bus.get(ch) ?? []) fn(p);
        },
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getEntries: () => [], getBranch: () => [] },
      ui: {
        theme: INSPECT_THEME,
        setWidget() {},
        setEditorComponent(factory: (t: unknown, et: unknown, kb: unknown) => TeaPromptEditor) {
          createdEditor = factory(
            tui,
            { borderColor: (s: string) => s, selectList: { selectedPrefix: (s: string) => s, selectedText: (s: string) => s, description: (s: string) => s, scrollInfo: (s: string) => s, noMatch: (s: string) => s } },
            { matches: () => false, getKeys: () => [] },
          );
          createdEditor.focused = true;
        },
      },
    } as unknown as ExtensionContext;

    registerPromptEditorExtension(pi, env);
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
    expect(createdEditor).toBeDefined();

    // Typing activates power mode by default; /effects off via bus cancels immediately
    createdEditor!.handleInput("x");
    expect(createdEditor!.render(60)[0]).toContain("<bold><accent>");
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { enabled: false });
    expect(createdEditor!.render(60)[0]).not.toContain("<accent>");

    // Re-enable -> ui_prompt_start disposes active pulse -> session_tree disposes -> session_shutdown unsubscribes
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { enabled: true });
    createdEditor!.handleInput("y");
    expect(createdEditor!.render(60)[0]).toContain("<bold><accent>");
    for (const fn of handlers.get("ui_prompt_start") ?? []) await fn({}, ctx);
    expect(createdEditor!.render(60)[0]).not.toContain("<accent>");
    // Todo burst events while ui_prompt_start is active are ignored (both border sweep at t+0 and delayed sparks at t+60)
    pi.events.emit(TUI_POWER_BURST_EVENT, { kind: "todo_complete", count: 1 });
    expect(createdEditor!.render(60)[0]).not.toContain("<accent>");
    vi.advanceTimersByTime(60);
    expect(createdEditor!.render(60)[1]).toBe("");
    for (const fn of handlers.get("ui_prompt_end") ?? []) await fn({}, ctx);

    // After ui_prompt_end, Todo bursts resume firing particles and border sweep
    pi.events.emit(TUI_POWER_BURST_EVENT, { kind: "todo_complete", count: 1 });
    expect(createdEditor!.render(60)[0]).toContain("<accent>");
    vi.advanceTimersByTime(60);
    expect(stripAnsi(createdEditor!.render(60)[1]!).trim().length).toBeGreaterThan(0);

    createdEditor!.handleInput("z");
    expect(createdEditor!.render(60)[0]).toContain("<bold><accent>");
    for (const fn of handlers.get("session_tree") ?? []) await fn({}, ctx);
    expect(createdEditor!.render(60)[0]).not.toContain("<accent>");

    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    expect(bus.get(TUI_EFFECTS_CHANGED_EVENT)?.size ?? 0).toBe(0);

    // NO_COLOR disables effects on session_start
    const noColorEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1" };
    createdEditor = undefined;
    const pi2Handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const pi2 = { ...pi, on: (ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) => pi2Handlers.set(ev, [...(pi2Handlers.get(ev) ?? []), fn]) } as unknown as ExtensionAPI;
    registerPromptEditorExtension(pi2, noColorEnv);
    for (const fn of pi2Handlers.get("session_start") ?? []) await fn({}, ctx);
    createdEditor!.handleInput("k");
    expect(createdEditor!.render(60)[0]).not.toContain("<accent>");
  });

  it("handles /effects under NO_COLOR/TERM=dumb, completions, and symlink persistence errors", async () => {
    const teaHome = makeTempDir("tea-fx-edge-home-");
    const cwd = makeTempDir("tea-fx-edge-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, NO_COLOR: "1", TERM: "xterm-256color" };

    let registered: {
      getArgumentCompletions?: (p: string) => Array<{ value: string }> | null;
      handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
    } | null = null;
    const notes: Array<{ msg: string; level: string }> = [];
    const emitted: unknown[] = [];

    const pi = {
      registerCommand(_name: string, def: NonNullable<typeof registered>) {
        registered = def;
      },
      events: { emit: (_ch: string, p: unknown) => emitted.push(p) },
    } as unknown as ExtensionAPI;
    const ctx = { cwd, ui: { notify: (msg: string, level = "info") => notes.push({ msg, level }) } } as unknown as ExtensionContext;

    registerEffectsCommand(pi, env);
    expect(registered!.getArgumentCompletions?.("")?.map((c) => c.value)).toEqual(["on", "off", "subtle", "power", "status"]);
    expect(registered!.getArgumentCompletions?.("o")?.map((c) => c.value)).toEqual(["on", "off"]);
    expect(registered!.getArgumentCompletions?.("power ")?.map((c) => c.value)).toEqual([
      "power jade",
      "power fireworks",
      "power flames",
      "power magic",
    ]);
    expect(registered!.getArgumentCompletions?.("power f")?.map((c) => c.value)).toEqual([
      "power fireworks",
      "power flames",
    ]);
    expect(registered!.getArgumentCompletions?.("on extra")).toBeNull();

    await registered!.handler("status", ctx);
    expect(notes.at(-1)?.msg).toContain("NO_COLOR");

    await registered!.handler("on", ctx);
    expect(notes.at(-1)?.msg).toContain("muted in this terminal due to NO_COLOR");
    expect(emitted.at(-1)).toEqual({ mode: "off", preset: "jade", enabled: false });

    // Symlink tea.local.json must fail closed with error notification
    const target = join(teaHome, "real.json");
    writeFileSync(target, "{}\n");
    rmSync(join(teaHome, "tea.local.json"), { force: true });
    symlinkSync(target, join(teaHome, "tea.local.json"));
    await registered!.handler("off", ctx);
    expect(notes.at(-1)?.level).toBe("error");
    expect(notes.at(-1)?.msg).toContain("Failed to save display.effects");
  });
});

describe("todo completion micro-effects (diff detection, widget, panel & lifecycle)", () => {
  const baseTasks: TodoBranchState = {
    revision: 1,
    tasks: [
      { id: "t1", title: "Parse CLI flags", status: "in_progress" },
      { id: "t2", title: "Write tests", status: "pending", blockedBy: ["t1"] },
    ],
  };

  it("detects single-item and all-done completions while refusing clear and skipped-only transitions", () => {
    const itemDoneState: TodoBranchState = {
      revision: 2,
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "in_progress", blockedBy: ["t1"] },
      ],
    };
    const itemFx = detectTodoCompletionEffect(baseTasks, itemDoneState, 5000);
    expect(itemFx).not.toBeNull();
    expect(itemFx?.kind).toBe("item_done");
    expect(itemFx?.completedIds.has("t1")).toBe(true);
    expect(itemFx?.headlineTitle).toBe("Parse CLI flags");

    // Stage progression: ✧ -> ✦ -> ✓ -> null
    expect(evaluateTodoEffectFrame(itemFx, 5000)?.sparkGlyph).toBe("✧");
    expect(evaluateTodoEffectFrame(itemFx, 5200)?.sparkGlyph).toBe("✦");
    expect(evaluateTodoEffectFrame(itemFx, 5400)?.sparkGlyph).toBe("✓");
    expect(evaluateTodoEffectFrame(itemFx, 5000 + TODO_ITEM_EFFECT_DURATION_MS)).toBeNull();

    // All done
    const allDoneState: TodoBranchState = {
      revision: 3,
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "done", blockedBy: ["t1"] },
      ],
    };
    const allFx = detectTodoCompletionEffect(itemDoneState, allDoneState, 7000);
    expect(allFx?.kind).toBe("all_done");
    expect(allFx?.durationMs).toBe(TODO_ALL_DONE_EFFECT_DURATION_MS);
    expect(getTodoEffectNextDelayMs(allFx, 7000 + TODO_ALL_DONE_EFFECT_DURATION_MS)).toBeNull();

    // Clear must NOT trigger
    expect(detectTodoCompletionEffect(baseTasks, { revision: 2, tasks: [] }, 6000)).toBeNull();

    // Skipped-only transitions (even reaching remaining === 0) must NOT trigger
    const allSkipped: TodoBranchState = {
      revision: 2,
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "skipped" },
        { id: "t2", title: "Write tests", status: "skipped", blockedBy: ["t1"] },
      ],
    };
    expect(detectTodoCompletionEffect(baseTasks, allSkipped, 6000)).toBeNull();

    const remainingToSkipped: TodoBranchState = {
      revision: 3,
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "skipped", blockedBy: ["t1"] },
      ],
    };
    expect(detectTodoCompletionEffect(itemDoneState, remainingToSkipped, 6000)).toBeNull();
  });

  it("renders width-bounded animated widget & panel rows for item_done and all_done", () => {
    const itemDoneState: TodoBranchState = {
      revision: 2,
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "in_progress", blockedBy: ["t1"] },
      ],
    };
    const itemFx = detectTodoCompletionEffect(baseTasks, itemDoneState, 1000)!;
    const frame0 = evaluateTodoEffectFrame(itemFx, 1000)!;

    for (const width of [40, 60, 80, 120]) {
      const lines = renderTodoActiveWidgetLines(itemDoneState, width, TAG_THEME, frame0);
      expect(lines.length).toBe(1);
      expect(measureVisibleWidth(lines[0]!)).toBeLessThanOrEqual(width);
      expect(stripAnsi(lines[0]!)).toContain("✧");
    }

    const panelState = new TodoPanelState(itemDoneState);
    const panelLines = renderTodoPanel(panelState, 80, TAG_THEME, { effectFrame: frame0 });
    expect(panelLines.some((line) => stripAnsi(line).includes("✧ t1"))).toBe(true);

    // After panel flash window expires, panel row settles back to ✓
    const lateFrame = evaluateTodoEffectFrame(itemFx, 1000 + TODO_PANEL_FLASH_DURATION_MS + 10)!;
    const settledPanelLines = renderTodoPanel(panelState, 80, TAG_THEME, { effectFrame: lateFrame });
    expect(settledPanelLines.some((line) => stripAnsi(line).includes("✓ t1"))).toBe(true);

    // All-done sweep keeps widget visible across widths
    const allDoneState: TodoBranchState = {
      revision: 3,
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "done", blockedBy: ["t1"] },
      ],
    };
    const allFx = detectTodoCompletionEffect(itemDoneState, allDoneState, 2000)!;
    const allFrame = evaluateTodoEffectFrame(allFx, 2000)!;
    for (const width of [40, 60, 100]) {
      const lines = renderTodoActiveWidgetLines(allDoneState, width, TAG_THEME, allFrame);
      expect(lines.length).toBe(1);
      expect(measureVisibleWidth(lines[0]!)).toBeLessThanOrEqual(width);
      expect(stripAnsi(lines[0]!)).toContain("All tasks complete");
    }
  });

  it("keeps widget visible during all_done sweep, auto-dismisses, and cancels on /effects off or session_tree", async () => {
    vi.useFakeTimers();
    let nowMs = 50_000;
    const teaHome = makeTempDir("tea-todo-fx-home-");
    const cwd = makeTempDir("tea-todo-fx-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const busListeners = new Map<string, Set<(payload: unknown) => void>>();
    const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
    const widgets = new Map<string, unknown>();
    let todoTool: {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: ExtensionContext,
      ) => Promise<unknown>;
    } | null = null;
    const tui = createStubTui();

    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool(def: typeof todoTool & { name: string }) {
        if (def.name === "todo_write") todoTool = def;
      },
      registerCommand() {},
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      events: {
        on(channel: string, fn: (payload: unknown) => void) {
          const set = busListeners.get(channel) ?? new Set();
          set.add(fn);
          busListeners.set(channel, set);
          return () => set.delete(fn);
        },
        emit(channel: string, payload: unknown) {
          for (const fn of busListeners.get(channel) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: {
        getBranch: () => entries,
        getEntries: () => entries,
        buildContextEntries: () => entries,
      },
      ui: {
        notify() {},
        setWidget(key: string, factory: unknown) {
          if (factory === undefined) {
            widgets.delete(key);
          } else {
            const comp = (factory as (t: unknown, theme: FooterThemeAdapter) => { render(w: number): string[] })(tui, TAG_THEME);
            widgets.set(key, comp);
          }
        },
      },
    } as unknown as ExtensionContext;

    registerTodoExtension(pi, env, () => nowMs);
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

    // Step 1: initial pending/in_progress list (no effect)
    await todoTool!.execute("c1", { tasks: baseTasks.tasks }, undefined, undefined, ctx);
    const widgetComp1 = widgets.get(TODO_WIDGET_KEY) as { render(w: number): string[] };
    expect(stripAnsi(widgetComp1.render(90)[0]!)).toContain("Parse CLI flags");
    expect(stripAnsi(widgetComp1.render(90)[0]!)).not.toContain("✧");

    // Step 2: complete t1 -> item_done spark shows, then reverts to t2 after 1.2s
    nowMs += 100;
    await todoTool!.execute("c2", {
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "in_progress", blockedBy: ["t1"] },
      ],
    }, undefined, undefined, ctx);
    const widgetComp2 = widgets.get(TODO_WIDGET_KEY) as { render(w: number): string[] };
    expect(stripAnsi(widgetComp2.render(90)[0]!)).toContain("✧");
    expect(stripAnsi(widgetComp2.render(90)[0]!)).toContain("Parse CLI flags");

    nowMs += TODO_ITEM_EFFECT_DURATION_MS + 50;
    vi.advanceTimersByTime(TODO_ITEM_EFFECT_DURATION_MS + 50);
    expect(stripAnsi(widgetComp2.render(90)[0]!)).toContain("Write tests");

    // Step 3: complete t2 -> all_done keeps widget alive for 1.8s then auto-dismisses
    nowMs += 100;
    await todoTool!.execute("c3", {
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "done", blockedBy: ["t1"] },
      ],
    }, undefined, undefined, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(true);
    const widgetComp3 = widgets.get(TODO_WIDGET_KEY) as { render(w: number): string[] };
    expect(stripAnsi(widgetComp3.render(90)[0]!)).toContain("All tasks complete");

    nowMs += TODO_ALL_DONE_EFFECT_DURATION_MS + 50;
    vi.advanceTimersByTime(TODO_ALL_DONE_EFFECT_DURATION_MS + 50);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(false);

    // Step 4: /effects off immediately cancels active all_done celebration
    nowMs += 100;
    await todoTool!.execute("c4", { tasks: [{ id: "x1", title: "Quick fix", status: "in_progress" }] }, undefined, undefined, ctx);
    nowMs += 100;
    await todoTool!.execute("c5", { tasks: [{ id: "x1", title: "Quick fix", status: "done" }] }, undefined, undefined, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(true);
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { enabled: false });
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(false);

    // Step 5: re-enable via event bus, start all_done, then session_tree cancels immediately
    pi.events.emit(TUI_EFFECTS_CHANGED_EVENT, { enabled: true });
    nowMs += 100;
    await todoTool!.execute("c6", { tasks: [{ id: "x2", title: "Verify", status: "in_progress" }] }, undefined, undefined, ctx);
    nowMs += 100;
    await todoTool!.execute("c7", { tasks: [{ id: "x2", title: "Verify", status: "done" }] }, undefined, undefined, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(true);
    for (const fn of handlers.get("session_tree") ?? []) await fn({}, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(false);

    // Step 6: session_shutdown unsubscribes cleanly
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    expect(busListeners.get(TUI_EFFECTS_CHANGED_EVENT)?.size ?? 0).toBe(0);
  });

  it("flashes newly completed row inside an open TeaTodoPanel and cleans up timers on close", () => {
    vi.useFakeTimers();
    let nowMs = 80_000;
    const tui = createStubTui();
    const panel = new TeaTodoPanel({
      initialState: baseTasks,
      tui,
      theme: TAG_THEME,
      canExportTwl: true,
      onDone: () => {},
      now: () => nowMs,
    });

    const nextState: TodoBranchState = {
      revision: 2,
      tasks: [
        { id: "t1", title: "Parse CLI flags", status: "done" },
        { id: "t2", title: "Write tests", status: "in_progress", blockedBy: ["t1"] },
      ],
    };
    const effect = detectTodoCompletionEffect(baseTasks, nextState, nowMs)!;
    panel.updateState(nextState, effect);
    expect(panel.render(80).some((l) => stripAnsi(l).includes("✧ t1"))).toBe(true);

    nowMs += 200;
    vi.advanceTimersByTime(200);
    expect(panel.render(80).some((l) => stripAnsi(l).includes("✦ t1"))).toBe(true);

    panel.forceClose();
    const rendersAfterClose = tui.renderCount;
    nowMs += 1000;
    vi.advanceTimersByTime(1000);
    expect(tui.renderCount).toBe(rendersAfterClose);
  });

  it("stays disabled when display.effects=false in tea.local.json or under NO_COLOR", async () => {
    const teaHome = makeTempDir("tea-todo-fx-off-home-");
    const cwd = makeTempDir("tea-todo-fx-off-cwd-");
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { effects: false } }));
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
    const widgets = new Map<string, unknown>();
    let todoTool: {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: ExtensionContext,
      ) => Promise<unknown>;
    } | null = null;

    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool(def: typeof todoTool & { name: string }) {
        if (def.name === "todo_write") todoTool = def;
      },
      registerCommand() {},
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: { getBranch: () => entries, getEntries: () => entries, buildContextEntries: () => entries },
      ui: {
        notify() {},
        setWidget(key: string, factory: unknown) {
          if (factory === undefined) widgets.delete(key);
          else widgets.set(key, factory);
        },
      },
    } as unknown as ExtensionContext;

    registerTodoExtension(pi, env);
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

    await todoTool!.execute("c1", { tasks: [{ id: "a", title: "Task A", status: "in_progress" }] }, undefined, undefined, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(true);
    // Completing all tasks with effects=false immediately hides the widget
    await todoTool!.execute("c2", { tasks: [{ id: "a", title: "Task A", status: "done" }] }, undefined, undefined, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(false);
  });

  it("covers all_done with skipped tasks, rail wave inclusion, cache key transitions, untrusted title sanitization, /todo clear & open panel cancellation, and panel dispose()", async () => {
    vi.useFakeTimers();
    let nowMs = 90_000;

    // 1. all_done with skipped tasks renders "All tasks finished" and lets newly done item join wave after 600ms
    const prevMixed: TodoBranchState = {
      revision: 1,
      tasks: [
        { id: "t1", title: "First", status: "done" },
        { id: "t2", title: "Second", status: "in_progress" },
        { id: "t3", title: "Third", status: "skipped" },
      ],
    };
    const nextMixed: TodoBranchState = {
      revision: 2,
      tasks: [
        { id: "t1", title: "First", status: "done" },
        { id: "t2", title: "Second", status: "done" },
        { id: "t3", title: "Third", status: "skipped" },
      ],
    };
    const mixedFx = detectTodoCompletionEffect(prevMixed, nextMixed, nowMs)!;
    expect(mixedFx.kind).toBe("all_done");
    const earlyLine = renderTodoActiveWidgetLines(nextMixed, 100, TAG_THEME, evaluateTodoEffectFrame(mixedFx, nowMs));
    expect(stripAnsi(earlyLine[0]!)).toContain("All tasks finished");
    // Cache key distinguishes spark stage & bright bit cleanly
    expect(formatTodoEffectCacheKey(mixedFx, nowMs)).not.toBe(formatTodoEffectCacheKey(mixedFx, nowMs + 120));
    expect(formatTodoEffectCacheKey(mixedFx, nowMs + 360)).not.toBe(formatTodoEffectCacheKey(mixedFx, nowMs + 600));
    // After 600ms burst ends, at sweepIndex === 9 (9 % 8 === 1 === rail index of t2), t2 joins the ✦ wave!
    const waveFrame = evaluateTodoEffectFrame(mixedFx, nowMs + 9 * 120)!;
    const waveLine = renderTodoActiveWidgetLines(nextMixed, 100, TAG_THEME, waveFrame);
    expect(stripAnsi(waveLine[0]!)).toContain("✦ t2");

    // 2. Untrusted ANSI / BiDi task titles are sanitized in item_done widget headline
    const dirtyPrev: TodoBranchState = { revision: 1, tasks: [{ id: "d1", title: "Clean", status: "in_progress" }, { id: "d2", title: "Next", status: "pending" }] };
    const dirtyNext: TodoBranchState = { revision: 2, tasks: [{ id: "d1", title: "\x1b[31mEvil\u202eTitle\x07", status: "done" }, { id: "d2", title: "Next", status: "in_progress" }] };
    const dirtyFx = detectTodoCompletionEffect(dirtyPrev, dirtyNext, nowMs)!;
    const dirtyLine = renderTodoActiveWidgetLines(dirtyNext, 100, TAG_THEME, evaluateTodoEffectFrame(dirtyFx, nowMs));
    expect(dirtyLine[0]).not.toContain("\u202e");
    expect(dirtyLine[0]).not.toContain("\x07");
    expect(stripAnsi(dirtyLine[0]!)).toContain("EvilTitle");

    // 3. TeaTodoPanel.dispose() cancels effect timer cleanly even without forceClose()
    const tui = createStubTui();
    const panel = new TeaTodoPanel({
      initialState: baseTasks,
      tui,
      theme: TAG_THEME,
      canExportTwl: true,
      onDone: () => {},
      now: () => nowMs,
    });
    panel.updateState(dirtyNext, dirtyFx);
    panel.dispose();
    const rendersAtDispose = tui.renderCount;
    nowMs += 1000;
    vi.advanceTimersByTime(1000);
    expect(tui.renderCount).toBe(rendersAtDispose);

    // 4. /todo clear and opening /todo panel cancel active all_done celebration
    const teaHome = makeTempDir("tea-todo-cancel-home-");
    const cwd = makeTempDir("tea-todo-cancel-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
    const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
    const widgets = new Map<string, unknown>();
    let todoTool: { execute: (id: string, p: Record<string, unknown>, s: AbortSignal | undefined, u: unknown, c: ExtensionContext) => Promise<unknown> } | null = null;
    const pi = {
      on: (ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerTool: (def: typeof todoTool & { name: string }) => { if (def.name === "todo_write") todoTool = def; },
      registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => commands.set(name, def),
      appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
      events: { on: () => () => {} },
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd, hasUI: true, mode: "tui",
      sessionManager: { getBranch: () => entries, getEntries: () => entries, buildContextEntries: () => entries },
      ui: {
        notify() {},
        setWidget(key: string, factory: unknown) { if (factory === undefined) widgets.delete(key); else widgets.set(key, factory); },
        async custom() { return { kind: "close" }; },
      },
    } as unknown as ExtensionContext;

    registerTodoExtension(pi, env, () => nowMs);
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

    await todoTool!.execute("c1", { tasks: [{ id: "k1", title: "Step", status: "in_progress" }] }, undefined, undefined, ctx);
    nowMs += 100;
    await todoTool!.execute("c2", { tasks: [{ id: "k1", title: "Step", status: "done" }] }, undefined, undefined, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(true);
    // /todo clear immediately removes active celebration widget
    await commands.get("todo")!.handler("clear", ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(false);

    // Opening /todo panel during all_done cancels celebration and does not leave widget behind on close
    await todoTool!.execute("c3", { tasks: [{ id: "k2", title: "Step 2", status: "in_progress" }] }, undefined, undefined, ctx);
    nowMs += 100;
    await todoTool!.execute("c4", { tasks: [{ id: "k2", title: "Step 2", status: "done" }] }, undefined, undefined, ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(true);
    await commands.get("todo")!.handler("show", ctx);
    expect(widgets.has(TODO_WIDGET_KEY)).toBe(false);
  });
});

describe("Power Mode Form B (particle sky, combo meter, OKLCH ink glow, mouse offset & todo fireworks)", () => {
  const TRUECOLOR_THEME = {
    fg(color: string, text: string): string {
      const rgb = color === "accent" ? "99;214;182" : color === "warning" ? "244;190;106" : "224;233;235";
      return `\x1b[38;2;${rgb}m${text}\x1b[0m`;
    },
    bold(text: string): string {
      return `\x1b[1m${text}\x1b[0m`;
    },
    getFgAnsi(color: string): string {
      if (color === "accent") return "\x1b[38;2;99;214;182m";
      if (color === "text") return "\x1b[38;2;224;233;235m";
      return "\x1b[38;2;88;106;118m";
    },
  };

  it("simulates 2D particles, combo milestones, ink sparks, and staggered todo fireworks in PowerModeEngine", () => {
    const engine = new PowerModeEngine(42);
    expect(engine.getNextFrameDelayMs(1000)).toBeNull();

    // 10 keystrokes hit the 10x NICE! milestone and populate particles & ink sparks
    let t = 1000;
    for (let i = 0; i < 10; i += 1) {
      engine.spawnKeystroke({ cursorCol: 8 + i, nowMs: t, insertedGraphemes: 1 });
      t += 60;
    }
    const combo = engine.getComboSnapshot(t);
    expect(combo?.combo).toBe(10);
    expect(combo?.milestone).toBe("NICE!");
    expect(engine.sampleParticles(t).length).toBeGreaterThan(0);
    expect(engine.getInkSparkAges(t).length).toBeGreaterThan(0);
    expect(engine.getNextFrameDelayMs(t)).toBe(36);

    // Backspace (insertedGraphemes=0) clears ink sparks
    engine.spawnKeystroke({ cursorCol: 17, nowMs: t + 20, insertedGraphemes: 0 });
    expect(engine.getInkSparkAges(t + 20)).toEqual([]);

    // After ink glow + particles expire, combo timer still ticks cleanly then resets to null after timeout
    const idleComboT = t + 800;
    expect(engine.getInkSparkAges(idleComboT)).toEqual([]);
    expect(engine.getNextFrameDelayMs(idleComboT)).toBe(100);
    expect(engine.getComboSnapshot(t + 20 + POWER_COMBO_TIMEOUT_MS + 10)).toBeNull();
    expect(engine.getNextFrameDelayMs(t + 20 + POWER_COMBO_TIMEOUT_MS + 10)).toBeNull();

    // Todo complete launches multi-volley fireworks across width
    const fireT = 20_000;
    engine.spawnTodoBurst("todo_complete", 80, fireT);
    expect(engine.getSweepProgress(fireT)).toBe(0);
    expect(engine.sampleParticles(fireT + 300).length).toBeGreaterThan(0);
    expect(engine.sampleParticles(fireT + 560).length).toBeGreaterThan(0);
  });

  it("renders width-bounded sky row, OKLCH ink glow preserving CJK + CURSOR_MARKER, across all presets", () => {
    const engine = new PowerModeEngine(7);
    let t = 5000;
    for (let i = 0; i < 25; i += 1) {
      engine.spawnKeystroke({ cursorCol: 10 + (i % 15), nowMs: t, insertedGraphemes: 1 });
      t += 40;
    }
    const particles = engine.sampleParticles(t);
    const combo = engine.getComboSnapshot(t);
    expect(combo?.milestone).toBe("HOT!");

    for (const preset of ["jade", "fireworks", "flames", "magic"] as const) {
      for (const width of [20, 40, 60, 100]) {
        const sky = renderPowerSkyRow({
          width,
          particles,
          combo,
          preset,
          theme: TRUECOLOR_THEME,
          truecolor: true,
        });
        expect(measureVisibleWidth(sky)).toBeLessThanOrEqual(width);
        if (width >= 40) expect(stripAnsi(sky)).toContain("25×");
      }
    }

    // Ink glow preserves exact plain text and CURSOR_MARKER on mixed ASCII + CJK text
    const rawLine = `hello中文效果${CURSOR_MARKER}\x1b[7m \x1b[27m`;
    const glowed = applyPowerInkGlowToLine({
      line: rawLine,
      inkAges: [0.6, 0.3, 0.05],
      combo: 12,
      preset: "jade",
      theme: TRUECOLOR_THEME,
      truecolor: true,
      textColor: { kind: "rgb", r: 224, g: 233, b: 235 },
    });
    expect(glowed).toContain(CURSOR_MARKER);
    expect(glowed).toContain("\x1b[38;2;");
    expect(stripAnsi(glowed)).toBe(stripAnsi(rawLine));
    expect(POWER_INK_GLOW_DURATION_MS).toBe(300);
  });

  it("renders Form B 4-row composer with inner sky, adjusts mouse y-coords, and fires Todo burst events live", async () => {
    vi.useFakeTimers();
    let nowMs = 30_000;
    const tui = createStubTui();
    let effectsState: { mode: "off" | "subtle" | "power"; preset: "jade" | "fireworks" | "flames" | "magic" } = {
      mode: "power",
      preset: "fireworks",
    };
    const editor = new TeaPromptEditor(
      tui as unknown as ConstructorParameters<typeof TeaPromptEditor>[0],
      {
        borderColor: (s: string) => s,
        selectList: {
          selectedPrefix: (s: string) => s,
          selectedText: (s: string) => s,
          description: (s: string) => s,
          scrollInfo: (s: string) => s,
          noMatch: (s: string) => s,
        },
      } as unknown as ConstructorParameters<typeof TeaPromptEditor>[1],
      {
        matches: (d: string, a: string) => (a === "tui.input.submit" && d === "\r"),
        getKeys: (a: string) => (a === "tui.input.submit" ? ["enter"] : []),
      } as unknown as ConstructorParameters<typeof TeaPromptEditor>[2],
      () => TRUECOLOR_THEME,
      undefined,
      undefined,
      { now: () => nowMs, getEffectsState: () => effectsState },
    );
    editor.focused = true;

    // Idle Form B renders 4 lines: [topBorder, skyRow, promptLine, bottomBorder]
    const idle = editor.render(60);
    expect(idle.length).toBe(4);
    expect(stripAnsi(idle[0]!)).toBe(` ╶${"─".repeat(56)}╴ `);
    expect(idle[1]).toBe("");
    expect(stripAnsi(idle[2]!)).toContain(">");
    expect(stripAnsi(idle[3]!)).toBe(` ╶${"─".repeat(56)}╴ `);

    // Typing spawns particles + combo badge inside skyRow (index 1) and ink glow on promptLine (index 2)
    for (const ch of "hello") {
      nowMs += 30;
      editor.handleInput(ch);
    }
    const active = editor.render(60);
    expect(active.length).toBe(4);
    expect(stripAnsi(active[1]!)).toContain("5×");
    expect(measureVisibleWidth(active[1]!)).toBeLessThanOrEqual(60);
    expect(active[2]).toContain("\x1b[38;2;");
    expect(stripAnsi(active[2]!)).toContain("hello");

    // Clicking the sky row (y=1) handles left-click focus ONLY; wheel/move/right-click pass through as undefined
    const skyClick = editor.handleMouse({
      type: "click", button: "left", x: 10, y: 1, screenX: 10, screenY: 1,
      width: 60, height: 4, shift: false, alt: false, ctrl: false,
    });
    expect(skyClick).toEqual({ handled: true, focus: true });
    expect(editor.handleMouse({
      type: "wheel", button: "none", x: 10, y: 1, screenX: 10, screenY: 1, wheelDelta: -3,
      width: 60, height: 4, shift: false, alt: false, ctrl: false,
    })).toBeUndefined();
    expect(editor.handleMouse({
      type: "move", button: "none", x: 10, y: 1, screenX: 10, screenY: 1,
      width: 60, height: 4, shift: false, alt: false, ctrl: false,
    })).toBeUndefined();
    expect(editor.handleMouse({
      type: "click", button: "right", x: 10, y: 1, screenX: 10, screenY: 1,
      width: 60, height: 4, shift: false, alt: false, ctrl: false,
    })).toBeUndefined();
    editor.handleMouse({
      type: "click", button: "left", x: 5, y: 2, screenX: 5, screenY: 2,
      width: 60, height: 4, shift: false, alt: false, ctrl: false,
    });

    // Light theme (tea-light white bg, dark text #292f31) uses high-contrast dark-saturated ink glow, never near-white
    const lightTheme = {
      appearance: "light",
      fg(color: string, text: string): string {
        const rgb = color === "accent" ? "0;110;93" : "41;47;49";
        return `\x1b[38;2;${rgb}m${text}\x1b[0m`;
      },
      bold(text: string): string { return `\x1b[1m${text}\x1b[0m`; },
      getFgAnsi(color: string): string {
        if (color === "accent") return "\x1b[38;2;0;110;93m";
        if (color === "text") return "\x1b[38;2;41;47;49m";
        return "\x1b[38;2;140;155;162m";
      },
    };
    const lightGlow = applyPowerInkGlowToLine({
      line: `abc${CURSOR_MARKER}\x1b[7m \x1b[27m`,
      inkAges: [0.05],
      combo: 45,
      preset: "fireworks",
      theme: lightTheme,
      truecolor: true,
      isLight: true,
      textColor: { kind: "rgb", r: 41, g: 47, b: 49 },
    });
    const lightRgb = /\x1b\[38;2;(\d+);(\d+);(\d+)m/.exec(lightGlow);
    expect(lightRgb).not.toBeNull();
    // Ensure light-theme hot color is NOT washed-out near-white (average RGB < 200)
    expect((Number(lightRgb![1]) + Number(lightRgb![2]) + Number(lightRgb![3])) / 3).toBeLessThan(200);

    // Exact 18-row threshold retains the 4-row particle sky
    tui.terminal.rows = 18;
    expect(editor.render(60).length).toBe(4);

    // Pre-render shrink below 18 rows keeps handleMouse aligned with the last rendered 4-row frame
    tui.terminal.rows = 17;
    editor.handleMouse({
      type: "click", button: "left", x: 5, y: 2, screenX: 5, screenY: 2,
      width: 60, height: 4, shift: false, alt: false, ctrl: false,
    });
    expect(editor.getCursor().col).toBe(2);

    // Short terminal pane (< 18 rows) omits the sky row (3 compact rows) while preserving OKLCH ink glow, border ripples, and direct y=1 mouse hit-testing
    nowMs += 40;
    editor.handleInput("!");
    const shortLines = editor.render(60);
    expect(shortLines.length).toBe(3);
    expect(shortLines[0]).not.toBe(idle[0]);
    expect(shortLines[1]!.slice(shortLines[1]!.indexOf(">") + 1)).toContain("\x1b[38;2;");
    expect(shortLines[2]).not.toBe(idle[3]);
    expect(stripAnsi(shortLines[1]!)).toContain("he!llo");
    editor.handleMouse({
      type: "click", button: "left", x: 4, y: 1, screenX: 4, screenY: 1,
      width: 60, height: 3, shift: false, alt: false, ctrl: false,
    });
    expect(editor.getCursor().col).toBe(1);
    tui.terminal.rows = 30;

    // Switching back to subtle immediately returns to 3-row compact composer
    effectsState = { mode: "subtle", preset: "jade" };
    editor.disposeEffects();
    expect(editor.render(60).length).toBe(3);

    // Re-enabling power mode and triggering Todo fireworks burst populates sky row
    effectsState = { mode: "power", preset: "jade" };
    nowMs += 500;
    editor.triggerPowerBurst("todo_complete");
    nowMs += 60;
    const fireworks = editor.render(60);
    expect(fireworks.length).toBe(4);
    expect(stripAnsi(fireworks[1]!).trim().length).toBeGreaterThan(0);

    // Verify Todo extension emits TUI_POWER_BURST_EVENT on completion
    const teaHome = makeTempDir("tea-power-todo-home-");
    const cwd = makeTempDir("tea-power-todo-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete env.NO_COLOR;
    const bursts: unknown[] = [];
    const handlers = new Map<string, Array<(e: unknown, c: ExtensionContext) => unknown>>();
    const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
    let todoTool: { execute: (id: string, p: Record<string, unknown>, s: AbortSignal | undefined, u: unknown, c: ExtensionContext) => Promise<unknown> } | null = null;
    const pi = {
      on: (ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerTool: (def: typeof todoTool & { name: string }) => { if (def.name === "todo_write") todoTool = def; },
      registerCommand() {},
      appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
      events: {
        on: () => () => {},
        emit: (ch: string, payload: unknown) => { if (ch === TUI_POWER_BURST_EVENT) bursts.push(payload); },
      },
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd, hasUI: true, mode: "tui",
      sessionManager: { getBranch: () => entries, getEntries: () => entries, buildContextEntries: () => entries },
      ui: { notify() {}, setWidget() {} },
    } as unknown as ExtensionContext;
    registerTodoExtension(pi, env, () => nowMs);
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
    await todoTool!.execute("c1", { tasks: [{ id: "p1", title: "Ship power mode", status: "in_progress" }] }, undefined, undefined, ctx);
    await todoTool!.execute("c2", { tasks: [{ id: "p1", title: "Ship power mode", status: "done" }] }, undefined, undefined, ctx);
    expect(bursts).toEqual([{ kind: "todo_complete", count: 1 }]);
  });
});
