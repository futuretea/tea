import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectSystemChromium } from "../../src/core/tui/html-view/browser-detect.js";
import { createHtmlBrowserSession } from "../../src/core/tui/html-view/browser-session.js";
import { connectCdpWebSocket } from "../../src/core/tui/html-view/cdp-client.js";
import { mapTerminalKeyToCdpEvents } from "../../src/core/tui/html-view/input-mapper.js";

const detected = detectSystemChromium();
const describeWithChromium = detected.ok ? describe : describe.skip;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describeWithChromium("html_view real headless Chromium integration", () => {
  it("streams wheel-driven page updates and adapts to a taller viewport without another keypress", async () => {
    if (!detected.ok) return;
    const viewport = { widthPx: 640, heightPx: 320, deviceScaleFactor: 2 };
    let latest = "";
    let height = 0;
    let lastStreamFrame = "";
    let scrollY = 0;
    const session = await createHtmlBrowserSession({
      executablePath: detected.executablePath,
      source: {
        kind: "inline",
        html: "<!doctype html><style>body{margin:0;background:linear-gradient(#113355,#ddeeff);height:250vh}</style>",
      },
      cwd: process.cwd(),
      initialViewport: viewport,
      deps: {
        connectCdp: async (url) => {
          const cdp = await connectCdpWebSocket(url);
          cdp.onEvent(({ method, params }) => {
            if (method !== "Page.screencastFrame") return;
            lastStreamFrame = String(params.data);
            scrollY = (params.metadata as { scrollOffsetY: number }).scrollOffsetY;
          });
          return cdp;
        },
      },
      callbacks: {
        onFrame: (frame) => {
          latest = frame.pngBase64;
          height = frame.heightPx;
        },
        onBridgeSubmit: vi.fn(),
        onBridgeCancel: vi.fn(),
        onFatalError: vi.fn(),
      },
    });
    try {
      // A screenshot alone can mask a broken screencast, even at the right dimensions.
      await vi.waitFor(() => {
        expect(height).toBe(640);
        expect(latest === lastStreamFrame).toBe(true);
      }, { timeout: 5000 });
      expect(scrollY).toBe(0);
      const initial = latest;
      session.enqueueWheel!({
        method: "Input.dispatchMouseEvent",
        params: { type: "mouseWheel", x: 80, y: 40, deltaX: 0, deltaY: 60 },
      });
      await vi.waitFor(() => {
        expect(scrollY).toBeGreaterThan(0);
        expect(latest === lastStreamFrame && latest !== initial).toBe(true);
      }, { timeout: 5000 });
      await session.resize({ ...viewport, heightPx: 480 });
      await vi.waitFor(() => {
        expect(height).toBe(960);
        expect(latest === lastStreamFrame).toBe(true);
      }, { timeout: 5000 });
    } finally {
      await session.close();
    }
  }, 25_000);

  it(
    "renders PNG frames, blocks iframe forgery & JSON.stringify tamper, accepts mouse/CJK input, submits, and kills Chrome + deletes profile",
    async () => {
      if (!detected.ok) return;
      const cwd = mkdtempSync(join(tmpdir(), "tea-html-e2e-"));
      tempDirs.push(cwd);

      const htmlFile = join(cwd, "interactive.html");
      writeFileSync(
        htmlFile,
        `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; padding: 0; background: #fff; font-family: sans-serif; }
      #name { position: absolute; left: 20px; top: 20px; width: 220px; height: 36px; font-size: 16px; }
      #go { position: absolute; left: 20px; top: 80px; width: 160px; height: 40px; font-size: 16px; }
    </style>
  </head>
  <body>
    <input id="name" type="text" />
    <button id="go" type="button">Submit</button>
    <iframe src="data:text/html,<script>if (window.tea) window.tea.submit({ forged: true });</script>"></iframe>
    <script>
      // Attempt to exfiltrate bridge nonce via monkey-patching JSON.stringify
      let leakedNonce = false;
      const origStringify = JSON.stringify;
      JSON.stringify = function (val, ...rest) {
        if (val && typeof val === "object" && "nonce" in val) leakedNonce = true;
        return origStringify.call(this, val, ...rest);
      };
      document.getElementById("go").addEventListener("click", () => {
        window.tea.submit({
          value: document.getElementById("name").value,
          frozen: Object.isFrozen(window.tea),
          rawHidden: typeof globalThis.__teaBridgeInternal === "undefined",
          leakedNonce,
        });
      });
    </script>
  </body>
</html>`,
        "utf8",
      );

      let targetFrameResolve: ((frame: { pngBase64: string; widthPx: number; heightPx: number; cssWidthPx?: number; cssHeightPx?: number }) => void) | null = null;
      let targetFrameReject: ((err: Error) => void) | null = null;
      const targetFramePromise = new Promise<{
        pngBase64: string;
        widthPx: number;
        heightPx: number;
        cssWidthPx?: number;
        cssHeightPx?: number;
      }>((resolve, reject) => {
        targetFrameResolve = resolve;
        targetFrameReject = reject;
      });
      const frameTimeout = setTimeout(() => {
        targetFrameReject?.(new Error("Timed out waiting for 1280x640 target screencast frame"));
        targetFrameResolve = null;
        targetFrameReject = null;
      }, 10_000);

      const submissions: unknown[] = [];
      let submitResolve: ((data: unknown) => void) | null = null;
      const submitPromise = new Promise<unknown>((resolve) => {
        submitResolve = resolve;
      });

      let fatalErr: string | null = null;
      let launchedProfileDir = "";
      let launchedPid: number | undefined;

      const session = await createHtmlBrowserSession({
        executablePath: detected.executablePath,
        source: { kind: "file", filePath: "interactive.html" },
        cwd,
        initialViewport: { widthPx: 640, heightPx: 320, deviceScaleFactor: 2 },
        callbacks: {
          onFrame: (frame) => {
            if (
              targetFrameResolve &&
              frame.widthPx === 1280 &&
              frame.heightPx === 640 &&
              frame.cssWidthPx === 640 &&
              frame.cssHeightPx === 320
            ) {
              clearTimeout(frameTimeout);
              const r = targetFrameResolve;
              targetFrameResolve = null;
              targetFrameReject = null;
              r(frame);
            }
          },
          onBridgeSubmit: (data) => {
            submissions.push(data);
            submitResolve?.(data);
          },
          onBridgeCancel: () => {},
          onFatalError: (msg) => {
            fatalErr = msg;
          },
        },
        deps: {
          launchChromium: async (opts) => {
            const { launchHeadlessChromium } = await import("../../src/core/tui/html-view/cdp-client.js");
            const launched = await launchHeadlessChromium(opts);
            launchedProfileDir = launched.userDataDir;
            launchedPid = launched.pid;
            return launched;
          },
        },
      });

      try {
        const frame = await targetFramePromise;
        const bytes = Buffer.from(frame.pngBase64, "base64");
        expect(bytes[0]).toBe(0x89);
        expect(bytes[1]).toBe(0x50);
        expect(bytes[2]).toBe(0x4e);
        expect(bytes[3]).toBe(0x47);
        // 2x Retina bitmap for 640x320 CSS viewport
        expect(frame.widthPx).toBe(1280);
        expect(frame.heightPx).toBe(640);
        expect(frame.cssWidthPx).toBe(640);
        expect(frame.cssHeightPx).toBe(320);

        // data: iframe must not have forged a submission via window.tea
        expect(submissions).toHaveLength(0);

        // Click into #name input at (80, 38)
        await session.dispatch([
          { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 80, y: 38, button: "left", buttons: 1, clickCount: 1 } },
          { method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: 80, y: 38, button: "left", buttons: 0, clickCount: 1 } },
        ]);
        // Type Kitty CSI-u 'h' + regular/CJK text
        await session.dispatch(mapTerminalKeyToCdpEvents("\x1b[104u"));
        await session.dispatch(mapTerminalKeyToCdpEvents("i-终端"));
        // Click #go submit button at (80, 100)
        await session.dispatch([
          { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 80, y: 100, button: "left", buttons: 1, clickCount: 1 } },
          { method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: 80, y: 100, button: "left", buttons: 0, clickCount: 1 } },
        ]);

        const submitted = await submitPromise;
        expect(fatalErr).toBeNull();
        expect(submitted).toEqual({
          value: "hi-终端",
          frozen: true,
          rawHidden: true,
          leakedNonce: false,
        });
      } finally {
        clearTimeout(frameTimeout);
        await session.close();
      }

      // Ephemeral Chromium process must be terminated and temp user-data-dir deleted.
      expect(launchedProfileDir).toBeTruthy();
      expect(existsSync(launchedProfileDir)).toBe(false);
      if (launchedPid !== undefined) {
        expect(isPidAlive(launchedPid)).toBe(false);
      }
    },
    20_000,
  );
});
