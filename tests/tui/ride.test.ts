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
