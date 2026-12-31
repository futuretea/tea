import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeaHtmlNativeDaemon } from "../../src/core/tui/html-view/native-daemon.js";
import type { HtmlNativeSession, HtmlNativeSessionOptions } from "../../src/core/tui/html-view/native-session.js";
import {
  renderHtmlViewCallLines,
  renderHtmlViewPanel,
  renderHtmlViewResultLines,
} from "../../src/core/tui/html-view/panel-render.js";
import { HTML_VIEW_TOOL_NAME } from "../../src/core/tui/html-view/schema.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
} from "../../src/core/tui-footer.js";
import { registerHtmlViewExtension } from "../../src/extensions/tui/html-view/index.js";
import { TeaHtmlViewPanel, type HtmlViewHostDeps } from "../../src/extensions/tui/html-view/panel-host.js";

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

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakePi() {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const tools = new Map<string, Record<string, unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const events = createEventBus();

  const pi = {
    events,
    on(name: string, fn: (...args: unknown[]) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerTool(tool: Record<string, unknown>) {
      tools.set(String(tool.name), tool);
    },
    registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, cmd);
    },
  } as unknown as ExtensionAPI;

  return { pi, handlers, tools, commands, events };
}

function makeFakeDaemon(): TeaHtmlNativeDaemon {
  return {
    openWindow: vi.fn(async () => {}),
    reloadWindow: vi.fn(),
    closeWindow: vi.fn(),
    dispose: vi.fn(async () => {}),
    disposeSync: vi.fn(),
  } as unknown as TeaHtmlNativeDaemon;
}

function makeReadyDeps(overrides: Partial<HtmlViewHostDeps> = {}): HtmlViewHostDeps {
  return {
    detectHelper: () => ({ ok: true, executablePath: "/fake/tea-html", source: "env" }),
    probeDoctor: () => ({
      version: "0.1.0",
      platform: "macos",
      arch: "aarch64",
      ready: true,
      display_available: true,
    }),
    createDaemon: () => makeFakeDaemon(),
    ...overrides,
  };
}

describe("html_view waiting panel rendering and transcript summaries", () => {
  it("renders compact waiting panel, warning status, and aligned clickable footer hints", () => {
    const opening = renderHtmlViewPanel({ title: "Chart", opened: false }, 80, ANSI_THEME);
    expect(stripTerminalSequences(opening.lines.join("\n"))).toContain("Opening native HTML window");
    expect(opening.lines.every((l) => measureVisibleWidth(l) <= 80)).toBe(true);

    const active = renderHtmlViewPanel(
      { title: "Chart", opened: true, statusMessage: "Blocked popup window" },
      80,
      ANSI_THEME,
    );
    const plain = stripTerminalSequences(active.lines.join("\n"));
    expect(plain).toContain("Native HTML window open");
    expect(plain).toContain("Blocked popup window");

    const escHit = active.footerHits.find((h) => h.value === "Esc")!;
    const footerPlain = stripTerminalSequences(active.lines[escHit.row] ?? "");
    expect(footerPlain.slice(escHit.startX, escHit.endX)).toContain("Esc");
  });

  it("renders call headers and all result status badges cleanly", () => {
    const callLines = renderHtmlViewCallLines({ title: "Triage" }, 80, ANSI_THEME);
    expect(stripTerminalSequences(callLines[0] ?? "")).toContain("HTML View · Triage");

    const submitted = renderHtmlViewResultLines(
      { status: "submitted", title: "Triage", sourceKind: "inline", data: { count: 3 } },
      "",
      80,
      ANSI_THEME,
      { expanded: false, isPartial: false },
    );
    expect(stripTerminalSequences(submitted.join("\n"))).toContain('{"count":3}');

    const helperErr = renderHtmlViewResultLines(
      { status: "helper_unavailable", title: "Triage", sourceKind: "inline", message: "missing" },
      "",
      80,
      ANSI_THEME,
      { expanded: false, isPartial: false },
    );
    expect(stripTerminalSequences(helperErr[0] ?? "")).toContain("tea-html not found");

    const guiErr = renderHtmlViewResultLines(
      { status: "gui_unavailable", title: "Triage", sourceKind: "inline", message: "no display" },
      "",
      80,
      ANSI_THEME,
      { expanded: false, isPartial: false },
    );
    expect(stripTerminalSequences(guiErr[0] ?? "")).toContain("desktop GUI unavailable");
  });
});

describe("html_view model guidance", () => {
  it("distinguishes proactive decisions, opt-in exploration, and text answers before skill loading", () => {
    const { pi, tools } = makeFakePi();
    registerHtmlViewExtension(pi, {});
    const tool = tools.get(HTML_VIEW_TOOL_NAME);
    expect(tool?.promptSnippet).toMatch(/user decisions/i);
    expect(tool?.description).toContain("Honor explicit requests to open or avoid a window");
    expect(tool?.description).toMatch(/open proactively only when the user needs to choose[^.]*visual comparisons, batch decisions or live parameter tradeoffs/i);
    expect(tool?.description).toMatch(/relationship graphs or multi-field configuration forms, offer first and wait for consent/i);
    expect(tool?.description).toContain("default to text for advice and explanations");
  });
});

describe("registerHtmlViewExtension native lifecycle and guardrails", () => {
  it("fails fast with helper_unavailable or gui_unavailable without opening UI", async () => {
    const { pi, tools } = makeFakePi();
    const custom = vi.fn();
    registerHtmlViewExtension(pi, {}, {
      detectHelper: () => ({ ok: false, message: "tea-html not installed" }),
    });
    const tool = tools.get(HTML_VIEW_TOOL_NAME) as {
      execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<{ details: { status: string; message?: string } }>;
    };
    const ctx = {
      cwd: process.cwd(),
      hasUI: true,
      ui: { custom, notify: vi.fn() },
    } as unknown as ExtensionContext;

    const missingHelper = await tool.execute("c1", { html: "<p>hi</p>" }, undefined, undefined, ctx);
    expect(missingHelper.details.status).toBe("helper_unavailable");
    expect(custom).not.toHaveBeenCalled();

    const { pi: pi2, tools: tools2 } = makeFakePi();
    registerHtmlViewExtension(pi2, {}, makeReadyDeps({
      probeDoctor: () => ({
        version: "0.1.0",
        platform: "linux",
        arch: "x86_64",
        ready: false,
        display_available: false,
        reason: "no DISPLAY",
      }),
    }));
    const tool2 = tools2.get(HTML_VIEW_TOOL_NAME) as typeof tool;
    const noGui = await tool2.execute("c2", { file: "demo.html" }, undefined, undefined, ctx);
    expect(noGui.details.status).toBe("gui_unavailable");
    expect(noGui.details.message).toContain("no DISPLAY");
    expect(noGui.details.message).toContain("demo.html");
    expect(custom).not.toHaveBeenCalled();
  });

  it("opens native session, pairs herdr:blocked, forwards submit, and disposes shared daemon on session_shutdown", async () => {
    const { pi, handlers, tools, events } = makeFakePi();
    const blockedEvents: unknown[] = [];
    events.on("herdr:blocked", (ev) => blockedEvents.push(ev));

    const daemon = makeFakeDaemon();
    let capturedOpts: HtmlNativeSessionOptions | null = null;
    const closeSpy = vi.fn(async () => {});
    const reloadSpy = vi.fn(async () => {});

    registerHtmlViewExtension(
      pi,
      {},
      makeReadyDeps({
        createDaemon: () => daemon,
        createSession: vi.fn(async (opts: HtmlNativeSessionOptions): Promise<HtmlNativeSession> => {
          capturedOpts = opts;
          opts.callbacks.onOpened?.();
          return { reload: reloadSpy, close: closeSpy, disposeSync: vi.fn() };
        }),
      }),
    );

    const tool = tools.get(HTML_VIEW_TOOL_NAME) as {
      execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<{ details: { status: string; data?: unknown } }>;
    };

    let mountedPanel: TeaHtmlViewPanel | null = null;
    const ctx = {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        custom: vi.fn(
          async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) =>
            await new Promise((resolve) => {
              mountedPanel = factory(
                { requestRender: vi.fn(), terminal: { columns: 100, rows: 30 } },
                ANSI_THEME,
                {},
                resolve,
              );
            }),
        ),
        notify: vi.fn(),
      },
    } as unknown as ExtensionContext;

    const runPromise = tool.execute("c1", { title: "Pick", html: "<button>OK</button>" }, undefined, undefined, ctx);
    await vi.waitFor(() => {
      expect(capturedOpts).not.toBeNull();
      expect(mountedPanel).not.toBeNull();
    });

    expect(blockedEvents).toEqual([{ active: true, label: "Pick" }]);

    // Ctrl+R triggers reload on active native session
    mountedPanel!.handleInput("\x12");
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Bridge submit closes panel and returns structured JSON
    capturedOpts!.callbacks.onBridgeSubmit({ chosen: "opt-1" }, '{"chosen":"opt-1"}');
    const res = await runPromise;
    expect(res.details.status).toBe("submitted");
    expect(res.details.data).toEqual({ chosen: "opt-1" });
    expect(blockedEvents).toEqual([{ active: true, label: "Pick" }, { active: false }]);
    expect(closeSpy).toHaveBeenCalled();

    // session_shutdown disposes shared daemon synchronously
    for (const fn of handlers.get("session_shutdown") ?? []) fn();
    expect(daemon.disposeSync).toHaveBeenCalledTimes(1);
  });

  it("cancels native window on terminal Esc/Ctrl+C and aborts cleanly on session_tree or AbortSignal", async () => {
    const { pi, handlers, tools } = makeFakePi();
    const closeSpy = vi.fn(async () => {});
    registerHtmlViewExtension(
      pi,
      {},
      makeReadyDeps({
        createSession: vi.fn(async (): Promise<HtmlNativeSession> => ({
          reload: vi.fn(async () => {}),
          close: closeSpy,
          disposeSync: vi.fn(),
        })),
      }),
    );

    const tool = tools.get(HTML_VIEW_TOOL_NAME) as {
      execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<{ details: { status: string } }>;
    };

    let panelRef: TeaHtmlViewPanel | null = null;
    const ctx = {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        custom: vi.fn(
          async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) =>
            await new Promise((resolve) => {
              panelRef = factory(
                { requestRender: vi.fn(), terminal: { columns: 100, rows: 30 } },
                ANSI_THEME,
                {},
                resolve,
              );
            }),
        ),
        notify: vi.fn(),
      },
    } as unknown as ExtensionContext;

    const p1 = tool.execute("c1", { html: "<p>1</p>" }, undefined, undefined, ctx);
    await vi.waitFor(() => expect(panelRef).not.toBeNull());
    panelRef!.handleInput("\x1b");
    expect((await p1).details.status).toBe("cancelled");

    panelRef = null;
    const p2 = tool.execute("c2", { html: "<p>2</p>" }, undefined, undefined, ctx);
    await vi.waitFor(() => expect(panelRef).not.toBeNull());
    for (const fn of handlers.get("session_tree") ?? []) fn();
    expect((await p2).details.status).toBe("aborted");

    const preAborted = new AbortController();
    preAborted.abort();
    const p3 = await tool.execute("c3", { html: "<p>3</p>" }, preAborted.signal, undefined, ctx);
    expect(p3.details.status).toBe("aborted");
  });

  it("fails closed on corrupt tea.config.json before opening file mode", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "tea-html-corrupt-"));
    tempDirs.push(tmpHome);
    mkdirSync(tmpHome, { recursive: true });
    writeFileSync(join(tmpHome, "tea.config.json"), "{ invalid json", "utf8");

    const { pi, tools } = makeFakePi();
    const createSession = vi.fn();
    registerHtmlViewExtension(pi, { TEA_HOME: tmpHome }, makeReadyDeps({ createSession }));

    const tool = tools.get(HTML_VIEW_TOOL_NAME) as {
      execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<{ details: { status: string; message?: string } }>;
    };
    const ctx = {
      cwd: tmpHome,
      hasUI: true,
      ui: { custom: vi.fn(), notify: vi.fn() },
    } as unknown as ExtensionContext;

    const res = await tool.execute("c1", { file: "index.html" }, undefined, undefined, ctx);
    expect(res.details.status).toBe("error");
    expect(res.details.message).toContain("protectedPaths");
    expect(createSession).not.toHaveBeenCalled();
  });
});
