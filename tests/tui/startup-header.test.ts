import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus, DefaultResourceLoader, type ExtensionAPI, type ExtensionContext, SessionManager, SettingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Terminal, TuiMainScreen, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { resolveBundledThemePaths } from "../../src/core/config/bundled-themes.js";
import * as changelog from "../../src/core/config/changelog/index.js";
import { resolveEffectiveEffectsState, TUI_EFFECTS_CHANGED_EVENT, VALID_EFFECTS_PRESETS } from "../../src/core/config/display-config.js";
import { registerStartupHeaderExtension, renderTeaStartupHeaderLines } from "../../src/extensions/startup-header-ext.js";
import { WORDMARK_END } from "../../src/extensions/tui/terminal-ux/startup-wordmark.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

const themes = new Map<string, Theme>();
let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "tea-header-"));
  const loader = new DefaultResourceLoader({
    cwd: home, agentDir: home, settingsManager: SettingsManager.inMemory(), noExtensions: true,
    noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
    additionalThemePaths: resolveBundledThemePaths(),
  });
  await loader.reload();
  for (const theme of loader.getThemes().themes) themes.set(theme.name!, theme);
  return () => rmSync(home, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const snapshot = { version: "1.2.3", cwd: "~/茶室", agentCount: 2, enabledGateCount: 1 };
const dots = /[\u2801-\u28ff]/u;

it.each(["tea-dark", "tea-light"])("keeps metadata still across all four transitions and terminal sizes (%s)", async name => {
  const theme = themes.get(name)!;
  const transitions = new Set<string>();
  for (const effectsPreset of VALID_EFFECTS_PRESETS) {
    const effects = resolveEffectiveEffectsState({ effectsPreset }, {});
    for (const width of [1, 40, 51, 52, 60, 80, 100, 120, 160]) {
      const render = (frameIndex: number) => renderTeaStartupHeaderLines({ ...snapshot, frameIndex, effects }, width, theme);
      const end = render(WORDMARK_END).map(stripTerminalSequences);
      expect(render(0).map(stripTerminalSequences)).toEqual(end);
      expect(end).toHaveLength(width < 52 ? 1 : 2);
      for (let frame = 0; frame <= WORDMARK_END; frame++) {
        const lines = render(frame);
        expect(lines.map(visibleWidth)).toEqual(end.map(visibleWidth));
        const plain = lines.map(stripTerminalSequences);
        if (width < 52) expect(plain).toEqual(end);
        else expect(plain.map(line => line.slice(14))).toEqual([" v1.2.3", " ~/茶室  2 agents  1 gate"]);
      }
      expect(end.every(line => visibleWidth(line) <= width)).toBe(true);
      if (width !== 52) continue;
      const mid = render(Math.floor(WORDMARK_END / 2));
      const tty = await renderInVirtualTerminal(mid, { cols: width, rows: 3 });
      expect(tty.wrappedRows).toEqual([]);
      expect(tty.rows).toEqual(mid.map(stripTerminalSequences));
      expect(tty.rows.join("")).toMatch(dots);
      transitions.add(tty.rows.join(""));
    }
  }
  expect(transitions.size).toBe(4);
});

type Header = { render(width: number): string[]; invalidate(): void; dispose?(): void };
function mount(options: {
  env?: NodeJS.ProcessEnv; effects?: string; history?: boolean; reason?: string;
  notes?: changelog.PendingTeaChangelog; mainScreen?: TuiMainScreen; sessionManager?: SessionManager;
} = {}) {
  const dir = mkdtempSync(join(home, "session-"));
  if (options.effects) writeFileSync(join(dir, "tea.local.json"), JSON.stringify({ display: { effects: options.effects } }));
  vi.spyOn(changelog, "consumePendingTeaChangelog").mockResolvedValue(options.notes ?? null);
  vi.useFakeTimers();
  const events = createEventBus();
  const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  const pi = {
    events,
    on(name: string, fn: (event: unknown, ctx: ExtensionContext) => void) { hooks.set(name, fn); },
  } as unknown as ExtensionAPI;
  const tui = { mode: "fullscreen", requestRender: vi.fn(), terminal: { rows: 26 } };
  let header: Header;
  const ctx = {
    cwd: dir, hasUI: true, mode: "tui",
    sessionManager: options.sessionManager ?? { getBranch: () => options.history ? [{ type: "message" }] : [] },
    ui: {
      setHeader(factory: (ui: typeof tui | TuiMainScreen, theme: Theme) => Header) {
        header = factory(options.mainScreen ?? tui, themes.get("tea-dark")!);
      },
    },
  } as unknown as ExtensionContext;
  registerStartupHeaderExtension(pi, { TEA_HOME: dir, HOME: dir, ...options.env });
  const emit = (name: string, reason = "startup") => hooks.get(name)!({ reason }, ctx);
  emit("session_start", options.reason);
  return { get header() { return header; }, events, tui, emit };
}

it("starts at first paint, survives resize and invalidation, then stays cached without idle ticks", () => {
  const h = mount();
  vi.advanceTimersByTime(3000);
  expect(h.tui.requestRender).not.toHaveBeenCalled();
  const first = h.header.render(100);
  vi.advanceTimersByTime(400);
  expect(h.tui.requestRender).toHaveBeenCalled();
  const mid = h.header.render(100);
  expect(mid.join("")).toMatch(dots);
  expect(h.header.render(40)).toHaveLength(1);
  h.header.invalidate();
  expect(h.header.render(100)).toEqual(mid);
  vi.advanceTimersByTime(900);
  const final = h.header.render(100);
  expect(final.map(stripTerminalSequences)).toEqual(first.map(stripTerminalSequences));
  expect(final[0]).toContain(themes.get("tea-dark")!.getFgAnsi("accent"));
  expect(h.header.render(100)).toBe(final);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps upgrade notes in place during the sweep and reflows them only when the viewport changes", async () => {
  const h = mount({ notes: {
    previousVersion: "1.2.2", currentVersion: "1.2.3",
    entries: [{ version: "1.2.3", lines: ["- Release notes"] }],
  } });
  const render = () => h.header.render(80).map(stripTerminalSequences);
  expect(render()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(250);
  const notes = render().slice(2);
  expect(notes.join("")).toContain("Release notes");
  vi.advanceTimersByTime(300);
  expect(render().slice(2)).toEqual(notes);
  h.tui.terminal.rows = 12;
  expect(render().slice(2).join("")).toContain("Updated Tea");
  h.tui.terminal.rows = 26;
  vi.advanceTimersByTime(1000);
  expect(render().slice(2)).toEqual(notes);
});

it.each([{ width: 52, effects: "subtle" }, { width: 40, effects: "power" }])(
  "uses a short, color-only pass for $effects at $width columns", ({ width, effects }) => {
    const { header } = mount({ effects, reason: "new" });
    const first = header.render(width);
    vi.advanceTimersByTime(300);
    const mid = header.render(width);
    expect(mid).not.toEqual(first);
    expect(mid.map(stripTerminalSequences)).toEqual(first.map(stripTerminalSequences));
    vi.advanceTimersByTime(400);
    expect(header.render(width)).not.toEqual(mid);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  { effects: "off" }, { env: { NO_COLOR: "1" } }, { env: { TERM: "dumb" } },
  { history: true }, { reason: "resume" }, { reason: "fork" }, { reason: "reload" },
])("shows the static accent logo with no clock: %j", options => {
  const { header, tui } = mount(options);
  const lines = header.render(80);
  expect(lines[0]).toContain(themes.get("tea-dark")!.getFgAnsi("accent"));
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(2000);
  expect(tui.requestRender).not.toHaveBeenCalled();
});

it("does not replay on CLI startup with messages only on an inactive branch", () => {
  const sessionManager = SessionManager.inMemory(home);
  const root = sessionManager.appendModelChange("test", "model");
  sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  sessionManager.branchWithSummary(root, "back at the root");
  expect(sessionManager.getBranch().some(e => e.type === "message")).toBe(false);
  const { header } = mount({ sessionManager });
  expect(header.render(80)[0]).toContain(themes.get("tea-dark")!.getFgAnsi("accent"));
  expect(vi.getTimerCount()).toBe(0);
});

it("does not clear regular terminal scrollback when the logo scrolls above the viewport", () => {
  const writes: string[] = [];
  const terminal: Terminal = {
    columns: 80, rows: 10, kittyProtocolActive: false, write(data) { writes.push(data); },
    start() {}, stop() {}, async drainInput() {}, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const mainScreen = new TuiMainScreen(terminal, false);
  const { header } = mount({ mainScreen });
  mainScreen.addChild(header);
  mainScreen.addChild({ render: () => Array(20).fill("Startup details"), invalidate() {} });
  mainScreen.start();
  try {
    mainScreen.renderNow(true);
    expect(mainScreen.captureRenderState().previousViewportTop).toBeGreaterThan(2);
    writes.length = 0;
    vi.advanceTimersByTime(500);
    mainScreen.renderNow();
    expect(writes.join("")).not.toContain("\x1b[3J");
    expect(header.render(80)[0]).toContain(themes.get("tea-dark")!.getFgAnsi("accent"));
  } finally {
    mainScreen.stop();
    header.dispose?.();
  }
});

it.each(["dispose", "off", "session_tree", "session_shutdown", "reload"])("stops an active transition on %s", action => {
  const h = mount();
  h.header.render(100);
  vi.advanceTimersByTime(360);
  expect(h.header.render(100).join("")).toMatch(dots);
  if (action === "dispose") h.header.dispose!();
  else if (action === "off") h.events.emit(TUI_EFFECTS_CHANGED_EVENT, { mode: "off", enabled: false });
  else if (action === "reload") h.emit("session_start", "reload");
  else h.emit(action);
  h.tui.requestRender.mockClear();
  expect(h.header.render(100).join("")).not.toMatch(dots);
  h.events.emit(TUI_EFFECTS_CHANGED_EVENT, { mode: "power", enabled: true });
  vi.advanceTimersByTime(2000);
  expect(h.tui.requestRender).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
