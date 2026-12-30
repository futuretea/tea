import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultResourceLoader, type ExtensionAPI, type ExtensionCommandContext, SettingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { resolveBundledThemePaths } from "../../src/core/config/bundled-themes.js";
import { TUI_EFFECTS_CHANGED_EVENT } from "../../src/core/config/display-config.js";
import { resolveSlashCommandSyntaxHint } from "../../src/core/tui/terminal-ux.js";
import { registerPromptEditorExtension, type TeaPromptEditor } from "../../src/extensions/prompt-editor-ext.js";
import { renderDive } from "../../src/extensions/tui/terminal-ux/dive-render.js";
import { renderPulseTrack } from "../../src/extensions/tui/terminal-ux/pulse-render.js";
import { renderRideTrack } from "../../src/extensions/tui/terminal-ux/ride-render.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

const themes = new Map<string, Theme>();
let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "tea-ride-"));
  const loader = new DefaultResourceLoader({
    cwd: home, agentDir: home, settingsManager: SettingsManager.inMemory(), noExtensions: true,
    noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
    additionalThemePaths: resolveBundledThemePaths(),
  });
  await loader.reload();
  for (const t of loader.getThemes().themes) themes.set(t.name!, t);
  return () => rmSync(home, { recursive: true, force: true });
});
afterEach(() => vi.useRealTimers());

it.each(["tea-ember", "tea-ember-light"])("draws seven real terminal rows with a layered wake, moving wheels and a stationary brake frame (%s)", async (themeName) => {
  const theme = themes.get(themeName)!;
  const base = { position: 0.6, speed: 1, distance: 160, holding: false };
  for (const columns of [32, 40, 60, 80, 100, 120, 160]) {
    const lines = renderRideTrack(columns, theme, base);
    expect(lines.map(visibleWidth)).toEqual(Array(7).fill(columns));
    const tty = await renderInVirtualTerminal(lines, { cols: columns });
    expect(tty.wrappedRows).toEqual([]);
    expect(tty.rows).toEqual(lines.map(stripTerminalSequences));
    expect(tty.rows[0]).toMatch(/[\u2801-\u28ff]/u);
    expect(tty.rows[4]).toContain("█");
    if (columns >= 60) expect(tty.rows[4]).toMatch(/░+▒+▓+█+/u);
    const next = renderRideTrack(columns, theme, { ...base, distance: 166 });
    expect(next[6]).not.toBe(lines[6]);
    expect(next[5]).not.toBe(lines[5]);
  }
  expect(renderRideTrack(31, theme, base)).toEqual([]);
  const brake = renderRideTrack(80, theme, { ...base, speed: 0, holding: true });
  expect(brake.join("")).toContain(theme.getFgAnsi("warning"));
  expect(stripTerminalSequences(brake[4]!)).not.toContain("██");
});

type Handler = (event: unknown, ctx: ExtensionCommandContext) => unknown;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Widget = { render(width: number): string[]; dispose?(): void };

function harness(env: NodeJS.ProcessEnv = {}, mode = "tui", initialTheme = "tea-light") {
  vi.useFakeTimers();
  const commands = new Map<string, Command>();
  const hooks = new Map<string, Handler[]>();
  const bus = new Map<string, (payload: unknown) => void>();
  const settings = { theme: "tea-light/tea-dark" };
  const pi = {
    getSettings: () => ({ ...settings }),
    registerCommand(name: string, cmd: Command) { commands.set(name, cmd); },
    getCommands: () => [],
    on(name: string, fn: Handler) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
    events: { on(name: string, fn: (payload: unknown) => void) { bus.set(name, fn); return () => bus.delete(name); } },
  } as unknown as ExtensionAPI;
  const tui = { terminal: { columns: 100, rows: 36 }, requestRender: vi.fn() };
  const widgets = new Map<string, Widget>();
  let editor: TeaPromptEditor | undefined;
  let selected = themes.get(initialTheme)!;
  const ui = {
    get theme() { return selected; },
    getTheme(name: string) { return themes.get(name); },
    setTheme: vi.fn((theme: Theme) => { selected = theme; return { success: true }; }),
    notify: vi.fn(),
    setWidget(name: string, factory?: (t: typeof tui, theme: Theme) => Widget) {
      widgets.get(name)?.dispose?.();
      if (factory) widgets.set(name, factory(tui, selected));
      else widgets.delete(name);
    },
    custom: vi.fn(),
    setEditorComponent(factory: (...args: unknown[]) => TeaPromptEditor) {
      editor = factory(tui, { borderColor: (s: string) => s }, getKeybindings());
      editor.focused = true;
      editor.onSubmit = () => {};
    },
  };
  const activity = { idle: true, signal: undefined as AbortSignal | undefined };
  const ctx = {
    cwd: home, ui, mode, hasUI: true, isIdle: () => activity.idle,
    get signal() { return activity.signal; },
    sessionManager: { getEntries: () => [], getBranch: () => [] },
  } as unknown as ExtensionCommandContext;
  registerPromptEditorExtension(pi, { TEA_HOME: home, TERM: "xterm-256color", ...env });
  function emit(name: string, payload = {}) {
    for (const fn of hooks.get(name) ?? []) fn(payload, ctx);
  }
  emit("session_start");
  const ride = commands.get("ride")!;
  const lines = (width = 100) => widgets.get("tea-ride")?.render(width).map(stripTerminalSequences) ?? [];
  return {
    ride, ui, editor: editor!, emit, tui, lines, bus, widgets, settings, activity,
    command: (arg = "") => ride.handler(arg, ctx),
    dive: (arg = "") => commands.get("dive")!.handler(arg, ctx),
    pulse: (arg = "") => commands.get("pulse")!.handler(arg, ctx),
    speedBar: () => widgets.get("tea-ride")!.render(100)[3]!.split("  ").at(-1)!.trimStart(),
    phase: () => lines()[2]?.trimEnd().split(/\s+/).at(-1),
    effects: (mode: string) => bus.get(TUI_EFFECTS_CHANGED_EVENT)!({ mode }),
  };
}

it.each([
  { initial: "tea-light", expectedEmber: "tea-ember-light", other: "tea-dark" },
  { initial: "tea-dark", expectedEmber: "tea-ember", other: "tea-light" },
])("offers a session-only toggle matching appearance ($initial -> $expectedEmber) and restores without overriding later choices", async ({ initial, expectedEmber, other }) => {
  const h = harness({}, "tui", initial);
  expect(resolveSlashCommandSyntaxHint("/ride ")).toBe("/ride [on|off|status]");
  expect((await h.ride.getArgumentCompletions!("o"))?.map(i => i.value)).toEqual(["on", "off"]);
  await h.command("status");
  await h.command("on nope");
  expect(h.ui.setTheme).not.toHaveBeenCalled();
  expect(h.editor.render(100)).toHaveLength(4);
  await h.command();
  await h.command("on");
  expect(h.ui.theme).toBe(themes.get(expectedEmber));
  expect(h.ui.theme.appearance).toBe(themes.get(initial)!.appearance);
  expect(h.ui.setTheme).toHaveBeenCalledTimes(1);
  expect(h.phase()).toBe("IDLE");
  expect(h.editor.render(100)).toHaveLength(3);
  h.editor.handleInput("a");
  expect(h.phase()).toBe("INPUT");
  h.editor.handleInput("\r");
  expect(h.phase()).toBe("START");
  vi.advanceTimersByTime(500);
  expect(h.phase()).toBe("IDLE");
  await h.command();
  expect(h.ui.theme).toBe(themes.get(initial));
  expect(h.widgets.has("tea-ride")).toBe(false);
  expect(h.editor.render(100)).toHaveLength(4);
  await h.command("on");
  h.ui.setTheme(themes.get(other)!);
  await h.command("off");
  expect(h.ui.theme).toBe(themes.get(other));
  expect(vi.getTimerCount()).toBe(0);
});

it("follows real activity, overlap, prompts and terminal settlement, not an elapsed-time script", async () => {
  const h = harness();
  await h.command();
  h.emit("agent_start");
  expect(h.phase()).toBe("START");
  vi.advanceTimersByTime(400);
  expect(h.phase()).toBe("THINK");
  h.emit("tool_execution_start", { toolName: "read", toolCallId: "a" });
  expect(h.phase()).toBe("READ");
  h.emit("tool_execution_start", { toolName: "edit", toolCallId: "b" });
  const parallel = h.lines();
  expect(parallel[2]).toMatch(/FORK$/);
  vi.advanceTimersByTime(100);
  expect(h.lines()).not.toEqual(parallel);
  h.emit("tool_execution_end", { toolCallId: "a" });
  expect(h.phase()).toBe("EDIT");
  h.emit("tool_execution_end", { toolCallId: "b" });
  h.emit("tool_execution_start", { toolName: "ask_user", toolCallId: "q" });
  const held = h.lines();
  expect(h.phase()).toBe("HOLD");
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(5000);
  expect(h.lines()).toEqual(held);
  h.emit("ui_prompt_start", { kind: "custom" });
  expect(h.lines()).toEqual([]);
  h.emit("ui_prompt_end");
  expect(h.lines()).toEqual(held);
  h.emit("tool_execution_end", { toolCallId: "q" });
  h.emit("message_update", { assistantMessageEvent: { type: "text_delta" } });
  expect(h.phase()).toBe("REPLY");
  h.emit("agent_end", { messages: [] });
  expect(h.phase()).not.toBe("DONE");
  h.emit("agent_settled", { aborted: false });
  expect(h.phase()).toBe("DONE");
  expect(h.lines().join("")).not.toContain("█");
  expect(vi.getTimerCount()).toBe(0);
  h.emit("agent_start");
  h.emit("message_end", { message: { role: "assistant", stopReason: "error" } });
  h.emit("agent_settled", { aborted: false });
  expect(h.phase()).toBe("STOP");
  h.emit("agent_start");
  h.emit("agent_settled", { aborted: true });
  expect(h.phase()).toBe("STOP");
});

it("counts simultaneous leaves, not a codemode parent and its single child, as parallel work", async () => {
  const h = harness();
  await h.command();
  h.emit("agent_start");
  h.emit("tool_execution_start", { toolCallId: "cm", toolName: "codemode" });
  expect(h.phase()).toBe("RUN");
  h.emit("tool_execution_start", { toolCallId: "cm/1", parentToolCallId: "cm", toolName: "read" });
  expect(h.phase()).toBe("READ");
  h.emit("tool_execution_start", { toolCallId: "cm/2", parentToolCallId: "cm", toolName: "edit" });
  expect(h.phase()).toBe("FORK");
  h.emit("tool_execution_end", { toolCallId: "cm/1" });
  expect(h.phase()).toBe("EDIT");
  h.emit("tool_execution_end", { toolCallId: "cm/2" });
  expect(h.phase()).toBe("RUN");
  h.emit("tool_execution_end", { toolCallId: "cm" });
  expect(h.phase()).toBe("THINK");
  await h.command("off");
});

it("does not overwrite a new explicit Ember choice when leaving the temporary palette", async () => {
  for (const [initial, ember] of [["tea-light", "tea-ember-light"], ["tea-dark", "tea-ember"]] as const) {
    const h = harness({}, "tui", initial);
    await h.command("on");
    h.settings.theme = ember;
    await h.command("off");
    expect(h.ui.theme.name).toBe(ember);
    expect(h.ui.setTheme).toHaveBeenCalledTimes(1);
    expect(h.lines()).toEqual([]);
  }
});

it("reapplies the appearance-matched Ember palette after a theme preview without replacing the running widget", async () => {
  const h = harness({}, "tui", "tea-light");
  await h.command();
  expect(h.ui.theme.name).toBe("tea-ember-light");
  h.emit("agent_start");
  h.emit("tool_execution_start", { toolCallId: "r", toolName: "read" });
  const track = h.widgets.get("tea-ride");
  h.ui.setTheme(themes.get("tea-dark")!);
  await h.command("status");
  expect(h.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("/ride on"), "info");
  // Failed reapply keeps the warning as the final toast instead of echoing a status info toast.
  h.ui.getTheme = name => name === "tea-ember" ? undefined : themes.get(name);
  await h.command("on");
  expect(h.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("tea-ember"), "warning");
  h.ui.getTheme = name => themes.get(name);
  await h.command("on");
  expect(h.ui.theme.name).toBe("tea-ember");
  expect(h.widgets.get("tea-ride")).toBe(track);
  expect(h.phase()).toBe("READ");
  await h.command("off");
  expect(h.ui.theme.name).toBe("tea-dark");
});

it("keeps an already-selected Ember theme untouched across /ride on/off and recognizes manual opposite-Ember switches", async () => {
  for (const ember of ["tea-ember-light", "tea-ember"] as const) {
    const h = harness({}, "tui", ember);
    await h.command("on");
    expect(h.ui.theme.name).toBe(ember);
    expect(h.ui.setTheme).not.toHaveBeenCalled();
    await h.command("off");
    expect(h.ui.theme.name).toBe(ember);
    expect(h.ui.setTheme).not.toHaveBeenCalled();
  }
  const h = harness({}, "tui", "tea-light");
  await h.command("on");
  h.ui.setTheme(themes.get("tea-ember")!);
  await h.command("status");
  expect(h.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("/ride off to exit."), "info");
  await h.command("off");
  expect(h.ui.theme.name).toBe("tea-ember");
});

it("only adopts a running agent, never a manual compaction, on mid-operation activation", async () => {
  const h = harness();
  h.activity.idle = false;
  await h.command();
  expect(h.phase()).toBe("IDLE");
  expect(vi.getTimerCount()).toBe(0);
  await h.command("off");
  h.activity.signal = new AbortController().signal;
  await h.command();
  expect(h.phase()).toBe("START");
  expect(vi.getTimerCount()).toBe(1);
  h.emit("agent_settled", { aborted: false });
  expect(vi.getTimerCount()).toBe(0);
});

it("yields all seven rows to native selectors and extension panels even in tall windows", async () => {
  const h = harness();
  await h.command();
  h.emit("agent_start");
  expect(h.lines()).toHaveLength(7);
  const menu = vi.spyOn(h.editor, "isShowingAutocomplete").mockReturnValue(true);
  expect(h.lines()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  menu.mockRestore();
  expect(h.lines()).toHaveLength(7);
  h.editor.focused = false;
  expect(h.lines()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  h.editor.focused = true;
  expect(h.lines()).toHaveLength(7);
  h.emit("ui_prompt_start", { kind: "custom" });
  expect(h.lines()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  h.emit("ui_prompt_end");
  expect(h.lines()).toHaveLength(7);
  await h.command("off");
});

it("suspends frames in small panes, on live effects changes, branch navigation, exit and shutdown", async () => {
  const h = harness();
  await h.command();
  h.emit("agent_start");
  for (const width of [34, 40, 60, 80, 100, 120, 160]) {
    const lines = h.lines(width);
    expect(lines).toHaveLength(7);
    expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
  }
  expect(vi.getTimerCount()).toBe(1);
  expect(h.lines(33)).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  h.tui.terminal.rows = 18;
  expect(h.lines()).toEqual([]);
  h.tui.terminal.rows = 30;
  expect(h.lines()).toHaveLength(7);
  h.effects("off");
  expect(vi.getTimerCount()).toBe(0);
  expect(h.lines()).toEqual([]);
  expect(h.ui.theme.name).toBe("tea-ember-light");
  h.effects("power");
  expect(h.lines()).toHaveLength(7);
  h.emit("session_tree");
  expect(h.phase()).toBe("IDLE");
  expect(vi.getTimerCount()).toBe(0);
  h.emit("agent_start");
  expect(h.lines()).toHaveLength(7);
  await h.command("off");
  expect(h.widgets.has("tea-ride")).toBe(false);
  // Exiting /ride mid-turn hands off cleanly to the composer working glint until settlement
  expect(vi.getTimerCount()).toBe(1);
  h.emit("agent_settled", { aborted: false });
  expect(vi.getTimerCount()).toBe(0);
  await h.command();
  h.emit("agent_start");
  expect(h.lines()).toHaveLength(7);
  h.emit("session_shutdown", { reason: "reload" });
  expect(h.ui.theme.name).toBe("tea-light");
  expect(h.widgets.size).toBe(0);
  expect(h.bus.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not mount outside TUI or overwrite a palette when a required theme is unavailable", async () => {
  for (const mode of ["rpc", "print", "json"]) {
    const h = harness({}, mode);
    await h.command();
    expect(h.ui.setTheme).not.toHaveBeenCalled();
    expect(h.widgets.size).toBe(0);
  }
  for (const [initial, missing] of [
    ["tea-light", "tea-light"],
    ["tea-light", "tea-ember-light"],
    ["tea-dark", "tea-ember"],
  ] as const) {
    const h = harness({}, "tui", initial);
    h.ui.getTheme = name => name === missing ? undefined : themes.get(name);
    await h.command();
    expect(h.ui.setTheme).not.toHaveBeenCalled();
    expect(h.lines()).toEqual([]);
    expect(h.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Ride"), "warning");
  }
});

it.each([{ NO_COLOR: "1" }, { TERM: "dumb" }])("honors terminal muting (%o)", async env => {
  const h = harness(env);
  await h.command();
  h.emit("agent_start");
  expect(h.lines()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  expect(h.ui.notify).toHaveBeenCalledWith(expect.stringContaining("muted"), "info");
});

it("switches between one live sea and the road, leaving a later manual theme selection intact", async () => {
  const h = harness();
  expect(resolveSlashCommandSyntaxHint("/dive ")).toBe("/dive [on|off|status]");
  await h.dive("status");
  await h.dive("unknown");
  expect([...h.widgets.keys()]).toEqual(["tea-composer-hint"]);
  await h.dive();
  const day = h.lines();
  expect(day).toHaveLength(7);
  expect(h.ui.setTheme).not.toHaveBeenCalled();
  expect(h.editor.render(100)).toHaveLength(3);
  const widget = h.widgets.get("tea-ride");
  await h.command("off");
  expect(h.lines()).toEqual(day);
  h.emit("agent_start");
  h.emit("tool_execution_start", { toolCallId: "one", toolName: "read" });
  await h.command();
  expect(h.phase()).toBe("READ");
  expect(h.ui.theme.name).toBe("tea-ember-light");
  await h.dive("on");
  expect(h.ui.theme.name).toBe("tea-light");
  expect(h.widgets.get("tea-ride")).toBe(widget);
  expect([...h.widgets.keys()]).toEqual(["tea-composer-hint", "tea-ride"]);
  expect(h.lines().join("")).not.toContain("▰");
  h.ui.setTheme(themes.get("tea-dark")!);
  expect(h.lines().slice(0, 3)).not.toEqual(day.slice(0, 3));
  await h.dive();
  expect(h.ui.theme.name).toBe("tea-dark");
  expect([...h.widgets.keys()]).toEqual(["tea-composer-hint"]);
  // Exiting /dive mid-turn resumes composer working glint until the turn settles
  expect(vi.getTimerCount()).toBe(1);
  h.emit("agent_settled", { aborted: false });
  expect(vi.getTimerCount()).toBe(0);
});

it("does not lose Dive when the Ember palette cannot be loaded", async () => {
  const h = harness();
  await h.dive();
  const scene = h.lines();
  h.ui.getTheme = () => undefined;
  await h.command("on");
  expect(h.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("tea-ember-light"), "warning");
  expect(h.lines()).toEqual(scene);
  await h.dive("off");
  expect([...h.widgets.keys()]).toEqual(["tea-composer-hint"]);
});

it.each(["tea-light", "tea-dark"])("renders seven unwrapped rows across the dolphin arc (%s)", async initial => {
  const theme = themes.get(initial)!;
  for (const cols of [34, 40, 60, 80, 100, 120, 160]) {
    for (const jump of [0.25, 0.5, 0.75, 1.1]) {
      const lines = renderDive(cols - 2, theme, { tide: 1, height: 12, jump }).map(line => ` ${line}`);
      expect(lines.map(visibleWidth)).toEqual(Array(7).fill(cols - 1));
      const tty = await renderInVirtualTerminal(lines, { cols });
      expect(tty.wrappedRows).toEqual([]);
      expect(tty.rows).toEqual(lines.map(stripTerminalSequences));
      if (jump === 0.5) expect(tty.rows[1]).toMatch(/⣿⣿⣷?⣶{4}/u);
    }
  }
});

it.each(["tea-light", "tea-dark"])("stops Dive for prompts, muted effects and shutdown (%s)", async initial => {
  const h = harness({}, "tui", initial);
  await h.dive();
  expect(vi.getTimerCount()).toBe(0);
  h.emit("agent_start");
  expect(h.lines(33)).toEqual([]);
  h.tui.terminal.rows = 21;
  expect(h.lines()).toEqual([]);
  h.tui.terminal.rows = 22;
  expect(h.lines()).toHaveLength(7);
  h.emit("ui_prompt_start");
  expect(h.lines()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  h.emit("ui_prompt_end");
  expect(h.lines()).toHaveLength(7);
  h.effects("off");
  expect(h.lines()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  h.effects("subtle");
  expect(h.lines()).toHaveLength(7);
  h.emit("session_shutdown", { reason: "reload" });
  expect(h.widgets.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("responds to typing cadence, not bracketed paste or bulk insertion", async () => {
  const h = harness();
  await h.command();
  h.editor.handleInput("\x1b[200~pasted text\x1b[201~");
  h.editor.handleInput("abc");
  expect(h.phase()).toBe("IDLE");
  h.editor.handleInput("字");
  expect(h.phase()).toBe("INPUT");
  const trail = () => h.lines()[4]!.match(/[░▒▓█]/gu)?.length ?? 0;
  const first = trail();
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(90);
    h.editor.handleInput("a");
    h.lines();
  }
  expect(trail()).toBeGreaterThan(first);
  vi.advanceTimersByTime(500);
  expect(h.phase()).toBe("IDLE");
  expect(trail()).toBe(0);
});

it("eases the ride up and down with live output rather than a fixed reply speed", async () => {
  const h = harness();
  await h.command();
  h.emit("agent_start");
  const send = (delta: string) => h.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta } });
  const trail = () => h.lines()[4]!.match(/[░▒▓█]/gu)?.length ?? 0;
  send("a");
  const slow = trail();
  send("x".repeat(800));
  expect(trail()).toBe(slow);
  for (let i = 0; i < 20; i++) {
    vi.advanceTimersByTime(50);
    send("x".repeat(20));
    h.lines();
  }
  const fast = trail();
  expect(fast).toBeGreaterThan(slow);
  for (let i = 0; i < 50; i++) {
    vi.advanceTimersByTime(100);
    h.lines();
  }
  expect(h.phase()).toBe("REPLY");
  expect(trail()).toBeLessThan(fast);
  h.emit("agent_settled", { aborted: false });
  expect(vi.getTimerCount()).toBe(0);
});

it("does not replay cumulative tokens or carry a fast stream into the next message", async () => {
  const h = harness();
  await h.command();
  h.emit("agent_start");
  const tick = (output: number, delta = "") => {
    vi.advanceTimersByTime(100);
    h.emit("message_update", { assistantMessageEvent: {
      type: "text_delta", delta, partial: { role: "assistant", usage: { output } },
    } });
    return h.lines()[4]!.match(/[░▒▓█]/gu)?.length ?? 0;
  };
  const fast = tick(150);
  for (let i = 0; i < 40; i++) tick(150);
  expect(tick(150)).toBeLessThan(fast);
  for (let i = 1; i <= 20; i++) tick(150 + i * 12);
  const before = tick(390);
  h.emit("message_end", { message: { role: "assistant", stopReason: "toolUse" } });
  h.emit("message_start", { message: { role: "assistant" } });
  for (let i = 0; i < 10; i++) tick(0);
  expect(tick(0)).toBeLessThan(before);
  for (let i = 1; i <= 20; i++) tick(i * 12);
  expect(tick(240)).toBeGreaterThan(before / 2);
  h.emit("session_tree");
  h.emit("agent_start");
  const initial = tick(1);
  for (let i = 0; i < 7; i++) tick(1, "x".repeat(60));
  expect(tick(1)).toBeGreaterThan(initial);
  h.emit("agent_settled", { aborted: false });
});

it("counts shared usage once across starts, thinking and text, even when joining mid-message", async () => {
  const h = harness();
  await h.command();
  const sample = (type: string, output: number, delta = "") => h.emit("message_update", {
    assistantMessageEvent: { type, delta, partial: { role: "assistant", usage: { output } } },
  });
  for (const events of [["text_delta"], ["text_start", "text_delta"], ["thinking_delta", "text_delta"]]) {
    h.emit("agent_start");
    for (const type of events) sample(type, 80, type === "text_start" ? "" : "x".repeat(160));
    expect(h.speedBar()).toContain(h.ui.theme.fg("accent", "▰▰▰▰"));
    h.emit("agent_settled", { aborted: false });
  }
  await h.command("off");
  h.activity.signal = new AbortController().signal;
  await h.command("on");
  sample("text_delta", 501, "a");
  expect(h.speedBar()).toContain(h.ui.theme.fg("accent", "▰▰"));
  await h.command("off");
});

it("does not accelerate through the prefix of an unbracketed paste split by the terminal", async () => {
  const h = harness();
  await h.command();
  for (const ch of "abcdefgh") {
    vi.advanceTimersByTime(4);
    h.editor.handleInput(ch);
  }
  const burst = h.speedBar();
  expect(h.editor.getText()).toBe("abcdefgh");
  h.emit("session_tree");
  vi.advanceTimersByTime(500);
  h.editor.handleInput("a");
  expect(burst).toBe(h.speedBar());
  await h.command("off");
});

it("keeps the sea calm before output, then leaps more often at sustained high throughput", async () => {
  const h = harness();
  await h.dive();
  const sky = () => h.lines().slice(0, 3).map(line => line.slice(12, 70)).join("").trim();
  function jumps(tokens: number) {
    h.emit("agent_start");
    h.emit("message_start", { message: { role: "assistant" } });
    let count = 0, airborne = false;
    for (let i = 1; i <= 300; i++) {
      if (tokens) h.emit("message_update", { assistantMessageEvent: {
        type: "thinking_delta", delta: "", partial: { role: "assistant", usage: { output: tokens * i } },
      } });
      vi.advanceTimersByTime(100);
      const visible = !!sky();
      if (visible && !airborne) count++;
      airborne = visible;
    }
    h.emit("agent_settled", { aborted: false });
    expect(sky()).toBe("");
    expect(vi.getTimerCount()).toBe(0);
    return count;
  }
  expect(jumps(0)).toBe(0);
  const slow = jumps(1);
  expect(slow).toBeGreaterThan(0);
  const fast = jumps(12);
  expect(fast).toBeGreaterThan(slow);
  expect(fast).toBeLessThanOrEqual(4);
});

it.each(["tea-ember", "tea-ember-light"])("draws the seven-row /pulse 1px ECG oscilloscope with clean negative space and no wrapping (%s)", async (themeName) => {
  const theme = themes.get(themeName)!;
  const base = { phase: 1.45, speed: 0.85, holding: false, forking: false };
  for (const columns of [32, 40, 60, 80, 100, 120, 160]) {
    const lines = renderPulseTrack(columns, theme, base);
    expect(lines.map(visibleWidth)).toEqual(Array(7).fill(columns));
    const tty = await renderInVirtualTerminal(lines, { cols: columns });
    expect(tty.wrappedRows).toEqual([]);
    const plain = tty.rows.join("");
    expect(plain).toMatch(/[\u2801-\u28ff]/u);
    // Preserve >65% clean negative space on standard widths so heart + 1px ECG stay crisp
    if (columns >= 60) {
      const spaces = (plain.match(/ /g) ?? []).length;
      expect(spaces / plain.length).toBeGreaterThan(0.65);
    }
    const next = renderPulseTrack(columns, theme, { ...base, phase: 1.85 });
    expect(next.join("\n")).not.toBe(lines.join("\n"));
  }
  expect(renderPulseTrack(31, theme, base)).toEqual([]);

  // Resting idle frame renders cleanly without wrapping; holding shifts to amber; forking adds twin echo & ticks
  const idle = renderPulseTrack(80, theme, { phase: 0, speed: 0, holding: false, forking: false });
  const hold = renderPulseTrack(80, theme, { phase: 0, speed: 0, holding: true, forking: false });
  const fork = renderPulseTrack(80, theme, { ...base, forking: true });
  expect(idle.map(stripTerminalSequences).join("")).toMatch(/[\u2801-\u28ff]/u);
  expect(hold.join("\n")).not.toBe(idle.join("\n"));
  expect(fork.join("\n")).not.toBe(renderPulseTrack(80, theme, base).join("\n"));
  expect(stripTerminalSequences(fork[6]!)).toMatch(/[\u2801-\u28ff]/u);
});

it.each([
  { initial: "tea-dark", expectedEmber: "tea-ember" },
  { initial: "tea-light", expectedEmber: "tea-ember-light" },
])("toggles /pulse synchronously without popup reveals, preserves original palette across /ride <-> /pulse, and leaves zero idle timers ($initial)", async ({ initial, expectedEmber }) => {
  expect(resolveSlashCommandSyntaxHint("/pulse ")).toBe("/pulse [on|off|status]");
  const h = harness({}, "tui", initial);

  await h.pulse();
  expect(h.ui.custom).not.toHaveBeenCalled();
  expect(h.ui.theme.name).toBe(expectedEmber);
  expect(h.widgets.has("tea-ride")).toBe(true);
  expect(h.lines(100)).toHaveLength(7);
  expect(h.phase()).toBe("IDLE");
  expect(vi.getTimerCount()).toBe(0);

  // Activity drives ECG sweep animation and settles back to zero timers
  h.emit("agent_start");
  h.emit("tool_execution_start", { toolCallId: "t1", toolName: "parallel_readonly_subagents" });
  expect(h.phase()).toBe("FORK");
  const forkA = h.lines(100).join("\n");
  vi.advanceTimersByTime(140);
  const forkB = h.lines(100).join("\n");
  expect(forkB).not.toBe(forkA);

  h.emit("tool_execution_end", { toolCallId: "t1" });
  h.emit("tool_execution_start", { toolCallId: "q1", toolName: "ask_user" });
  expect(h.phase()).toBe("HOLD");
  expect(vi.getTimerCount()).toBe(0);

  h.emit("agent_settled", { aborted: false });
  expect(h.phase()).toBe("DONE");
  expect(vi.getTimerCount()).toBe(0);

  // Switching directly between Pulse -> Ride -> Pulse -> off preserves and restores original theme
  await h.command("on");
  expect(h.ui.theme.name).toBe(expectedEmber);
  await h.pulse("on");
  expect(h.ui.theme.name).toBe(expectedEmber);
  await h.pulse("off");
  expect(h.ui.theme.name).toBe(initial);
  expect(h.widgets.has("tea-ride")).toBe(false);

  // /effects off keeps /pulse muted with zero timers and restores theme on session_shutdown
  h.effects("off");
  await h.pulse("on");
  expect(h.ui.theme.name).toBe(expectedEmber);
  expect(h.lines(100)).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  h.emit("session_tree");
  expect(vi.getTimerCount()).toBe(0);
  h.emit("session_shutdown");
  expect(h.ui.theme.name).toBe(initial);
  expect(h.widgets.has("tea-ride")).toBe(false);
});

it("restores working-state top-border glint after exiting a scene mid-turn and pauses glint when editor loses focus", async () => {
  const h = harness({}, "tui", "tea-dark");
  h.activity.signal = new AbortController().signal;
  h.emit("agent_start");
  expect(vi.getTimerCount()).toBe(1);

  // Mounting /pulse mid-turn suppresses working glint and drives only the scene timer
  await h.pulse("on");
  expect(h.lines()).toHaveLength(7);
  expect(vi.getTimerCount()).toBe(1);

  // Exiting /pulse mid-turn restores the composer working-state glint timer
  await h.pulse("off");
  expect(h.widgets.has("tea-ride")).toBe(false);
  expect(vi.getTimerCount()).toBe(1);

  // Losing focus (e.g. native /tree selector without ui_prompt_start) suspends glint timers
  h.editor.focused = false;
  vi.advanceTimersByTime(3000);
  expect(vi.getTimerCount()).toBe(0);

  // Regaining focus and rendering resumes working glint cleanly until agent_settled
  h.editor.focused = true;
  h.editor.render(100);
  expect(vi.getTimerCount()).toBe(1);

  h.emit("agent_settled", { aborted: false });
  expect(vi.getTimerCount()).toBe(0);
});
