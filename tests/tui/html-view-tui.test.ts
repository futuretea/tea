import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { HtmlBrowserSession, HtmlBrowserSessionOptions } from "../../src/core/tui/html-view/browser-session.js";
import {
  computeHtmlViewportLayout,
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

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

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

describe("html_view panel rendering and hitbox alignment", () => {
  it("reuses a single Kitty imageId and shifts footer hitboxes accurately when statusMessage is shown", () => {
    const seenIds: Array<number | undefined> = [];
    const mockRenderImage = vi.fn((_data, _dims, opts?: { imageId?: number }) => {
      seenIds.push(opts?.imageId);
      return {
        sequence: `\x1b_Ga=T,f=100,i=${opts?.imageId};MOCK\x1b\\`,
        columns: 40,
        rows: 10,
        imageId: opts?.imageId,
      };
    });

    const plain = renderHtmlViewPanel(
      {
        title: "Chart",
        tallMode: false,
        frame: { pngBase64: TINY_PNG_BASE64, widthPx: 400, heightPx: 200 },
        imageId: 4242,
        terminalRows: 30,
      },
      100,
      ANSI_THEME,
      { protocol: "kitty", renderImageFn: mockRenderImage },
    );
    const withStatus = renderHtmlViewPanel(
      {
        title: "Chart",
        tallMode: false,
        frame: { pngBase64: TINY_PNG_BASE64, widthPx: 400, heightPx: 200 },
        statusMessage: "Blocked navigation",
        imageId: 4242,
        terminalRows: 30,
      },
      100,
      ANSI_THEME,
      { protocol: "kitty", renderImageFn: mockRenderImage },
    );

    expect(seenIds).toEqual([4242, 4242]);
    expect(plain.lines[2]).toContain("  \x1b_Ga=T,f=100,i=4242;MOCK\x1b\\");
    const escPlain = plain.footerHits.find((h) => h.value === "Esc")!;
    const escWithStatus = withStatus.footerHits.find((h) => h.value === "Esc")!;
    const footerLinePlain = stripTerminalSequences(withStatus.lines[escWithStatus.row] ?? "");
    expect(footerLinePlain.slice(escWithStatus.startX, escWithStatus.endX)).toContain("Esc");
    expect(escWithStatus.startX).toBeGreaterThan(escPlain.startX);
  });

  it("deduplicates transcript call header once settled result renders", () => {
    const { pi, tools } = makeFakePi();
    registerHtmlViewExtension(pi, {});
    const tool = tools.get(HTML_VIEW_TOOL_NAME)!;
    const renderCall = tool.renderCall as (a: unknown, t: unknown, c: unknown) => { render(w: number): string[] };
    const renderResult = tool.renderResult as (
      r: unknown,
      o: unknown,
      t: unknown,
      c: unknown,
    ) => { render(w: number): string[] };

    const sharedState: Record<string, unknown> = {};
    const callComp = renderCall({ title: "Demo UI" }, ANSI_THEME, { state: sharedState, outputPad: 1 });
    expect(stripTerminalSequences(callComp.render(80)[0] ?? "")).toContain("HTML View · Demo UI");

    const resComp = renderResult(
      { content: [{ type: "text", text: "ok" }], details: { status: "submitted", title: "Demo UI", sourceKind: "inline", data: { ok: true } } },
      { expanded: false, isPartial: false },
      ANSI_THEME,
      { state: sharedState, outputPad: 1 },
    );
    expect(stripTerminalSequences(resComp.render(80)[0] ?? "")).toContain("submitted");
    // Once result has rendered, call component collapses to [] to prevent duplicate headers.
    expect(callComp.render(80)).toEqual([]);

    const callLines = renderHtmlViewCallLines({ title: "Demo UI" }, 80, ANSI_THEME, 1);
    const resLines = renderHtmlViewResultLines(
      { status: "submitted", title: "Demo UI", sourceKind: "inline", data: { ok: true } },
      "",
      80,
      ANSI_THEME,
      { expanded: false, isPartial: false, padX: 1 },
    );
    expect(stripTerminalSequences(callLines[0] ?? "")).toContain("HTML View");
    expect(stripTerminalSequences(resLines[1] ?? "")).toContain('{"ok":true}');
  });
});

describe("registerHtmlViewExtension runtime behavior", () => {
  it("fails fast without launching Chromium when terminal graphics are unsupported", async () => {
    const { pi, tools } = makeFakePi();
    const detectBrowser = vi.fn();
    const createSession = vi.fn();

    registerHtmlViewExtension(pi, {}, {
      getCapabilities: () => ({ images: null, trueColor: true, hyperlinks: false }),
      detectBrowser,
      createSession,
    });

    const tool = tools.get(HTML_VIEW_TOOL_NAME)!;
    expect(tool.exposure).toBe("model-only");
    expect(tool.executionMode).toBe("sequential");
    expect(tool.renderShell).toBe("self");

    const ctx = { cwd: process.cwd(), hasUI: true, ui: { custom: vi.fn() } } as unknown as ExtensionContext;
    const execute = tool.execute as (
      id: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ) => Promise<{ content: Array<{ text: string }>; details: { status: string } }>;

    const result = await execute("tc-1", { html: "<h1>Test</h1>" }, undefined, undefined, ctx);
    expect(result.details.status).toBe("graphics_unsupported");
    expect(result.content[0]?.text).toContain("Kitty or iTerm2");
    expect(detectBrowser).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it("caches Kitty renderImage calls, handles footer press+click, CSI-u keys, and cleans exit listeners", async () => {
    const { pi, tools, events } = makeFakePi();
    const blockedEvents: unknown[] = [];
    events.on("herdr:blocked", (payload) => blockedEvents.push(payload));

    const dispatched: Array<readonly { method: string; params: Record<string, unknown> }[]> = [];
    const closeSpy = vi.fn(async () => {});
    const renderImageSpy = vi.fn((_d, _dims, opts?: { imageId?: number }) => ({
      sequence: `\x1b_Ga=T,i=${opts?.imageId};X\x1b\\`,
      columns: 60,
      rows: 16,
      imageId: opts?.imageId,
    }));
    let sessionCallbacks: HtmlBrowserSessionOptions["callbacks"] | null = null;

    const deps: HtmlViewHostDeps = {
      getCapabilities: () => ({ images: "kitty", trueColor: true, hyperlinks: true }),
      getCellDimensions: () => ({ widthPx: 9, heightPx: 18 }),
      detectBrowser: () => ({ ok: true, executablePath: "/mock/chrome", browserName: "Mock Chrome" }),
      createSession: async (opts) => {
        sessionCallbacks = opts.callbacks;
        const session: HtmlBrowserSession = {
          pageSize: opts.initialViewport,
          resize: vi.fn(async () => {}),
          dispatch: vi.fn(async (cmds) => {
            dispatched.push(cmds);
          }),
          reload: vi.fn(async () => {}),
          close: closeSpy,
          disposeSync: vi.fn(),
        };
        return session;
      },
      renderDeps: { protocol: "kitty", renderImageFn: renderImageSpy },
    };

    registerHtmlViewExtension(pi, {}, deps);
    const tool = tools.get(HTML_VIEW_TOOL_NAME)!;
    const execute = tool.execute as (
      id: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ) => Promise<{ details: { status: string; data?: unknown } }>;

    let mountedPanel: TeaHtmlViewPanel | null = null;
    const ctx = {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        custom: vi.fn(
          async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) =>
            await new Promise((resolve) => {
              const fakeTui = { requestRender: vi.fn(), terminal: { columns: 80, rows: 30 } };
              mountedPanel = factory(fakeTui, ANSI_THEME, undefined, resolve);
            }),
        ),
      },
    } as unknown as ExtensionContext;

    const exitListenersBefore = process.listenerCount("exit");
    const run1 = execute("tc-cache", { title: "Cache Test", html: "<input />" }, undefined, undefined, ctx);
    await new Promise((r) => setTimeout(r, 10));
    sessionCallbacks!.onFrame({ pngBase64: TINY_PNG_BASE64, widthPx: 540, heightPx: 288 });

    // Two identical render passes must reuse cached renderImage output (1 call, not 2).
    const linesA = mountedPanel!.render(80);
    const linesB = mountedPanel!.render(80);
    expect(linesA).toBe(linesB);
    expect(renderImageSpy).toHaveBeenCalledTimes(1);

    // Kitty CSI-u printable key is forwarded to CDP.
    mountedPanel!.handleInput("\x1b[97u");
    expect(dispatched.some((b) => b[0]?.method === "Input.insertText" && b[0]?.params.text === "a")).toBe(true);

    // Clicking footer "Esc" hint: press must return handled so pi-tui delivers click!
    const footerRow = linesA.length - 2;
    const footerPlain = stripTerminalSequences(linesA[footerRow] ?? "");
    const escCol = footerPlain.indexOf("Esc");
    expect(escCol).toBeGreaterThanOrEqual(0);
    const pressRes = mountedPanel!.handleMouse({ type: "press", button: "left", x: escCol, y: footerRow });
    expect(pressRes?.handled).toBe(true);
    mountedPanel!.handleMouse({ type: "click", button: "left", x: escCol, y: footerRow });

    const res1 = await run1;
    await new Promise((r) => setTimeout(r, 10));
    expect(res1.details.status).toBe("cancelled");
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(process.listenerCount("exit")).toBe(exitListenersBefore);
    expect(blockedEvents).toEqual([
      { active: true, label: "Cache Test" },
      { active: false },
    ]);
  });

  it("cleans up on /html command, ctx.ui.custom rejection, closing during startup, and session_tree/shutdown", async () => {
    const { pi, tools, commands, handlers } = makeFakePi();
    const closeSpy = vi.fn(async () => {});
    const disposeSyncSpy = vi.fn();
    let resolveDelayedSession: ((s: HtmlBrowserSession) => void) | null = null;
    let capturedAbort: AbortSignal | undefined;

    registerHtmlViewExtension(pi, {}, {
      getCapabilities: () => ({ images: "kitty", trueColor: true, hyperlinks: true }),
      detectBrowser: () => ({ ok: true, executablePath: "/mock/chrome", browserName: "Mock Chrome" }),
      createSession: async (opts) => {
        capturedAbort = opts.signal;
        return await new Promise<HtmlBrowserSession>((resolve) => {
          resolveDelayedSession = resolve;
        });
      },
    });

    const tool = tools.get(HTML_VIEW_TOOL_NAME)!;
    const execute = tool.execute as (
      id: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ) => Promise<{ details: { status: string } }>;

    const exitListenersBefore = process.listenerCount("exit");

    // 1. Closing while createSession is still in-flight must abort launch and close resolved session.
    let panelRef: TeaHtmlViewPanel | null = null;
    const ctxNormal = {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        notify: vi.fn(),
        custom: vi.fn(
          async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) =>
            await new Promise((resolve) => {
              panelRef = factory({ requestRender: vi.fn(), terminal: { columns: 80, rows: 30 } }, ANSI_THEME, undefined, resolve);
            }),
        ),
      },
    } as unknown as ExtensionContext;

    const runInflight = execute("tc-inflight", { html: "<p>x</p>" }, undefined, undefined, ctxNormal);
    await new Promise((r) => setTimeout(r, 10));
    panelRef!.handleInput("\x1b");
    expect(capturedAbort?.aborted).toBe(true);
    resolveDelayedSession!({
      pageSize: { widthPx: 640, heightPx: 320 },
      resize: vi.fn(async () => {}),
      dispatch: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      close: closeSpy,
      disposeSync: disposeSyncSpy,
    });
    const inflightRes = await runInflight;
    await new Promise((r) => setTimeout(r, 10));
    expect(inflightRes.details.status).toBe("cancelled");
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(process.listenerCount("exit")).toBe(exitListenersBefore);

    // 2. ctx.ui.custom rejecting must still trigger cleanup in finally.
    const ctxReject = {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        custom: vi.fn(async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) => {
          factory({ requestRender: vi.fn(), terminal: { columns: 80, rows: 30 } }, ANSI_THEME, undefined, () => {});
          throw new Error("TUI crashed");
        }),
      },
    } as unknown as ExtensionContext;

    await expect(execute("tc-rej", { html: "<p>x</p>" }, undefined, undefined, ctxReject)).rejects.toThrow("TUI crashed");
    resolveDelayedSession!({
      pageSize: { widthPx: 640, heightPx: 320 },
      resize: vi.fn(async () => {}),
      dispatch: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      close: closeSpy,
      disposeSync: disposeSyncSpy,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(process.listenerCount("exit")).toBe(exitListenersBefore);

    // 3. /html slash command with empty args notifies usage; with file opens and aborts on session_shutdown (sync dispose).
    const htmlCmd = commands.get("html") as { handler: (args: string, ctx: ExtensionContext) => Promise<void> };
    await htmlCmd.handler("", ctxNormal);
    expect((ctxNormal.ui.notify as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toContain("Usage: /html");

    const cmdRun = htmlCmd.handler("demo.html", ctxNormal);
    await new Promise((r) => setTimeout(r, 10));
    resolveDelayedSession!({
      pageSize: { widthPx: 640, heightPx: 320 },
      resize: vi.fn(async () => {}),
      dispatch: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      close: closeSpy,
      disposeSync: disposeSyncSpy,
    });
    await new Promise((r) => setTimeout(r, 10));
    for (const fn of handlers.get("session_shutdown") ?? []) fn();
    await cmdRun;
    expect(disposeSyncSpy).toHaveBeenCalledTimes(1);
    expect(process.listenerCount("exit")).toBe(exitListenersBefore);
  });

  it("uses HiDPI deviceScaleFactor=2 for crisp Retina rendering while keeping CSS viewport coordinates for clicks", () => {
    // 1. macOS with logical default cell size (9x18): keeps logical CSS viewport and requests DPR=2.
    const macLogical = computeHtmlViewportLayout(104, 40, false, { widthPx: 9, heightPx: 18 }, "darwin");
    expect(macLogical.rect.cols).toBe(100);
    expect(macLogical.targetPageSize.widthPx).toBe(900);
    expect(macLogical.targetPageSize.deviceScaleFactor).toBe(2);

    // 2. Physical Retina cell size reported via CSI 16t (18x36): divides by 2 for CSS viewport so text stays natural size.
    const retinaPhysical = computeHtmlViewportLayout(104, 40, false, { widthPx: 18, heightPx: 36 }, "linux");
    expect(retinaPhysical.targetPageSize.widthPx).toBe(900);
    expect(retinaPhysical.targetPageSize.deviceScaleFactor).toBe(2);

    // 3. Standard 1x non-macOS terminal (9x18): keeps DPR=1.
    const linux1x = computeHtmlViewportLayout(104, 40, false, { widthPx: 9, heightPx: 18 }, "linux");
    expect(linux1x.targetPageSize.widthPx).toBe(900);
    expect(linux1x.targetPageSize.deviceScaleFactor).toBe(1);

    // 4. renderHtmlViewPanel passes physical bitmap dimensions to renderImage while exposing logical CSS size for mouse mapping.
    const renderImageSpy = vi.fn(() => ({ sequence: "\x1b_Gmock\x1b\\", columns: 100, rows: 18, imageId: 7 }));
    const rendered = renderHtmlViewPanel(
      {
        title: "Retina Check",
        tallMode: false,
        frame: { pngBase64: "iVBORw0KGgo=", widthPx: 1800, heightPx: 648, cssWidthPx: 900, cssHeightPx: 324 },
        imageId: 7,
        terminalRows: 40,
      },
      104,
      ANSI_THEME,
      { protocol: "kitty", cellDimensions: { widthPx: 9, heightPx: 18 }, renderImageFn: renderImageSpy },
    );
    expect(renderImageSpy).toHaveBeenCalledWith(
      "iVBORw0KGgo=",
      { widthPx: 1800, heightPx: 648 },
      expect.objectContaining({ maxWidthCells: 100, imageId: 7 }),
    );
    expect(rendered.layout.targetPageSize.widthPx).toBe(900);
    expect(rendered.layout.targetPageSize.heightPx).toBe(324);
  });

  it("clamps narrow widths 1..20, prevents exit-listener leaks on createSession failure, and guards pre-factory re-entrancy/stale epochs", async () => {
    for (let w = 1; w <= 20; w += 1) {
      const rendered = renderHtmlViewPanel(
        {
          title: "Very Long Panel Title For Narrow Width Check",
          tallMode: false,
          frame: null,
          imageId: 1,
          statusMessage: "Starting local Chromium session…",
          terminalRows: 24,
        },
        w,
        ANSI_THEME,
        { protocol: "kitty", cellDimensions: { widthPx: 9, heightPx: 18 } },
      );
      for (const line of rendered.lines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
      }
    }

    // 1. Rejecting createSession must not leak process.once('exit') listener
    const { pi, tools, handlers, events } = makeFakePi();
    const blockedEvents: unknown[] = [];
    events.on("herdr:blocked", (ev) => blockedEvents.push(ev));
    const createSessionSpy = vi.fn(async () => {
      throw new Error("Chromium failed to start");
    });
    registerHtmlViewExtension(pi, {}, {
      getCapabilities: () => ({ images: "kitty", trueColor: true, hyperlinks: true }),
      detectBrowser: () => ({ ok: true, executablePath: "/mock/chrome", browserName: "Mock Chrome" }),
      createSession: createSessionSpy,
    });
    const execute = tools.get(HTML_VIEW_TOOL_NAME)!.execute as (
      id: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ) => Promise<{ details: { status: string; message?: string } }>;

    const exitBefore = process.listenerCount("exit");
    const ctxFail = {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        custom: vi.fn(
          async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) =>
            await new Promise((resolve) => {
              factory({ requestRender: vi.fn(), terminal: { columns: 80, rows: 30 } }, ANSI_THEME, undefined, resolve);
            }),
        ),
      },
    } as unknown as ExtensionContext;
    const failRes = await execute("tc-fail", { html: "<p>fail</p>" }, undefined, undefined, ctxFail);
    expect(failRes.details.status).toBe("error");
    expect(process.listenerCount("exit")).toBe(exitBefore);

    // 2. Pre-factory re-entrancy is rejected and stale sessionEpoch aborts before launching Chromium or emitting herdr:blocked
    createSessionSpy.mockClear();
    blockedEvents.length = 0;
    let releaseQueuedFactory: (() => void) | null = null;
    const ctxQueued = {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        custom: vi.fn(
          async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
            await new Promise<void>((r) => {
              releaseQueuedFactory = r;
            });
            return await new Promise((resolve) => {
              factory({ requestRender: vi.fn(), terminal: { columns: 80, rows: 30 } }, ANSI_THEME, undefined, resolve);
            });
          },
        ),
      },
    } as unknown as ExtensionContext;

    const first = execute("tc-q1", { html: "<p>q1</p>" }, undefined, undefined, ctxQueued);
    const second = await execute("tc-q2", { html: "<p>q2</p>" }, undefined, undefined, ctxQueued);
    expect(second.details.status).toBe("error");
    expect(second.details.message).toContain("already open");

    // Fire session_tree BEFORE queued factory runs -> factory must immediately abort without launching Chromium or emitting herdr:blocked
    for (const fn of handlers.get("session_tree") ?? []) fn();
    releaseQueuedFactory!();
    const firstRes = await first;
    expect(firstRes.details.status).toBe("aborted");
    expect(createSessionSpy).not.toHaveBeenCalled();
    expect(blockedEvents).toEqual([]);
  });

  it("fails closed in file mode when guardrail config fails to parse, and succeeds with valid config", async () => {
    const root = mkdtempSync(join(tmpdir(), "tea-html-cfg-failclosed-"));
    try {
      const teaHome = join(root, "tea-home");
      const cwd = join(root, "workspace");
      mkdirSync(teaHome, { recursive: true });
      mkdirSync(join(cwd, ".tea"), { recursive: true });
      writeFileSync(join(cwd, "page.html"), "<h1>Safe</h1>", "utf8");

      const createSessionSpy = vi.fn(async (opts: HtmlBrowserSessionOptions): Promise<HtmlBrowserSession> => ({
        pageSize: opts.initialViewport,
        resize: vi.fn(async () => {}),
        dispatch: vi.fn(async () => {}),
        reload: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
        disposeSync: vi.fn(),
      }));

      const makeDeps = (): HtmlViewHostDeps => ({
        getCapabilities: () => ({ images: "kitty", trueColor: true, hyperlinks: true }),
        detectBrowser: () => ({ ok: true, executablePath: "/mock/chrome", browserName: "Mock Chrome" }),
        createSession: createSessionSpy,
      });

      const makeCtx = (notifications: Array<{ msg: string; level?: string }>) =>
        ({
          cwd,
          hasUI: true,
          ui: {
            notify: (msg: string, level?: string) => notifications.push({ msg, level }),
            custom: vi.fn(
              async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) =>
                await new Promise((resolve) => {
                  const panel = factory({ requestRender: vi.fn(), terminal: { columns: 80, rows: 30 } }, ANSI_THEME, undefined, resolve);
                  queueMicrotask(() => panel.handleInput("\x1b"));
                }),
            ),
          },
        }) as unknown as ExtensionContext;

      // 1. Corrupt tea.config.json -> html_view tool file mode fails closed without calling createSession
      writeFileSync(join(teaHome, "tea.config.json"), "{ invalid json", "utf8");
      const env = { TEA_HOME: teaHome };
      const { pi, tools, commands } = makeFakePi();
      registerHtmlViewExtension(pi, env, makeDeps());
      const execute = tools.get(HTML_VIEW_TOOL_NAME)!.execute as (
        id: string,
        params: unknown,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: ExtensionContext,
      ) => Promise<{ details: { status: string; message?: string } }>;

      const notes1: Array<{ msg: string; level?: string }> = [];
      const resToolBadGlobal = await execute("tc-bad-global", { file: "page.html" }, undefined, undefined, makeCtx(notes1));
      expect(resToolBadGlobal.details.status).toBe("error");
      expect(resToolBadGlobal.details.message).toContain("protectedPaths");
      expect(createSessionSpy).not.toHaveBeenCalled();

      // 2. Valid tea.config.json + corrupt .tea/config.json -> /html slash command fails closed
      writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ guardrails: { protectedPaths: [] } }), "utf8");
      writeFileSync(join(cwd, ".tea", "config.json"), "{ broken project config", "utf8");
      const notes2: Array<{ msg: string; level?: string }> = [];
      await commands.get("html")!.handler("page.html", makeCtx(notes2));
      expect(notes2.some((n) => n.level === "error" && n.msg.includes("protectedPaths"))).toBe(true);
      expect(createSessionSpy).not.toHaveBeenCalled();

      // 3. Valid configs -> file mode opens and invokes createSession
      writeFileSync(join(cwd, ".tea", "config.json"), JSON.stringify({}), "utf8");
      const notes3: Array<{ msg: string; level?: string }> = [];
      const resValid = await execute("tc-valid-cfg", { file: "page.html" }, undefined, undefined, makeCtx(notes3));
      expect(resValid.details.status).toBe("cancelled");
      expect(createSessionSpy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders long statusMessage warnings without dropping them at 40/60/80 cols and clears stale warnings on input", async () => {
    const longErr = "window.tea.submit(data) payload exceeds 65536 bytes (got 70000 bytes).";
    for (const width of [40, 60, 80]) {
      const rendered = renderHtmlViewPanel(
        {
          title: "Warning Test",
          tallMode: false,
          frame: { pngBase64: TINY_PNG_BASE64, widthPx: 540, heightPx: 288 },
          statusMessage: longErr,
          imageId: 42,
          terminalRows: 24,
        },
        width,
        ANSI_THEME,
        {
          protocol: "kitty",
          renderImageFn: () => ({ sequence: "\x1b_Ga=T;X\x1b\\", columns: 30, rows: 10, imageId: 42 }),
        },
      );
      const plain = stripTerminalSequences(rendered.lines.join("\n"));
      expect(plain).toContain("window.tea.submit");
      expect(plain).toContain("Esc");
      for (const line of rendered.lines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    // Also verify TeaHtmlViewPanel clears stale warning on subsequent keyboard input
    let callbacks: HtmlBrowserSessionOptions["callbacks"] | null = null;
    const panel = new TeaHtmlViewPanel(
      { title: "Clear Warn", source: { kind: "inline", html: "<p>x</p>" } },
      "/mock/chrome",
      process.cwd(),
      [],
      {},
      { requestRender: vi.fn(), terminal: { columns: 80, rows: 24 } },
      ANSI_THEME,
      vi.fn(),
      {
        createSession: async (opts) => {
          callbacks = opts.callbacks;
          return {
            pageSize: opts.initialViewport,
            resize: vi.fn(async () => {}),
            dispatch: vi.fn(async () => {}),
            reload: vi.fn(async () => {}),
            close: vi.fn(async () => {}),
            disposeSync: vi.fn(),
          };
        },
        renderDeps: {
          protocol: "kitty",
          renderImageFn: () => ({ sequence: "\x1b_Ga=T;X\x1b\\", columns: 40, rows: 10, imageId: 1 }),
        },
      },
    );
    await Promise.resolve();
    callbacks!.onFrame({ pngBase64: TINY_PNG_BASE64, widthPx: 540, heightPx: 288 });
    callbacks!.onStatus!("Blocked navigation outside local HTML view");
    expect(stripTerminalSequences(panel.render(60).join("\n"))).toContain("Blocked navigation");

    panel.handleInput("a");
    expect(stripTerminalSequences(panel.render(60).join("\n"))).not.toContain("Blocked navigation");
    panel.forceClose({ kind: "cancelled" });
  });

  it("honors pre-aborted and mid-open ctx.signal aborts in /html slash command", async () => {
    const createSessionSpy = vi.fn(async (opts: HtmlBrowserSessionOptions): Promise<HtmlBrowserSession> => ({
      pageSize: opts.initialViewport,
      resize: vi.fn(async () => {}),
      dispatch: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      disposeSync: vi.fn(),
    }));
    const { pi, commands } = makeFakePi();
    registerHtmlViewExtension(pi, {}, {
      getCapabilities: () => ({ images: "kitty", trueColor: true, hyperlinks: true }),
      detectBrowser: () => ({ ok: true, executablePath: "/mock/chrome", browserName: "Mock Chrome" }),
      createSession: createSessionSpy,
    });

    // Pre-aborted signal returns immediately without opening custom UI or launching Chromium
    const preAc = new AbortController();
    preAc.abort();
    const preCustom = vi.fn();
    await commands.get("html")!.handler("page.html", {
      cwd: process.cwd(),
      hasUI: true,
      signal: preAc.signal,
      ui: { custom: preCustom, notify: vi.fn() },
    } as unknown as ExtensionContext);
    expect(preCustom).not.toHaveBeenCalled();
    expect(createSessionSpy).not.toHaveBeenCalled();

    // Mid-open abort closes the panel immediately
    const midAc = new AbortController();
    let mounted = false;
    const run = commands.get("html")!.handler("page.html", {
      cwd: process.cwd(),
      hasUI: true,
      signal: midAc.signal,
      ui: {
        notify: vi.fn(),
        custom: vi.fn(
          async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => TeaHtmlViewPanel) =>
            await new Promise((resolve) => {
              factory({ requestRender: vi.fn(), terminal: { columns: 80, rows: 24 } }, ANSI_THEME, undefined, resolve);
              mounted = true;
            }),
        ),
      },
    } as unknown as ExtensionContext);
    await Promise.resolve();
    expect(mounted).toBe(true);
    midAc.abort();
    await run;
  });

  it("handles rejecting reload() and dispatch() without unhandled rejections and surfaces sanitized reload errors", async () => {
    const requestRender = vi.fn();
    let resolveDone!: (outcome: unknown) => void;
    const donePromise = new Promise((r) => { resolveDone = r; });
    const panel = new TeaHtmlViewPanel(
      { source: { kind: "inline", html: "<p>hi</p>" }, title: "Reload Test" },
      "/mock/chrome",
      process.cwd(),
      [],
      {},
      { requestRender, terminal: { columns: 80, rows: 24 } },
      ANSI_THEME,
      (outcome) => resolveDone(outcome),
      {
        getCellDimensions: () => ({ widthPx: 9, heightPx: 18 }),
        createSession: async (opts) => ({
          pageSize: opts.initialViewport,
          resize: vi.fn(async () => {}),
          dispatch: vi.fn(async () => { throw new Error("cdp dispatch dropped"); }),
          reload: vi.fn(async () => { throw new Error("cdp \x1b]2;pwn\x07\nreload failed"); }),
          close: vi.fn(async () => {}),
          disposeSync: vi.fn(),
        }),
      },
    );
    await new Promise((r) => setTimeout(r, 10));

    // Dispatch rejection on key input must not throw unhandled rejection
    panel.handleInput("a");
    // Ctrl+R reload rejection must clear "Reloading…" and render sanitized status error
    panel.handleInput("\x12");
    await new Promise((r) => setTimeout(r, 10));
    const rendered = panel.render(80).join("\n");
    expect(rendered).toContain("Reload failed:");
    expect(rendered).not.toContain("Reloading…");
    expect(rendered).not.toContain("\x1b]");

    panel.forceClose({ kind: "cancelled" });
    await donePromise;
  });
});
