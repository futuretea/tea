import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

const DEFAULT_CDP_TIMEOUT_MS = 10_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 800;
const SIGKILL_REAP_MS = 2_000;
const MAX_STDERR_CHARS = 1_000;

export interface CdpEventEnvelope {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string;
}

export interface CdpTransport {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T>;
  onEvent(listener: (event: CdpEventEnvelope) => void): () => void;
  onClose(listener: (reason: string) => void): () => void;
  close(): Promise<void>;
}

export interface LaunchedChromium {
  readonly wsEndpoint: string;
  readonly pid?: number;
  readonly userDataDir: string;
  dispose(): Promise<void>;
  disposeSync(): void;
}

export interface LaunchChromiumOptions {
  readonly executablePath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly deviceScaleFactor?: number;
  readonly windowSize?: { readonly widthPx: number; readonly heightPx: number };
}

interface PendingRpc {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function decodeWsMessageData(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data ?? "");
}

function closeWebSocketQuietly(ws: WebSocket): void {
  try {
    ws.close();
  } catch (err) {
    void err;
  }
}

async function openCdpWebSocket(wsUrl: string, timeoutMs: number): Promise<WebSocket> {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("Node WebSocket global is unavailable; Node >= 22 is required for CDP.");
  }
  const ws = new globalThis.WebSocket(wsUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    const timer = setTimeout(() => {
      closeWebSocketQuietly(ws);
      rejectOpen(new Error(`Timed out connecting to Chromium CDP socket after ${timeoutMs}ms.`));
    }, timeoutMs);

    const onOpen = () => {
      clearTimeout(timer);
      ws.removeEventListener("error", onError);
      resolveOpen();
    };
    const onError = () => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      rejectOpen(new Error("Failed to connect to Chromium CDP WebSocket."));
    };
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
  });
  return ws;
}

class CdpWebSocketTransport implements CdpTransport {
  private readonly ws: WebSocket;
  private readonly timeoutMs: number;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly eventListeners = new Set<(event: CdpEventEnvelope) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();

  constructor(ws: WebSocket, timeoutMs: number) {
    this.ws = ws;
    this.timeoutMs = timeoutMs;
    ws.addEventListener("message", (event) => this.handleMessage(event.data));
    ws.addEventListener("close", () => this.notifyClosed("Chromium CDP WebSocket closed."));
    ws.addEventListener("error", () => this.notifyClosed("Chromium CDP WebSocket encountered an error."));
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T> {
    if (this.closed || this.ws.readyState !== globalThis.WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP connection is closed (cannot send ${method}).`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params && Object.keys(params).length > 0) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<T>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRpc(new Error(`CDP request ${method} timed out after ${this.timeoutMs}ms.`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolveRpc(value as T),
        reject: rejectRpc,
        timer,
      });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectRpc(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  onEvent(listener: (event: CdpEventEnvelope) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.notifyClosed("CDP client closed.");
    closeWebSocketQuietly(this.ws);
  }

  private handleMessage(rawData: unknown): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(decodeWsMessageData(rawData)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof parsed.id === "number") {
      this.settleRpc(parsed.id, parsed);
      return;
    }
    if (typeof parsed.method === "string") {
      this.dispatchEvent(parsed);
    }
  }

  private settleRpc(id: number, parsed: Record<string, unknown>): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    const errObj = parsed.error as { message?: unknown } | undefined;
    if (errObj) {
      const msg = typeof errObj.message === "string" ? errObj.message : "Unknown CDP error";
      entry.reject(new Error(`CDP error: ${msg}`));
      return;
    }
    entry.resolve((parsed.result as Record<string, unknown> | undefined) ?? {});
  }

  private dispatchEvent(parsed: Record<string, unknown>): void {
    const envelope: CdpEventEnvelope = {
      method: String(parsed.method),
      params: (parsed.params as Record<string, unknown> | undefined) ?? {},
      ...(typeof parsed.sessionId === "string" ? { sessionId: parsed.sessionId } : {}),
    };
    for (const listener of [...this.eventListeners]) {
      try {
        listener(envelope);
      } catch (err) {
        void err;
      }
    }
  }

  private notifyClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    for (const listener of [...this.closeListeners]) {
      try {
        listener(reason);
      } catch (err) {
        void err;
      }
    }
  }
}

export async function connectCdpWebSocket(
  wsUrl: string,
  timeoutMs = DEFAULT_CDP_TIMEOUT_MS,
): Promise<CdpTransport> {
  const ws = await openCdpWebSocket(wsUrl, timeoutMs);
  return new CdpWebSocketTransport(ws, timeoutMs);
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      void err;
    }
  }
  try {
    child.kill(signal);
  } catch (err) {
    void err;
  }
}

function removeDirQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (err) {
    void err;
  }
}

function formatSanitizedStderr(rawStderr: string): string {
  // Always redact secrets BEFORE truncating to avoid splitting token prefixes.
  const redacted = redactHighConfidenceSecrets(rawStderr).text;
  const inline = sanitizeTerminalInlineText(redacted).trim();
  if (!inline) return "";
  return inline.length > MAX_STDERR_CHARS ? `${inline.slice(0, MAX_STDERR_CHARS - 1)}…` : inline;
}

export function buildChromiumArgs(
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
  deviceScaleFactor = 1,
  windowSize?: { readonly widthPx: number; readonly heightPx: number },
): string[] {
  const safeDpr = Number.isFinite(deviceScaleFactor) ? Math.max(1, Math.min(3, deviceScaleFactor)) : 1;
  const winArg =
    windowSize && windowSize.widthPx > 0 && windowSize.heightPx > 0
      ? [`--window-size=${Math.round(windowSize.widthPx)},${Math.round(windowSize.heightPx)}`]
      : [];
  return [
    "--headless=new",
    "--disable-gpu",
    ...winArg,
    ...(safeDpr > 1 ? [`--force-device-scale-factor=${safeDpr}`] : []),
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--mute-audio",
    "--hide-scrollbars",
    "--password-store=basic",
    ...(platform === "darwin" ? ["--use-mock-keychain"] : []),
    "about:blank",
  ];
}

function waitForChildExit(
  child: ChildProcess,
  isExited: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (isExited()) return Promise.resolve(true);
  return new Promise<boolean>((resolveExit) => {
    const onExit = () => {
      clearTimeout(timer);
      resolveExit(true);
    };
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolveExit(isExited());
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

export function createChromiumDisposers(
  child: ChildProcess,
  userDataDir: string,
  timings?: { readonly graceMs?: number; readonly reapMs?: number },
): {
  readonly dispose: () => Promise<void>;
  readonly disposeSync: () => void;
} {
  const graceMs = timings?.graceMs ?? KILL_GRACE_MS;
  const reapMs = timings?.reapMs ?? SIGKILL_REAP_MS;
  let exited = false;
  let cleanedUp = false;
  let disposePromise: Promise<void> | null = null;

  child.once("exit", () => {
    exited = true;
  });

  const onProcessExit = () => {
    disposeSync();
  };
  process.once("exit", onProcessExit);

  const finalizeCleanup = () => {
    cleanedUp = true;
    process.removeListener("exit", onProcessExit);
    removeDirQuietly(userDataDir);
  };

  const disposeSync = () => {
    if (cleanedUp) return;
    if (!exited) killProcessTree(child, "SIGKILL");
    finalizeCleanup();
  };

  const dispose = (): Promise<void> => {
    if (cleanedUp) return Promise.resolve();
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      if (!exited) {
        killProcessTree(child, "SIGTERM");
        const terminated = await waitForChildExit(child, () => exited, graceMs);
        if (!terminated && !exited && !cleanedUp) {
          killProcessTree(child, "SIGKILL");
          await waitForChildExit(child, () => exited, reapMs);
        }
      }
      if (!cleanedUp) finalizeCleanup();
    })();
    return disposePromise;
  };

  return { dispose, disposeSync };
}

function waitForChromiumWsEndpoint(
  child: ChildProcess,
  executablePath: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  disposeSync: () => void,
): Promise<string> {
  return new Promise<string>((resolveEndpoint, rejectEndpoint) => {
    let stderrBuf = "";
    let settled = false;

    const cleanupListeners = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      disposeSync();
      rejectEndpoint(new Error(message));
    };

    const onAbort = () => {
      fail("Headless Chromium launch aborted.");
    };

    const timer = setTimeout(() => {
      const detail = formatSanitizedStderr(stderrBuf);
      fail(
        `Headless Chromium did not report a CDP endpoint within ${timeoutMs}ms.${detail ? ` Details: ${detail}` : ""}`,
      );
    }, timeoutMs);

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (err) => {
      fail(`Failed to spawn Chromium (${executablePath}): ${err.message}`);
    });
    child.once("exit", (code, sig) => {
      const detail = formatSanitizedStderr(stderrBuf);
      fail(
        `Chromium exited prematurely before CDP ready (code=${code ?? "null"}, signal=${sig ?? "null"}).${detail ? ` Details: ${detail}` : ""}`,
      );
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stderrBuf += chunk.toString("utf8");
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/i.exec(stderrBuf);
      if (match?.[1]) {
        settled = true;
        cleanupListeners();
        resolveEndpoint(match[1]);
      }
    });
  });
}

export async function launchHeadlessChromium(options: LaunchChromiumOptions): Promise<LaunchedChromium> {
  if (options.signal?.aborted) {
    throw new Error("Headless Chromium launch aborted.");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const userDataDir = mkdtempSync(join(tmpdir(), "tea-html-view-"));
  const child = spawn(
    options.executablePath,
    buildChromiumArgs(userDataDir, process.platform, options.deviceScaleFactor, options.windowSize),
    {
    shell: false,
    detached: process.platform !== "win32",
    env: scrubSubprocessEnv(options.env ?? process.env),
    stdio: ["ignore", "ignore", "pipe"],
  });
  const { dispose, disposeSync } = createChromiumDisposers(child, userDataDir);
  const wsEndpoint = await waitForChromiumWsEndpoint(
    child,
    options.executablePath,
    timeoutMs,
    options.signal,
    disposeSync,
  );

  return {
    wsEndpoint,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    userDataDir,
    dispose,
    disposeSync,
  };
}
