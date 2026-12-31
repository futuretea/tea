import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  probeTeaHtmlDoctor,
  resolveTeaHtmlExecutable,
} from "../../src/core/tui/html-view/binary.js";
import { TeaHtmlNativeDaemon } from "../../src/core/tui/html-view/native-daemon.js";
import { createHtmlNativeSession } from "../../src/core/tui/html-view/native-session.js";

const detected = resolveTeaHtmlExecutable();
const nativeBin = detected.ok ? detected.executablePath : null;
const doctorReady = nativeBin ? probeTeaHtmlDoctor(nativeBin).ready : false;
const describeWithNativeWebView = nativeBin && doctorReady ? describe : describe.skip;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describeWithNativeWebView("html_view real native tea-html WebView integration", () => {
  it(
    "opens a real native WebView window, blocks iframe forgery & external nav, submits CJK JSON, and disposes cleanly",
    async () => {
      if (!nativeBin) return;
      const cwd = mkdtempSync(join(tmpdir(), "tea-html-native-e2e-"));
      tempDirs.push(cwd);

      const htmlFile = join(cwd, "interactive.html");
      writeFileSync(
        htmlFile,
        `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Native E2E</title></head>
  <body>
    <iframe src="data:text/html,<script>
      try { if (window.tea) window.tea.submit({ forged: 'data-iframe-tea' }); } catch {}
      try { if (window.ipc) window.ipc.postMessage(JSON.stringify({ action: 'submit', data: { forged: 'data-iframe-ipc' } })); } catch {}
    </script>"></iframe>
    <script>
      let leakedNonce = false;
      const origStringify = JSON.stringify;
      JSON.stringify = function (val, ...rest) {
        if (val && typeof val === "object" && "nonce" in val) leakedNonce = true;
        return origStringify.call(this, val, ...rest);
      };
      try { window.open("https://example.com/popup"); } catch {}
      setTimeout(() => {
        try { location.href = "https://example.com/escape"; } catch {}
      }, 60);
      setTimeout(() => {
        window.tea.submit({
          value: "hi-原生终端",
          frozen: !!(window.tea && Object.isFrozen(window.tea)),
          stillLocal: location.href.startsWith("http://127.0.0.1:"),
          leakedNonce,
        });
      }, 260);
    </script>
  </body>
</html>`,
        "utf8",
      );

      const daemon = new TeaHtmlNativeDaemon({ executablePath: nativeBin });
      const statuses: string[] = [];
      let fatalErr: string | null = null;
      let submitResolve: ((data: unknown) => void) | null = null;
      const submitPromise = new Promise<unknown>((resolve) => {
        submitResolve = resolve;
      });

      const session = await createHtmlNativeSession({
        daemon,
        source: { kind: "file", filePath: "interactive.html" },
        title: "Native Integration",
        cwd,
        callbacks: {
          onStatus: (msg) => statuses.push(msg),
          onBridgeSubmit: (data) => submitResolve?.(data),
          onBridgeCancel: () => {},
          onFatalError: (msg) => {
            fatalErr = msg;
          },
        },
      });

      try {
        const submitted = await submitPromise;
        expect(fatalErr).toBeNull();
        expect(submitted).toEqual({
          value: "hi-原生终端",
          frozen: true,
          stillLocal: true,
          leakedNonce: false,
        });
        expect(statuses.some((m) => m.includes("Blocked navigation"))).toBe(true);
      } finally {
        await session.close();
        await daemon.dispose();
      }
    },
    20_000,
  );
});
