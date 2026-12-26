import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
} from "../../src/core/subagent/subagent-isolation.js";
import { startHtmlAssetServer } from "../../src/core/tui/html-view/asset-server.js";
import {
  HTML_VIEW_CHROME_BIN_ENV,
  detectSystemChromium,
} from "../../src/core/tui/html-view/browser-detect.js";
import {
  buildTeaBridgeBootstrapScript,
  createHtmlBrowserSession,
} from "../../src/core/tui/html-view/browser-session.js";
import { HtmlInputCoalescer, parseBridgePayload } from "../../src/core/tui/html-view/bridge.js";
import {
  buildChromiumArgs,
  createChromiumDisposers,
  type CdpEventEnvelope,
  type CdpTransport,
  type LaunchedChromium,
} from "../../src/core/tui/html-view/cdp-client.js";
import {
  mapCellToCssPoint,
  mapMouseEventToCdp,
  mapTerminalKeyToCdpEvents,
  resolveReservedPanelAction,
} from "../../src/core/tui/html-view/input-mapper.js";
import {
  MAX_INLINE_HTML_BYTES,
  MAX_SUBMIT_PAYLOAD_BYTES,
  formatHtmlViewModelResult,
  normalizeHtmlViewRequest,
  validateSubmitPayload,
} from "../../src/core/tui/html-view/schema.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("html_view schema normalization and payload bounds", () => {
  it("enforces mutually exclusive html vs file and sanitizes titles", () => {
    expect(normalizeHtmlViewRequest({}).ok).toBe(false);
    expect(normalizeHtmlViewRequest({ html: "<p>a</p>", file: "a.html" }).ok).toBe(false);

    const inline = normalizeHtmlViewRequest({
      title: "Demo\x1b[31m\u202e Title\nLine2",
      html: "<h1>Hello</h1>",
    });
    expect(inline.ok).toBe(true);
    if (inline.ok) {
      expect(inline.request.title).toBe("Demo Title Line2");
      expect(inline.request.source).toEqual({ kind: "inline", html: "<h1>Hello</h1>" });
    }

    const tooBig = normalizeHtmlViewRequest({ html: "x".repeat(MAX_INLINE_HTML_BYTES + 1) });
    expect(tooBig.ok).toBe(false);

    const fileReq = normalizeHtmlViewRequest({ file: "reports/chart.html" });
    expect(fileReq.ok).toBe(true);
    if (fileReq.ok) {
      expect(fileReq.request.title).toBe("chart.html");
      expect(fileReq.request.source).toEqual({ kind: "file", filePath: "reports/chart.html" });
    }
  });

  it("bounds window.tea.submit payloads and formats model results cleanly", () => {
    const ok = validateSubmitPayload({ choice: "A", count: 2 });
    expect(ok.ok).toBe(true);

    const oversized = validateSubmitPayload({ blob: "a".repeat(MAX_SUBMIT_PAYLOAD_BYTES + 10) });
    expect(oversized.ok).toBe(false);

    const req = { title: "Picker", source: { kind: "inline" as const, html: "<p>x</p>" } };
    const submitted = formatHtmlViewModelResult(req, {
      kind: "submitted",
      data: { choice: "A" },
      serializedJson: '{"choice":"A"}',
    });
    expect(submitted.text).toContain('{"choice":"A"}');
    expect(submitted.details.status).toBe("submitted");

    const cancelled = formatHtmlViewModelResult(req, { kind: "cancelled", reason: "done" });
    expect(cancelled.text).toContain("without submitting");
    expect(cancelled.details.reason).toBe("done");
  });

  it("excludes html_view from all subagent and /btw isolation tool lists", () => {
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("html_view");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("html_view");
  });
});

describe("detectSystemChromium and Chromium launch flags", () => {
  it("fails closed when TEA_HTML_VIEW_CHROME_BIN points to a missing binary", () => {
    const res = detectSystemChromium({
      env: { [HTML_VIEW_CHROME_BIN_ENV]: "/nonexistent/chrome" },
      platform: "darwin",
      isExecutableFile: () => false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain(HTML_VIEW_CHROME_BIN_ENV);
    }
  });

  it("uses TEA_HTML_VIEW_CHROME_BIN when valid and detects OS standard binaries otherwise", () => {
    const override = detectSystemChromium({
      env: { [HTML_VIEW_CHROME_BIN_ENV]: "/custom/bin/chromium" },
      platform: "linux",
      isExecutableFile: (p) => p === "/custom/bin/chromium",
    });
    expect(override).toEqual({
      ok: true,
      executablePath: "/custom/bin/chromium",
      browserName: "Custom Chromium",
    });

    const linuxDetected = detectSystemChromium({
      env: { PATH: "/usr/local/bin:/usr/bin" },
      platform: "linux",
      isExecutableFile: (p) => p === "/usr/bin/chromium",
    });
    expect(linuxDetected).toEqual({
      ok: true,
      executablePath: "/usr/bin/chromium",
      browserName: "Chromium",
    });
  });

  it("keeps Chromium OS sandbox and popup blocker enabled while passing mock keychain on darwin", () => {
    const macArgs = buildChromiumArgs("/tmp/profile", "darwin");
    expect(macArgs).not.toContain("--no-sandbox");
    expect(macArgs).not.toContain("--disable-popup-blocking");
    expect(macArgs).toContain("--use-mock-keychain");
    expect(macArgs).toContain("--password-store=basic");

    const linuxArgs = buildChromiumArgs("/tmp/profile", "linux");
    expect(linuxArgs).not.toContain("--use-mock-keychain");
    expect(linuxArgs).not.toContain("--no-sandbox");
  });

  it("still kills child and deletes userDataDir via disposeSync while async dispose is pending", async () => {
    const profileDir = makeTempDir("tea-html-disp-");
    const fakeChild = new EventEmitter() as unknown as ChildProcess;
    const signals: string[] = [];
    (fakeChild as unknown as { kill: (sig: string) => boolean }).kill = (sig: string) => {
      signals.push(sig);
      return true;
    };

    const listenersBefore = process.listenerCount("exit");
    const { dispose, disposeSync } = createChromiumDisposers(fakeChild, profileDir);
    expect(process.listenerCount("exit")).toBe(listenersBefore + 1);

    // Start async dispose (which sends SIGTERM and waits for grace period)
    const asyncDispose = dispose();
    expect(signals).toEqual(["SIGTERM"]);
    // Simulate process exit happening mid-dispose: disposeSync must still SIGKILL & clean up
    disposeSync();
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(profileDir)).toBe(false);
    expect(process.listenerCount("exit")).toBe(listenersBefore);

    fakeChild.emit("exit", 0, "SIGKILL");
    await asyncDispose;

    // Escalation from SIGTERM to SIGKILL must wait for child 'exit' before resolving & deleting userDataDir
    const profileDir2 = makeTempDir("tea-html-reap-");
    const signals2: string[] = [];
    const fakeChild2 = Object.assign(new EventEmitter(), {
      pid: undefined,
      kill(sig?: NodeJS.Signals) {
        signals2.push(String(sig ?? "SIGTERM"));
        if (sig === "SIGKILL") {
          setTimeout(() => fakeChild2.emit("exit", null, "SIGKILL"), 40);
        }
        return true;
      },
    }) as unknown as ChildProcess;

    let resolvedBeforeExit = false;
    let exitedYet = false;
    fakeChild2.once("exit", () => {
      exitedYet = true;
    });
    const { dispose: dispose2 } = createChromiumDisposers(fakeChild2, profileDir2, { graceMs: 25, reapMs: 500 });
    await dispose2().then(() => {
      if (!exitedYet) resolvedBeforeExit = true;
    });
    expect(signals2).toEqual(["SIGTERM", "SIGKILL"]);
    expect(resolvedBeforeExit).toBe(false);
    expect(existsSync(profileDir2)).toBe(false);
  });
});

describe("startHtmlAssetServer security confinement", () => {
  it("enforces Host header, Referrer-Policy, nonce prefix, and inline-only routing", async () => {
    const cwd = makeTempDir("tea-html-inline-");
    const server = await startHtmlAssetServer({
      source: { kind: "inline", html: "<html><body>hello-inline</body></html>" },
      cwd,
    });
    try {
      const okRes = await fetch(server.entryUrl);
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("referrer-policy")).toBe("no-referrer");
      expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await okRes.text()).toContain("hello-inline");

      // DNS-rebinding Host header mismatch must return 403.
      const parsed = new URL(server.entryUrl);
      const rebindStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: Number(parsed.port),
            path: parsed.pathname,
            method: "GET",
            headers: { Host: "evil.attacker.example:1234" },
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on("error", rejectStatus);
        req.end();
      });
      expect(rebindStatus).toBe(403);

      const wrongNonce = await fetch(`${server.origin}/wrongnonce/index.html`);
      expect(wrongNonce.status).toBe(404);

      const otherPath = await fetch(`${server.origin}/${server.nonce}/secret.txt`);
      expect(otherPath.status).toBe(404);

      const postRes = await fetch(server.entryUrl, { method: "POST" });
      expect(postRes.status).toBe(405);
    } finally {
      await server.close();
    }
  });

  it("confines file mode to the entry directory, blocking traversal, symlink escape, and protectedPaths", async () => {
    const outsideDir = makeTempDir("tea-html-outside-");
    writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET", "utf8");

    const cwd = makeTempDir("tea-html-ws-");
    const subDir = join(cwd, "ui");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "app.html"), "<html><body>app</body></html>", "utf8");
    writeFileSync(join(subDir, "style.css"), "body { color: red; }", "utf8");
    writeFileSync(join(subDir, ".env"), "API_KEY=leak", "utf8");
    writeFileSync(join(cwd, "parent.txt"), "PARENT_FILE", "utf8");
    symlinkSync(join(outsideDir, "secret.txt"), join(subDir, "escape.txt"));

    await expect(
      startHtmlAssetServer({
        source: { kind: "file", filePath: join(outsideDir, "secret.txt") },
        cwd,
      }),
    ).rejects.toThrow(/outside the allowed HTML workspace directory/i);

    const server = await startHtmlAssetServer({
      source: { kind: "file", filePath: "ui/app.html" },
      cwd,
      protectedPaths: [{ glob: "**/.env", reason: "Secrets file", sourceLayer: "default" }],
    });
    try {
      const htmlRes = await fetch(server.entryUrl);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("app");

      const cssRes = await fetch(`${server.origin}/${server.nonce}/style.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("content-type")).toContain("text/css");

      const travRes = await fetch(`${server.origin}/${server.nonce}/..%2Fparent.txt`);
      expect(travRes.status).toBe(403);

      const symRes = await fetch(`${server.origin}/${server.nonce}/escape.txt`);
      expect(symRes.status).toBe(403);

      const envRes = await fetch(`${server.origin}/${server.nonce}/.env`);
      expect(envRes.status).toBe(403);
    } finally {
      await server.close();
    }
  });
});

describe("input-mapper cell coordinate and key translation", () => {
  it("reserves Esc, Ctrl+C, Shift+Tab, and Ctrl+R for terminal control", () => {
    expect(resolveReservedPanelAction("\x1b")).toBe("cancel");
    expect(resolveReservedPanelAction("\x03")).toBe("cancel");
    expect(resolveReservedPanelAction("\x1b[Z")).toBe("toggle_height");
    expect(resolveReservedPanelAction("\x12")).toBe("reload");
    expect(resolveReservedPanelAction("a")).toBeUndefined();
    expect(resolveReservedPanelAction("\r")).toBeUndefined();
  });

  it("maps viewport cells, clamped captured drags, and skips synthetic click duplicates", () => {
    const rect = { originX: 2, originY: 2, cols: 80, rows: 20 };
    const page = { widthPx: 800, heightPx: 400 };

    expect(mapCellToCssPoint(1, 2, rect, page)).toBeUndefined();
    expect(mapCellToCssPoint(0, 0, rect, page, true)).toEqual({ cssX: 5, cssY: 10 });
    expect(mapCellToCssPoint(999, 999, rect, page, true)).toEqual({ cssX: 795, cssY: 390 });

    const press = mapMouseEventToCdp({ type: "press", button: "left", x: 10, y: 6 }, rect, page);
    expect(press?.method).toBe("Input.dispatchMouseEvent");
    expect(press?.params.type).toBe("mousePressed");

    const releaseOutside = mapMouseEventToCdp(
      { type: "release", button: "left", x: 0, y: 0 },
      rect,
      page,
      { clampToViewport: true },
    );
    expect(releaseOutside?.params.type).toBe("mouseReleased");
    expect(releaseOutside?.params.x).toBe(5);

    const syntheticClick = mapMouseEventToCdp({ type: "click", button: "left", x: 10, y: 6 }, rect, page);
    expect(syntheticClick).toBeNull();

    const wheel = mapMouseEventToCdp({ type: "wheel", x: 10, y: 6, wheelDelta: 3 }, rect, page);
    expect(wheel?.params.type).toBe("mouseWheel");
    expect(wheel?.params.deltaY).toBe(180);
  });

  it("maps special keys, Kitty CSI-u printable keys, and UTF-8/CJK text to CDP commands", () => {
    const enter = mapTerminalKeyToCdpEvents("\r");
    expect(enter).toHaveLength(2);
    expect(enter[0]?.params.key).toBe("Enter");

    // Kitty keyboard protocol CSI-u printable keys ('a' = 97, 'A' shifted = 97:65;2)
    expect(mapTerminalKeyToCdpEvents("\x1b[97u")).toEqual([{ method: "Input.insertText", params: { text: "a" } }]);
    expect(mapTerminalKeyToCdpEvents("\x1b[97:65;2u")).toEqual([
      { method: "Input.insertText", params: { text: "A" } },
    ]);

    const cjk = mapTerminalKeyToCdpEvents("你好世界");
    expect(cjk).toEqual([{ method: "Input.insertText", params: { text: "你好世界" } }]);

    const unknownEsc = mapTerminalKeyToCdpEvents("\x1b[999~");
    expect(unknownEsc).toEqual([]);
  });

  it("debounces passive hover sweeps, throttles active drags, cancels on click, and sums wheel deltas", async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const coalescer = new HtmlInputCoalescer((cmd) => sent.push(cmd), { moveMs: 25, dragMs: 15, wheelMs: 15 });

    // Continuous passive hover moves within moveMs window should NOT fire until pointer settles.
    coalescer.enqueueMove({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 10, y: 10 } });
    await new Promise((r) => setTimeout(r, 12));
    coalescer.enqueueMove({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 50, y: 60 } });
    await new Promise((r) => setTimeout(r, 12));
    expect(sent).toEqual([]);
    coalescer.enqueueMove({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 99, y: 88 } });
    coalescer.enqueueWheel({ method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 20, y: 20, deltaY: 60 } });
    coalescer.enqueueWheel({ method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 20, y: 20, deltaY: 120 } });

    await new Promise((r) => setTimeout(r, 40));
    expect(sent).toEqual([
      { method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 20, y: 20, deltaY: 180 } },
      { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 99, y: 88 } },
    ]);

    // Active drag throttles to latest position on fixed cadence without resetting.
    sent.length = 0;
    coalescer.enqueueDrag({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 10, y: 10, buttons: 1 } });
    coalescer.enqueueDrag({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 42, y: 10, buttons: 1 } });
    await new Promise((r) => setTimeout(r, 25));
    expect(sent).toEqual([
      { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 42, y: 10, buttons: 1 } },
    ]);

    // Clearing pending move on click drops stale hover completely.
    sent.length = 0;
    coalescer.enqueueMove({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 123, y: 45 } });
    coalescer.clearPendingMove();
    await new Promise((r) => setTimeout(r, 35));
    expect(sent).toEqual([]);
    coalescer.dispose();
  });
});

describe("createHtmlBrowserSession with mocked CDP transport", () => {
  it("isolates subframes, captures JSON.stringify, serializes dispatches, and cleans up", async () => {
    const cwd = makeTempDir("tea-html-sess-");
    const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
    const eventHandlers = new Set<(ev: CdpEventEnvelope) => void>();
    const closeHandlers = new Set<(reason: string) => void>();

    const mockCdp: CdpTransport = {
      async send<T = Record<string, unknown>>(
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string,
      ): Promise<T> {
        sent.push({ method, params, sessionId });
        if (method === "Target.createTarget") return { targetId: "t-1" } as T;
        if (method === "Target.attachToTarget") return { sessionId: "s-1" } as T;
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f-main" } } } as T;
        if (method === "Page.captureScreenshot") return { data: "iVBORw0KGgo=" } as T;
        return {} as T;
      },
      onEvent(listener) {
        eventHandlers.add(listener);
        return () => eventHandlers.delete(listener);
      },
      onClose(listener) {
        closeHandlers.add(listener);
        return () => closeHandlers.delete(listener);
      },
      async close() {},
    };

    const disposeSpy = vi.fn(async () => {});
    const mockChromium: LaunchedChromium = {
      wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/test",
      pid: 99999,
      userDataDir: "/tmp/mock-profile",
      dispose: disposeSpy,
      disposeSync: vi.fn(),
    };

    const emit = (ev: CdpEventEnvelope) => {
      for (const h of eventHandlers) h(ev);
    };

    const submissions: Array<{ data: unknown; json: string }> = [];
    const statuses: string[] = [];

    const session = await createHtmlBrowserSession({
      executablePath: "/mock/chrome",
      source: { kind: "inline", html: "<html><body>hi</body></html>" },
      cwd,
      initialViewport: { widthPx: 720, heightPx: 360 },
      callbacks: {
        onFrame: () => {},
        onBridgeSubmit: (data, json) => submissions.push({ data, json }),
        onBridgeCancel: vi.fn(),
        onStatus: (m) => statuses.push(m),
        onFatalError: vi.fn(),
      },
      deps: {
        launchChromium: async () => mockChromium,
        connectCdp: async () => mockCdp,
      },
    });

    const addScriptCall = sent.find((c) => c.method === "Page.addScriptToEvaluateOnNewDocument");
    const scriptSource = String(addScriptCall?.params?.source ?? "");
    const nonceMatch = /const nonce = "([0-9a-f]+)"/.exec(scriptSource);
    const bridgeNonce = nonceMatch![1]!;
    expect(buildTeaBridgeBootstrapScript(bridgeNonce)).toContain("const safeStringify = JSON.stringify");
    expect(buildTeaBridgeBootstrapScript(bridgeNonce)).toContain("globalThis.window === globalThis.top");

    // Register main-frame context (id=10) and subframe context (id=20).
    emit({
      method: "Runtime.executionContextCreated",
      params: { context: { id: 10, auxData: { isDefault: true, frameId: "f-main" } } },
      sessionId: "s-1",
    });
    emit({
      method: "Runtime.executionContextCreated",
      params: { context: { id: 20, auxData: { isDefault: true, frameId: "f-iframe" } } },
      sessionId: "s-1",
    });

    // Subframe executionContextId=20 is REJECTED even if it guesses the nonce!
    emit({
      method: "Runtime.bindingCalled",
      params: {
        name: "__teaBridgeInternal",
        executionContextId: 20,
        payload: JSON.stringify({ nonce: bridgeNonce, action: "submit", data: { forged: true } }),
      },
      sessionId: "s-1",
    });
    expect(submissions).toHaveLength(0);

    // Main-frame executionContextId=10 with valid bridgeNonce succeeds once; 2nd call ignored.
    emit({
      method: "Runtime.bindingCalled",
      params: {
        name: "__teaBridgeInternal",
        executionContextId: 10,
        payload: JSON.stringify({ nonce: bridgeNonce, action: "submit", data: { ok: 1 } }),
      },
      sessionId: "s-1",
    });
    emit({
      method: "Runtime.bindingCalled",
      params: {
        name: "__teaBridgeInternal",
        executionContextId: 10,
        payload: JSON.stringify({ nonce: bridgeNonce, action: "submit", data: { ok: 2 } }),
      },
      sessionId: "s-1",
    });
    expect(submissions).toEqual([{ data: { ok: 1 }, json: '{"ok":1}' }]);

    // Dialog auto-dismiss and main-frame navigation confinement still work.
    emit({ method: "Page.javascriptDialogOpening", params: { type: "alert" }, sessionId: "s-1" });
    expect(sent.some((c) => c.method === "Page.handleJavaScriptDialog" && c.params?.accept === false)).toBe(true);

    emit({
      method: "Fetch.requestPaused",
      params: { requestId: "r-evil", frameId: "f-main", request: { url: "file:///etc/passwd" } },
      sessionId: "s-1",
    });
    expect(sent.some((c) => c.method === "Fetch.failRequest" && c.params?.requestId === "r-evil")).toBe(true);
    expect(statuses.some((s) => s.includes("Blocked navigation"))).toBe(true);

    await session.close();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("ignores non-object JSON bridge payloads without throwing and aborts cleanly during CDP connect", async () => {
    expect(parseBridgePayload("null", "nonce-1")).toEqual({ kind: "ignore" });
    expect(parseBridgePayload("[]", "nonce-1")).toEqual({ kind: "ignore" });
    expect(parseBridgePayload("123", "nonce-1")).toEqual({ kind: "ignore" });

    const cwd = makeTempDir("tea-html-abort-");
    const ac = new AbortController();
    const disposeSpy = vi.fn(async () => {});
    const cdpCloseSpy = vi.fn(async () => {});
    const mockChromium: LaunchedChromium = {
      wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/test",
      pid: 99998,
      userDataDir: "/tmp/mock-profile-2",
      dispose: disposeSpy,
      disposeSync: vi.fn(),
    };
    const mockCdp: CdpTransport = {
      send: vi.fn(async () => ({}) as never),
      onEvent: () => () => {},
      onClose: () => () => {},
      close: cdpCloseSpy,
    };

    await expect(
      createHtmlBrowserSession({
        executablePath: "/mock/chrome",
        source: { kind: "inline", html: "<p>abort</p>" },
        cwd,
        initialViewport: { widthPx: 720, heightPx: 360 },
        signal: ac.signal,
        callbacks: {
          onFrame: () => {},
          onBridgeSubmit: vi.fn(),
          onBridgeCancel: vi.fn(),
          onStatus: vi.fn(),
          onFatalError: vi.fn(),
        },
        deps: {
          launchChromium: async () => mockChromium,
          connectCdp: async () => {
            ac.abort();
            return mockCdp;
          },
        },
      }),
    ).rejects.toThrow("aborted during startup");
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(cdpCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("fails fast on pre-aborted or asset-server-aborted signal without launching Chromium, and closes popup targets", async () => {
    const cwd = makeTempDir("tea-html-preabort-");
    const preAborted = new AbortController();
    preAborted.abort();
    const startServerSpy = vi.fn();
    const launchSpy = vi.fn();

    await expect(
      createHtmlBrowserSession({
        executablePath: "/mock/chrome",
        source: { kind: "inline", html: "<p>pre-abort</p>" },
        cwd,
        initialViewport: { widthPx: 720, heightPx: 360 },
        signal: preAborted.signal,
        callbacks: {
          onFrame: () => {},
          onBridgeSubmit: vi.fn(),
          onBridgeCancel: vi.fn(),
          onStatus: vi.fn(),
          onFatalError: vi.fn(),
        },
        deps: {
          startAssetServer: startServerSpy,
          launchChromium: launchSpy,
        },
      }),
    ).rejects.toThrow("aborted before startup");
    expect(startServerSpy).not.toHaveBeenCalled();
    expect(launchSpy).not.toHaveBeenCalled();

    // Abort arriving while startAssetServer is resolving closes the server and skips Chromium launch
    const midAbort = new AbortController();
    const serverCloseSpy = vi.fn(async () => {});
    await expect(
      createHtmlBrowserSession({
        executablePath: "/mock/chrome",
        source: { kind: "inline", html: "<p>mid-abort</p>" },
        cwd,
        initialViewport: { widthPx: 720, heightPx: 360 },
        signal: midAbort.signal,
        callbacks: {
          onFrame: () => {},
          onBridgeSubmit: vi.fn(),
          onBridgeCancel: vi.fn(),
          onStatus: vi.fn(),
          onFatalError: vi.fn(),
        },
        deps: {
          startAssetServer: async () => {
            midAbort.abort();
            return {
              origin: "http://127.0.0.1:41234",
              nonce: "abc123",
              entryUrl: "http://127.0.0.1:41234/abc123/index.html",
              close: serverCloseSpy,
            };
          },
          launchChromium: launchSpy,
        },
      }),
    ).rejects.toThrow("aborted during startup");
    expect(serverCloseSpy).toHaveBeenCalledTimes(1);
    expect(launchSpy).not.toHaveBeenCalled();

    // Popup page targets are closed, subframe file:// is blocked while https:// continues, and destroyed contexts lose bridge trust
    const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
    const eventHandlers = new Set<(ev: CdpEventEnvelope) => void>();
    const mockCdp: CdpTransport = {
      async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
        sent.push({ method, params, sessionId });
        if (method === "Target.createTarget") return { targetId: "t-main" } as T;
        if (method === "Target.attachToTarget") return { sessionId: "s-main" } as T;
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f-main" } } } as T;
        return {} as T;
      },
      onEvent(listener) {
        eventHandlers.add(listener);
        return () => eventHandlers.delete(listener);
      },
      onClose: () => () => {},
      async close() {},
    };
    const mockChromium: LaunchedChromium = {
      wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/test",
      pid: 99997,
      userDataDir: "/tmp/mock-profile-3",
      dispose: vi.fn(async () => {}),
      disposeSync: vi.fn(),
    };
    const submissions: unknown[] = [];
    const session = await createHtmlBrowserSession({
      executablePath: "/mock/chrome",
      source: { kind: "inline", html: "<p>events</p>" },
      cwd,
      initialViewport: { widthPx: 720, heightPx: 360 },
      callbacks: {
        onFrame: () => {},
        onBridgeSubmit: (data) => submissions.push(data),
        onBridgeCancel: vi.fn(),
        onStatus: vi.fn(),
        onFatalError: vi.fn(),
      },
      deps: {
        launchChromium: async () => mockChromium,
        connectCdp: async () => mockCdp,
      },
    });
    const emit = (ev: CdpEventEnvelope) => {
      for (const h of eventHandlers) h(ev);
    };
    const addScriptCall = sent.find((c) => c.method === "Page.addScriptToEvaluateOnNewDocument");
    const bridgeNonce = /const nonce = "([0-9a-f]+)"/.exec(String(addScriptCall?.params?.source ?? ""))![1]!;

    emit({ method: "Target.targetCreated", params: { targetInfo: { type: "page", targetId: "t-popup" } } });
    expect(sent.some((c) => c.method === "Target.closeTarget" && c.params?.targetId === "t-popup")).toBe(true);

    emit({
      method: "Fetch.requestPaused",
      params: { requestId: "r-sub-ok", frameId: "f-child", request: { url: "https://example.com/embed" } },
      sessionId: "s-main",
    });
    emit({
      method: "Fetch.requestPaused",
      params: { requestId: "r-sub-bad", frameId: "f-child", request: { url: "file:///etc/hosts" } },
      sessionId: "s-main",
    });
    expect(sent.some((c) => c.method === "Fetch.continueRequest" && c.params?.requestId === "r-sub-ok")).toBe(true);
    expect(sent.some((c) => c.method === "Fetch.failRequest" && c.params?.requestId === "r-sub-bad")).toBe(true);

    emit({
      method: "Runtime.executionContextCreated",
      params: { context: { id: 42, auxData: { isDefault: true, frameId: "f-main" } } },
      sessionId: "s-main",
    });
    emit({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 42 }, sessionId: "s-main" });
    emit({
      method: "Runtime.bindingCalled",
      params: {
        name: "__teaBridgeInternal",
        executionContextId: 42,
        payload: JSON.stringify({ nonce: bridgeNonce, action: "submit", data: { stale: true } }),
      },
      sessionId: "s-main",
    });
    expect(submissions).toEqual([]);

    await session.close();
  });
});
