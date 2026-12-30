import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { AdvisorModelDescriptor } from "../../src/core/config/advisor/config.js";
import type { AdvisorStreamLike, AdvisorStreamMessageLike } from "../../src/core/config/advisor/engine.js";
import { renderAdvisorCallLines, renderAdvisorResultLines } from "../../src/core/config/advisor/render.js";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
} from "../../src/core/subagent/subagent-isolation.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import {
  ADVISOR_MANUAL_MESSAGE_TYPE,
  ADVISOR_NOTICE_MESSAGE_TYPE,
  ADVISOR_OVERRIDE_ENTRY_TYPE,
} from "../../src/extensions/router/advisor/state.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeModelRegistry {
  readonly calls: Array<{ modelRef: string; prompt: string }> = [];
  private readonly models: readonly AdvisorModelDescriptor[];
  private readonly authed: ReadonlySet<string>;
  private readonly replyText: string;

  constructor(models: readonly AdvisorModelDescriptor[], authed: readonly string[], replyText = "Check invariant X first.") {
    this.models = models;
    this.authed = new Set(authed);
    this.replyText = replyText;
  }

  getAll(): ReadonlyArray<AdvisorModelDescriptor> {
    return this.models;
  }

  hasConfiguredAuth(model: AdvisorModelDescriptor): boolean {
    return this.authed.has(model.provider);
  }

  streamSimple(
    model: AdvisorModelDescriptor,
    context: { systemPrompt: string; messages: Array<{ role: "user"; content: string; timestamp: number }> },
  ): AdvisorStreamLike {
    this.calls.push({ modelRef: `${model.provider}/${model.id}`, prompt: context.messages[0]?.content ?? "" });
    const msg: AdvisorStreamMessageLike = {
      stopReason: "stop",
      content: [{ type: "text", text: this.replyText }],
      usage: { input: 500, output: 80, cost: { total: 0.01 } },
    };
    return { result: async () => msg };
  }
}

interface MockHarness {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly tools: Map<string, Record<string, unknown>>;
  readonly commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>;
  readonly handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
  readonly entries: Array<Record<string, unknown>>;
  readonly sentMessages: Array<{ msg: Record<string, unknown>; opts?: Record<string, unknown> }>;
  readonly usageRecords: Array<Record<string, unknown>>;
  readonly notifications: Array<{ text: string; level?: string }>;
  readonly statuses: Map<string, string | undefined>;
}

function createHarness(cwd: string, registry: FakeModelRegistry, mainModel: AdvisorModelDescriptor): MockHarness {
  const tools = new Map<string, Record<string, unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const entries: Array<Record<string, unknown>> = [];
  const sentMessages: Array<{ msg: Record<string, unknown>; opts?: Record<string, unknown> }> = [];
  const usageRecords: Array<Record<string, unknown>> = [];
  const notifications: Array<{ text: string; level?: string }> = [];
  const statuses = new Map<string, string | undefined>();

  const pi = {
    on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(def: Record<string, unknown>) {
      tools.set(String(def.name), def);
    },
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, def);
    },
    registerMessageRenderer() {},
    registerToolRenderer() {},
    registerMarkdownTransformer() {},
    registerShortcut() {},
    registerVirtualModel() {},
    unregisterVirtualModel() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(msg: Record<string, unknown>, opts?: Record<string, unknown>) {
      sentMessages.push({ msg, opts });
      entries.push({ type: "custom_message", ...msg });
    },
    appendUsage(rec: Record<string, unknown>) {
      usageRecords.push(rec);
    },
    events: { on: () => {}, off: () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    model: mainModel,
    modelRegistry: registry,
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
      buildContextEntries: () => entries,
    },
    ui: {
      notify(text: string, level?: string) {
        notifications.push({ text, level });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
      setWidget() {},
    },
  } as unknown as ExtensionContext;

  return { pi, ctx, tools, commands, handlers, entries, sentMessages, usageRecords, notifications, statuses };
}

describe("advisor extension self-check", () => {
  const opus: AdvisorModelDescriptor = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true, contextWindow: 200_000 };
  const sonnet: AdvisorModelDescriptor = { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: true, contextWindow: 200_000 };

  it("registers static advisor tool, excludes advisor from subagents/btw, and emits notices only on state transitions without touching systemPrompt", async () => {
    const teaHome = makeTempDir("tea-adv-ext-home-");
    const repo = makeTempDir("tea-adv-ext-repo-");
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        team: { advisor: { model: "anthropic/claude-opus-4-6", effort: "high" } },
        advisor: { enabled: true, maxCallsPerTurn: 1 },
        guardrails: { runawayGuard: { enabled: true, threshold: 2 } },
      }),
      "utf8",
    );

    const registry = new FakeModelRegistry([opus, sonnet], ["anthropic"]);
    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome, TEA_NO_AUTO_UPDATE: "1" };
    const h = createHarness(repo, registry, sonnet);
    registerTeaBuiltinExtensions(h.pi, env);

    expect(h.tools.has("advisor")).toBe(true);
    expect(h.commands.has("advisor")).toBe(true);
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("advisor");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("advisor");

    for (const fn of h.handlers.get("session_start") ?? []) fn({}, h.ctx);
    expect(h.statuses.get("tea-advisor")).toContain("claude-opus-4-6");

    const runBeforeAgentStart = () => {
      const results: unknown[] = [];
      for (const fn of h.handlers.get("before_agent_start") ?? []) {
        const r = fn({ systemPromptOptions: { contextFiles: [], skills: [], sections: {} } }, h.ctx);
        if (r) results.push(r);
      }
      return results;
    };

    const firstStart = runBeforeAgentStart();
    for (const r of firstStart) {
      expect((r as Record<string, unknown>).systemPrompt).toBeUndefined();
    }
    const advisorNotice = firstStart.find(
      (r) => (r as { message?: { customType?: string } }).message?.customType === ADVISOR_NOTICE_MESSAGE_TYPE,
    );
    expect(advisorNotice).toBeDefined();

    // Calling before_agent_start again with unchanged state must NOT re-emit tea-advisor-notice
    const secondStart = runBeforeAgentStart();
    expect(
      secondStart.some((r) => (r as { message?: { customType?: string } }).message?.customType === ADVISOR_NOTICE_MESSAGE_TYPE),
    ).toBe(false);

    // Runaway guard appends advisor hint while quota remains
    let toolResultOut: { content?: Array<{ text?: string }> } | undefined;
    for (let i = 0; i < 2; i += 1) {
      for (const fn of h.handlers.get("tool_result") ?? []) {
        const res = fn(
          { toolName: "bash", input: { command: "pnpm test" }, isError: true, content: [{ type: "text", text: "fail" }] },
          h.ctx,
        ) as { content?: Array<{ text?: string }> } | undefined;
        if (res) toolResultOut = res;
      }
    }
    const hintText = toolResultOut?.content?.map((c) => c.text ?? "").join("\n") ?? "";
    expect(hintText).toContain("<tea-runaway-hint>");
    expect(hintText).toContain('consulting the "advisor" tool');

    // Execute advisor tool: first call succeeds, second in same turn hits maxCallsPerTurn=1
    const advisorTool = h.tools.get("advisor") as {
      execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean; details?: unknown }>;
    };
    const r1 = await advisorTool.execute("tc-1", { question: "Check locking", situation: "review" }, undefined, undefined, h.ctx);
    expect(r1.isError).toBeFalsy();
    expect(r1.content[0]?.text).toBe("Check invariant X first.");
    expect(h.usageRecords.some((u) => u.kind === "advisor")).toBe(true);

    const r2 = await advisorTool.execute("tc-2", { question: "Another question" }, undefined, undefined, h.ctx);
    expect(r2.isError).toBe(true);
    expect(r2.content[0]?.text).toContain("per-turn limit reached");
  });

  it("supports /advisor off, /advisor ask without consuming autonomous quota, and /advisor reset", async () => {
    const teaHome = makeTempDir("tea-adv-cmd-home-");
    const repo = makeTempDir("tea-adv-cmd-repo-");
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        team: { advisor: "anthropic/claude-opus-4-6" },
        advisor: { enabled: false, maxCallsPerTurn: 1 },
      }),
      "utf8",
    );

    const registry = new FakeModelRegistry([opus, sonnet], ["anthropic"], "Manual advice: isolate the state transition.");
    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome, TEA_NO_AUTO_UPDATE: "1" };
    const h = createHarness(repo, registry, sonnet);
    registerTeaBuiltinExtensions(h.pi, env);

    const cmd = h.commands.get("advisor")!;
    // Manual /advisor ask works even when autonomous enabled=false, and uses triggerTurn: false
    await cmd.handler("ask Is this branch transition safe?", h.ctx);
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]?.msg.customType).toBe(ADVISOR_MANUAL_MESSAGE_TYPE);
    expect(h.sentMessages[0]?.opts?.triggerTurn).toBe(false);
    expect(h.usageRecords.some((u) => u.kind === "advisor")).toBe(true);

    // Enable via /advisor on, check status, then /advisor off and /advisor reset
    await cmd.handler("on", h.ctx);
    expect(h.entries.some((e) => e.customType === ADVISOR_OVERRIDE_ENTRY_TYPE)).toBe(true);
    await cmd.handler("status", h.ctx);
    expect(h.notifications.some((n) => n.text.includes("Advisor: active"))).toBe(true);
    await cmd.handler("off", h.ctx);
    expect(h.statuses.get("tea-advisor")).toBeUndefined();
    await cmd.handler("reset", h.ctx);
    expect(h.notifications.some((n) => n.text.includes("Advisor reset to team config"))).toBe(true);
  });

  it("sanitizes terminal escapes and avoids duplicate call+result headers in rendered cards", () => {
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const callLines = renderAdvisorCallLines(
      { question: "Bad \u001b[31mCSI\u001b[0m and \u202eBiDi" },
      { modelRef: "anthropic/claude-opus-4-6", effort: "high", phase: "summarizing", durationMs: 1200 },
      100,
      theme,
    );
    expect(callLines.join("\n")).not.toContain("\u001b[");
    expect(callLines.join("\n")).not.toContain("\u202e");

    const collapsed = renderAdvisorResultLines(
      { modelRef: "anthropic/claude-opus-4-6", durationMs: 2400, inputTokens: 1200, outputTokens: 180, costUsd: 0.02 },
      "Primary recommendation\nSecond line details",
      false,
      80,
      theme,
    );
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]).toContain("claude-opus-4-6");
    expect(collapsed[1]).toContain("Primary recommendation");
    expect(collapsed[1]).toContain("(ctrl+o to expand)");

    const expanded = renderAdvisorResultLines(
      {
        modelRef: "anthropic/claude-opus-4-6",
        question: "Check concurrency",
        situation: "review",
        durationMs: 2400,
        contextStats: {
          packedChars: 12_000,
          budgetChars: 48_000,
          recentTurns: 3,
          earlierTurns: 4,
          summaryMode: "llm",
          summaryModelRef: "openai/gpt-5-mini",
          redactedSecretsCount: 0,
        },
      },
      "Primary recommendation\nSecond line details",
      true,
      120,
      theme,
    );
    expect(expanded.join("\n")).toContain("summarized via openai/gpt-5-mini");
    expect(expanded.join("\n")).toContain("Second line details");
  });

  it("preserves branch model/effort across /advisor off -> on/ask, clears stale effort for non-reasoning models, suppresses duplicate partial headers, guards picker races, and stays idempotent across /reload", async () => {
    const teaHome = makeTempDir("tea-adv-regress-home-");
    const repo = makeTempDir("tea-adv-regress-repo-");
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ guardrails: { runawayGuard: { enabled: true, threshold: 2 } } }),
      "utf8",
    );

    const mini: AdvisorModelDescriptor = { provider: "openai", id: "gpt-5-mini", reasoning: false, contextWindow: 128_000 };
    const registry = new FakeModelRegistry([opus, sonnet, mini], ["anthropic", "openai"], "Kept override advice.");
    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome, TEA_NO_AUTO_UPDATE: "1" };
    const h = createHarness(repo, registry, sonnet);
    registerTeaBuiltinExtensions(h.pi, env);

    const cmd = h.commands.get("advisor")!;
    // Set branch override with effort, then toggle off -> ask -> on must keep branch model & effort
    await cmd.handler("anthropic/claude-opus-4-6 high", h.ctx);
    await cmd.handler("off", h.ctx);
    await cmd.handler("ask Still remembers branch model?", h.ctx);
    expect(h.sentMessages).toHaveLength(1);
    expect(registry.calls[registry.calls.length - 1]?.modelRef).toBe("anthropic/claude-opus-4-6");

    await cmd.handler("on", h.ctx);
    expect(h.statuses.get("tea-advisor")).toBe("advisor: claude-opus-4-6·high");

    // Switching to non-reasoning model clears stale effort
    await cmd.handler("openai/gpt-5-mini", h.ctx);
    expect(h.statuses.get("tea-advisor")).toBe("advisor: gpt-5-mini");

    // Registered tool renderCall + renderResult must NOT duplicate headers during isPartial: true OR false
    const advisorTool = h.tools.get("advisor") as {
      renderCall: (args: unknown, theme: unknown, context: { state: Record<string, unknown>; outputPad: number }) => { render(w: number): string[] };
      renderResult: (result: unknown, opts: { isPartial: boolean; expanded: boolean }, theme: unknown, context: { state: Record<string, unknown>; outputPad: number }) => { render(w: number): string[] };
    };
    const sharedState: Record<string, unknown> = {};
    const theme = { fg: (_c: string, t: string) => t };
    const callComp = advisorTool.renderCall({ question: "Check lock" }, theme, { state: sharedState, outputPad: 1 });
    expect(callComp.render(100).length).toBeGreaterThan(0);

    const partialComp = advisorTool.renderResult(
      { content: [{ type: "text", text: "consulting" }], details: { modelRef: "openai/gpt-5-mini", phase: "consulting" } },
      { isPartial: true, expanded: false },
      theme,
      { state: sharedState, outputPad: 1 },
    );
    expect(partialComp.render(100).length).toBeGreaterThan(0);
    expect(callComp.render(100)).toEqual([]); // call header suppressed during partial result

    const finalComp = advisorTool.renderResult(
      { content: [{ type: "text", text: "Final advice" }], details: { modelRef: "openai/gpt-5-mini" } },
      { isPartial: false, expanded: false },
      theme,
      { state: sharedState, outputPad: 1 },
    );
    const finalLines = finalComp.render(100);
    expect(finalLines).toHaveLength(2);
    expect(finalLines[1]).toContain("Final advice");
    expect(callComp.render(100)).toEqual([]);

    // Runaway guard must NOT suggest consulting advisor when advisor itself is the failing tool
    let selfErrOut: { content?: Array<{ text?: string }> } | undefined;
    for (let i = 0; i < 2; i += 1) {
      for (const fn of h.handlers.get("tool_result") ?? []) {
        const res = fn(
          { toolName: "advisor", input: { question: "q" }, isError: true, content: [{ type: "text", text: "err" }] },
          h.ctx,
        ) as { content?: Array<{ text?: string }> } | undefined;
        if (res) selfErrOut = res;
      }
    }
    const selfHintText = selfErrOut?.content?.map((c) => c.text ?? "").join("\n") ?? "";
    expect(selfHintText).toContain("<tea-runaway-hint>");
    expect(selfHintText).not.toContain('consulting the "advisor" tool');

    // Interactive picker abort on session_tree must prevent writing stale branch override
    let resolveSelect!: (value: string | undefined) => void;
    (h.ctx.ui as unknown as { select: (...args: unknown[]) => Promise<string | undefined> }).select = () =>
      new Promise<string | undefined>((resolve) => {
        resolveSelect = resolve;
      });
    const entriesBeforePicker = h.entries.length;
    const pickerPromise = cmd.handler("", h.ctx);
    // Simulate session_tree firing while picker is awaiting user input
    for (const fn of h.handlers.get("session_tree") ?? []) fn({}, h.ctx);
    resolveSelect?.("openai/gpt-5-mini");
    await pickerPromise;
    expect(h.entries.length).toBe(entriesBeforePicker);

    // /reload idempotency: restoring announced notice key prevents duplicate tea-advisor-notice
    const beforeFirst = h.handlers
      .get("before_agent_start")
      ?.map((fn) => fn({ systemPromptOptions: { contextFiles: [], skills: [], sections: {} } }, h.ctx))
      .find((r) => (r as { message?: { customType?: string } } | undefined)?.message?.customType === ADVISOR_NOTICE_MESSAGE_TYPE) as
      | { message?: Record<string, unknown> }
      | undefined;
    expect(beforeFirst?.message).toBeDefined();
    h.entries.push({ type: "custom_message", ...beforeFirst!.message });

    // Re-register extension simulating /reload against same branch entries
    const h2 = createHarness(repo, registry, sonnet);
    h2.entries.push(...h.entries);
    registerTeaBuiltinExtensions(h2.pi, env);
    expect(h2.tools.get("advisor")?.exposure).toBe("model-only");
    expect((h2.tools.get("advisor")?.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint).toBe(true);
    for (const fn of h2.handlers.get("session_start") ?? []) fn({}, h2.ctx);
    const afterReloadNotices = (h2.handlers.get("before_agent_start") ?? [])
      .map((fn) => fn({ systemPromptOptions: { contextFiles: [], skills: [], sections: {} } }, h2.ctx))
      .filter((r) => (r as { message?: { customType?: string } } | undefined)?.message?.customType === ADVISOR_NOTICE_MESSAGE_TYPE);
    expect(afterReloadNotices).toHaveLength(0);
  });

  it("validates /advisor help/flags/trailing args, supports Esc & /advisor cancel for /advisor ask, and covers GA lifecycle & error paths", async () => {
    const teaHome = makeTempDir("tea-adv-ga-home-");
    const repo = makeTempDir("tea-adv-ga-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        team: { advisor: { model: "anthropic/claude-opus-4-6", effort: "high" } },
        advisor: { enabled: true, maxCallsPerTurn: 1 },
      }),
    );

    const opus: AdvisorModelDescriptor = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
    const mini: AdvisorModelDescriptor = { provider: "openai", id: "gpt-5-mini", reasoning: true };
    const nonReason: AdvisorModelDescriptor = { provider: "openai", id: "gpt-4o-mini", reasoning: false };
    const unauthed: AdvisorModelDescriptor = { provider: "google", id: "gemini-2.5-pro", reasoning: true };
    const virtualModel: AdvisorModelDescriptor = { provider: "tea", id: "auto", api: "pi-virtual", reasoning: true };

    let nextStreamBehavior: "ok" | "hang" | "error" = "ok";
    let lastSignal: AbortSignal | undefined;
    let resolveHang: ((msg: AdvisorStreamMessageLike) => void) | undefined;

    class ControllableRegistry {
      getAll() { return [opus, mini, nonReason, unauthed, virtualModel]; }
      hasConfiguredAuth(m: AdvisorModelDescriptor) { return m.provider === "anthropic" || m.provider === "openai"; }
      streamSimple(_m: AdvisorModelDescriptor, _ctx: unknown, opts?: { signal?: AbortSignal }): AdvisorStreamLike {
        lastSignal = opts?.signal;
        if (nextStreamBehavior === "error") {
          return { result: async () => { throw new Error("upstream boom"); } };
        }
        if (nextStreamBehavior === "hang") {
          return {
            result: () =>
              new Promise<AdvisorStreamMessageLike>((resolve, reject) => {
                resolveHang = resolve;
                const onAbort = () => reject(new Error("aborted"));
                if (opts?.signal?.aborted) onAbort();
                else opts?.signal?.addEventListener("abort", onAbort, { once: true });
              }),
          };
        }
        return {
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: "Solid advice." }],
            usage: { input: 200, output: 40, cost: { total: 0.004 } },
          }),
        };
      }
    }

    const registry = new ControllableRegistry();
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome };
    const h = createHarness(repo, registry as unknown as FakeModelRegistry, mini);
    registerTeaBuiltinExtensions(h.pi, env);
    const cmd = h.commands.get("advisor")!;
    const advisorTool = h.tools.get("advisor") as {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
        onUpdate?: (u: unknown) => void,
        ctx?: ExtensionContext,
      ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    };

    // 1) help / -h / --help show info usage without model lookup error; trailing args on help/status/off/reset/cancel warn with zero mutation
    for (const flag of ["help", "-h", "--help"]) {
      h.notifications.length = 0;
      await cmd.handler(flag, h.ctx);
      expect(h.notifications.at(-1)?.level).toBe("info");
      expect(h.notifications.at(-1)?.text).toContain("Usage: /advisor");
    }
    const entriesBeforeTrailing = h.entries.length;
    for (const bad of ["help extra", "status extra", "off help", "reset help", "cancel extra"]) {
      h.notifications.length = 0;
      await cmd.handler(bad, h.ctx);
      expect(h.notifications.at(-1)?.level).toBe("warning");
      expect(h.notifications.at(-1)?.text).toContain("Usage: /advisor");
    }
    expect(h.entries.length).toBe(entriesBeforeTrailing);

    // 2) `/advisor on <provider/model> [effort]` configures and enables the specified model instead of silently activating stale model
    await cmd.handler("on openai/gpt-5-mini high", h.ctx);
    expect(h.notifications.at(-1)?.text).toContain("openai/gpt-5-mini (high)");

    // 3) Fail-closed /advisor errors: unauthenticated, virtual, unsupported effort
    h.notifications.length = 0;
    await cmd.handler("google/gemini-2.5-pro", h.ctx);
    expect(h.notifications.at(-1)?.level).toBe("error");
    h.notifications.length = 0;
    await cmd.handler("tea/auto", h.ctx);
    expect(h.notifications.at(-1)?.level).toBe("error");
    h.notifications.length = 0;
    await cmd.handler("openai/gpt-5-mini max", h.ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.text).toMatch(/not supported/i);

    // 4) Interactive TUI `/advisor ask` mounts inline capturesViewportInput panel and cancels cleanly on legacy Esc, Kitty CSI-u Esc, and Kitty CSI-u Ctrl+C; clamps narrow widths
    nextStreamBehavior = "hang";
    let mountedCapturesViewport = false;
    let renderedHint40 = "";
    let renderedLine8 = "";
    for (const cancelSeq of ["\u001b", "\u001b[27u", "\u001b[99;5u"]) {
      (h.ctx.ui as unknown as { custom: unknown }).custom = async <T,>(
        factory: (
          tui: { requestRender(): void },
          theme: unknown,
          kb: unknown,
          done: (v: T) => void,
        ) => { capturesViewportInput?: boolean; render(w: number): string[]; handleInput(d: string): void; dispose?(): void },
      ): Promise<T> =>
        await new Promise<T>((resolve) => {
          const comp = factory(
            { requestRender() {} },
            { fg: (_c: string, s: string) => s },
            {},
            (v) => resolve(v),
          );
          mountedCapturesViewport = comp.capturesViewportInput === true;
          renderedHint40 = comp.render(40).join("\n");
          renderedLine8 = comp.render(8)[0] ?? "";
          queueMicrotask(() => comp.handleInput(cancelSeq));
        });

      await cmd.handler("ask Should we use a ring buffer?", h.ctx);
      expect(mountedCapturesViewport).toBe(true);
      expect(renderedHint40).toContain("Esc cancel");
      expect(renderedHint40.length).toBeLessThanOrEqual(40);
      expect(renderedLine8.length).toBeLessThanOrEqual(8);
      expect(lastSignal?.aborted).toBe(true);
      expect(h.notifications.at(-1)?.level).toBe("info");
      expect(h.notifications.at(-1)?.text).toMatch(/aborted/i);
    }

    // 5) Non-custom `/advisor ask` can be cancelled via `/advisor cancel`, rejects concurrent ask, and aborts on session_tree & session_shutdown
    delete (h.ctx.ui as unknown as Record<string, unknown>).custom;
    const inFlight1 = cmd.handler("ask First in-flight", h.ctx);
    h.notifications.length = 0;
    await cmd.handler("ask Second concurrent", h.ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.text).toMatch(/already in progress/i);
    await cmd.handler("cancel", h.ctx);
    await inFlight1;
    expect(lastSignal?.aborted).toBe(true);

    const inFlightTree = cmd.handler("ask Cancel on tree", h.ctx);
    for (const fn of h.handlers.get("session_tree") ?? []) fn({}, h.ctx);
    await inFlightTree;
    expect(lastSignal?.aborted).toBe(true);

    const inFlightShutdown = cmd.handler("ask Cancel on shutdown", h.ctx);
    for (const fn of h.handlers.get("session_shutdown") ?? []) fn({}, h.ctx);
    await inFlightShutdown;
    expect(lastSignal?.aborted).toBe(true);
    expect(h.statuses.get("tea-advisor")).toBeUndefined();
    void resolveHang;

    // 6) Lifecycle: on -> off notice, turn-2 quota reset, session_compact
    nextStreamBehavior = "ok";
    await cmd.handler("reset", h.ctx);
    const startEvt = () => ({ systemPromptOptions: { contextFiles: [], skills: [], sections: {} } });
    const start1Notice = (h.handlers.get("before_agent_start") ?? [])
      .map((fn) => fn(startEvt(), h.ctx))
      .find((r) => (r as { message?: { customType?: string } } | undefined)?.message?.customType === ADVISOR_NOTICE_MESSAGE_TYPE) as
      | { message?: Record<string, unknown> }
      | undefined;
    expect(start1Notice?.message).toBeDefined();
    h.entries.push({ type: "custom_message", ...start1Notice!.message });
    const call1 = await advisorTool.execute("t1", { question: "First call" }, undefined, undefined, h.ctx);
    expect(call1.isError).toBeUndefined();
    const call2OverQuota = await advisorTool.execute("t2", { question: "Over quota" }, undefined, undefined, h.ctx);
    expect(call2OverQuota.isError).toBe(true);
    // Next turn before_agent_start resets callsThisTurn
    for (const fn of h.handlers.get("before_agent_start") ?? []) fn(startEvt(), h.ctx);
    const call3NextTurn = await advisorTool.execute("t3", { question: "Fresh turn" }, undefined, undefined, h.ctx);
    expect(call3NextTurn.isError).toBeUndefined();

    // session_compact clears cache & restores announced key cleanly
    for (const fn of h.handlers.get("session_compact") ?? []) fn({}, h.ctx);

    // on -> off transition notice
    await cmd.handler("off", h.ctx);
    const offStart = (h.handlers.get("before_agent_start") ?? [])
      .map((fn) => fn(startEvt(), h.ctx))
      .find((r) => (r as { message?: { customType?: string } } | undefined)?.message?.customType === ADVISOR_NOTICE_MESSAGE_TYPE) as
      | { message?: { content?: string } }
      | undefined;
    expect(offStart?.message?.content).toContain("standby/OFF");

    // 7) advisor tool error paths: disabled, aborted, empty question, engine error
    const disabledRes = await advisorTool.execute("t-dis", { question: "Disabled?" }, undefined, undefined, h.ctx);
    expect(disabledRes.isError).toBe(true);
    await cmd.handler("on", h.ctx);
    for (const fn of h.handlers.get("before_agent_start") ?? []) fn(startEvt(), h.ctx);

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedToolRes = await advisorTool.execute("t-ab", { question: "Aborted" }, preAborted.signal, undefined, h.ctx);
    expect(abortedToolRes.isError).toBe(true);

    const emptyQRes = await advisorTool.execute("t-empty", { question: "   " }, undefined, undefined, h.ctx);
    expect(emptyQRes.isError).toBe(true);

    nextStreamBehavior = "error";
    const engineErrRes = await advisorTool.execute("t-err", { question: "Boom?" }, undefined, undefined, h.ctx);
    expect(engineErrRes.isError).toBe(true);
  });
});
