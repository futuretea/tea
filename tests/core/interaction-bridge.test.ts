import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approveProjectTrust } from "../../src/core/trust-ledger.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { registerPlanExtension } from "../../src/extensions/plan/index.js";
import {
  TEA_INTERACTION_CANCEL_EVENT,
  TEA_INTERACTION_REQUEST_EVENT,
  TEA_INTERACTION_RESPOND_EVENT,
  type TeaInteractionCancelPayload,
  type TeaInteractionRequestEnvelope,
  registerInteractionBridgeExtension,
} from "../../src/extensions/session/interaction-bridge.js";
import {
  TEA_TURN_ORIGIN_EVENT,
  TEA_TURN_SETTLED_EVENT,
  type TeaTurnSettledPayload,
  normalizeTeaTurnOrigin,
  registerTurnOriginTracker,
} from "../../src/extensions/session/turn-origin.js";
import { registerAskUserExtension } from "../../src/extensions/tui/ask-user-ext.js";

const tempDirs: string[] = [];
const SYNTHETIC_GH_TOKEN = ["ghp_", "1234567890123456789012345678901234567890"].join("");
const SYNTHETIC_AWS_KEY = ["AKIA", "1234567890ABCDEF"].join("");
const SYNTHETIC_TRUNCATED_PEM = [
  ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
  "MIIEpAIBAAKCAQEA1234567890abcdef",
  "MIIEpAIBAAKCAQEAabcdef1234567890",
].join("\n");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface MockEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
  listenerCount(channel: string): number;
}

function createMockEventBus(): MockEventBus {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(channel, data) {
      const set = listeners.get(channel);
      if (!set) return;
      for (const fn of [...set]) fn(data);
    },
    on(channel, handler) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
    listenerCount(channel) {
      return listeners.get(channel)?.size ?? 0;
    },
  };
}

interface MockTool {
  name: string;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown; isError?: boolean }>;
}

interface MockPiHarness {
  pi: ExtensionAPI;
  bus: MockEventBus;
  tools: Map<string, MockTool>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  entries: Array<{ type: "custom"; customType: string; data: unknown }>;
  sentUserMessages: Array<{ content: unknown; options?: unknown }>;
  notifications: Array<{ message: string; level?: string }>;
  fire(eventName: string, event: unknown, ctx?: ExtensionContext): Promise<unknown[]>;
  makeCtx(opts?: {
    cwd?: string;
    hasUI?: boolean;
    mode?: string;
    signal?: AbortSignal;
    confirmImpl?: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>;
    customImpl?: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (res: unknown) => void) => unknown) => Promise<unknown>;
  }): ExtensionContext;
}

function createMockPiHarness(): MockPiHarness {
  const bus = createMockEventBus();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const tools = new Map<string, MockTool>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  const notifications: Array<{ message: string; level?: string }> = [];

  const pi = {
    events: {
      emit: (channel: string, data: unknown) => bus.emit(channel, data),
      on: (channel: string, handler: (data: unknown) => void) => bus.on(channel, handler),
    },
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    registerTool(tool: MockTool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, spec);
    },
    registerMessageRenderer() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendUserMessage(content: unknown, options?: unknown) {
      sentUserMessages.push({ content, options });
    },
    getAllTools() {
      return [];
    },
  } as unknown as ExtensionAPI;

  const makeCtx: MockPiHarness["makeCtx"] = (opts = {}) => {
    const hasUI = opts.hasUI ?? false;
    return {
      cwd: opts.cwd ?? process.cwd(),
      hasUI,
      ...(opts.mode ? { mode: opts.mode } : {}),
      signal: opts.signal,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: {
        getBranch: () => entries,
        getEntries: () => entries,
        buildContextEntries: () => entries,
      },
      ui: {
        notify: (message: string, level?: string) => {
          notifications.push({ message, level });
        },
        setStatus: () => {},
        confirm: opts.confirmImpl ?? (async () => false),
        custom: opts.customImpl,
      },
    } as unknown as ExtensionContext;
  };

  return {
    pi,
    bus,
    tools,
    commands,
    entries,
    sentUserMessages,
    notifications,
    async fire(eventName, event, ctx = makeCtx()) {
      const list = handlers.get(eventName) ?? [];
      const results: unknown[] = [];
      for (const handler of list) {
        results.push(await handler(event, ctx));
      }
      return results;
    },
    makeCtx,
  };
}

describe("turn-origin provenance tracker", () => {
  it("normalizes valid origins, strips control chars, and rejects incomplete values", () => {
    expect(
      normalizeTeaTurnOrigin({
        channel: "feishu\u202e",
        account: "bot-1",
        chatId: "oc_123\x1b[31m",
        senderId: "ou_abc",
        threadId: "omt_9",
      }),
    ).toEqual({
      channel: "feishu",
      account: "bot-1",
      chatId: "oc_123",
      senderId: "ou_abc",
      threadId: "omt_9",
    });

    expect(normalizeTeaTurnOrigin({ channel: "feishu", account: "bot-1" })).toBeUndefined();
    expect(normalizeTeaTurnOrigin(null)).toBeUndefined();
  });

  it("isolates external origins from local interactive turns and internal sendUserMessage calls, and redacts truncated PEM errors", async () => {
    let nowMs = 1_000;
    const h = createMockPiHarness();
    const tracker = registerTurnOriginTracker(h.pi, { now: () => nowMs });
    const settled: TeaTurnSettledPayload[] = [];
    h.bus.on(TEA_TURN_SETTLED_EVENT, (data) => settled.push(data as TeaTurnSettledPayload));

    // Enqueue external origin bound to exact prompt text.
    h.bus.emit(TEA_TURN_ORIGIN_EVENT, {
      action: "enqueue",
      origin: { channel: "feishu", account: "main", chatId: "oc_1", threadId: "omt_1" },
      text: "im prompt",
    });

    // Local interactive turn MUST NOT consume the external origin.
    await h.fire("input", { type: "input", text: "local cmd", source: "interactive" });
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "local cmd" });
    await h.fire("message_start", { type: "message_start", message: { role: "user", content: "local cmd" } });
    expect(tracker.getActiveOrigin()).toBeUndefined();
    await h.fire("message_end", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret internal reasoning" },
          { type: "text", text: `Local reply with ${SYNTHETIC_GH_TOKEN}` },
        ],
      },
    });
    await h.fire("agent_settled", { type: "agent_settled", aborted: false });
    expect(settled[0]?.origin).toBeUndefined();
    expect(settled[0]?.text).toContain("[REDACTED:secret/github-token]");
    expect(settled[0]?.text).not.toContain("secret internal reasoning");

    // Unrelated internal Tea sendUserMessage (source: "extension", different text) MUST NOT steal orphaned external origin!
    await h.fire("input", { type: "input", text: "Internal /plan approve prompt", source: "extension" });
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "Internal /plan approve prompt" });
    expect(tracker.getActiveOrigin()).toBeUndefined();
    await h.fire("agent_settled", { type: "agent_settled", aborted: false });
    expect(settled[1]?.origin).toBeUndefined();

    // Matching extension message consumes the Feishu origin.
    await h.fire("input", { type: "input", text: "im prompt", source: "extension" });
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "im prompt" });
    expect(tracker.getActiveOrigin()).toEqual({
      channel: "feishu",
      account: "main",
      chatId: "oc_1",
      threadId: "omt_1",
    });

    // Truncated multi-line PEM private key in errorMessage MUST be redacted BEFORE newline flattening!
    await h.fire("message_end", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: `Failed:\n${SYNTHETIC_TRUNCATED_PEM}`,
      },
    });
    await h.fire("agent_settled", { type: "agent_settled", aborted: false });
    expect(settled[2]?.error).toContain("[REDACTED:secret/pem-private-key]");
    expect(settled[2]?.error).not.toContain("MIIEpAIBAAKCAQEA");

    // Expired pending origins are pruned after TTL.
    h.bus.emit(TEA_TURN_ORIGIN_EVENT, {
      action: "enqueue",
      origin: { channel: "telegram", account: "bot", chatId: "999" },
      text: "late",
    });
    nowMs += 31_000;
    await h.fire("input", { type: "input", text: "late", source: "extension" });
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "late" });
    expect(tracker.getActiveOrigin()).toBeUndefined();

    // Custom messages honor details.teaOrigin only (ignoring unrelated details.origin).
    await h.fire("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      message: {
        role: "custom",
        customType: "other",
        content: "hi",
        display: true,
        details: { origin: { channel: "wecom", account: "bot-a", chatId: "u1" } },
      },
    });
    expect(tracker.getActiveOrigin()).toBeUndefined();

    await h.fire("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      message: {
        role: "custom",
        customType: "tea-im-inbound",
        content: "hi",
        display: true,
        details: { teaOrigin: { channel: "wecom", account: "bot-a", chatId: "u1" } },
      },
    });
    expect(tracker.getActiveOrigin()).toEqual({ channel: "wecom", account: "bot-a", chatId: "u1" });

    // Reload/shutdown unsubscribes and session_start re-subscribes cleanly.
    expect(h.bus.listenerCount(TEA_TURN_ORIGIN_EVENT)).toBe(1);
    await h.fire("session_shutdown", { type: "session_shutdown" });
    expect(h.bus.listenerCount(TEA_TURN_ORIGIN_EVENT)).toBe(0);
    await h.fire("session_start", { type: "session_start" });
    expect(h.bus.listenerCount(TEA_TURN_ORIGIN_EVENT)).toBe(1);
    tracker.dispose();
  });

  it("handles interleaved local/external steer & followUp order, initial message_start, and clears stale retry error", async () => {
    const h = createMockPiHarness();
    const tracker = registerTurnOriginTracker(h.pi);
    const settled: TeaTurnSettledPayload[] = [];
    h.bus.on(TEA_TURN_SETTLED_EVENT, (data) => settled.push(data as TeaTurnSettledPayload));

    // Start an external Feishu run.
    h.bus.emit(TEA_TURN_ORIGIN_EVENT, {
      action: "enqueue",
      origin: { channel: "feishu", account: "main", chatId: "oc_1" },
      text: "initial feishu",
    });
    await h.fire("input", { type: "input", text: "initial feishu", source: "extension" });
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "initial feishu" });

    // Before initial message_start fires, another external followUp arrives during async startup.
    h.bus.emit(TEA_TURN_ORIGIN_EVENT, {
      action: "enqueue",
      origin: { channel: "telegram", account: "tg-1", chatId: "chat_9" },
      text: "queued tg followup",
    });
    await h.fire("input", { type: "input", text: "queued tg followup", source: "extension", streamingBehavior: "followUp" });

    // Initial prompt message_start MUST NOT consume the queued Telegram followUp!
    await h.fire("message_start", { type: "message_start", message: { role: "user", content: "initial feishu" } });
    expect(tracker.getActiveOrigin()?.channel).toBe("feishu");

    // Local user sends a steer while running (Pi drains steer BEFORE followUp!).
    await h.fire("input", { type: "input", text: "local steer", source: "interactive", streamingBehavior: "steer" });

    // First assistant message fails transiently, then retry succeeds -> error MUST be cleared!
    await h.fire("message_end", {
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate limit" },
    });
    await h.fire("message_end", {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Recovered" }], stopReason: "stop" },
    });

    // Pi drains local steer first -> activeOrigin becomes undefined (NOT Feishu, NOT Telegram!).
    await h.fire("message_start", { type: "message_start", message: { role: "user", content: "local steer" } });
    expect(tracker.getActiveOrigin()).toBeUndefined();

    // Next Pi drains queued Telegram followUp -> activeOrigin switches to Telegram!
    await h.fire("message_start", { type: "message_start", message: { role: "user", content: "queued tg followup" } });
    expect(tracker.getActiveOrigin()).toEqual({ channel: "telegram", account: "tg-1", chatId: "chat_9" });

    await h.fire("agent_settled", { type: "agent_settled", aborted: false });
    expect(settled).toHaveLength(1);
    expect(settled[0]?.origin?.channel).toBe("telegram");
    expect(settled[0]?.text).toBe("Recovered");
    expect(settled[0]?.error).toBeUndefined();
  });
});

describe("interaction bridge — ask_user checkpoint & multi-claimer edge cases", () => {
  const sampleAskParams = {
    title: "Deploy target",
    questions: [
      {
        id: "env",
        header: "Env",
        question: "Which environment?",
        selectionMode: "single",
        options: [
          { id: "staging", label: "Staging", recommended: true },
          { id: "prod", label: "Production" },
        ],
      },
      {
        id: "checks",
        header: "Checks",
        question: "Which checks to run?",
        selectionMode: "multiple",
        options: [
          { id: "lint", label: "Lint" },
          { id: "test", label: "Tests" },
        ],
      },
    ],
  };

  it("returns ui_unavailable in headless mode when unclaimed and redacts truncated PEM in inline question fields", async () => {
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerAskUserExtension(h.pi, { interactionBridge: bridge });

    let seenTitle = "";
    h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const env = raw as TeaInteractionRequestEnvelope;
      if (env.request.kind === "question") seenTitle = env.request.title ?? "";
    });

    const askTool = h.tools.get("ask_user")!;
    const res = await askTool.execute(
      "tc-1",
      {
        ...sampleAskParams,
        title: `Key:\n${SYNTHETIC_TRUNCATED_PEM}`,
      },
      undefined,
      undefined,
      h.makeCtx({ hasUI: false }),
    );
    expect((res.details as { status?: string })?.status).toBe("ui_unavailable");
    expect(seenTitle).toContain("[REDACTED:secret/pem-private-key]");
    expect(seenTitle).not.toContain("MIIEpAIBAAKCAQEA");
  });

  it("accepts validated external answers in headless mode and rejects malformed payloads", async () => {
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerAskUserExtension(h.pi, { interactionBridge: bridge });

    await h.fire("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      message: {
        role: "custom",
        customType: "im",
        content: "deploy",
        display: true,
        details: { teaOrigin: { channel: "feishu", account: "bot-1", chatId: "oc_42" } },
      },
    });

    h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const env = raw as TeaInteractionRequestEnvelope;
      if (env.request.kind !== "question") return;
      expect(env.request.origin).toEqual({ channel: "feishu", account: "bot-1", chatId: "oc_42" });
      expect(env.claim("feishu")).toBe(true);

      queueMicrotask(() => {
        h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
          requestId: env.request.requestId,
          kind: "submitted",
          answers: [
            { questionId: "env", selectedOptionIds: ["staging", "prod"] },
            { questionId: "checks", selectedOptionIds: ["lint"] },
          ],
        });
        h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
          requestId: env.request.requestId,
          kind: "submitted",
          answers: [
            { questionId: "env", selectedOptionIds: ["staging"] },
            { questionId: "checks", selectedOptionIds: ["lint", "test"], otherText: "smoke" },
          ],
        });
      });
    });

    const askTool = h.tools.get("ask_user")!;
    const res = await askTool.execute("tc-2", sampleAskParams, undefined, undefined, h.makeCtx({ hasUI: false }));
    const details = res.details as { status: string; answers: Array<{ questionId: string; selectedLabels: string[]; customText?: string }> };
    expect(details.status).toBe("submitted");
    expect(details.answers[0]?.selectedLabels).toEqual(["Staging"]);
    expect(details.answers[1]?.customText).toBe("smoke");
  });

  it("drains multi-microtask async TUI teardown so herdr:blocked pairs cleanly when external wins", async () => {
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerAskUserExtension(h.pi, { interactionBridge: bridge });

    const herdrEvents: Array<{ active: boolean }> = [];
    h.bus.on("herdr:blocked", (data) => herdrEvents.push(data as { active: boolean }));

    h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const env = raw as TeaInteractionRequestEnvelope;
      if (env.request.kind !== "question") return;
      env.claim("feishu");
      setTimeout(() => {
        h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
          requestId: env.request.requestId,
          kind: "submitted",
          answers: [
            { questionId: "env", selectedOptionIds: ["prod"] },
            { questionId: "checks", selectedOptionIds: ["test"] },
          ],
        });
      }, 10);
    });

    const ctx = h.makeCtx({
      hasUI: true,
      mode: "tui",
      customImpl: async (factory) => {
        const res = await new Promise((resolve) => {
          factory({ requestRender: () => {} }, {}, {}, (v) => resolve(v));
        });
        // Simulate Pi's multi-microtask withUIPrompt().finally() teardown chain (6 microtasks).
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        return res;
      },
    });

    const askTool = h.tools.get("ask_user")!;
    const res = await askTool.execute("tc-3", sampleAskParams, undefined, undefined, ctx);
    expect((res.details as { status?: string })?.status).toBe("submitted");
    expect(herdrEvents.map((e) => e.active)).toEqual([true, false]);
  });

  it("handles multi-claimer sync decline + later async claimer, idempotent claimerId decline, settled claim(), and abort during dispatch", async () => {
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    const cancels: TeaInteractionCancelPayload[] = [];
    h.bus.on(TEA_INTERACTION_CANCEL_EVENT, (d) => cancels.push(d as TeaInteractionCancelPayload));

    // Scenario A: Listener 1 claims and declines synchronously; Listener 2 claims and answers asynchronously; duplicate decline from Listener 1 is ignored.
    const unsub1 = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const env = raw as TeaInteractionRequestEnvelope;
      expect(env.claim("c1")).toBe(true);
      h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: env.request.requestId, kind: "declined", claimerId: "c1" });
      // Duplicate decline from c1 and decline from non-claimer c3 must NOT terminate c2!
      h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: env.request.requestId, kind: "declined", claimerId: "c1" });
      h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: env.request.requestId, kind: "declined", claimerId: "c3" });
    });
    const unsub2 = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const env = raw as TeaInteractionRequestEnvelope;
      expect(env.claim("c2")).toBe(true);
      queueMicrotask(() => {
        h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: env.request.requestId, kind: "approved" });
      });
    });

    const resA = await bridge.requestConfirm({
      category: "git-write-auth",
      title: "Confirm",
      message: "Run git push?",
      canUseTui: false,
      runTui: vi.fn(async () => false),
    });
    expect(resA).toEqual({ source: "external", response: { kind: "approved" } });
    unsub1();
    unsub2();

    // Scenario B: Claimer 1 claims; Listener 2 responds synchronously without claiming -> Claimer 1 gets cancel and Listener 3's late claim() returns false!
    cancels.length = 0;
    let claim3Result: boolean | null = null;
    const unsubB1 = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      expect((raw as TeaInteractionRequestEnvelope).claim("b1")).toBe(true);
    });
    const unsubB2 = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const env = raw as TeaInteractionRequestEnvelope;
      h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: env.request.requestId, kind: "approved" });
    });
    const unsubB3 = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      claim3Result = (raw as TeaInteractionRequestEnvelope).claim("b3");
    });
    const resB = await bridge.requestConfirm({
      category: "git-write-auth",
      title: "Confirm",
      message: "Sync respond",
      canUseTui: false,
      runTui: vi.fn(async () => false),
    });
    expect(resB).toEqual({ source: "external", response: { kind: "approved" } });
    expect(claim3Result).toBe(false);
    expect(cancels[0]?.reason).toBe("resolved_by_external");
    unsubB1();
    unsubB2();
    unsubB3();

    // Scenario C: signal aborted synchronously inside tea:interaction-request listener -> does not hang & cancels claimer.
    cancels.length = 0;
    const abortCtrl = new AbortController();
    const unsubC = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      (raw as TeaInteractionRequestEnvelope).claim("c-abort");
      abortCtrl.abort();
    });
    const resC = await bridge.requestConfirm({
      category: "git-write-auth",
      title: "Confirm",
      message: "Abort mid-dispatch",
      signal: abortCtrl.signal,
      canUseTui: false,
      runTui: vi.fn(async () => false),
    });
    expect(resC).toEqual({ source: "aborted" });
    expect(cancels[0]?.reason).toBe("aborted");
    unsubC();
  });
});

describe("interaction bridge — guard-git-write-auth checkpoint & pre_commit ordering", () => {
  it("preserves auth verified -> pre_commit gate order, redacts secrets, and blocks on denial", async () => {
    const teaHome = makeTempDir("tea-home-bridge-");
    const cwd = makeTempDir("tea-cwd-bridge-");
    approveProjectTrust(teaHome, cwd);
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        guardrails: { gitWriteAuth: true },
        gates: [
          {
            id: "pre-commit-fail",
            command: [process.execPath, "-e", "process.exit(1)"],
            triggers: ["pre_commit"],
            timeoutMs: 3000,
            enabled: true,
            onMissing: "block",
            requiresTrust: true,
          },
        ],
      }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome };
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerGuardGateExtension(h.pi, env, { interactionBridge: bridge });

    const seenCommands: string[] = [];
    let nextDecision: "approved" | "denied" = "approved";
    h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const envReq = raw as TeaInteractionRequestEnvelope;
      if (envReq.request.kind !== "confirm" || envReq.request.category !== "git-write-auth") return;
      seenCommands.push(envReq.request.command ?? "");
      envReq.claim("feishu");
      h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: envReq.request.requestId, kind: "yes" });
      h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: envReq.request.requestId, kind: nextDecision });
    });

    const ctx = h.makeCtx({ cwd, hasUI: false });
    // External approval passes git-write-auth, THEN pre_commit gate still runs and blocks!
    const preCommitRes = await h.fire(
      "tool_call",
      {
        toolCallId: "git-1",
        toolName: "bash",
        input: { command: `git commit -m "token ${SYNTHETIC_GH_TOKEN}"` },
      },
      ctx,
    );
    const gateBlocked = preCommitRes.find((r) => r && typeof r === "object" && "block" in r) as
      | { block: boolean; reason: string }
      | undefined;
    expect(gateBlocked?.block).toBe(true);
    expect(gateBlocked?.reason).toContain("pre_commit gate blocked");
    expect(seenCommands[0]).toContain("[REDACTED:secret/github-token]");
    expect(seenCommands[0]).not.toContain("ghp_1234567890");

    // Denial blocks immediately without running pre_commit gate.
    nextDecision = "denied";
    const denyRes = await h.fire(
      "tool_call",
      { toolCallId: "git-2", toolName: "bash", input: { command: "git push origin main" } },
      ctx,
    );
    const authBlocked = denyRes.find((r) => r && typeof r === "object" && "block" in r) as
      | { block: boolean; reason: string }
      | undefined;
    expect(authBlocked?.block).toBe(true);
    expect(authBlocked?.reason).not.toContain("pre_commit gate blocked");
  });
});

describe("interaction bridge — plan_submit review checkpoint", () => {
  it("preserves origin across external revise -> rev 2 -> approve and rejects stale rev 1 approvals", async () => {
    const teaHome = makeTempDir("tea-plan-home-");
    const cwd = makeTempDir("tea-plan-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome };
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerPlanExtension(h.pi, env, { interactionBridge: bridge });

    const planId = "plan-bridge-1";
    const planDir = join(teaHome, "plans", planId);
    mkdirSync(planDir, { recursive: true });
    writeFileSync(
      join(planDir, "plan.md"),
      `# Plan\n1. Ship seam\n2. Never leak ${SYNTHETIC_GH_TOKEN}\n`,
      "utf8",
    );
    h.entries.push({
      type: "custom",
      customType: "tea-plan-state",
      data: { phase: "planning", planId, revision: 0 },
    });

    const ctx = h.makeCtx({ cwd, hasUI: false });
    const tgOrigin = { channel: "telegram", account: "bot-tg", chatId: "12345" };
    await h.fire(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "custom",
        message: {
          role: "custom",
          customType: "im",
          content: "make a plan",
          display: true,
          details: { teaOrigin: tgOrigin },
        },
      },
      ctx,
    );

    const submitTool = h.tools.get("plan_submit")!;
    await submitTool.execute("ps-1", { summary: "Seam plan" }, undefined, undefined, ctx);

    const seenReviews: Array<{ requestId: string; revision: number; origin?: unknown; content: string }> = [];
    const cancels: TeaInteractionCancelPayload[] = [];
    h.bus.on(TEA_INTERACTION_CANCEL_EVENT, (d) => cancels.push(d as TeaInteractionCancelPayload));

    let mode: "hold-stale" | "revise" | "approve" = "hold-stale";
    h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const envReq = raw as TeaInteractionRequestEnvelope;
      if (envReq.request.kind !== "plan_review") return;
      seenReviews.push({
        requestId: envReq.request.requestId,
        revision: envReq.request.revision,
        origin: envReq.request.origin,
        content: envReq.request.content,
      });
      envReq.claim("telegram");
      if (mode === "hold-stale") return;
      queueMicrotask(() => {
        if (mode === "revise") {
          h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
            requestId: envReq.request.requestId,
            kind: "revise",
            feedback: "   ",
          });
          h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
            requestId: envReq.request.requestId,
            kind: "revise",
            feedback: "Add rollback section",
          });
        } else {
          h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
            requestId: envReq.request.requestId,
            kind: "approve",
          });
        }
      });
    });

    // 1. Open rev 1 review and hold it open; simulate user prompt moving reviewing -> planning without session_tree.
    const staleReviewPromise = h.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    await Promise.resolve();
    const staleReqId = seenReviews[0]!.requestId;
    expect(seenReviews[0]?.origin).toEqual(tgOrigin);
    expect(seenReviews[0]?.content).toContain("[REDACTED:secret/github-token]");

    // User sends follow-up -> before_agent_start cancels rev 1 review!
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "tweak" }, ctx);
    await staleReviewPromise;
    expect(cancels.some((c) => c.requestId === staleReqId && c.reason === "aborted")).toBe(true);

    // Late approval for stale rev 1 MUST NOT approve rev 2!
    h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, { requestId: staleReqId, kind: "approve" });
    const stateAfterStale = [...h.entries].reverse().find((e) => e.customType === "tea-plan-state")?.data as { phase?: string };
    expect(stateAfterStale?.phase).toBe("planning");

    // 2. Submit rev 2 under Telegram origin -> external revise preserves tgOrigin onto the follow-up turn!
    await h.fire(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "custom",
        message: { role: "custom", customType: "im", content: "rev2", display: true, details: { teaOrigin: tgOrigin } },
      },
      ctx,
    );
    await submitTool.execute("ps-2", { summary: "Seam plan v2" }, undefined, undefined, ctx);
    mode = "revise";
    await h.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    expect(h.sentUserMessages.at(-1)?.content).toBe("Add rollback section");

    // Simulate Pi dispatching the follow-up revision prompt (`source: "extension"`): origin MUST still be tgOrigin!
    await h.fire("input", { type: "input", text: "Add rollback section", source: "extension" }, ctx);
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "Add rollback section" }, ctx);
    expect(bridge.getActiveOrigin()).toEqual(tgOrigin);

    // 3. Submit rev 3 -> external approve preserves tgOrigin onto the execution turn!
    await submitTool.execute("ps-3", { summary: "Seam plan v3" }, undefined, undefined, ctx);
    mode = "approve";
    await h.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    expect(seenReviews.at(-1)?.origin).toEqual(tgOrigin);

    const approvePrompt = String(h.sentUserMessages.at(-1)?.content);
    await h.fire("input", { type: "input", text: approvePrompt, source: "extension" }, ctx);
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: approvePrompt }, ctx);
    expect(bridge.getActiveOrigin()).toEqual(tgOrigin);

    const latestPlanState = [...h.entries]
      .reverse()
      .find((e) => e.customType === "tea-plan-state")?.data as { phase?: string; approvedRevision?: number };
    expect(latestPlanState?.phase).toBe("executing");
    expect(latestPlanState?.approvedRevision).toBe(3);
  });

  it("cancels pending external interaction on session_tree reset", async () => {
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    const cancels: TeaInteractionCancelPayload[] = [];
    h.bus.on(TEA_INTERACTION_CANCEL_EVENT, (data) => cancels.push(data as TeaInteractionCancelPayload));
    h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      (raw as TeaInteractionRequestEnvelope).claim("c");
    });

    const pending = bridge.requestConfirm({
      category: "git-write-auth",
      title: "Confirm",
      message: "Run git commit?",
      canUseTui: false,
      runTui: vi.fn(async () => false),
    });

    await h.fire("session_tree", { type: "session_tree" });
    const res = await pending;
    expect(res).toEqual({ source: "aborted" });
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.reason).toBe("session_reset");
  });

  it("supports multi-approach plan_review options with selectedOptionLabel, legacy fallback, secret redaction, and fail-closed validation", async () => {
    const teaHome = makeTempDir("tea-plan-opts-home-");
    const cwd = makeTempDir("tea-plan-opts-cwd-");
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome };
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);
    registerPlanExtension(h.pi, env, { interactionBridge: bridge });

    const planId = "plan-opts-1";
    const planDir = join(teaHome, "plans", planId);
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, "plan.md"), "# Multi-approach plan\nChoose A or B.\n", "utf8");
    h.entries.push({
      type: "custom",
      customType: "tea-plan-state",
      data: { phase: "planning", planId, revision: 0 },
    });

    const ctx = h.makeCtx({ cwd, hasUI: false });
    const submitTool = h.tools.get("plan_submit")!;

    // 1. Submit plan with two options (including secrets to verify redaction on emitted options).
    await submitTool.execute(
      "ps-opts-1",
      {
        summary: "Choose implementation approach",
        options: [
          { label: "Option A", description: `Fast path ${SYNTHETIC_GH_TOKEN}` },
          { label: "Option B", description: `Safe path ${SYNTHETIC_AWS_KEY}` },
        ],
      },
      undefined,
      undefined,
      ctx,
    );

    const seenOptions: Array<readonly { readonly label: string; readonly description?: string }[] | undefined> = [];
    let responseQueue: Array<Record<string, unknown>> = [
      // Malformed / forged / case-mismatched responses MUST be rejected fail-closed before valid Option B succeeds!
      { kind: "approve", selectedOptionLabel: "Option C" },
      { kind: "approve", selectedOptionLabel: "option b" },
      { kind: "approve", selectedOptionLabel: "" },
      { kind: "approve", selectedOptionLabel: 42 },
      { kind: "approve", selectedOptionLabel: "Option B" },
    ];

    const unsub = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const envReq = raw as TeaInteractionRequestEnvelope;
      if (envReq.request.kind !== "plan_review") return;
      seenOptions.push(
        (envReq.request as { options?: readonly { readonly label: string; readonly description?: string }[] }).options,
      );
      envReq.claim("hc-bridge");
      const payloads = [...responseQueue];
      queueMicrotask(() => {
        for (const payload of payloads) {
          h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
            requestId: envReq.request.requestId,
            ...payload,
          });
        }
      });
    });

    await h.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx);

    // Emitted plan_review request carries sanitized/redacted options.
    expect(seenOptions[0]).toEqual([
      { label: "Option A", description: "Fast path [REDACTED:secret/github-token]" },
      { label: "Option B", description: "Safe path [REDACTED:secret/aws-access-key]" },
    ]);
    // Valid Option B was selected after invalid candidates were fail-closed ignored.
    const stateAfterOptB = [...h.entries]
      .reverse()
      .find((e) => e.customType === "tea-plan-state")?.data as { phase?: string; selectedOption?: string };
    expect(stateAfterOptB?.phase).toBe("executing");
    expect(stateAfterOptB?.selectedOption).toBe("Option B");
    expect(String(h.sentUserMessages.at(-1)?.content)).toContain("Selected approach: Option B.");

    // 2. Legacy IM bridge backward compatibility: omitting selectedOptionLabel defaults to Option A.
    h.entries.push({
      type: "custom",
      customType: "tea-plan-state",
      data: { phase: "planning", planId, revision: 1 },
    });
    await submitTool.execute(
      "ps-opts-2",
      {
        summary: "Legacy approval test",
        options: [
          { label: "Option A", description: "Default" },
          { label: "Option B", description: "Alternative" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    responseQueue = [{ kind: "approve" }];
    await h.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx);

    const stateAfterLegacy = [...h.entries]
      .reverse()
      .find((e) => e.customType === "tea-plan-state")?.data as { phase?: string; selectedOption?: string };
    expect(stateAfterLegacy?.phase).toBe("executing");
    expect(stateAfterLegacy?.selectedOption).toBe("Option A");

    // 3. Plan WITHOUT options rejects any selectedOptionLabel fail-closed, then accepts plain approve.
    h.entries.push({
      type: "custom",
      customType: "tea-plan-state",
      data: { phase: "planning", planId, revision: 2 },
    });
    await submitTool.execute("ps-no-opts", { summary: "Single-track plan" }, undefined, undefined, ctx);
    responseQueue = [
      { kind: "approve", selectedOptionLabel: "Option A" },
      { kind: "approve" },
    ];
    await h.fire("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    expect(seenOptions[2]).toBeUndefined();

    const stateNoOpts = [...h.entries]
      .reverse()
      .find((e) => e.customType === "tea-plan-state")?.data as { phase?: string; selectedOption?: string };
    expect(stateNoOpts?.phase).toBe("executing");
    expect(stateNoOpts?.selectedOption).toBeUndefined();
    unsub();
  });

  it("does not interrupt an active TUI plan review when external sends an invalid selectedOptionLabel", async () => {
    const h = createMockPiHarness();
    const bridge = registerInteractionBridgeExtension(h.pi);

    let capturedReqId = "";
    let capturedOptions: readonly { readonly label: string; readonly description?: string }[] | undefined;
    const unsub = h.bus.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const envReq = raw as TeaInteractionRequestEnvelope;
      if (envReq.request.kind !== "plan_review") return;
      capturedReqId = envReq.request.requestId;
      capturedOptions = envReq.request.options;
      envReq.claim("hc-bridge");
    });

    let tuiSignalAborted = false;
    const finishTuiRef: { current: ((val: string) => void) | null } = { current: null };
    const racePromise = bridge.requestPlanReview({
      planId: "plan-tui-guard",
      revision: 1,
      title: "Plan Review",
      content: "# Plan",
      options: [
        { label: "Option A", description: `Key:\n${SYNTHETIC_TRUNCATED_PEM}` },
        { label: "Option B" },
      ],
      canUseTui: true,
      runTui: (signal) =>
        new Promise<string>((resolve) => {
          finishTuiRef.current = (val) => resolve(val);
          signal.addEventListener(
            "abort",
            () => {
              tuiSignalAborted = true;
              resolve("aborted");
            },
            { once: true },
          );
        }),
    });

    expect(capturedReqId).not.toBe("");
    // buildPlanReviewInteractionRequest redacts truncated multi-line PEM BEFORE inline flattening.
    expect(capturedOptions).toEqual([
      { label: "Option A", description: "Key: [REDACTED:secret/pem-private-key]" },
      { label: "Option B" },
    ]);
    // Forged / mismatched selectedOptionLabel MUST be ignored fail-closed without aborting TUI.
    h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
      requestId: capturedReqId,
      kind: "approve",
      selectedOptionLabel: "Forged Option",
    });
    h.bus.emit(TEA_INTERACTION_RESPOND_EVENT, {
      requestId: capturedReqId,
      kind: "approve",
      selectedOptionLabel: "option a",
    });
    await Promise.resolve();
    expect(tuiSignalAborted).toBe(false);

    // Local TUI still finishes cleanly.
    finishTuiRef.current?.("tui-approved");
    const result = await racePromise;
    expect(result).toEqual({ source: "tui", value: "tui-approved" });
    unsub();
  });
});
