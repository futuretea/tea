import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertToLlm, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createBtwSideSession } from "../../src/core/btw/side-session.js";
import {
  buildSamePrefixSuggestionStreamOptions,
  resolveSamePrefixSuggestionPlan,
} from "../../src/core/suggestion/same-prefix-suggestion.js";
import { runParallelReadonlySubagents } from "../../src/core/subagent-parallel.js";
import type { SubagentRequest, SubagentResult } from "../../src/core/subagent-policy.js";
import { registerWireSnapshotHub } from "../../src/extensions/session/wire-snapshot-hub.js";
import { PromptSuggestionController } from "../../src/extensions/tui/prompt-suggestion-controller.js";
import { PromptCacheLedger } from "../oracles/prompt-cache-ledger.js";
import {
  validateAnthropicPayload,
  validateGooglePayload,
  validateMessagePairing,
  validateOpenAiPayload,
} from "../oracles/provider-wire-acceptance.js";
import { HoldRegistry, splitBytesDeterministically } from "../oracles/stream-test-harness.js";

const tempDirs: string[] = [];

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

function createFakeExtensionPi() {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  let thinkingLevel = "low";
  const usageRecords: unknown[] = [];

  const pi = {
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getThinkingLevel: () => thinkingLevel,
    getCommands: () => [],
    appendUsage: (rec: unknown) => usageRecords.push(rec),
  } as unknown as ExtensionAPI;

  const emit = (event: string, payload: unknown, ctx: unknown) => {
    for (const fn of handlers.get(event) ?? []) {
      fn(payload, ctx);
    }
  };

  return {
    pi,
    emit,
    setThinkingLevel: (level: string) => {
      thinkingLevel = level;
    },
    usageRecords,
  };
}

describe("Slice A: WireSnapshotHub + Same-Prefix Prompt Suggestions", () => {
  it("resolves Mode A same-prefix suggestion plan for direct physical models and reuses session KV prefix", async () => {
    const cwd = makeTempDir("tea-slice-a-sugg-");
    const env = { ...process.env, TEA_HOME: makeTempDir("tea-slice-a-home-") };
    const { pi, emit } = createFakeExtensionPi();
    const hub = registerWireSnapshotHub(pi);

    const model = { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000, reasoning: false };
    const ledger = new PromptCacheLedger();

    const baseMessages = [
      {
        role: "system",
        content: "You are Tea.",
        toolsAdded: [{ name: "read", description: "Read file", parameters: { type: "object" } }],
        timestamp: 0,
      },
      { role: "user", content: "Fix the failing auth test in src/auth.ts", timestamp: 100 },
    ];
    const assistantMsg = {
      role: "assistant",
      content: [{ type: "text", text: "I updated src/auth.ts. Next we should run pnpm test to verify." }],
      stopReason: "stop",
      timestamp: 200,
    };

    const recordedCalls: Array<{ messages: unknown[]; options: Record<string, unknown> }> = [];
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      model,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "sess-1",
        getLeafId: () => "leaf-2",
        buildContextEntries: () => [
          { type: "message", id: "m1", message: baseMessages[1] },
          { type: "message", id: "m2", message: assistantMsg },
        ],
        getBranch: () => [
          { type: "message", id: "m1", message: baseMessages[1] },
          { type: "message", id: "m2", message: assistantMsg },
        ],
      },
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple: (_m: unknown, context: { messages: unknown[] }, options: Record<string, unknown>) => {
          recordedCalls.push({ messages: context.messages, options });
          ledger.record({
            label: "prompt-suggestion-mode-a",
            sessionId: String(options.sessionId ?? ""),
            modelKey: `${model.provider}/${model.id}`,
            messages: context.messages,
          });
          const reply = {
            role: "assistant",
            content: [{ type: "text", text: "pnpm test" }],
            stopReason: "stop",
            usage: { input: 10, output: 2, cacheRead: 90, cacheWrite: 0, totalTokens: 102 },
          };
          return { result: async () => reply };
        },
      },
    } as unknown as ExtensionContext;

    // Record main-session outbound wire prefix before suggestion runs.
    ledger.record({
      label: "main-turn-1",
      sessionId: "sess-1",
      modelKey: `${model.provider}/${model.id}`,
      messages: baseMessages,
    });
    emit("context_with_system", { messages: baseMessages }, ctx);
    emit("turn_end", { message: assistantMsg, toolResults: [] }, ctx);

    const visible: Array<string | undefined> = [];
    const controller = new PromptSuggestionController(
      pi,
      env,
      () => visible.push(controller.getVisibleSuggestion()),
      () => true,
      () => true,
      hub,
    );

    controller.onBeforeAgentStart({ messageType: "user", prompt: "Fix the failing auth test in src/auth.ts" });
    controller.onAgentSettled({ aborted: false }, ctx);
    await new Promise((r) => setTimeout(r, 40));

    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]!.messages.length).toBe(4); // system + user + assistant + suggestion instruction
    expect(recordedCalls[0]!.options.sessionId).toBe("sess-1");
    expect(recordedCalls[0]!.options.cacheRetention).toBeUndefined();
    expect(controller.getVisibleSuggestion()).toBe("pnpm test");

    // PromptCacheLedger verifies zero prefix break between main turn and Mode A suggestion!
    ledger.assertClean();
    expect(validateAnthropicPayload({ messages: recordedCalls[0]!.messages })).toEqual([]);
    expect(validateGooglePayload({ messages: recordedCalls[0]!.messages })).toEqual([]);
  });

  it("converts Mode A wire snapshot AgentMessage entries via convertToLlm so custom/compaction/branch/bash messages stay KV-cache aligned", async () => {
    const cwd = makeTempDir("tea-slice-a-convert-");
    const env = { ...process.env, TEA_HOME: makeTempDir("tea-slice-a-convert-home-") };
    const { pi, emit } = createFakeExtensionPi();
    const hub = registerWireSnapshotHub(pi);

    const model = { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000, reasoning: false };
    const ledger = new PromptCacheLedger();

    const baseMessages = [
      {
        role: "system",
        content: "You are Tea.",
        toolsAdded: [{ name: "read", description: "Read file", parameters: { type: "object" } }],
        timestamp: 0,
      },
      {
        role: "compactionSummary",
        summary: "Earlier auth refactor completed.",
        tokensBefore: 12_000,
        timestamp: 25,
      },
      {
        role: "branchSummary",
        summary: "Switched from branch A to auth fix branch.",
        fromId: "leaf-old",
        timestamp: 50,
      },
      {
        role: "custom",
        customType: "tea-date-notice",
        content: "<system-reminder>Current local date: 2027-01-01.</system-reminder>",
        display: false,
        timestamp: 75,
      },
      {
        role: "bashExecution",
        command: "pnpm run typecheck",
        output: "ok",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        timestamp: 85,
        excludeFromContext: false,
      },
      {
        role: "bashExecution",
        command: "echo excluded-from-context",
        output: "hidden",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        timestamp: 90,
        excludeFromContext: true,
      },
      { role: "user", content: "Fix the failing auth test in src/auth.ts", timestamp: 100 },
    ];
    const assistantMsg = {
      role: "assistant",
      content: [{ type: "text", text: "Updated src/auth.ts. Next we should run pnpm test." }],
      stopReason: "stop",
      timestamp: 200,
    };

    // Match Pi AgentLoop's exact outbound wire prefix: transformContext -> convertToLlm -> streamSimple.
    const expectedMainTurnWirePrefix = convertToLlm(
      [...baseMessages, assistantMsg] as Parameters<typeof convertToLlm>[0],
    );
    ledger.record({
      label: "main-turn-1",
      sessionId: "sess-convert",
      modelKey: `${model.provider}/${model.id}`,
      messages: expectedMainTurnWirePrefix,
    });

    const recordedCalls: Array<{ messages: unknown[]; options: Record<string, unknown> }> = [];
    let resolveVisible!: () => void;
    const visibleReady = new Promise<void>((resolve) => {
      resolveVisible = resolve;
    });

    class FakeModelRegistry {
      private readonly target = model;

      getAll() {
        return [this.target];
      }

      hasConfiguredAuth() {
        return true;
      }

      streamSimple(_m: unknown, context: { messages: unknown[] }, options: Record<string, unknown>) {
        recordedCalls.push({ messages: context.messages, options });
        ledger.record({
          label: "prompt-suggestion-mode-a",
          sessionId: String(options.sessionId ?? ""),
          modelKey: `${this.target.provider}/${this.target.id}`,
          messages: context.messages,
        });
        return {
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: "pnpm test" }],
            stopReason: "stop",
            usage: { input: 10, output: 2, cacheRead: 120, cacheWrite: 0, totalTokens: 132 },
          }),
        };
      }
    }

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      model,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "sess-convert",
        getLeafId: () => "leaf-convert-2",
        buildContextEntries: () => [
          { type: "message", id: "m1", message: baseMessages[baseMessages.length - 1] },
          { type: "message", id: "m2", message: assistantMsg },
        ],
        getBranch: () => [
          { type: "message", id: "m1", message: baseMessages[baseMessages.length - 1] },
          { type: "message", id: "m2", message: assistantMsg },
        ],
      },
      modelRegistry: new FakeModelRegistry(),
    } as unknown as ExtensionContext;

    emit("context_with_system", { messages: baseMessages }, ctx);
    emit("turn_end", { message: assistantMsg, toolResults: [] }, ctx);

    const controller = new PromptSuggestionController(
      pi,
      env,
      () => {
        if (controller.getVisibleSuggestion() !== undefined) resolveVisible();
      },
      () => true,
      () => true,
      hub,
    );

    controller.onBeforeAgentStart({ messageType: "user", prompt: "Fix the failing auth test in src/auth.ts" });
    controller.onAgentSettled({ aborted: false }, ctx);
    await visibleReady;

    expect(recordedCalls).toHaveLength(1);
    const sentMessages = recordedCalls[0]!.messages as Array<{ role?: string }>;
    const allowedRoles = new Set(["system", "user", "assistant", "toolResult"]);
    expect(sentMessages.every((m) => typeof m.role === "string" && allowedRoles.has(m.role))).toBe(true);
    // Excluded !! bashExecution must be omitted, and all other prefix entries must match AgentLoop byte-for-byte.
    expect(sentMessages).toHaveLength(expectedMainTurnWirePrefix.length + 1);
    expect(sentMessages.slice(0, expectedMainTurnWirePrefix.length)).toEqual(expectedMainTurnWirePrefix);
    expect(JSON.stringify(sentMessages)).not.toContain("excluded-from-context");
    expect(JSON.stringify(sentMessages)).toContain("Current local date: 2027-01-01.");
    expect(JSON.stringify(sentMessages)).toContain("Earlier auth refactor completed.");
    expect(JSON.stringify(sentMessages)).toContain("Switched from branch A to auth fix branch.");
    expect(JSON.stringify(sentMessages)).toContain("pnpm run typecheck");
    expect(controller.getVisibleSuggestion()).toBe("pnpm test");

    ledger.assertClean();
    expect(validateAnthropicPayload({ messages: sentMessages })).toEqual([]);
    expect(validateOpenAiPayload({ messages: sentMessages })).toEqual([]);
  });

  it("falls back transparently to Mode B when Mode A emits a tool call, records BOTH usages, skips fallback on abstention or abort", async () => {
    const cwd = makeTempDir("tea-slice-a-fb-");
    const env = { ...process.env, TEA_HOME: makeTempDir("tea-slice-a-fb-home-") };
    const { pi, emit, usageRecords } = createFakeExtensionPi();
    const hub = registerWireSnapshotHub(pi);
    const model = { provider: "openai", id: "gpt-4o", contextWindow: 128_000, reasoning: false };

    const baseMessages = [
      { role: "system", content: "System", timestamp: 0 },
      { role: "user", content: "Check build status", timestamp: 100 },
    ];
    const assistantMsg = {
      role: "assistant",
      content: [{ type: "text", text: "Build succeeded; want to run lint?" }],
      stopReason: "stop",
      timestamp: 200,
    };

    let modeACallCount = 0;
    let modeBCallCount = 0;
    let modeABehavior: "toolCall" | "abstain" | "abort" = "toolCall";

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      model,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "",
        getLeafId: () => "leaf-fb",
        buildContextEntries: () => [
          { type: "message", id: "m1", message: baseMessages[1] },
          { type: "message", id: "m2", message: assistantMsg },
        ],
      },
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple: (_m: unknown, _context: { messages: unknown[] }, options: Record<string, unknown>) => {
          if (options.cacheRetention === "none") {
            modeBCallCount += 1;
            return {
              result: async () => ({
                role: "assistant",
                content: [{ type: "text", text: "pnpm run lint" }],
                stopReason: "stop",
                usage: { input: 20, output: 4, totalTokens: 24 },
              }),
            };
          }
          modeACallCount += 1;
          if (modeABehavior === "toolCall") {
            return {
              result: async () => ({
                role: "assistant",
                content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm run lint" } }],
                stopReason: "toolUse",
                usage: { input: 50, output: 8, totalTokens: 58 },
              }),
            };
          }
          if (modeABehavior === "abort") {
            return {
              result: async () => ({
                role: "assistant",
                content: [],
                stopReason: "aborted",
                usage: { input: 15, output: 0, totalTokens: 15 },
              }),
            };
          }
          return {
            result: async () => ({
              role: "assistant",
              content: [{ type: "text", text: "NONE" }],
              stopReason: "stop",
            }),
          };
        },
      },
    } as unknown as ExtensionContext;

    emit("context_with_system", { messages: baseMessages }, ctx);
    emit("turn_end", { message: assistantMsg, toolResults: [] }, ctx);

    const controller = new PromptSuggestionController(pi, env, () => {}, () => true, () => true, hub);
    controller.onBeforeAgentStart({ messageType: "user", prompt: "Check build status" });
    controller.onAgentSettled({ aborted: false }, ctx);
    await new Promise((r) => setTimeout(r, 40));

    expect(modeACallCount).toBe(1);
    expect(modeBCallCount).toBe(1);
    expect(controller.getVisibleSuggestion()).toBe("pnpm run lint");
    // Both Mode A (failed tool-call attempt) AND Mode B usages MUST be recorded:
    expect(usageRecords).toHaveLength(2);

    // Abstention in Mode A stops cleanly without falling back to Mode B.
    modeABehavior = "abstain";
    controller.onBeforeAgentStart({ messageType: "user", prompt: "All done" });
    controller.onAgentSettled({ aborted: false }, ctx);
    await new Promise((r) => setTimeout(r, 40));

    expect(modeACallCount).toBe(2);
    expect(modeBCallCount).toBe(1);
    expect(controller.getVisibleSuggestion()).toBeUndefined();

    // Aborted Mode A run MUST NOT fall back to Mode B.
    modeABehavior = "abort";
    controller.onBeforeAgentStart({ messageType: "user", prompt: "Cancelled" });
    controller.onAgentSettled({ aborted: false }, ctx);
    await new Promise((r) => setTimeout(r, 40));

    expect(modeACallCount).toBe(3);
    expect(modeBCallCount).toBe(1);
    expect(controller.getVisibleSuggestion()).toBeUndefined();
  });

  it("accepts contextual short replies in Mode A directly and never retries Mode B on non-retryable filtered/no-value replies", async () => {
    const cwd = makeTempDir("tea-slice-a-noretry-");
    const env = { ...process.env, TEA_HOME: makeTempDir("tea-slice-a-noretry-home-") };
    const { pi, emit, usageRecords } = createFakeExtensionPi();
    const hub = registerWireSnapshotHub(pi);
    const model = { provider: "openai", id: "gpt-4o", contextWindow: 128_000, reasoning: false };

    const baseMessages = [
      { role: "system", content: "System", timestamp: 0 },
      { role: "user", content: "Check build status", timestamp: 100 },
    ];
    const assistantMsg = {
      role: "assistant",
      content: [{ type: "text", text: "Step 1 done; ready for step 2." }],
      stopReason: "stop",
      timestamp: 200,
    };

    const modeAReplies = [
      "继续",
      "好的",
      "总结一下",
      "谢谢", // pure closing filler -> silent, NO Mode B retry
      "/commit", // disallowed slash command -> silent, NO Mode B retry
      "Check build status", // duplicate of latest user prompt -> silent, NO Mode B retry
    ];
    let modeACalls = 0;
    let modeBCalls = 0;

    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      model,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "sess-noretry",
        getLeafId: () => "leaf-nr",
        buildContextEntries: () => [
          { type: "message", id: "m1", message: baseMessages[1] },
          { type: "message", id: "m2", message: assistantMsg },
        ],
      },
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple: (_m: unknown, _context: unknown, options: Record<string, unknown>) => {
          if (options.cacheRetention === "none") {
            modeBCalls += 1;
            return {
              result: async () => ({
                role: "assistant",
                content: [{ type: "text", text: "Should never trigger Mode B" }],
                stopReason: "stop",
                usage: { input: 20, output: 4, totalTokens: 24 },
              }),
            };
          }
          modeACalls += 1;
          const text = modeAReplies.shift() ?? "NONE";
          return {
            result: async () => ({
              role: "assistant",
              content: [{ type: "text", text }],
              stopReason: "stop",
              usage: { input: 40, output: 3, cacheRead: 35, totalTokens: 78 },
            }),
          };
        },
      },
    } as unknown as ExtensionContext;

    emit("context_with_system", { messages: baseMessages }, ctx);
    emit("turn_end", { message: assistantMsg, toolResults: [] }, ctx);

    const controller = new PromptSuggestionController(pi, env, () => {}, () => true, () => true, hub);
    const observed: Array<string | undefined> = [];
    for (let i = 0; i < 6; i += 1) {
      controller.onBeforeAgentStart({ messageType: "user", prompt: `Turn ${i}` });
      controller.onAgentSettled({ aborted: false }, ctx);
      await new Promise((r) => setTimeout(r, 35));
      observed.push(controller.getVisibleSuggestion());
    }

    expect(observed).toEqual(["继续", "好的", "总结一下", undefined, undefined, undefined]);
    expect(modeACalls).toBe(6);
    expect(modeBCalls).toBe(0);
    expect(usageRecords).toHaveLength(6);

    // Multi-line assistant-voice mode confusion (ack/closing + assistant prose) STILL falls back to Mode B cleanly
    const confusedReplies = ["好的！\n我来帮你检查 auth.ts。", "Got it.\nLet me check src/auth.ts right away."];
    let confusedModeA = 0;
    let confusedModeB = 0;
    const confusedCtx = {
      ...ctx,
      cwd: makeTempDir("tea-slice-a-confused-"),
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple: (_m: unknown, _context: unknown, options: Record<string, unknown>) => {
          if (options.cacheRetention === "none") {
            confusedModeB += 1;
            return {
              result: async () => ({
                role: "assistant",
                content: [{ type: "text", text: "跑一下单测" }],
                stopReason: "stop",
                usage: { input: 20, output: 4, totalTokens: 24 },
              }),
            };
          }
          confusedModeA += 1;
          return {
            result: async () => ({
              role: "assistant",
              content: [{ type: "text", text: confusedReplies.shift() ?? "NONE" }],
              stopReason: "stop",
              usage: { input: 40, output: 10, cacheRead: 35, totalTokens: 85 },
            }),
          };
        },
      },
    } as unknown as ExtensionContext;
    const confusedController = new PromptSuggestionController(
      pi,
      { ...process.env, TEA_HOME: makeTempDir("tea-slice-a-confused-home-") },
      () => {},
      () => true,
      () => true,
      hub,
    );
    for (let i = 0; i < 2; i += 1) {
      confusedController.onBeforeAgentStart({ messageType: "user", prompt: `Confused ${i}` });
      confusedController.onAgentSettled({ aborted: false }, confusedCtx);
      await new Promise((r) => setTimeout(r, 35));
      expect(confusedController.getVisibleSuggestion()).toBe("跑一下单测");
    }
    expect(confusedModeA).toBe(2);
    expect(confusedModeB).toBe(2);
  });

  it("bypasses Mode A directly to Mode B after 2 consecutive large uncached (cacheRead === 0) responses", async () => {
    const cwd = makeTempDir("tea-slice-a-bypass-");
    const env = { ...process.env, TEA_HOME: makeTempDir("tea-slice-a-bypass-home-") };
    const { pi, emit } = createFakeExtensionPi();
    const hub = registerWireSnapshotHub(pi);
    const model = { provider: "openai", id: "gpt-4o", contextWindow: 128_000, reasoning: false };

    const largeSystem = "S".repeat(20_000); // > 4,000 estimated tokens
    const baseMessages = [
      { role: "system", content: largeSystem, timestamp: 0 },
      { role: "user", content: "Check auth tests", timestamp: 100 },
    ];
    const assistantMsg = {
      role: "assistant",
      content: [{ type: "text", text: "Tests passed." }],
      stopReason: "stop",
      timestamp: 200,
    };

    let modeACalls = 0;
    let modeBCalls = 0;
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      model,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "sess-bypass",
        getLeafId: () => "leaf-b",
        buildContextEntries: () => [
          { type: "message", id: "m1", message: baseMessages[1] },
          { type: "message", id: "m2", message: assistantMsg },
        ],
      },
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple: (_m: unknown, _context: unknown, options: Record<string, unknown>) => {
          if (options.cacheRetention === "none") {
            modeBCalls += 1;
            return {
              result: async () => ({
                role: "assistant",
                content: [{ type: "text", text: "Commit the fix" }],
                stopReason: "stop",
                usage: { input: 300, output: 5, cacheRead: 0 },
              }),
            };
          }
          modeACalls += 1;
          return {
            result: async () => ({
              role: "assistant",
              content: [{ type: "text", text: "Run pnpm lint" }],
              stopReason: "stop",
              usage: { input: 6_000, output: 5, cacheRead: 0 },
            }),
          };
        },
      },
    } as unknown as ExtensionContext;

    emit("context_with_system", { messages: baseMessages }, ctx);
    emit("turn_end", { message: assistantMsg, toolResults: [] }, ctx);

    const controller = new PromptSuggestionController(pi, env, () => {}, () => true, () => true, hub);
    for (let turn = 1; turn <= 3; turn += 1) {
      controller.onBeforeAgentStart({ messageType: "user", prompt: `Turn ${turn}` });
      controller.onAgentSettled({ aborted: false }, ctx);
      await new Promise((r) => setTimeout(r, 35));
    }

    // Turns 1 & 2 hit Mode A with cacheRead=0 -> Turn 3 bypasses straight to Mode B!
    expect(modeACalls).toBe(2);
    expect(modeBCalls).toBe(1);
    expect(controller.getVisibleSuggestion()).toBe("Commit the fix");

    // Starting a new session (onSessionStart) resets Mode A cache-miss bypass:
    controller.onSessionStart(ctx);
    controller.onBeforeAgentStart({ messageType: "user", prompt: "Fresh session turn" });
    controller.onAgentSettled({ aborted: false }, ctx);
    await new Promise((r) => setTimeout(r, 35));
    expect(modeACalls).toBe(3);

    // Mode A returning a fenced code block falls back cleanly to Mode B:
    const fbCwd = makeTempDir("tea-slice-a-fence-");
    const fbEnv = { ...process.env, TEA_HOME: makeTempDir("tea-slice-a-fence-home-") };
    let fenceModeA = 0;
    let fenceModeB = 0;
    const fenceCtx = {
      ...ctx,
      cwd: fbCwd,
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple: (_m: unknown, _context: unknown, options: Record<string, unknown>) => {
          if (options.cacheRetention === "none") {
            fenceModeB += 1;
            return { result: async () => ({ role: "assistant", content: [{ type: "text", text: "Run pnpm test" }], stopReason: "stop" }) };
          }
          fenceModeA += 1;
          return {
            result: async () => ({
              role: "assistant",
              content: [{ type: "text", text: "Here is the patch:\n```ts\nexport const ok = true;\n```" }],
              stopReason: "stop",
            }),
          };
        },
      },
    } as unknown as ExtensionContext;
    const fenceController = new PromptSuggestionController(pi, fbEnv, () => {}, () => true, () => true, hub);
    fenceController.onBeforeAgentStart({ messageType: "user", prompt: "Fix bug" });
    fenceController.onAgentSettled({ aborted: false }, fenceCtx);
    await new Promise((r) => setTimeout(r, 35));
    expect(fenceModeA).toBe(1);
    expect(fenceModeB).toBe(1);
    expect(fenceController.getVisibleSuggestion()).toBe("Run pnpm test");
  });

  it("preserves thinkingLevel for reasoning models in Mode A stream options and rejects stale/unclosed snapshots", () => {
    const opts = buildSamePrefixSuggestionStreamOptions(
      { reasoning: true },
      "sess-r",
      "medium",
      new AbortController().signal,
    );
    expect(opts.reasoning).toBe("medium");
    expect(opts.maxTokens).toBeUndefined();
    expect(opts.sessionId).toBe("sess-r");

    const openToolPlan = resolveSamePrefixSuggestionPlan({
      snapshot: {
        sessionId: "sess-1",
        modelKey: "anthropic/claude-sonnet-4-5",
        thinkingLevel: "low",
        capturedAtMs: Date.now(),
        messages: [
          { role: "system", content: "sys" },
          { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }] },
        ],
      },
      modelSource: "session",
      sessionModel: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
      targetModel: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
      sessionId: "sess-1",
      thinkingLevel: "low",
    });
    expect(openToolPlan.ok).toBe(false);
  });
});

describe("Slice A: Parallel Warmup Gate + AIMD 429 Adaptive Backoff", () => {
  it("primes task #0 until first LLM activity before releasing workers #1..N", async () => {
    const holds = new HoldRegistry();
    const launchOrder: string[] = [];

    const makeResult = (req: SubagentRequest): SubagentResult => ({
      status: "completed",
      summary: `ok:${req.prompt}`,
      turnsUsed: 1,
      durationMs: 10,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
    });

    const sharedModel = {
      provider: "anthropic",
      id: "claude-sonnet-4",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
    };

    const promise = runParallelReadonlySubagents({
      maxConcurrency: 3,
      warmupTimeoutMs: 5_000,
      staggerMs: 5,
      tasks: [
        { id: "t1", request: { prompt: "p1", cwd: "/tmp", agentDir: "/tmp", model: sharedModel } },
        { id: "t2", request: { prompt: "p2", cwd: "/tmp", agentDir: "/tmp", model: sharedModel } },
        { id: "t3", request: { prompt: "p3", cwd: "/tmp", agentDir: "/tmp", model: sharedModel } },
      ],
      runner: async (req) => {
        launchOrder.push(req.prompt);
        if (req.prompt === "p1") {
          const gate = await holds.hold("p1-first-token").arrive();
          expect(gate.action).toBe("release");
          req.onActivity?.({ kind: "text_delta", turn: 1, preview: "warming" });
          await holds.hold("p1-finish").arrive();
        }
        return makeResult(req);
      },
    });

    await holds.hold("p1-first-token").reached();
    await new Promise((r) => setTimeout(r, 25));
    // Workers #1 and #2 MUST NOT have started before task #0 emits its first token!
    expect(launchOrder).toEqual(["p1"]);

    holds.hold("p1-first-token").release();
    await new Promise((r) => setTimeout(r, 40));
    // Once first token fires, workers #1 and #2 launch while p1 is still running!
    expect(launchOrder).toEqual(["p1", "p2", "p3"]);

    holds.hold("p1-finish").release();
    const res = await promise;
    holds.assertAllSettled();
    expect(res.completed).toBe(3);
    expect(res.results.map((r) => r.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("requeues transient HTTP 429 rate-limit failures in-place while accumulating usage and preserving mutated across retries", async () => {
    const attempts = new Map<string, number>();
    const res = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      warmupTimeoutMs: 20,
      staggerMs: 0,
      retryBaseDelayMs: 5,
      maxRateLimitRetries: 2,
      tasks: [
        { id: "a", request: { prompt: "a", cwd: "/tmp", agentDir: "/tmp" } },
        { id: "b", request: { prompt: "b", cwd: "/tmp", agentDir: "/tmp" } },
      ],
      runner: async (req) => {
        const n = (attempts.get(req.prompt) ?? 0) + 1;
        attempts.set(req.prompt, n);
        if (req.prompt === "b" && n === 1) {
          return {
            status: "error",
            summary: "",
            error: "HTTP 429 Too Many Requests (retry-after: 5ms)",
            turnsUsed: 1,
            durationMs: 5,
            toolsAllowed: ["read"],
            capability: "readonly",
            loadedSkills: [],
            mutated: true,
            usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 0, cost: 0.01 },
          };
        }
        return {
          status: "completed",
          summary: `done-${req.prompt}-${n}`,
          turnsUsed: 1,
          durationMs: 5,
          toolsAllowed: ["read"],
          capability: "readonly",
          loadedSkills: [],
          mutated: false,
          usage: { input: 50, output: 20, cacheRead: 10, cacheWrite: 0, cost: 0.005 },
        };
      },
    });

    expect(res.completed).toBe(2);
    expect(res.failed).toBe(0);
    expect(attempts.get("b")).toBe(2);
    const taskB = res.results[1]!.result;
    expect(taskB.summary).toBe("done-b-2");
    expect(taskB.mutated).toBe(true);
    expect(taskB.usage?.input).toBe(150);
    expect(taskB.usage?.output).toBe(30);
    expect(taskB.usage?.cacheRead).toBe(30);
    expect(taskB.usage?.cost).toBeCloseTo(0.015, 6);
  });
});

describe("Slice A: Wire Oracles (PromptCacheLedger, Provider Validators, Deterministic Chunker) & /btw", () => {
  it("catches unexplained prefix breaks and validates Anthropic/OpenAI/Google wire constraints", () => {
    const ledger = new PromptCacheLedger();
    const sys = {
      role: "system",
      content: "Base prompt",
      toolsAdded: [{ name: "read", description: "Read", parameters: { type: "object" } }],
    };
    const u1 = { role: "user", content: [{ type: "text", text: "Hello" }] };
    const a1 = { role: "assistant", content: [{ type: "text", text: "Hi" }] };
    const u2 = { role: "user", content: [{ type: "text", text: "Next" }] };

    const testModel = "test/model";
    ledger.record({ sessionId: "s1", modelKey: testModel, messages: [sys, u1] });
    ledger.record({ sessionId: "s1", modelKey: testModel, messages: [sys, u1, a1, u2] });
    ledger.assertClean();

    // Mutating system prompt without declaring an expected break fails loudly:
    ledger.record({
      sessionId: "s1",
      modelKey: testModel,
      messages: [{ ...sys, content: "Mutated prompt" }, u1, a1, u2],
    });
    expect(() => ledger.assertClean()).toThrow(/Unexplained header/);

    // Provider wire-acceptance validators catch real HTTP-400 hazards:
    const badPairing = validateMessagePairing([
      { role: "toolResult", toolCallId: "orphan-1", content: [{ type: "text", text: "x" }] },
    ]);
    expect(badPairing.some((p) => p.code === "orphan_tool_result")).toBe(true);

    const badAnthropic = validateAnthropicPayload({
      messages: [
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "hmm", cache_control: { type: "ephemeral" } }],
        },
      ],
    });
    expect(badAnthropic.some((p) => p.code === "anthropic_thinking_cache_control")).toBe(true);

    const badOpenAi = validateOpenAiPayload({
      messages: [
        { role: "assistant", content: [{ type: "toolCall", id: "x".repeat(65), name: "read", arguments: "not-obj" }] },
      ],
    });
    expect(badOpenAi.some((p) => p.code === "openai_invalid_call_id")).toBe(true);
    expect(badOpenAi.some((p) => p.code === "openai_non_object_tool_args")).toBe(true);

    const badGoogle = validateGooglePayload({
      messages: [
        { role: "user", content: "one" },
        { role: "user", content: "two" },
      ],
      thinkingConfig: { thinkingLevel: "low", thinkingBudget: 1024 },
    });
    expect(badGoogle.some((p) => p.code === "consecutive_user_turns")).toBe(true);
    expect(badGoogle.some((p) => p.code === "google_conflicting_thinking_config")).toBe(true);

    // Deterministic seeded byte chunker reconstructs UTF-8 payloads identically across runs:
    const payload = "data: {\"delta\":\"你好世界🚀\"}\n\n";
    const c1 = splitBytesDeterministically(payload, 42, 5);
    const c2 = splitBytesDeterministically(payload, 42, 5);
    expect(c1.length).toBeGreaterThan(3);
    expect(c1.map((b) => [...b])).toEqual(c2.map((b) => [...b]));
    const decoded = new TextDecoder().decode(Buffer.concat(c1));
    expect(decoded).toBe(payload);
  });

  it("verifies /btw readonly preserves parent system+tools prefix verbatim and adds cache-visibility note", async () => {
    const cwd = makeTempDir("tea-slice-a-btw-");
    const agentDir = makeTempDir("tea-slice-a-btw-agent-");
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");

    const parentSystem = {
      role: "system",
      content: "Parent System Prompt",
      toolsAdded: [
        { name: "read", description: "Read", parameters: { type: "object" } },
        { name: "bash", description: "Run shell", parameters: { type: "object" } },
      ],
      timestamp: 0,
    };
    const parentUser = { role: "user", content: [{ type: "text", text: "Check src/index.ts" }], timestamp: 10 };
    const parentAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "Checked." }],
      stopReason: "stop",
      timestamp: 20,
    };

    const ledger = new PromptCacheLedger();
    ledger.record({
      label: "parent",
      sessionId: "parent-sess",
      modelKey: `${model.provider}/${model.id}`,
      messages: [parentSystem, parentUser, parentAssistant],
    });

    let capturedBtwMessages: unknown[] = [];
    const side = await createBtwSideSession({
      cwd,
      agentDir,
      mode: "readonly",
      modelRuntime: runtime,
      model,
      parentSessionId: "parent-sess",
      guardrails: {
        readonly: false,
        gitWriteAuth: false,
        secretDrop: true,
        protectedPaths: [],
        protectWorkflowState: true,
      },
      readonlyModeEnabled: false,
      mainEntries: [
        { type: "message", id: "e0", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: parentSystem },
        { type: "message", id: "e1", parentId: "e0", timestamp: "2026-01-01T00:00:01Z", message: parentUser },
        { type: "message", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:02Z", message: parentAssistant },
      ],
      mainLeafId: "e2",
      streamFn: ((_m: unknown, ctx: { messages: unknown[] }, opts: { sessionId?: string }) => {
        capturedBtwMessages = ctx.messages;
        ledger.record({
          label: "btw-readonly",
          sessionId: opts?.sessionId,
          modelKey: `${model.provider}/${model.id}`,
          messages: ctx.messages,
        });
        const msg = {
          role: "assistant",
          content: [{ type: "text", text: "Read-only explanation." }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: msg };
            yield { type: "done", reason: "stop", message: msg };
          },
          result: async () => msg,
        };
      }) as never,
    });

    try {
      const reply = await side.ask("Why did we export X?");
      expect(reply).toContain("Read-only explanation.");
      // PromptCacheLedger confirms byte-identical parent system+tools+history prefix!
      ledger.assertClean();
      const boundaryText = JSON.stringify(capturedBtwMessages);
      expect(boundaryText).toContain("prompt-cache compatibility");
    } finally {
      side.dispose();
    }
  });
});
