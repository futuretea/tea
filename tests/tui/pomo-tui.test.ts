import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TUI_POWER_BURST_EVENT, isPowerBurstKind } from "../../src/core/config/display-config.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { renderPomoDockWidgetLines, renderPomoPanel } from "../../src/core/tui/pomo/panel-render.js";
import { PomoPanelState } from "../../src/core/tui/pomo/panel-state.js";
import { PomodoroService } from "../../src/core/tui/pomo/service.js";
import { resolveSlashCommandSyntaxHint } from "../../src/core/tui/terminal-ux.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import {
  POMO_STATUS_KEY,
  POMO_WIDGET_KEY,
  TeaPomoPanel,
  registerPomoExtension,
} from "../../src/extensions/tui/pomo/index.js";
import { PowerModeEngine } from "../../src/extensions/tui/terminal-ux/power-mode-engine.js";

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
  fg(color, text) {
    return `\x1b[${COLOR_CODES[color] ?? "37"}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

function createPomoHarness(
  teaHome: string,
  options?: {
    hasUI?: boolean;
    rows?: number;
    columns?: number;
    signal?: AbortSignal;
    serviceOverride?: PomodoroService;
  },
) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<
    string,
    {
      handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
    }
  >();
  const notifications: Array<{ message: string; level?: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const widgets = new Map<
    string,
    {
      component: {
        render(width: number): string[];
        handleMouse?(event: Record<string, unknown>): unknown;
        dispose?(): void;
      };
      placement?: string;
    }
  >();
  const emittedEvents: Array<{ channel: string; payload: unknown }> = [];
  const customOptionsSeen: unknown[] = [];
  let registeredTools = 0;
  let bellCount = 0;
  let activePanel: TeaPomoPanel | null = null;
  let activeDone: (() => void) | null = null;
  let renderCount = 0;

  const service = options?.serviceOverride ?? new PomodoroService(teaHome);

  const pi = {
    on(event: string, handler: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null }) {
      commands.set(name, spec);
    },
    registerTool() {
      registeredTools += 1;
    },
    events: {
      emit(channel: string, payload: unknown) {
        emittedEvents.push({ channel, payload });
      },
    },
  } as unknown as ExtensionAPI;

  registerPomoExtension(pi, { TEA_HOME: teaHome }, {
    serviceOverride: service,
    ringBell: () => {
      bellCount += 1;
    },
  });

  const makeCtx = (overrides?: { hasUI?: boolean; signal?: AbortSignal }): ExtensionContext => {
    const hasUI = overrides?.hasUI ?? options?.hasUI ?? true;
    const signal = overrides?.signal ?? options?.signal;
    return {
      cwd: teaHome,
      mode: hasUI ? "tui" : "print",
      hasUI,
      ...(signal ? { signal } : {}),
      ui: {
        notify: (message: string, level?: string) => notifications.push({ message, level }),
        setStatus: (key: string, text: string | undefined) => {
          if (text === undefined) statuses.delete(key);
          else statuses.set(key, text);
        },
        setWidget: (
          key: string,
          factory: ((tui: { requestRender(): void }, theme: FooterThemeAdapter) => { render(w: number): string[]; handleMouse?(e: Record<string, unknown>): unknown; dispose?(): void }) | undefined,
          widgetOpts?: { placement?: string },
        ) => {
          const prev = widgets.get(key);
          prev?.component.dispose?.();
          if (!factory) {
            widgets.delete(key);
            return;
          }
          const component = factory({ requestRender: () => { renderCount += 1; } }, ANSI_THEME);
          widgets.set(key, { component, placement: widgetOpts?.placement });
        },
        custom: (
          factory: (
            tui: { requestRender(): void; terminal: { rows: number; columns: number } },
            theme: FooterThemeAdapter,
            kb: unknown,
            done: () => void,
          ) => TeaPomoPanel,
          customOpts?: unknown,
        ) =>
          new Promise<void>((resolve) => {
            customOptionsSeen.push(customOpts);
            const done = () => {
              activePanel = null;
              activeDone = null;
              resolve();
            };
            activeDone = done;
            activePanel = factory(
              {
                requestRender: () => { renderCount += 1; },
                terminal: { rows: options?.rows ?? 30, columns: options?.columns ?? 100 },
              },
              ANSI_THEME,
              {},
              done,
            );
          }),
      },
    } as unknown as ExtensionContext;
  };

  const emit = async (eventName: string, event: unknown, ctx: ExtensionContext) => {
    for (const fn of handlers.get(eventName) ?? []) {
      await fn(event, ctx);
    }
  };

  const run = async (args: string, ctx: ExtensionContext, cmdName = "pomo") => {
    const cmd = commands.get(cmdName);
    if (!cmd) throw new Error(`/${cmdName} not registered`);
    await cmd.handler(args, ctx);
  };

  return {
    service,
    commands,
    notifications,
    statuses,
    widgets,
    emittedEvents,
    customOptionsSeen,
    getRegisteredTools: () => registeredTools,
    getBellCount: () => bellCount,
    getActivePanel: () => activePanel,
    closeActivePanel: () => activeDone?.(),
    getRenderCount: () => renderCount,
    makeCtx,
    emit,
    run,
  };
}

describe("Pomodoro TUI extension, commands, dock widget, and panel", () => {
  it("registers /pomo and /pomodoro with zero LLM tools, syntax hints, and completions", () => {
    const teaHome = makeTempDir("tea-pomo-reg-");
    const h = createPomoHarness(teaHome);

    expect(h.commands.has("pomo")).toBe(true);
    expect(h.commands.has("pomodoro")).toBe(true);
    expect(h.getRegisteredTools()).toBe(0);
    expect(resolveSlashCommandSyntaxHint("/pomo ")).toContain("/pomo");
    expect(resolveSlashCommandSyntaxHint("/pomodoro ")).toContain("/pomodoro");

    const topCompletions = h.commands.get("pomo")?.getArgumentCompletions?.("pr") ?? [];
    expect(topCompletions.map((c) => c.value)).toEqual(["preset"]);
    const presetCompletions = h.commands.get("pomo")?.getArgumentCompletions?.("preset d") ?? [];
    expect(presetCompletions.map((c) => c.value)).toEqual(["preset deep"]);
    const bellCompletions = h.commands.get("pomo")?.getArgumentCompletions?.("bell o") ?? [];
    expect(bellCompletions.map((c) => c.value)).toEqual(["bell on", "bell off"]);

    // Verify full builtin registration wires both commands without throwing
    const builtinCommands = new Set<string>();
    const mockPi = {
      on: () => () => {},
      registerCommand: (name: string) => builtinCommands.add(name),
      registerTool: () => {},
      registerToolRenderer: () => {},
      registerMarkdownTransformer: () => {},
      registerEntryRenderer: () => {},
      registerMessageRenderer: () => {},
      registerShortcut: () => {},
      registerVirtualModel: () => {},
      getSettings: () => ({}),
      getThinkingLevel: () => "medium",
      events: { on: () => () => {}, emit: () => {} },
    } as unknown as ExtensionAPI;
    registerTeaBuiltinExtensions(mockPi, { ...process.env, TEA_HOME: teaHome });
    expect(builtinCommands.has("pomo")).toBe(true);
    expect(builtinCommands.has("pomodoro")).toBe(true);
    h.service.dispose();
  });

  it("handles slash subcommands, mounts belowEditor dock strip, and fires toast + bell + Power Mode burst on focus completion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T14:00:00Z"));

    const teaHome = makeTempDir("tea-pomo-cmd-");
    const h = createPomoHarness(teaHome);
    const ctx = h.makeCtx();
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

    // Initially idle -> no dock widget
    expect(h.widgets.has(POMO_WIDGET_KEY)).toBe(false);

    // Start 1m focus with untrusted escape sequence in label
    await h.run("start 1 \x1b[31mShip\x1b[0m release", ctx);
    expect(h.service.getSnapshot().status).toBe("running");
    expect(h.service.getSnapshot().label).toBe("Ship release");
    expect(h.widgets.get(POMO_WIDGET_KEY)?.placement).toBe("belowEditor");
    expect(h.statuses.has(POMO_STATUS_KEY)).toBe(false);

    const dockLines = h.widgets.get(POMO_WIDGET_KEY)!.component.render(100);
    expect(dockLines).toHaveLength(2);
    expect(stripAnsi(dockLines[0]!)).toContain("/pomo");
    expect(stripAnsi(dockLines[0]!)).toContain("01:00");
    expect(stripAnsi(dockLines[0]!)).toContain("Ship release");

    // Advance 60s -> focus completes -> toast + bell + Power Mode fireworks
    vi.advanceTimersByTime(60_000);
    expect(h.service.getSnapshot().status).toBe("awaiting_next");
    expect(h.getBellCount()).toBe(1);
    expect(h.notifications.some((n) => n.message.includes("focus complete"))).toBe(true);
    expect(h.emittedEvents).toContainEqual({
      channel: TUI_POWER_BURST_EVENT,
      payload: { kind: "pomo_complete", count: 1 },
    });
    expect(isPowerBurstKind("pomo_complete")).toBe(true);
    const engine = new PowerModeEngine();
    engine.spawnTodoBurst("pomo_complete", 80, 1000);
    expect(engine.sampleParticles(1050).length).toBeGreaterThan(0);

    // Mute bell, start break via /pomodoro alias, verify break completion does NOT fire bell or focus fireworks
    await h.run("bell off", ctx, "pomodoro");
    await h.run("break 1", ctx, "pomodoro");
    vi.advanceTimersByTime(60_000);
    expect(h.getBellCount()).toBe(1);
    expect(h.emittedEvents).toHaveLength(1);
    expect(h.notifications.some((n) => n.message.includes("Short Break complete"))).toBe(true);

    // Shorthand /pomo 15 and /pomo stop
    await h.run("15", ctx);
    expect(h.service.getSnapshot().totalDurationMs).toBe(15 * 60_000);
    await h.run("stop", ctx);
    expect(h.service.getSnapshot().status).toBe("idle");
    expect(h.widgets.has(POMO_WIDGET_KEY)).toBe(false);
    h.service.dispose();
  });

  it("supports inline panel keyboard/mouse controls, hides dock while open, and opens from dock click", async () => {
    const teaHome = makeTempDir("tea-pomo-panel-");
    const h = createPomoHarness(teaHome);
    const ctx = h.makeCtx();
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

    await h.run("start 25", ctx);
    expect(h.widgets.has(POMO_WIDGET_KEY)).toBe(true);

    // Clicking dock strip opens inline panel and hides dock strip while open
    const dock = h.widgets.get(POMO_WIDGET_KEY)!.component;
    const clickRes = dock.handleMouse?.({ type: "click", button: "left", x: 5, y: 0 });
    expect(clickRes).toEqual({ handled: true });
    await Promise.resolve();

    const panel = h.getActivePanel();
    expect(panel).not.toBeNull();
    expect(panel!.capturesViewportInput).toBe(true);
    expect(h.customOptionsSeen[0]).toBeUndefined();
    expect(h.widgets.has(POMO_WIDGET_KEY)).toBe(false);

    // Space pauses active timer
    panel!.handleInput(" ");
    expect(h.service.getSnapshot().status).toBe("paused");

    // Edit label via 'e' -> type -> Kitty CSI-u Ctrl+U clears -> type final -> Enter
    panel!.handleInput("e");
    expect(panel!.state.inputMode).toBe("label");
    panel!.handleInput("Draft to clear");
    panel!.handleInput("\x1b[117;5u");
    expect(panel!.state.inputBuffer).toBe("");
    panel!.handleInput("Deep audit");
    panel!.handleInput("\r");
    expect(panel!.state.inputMode).toBe("none");
    expect(h.service.getSnapshot().label).toBe("Deep audit");

    // Switch to Presets tab via Tab and apply Deep Work (row 1)
    panel!.handleInput("\t");
    expect(panel!.state.tab).toBe("presets");
    panel!.handleInput("j");
    panel!.handleInput("\r");
    expect(h.service.getSnapshot().settings.focusMinutes).toBe(50);

    // Mouse hover/click on Stats tab
    const rendered = panel!.render(100);
    const tabRowIdx = rendered.findIndex((line) => stripAnsi(line).includes("Stats ("));
    expect(tabRowIdx).toBeGreaterThan(0);
    const plainTabRow = stripAnsi(rendered[tabRowIdx]!);
    const statsCol = plainTabRow.indexOf("Stats");
    panel!.handleMouse({ type: "move", x: statsCol + 1, y: tabRowIdx });
    expect(panel!.state.hoveredTab).toBe("stats");
    expect(panel!.state.tab).toBe("presets");
    panel!.handleMouse({ type: "click", button: "left", x: statsCol + 1, y: tabRowIdx });
    expect(panel!.state.tab).toBe("stats");

    // Close panel with Esc -> dock widget reappears
    panel!.handleInput("\x1b");
    await Promise.resolve();
    expect(h.getActivePanel()).toBeNull();
    expect(h.widgets.has(POMO_WIDGET_KEY)).toBe(true);
    h.service.dispose();
  });

  it("degrades cleanly outside interactive TUI mode", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-pomo-notui-");
    const h = createPomoHarness(teaHome, { hasUI: false });
    const ctx = h.makeCtx({ hasUI: false });
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

    await h.run("", ctx);
    expect(h.getActivePanel()).toBeNull();
    expect(h.notifications.some((n) => n.message.includes("requires TUI mode"))).toBe(true);

    await h.run("start 1", ctx);
    expect(h.widgets.has(POMO_WIDGET_KEY)).toBe(false);
    expect(h.statuses.get(POMO_STATUS_KEY)).toContain("Focus");

    vi.advanceTimersByTime(60_000);
    expect(h.getBellCount()).toBe(0);
    expect(h.emittedEvents).toHaveLength(0);
    expect(h.statuses.get(POMO_STATUS_KEY)).toContain("/pomo next");
    h.service.dispose();
  });

  it("survives /reload without duplicate completion events and cleans up on quit, session_tree, and abort", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T16:00:00Z"));

    const teaHome = makeTempDir("tea-pomo-reload-");
    const shared = new PomodoroService(teaHome);

    const h1 = createPomoHarness(teaHome, { serviceOverride: shared });
    const ctx1 = h1.makeCtx();
    await h1.emit("session_start", { type: "session_start", reason: "startup" }, ctx1);
    await h1.run("start 1", ctx1);

    // Reload unsubscribes old host while keeping timer alive
    await h1.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx1);
    expect(shared.getSnapshot().status).toBe("running");

    const h2 = createPomoHarness(teaHome, { serviceOverride: shared });
    const ctx2 = h2.makeCtx();
    await h2.emit("session_start", { type: "session_start", reason: "reload" }, ctx2);
    expect(h2.widgets.has(POMO_WIDGET_KEY)).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(h1.getBellCount()).toBe(0);
    expect(h2.getBellCount()).toBe(1);
    expect(h2.notifications.filter((n) => n.message.includes("focus complete"))).toHaveLength(1);

    // session_tree closes open panel cleanly
    const openPromise = h2.run("", ctx2);
    expect(h2.getActivePanel()).not.toBeNull();
    await h2.emit("session_tree", { type: "session_tree" }, ctx2);
    await openPromise;
    expect(h2.getActivePanel()).toBeNull();

    // Pre-aborted signal returns immediately without mounting panel
    const ac = new AbortController();
    ac.abort();
    await h2.run("", h2.makeCtx({ signal: ac.signal }));
    expect(h2.getActivePanel()).toBeNull();

    // Quit disposes shared timer
    await h2.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx2);
    expect(shared.getSnapshot().status).toBe("idle");
  });

  it("renders width-bounded panel and dock lines across 120, 100, 80, 60, and 40 columns and short panes", () => {
    const teaHome = makeTempDir("tea-pomo-widths-");
    const service = new PomodoroService(teaHome);
    service.startFocus({
      minutes: 25,
      label: "\x1b]52;c;evil\x07Refactor authentication middleware & token cache",
    });
    const snap = service.getSnapshot();

    for (const width of [120, 100, 80, 60, 40]) {
      const dock = renderPomoDockWidgetLines(snap, width, ANSI_THEME);
      expect(dock.length).toBe(2);
      for (const line of dock) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
        expect(stripAnsi(line)).not.toContain("\x1b]52");
      }

      for (const tab of ["timer", "presets", "stats"] as const) {
        const panelState = new PomoPanelState(snap, tab);
        const lines = renderPomoPanel(panelState, width, ANSI_THEME, { terminalRows: width <= 60 ? 11 : 28 });
        expect(lines.length).toBeGreaterThan(3);
        for (const line of lines) {
          expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
          expect(stripAnsi(line)).not.toContain("\x1b]52");
        }
      }
    }
    service.dispose();
  });

  it("isolates bell write errors so Power Mode fireworks and subsequent completions still fire", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T19:00:00Z"));

    const teaHome = makeTempDir("tea-pomo-bell-err-");
    const service = new PomodoroService(teaHome);
    const bursts: unknown[] = [];
    const notifications: string[] = [];
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();

    const pi = {
      on: (ev: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) => {
        handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
        return () => {};
      },
      registerCommand: (name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
        commands.set(name, spec);
      },
      events: {
        emit: (ch: string, payload: unknown) => {
          if (ch === TUI_POWER_BURST_EVENT) bursts.push(payload);
        },
      },
    } as unknown as ExtensionAPI;

    registerPomoExtension(pi, { TEA_HOME: teaHome }, {
      serviceOverride: service,
      ringBell: () => {
        throw new Error("EPIPE");
      },
    });

    const ctx = {
      cwd: teaHome,
      mode: "tui",
      hasUI: true,
      ui: {
        notify: (msg: string) => notifications.push(msg),
        setStatus: () => {},
        setWidget: () => {},
      },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start" }, ctx);
    await commands.get("pomo")!.handler("start 1", ctx);
    vi.advanceTimersByTime(60_000);
    expect(bursts).toHaveLength(1);
    expect(notifications.some((m) => m.includes("focus complete"))).toBe(true);

    // Listener stays attached for subsequent completions
    await commands.get("pomo")!.handler("start 1", ctx);
    vi.advanceTimersByTime(60_000);
    expect(bursts).toHaveLength(2);
    service.dispose();
  });
});
