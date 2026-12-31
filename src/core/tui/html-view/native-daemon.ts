import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { sanitizeCancelReason, validateSubmitPayload } from "./schema.js";

const DAEMON_READY_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 600;
const MAX_STDERR_CHARS = 1_000;

export interface TeaHtmlWindowOpenParams {
  readonly id: string;
  readonly url: string;
  readonly prefix: string;
  readonly nonce: string;
  readonly title: string;
  readonly width?: number;
  readonly height?: number;
  readonly floating?: boolean;
  readonly frameless?: boolean;
}

export interface TeaHtmlWindowCallbacks {
  readonly onOpened?: () => void;
  readonly onSubmit: (data: unknown, serializedJson: string) => void;
  readonly onCancel: (reason?: string) => void;
  readonly onClosed: () => void;
  readonly onStatus?: (message: string) => void;
  readonly onFatalError: (message: string) => void;
}

export interface TeaHtmlNativeDaemonDeps {
  readonly spawnProcess?: typeof spawn;
}

export interface TeaHtmlNativeDaemonOptions {
  readonly executablePath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly deps?: TeaHtmlNativeDaemonDeps;
}

interface DaemonHostEvent {
  readonly type?: string;
  readonly id?: string;
  readonly data?: unknown;
  readonly serialized_json?: string;
  readonly reason?: unknown;
  readonly message?: unknown;
}

function formatSanitizedStderr(raw: string): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  const inline = sanitizeTerminalInlineText(redacted).trim();
  if (!inline) return "";
  return inline.length > MAX_STDERR_CHARS ? `${inline.slice(0, MAX_STDERR_CHARS - 1)}…` : inline;
}

function writeJsonLine(child: ChildProcess, payload: Record<string, unknown>): boolean {
  if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
  try {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Manages a single session-scoped `tea-html daemon` subprocess over private stdin/stdout JSONL pipes.
 * Automatically tears down on `dispose()` / `disposeSync()` / parent process exit, and cleanly
 * respawns on the next window open if the helper exited unexpectedly while idle.
 */
export class TeaHtmlNativeDaemon {
  private readonly executablePath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnFn: typeof spawn;

  private child: ChildProcess | null = null;
  private readyPromise: Promise<void> | null = null;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private stdoutDecoder = new StringDecoder("utf8");
  private stderrDecoder = new StringDecoder("utf8");
  private disposed = false;
  private activeWindow: { readonly id: string; readonly callbacks: TeaHtmlWindowCallbacks } | null = null;
  private readyWaiter: { readonly resolve: () => void; readonly reject: (err: Error) => void } | null = null;
  private readonly onProcessExit: () => void;

  constructor(options: TeaHtmlNativeDaemonOptions) {
    this.executablePath = options.executablePath;
    this.env = options.env ?? process.env;
    this.spawnFn = options.deps?.spawnProcess ?? spawn;
    this.onProcessExit = () => this.disposeSync();
    process.once("exit", this.onProcessExit);
  }

  async openWindow(
    params: TeaHtmlWindowOpenParams,
    callbacks: TeaHtmlWindowCallbacks,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed) throw new Error("tea-html daemon has been disposed.");
    if (signal?.aborted) throw new Error("HTML view session aborted before window open.");

    await this.ensureReady(signal);
    if (this.disposed || signal?.aborted) {
      throw new Error("HTML view session aborted during startup.");
    }
    const proc = this.child;
    if (!proc) throw new Error("tea-html daemon is not running.");

    this.stderrBuffer = "";
    this.activeWindow = { id: params.id, callbacks };
    const sent = writeJsonLine(proc, {
      cmd: "open",
      id: params.id,
      url: params.url,
      prefix: params.prefix,
      nonce: params.nonce,
      title: params.title,
      ...(params.width ? { width: params.width } : {}),
      ...(params.height ? { height: params.height } : {}),
      ...(params.floating ? { floating: true } : {}),
      ...(params.frameless ? { frameless: true } : {}),
    });
    if (!sent) {
      this.activeWindow = null;
      throw new Error("Failed to send open command to tea-html daemon.");
    }
  }

  reloadWindow(id: string): void {
    if (!this.child || this.activeWindow?.id !== id) return;
    writeJsonLine(this.child, { cmd: "reload", id });
  }

  closeWindow(id: string): void {
    if (this.activeWindow?.id === id) {
      this.activeWindow = null;
    }
    if (!this.child) return;
    writeJsonLine(this.child, { cmd: "close", id });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    process.removeListener("exit", this.onProcessExit);
    this.activeWindow = null;
    const proc = this.child;
    this.child = null;
    this.readyPromise = null;
    this.failReadyWaiter(new Error("tea-html daemon disposed."));
    if (!proc) return;

    writeJsonLine(proc, { cmd: "quit" });
    try {
      proc.stdin?.end();
    } catch (err) {
      void err;
    }
    await waitForExitOrKill(proc, KILL_GRACE_MS);
  }

  disposeSync(): void {
    if (this.disposed) return;
    this.disposed = true;
    process.removeListener("exit", this.onProcessExit);
    this.activeWindow = null;
    const proc = this.child;
    this.child = null;
    this.readyPromise = null;
    this.failReadyWaiter(new Error("tea-html daemon disposed."));
    if (!proc) return;
    destroyChildStreams(proc);
    try {
      proc.kill("SIGKILL");
    } catch (err) {
      void err;
    }
  }

  private ensureReady(signal?: AbortSignal): Promise<void> {
    if (this.child && this.readyPromise) return this.readyPromise;
    if (signal?.aborted) return Promise.reject(new Error("HTML view session aborted before daemon start."));

    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.stdoutDecoder = new StringDecoder("utf8");
    this.stderrDecoder = new StringDecoder("utf8");
    const proc = this.spawnFn(this.executablePath, ["daemon"], {
      shell: false,
      env: scrubSubprocessEnv(this.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Ignore async EPIPE errors when the helper exits before stdin writes flush.
    proc.stdin?.on("error", () => {});
    this.child = proc;

    this.readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        const detail = formatSanitizedStderr(this.stderrBuffer);
        this.killBrokenChild(proc);
        this.failReadyWaiter(
          new Error(
            `tea-html daemon did not become ready within ${DAEMON_READY_TIMEOUT_MS}ms.${detail ? ` Details: ${detail}` : ""}`,
          ),
        );
      }, DAEMON_READY_TIMEOUT_MS);
      timer.unref?.();

      const onAbort = () => {
        this.killBrokenChild(proc);
        this.failReadyWaiter(new Error("HTML view session aborted during daemon startup."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.readyWaiter = {
        resolve: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.readyWaiter = null;
          resolveReady();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.readyWaiter = null;
          rejectReady(err);
        },
      };

      proc.stdout?.on("data", (chunk: Buffer) => this.handleStdoutChunk(proc, chunk));
      proc.stderr?.on("data", (chunk: Buffer) => {
        if (this.child !== proc) return;
        if (this.stderrBuffer.length < MAX_STDERR_CHARS * 4) {
          this.stderrBuffer += this.stderrDecoder.write(chunk);
        }
      });
      proc.once("error", (err) => this.handleProcessExit(proc, `Failed to spawn tea-html: ${err.message}`));
      proc.once("exit", (code, sig) => {
        if (this.child !== proc) return;
        const tailErr = this.stderrDecoder.end();
        if (tailErr && this.stderrBuffer.length < MAX_STDERR_CHARS * 4) {
          this.stderrBuffer += tailErr;
        }
        const detail = formatSanitizedStderr(this.stderrBuffer);
        const reason = `tea-html daemon exited (code=${code ?? "null"}, signal=${sig ?? "null"}).${detail ? ` Details: ${detail}` : ""}`;
        this.handleProcessExit(proc, reason);
      });
    });

    return this.readyPromise;
  }

  private handleStdoutChunk(proc: ChildProcess, chunk: Buffer): void {
    if (this.child !== proc) return;
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    let nl = this.stdoutBuffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.stdoutBuffer.slice(0, nl).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (line) this.handleJsonLine(line);
      nl = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleJsonLine(line: string): void {
    let event: DaemonHostEvent;
    try {
      event = JSON.parse(line) as DaemonHostEvent;
    } catch {
      return;
    }
    if (event.type === "ready") {
      this.readyWaiter?.resolve();
      return;
    }
    const active = this.activeWindow;
    if (!active) return;
    if (event.id && event.id !== active.id) return;
    this.dispatchActiveEvent(active.callbacks, event);
  }

  private dispatchActiveEvent(cb: TeaHtmlWindowCallbacks, event: DaemonHostEvent): void {
    switch (event.type) {
      case "opened":
        cb.onOpened?.();
        return;
      case "status":
        if (typeof event.message === "string" && event.message.trim()) {
          cb.onStatus?.(sanitizeTerminalInlineText(event.message));
        }
        return;
      case "submit": {
        const validated = validateSubmitPayload(event.data);
        this.activeWindow = null;
        if (!validated.ok) {
          // The native helper already settled and closed the popup window on submit.
          cb.onFatalError(validated.error);
          return;
        }
        cb.onSubmit(validated.data, validated.serializedJson);
        return;
      }
      case "cancel": {
        this.activeWindow = null;
        const reason = sanitizeCancelReason(event.reason);
        cb.onCancel(reason);
        return;
      }
      case "closed":
        this.activeWindow = null;
        cb.onClosed();
        return;
      case "error": {
        this.activeWindow = null;
        const msg =
          typeof event.message === "string" && event.message.trim()
            ? sanitizeTerminalInlineText(event.message)
            : "Native HTML window reported an error.";
        cb.onFatalError(msg);
        return;
      }
      default:
        return;
    }
  }

  private handleProcessExit(proc: ChildProcess, reason: string): void {
    if (this.child !== proc) return;
    this.child = null;
    this.readyPromise = null;
    this.failReadyWaiter(new Error(reason));
    const active = this.activeWindow;
    this.activeWindow = null;
    if (active && !this.disposed) {
      active.callbacks.onFatalError(reason);
    }
  }

  private failReadyWaiter(err: Error): void {
    const waiter = this.readyWaiter;
    this.readyWaiter = null;
    waiter?.reject(err);
  }

  private killBrokenChild(proc: ChildProcess): void {
    if (this.child === proc) {
      this.child = null;
      this.readyPromise = null;
    }
    destroyChildStreams(proc);
    try {
      proc.kill("SIGKILL");
    } catch (err) {
      void err;
    }
  }
}

function destroyChildStreams(proc: ChildProcess): void {
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
    try {
      stream?.destroy();
    } catch (err) {
      void err;
    }
  }
}

function waitForExitOrKill(proc: ChildProcess, graceMs: number): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise<void>((done) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch (err) {
        void err;
      }
      done();
    }, graceMs);
    timer.unref?.();
    proc.once("exit", () => {
      clearTimeout(timer);
      done();
    });
  });
}
