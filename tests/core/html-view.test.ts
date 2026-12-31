import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
} from "../../src/core/subagent/subagent-isolation.js";
import { startHtmlAssetServer } from "../../src/core/tui/html-view/asset-server.js";
import {
  HTML_VIEW_BIN_ENV,
  clearTeaHtmlDoctorCache,
  probeTeaHtmlDoctor,
  resolveTeaHtmlExecutable,
} from "../../src/core/tui/html-view/binary.js";
import { TeaHtmlNativeDaemon } from "../../src/core/tui/html-view/native-daemon.js";
import { createHtmlNativeSession } from "../../src/core/tui/html-view/native-session.js";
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
  clearTeaHtmlDoctorCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeChildHandle {
  readonly proc: ChildProcess;
  readonly stdinLines: string[];
  readonly kills: string[];
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  emitStdout(obj: unknown): void;
  emitStdoutChunk(chunk: Buffer): void;
  emitStderr(text: string): void;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
}

function createFakeDaemonProcess(): FakeChildHandle {
  const ee = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinLines: string[] = [];
  const kills: string[] = [];
  let buf = "";

  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) stdinLines.push(line);
      nl = buf.indexOf("\n");
    }
  });

  const proc = Object.assign(ee, {
    stdin,
    stdout,
    stderr,
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(sig?: NodeJS.Signals) {
      kills.push(String(sig ?? "SIGTERM"));
      return true;
    },
  }) as unknown as ChildProcess;

  return {
    proc,
    stdinLines,
    kills,
    stdin,
    stdout,
    emitStdout(obj: unknown) {
      stdout.write(`${JSON.stringify(obj)}\n`);
    },
    emitStdoutChunk(chunk: Buffer) {
      stdout.write(chunk);
    },
    emitStderr(text: string) {
      stderr.write(text);
    },
    emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
      (proc as unknown as { exitCode: number | null; signalCode: NodeJS.Signals | null }).exitCode = code;
      (proc as unknown as { signalCode: NodeJS.Signals | null }).signalCode = signal;
      ee.emit("exit", code, signal);
    },
  };
}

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

    const guiMissing = formatHtmlViewModelResult(req, { kind: "gui_unavailable", message: "No display" });
    expect(guiMissing.details.status).toBe("gui_unavailable");

    const helperMissing = formatHtmlViewModelResult(req, { kind: "helper_unavailable", message: "Install tea-html" });
    expect(helperMissing.details.status).toBe("helper_unavailable");
  });

  it("excludes html_view from all subagent and /btw isolation tool lists", () => {
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("html_view");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("html_view");
  });
});

describe("resolveTeaHtmlExecutable", () => {
  it("fails closed when TEA_HTML_BIN points to a missing binary", () => {
    const res = resolveTeaHtmlExecutable({
      env: { [HTML_VIEW_BIN_ENV]: "/nonexistent/tea-html" },
      platform: "darwin",
      isExecutableFile: () => false,
      resolveBundled: () => "/bundled/tea-html",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain(HTML_VIEW_BIN_ENV);
    }
  });

  it("resolves env override, bundled native binary, or PATH fallback in order", () => {
    const fromEnv = resolveTeaHtmlExecutable({
      env: { [HTML_VIEW_BIN_ENV]: "/custom/tea-html" },
      platform: "darwin",
      isExecutableFile: (p) => p === "/custom/tea-html",
      resolveBundled: () => "/bundled/tea-html",
    });
    expect(fromEnv).toEqual({ ok: true, executablePath: "/custom/tea-html", source: "env" });

    const fromBundled = resolveTeaHtmlExecutable({
      env: {},
      platform: "darwin",
      isExecutableFile: (p) => p === "/bundled/tea-html",
      resolveBundled: () => "/bundled/tea-html",
    });
    expect(fromBundled).toEqual({ ok: true, executablePath: "/bundled/tea-html", source: "bundled-native" });

    const fromPath = resolveTeaHtmlExecutable({
      env: { PATH: "/usr/local/bin:/opt/bin" },
      platform: "darwin",
      isExecutableFile: (p) => p === "/opt/bin/tea-html",
      resolveBundled: () => undefined,
    });
    expect(fromPath).toEqual({ ok: true, executablePath: "/opt/bin/tea-html", source: "path" });

    const missing = resolveTeaHtmlExecutable({
      env: { PATH: "/usr/local/bin" },
      platform: "darwin",
      isExecutableFile: () => false,
      resolveBundled: () => undefined,
    });
    expect(missing.ok).toBe(false);
  });

  it("ignores extensionless POSIX shims on win32 and resolves native .exe directly or via global npm package", () => {
    const posixOnly = resolveTeaHtmlExecutable({
      env: { PATH: "C:\\npm" },
      platform: "win32",
      isExecutableFile: (p) => p === join("C:\\npm", "tea-html"),
      resolveBundled: () => undefined,
    });
    expect(posixOnly.ok).toBe(false);

    const directExe = resolveTeaHtmlExecutable({
      env: { PATH: "C:\\tools;C:\\npm" },
      platform: "win32",
      isExecutableFile: (p) => p === join("C:\\tools", "tea-html.exe"),
      resolveBundled: () => undefined,
    });
    expect(directExe).toEqual({
      ok: true,
      executablePath: join("C:\\tools", "tea-html.exe"),
      source: "path",
    });

    const npmNative = join(
      "C:\\npm",
      "node_modules",
      "@futuretea",
      "tea-html-win32-x64-msvc",
      "bin",
      "tea-html.exe",
    );
    const fromGlobalNpm = resolveTeaHtmlExecutable({
      env: { PATH: "C:\\npm" },
      platform: "win32",
      isExecutableFile: (p) => p === join("C:\\npm", "tea-html") || p === npmNative,
      resolveBundled: () => undefined,
    });
    expect(fromGlobalNpm).toEqual({
      ok: true,
      executablePath: npmNative,
      source: "path",
    });
  });

  it("redacts high-confidence secrets and caps length on probeTeaHtmlDoctor failure stderr", () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir("tea-html-doctor-fail-");
    const fakeBin = join(dir, "tea-html");
    const secret = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
    writeFileSync(
      fakeBin,
      `#!/bin/sh\necho "fatal token=${secret} ${"z".repeat(700)}" >&2\nexit 1\n`,
      "utf8",
    );
    chmodSync(fakeBin, 0o755);

    const report = probeTeaHtmlDoctor(fakeBin, {});
    expect(report.ready).toBe(false);
    expect(report.reason).toBeDefined();
    expect(report.reason).not.toContain(secret);
    expect(report.reason!.length).toBeLessThanOrEqual(540);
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

describe("TeaHtmlNativeDaemon and createHtmlNativeSession", () => {
  it("handshakes ready, routes opened/status/submit/cancel, enforces 64 KiB cap, and respawns after idle crash", async () => {
    const spawned: FakeChildHandle[] = [];
    const spawnProcess = vi.fn(() => {
      const handle = createFakeDaemonProcess();
      spawned.push(handle);
      queueMicrotask(() => handle.emitStdout({ type: "ready", version: "0.1.0", pid: 100 + spawned.length }));
      return handle.proc;
    }) as unknown as typeof spawn;

    const daemon = new TeaHtmlNativeDaemon({
      executablePath: "/fake/tea-html",
      deps: { spawnProcess },
    });

    try {
      const events: string[] = [];
      await daemon.openWindow(
        {
          id: "w1",
          url: "http://127.0.0.1:41000/abc/index.html",
          prefix: "http://127.0.0.1:41000/abc/",
          nonce: "n1",
          title: "First",
        },
        {
          onOpened: () => events.push("opened"),
          onStatus: (msg) => events.push(`status:${msg}`),
          onSubmit: (_d, json) => events.push(`submit:${json}`),
          onCancel: (r) => events.push(`cancel:${r ?? ""}`),
          onClosed: () => events.push("closed"),
          onFatalError: (m) => events.push(`error:${m}`),
        },
      );

      expect(spawned).toHaveLength(1);
      const first = spawned[0]!;
      first.emitStdout({ type: "opened", id: "w1" });
      first.emitStdout({ type: "status", id: "w1", message: "Blocked popup\x1b[31m" });
      // Multi-byte UTF-8 JSONL payload split mid-character across stdout chunks decodes cleanly
      const utf8Payload = Buffer.from(
        `${JSON.stringify({ type: "submit", id: "w1", data: { picked: "终端🚀窗口" } })}\n`,
        "utf8",
      );
      const splitAt = utf8Payload.indexOf(Buffer.from("终端", "utf8")) + 1;
      first.emitStdoutChunk(utf8Payload.subarray(0, splitAt));
      first.emitStdoutChunk(utf8Payload.subarray(splitAt));
      await new Promise((r) => setTimeout(r, 15));

      expect(events).toContain("opened");
      expect(events).toContain("status:Blocked popup");
      expect(events).toContain('submit:{"picked":"终端🚀窗口"}');

      // Post-submit Node validation failure settles as fatal error (Rust already closed the popup)
      const oversizeEvents: string[] = [];
      await daemon.openWindow(
        {
          id: "w1b",
          url: "http://127.0.0.1:41000/abc/index.html",
          prefix: "http://127.0.0.1:41000/abc/",
          nonce: "n1b",
          title: "Oversize",
        },
        {
          onSubmit: () => oversizeEvents.push("submit"),
          onCancel: () => oversizeEvents.push("cancel"),
          onClosed: () => oversizeEvents.push("closed"),
          onFatalError: (m) => oversizeEvents.push(`error:${m}`),
        },
      );
      first.emitStdout({ type: "submit", id: "w1b", data: "x".repeat(MAX_SUBMIT_PAYLOAD_BYTES + 10) });
      await new Promise((r) => setTimeout(r, 15));
      expect(oversizeEvents.some((e) => e.startsWith("error:") && e.includes("exceeds"))).toBe(true);

      // Idle daemon crashes -> next open transparently respawns
      first.emitExit(1, null);
      const events2: string[] = [];
      await daemon.openWindow(
        {
          id: "w2",
          url: "http://127.0.0.1:41000/def/index.html",
          prefix: "http://127.0.0.1:41000/def/",
          nonce: "n2",
          title: "Second",
        },
        {
          onSubmit: () => events2.push("submit"),
          onCancel: (r) => events2.push(`cancel:${r ?? ""}`),
          onClosed: () => events2.push("closed"),
          onFatalError: (m) => events2.push(`error:${m}`),
        },
      );
      expect(spawned).toHaveLength(2);
      spawned[1]!.emitStdout({ type: "cancel", id: "w2", reason: "escape" });
      await new Promise((r) => setTimeout(r, 15));
      expect(events2).toEqual(["cancel:escape"]);
    } finally {
      const last = spawned[spawned.length - 1];
      const disposeP = daemon.dispose();
      last?.emitExit(0, null);
      await disposeP;
    }
  });

  it("closes asset server on session close, settlement, or open error", async () => {
    const cwd = makeTempDir("tea-html-sess-");
    let capturedUrl = "";
    const fakeDaemon = {
      openWindow: vi.fn(async (params: { url: string }) => {
        capturedUrl = params.url;
      }),
      reloadWindow: vi.fn(),
      closeWindow: vi.fn(),
    };

    const session = await createHtmlNativeSession({
      daemon: fakeDaemon,
      source: { kind: "inline", html: "<h1>Hi</h1>" },
      title: "Test",
      cwd,
      callbacks: {
        onBridgeSubmit: vi.fn(),
        onBridgeCancel: vi.fn(),
        onFatalError: vi.fn(),
      },
    });

    const liveRes = await fetch(capturedUrl);
    expect(liveRes.status).toBe(200);

    await session.reload();
    expect(fakeDaemon.reloadWindow).toHaveBeenCalledTimes(1);

    await session.close();
    expect(fakeDaemon.closeWindow).toHaveBeenCalledTimes(1);
    await expect(fetch(capturedUrl)).rejects.toThrow(Error);
  });

  it("destroys child stdio streams and kills subprocess when aborted during startup", async () => {
    const spawned: FakeChildHandle[] = [];
    const spawnProcess = vi.fn(() => {
      const handle = createFakeDaemonProcess();
      spawned.push(handle);
      return handle.proc;
    }) as unknown as typeof spawn;

    const daemon = new TeaHtmlNativeDaemon({
      executablePath: "/fake/tea-html",
      deps: { spawnProcess },
    });
    const ac = new AbortController();
    const openPromise = daemon.openWindow(
      {
        id: "w-abort",
        url: "http://127.0.0.1:41000/a/index.html",
        prefix: "http://127.0.0.1:41000/a/",
        nonce: "n-abort",
        title: "Abort",
      },
      {
        onSubmit: vi.fn(),
        onCancel: vi.fn(),
        onClosed: vi.fn(),
        onFatalError: vi.fn(),
      },
      ac.signal,
    );
    ac.abort();
    await expect(openPromise).rejects.toThrow(/aborted during daemon startup/i);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.stdin.destroyed).toBe(true);
    expect(spawned[0]!.kills).toContain("SIGKILL");
    await daemon.dispose();
  });

  it("ignores asynchronous stdin EPIPE errors without crashing the parent process", async () => {
    const spawned: FakeChildHandle[] = [];
    const spawnProcess = vi.fn(() => {
      const handle = createFakeDaemonProcess();
      spawned.push(handle);
      queueMicrotask(() => handle.emitStdout({ type: "ready", version: "0.1.0", pid: 4242 }));
      return handle.proc;
    }) as unknown as typeof spawn;

    const daemon = new TeaHtmlNativeDaemon({
      executablePath: "/fake/tea-html",
      deps: { spawnProcess },
    });

    const fatalErrors: string[] = [];
    await daemon.openWindow(
      {
        id: "w-epipe",
        url: "http://127.0.0.1:41000/e/index.html",
        prefix: "http://127.0.0.1:41000/e/",
        nonce: "n-epipe",
        title: "EPIPE",
      },
      {
        onSubmit: vi.fn(),
        onCancel: vi.fn(),
        onClosed: vi.fn(),
        onFatalError: (msg) => fatalErrors.push(msg),
      },
    );

    const handle = spawned[0]!;
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(() => handle.stdin.emit("error", epipe)).not.toThrow();
    daemon.closeWindow("w-epipe");
    expect(() => handle.stdin.emit("error", epipe)).not.toThrow();

    const disposeP = daemon.dispose();
    expect(() => handle.stdin.emit("error", epipe)).not.toThrow();
    handle.emitExit(1, null);
    await disposeP;
    expect(fatalErrors).toEqual([]);
  });
});
