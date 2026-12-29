import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerHcBridgeExtension } from "../../src/extensions/session/hc-bridge/index.js";
import {
  TEA_INTERACTION_CANCEL_EVENT,
  TEA_INTERACTION_REQUEST_EVENT,
  registerInteractionBridgeExtension,
} from "../../src/extensions/session/interaction-bridge.js";
import { TEA_TURN_SETTLED_EVENT } from "../../src/extensions/session/turn-origin.js";

const SYNTHETIC_GH_TOKEN_PART1 = ["ghp_", "1234567890", "12345678"].join("");
const SYNTHETIC_GH_TOKEN_PART2 = ["9012345678", "901234567890"].join("");
const SYNTHETIC_GH_TOKEN = `${SYNTHETIC_GH_TOKEN_PART1}${SYNTHETIC_GH_TOKEN_PART2}`;
const SYNTHETIC_TRUNCATED_PEM = [
  ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
  "MIIEpAIBAAKCAQEA1234567890abcdef",
  "MIIEpAIBAAKCAQEAabcdef1234567890",
].join("\n");

const cleanupFns: Array<() => Promise<void> | void> = [];

function makeShortTempDir(): string {
  // Keep path short under /tmp to stay well below macOS 104-byte Unix socket limit.
  const dir = mkdtempSync("/tmp/hb-");
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn) await fn();
  }
});

interface MockBridgeServer {
  readonly socketPath: string;
  readonly received: Array<Record<string, unknown>>;
  readonly connections: Socket[];
  waitForMessage(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  sendToLatest(payload: Record<string, unknown>): void;
  dropClients(): void;
  close(): Promise<void>;
}

async function startMockBridgeServer(socketPath: string): Promise<MockBridgeServer> {
  const received: Array<Record<string, unknown>> = [];
  const connections: Socket[] = [];
  const waiters: Array<{ predicate: (msg: Record<string, unknown>) => boolean; resolve: (msg: Record<string, unknown>) => void }> = [];

  const server: Server = createServer((socket) => {
    connections.push(socket);
    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        received.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.predicate(parsed)) {
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      }
    });
    socket.on("close", () => {
      const idx = connections.indexOf(socket);
      if (idx >= 0) connections.splice(idx, 1);
    });
    socket.on("error", () => {});
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const sock of [...connections]) sock.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanupFns.push(close);

  return {
    socketPath,
    received,
    connections,
    waitForMessage(predicate, timeoutMs = 2_000) {
      const existing = received.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for bridge message. Received: ${JSON.stringify(received)}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
      });
    },
    sendToLatest(payload) {
      const sock = connections.at(-1);
      if (!sock) throw new Error("No connected hc-bridge client");
      sock.write(`${JSON.stringify(payload)}\n`);
    },
    dropClients() {
      for (const sock of [...connections]) sock.destroy();
    },
    close,
  };
}

interface StubModelItem {
  provider: string;
  id: string;
  name: string;
  api: string;
  reasoning: boolean;
}

/**
 * ES class prototype-method mock for Pi's ModelRegistry so detached/unbound method calls
 * throw TypeError at runtime just like real Pi ModelRegistry (REVIEW.md Pitfall #15).
 */
class StubModelRegistry {
  private readonly runtime: { readonly models: StubModelItem[] };

  constructor(models: StubModelItem[]) {
    this.runtime = { models };
  }

  getAvailable(): StubModelItem[] {
    return this.runtime.models;
  }
}

class StubSessionManager {
  private readonly state: {
    sessionId: string;
    sessionFile?: string;
    sessionName?: string;
    leafId: string | null;
  };

  constructor(init: { sessionId: string; sessionFile?: string; sessionName?: string; leafId?: string | null }) {
    this.state = {
      sessionId: init.sessionId,
      sessionFile: init.sessionFile,
      sessionName: init.sessionName,
      leafId: init.leafId ?? null,
    };
  }

  setLeafId(leafId: string | null): void {
    this.state.leafId = leafId;
  }

  setSessionName(name: string | undefined): void {
    this.state.sessionName = name;
  }

  getSessionId(): string {
    return this.state.sessionId;
  }

  getSessionFile(): string | undefined {
    return this.state.sessionFile;
  }

  getSessionName(): string | undefined {
    return this.state.sessionName;
  }

  getLeafId(): string | null {
    return this.state.leafId;
  }

  getBranch(): unknown[] {
    return [];
  }

  getEntries(): unknown[] {
    return [];
  }
}

interface MockPiHarness {
  pi: ExtensionAPI;
  bus: {
    emit(channel: string, data: unknown): void;
    on(channel: string, handler: (data: unknown) => void): () => void;
    listenerCount(channel: string): number;
  };
  handlerCount(): number;
  sentUserMessages: Array<{ content: unknown; options?: unknown }>;
  setModelCalls: Array<StubModelItem>;
  setModelImpl: (model: StubModelItem) => Promise<boolean>;
  thinkingLevel: string;
  setThinkingCalls: string[];
  fire(eventName: string, event: unknown, ctx?: ExtensionContext): Promise<void>;
  makeCtx(opts?: {
    cwd?: string;
    hasUI?: boolean;
    mode?: string;
    sessionId?: string;
    sessionFile?: string;
    sessionName?: string;
    leafId?: string | null;
    model?: StubModelItem;
    models?: StubModelItem[];
    onAbort?: () => void;
  }): { ctx: ExtensionContext; sessionManager: StubSessionManager; abortCalls: () => number };
}

function createMockPiHarness(): MockPiHarness {
  const busListeners = new Map<string, Set<(data: unknown) => void>>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  const setModelCalls: Array<StubModelItem> = [];
  const setThinkingCalls: string[] = [];

  const harness: MockPiHarness = {
    pi: null as unknown as ExtensionAPI,
    bus: {
      emit(channel, data) {
        for (const fn of [...(busListeners.get(channel) ?? [])]) fn(data);
      },
      on(channel, handler) {
        let set = busListeners.get(channel);
        if (!set) {
          set = new Set();
          busListeners.set(channel, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
      listenerCount(channel) {
        return busListeners.get(channel)?.size ?? 0;
      },
    },
    handlerCount() {
      let total = 0;
      for (const list of handlers.values()) total += list.length;
      return total;
    },
    sentUserMessages,
    setModelCalls,
    setModelImpl: async () => true,
    thinkingLevel: "medium",
    setThinkingCalls,
    async fire(eventName, event, ctx) {
      const targetCtx = ctx ?? harness.makeCtx().ctx;
      for (const fn of [...(handlers.get(eventName) ?? [])]) {
        await fn(event, targetCtx);
      }
    },
    makeCtx(opts = {}) {
      const sessionManager = new StubSessionManager({
        sessionId: opts.sessionId ?? "sess-1",
        sessionFile: opts.sessionFile ?? "/tmp/sess-1.jsonl",
        sessionName: opts.sessionName,
        leafId: opts.leafId === undefined ? "leaf-1" : opts.leafId,
      });
      const modelRegistry = new StubModelRegistry(
        opts.models ?? [
          { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", api: "anthropic-messages", reasoning: true },
          { provider: "openai", id: "gpt-4o", name: "GPT-4o", api: "openai-responses", reasoning: false },
        ],
      );
      let abortCount = 0;
      const ctxObj = {
        cwd: opts.cwd ?? "/tmp/workspace",
        hasUI: opts.hasUI ?? false,
        mode: opts.mode ?? "print",
        model: opts.model ?? { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", api: "anthropic-messages", reasoning: true },
        sessionManager,
        modelRegistry,
        isIdle: () => true,
        hasPendingMessages: () => false,
        abort() {
          // Verify receiver binding (this === ctxObj).
          if (this !== ctxObj) throw new TypeError("Unbound ctx.abort()");
          abortCount += 1;
          opts.onAbort?.();
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
        },
      } as unknown as ExtensionContext;
      return { ctx: ctxObj, sessionManager, abortCalls: () => abortCount };
    },
  };

  harness.pi = {
    events: {
      emit: (channel: string, data: unknown) => harness.bus.emit(channel, data),
      on: (channel: string, handler: (data: unknown) => void) => harness.bus.on(channel, handler),
    },
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event);
        if (!cur) return;
        const idx = cur.indexOf(handler);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    sendUserMessage(content: unknown, options?: unknown) {
      sentUserMessages.push({ content, options });
    },
    getThinkingLevel() {
      return harness.thinkingLevel;
    },
    setThinkingLevel(level: string) {
      harness.thinkingLevel = level;
      setThinkingCalls.push(level);
    },
    async setModel(model: StubModelItem) {
      setModelCalls.push(model);
      return await harness.setModelImpl(model);
    },
    getSessionName() {
      return undefined;
    },
  } as unknown as ExtensionAPI;

  return harness;
}

describe("hc-bridge extension", () => {
  it("stays completely dormant with zero listeners or timers when HC_TERMINAL_ID and TEA_HC_BRIDGE_SOCK are absent", () => {
    const prevTerm = process.env.HC_TERMINAL_ID;
    const prevSock = process.env.TEA_HC_BRIDGE_SOCK;
    process.env.HC_TERMINAL_ID = "host-term-should-not-leak";
    process.env.TEA_HC_BRIDGE_SOCK = "/tmp/should-not-connect.sock";
    try {
      const h = createMockPiHarness();
      registerHcBridgeExtension(h.pi, {});
      expect(h.handlerCount()).toBe(0);
      expect(h.bus.listenerCount(TEA_INTERACTION_REQUEST_EVENT)).toBe(0);
      expect(h.bus.listenerCount(TEA_INTERACTION_CANCEL_EVENT)).toBe(0);
      expect(h.bus.listenerCount(TEA_TURN_SETTLED_EVENT)).toBe(0);
    } finally {
      if (prevTerm === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevTerm;
      if (prevSock === undefined) delete process.env.TEA_HC_BRIDGE_SOCK;
      else process.env.TEA_HC_BRIDGE_SOCK = prevSock;
    }
  });

  it("skips connection in non-TUI mode when only HC_TERMINAL_ID is set, and connects via XDG_STATE_HOME/HOME in TUI mode", async () => {
    const dir = makeShortTempDir();
    const sockDir = join(dir, "tea-hc");
    mkdirSync(sockDir, { recursive: true });
    const server = await startMockBridgeServer(join(sockDir, "bridge.sock"));

    // 1. Non-TUI child process inheriting HC_TERMINAL_ID MUST NOT connect or hijack parent terminal!
    const nonTui = createMockPiHarness();
    const nonTuiBridge = registerInteractionBridgeExtension(nonTui.pi);
    registerHcBridgeExtension(nonTui.pi, { HC_TERMINAL_ID: "term-parent", XDG_STATE_HOME: dir }, { reconnectMinMs: 20, reconnectMaxMs: 50 });
    const { ctx: printCtx } = nonTui.makeCtx({ hasUI: false, mode: "print" });
    await nonTui.fire("session_start", { type: "session_start", reason: "startup" }, printCtx);
    await new Promise((r) => setTimeout(r, 60));
    expect(server.received).toHaveLength(0);

    const unclaimed = await nonTuiBridge.requestConfirm({
      category: "git-write-auth",
      title: "Confirm",
      message: "Push?",
      canUseTui: false,
      runTui: vi.fn(async () => false),
    });
    expect(unclaimed).toEqual({ source: "unclaimed" });
    await nonTui.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, printCtx);

    // 2. Interactive TUI mode with HC_TERMINAL_ID connects to $XDG_STATE_HOME/tea-hc/bridge.sock.
    const tui = createMockPiHarness();
    registerHcBridgeExtension(tui.pi, { HC_TERMINAL_ID: "term-parent", XDG_STATE_HOME: dir }, { reconnectMinMs: 20, reconnectMaxMs: 50, pid: 4321 });
    const { ctx: tuiCtx } = tui.makeCtx({ hasUI: true, mode: "tui", sessionId: "tui-sess", leafId: "leaf-tui" });
    await tui.fire("session_start", { type: "session_start", reason: "startup" }, tuiCtx);
    const hello = await server.waitForMessage((m) => m.type === "hello");
    expect(hello).toMatchObject({
      type: "hello",
      protocol: 1,
      hcTerminalId: "term-parent",
      pid: 4321,
      sessionId: "tui-sess",
      leafId: "leaf-tui",
      status: "idle",
      pendingInteractions: [],
    });
    await tui.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, tuiCtx);

    // 3. Fallback to $HOME/.local/state/tea-hc/bridge.sock when XDG_STATE_HOME is unset.
    const homeDir = makeShortTempDir();
    const fallbackSockDir = join(homeDir, ".local", "state", "tea-hc");
    mkdirSync(fallbackSockDir, { recursive: true });
    const fallbackServer = await startMockBridgeServer(join(fallbackSockDir, "bridge.sock"));
    const tuiHome = createMockPiHarness();
    registerHcBridgeExtension(tuiHome.pi, { HC_TERMINAL_ID: "term-home", HOME: homeDir }, { reconnectMinMs: 20, reconnectMaxMs: 50 });
    const { ctx: homeCtx } = tuiHome.makeCtx({ hasUI: true, mode: "tui", sessionId: "home-sess" });
    await tuiHome.fire("session_start", { type: "session_start", reason: "startup" }, homeCtx);
    const homeHello = await fallbackServer.waitForMessage((m) => m.type === "hello");
    expect(homeHello.hcTerminalId).toBe("term-home");
    await tuiHome.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, homeCtx);
  });

  it("sends hello, session_meta updates with leafId, filters thinking deltas, redacts split secrets and boundary-straddling PEM before truncation", async () => {
    const dir = makeShortTempDir();
    const server = await startMockBridgeServer(join(dir, "b.sock"));
    const h = createMockPiHarness();
    registerInteractionBridgeExtension(h.pi);
    registerHcBridgeExtension(
      h.pi,
      { TEA_HC_BRIDGE_SOCK: server.socketPath, HC_TERMINAL_ID: "term-explicit" },
      { reconnectMinMs: 20, reconnectMaxMs: 50, streamThrottleMs: 30, pid: 9999 },
    );

    const { ctx, sessionManager } = h.makeCtx({
      cwd: "/tmp/repo-a",
      hasUI: false,
      mode: "print",
      sessionId: "sess-a",
      sessionFile: "/tmp/sess-a.jsonl",
      sessionName: "Initial Name",
      leafId: "leaf-1",
    });

    await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const hello = await server.waitForMessage((m) => m.type === "hello");
    expect(hello).toMatchObject({
      type: "hello",
      protocol: 1,
      hcTerminalId: "term-explicit",
      pid: 9999,
      cwd: "/tmp/repo-a",
      sessionId: "sess-a",
      sessionFile: "/tmp/sess-a.jsonl",
      sessionName: "Initial Name",
      leafId: "leaf-1",
      model: { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
      thinkingLevel: "medium",
      status: "idle",
      pendingInteractions: [],
    });

    // session_tree updates leafId via session_meta.
    sessionManager.setLeafId("leaf-2");
    await h.fire("session_tree", { type: "session_tree", newLeafId: "leaf-2", oldLeafId: "leaf-1" }, ctx);
    const treeMeta = await server.waitForMessage((m) => m.type === "session_meta" && m.leafId === "leaf-2");
    expect(treeMeta.sessionId).toBe("sess-a");

    // session_info_changed, model_select, thinking_level_select push session_meta.
    sessionManager.setSessionName("Renamed Session");
    await h.fire("session_info_changed", { type: "session_info_changed", name: "Renamed Session" }, ctx);
    await server.waitForMessage((m) => m.type === "session_meta" && m.sessionName === "Renamed Session");

    const nextModel = { provider: "openai", id: "gpt-4o", name: "GPT-4o", api: "openai-responses", reasoning: false };
    (ctx as { model: unknown }).model = nextModel;
    await h.fire("model_select", { type: "model_select", model: nextModel, previousModel: undefined, source: "set" }, ctx);
    await server.waitForMessage(
      (m) => m.type === "session_meta" && (m.model as { id?: string } | undefined)?.id === "gpt-4o",
    );

    h.thinkingLevel = "high";
    await h.fire("thinking_level_select", { type: "thinking_level_select", level: "high", previousLevel: "medium" }, ctx);
    await server.waitForMessage((m) => m.type === "session_meta" && m.thinkingLevel === "high");

    // Agent run + streaming: thinking_* MUST NEVER be emitted; split secret across text_delta MUST be redacted!
    await h.fire("agent_start", { type: "agent_start" }, ctx);
    await server.waitForMessage((m) => m.type === "agent_state" && m.status === "running");

    const msgBase = { role: "assistant", responseId: "resp-1", timestamp: 1000 };
    await h.fire("message_start", { type: "message_start", message: msgBase }, ctx);
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msgBase,
        assistantMessageEvent: {
          type: "thinking_start",
          contentIndex: 0,
          partial: { ...msgBase, content: [{ type: "thinking", thinking: "" }] },
        },
      },
      ctx,
    );
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msgBase,
        assistantMessageEvent: {
          type: "thinking_delta",
          contentIndex: 0,
          delta: "PRIVATE_THOUGHT_CHAIN",
          partial: { ...msgBase, content: [{ type: "thinking", thinking: "PRIVATE_THOUGHT_CHAIN" }] },
        },
      },
      ctx,
    );
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msgBase,
        assistantMessageEvent: {
          type: "thinking_end",
          contentIndex: 0,
          content: "PRIVATE_THOUGHT_CHAIN",
          partial: { ...msgBase, content: [{ type: "thinking", thinking: "PRIVATE_THOUGHT_CHAIN" }] },
        },
      },
      ctx,
    );

    // Stream text split across two text_delta events that form a GitHub token, then text_end.
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msgBase,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 1,
          delta: `Token: ${SYNTHETIC_GH_TOKEN_PART1}`,
          partial: {
            ...msgBase,
            content: [
              { type: "thinking", thinking: "PRIVATE_THOUGHT_CHAIN" },
              { type: "text", text: `Token: ${SYNTHETIC_GH_TOKEN_PART1}` },
            ],
          },
        },
      },
      ctx,
    );
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msgBase,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 1,
          delta: SYNTHETIC_GH_TOKEN_PART2,
          partial: {
            ...msgBase,
            content: [
              { type: "thinking", thinking: "PRIVATE_THOUGHT_CHAIN" },
              { type: "text", text: `Token: ${SYNTHETIC_GH_TOKEN}` },
            ],
          },
        },
      },
      ctx,
    );
    // Allow trailing-edge throttle window (30ms) to flush an intermediate done: false redacted block.
    const intermediateBlock = await server.waitForMessage(
      (m) => m.type === "message_block_update" && m.done === false,
    );
    expect(intermediateBlock).toMatchObject({
      type: "message_block_update",
      messageId: "resp-1",
      blockIndex: 1,
      text: "Token: [REDACTED:secret/github-token]",
      done: false,
    });
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msgBase,
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 1,
          content: `Token: ${SYNTHETIC_GH_TOKEN}`,
          partial: {
            ...msgBase,
            content: [
              { type: "thinking", thinking: "PRIVATE_THOUGHT_CHAIN" },
              { type: "text", text: `Token: ${SYNTHETIC_GH_TOKEN}` },
            ],
          },
        },
      },
      ctx,
    );

    const finalBlock = await server.waitForMessage(
      (m) => m.type === "message_block_update" && m.done === true,
    );
    expect(finalBlock).toMatchObject({
      type: "message_block_update",
      messageId: "resp-1",
      blockIndex: 1,
      text: "Token: [REDACTED:secret/github-token]",
      done: true,
    });
    const allWireJson = JSON.stringify(server.received);
    expect(allWireJson).not.toContain("PRIVATE_THOUGHT_CHAIN");
    expect(allWireJson).not.toContain(SYNTHETIC_GH_TOKEN_PART1);

    // Tool events: secret straddling truncation boundary (e.g. char 495) MUST be redacted BEFORE truncation!
    const boundaryPrefix = "x".repeat(495);
    await h.fire(
      "tool_execution_start",
      { type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: `${boundaryPrefix} ${SYNTHETIC_GH_TOKEN}` } },
      ctx,
    );
    const toolStart = await server.waitForMessage((m) => m.type === "tool_event" && m.phase === "start");
    expect(String(toolStart.summary)).not.toContain("ghp_12345");

    await h.fire(
      "tool_execution_update",
      {
        type: "tool_execution_update",
        toolCallId: "tc-1",
        toolName: "bash",
        args: { command: "echo hi" },
        partialResult: { content: [{ type: "text", text: `partial ${SYNTHETIC_GH_TOKEN}` }] },
      },
      ctx,
    );
    const toolUpdate = await server.waitForMessage((m) => m.type === "tool_event" && m.phase === "update");
    expect(toolUpdate.summary).toBe("partial [REDACTED:secret/github-token]");

    await h.fire(
      "tool_execution_end",
      {
        type: "tool_execution_end",
        toolCallId: "tc-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: `${boundaryPrefix}\n${SYNTHETIC_TRUNCATED_PEM}` }] },
        isError: true,
      },
      ctx,
    );
    const toolEnd = await server.waitForMessage((m) => m.type === "tool_event" && m.phase === "end");
    expect(toolEnd.isError).toBe(true);
    expect(String(toolEnd.summary)).not.toContain("MIIEpAIBAAKCAQEA");
    expect(String(toolEnd.summary)).not.toContain("BEGIN RSA PRIVATE KEY");

    // turn_settled via tea:turn-settled carries leafId and redacts boundary-straddling PEM in error BEFORE truncation.
    sessionManager.setLeafId("leaf-3");
    h.bus.emit(TEA_TURN_SETTLED_EVENT, {
      aborted: false,
      text: `Done ${SYNTHETIC_GH_TOKEN}`,
      hasAssistantReply: true,
      error: `${"e".repeat(1980)}\n${SYNTHETIC_TRUNCATED_PEM}`,
    });
    const settledMsg = await server.waitForMessage((m) => m.type === "turn_settled");
    expect(settledMsg).toMatchObject({
      type: "turn_settled",
      aborted: false,
      text: "Done [REDACTED:secret/github-token]",
      hasAssistantReply: true,
      leafId: "leaf-3",
    });
    expect(String(settledMsg.error)).not.toContain("MIIEpAIBAAKCAQEA");
    await server.waitForMessage((m) => m.type === "session_meta" && m.leafId === "leaf-3");
    await server.waitForMessage((m) => m.type === "agent_state" && m.status === "idle");

    await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("handles interaction claim race, non-TUI disconnect declined anti-deadlock, and TUI reconnect pending re-push", async () => {
    const dir = makeShortTempDir();
    const sockPath = join(dir, "race.sock");

    // 1. Disconnected bridge MUST NOT claim interactions (immediate fallback).
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerHcBridgeExtension(h.pi, { TEA_HC_BRIDGE_SOCK: sockPath }, { reconnectMinMs: 25, reconnectMaxMs: 60 });
    const { ctx: nonTuiCtx } = h.makeCtx({ hasUI: false, mode: "print" });
    await h.fire("session_start", { type: "session_start", reason: "startup" }, nonTuiCtx);

    const beforeServer = await bridge.requestConfirm({
      category: "git-write-auth",
      title: "Confirm",
      message: "Commit?",
      canUseTui: false,
      runTui: vi.fn(async () => false),
    });
    expect(beforeServer).toEqual({ source: "unclaimed" });

    // 2. Start server; hc-bridge reconnects and claims plan_review with options, then server responds.
    const server = await startMockBridgeServer(sockPath);
    await server.waitForMessage((m) => m.type === "hello");

    const planPromise = bridge.requestPlanReview({
      planId: "p-race",
      revision: 1,
      title: "Plan Review",
      content: "# Plan",
      options: [{ label: "Option A" }, { label: "Option B" }],
      canUseTui: false,
      runTui: vi.fn(async () => "tui"),
    });
    const opened = await server.waitForMessage((m) => m.type === "interaction_open");
    await server.waitForMessage((m) => m.type === "agent_state" && m.status === "blocked");
    const req = opened.request as { requestId: string; kind: string; options?: Array<{ label: string }> };
    expect(req.kind).toBe("plan_review");
    expect(req.options?.map((o) => o.label)).toEqual(["Option A", "Option B"]);

    server.sendToLatest({
      type: "interaction_respond",
      id: "cmd-resp-1",
      requestId: req.requestId,
      response: { kind: "approve", selectedOptionLabel: "Option B" },
    });
    const respResult = await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-resp-1");
    expect(respResult.ok).toBe(true);
    expect(await planPromise).toEqual({
      source: "external",
      response: { kind: "approve", selectedOptionLabel: "Option B" },
    });
    await server.waitForMessage((m) => m.type === "interaction_closed" && m.requestId === req.requestId);

    // 3. Non-TUI disconnect while interaction is pending MUST immediately emit declined so it unblocks (no deadlock)!
    const confirmPromise = bridge.requestConfirm({
      category: "git-write-auth",
      title: "Push",
      message: "Push to origin?",
      canUseTui: false,
      runTui: vi.fn(async () => false),
    });
    await server.waitForMessage(
      (m) => m.type === "interaction_open" && (m.request as { kind?: string }).kind === "confirm",
    );
    server.dropClients();
    expect(await confirmPromise).toEqual({ source: "unclaimed" });
    await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, nonTuiCtx);

    // 4. TUI mode disconnect MUST NOT emit declined; local resolution removes settled item, and reconnect re-pushes ONLY unresolved items!
    const tuiH = createMockPiHarness();
    const tuiBridge = registerInteractionBridgeExtension(tuiH.pi);
    registerHcBridgeExtension(tuiH.pi, { TEA_HC_BRIDGE_SOCK: sockPath }, { reconnectMinMs: 25, reconnectMaxMs: 60 });
    const { ctx: tuiCtx } = tuiH.makeCtx({ hasUI: true, mode: "tui", sessionId: "tui-race" });
    server.received.length = 0;
    await tuiH.fire("session_start", { type: "session_start", reason: "startup" }, tuiCtx);
    await server.waitForMessage((m) => m.type === "hello");

    let abortedA = false;
    const resolveTuiARef: { current: ((v: boolean) => void) | null } = { current: null };
    const raceA = tuiBridge.requestConfirm({
      category: "git-write-auth",
      title: "Confirm A",
      message: "A?",
      canUseTui: true,
      runTui: (sig) =>
        new Promise<boolean>((resolve) => {
          resolveTuiARef.current = resolve;
          sig.addEventListener("abort", () => {
            abortedA = true;
            resolve(false);
          });
        }),
    });

    let abortedB = false;
    const raceB = tuiBridge.requestConfirm({
      category: "prefix-rule-prompt",
      title: "Confirm B",
      message: "B?",
      canUseTui: true,
      runTui: (sig) =>
        new Promise<boolean>((resolve) => {
          sig.addEventListener("abort", () => {
            abortedB = true;
            resolve(false);
          });
        }),
    });

    const openA = await server.waitForMessage(
      (m) => m.type === "interaction_open" && (m.request as { title?: string }).title === "Confirm A",
    );
    const openB = await server.waitForMessage(
      (m) => m.type === "interaction_open" && (m.request as { title?: string }).title === "Confirm B",
    );
    const reqIdA = (openA.request as { requestId: string }).requestId;
    const reqIdB = (openB.request as { requestId: string }).requestId;

    // Close server to hold disconnected state while resolving A locally on TUI.
    await server.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(abortedA).toBe(false);
    expect(abortedB).toBe(false);

    // Resolve A locally in TUI while disconnected!
    resolveTuiARef.current?.(true);
    expect(await raceA).toEqual({ source: "tui", value: true });

    // Restart server at same socket path -> hc-bridge reconnects and re-pushes ONLY B in hello.pendingInteractions!
    const server2 = await startMockBridgeServer(sockPath);
    const reconnectHello = await server2.waitForMessage((m) => m.type === "hello");
    const pendingReqs = reconnectHello.pendingInteractions as Array<{ requestId: string }>;
    expect(pendingReqs.map((r) => r.requestId)).toEqual([reqIdB]);
    expect(pendingReqs.map((r) => r.requestId)).not.toContain(reqIdA);
    expect(reconnectHello.status).toBe("blocked");

    // Resolve B remotely after reconnect!
    server2.sendToLatest({
      type: "interaction_respond",
      id: "cmd-resp-b",
      requestId: reqIdB,
      response: { kind: "approved" },
    });
    expect(await raceB).toEqual({ source: "external", response: { kind: "approved" } });
    await tuiH.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, tuiCtx);
  });

  it("handles prompt (with strict turn-origin alignment), list_models, set_model, set_thinking, abort, and /reload idempotency", async () => {
    const dir = makeShortTempDir();
    const server = await startMockBridgeServer(join(dir, "cmds.sock"));
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerHcBridgeExtension(h.pi, { TEA_HC_BRIDGE_SOCK: server.socketPath }, { reconnectMinMs: 20, reconnectMaxMs: 50 });

    const { ctx, abortCalls } = h.makeCtx({ hasUI: false, mode: "print", sessionId: "cmd-sess" });
    await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await server.waitForMessage((m) => m.type === "hello");

    // 1. prompt with exact byte-for-byte text + origin alignment through real turn-origin tracker!
    const exactText = "  keep exact\nwhitespace  ";
    const hcOrigin = { channel: "hc", account: "local", chatId: "term-1", requestId: "req-7" };
    server.sendToLatest({
      type: "prompt",
      id: "cmd-prompt",
      text: exactText,
      deliverAs: "followUp",
      origin: hcOrigin,
    });
    const promptRes = await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-prompt");
    expect(promptRes).toEqual({ type: "cmd_result", id: "cmd-prompt", ok: true });
    expect(h.sentUserMessages).toEqual([{ content: exactText, options: { deliverAs: "followUp" } }]);

    // Verify turn-origin consumed the enqueued origin with exact text!
    await h.fire("input", { type: "input", text: exactText, source: "extension" }, ctx);
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: exactText }, ctx);
    expect(bridge.getActiveOrigin()).toEqual(hcOrigin);

    // 2. list_models (verifies bound receiver on ES-class StubModelRegistry!).
    server.sendToLatest({ type: "list_models", id: "cmd-models" });
    const modelsMsg = await server.waitForMessage((m) => m.type === "models_list" && m.id === "cmd-models");
    expect(modelsMsg).toEqual({
      type: "models_list",
      id: "cmd-models",
      models: [
        { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true },
        { provider: "openai", id: "gpt-4o", name: "GPT-4o", reasoning: false },
      ],
    });

    // 3. set_model: valid, unavailable, and auth-rejected (returns false).
    server.sendToLatest({ type: "set_model", id: "cmd-sm-ok", provider: "openai", modelId: "gpt-4o" });
    expect(await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-sm-ok")).toEqual({
      type: "cmd_result",
      id: "cmd-sm-ok",
      ok: true,
    });
    expect(h.setModelCalls.at(-1)?.id).toBe("gpt-4o");

    server.sendToLatest({ type: "set_model", id: "cmd-sm-miss", provider: "openai", modelId: "nonexistent" });
    const missRes = await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-sm-miss");
    expect(missRes.ok).toBe(false);

    h.setModelImpl = async () => false;
    server.sendToLatest({ type: "set_model", id: "cmd-sm-false", provider: "openai", modelId: "gpt-4o" });
    const falseRes = await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-sm-false");
    expect(falseRes.ok).toBe(false);

    // 4. set_thinking: whitelist validation.
    server.sendToLatest({ type: "set_thinking", id: "cmd-th-ok", level: "xhigh" });
    expect(await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-th-ok")).toEqual({
      type: "cmd_result",
      id: "cmd-th-ok",
      ok: true,
    });
    expect(h.setThinkingCalls).toEqual(["xhigh"]);

    server.sendToLatest({ type: "set_thinking", id: "cmd-th-bad", level: "max" });
    const badTh = await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-th-bad");
    expect(badTh.ok).toBe(false);
    expect(h.setThinkingCalls).toEqual(["xhigh"]);

    // 5. abort (receiver-bound ctx.abort()) + unknown command returns error cmd_result.
    server.sendToLatest({ type: "abort", id: "cmd-abort" });
    expect(await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-abort")).toEqual({
      type: "cmd_result",
      id: "cmd-abort",
      ok: true,
    });
    expect(abortCalls()).toBe(1);

    server.sendToLatest({ type: "unknown_op", id: "cmd-unknown" });
    const unknownRes = await server.waitForMessage((m) => m.type === "cmd_result" && m.id === "cmd-unknown");
    expect(unknownRes.ok).toBe(false);

    // 6. /reload (session_shutdown -> session_start) unsubscribes cleanly and re-subscribes idempotently with fresh ctx!
    expect(h.bus.listenerCount(TEA_INTERACTION_REQUEST_EVENT)).toBe(1);
    expect(h.bus.listenerCount(TEA_INTERACTION_CANCEL_EVENT)).toBe(1);
    expect(h.bus.listenerCount(TEA_TURN_SETTLED_EVENT)).toBe(1);

    await h.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
    expect(h.bus.listenerCount(TEA_INTERACTION_REQUEST_EVENT)).toBe(0);
    expect(h.bus.listenerCount(TEA_INTERACTION_CANCEL_EVENT)).toBe(0);
    expect(h.bus.listenerCount(TEA_TURN_SETTLED_EVENT)).toBe(0);

    server.received.length = 0;
    const { ctx: ctx2 } = h.makeCtx({ hasUI: false, mode: "print", sessionId: "cmd-sess-2", leafId: "leaf-reloaded" });
    await h.fire("session_start", { type: "session_start", reason: "reload" }, ctx2);
    const hello2 = await server.waitForMessage((m) => m.type === "hello");
    expect(hello2.sessionId).toBe("cmd-sess-2");
    expect(hello2.leafId).toBe("leaf-reloaded");
    expect(h.bus.listenerCount(TEA_INTERACTION_REQUEST_EVENT)).toBe(1);
    expect(h.bus.listenerCount(TEA_INTERACTION_CANCEL_EVENT)).toBe(1);
    expect(h.bus.listenerCount(TEA_TURN_SETTLED_EVENT)).toBe(1);

    await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx2);
  });

  it("escalates reconnect backoff on accept-then-immediate-close and resets only after a stable connection", async () => {
    const dir = makeShortTempDir();
    const sockPath = join(dir, "flap.sock");
    const connectTimes: number[] = [];
    const activeSockets = new Set<Socket>();
    let shouldDropImmediately = true;

    const flapServer = createServer((socket) => {
      connectTimes.push(Date.now());
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
      socket.on("error", () => {});
      if (shouldDropImmediately) {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve, reject) => {
      flapServer.once("error", reject);
      flapServer.listen(sockPath, () => {
        flapServer.off("error", reject);
        resolve();
      });
    });
    cleanupFns.push(async () => {
      for (const sock of [...activeSockets]) sock.destroy();
      await new Promise<void>((resolve) => flapServer.close(() => resolve()));
    });

    const h = createMockPiHarness();
    registerHcBridgeExtension(
      h.pi,
      { TEA_HC_BRIDGE_SOCK: sockPath },
      { reconnectMinMs: 25, reconnectMaxMs: 120 },
    );
    const { ctx } = h.makeCtx({ hasUI: false, mode: "print", sessionId: "flap-sess" });
    await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    // Wait for 4 accept-then-immediate-close attempts: delays escalate 25 -> 50 -> 100ms
    // instead of spinning at 25ms on every attempt.
    const deadline = Date.now() + 2_000;
    while (connectTimes.length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(connectTimes.length).toBeGreaterThanOrEqual(4);
    const gap1 = connectTimes[1]! - connectTimes[0]!;
    const gap3 = connectTimes[3]! - connectTimes[2]!;
    expect(gap3).toBeGreaterThan(gap1 + 25);

    // Now allow a connection to stay open past the stability window (min(2000, reconnectMaxMs=120ms)).
    shouldDropImmediately = false;
    const beforeStableCount = connectTimes.length;
    const stableDeadline = Date.now() + 2_000;
    while (connectTimes.length === beforeStableCount && Date.now() < stableDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 160));
    expect(connectTimes.length).toBe(beforeStableCount + 1);

    // Dropping the stable connection should reconnect rapidly (backoff reset to 25ms, well below 120ms).
    const dropAt = Date.now();
    for (const sock of [...activeSockets]) sock.destroy();
    const resetDeadline = Date.now() + 1_000;
    while (connectTimes.length < beforeStableCount + 2 && Date.now() < resetDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const reconnectDelay = connectTimes[beforeStableCount + 1]! - dropAt;
    expect(reconnectDelay).toBeLessThan(95);

    await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("flushes interaction_closed on session_start and recovers cleanly across repeated /reload and mid-stream daemon restarts", async () => {
    const dir = makeShortTempDir();
    const sockPath = join(dir, "stress.sock");
    let server = await startMockBridgeServer(sockPath);

    const h = createMockPiHarness();
    registerInteractionBridgeExtension(h.pi);
    registerHcBridgeExtension(
      h.pi,
      { TEA_HC_BRIDGE_SOCK: sockPath },
      { reconnectMinMs: 20, reconnectMaxMs: 60, streamThrottleMs: 25 },
    );
    const { ctx } = h.makeCtx({ hasUI: false, mode: "print", sessionId: "stress-0" });
    await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await server.waitForMessage((m) => m.type === "hello");

    // 1. Defensive session_start flush: emit an orphaned claimed interaction and trigger session_start directly.
    h.bus.emit(TEA_INTERACTION_REQUEST_EVENT, {
      request: {
        kind: "confirm",
        requestId: "orphan-req-1",
        category: "git-write-auth",
        title: "Orphan",
        message: "Should close on session_start",
      },
      claim: () => true,
    });
    await server.waitForMessage(
      (m) => m.type === "interaction_open" && (m.request as { requestId?: string }).requestId === "orphan-req-1",
    );
    const { ctx: nextCtx } = h.makeCtx({ hasUI: false, mode: "print", sessionId: "stress-1" });
    await h.fire("session_start", { type: "session_start", reason: "new" }, nextCtx);
    await server.waitForMessage(
      (m) => m.type === "interaction_closed" && m.requestId === "orphan-req-1" && m.reason === "session_reset",
    );

    // 2. Daemon restart mid-streaming: pending throttled stream deltas clear safely and post-reconnect turns stream normally.
    const msg1 = { role: "assistant", responseId: "resp-mid-1", timestamp: 2001 };
    await h.fire("agent_start", { type: "agent_start" }, nextCtx);
    await h.fire("message_start", { type: "message_start", message: msg1 }, nextCtx);
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msg1,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "before drop",
          partial: { ...msg1, content: [{ type: "text", text: "before drop" }] },
        },
      },
      nextCtx,
    );
    await server.close();
    await new Promise((r) => setTimeout(r, 40));

    server = await startMockBridgeServer(sockPath);
    const reconnectHello = await server.waitForMessage((m) => m.type === "hello");
    expect(reconnectHello.status).toBe("running");

    const msg2 = { role: "assistant", responseId: "resp-after-2", timestamp: 2002 };
    await h.fire("message_start", { type: "message_start", message: msg2 }, nextCtx);
    await h.fire(
      "message_update",
      {
        type: "message_update",
        message: msg2,
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "recovered output",
          partial: { ...msg2, content: [{ type: "text", text: "recovered output" }] },
        },
      },
      nextCtx,
    );
    const recoveredBlock = await server.waitForMessage(
      (m) => m.type === "message_block_update" && m.messageId === "resp-after-2" && m.done === true,
    );
    expect(recoveredBlock.text).toBe("recovered output");
    await h.fire("agent_settled", { type: "agent_settled", aborted: false }, nextCtx);

    // 3. Repeated /reload cycles leave exactly 1 listener per bus channel and fresh session_id each time.
    for (let i = 1; i <= 5; i += 1) {
      await h.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, nextCtx);
      expect(h.bus.listenerCount(TEA_INTERACTION_REQUEST_EVENT)).toBe(0);
      expect(h.bus.listenerCount(TEA_INTERACTION_CANCEL_EVENT)).toBe(0);
      expect(h.bus.listenerCount(TEA_TURN_SETTLED_EVENT)).toBe(0);
      server.received.length = 0;

      const { ctx: reloadedCtx } = h.makeCtx({ hasUI: false, mode: "print", sessionId: `reload-${i}` });
      await h.fire("session_start", { type: "session_start", reason: "reload" }, reloadedCtx);
      const reloadHello = await server.waitForMessage((m) => m.type === "hello" && m.sessionId === `reload-${i}`);
      expect(reloadHello.sessionId).toBe(`reload-${i}`);
      expect(h.bus.listenerCount(TEA_INTERACTION_REQUEST_EVENT)).toBe(1);
      expect(h.bus.listenerCount(TEA_INTERACTION_CANCEL_EVENT)).toBe(1);
      expect(h.bus.listenerCount(TEA_TURN_SETTLED_EVENT)).toBe(1);
    }

    await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, nextCtx);
  });
});
