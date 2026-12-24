import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { readSnakeBestScore, saveSnakeBestScore } from "../../src/core/tui/snake/store.js";
import { TeaSnakePanel, registerSnakeExtension } from "../../src/extensions/tui/snake/index.js";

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

function createSnakeHarness(teaHome: string, options?: { hasUI?: boolean; mode?: string }) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const notifications: Array<{ message: string; level?: string }> = [];
  let activePanel: TeaSnakePanel | null = null;
  let renderCount = 0;

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, spec);
    },
  } as unknown as ExtensionAPI;

  registerSnakeExtension(pi, { TEA_HOME: teaHome });

  const hasUI = options?.hasUI ?? true;
  const ctx = {
    hasUI,
    mode: options?.mode ?? (hasUI ? "tui" : "print"),
    cwd: teaHome,
    ui: {
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
      custom<T>(
        factory: (
          tui: { requestRender(): void; terminal: { rows: number; columns: number } },
          theme: FooterThemeAdapter,
          kb: unknown,
          done: (value: T) => void,
        ) => TeaSnakePanel,
      ): Promise<T> {
        return new Promise<T>((resolve) => {
          const panel = factory(
            {
              requestRender() {
                renderCount += 1;
              },
              terminal: { rows: 30, columns: 80 },
            },
            ANSI_THEME,
            {},
            (val) => {
              activePanel = null;
              resolve(val);
            },
          );
          activePanel = panel;
        });
      },
    },
  } as unknown as ExtensionContext;

  return {
    commands,
    notifications,
    ctx,
    getActivePanel: () => activePanel,
    getRenderCount: () => renderCount,
    emit(eventName: string) {
      for (const h of handlers.get(eventName) ?? []) h({}, ctx);
    },
  };
}

describe("Snake TUI extension", () => {
  it("notifies and exits cleanly outside interactive TUI mode", async () => {
    const teaHome = makeTempDir("tea-snake-non-tui-");
    const h = createSnakeHarness(teaHome, { hasUI: false });
    await h.commands.get("snake")!.handler("", h.ctx);
    expect(h.getActivePanel()).toBeNull();
    expect(h.notifications[0]?.message).toContain("interactive TUI");
  });

  it("mounts inline panel with capturesViewportInput, runs ticks, renders within width, and cleans up on shutdown", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-snake-tui-");
    await saveSnakeBestScore(teaHome, 7);

    const h = createSnakeHarness(teaHome);
    const runPromise = h.commands.get("snake")!.handler("", h.ctx);
    const panel = h.getActivePanel();
    expect(panel).not.toBeNull();
    expect(panel!.capturesViewportInput).toBe(true);
    expect(panel!.engine.getBestScore()).toBe(7);

    const lines = panel!.render(72);
    expect(lines.length).toBeGreaterThan(8);
    expect(stripAnsi(lines[0] ?? "")).toContain("Snake · Score 0 · Best 7");
    for (const line of lines) {
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(72);
    }

    // Start moving up and advance timer
    const startHead = panel!.engine.getBody()[0]!;
    panel!.handleInput("w");
    vi.advanceTimersByTime(160);
    expect(panel!.engine.getBody()[0]).toEqual({ x: startHead.x, y: startHead.y - 1 });
    expect(h.getRenderCount()).toBeGreaterThan(0);

    // Pause, restart, and verify shutdown closes panel & clears timer
    panel!.handleInput(" ");
    expect(panel!.engine.getStatus()).toBe("paused");
    panel!.handleInput("r");
    expect(panel!.engine.getStatus()).toBe("running");

    h.emit("session_shutdown");
    await runPromise;
    expect(h.getActivePanel()).toBeNull();
    expect(readSnakeBestScore(teaHome)).toBe(7);
  });

  it("does not freeze movement when direction keys repeat faster than the tick interval", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-snake-repeat-");
    const h = createSnakeHarness(teaHome);
    const runPromise = h.commands.get("snake")!.handler("", h.ctx);
    const panel = h.getActivePanel()!;
    const startHead = panel.engine.getBody()[0]!;

    panel.handleInput("w");
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(40);
      panel.handleInput("w");
    }
    // 240ms elapsed (> 150ms tick), so snake must have moved upward despite key repeat
    expect(panel.engine.getBody()[0]!.y).toBeLessThan(startHead.y);

    panel.handleInput("q");
    await runPromise;
  });

  it("blocks pre-factory re-entrancy and closes stale panels if session transitions before ui.custom mounts", async () => {
    const teaHome = makeTempDir("tea-snake-race-");
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const listeners = new Map<string, Array<() => void>>();
    let factoryCalls = 0;
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((r) => { releaseFactory = r; });

    const pi = {
      registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
        commands.set(name, def);
      },
      on: (event: string, fn: () => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
    } as unknown as ExtensionAPI;

    registerSnakeExtension(pi, { TEA_HOME: teaHome });

    const ctx = {
      cwd: teaHome,
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async <T>(factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: T) => void) => TeaSnakePanel) => {
          await factoryGate;
          factoryCalls += 1;
          return await new Promise<T>((resolve) => {
            factory(
              { requestRender() {}, terminal: { rows: 30, columns: 80 } },
              { fg: (_c: string, s: string) => s, bold: (s: string) => s },
              {},
              resolve,
            );
          });
        },
        notify() {},
      },
    } as unknown as ExtensionContext;

    const first = commands.get("snake")!.handler("", ctx);
    const second = commands.get("snake")!.handler("", ctx); // must be ignored while opening
    for (const fn of listeners.get("session_tree") ?? []) fn();
    releaseFactory();
    await Promise.all([first, second]);
    expect(factoryCalls).toBe(1);
  });

  it("honors pre-aborted and mid-open ctx.signal aborts in /snake", async () => {
    vi.useFakeTimers();
    const teaHome = makeTempDir("tea-snake-abort-");

    const preAc = new AbortController();
    preAc.abort();
    const hPre = createSnakeHarness(teaHome);
    (hPre.ctx as unknown as { signal: AbortSignal }).signal = preAc.signal;
    await hPre.commands.get("snake")!.handler("", hPre.ctx);
    expect(hPre.getActivePanel()).toBeNull();

    const midAc = new AbortController();
    const hMid = createSnakeHarness(teaHome);
    (hMid.ctx as unknown as { signal: AbortSignal }).signal = midAc.signal;
    const runPromise = hMid.commands.get("snake")!.handler("", hMid.ctx);
    const panel = hMid.getActivePanel();
    expect(panel).not.toBeNull();
    panel!.handleInput("w"); // starts tick timer
    midAc.abort();
    await runPromise;
    expect(hMid.getActivePanel()).toBeNull();
  });
});
