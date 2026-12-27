import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { resolveBundledToolBinary } from "../bundled-tools.js";
import { resolveTeaMcpChildEnv } from "./session-key.js";

export interface McpToolSchemaItem {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations?: {
    readonly title?: string;
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

export interface McpCallToolWireResult {
  readonly content?: ReadonlyArray<Record<string, unknown>>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface McpResourceItem {
  readonly uri: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceTemplateItem {
  readonly uriTemplate: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpReadResourceResult {
  readonly contents: ReadonlyArray<{
    readonly uri: string;
    readonly mimeType?: string;
    readonly text?: string;
    readonly blob?: string;
  }>;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly cleanupAbort?: () => void;
}

export type McpNotificationListener = (method: string, params: unknown) => void;

/**
 * Lightweight zero-dependency MCP stdio JSON-RPC 2.0 client that attaches to a
 * live detached `tea-mcp` bridge via `tea-mcp session attach <name> --stdio`.
 * Closing this client closes stdin cleanly so the attach process exits 0 while
 * leaving the shared detached bridge running in the background.
 */
export class TeaMcpStdioClient {
  private readonly teaHome: string;
  private readonly sessionName: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private stdoutBuf = "";
  private stderrTail = "";
  private closed = false;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly notificationListeners = new Set<McpNotificationListener>();
  private readonly closeListeners = new Set<() => void>();

  constructor(options: {
    readonly teaHome: string;
    readonly sessionName: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly defaultTimeoutMs?: number;
  }) {
    this.teaHome = options.teaHome;
    this.sessionName = options.sessionName;
    this.env = resolveTeaMcpChildEnv(options.teaHome, options.env);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  }

  get isConnected(): boolean {
    return this.child !== null && !this.closed && this.child.exitCode === null;
  }

  onNotification(listener: McpNotificationListener): () => void {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  async start(signal?: AbortSignal): Promise<{
    readonly protocolVersion?: string;
    readonly instructions?: string;
    readonly capabilities?: Record<string, unknown>;
  }> {
    if (signal?.aborted) throw new Error("MCP attach aborted before start.");
    const resolved = resolveBundledToolBinary("tea-mcp", this.env);
    if (!resolved) throw new Error("Bundled tea-mcp binary is unavailable.");
    const child = spawn(
      resolved.command,
      [...resolved.prefixArgs, "session", "attach", this.sessionName, "--stdio"],
      { env: this.env, shell: false, stdio: ["pipe", "pipe", "pipe"] },
    );
    child.stdin.on("error", () => {});
    this.child = child;
    this.closed = false;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdoutChunk(chunk));
    child.stderr.on("data", (chunk: string) => {
      // Redact secrets BEFORE slicing tail so partial tokens are never preserved.
      const redacted = redactHighConfidenceSecrets(`${this.stderrTail}${chunk}`).text;
      this.stderrTail = redacted.slice(-2000);
    });
    child.on("error", (err) => {
      this.failAllPending(new Error(redactHighConfidenceSecrets(err.message).text));
    });
    child.on("close", (code) => {
      this.child = null;
      const safeTail = redactHighConfidenceSecrets(this.stderrTail.trim()).text;
      const reason = this.closed
        ? "MCP attach client closed."
        : `tea-mcp attach exited (${code ?? "signal"})${safeTail ? `: ${safeTail}` : ""}`;
      this.failAllPending(new Error(reason));
      for (const listener of this.closeListeners) listener();
    });

    try {
      const init = (await this.request(
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "tea", version: "0.16.0" },
        },
        { signal, timeoutMs: Math.min(this.defaultTimeoutMs, 15_000) },
      )) as { protocolVersion?: string; instructions?: string; capabilities?: Record<string, unknown> };
      this.notify("notifications/initialized", {});
      return init;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async listTools(signal?: AbortSignal): Promise<McpToolSchemaItem[]> {
    const res = (await this.request("tools/list", {}, { signal })) as { tools?: McpToolSchemaItem[] };
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<McpCallToolWireResult> {
    return (await this.request("tools/call", { name, arguments: args }, options)) as McpCallToolWireResult;
  }

  async listResources(signal?: AbortSignal): Promise<McpResourceItem[]> {
    const res = (await this.request("resources/list", {}, { signal })) as { resources?: McpResourceItem[] };
    return Array.isArray(res?.resources) ? res.resources : [];
  }

  async listResourceTemplates(signal?: AbortSignal): Promise<McpResourceTemplateItem[]> {
    const res = (await this.request("resources/templates/list", {}, { signal })) as {
      resourceTemplates?: McpResourceTemplateItem[];
    };
    return Array.isArray(res?.resourceTemplates) ? res.resourceTemplates : [];
  }

  async readResource(
    uri: string,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<McpReadResourceResult> {
    return (await this.request("resources/read", { uri }, options)) as McpReadResourceResult;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAllPending(new Error("MCP attach client closed."));
    const child = this.child;
    if (!child) return;
    this.child = null;
    await new Promise<void>((resolvePromise) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolvePromise();
      };
      const killTimer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch (err) { void err; }
        finish();
      }, 2_000);
      killTimer.unref?.();
      child.once("close", finish);
      try { child.stdin.end(); } catch (err) { void err; finish(); }
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.child || this.closed) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    try { this.child.stdin.write(`${payload}\n`); } catch (err) { void err; }
  }

  private request(
    method: string,
    params: unknown,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<unknown> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`MCP session "${this.sessionName}" is not attached.`));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new Error("MCP request aborted."));
    }
    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise((resolvePromise, rejectPromise) => {
      const cleanup = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanupAbort?.();
      };
      const timer = setTimeout(() => {
        cleanup();
        rejectPromise(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (options?.signal) {
        const onAbort = () => {
          cleanup();
          rejectPromise(new Error(`MCP request "${method}" aborted.`));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, cleanupAbort });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      try {
        this.child!.stdin.write(`${payload}\n`);
      } catch (err) {
        cleanup();
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuf += chunk;
    let nl = this.stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line) this.dispatchJsonRpcLine(line);
      nl = this.stdoutBuf.indexOf("\n");
    }
  }

  private dispatchJsonRpcLine(line: string): void {
    let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: string; code?: number } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      if (msg.error) {
        entry.reject(new Error(msg.error.message || `MCP error (${msg.error.code ?? -1})`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string") {
      for (const listener of this.notificationListeners) {
        listener(msg.method, msg.params);
      }
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }
}
