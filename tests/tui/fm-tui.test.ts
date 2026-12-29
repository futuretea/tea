import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { BUILTIN_FM_STATIONS } from "../../src/core/tui/fm/catalog.js";
import { renderFmDockWidgetLines } from "../../src/core/tui/fm/panel-render.js";
import type { FmBackendDriver, FmDriverCallbacks } from "../../src/core/tui/fm/player-backends.js";
import type { RadioBrowserSearchResult } from "../../src/core/tui/fm/radio-browser.js";
import { FmRadioService } from "../../src/core/tui/fm/service.js";
import type { FmBackendInfo, FmStation } from "../../src/core/tui/fm/types.js";
import { FM_STATUS_KEY, FM_WIDGET_KEY, TeaFmPanel, registerFmExtension } from "../../src/extensions/tui/fm/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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

const FAKE_BACKEND: FmBackendInfo = {
  kind: "avfoundation",
  command: "/usr/bin/osascript",
  label: "macOS AVFoundation",
  supportsLiveVolume: true,
  supportsLivePause: true,
};

function createTestFmService(teaHome: string) {
  let relayMetaCb: ((title: string) => void) | null = null;
  let disposed = false;

  const service = new FmRadioService(teaHome, {}, {
    detectBackend: () => ({ ok: true, backend: FAKE_BACKEND }),
    createDriver: (info, callbacks: FmDriverCallbacks): FmBackendDriver => ({
      info,
      play() {
        callbacks.onStateChange("playing");
      },
      pause() {
        callbacks.onStateChange("paused");
      },
      resume() {
        callbacks.onStateChange("playing");
      },
      setVolume() {},
      stop() {
        callbacks.onStateChange("stopped");
      },
      dispose() {
        disposed = true;
      },
      forceDisposeSync() {
        disposed = true;
      },
    }),
    resolveStream: async (url) => ({
      mode: "relay",
      url,
      contentType: "audio/mpeg",
      extensionHint: "mp3",
    }),
    createRelay: (params) => {
      relayMetaCb = params.onMetadata;
      return {
        start: async () => "http://127.0.0.1:49999/testnonce/stream.mp3",
        close: () => {},
      };
    },
  });

  return {
    service,
    emitNowPlaying: (title: string) => relayMetaCb?.(title),
    isDisposed: () => disposed,
  };
}

function createFmHarness(
  teaHome: string,
  options?: {
    hasUI?: boolean;
    rows?: number;
    columns?: number;
    searchResults?: readonly FmStation[];
    searchErrorThrow?: boolean;
    signal?: AbortSignal;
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

  let activePanel: TeaFmPanel | null = null;
  let activeDone: (() => void) | null = null;
  let renderCount = 0;

  const { service, emitNowPlaying, isDisposed } = createTestFmService(teaHome);

  const searchFn = async (query: string): Promise<RadioBrowserSearchResult> => {
    if (options?.searchErrorThrow) throw new Error("Directory network boom");
    return {
      ok: true,
      stations: options?.searchResults ?? [
        {
          id: "rb:coding-1",
          name: `Coding Beats (${query || "top"})`,
          url: "https://search.example/coding.mp3",
          source: "search",
          tags: ["coding", "lofi"],
          codec: "MP3",
          bitrate: 192,
          country: "US",
        },
      ],
    };
  };

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(
      name: string,
      spec: {
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
        getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
      },
    ) {
      commands.set(name, spec);
    },
  } as unknown as ExtensionAPI;

  registerFmExtension(pi, { TEA_HOME: teaHome }, { serviceOverride: service, searchFn });

  const hasUI = options?.hasUI ?? true;
  const ctx = {
    hasUI,
    mode: hasUI ? "tui" : "print",
    cwd: teaHome,
    signal: options?.signal,
    ui: {
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
      setWidget(
        key: string,
        factory:
          | ((tui: { requestRender(): void }, theme: FooterThemeAdapter) => {
              render(width: number): string[];
              handleMouse?(event: Record<string, unknown>): unknown;
              dispose?(): void;
            })
          | undefined,
        opts?: { placement?: string },
      ) {
        widgets.get(key)?.component.dispose?.();
        if (!factory) {
          widgets.delete(key);
          return;
        }
        const comp = factory({ requestRender() { renderCount += 1; } }, ANSI_THEME);
        widgets.set(key, { component: comp, placement: opts?.placement });
      },
      custom<T>(
        factory: (
          tui: { requestRender(): void; terminal: { rows: number; columns: number } },
          theme: FooterThemeAdapter,
          kb: unknown,
          done: (value: T) => void,
        ) => TeaFmPanel,
      ): Promise<T> {
        return new Promise<T>((resolve) => {
          const done = (val: T) => {
            activePanel = null;
            activeDone = null;
            resolve(val);
          };
          activeDone = () => done(undefined as T);
          const panel = factory(
            {
              requestRender() {
                renderCount += 1;
              },
              terminal: { rows: options?.rows ?? 28, columns: options?.columns ?? 100 },
            },
            ANSI_THEME,
            {},
            done,
          );
          activePanel = panel;
        });
      },
    },
  } as unknown as ExtensionContext;

  const emitLifecycle = (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) h(event, ctx);
  };

  return {
    service,
    commands,
    notifications,
    statuses,
    widgets,
    ctx,
    emitNowPlaying,
    isDisposed,
    emitLifecycle,
    getActivePanel: () => activePanel,
    closeActivePanel: () => activeDone?.(),
    getRenderCount: () => renderCount,
  };
}

describe("FM TUI panel, background dock, and slash commands", () => {
  it("renders width-bounded across 40/60/80/100/120/160 cols and short windows", async () => {
    const teaHome = makeTempDir("tea-fm-layout-");
    const h = createFmHarness(teaHome, { rows: 12 });
    const fmCmd = h.commands.get("fm")!;
    const openPromise = fmCmd.handler("", h.ctx);
    const panel = h.getActivePanel()!;
    expect(panel).toBeTruthy();
    expect(panel.capturesViewportInput).toBe(true);

    for (const width of [36, 40, 60, 80, 100, 120, 160]) {
      const lines = panel.render(width);
      expect(lines.length).toBeGreaterThan(4);
      for (const line of lines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
      const plain = lines.map(stripAnsi).join("\n");
      if (width >= 60) {
        expect(plain).toContain("FM Radio");
        expect(plain).toContain("Enter");
        expect(plain).toContain("Esc");
      }
    }

    panel.handleInput("\x1b");
    await openPromise;
    h.service.dispose();
  });

  it("plays in background after closing panel, mounts belowEditor dock, survives /reload, and stops on quit", async () => {
    const teaHome = makeTempDir("tea-fm-bg-");
    const h = createFmHarness(teaHome);
    h.emitLifecycle("session_start");
    expect(h.widgets.has(FM_WIDGET_KEY)).toBe(false);

    const fmCmd = h.commands.get("fm")!;
    const openPromise = fmCmd.handler("", h.ctx);
    const panel = h.getActivePanel()!;

    // Play first station via Enter, then adjust volume and favorite it.
    panel.handleInput("\r");
    await new Promise((r) => setTimeout(r, 10));
    expect(h.service.getSnapshot().status).toBe("playing");

    // While panel is open, dock widget stays hidden.
    expect(h.widgets.has(FM_WIDGET_KEY)).toBe(false);

    panel.handleInput("+");
    expect(h.service.getSnapshot().volume).toBe(75);
    panel.handleInput("f");
    expect(h.service.getSnapshot().favorites.length).toBe(1);

    // Close panel -> radio keeps playing and belowEditor dock appears.
    panel.handleInput("q");
    await openPromise;
    expect(h.service.getSnapshot().status).toBe("playing");
    const dock = h.widgets.get(FM_WIDGET_KEY);
    expect(dock?.placement).toBe("belowEditor");

    // Update ICY metadata with malicious ANSI/BiDi and verify dock sanitizes & fits narrow widths.
    h.emitNowPlaying("Focus \x1b[31mBeat\x1b[0m \u202eTrack");
    for (const width of [40, 60, 80, 120]) {
      const dockLines = dock!.component.render(width);
      expect(dockLines.length).toBe(2);
      for (const line of dockLines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
        expect(stripAnsi(line)).not.toContain("\u202e");
      }
      if (width >= 60) {
        expect(stripAnsi(dockLines[0]!)).toContain("Focus Beat Track");
      }
    }

    // Left-clicking the dock row reopens /fm.
    dock!.component.handleMouse?.({ type: "click", button: "left", x: 5, y: 0 });
    expect(h.getActivePanel()).toBeTruthy();
    h.getActivePanel()!.handleInput("\x1b");

    // /reload clears UI cleanly WITHOUT stopping background playback.
    h.emitLifecycle("session_shutdown", { reason: "reload" });
    expect(h.widgets.has(FM_WIDGET_KEY)).toBe(false);
    expect(h.service.getSnapshot().status).toBe("playing");
    expect(h.isDisposed()).toBe(false);

    // Re-entering session_start re-mounts dock immediately.
    h.emitLifecycle("session_start");
    expect(h.widgets.has(FM_WIDGET_KEY)).toBe(true);

    // Quitting tea stops playback and disposes driver.
    h.emitLifecycle("session_shutdown", { reason: "quit" });
    expect(h.service.getSnapshot().status).toBe("stopped");
    expect(h.isDisposed()).toBe(true);
  });

  it("supports inline search, custom URL add/remove, and mouse tab/row interactions", async () => {
    const teaHome = makeTempDir("tea-fm-ui-");
    const h = createFmHarness(teaHome);
    const fmCmd = h.commands.get("fm")!;
    const openPromise = fmCmd.handler("", h.ctx);
    const panel = h.getActivePanel()!;

    // Search via `/` -> `#coding` -> Enter.
    panel.handleInput("/");
    for (const ch of "#coding") panel.handleInput(ch);
    panel.handleInput("\r");
    await new Promise((r) => setTimeout(r, 15));
    expect(panel.state.tab).toBe("search");
    expect(panel.state.searchResults).toHaveLength(1);
    expect(panel.state.searchResults[0]?.name).toContain("#coding");

    // Add custom station via `a` -> URL | Name -> Enter.
    panel.handleInput("a");
    for (const ch of "https://custom.example/radio.mp3 | Dev Beats") panel.handleInput(ch);
    panel.handleInput("\r");
    await new Promise((r) => setTimeout(r, 15));
    expect(panel.state.tab).toBe("saved");
    expect(h.service.getSnapshot().station?.name).toBe("Dev Beats");

    // Render to populate hitmap, hover & click Presets tab.
    const lines = panel.render(100);
    const tabRowIdx = lines.findIndex((l) => stripAnsi(l).includes("Presets ("));
    expect(tabRowIdx).toBeGreaterThan(0);
    panel.handleMouse({ type: "move", x: 4, y: tabRowIdx });
    expect(panel.state.hoveredTab).toBe("presets");
    expect(panel.state.tab).toBe("saved"); // hover must not switch tab
    panel.handleMouse({ type: "click", button: "left", x: 4, y: tabRowIdx });
    expect(panel.state.tab).toBe("presets");

    // Switch back to Saved and remove custom station via `d`.
    panel.handleInput("\t");
    expect(panel.state.tab).toBe("saved");
    panel.handleInput("d");
    expect(h.service.getSnapshot().customStations).toHaveLength(0);

    // Bracketed paste works in Add URL mode (`a`).
    panel.handleInput("a");
    panel.handleInput("\x1b[200~https://pasted.example/lofi.mp3 | Pasted Lofi\x1b[201~");
    panel.handleInput("\r");
    await new Promise((r) => setTimeout(r, 15));
    expect(h.service.getSnapshot().station?.name).toBe("Pasted Lofi");

    // Mouse hover/wheel/click on station rows in Presets tab.
    panel.handleInput("\t");
    panel.handleInput("\t");
    expect(panel.state.tab).toBe("presets");
    const presetLines = panel.render(100);
    const secondStationRow = presetLines.findIndex((l) => stripAnsi(l).includes(BUILTIN_FM_STATIONS[1]!.name));
    expect(secondStationRow).toBeGreaterThan(0);
    panel.handleMouse({ type: "move", x: 10, y: secondStationRow });
    expect(panel.state.cursor).toBe(1);
    panel.handleMouse({ type: "click", button: "left", x: 10, y: secondStationRow });
    await new Promise((r) => setTimeout(r, 15));
    expect(h.service.getSnapshot().station?.id).toBe(BUILTIN_FM_STATIONS[1]!.id);
    panel.handleMouse({ type: "wheel", wheelDelta: 1 });
    expect(panel.state.cursor).toBe(2);

    panel.handleInput("\x1b");
    await openPromise;
    h.service.dispose();
  });

  it("handles pre-aborted & mid-open AbortSignal, session_tree reset, rejected search, and non-TUI open", async () => {
    // Pre-aborted signal returns immediately without opening panel.
    const preAborted = new AbortController();
    preAborted.abort();
    const h1 = createFmHarness(makeTempDir("tea-fm-preabort-"), { signal: preAborted.signal });
    await h1.commands.get("fm")!.handler("", h1.ctx);
    expect(h1.getActivePanel()).toBeNull();
    h1.service.dispose();

    // Mid-open AbortSignal closes panel cleanly, and rejected search does not hang loading.
    const midAbort = new AbortController();
    const h2 = createFmHarness(makeTempDir("tea-fm-midabort-"), { signal: midAbort.signal, searchErrorThrow: true });
    const open2 = h2.commands.get("fm")!.handler("", h2.ctx);
    const panel2 = h2.getActivePanel()!;
    panel2.handleInput("/");
    panel2.handleInput("j");
    panel2.handleInput("\r");
    await new Promise((r) => setTimeout(r, 15));
    expect(panel2.state.searchLoading).toBe(false);
    expect(panel2.state.searchError).toContain("Directory network boom");
    midAbort.abort();
    await open2;
    expect(h2.getActivePanel()).toBeNull();
    h2.service.dispose();

    // session_tree closes active panel and keeps dock synced if playing.
    const h3 = createFmHarness(makeTempDir("tea-fm-tree-"));
    const open3 = h3.commands.get("fm")!.handler("", h3.ctx);
    h3.getActivePanel()!.handleInput("\r");
    await new Promise((r) => setTimeout(r, 15));
    h3.emitLifecycle("session_tree");
    await open3;
    expect(h3.getActivePanel()).toBeNull();
    expect(h3.widgets.has(FM_WIDGET_KEY)).toBe(true);
    h3.service.dispose();

    // Non-TUI `/fm` open falls back to notification.
    const h4 = createFmHarness(makeTempDir("tea-fm-notui-"), { hasUI: false });
    await h4.commands.get("fm")!.handler("", h4.ctx);
    expect(h4.getActivePanel()).toBeNull();
    expect(h4.notifications.at(-1)?.message).toContain("TUI mode");
    h4.service.dispose();
  });

  it("handles slash subcommands, completions, and non-TUI status fallback", async () => {
    const teaHome = makeTempDir("tea-fm-cmd-");
    const h = createFmHarness(teaHome, { hasUI: false });
    const fmCmd = h.commands.get("fm")!;

    expect(fmCmd.getArgumentCompletions?.("p")?.map((c) => c.value)).toContain("play");
    expect(fmCmd.getArgumentCompletions?.("play defcon")?.[0]?.label).toContain("DEF CON");

    await fmCmd.handler("play defcon", h.ctx);
    expect(h.service.getSnapshot().station?.id).toBe("preset:somafm-defcon");
    expect(h.service.getSnapshot().status).toBe("playing");
    expect(h.statuses.get(FM_STATUS_KEY)).toContain("DEF CON");

    await fmCmd.handler("vol 60", h.ctx);
    expect(h.service.getSnapshot().volume).toBe(60);
    await fmCmd.handler("vol +10", h.ctx);
    expect(h.service.getSnapshot().volume).toBe(70);
    await fmCmd.handler("mute", h.ctx);
    expect(h.service.getSnapshot().muted).toBe(true);
    await fmCmd.handler("pause", h.ctx);
    expect(h.service.getSnapshot().status).toBe("paused");
    await fmCmd.handler("resume", h.ctx);
    expect(h.service.getSnapshot().status).toBe("playing");
    await fmCmd.handler("next", h.ctx);
    expect(h.service.getSnapshot().station?.id).not.toBe("preset:somafm-defcon");
    await fmCmd.handler("search lofi", h.ctx);
    expect(h.notifications.at(-1)?.message).toContain("Coding Beats (lofi)");
    await fmCmd.handler("status", h.ctx);
    expect(h.notifications.at(-1)?.message).toContain("FM [playing]");
    await fmCmd.handler("stop", h.ctx);
    expect(h.service.getSnapshot().status).toBe("stopped");
    expect(renderFmDockWidgetLines(h.service.getSnapshot(), 80, ANSI_THEME)).toEqual([]);

    h.service.dispose();
  });
});
