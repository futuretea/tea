import { describe, expect, it } from "vitest";
import type { AdvisorModelDescriptor } from "../../src/core/config/advisor/config.js";
import type { AdvisorContextEntryLike } from "../../src/core/config/advisor/context.js";
import {
  type AdvisorModelRegistryLike,
  type AdvisorStreamLike,
  type AdvisorStreamMessageLike,
  AdvisorSummaryCache,
  runAdvisorConsultation,
} from "../../src/core/config/advisor/engine.js";

class MockStreamRegistry implements AdvisorModelRegistryLike<AdvisorModelDescriptor> {
  readonly calls: Array<{
    modelRef: string;
    systemPrompt: string;
    userPrompt: string;
    options?: Record<string, unknown>;
  }> = [];

  private readonly models: readonly AdvisorModelDescriptor[];
  private readonly authed: ReadonlySet<string>;
  private readonly handler: (
    model: AdvisorModelDescriptor,
    context: { systemPrompt: string; messages: Array<{ role: "user"; content: string; timestamp: number }> },
    options?: Record<string, unknown>,
  ) => Promise<AdvisorStreamMessageLike>;

  constructor(
    models: readonly AdvisorModelDescriptor[],
    authed: readonly string[],
    handler: MockStreamRegistry["handler"],
  ) {
    this.models = models;
    this.authed = new Set(authed);
    this.handler = handler;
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
    options?: Record<string, unknown>,
  ): AdvisorStreamLike {
    this.calls.push({
      modelRef: `${model.provider}/${model.id}`,
      systemPrompt: context.systemPrompt,
      userPrompt: context.messages[0]?.content ?? "",
      options,
    });
    return {
      result: () => this.handler(model, context, options),
    };
  }
}

function makeLongEntries(turnCount: number): AdvisorContextEntryLike[] {
  const entries: AdvisorContextEntryLike[] = [];
  for (let i = 1; i <= turnCount; i += 1) {
    entries.push(
      {
        id: `u-${i}`,
        type: "message",
        message: { role: "user", content: `Turn ${i}: work on module ${i} ${"context ".repeat(90)}` },
      },
      {
        id: `a-${i}`,
        type: "message",
        message: { role: "assistant", content: `Completed analysis for module ${i}. ${"notes ".repeat(90)}` },
      },
    );
  }
  return entries;
}

const opus: AdvisorModelDescriptor = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true, contextWindow: 200_000 };
const mini: AdvisorModelDescriptor = { provider: "openai", id: "gpt-5-mini", reasoning: false, contextWindow: 128_000 };
const unauthed: AdvisorModelDescriptor = { provider: "google", id: "gemini-pro", reasoning: true };

describe("runAdvisorConsultation engine", () => {
  it("runs single-shot consultation without summary when within budget and passes reasoning effort", async () => {
    const registry = new MockStreamRegistry([opus, mini], ["anthropic", "openai"], async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "Verify the lock ordering before refactoring." }],
      usage: { input: 900, output: 120, cost: { total: 0.02 } },
    }));

    const res = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      effort: "high",
      maxContextChars: 48_000,
      entries: makeLongEntries(1),
      request: { question: "Any race condition?", situation: "review" },
      sessionModel: mini,
      registry,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.advice).toBe("Verify the lock ordering before refactoring.");
    expect(res.contextStats.summaryMode).toBe("none");
    expect(res.effort).toBe("high");
    expect(registry.calls).toHaveLength(1);
    expect(registry.calls[0]?.options?.reasoning).toBe("high");
    expect(registry.calls[0]?.options?.cacheRetention).toBe("short");
  });

  it("summarizes overflowing earlier turns with lightweight model and caches across calls", async () => {
    const cache = new AdvisorSummaryCache();
    const phases: Array<[string, string]> = [];
    const registry = new MockStreamRegistry([opus, mini], ["anthropic", "openai"], async (model) => {
      if (model.id === "gpt-5-mini") {
        return {
          stopReason: "stop",
          content: [{ type: "text", text: "- Turns 1..6 investigated module boundaries and hit lock contention." }],
          usage: { input: 600, output: 80, cost: { total: 0.001 } },
        };
      }
      return {
        stopReason: "stop",
        content: [{ type: "text", text: "Consolidate writes under fs-atomic." }],
        usage: { input: 1_500, output: 160, cost: { total: 0.03 } },
      };
    });

    const entries = makeLongEntries(8);
    const first = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 4_500,
      entries,
      request: { question: "How should we avoid lock contention?" },
      sessionModel: mini,
      registry,
      summaryCache: cache,
      onPhase: (p, m) => phases.push([p, m]),
    });

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.contextStats.summaryMode).toBe("llm");
    expect(first.contextStats.summaryModelRef).toBe("openai/gpt-5-mini");
    expect(first.summaryUsage?.modelRef).toBe("openai/gpt-5-mini");
    expect(phases).toEqual([
      ["summarizing", "openai/gpt-5-mini"],
      ["consulting", "anthropic/claude-opus-4-6"],
    ]);
    expect(registry.calls).toHaveLength(2);
    expect(registry.calls[0]?.options?.cacheRetention).toBe("none");
    expect(registry.calls[1]?.userPrompt).toContain("<earlier_context_summary");

    const second = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 4_500,
      entries,
      request: { question: "Follow-up: any migration edge cases?" },
      sessionModel: mini,
      registry,
      summaryCache: cache,
    });

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.contextStats.summaryMode).toBe("llm-cached");
    expect(registry.calls).toHaveLength(3); // summary call skipped on cache hit
  });

  it("falls back to deterministic digest when summary call fails at runtime, while failing closed on explicit invalid summaryModel", async () => {
    const entries = makeLongEntries(8);

    const fakeSummarySecret = ["sk", "secret123456789012345678901234567890"].join("-");
    const runtimeFailRegistry = new MockStreamRegistry([opus, mini], ["anthropic", "openai"], async (model) => {
      if (model.id === "gpt-5-mini") {
        throw new Error(`summary endpoint 503 ${fakeSummarySecret}`);
      }
      return {
        stopReason: "stop",
        content: [{ type: "text", text: "Proceed with the simpler single-gate path." }],
      };
    });

    const fallbackRes = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 4_500,
      entries,
      request: { question: "Which path is safer?" },
      sessionModel: mini,
      registry: runtimeFailRegistry,
    });
    expect(fallbackRes.ok).toBe(true);
    if (!fallbackRes.ok) return;
    expect(fallbackRes.contextStats.summaryMode).toBe("deterministic-fallback");
    expect(fallbackRes.contextStats.summaryFallbackReason).not.toContain(fakeSummarySecret.slice(0, 14));
    expect(runtimeFailRegistry.calls[1]?.userPrompt).toContain("<earlier_context_digest");

    const failClosedRegistry = new MockStreamRegistry([opus, mini, unauthed], ["anthropic", "openai"], async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "unreachable" }],
    }));

    const invalidSummary = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      teamFastModelRef: "google/gemini-pro",
      maxContextChars: 4_500,
      entries,
      request: { question: "Should fail closed on explicit team.fast summary model" },
      sessionModel: mini,
      registry: failClosedRegistry,
    });
    expect(invalidSummary.ok).toBe(false);
    if (!invalidSummary.ok) expect(invalidSummary.error).toContain("Team fast (advisor summary)");
    expect(failClosedRegistry.calls).toHaveLength(0);
  });

  it("handles pre-aborted AbortSignal and sanitizes secrets in advisor errors", async () => {
    const ac = new AbortController();
    ac.abort();
    const fakeErrSecret = ["sk", "AbCdEf123456789012345678901234567890"].join("-");
    const registry = new MockStreamRegistry([opus], ["anthropic"], async () => ({
      stopReason: "error",
      errorMessage: `boom ${fakeErrSecret} \u001b[31mred\u001b[0m`,
    }));

    const abortedRes = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 48_000,
      entries: [],
      request: { question: "aborted" },
      registry,
      signal: ac.signal,
    });
    expect(abortedRes.ok).toBe(false);
    if (!abortedRes.ok) expect(abortedRes.aborted).toBe(true);
    expect(registry.calls).toHaveLength(0);

    const errRes = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 48_000,
      entries: [],
      request: { question: "error path" },
      registry,
    });
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error).not.toContain(fakeErrSecret.slice(0, 14));
      expect(errRes.error).not.toContain("\u001b[");
    }
  });

  it("eagerly fails closed on explicit invalid summaryModel even without overflow and clamps cached summaries on shrunk budget", async () => {
    const failClosedRegistry = new MockStreamRegistry([opus, mini, unauthed], ["anthropic", "openai"], async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "should not run" }],
    }));
    const eagerFail = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      teamFastModelRef: "google/gemini-pro",
      maxContextChars: 48_000,
      entries: makeLongEntries(1), // no overflow
      request: { question: "Short session" },
      sessionModel: mini,
      registry: failClosedRegistry,
    });
    expect(eagerFail.ok).toBe(false);
    if (!eagerFail.ok) expect(eagerFail.error).toContain("Team fast (advisor summary)");
    expect(failClosedRegistry.calls).toHaveLength(0);

    const cache = new AdvisorSummaryCache();
    const longSummary = `- Summary point: ${"s".repeat(1_200)}`;
    const cacheRegistry = new MockStreamRegistry([opus, mini], ["anthropic", "openai"], async (model) => ({
      stopReason: "stop",
      content: [{ type: "text", text: model.id === "gpt-5-mini" ? longSummary : "Advisor answer" }],
    }));

    const entries = makeLongEntries(8);
    const first = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 4_200,
      entries,
      request: { question: "First call" },
      sessionModel: mini,
      registry: cacheRegistry,
      summaryCache: cache,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const firstPrompt = cacheRegistry.calls[cacheRegistry.calls.length - 1]?.userPrompt ?? "";
    const firstSummary = /<earlier_context_summary[^>]*>\n([\s\S]*?)\n<\/earlier_context_summary>/.exec(firstPrompt)?.[1] ?? "";

    const second = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 4_000,
      entries,
      request: { question: "Second call with smaller budget", relevantContext: "r".repeat(700) },
      sessionModel: mini,
      registry: cacheRegistry,
      summaryCache: cache,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.contextStats.earlierTurns).toBe(first.contextStats.earlierTurns);
    expect(second.contextStats.summaryMode).toBe("llm-cached");
    const lastPrompt = cacheRegistry.calls[cacheRegistry.calls.length - 1]?.userPrompt ?? "";
    const secondSummary = /<earlier_context_summary[^>]*>\n([\s\S]*?)\n<\/earlier_context_summary>/.exec(lastPrompt)?.[1] ?? "";
    expect(secondSummary.length).toBeLessThan(firstSummary.length);
    expect(secondSummary.endsWith("…")).toBe(true);
  });

  it("handles stream timeout, aborts during summary without invoking main advisor, and redacts secrets in LLM summary output", async () => {
    // 1) Stream timeout triggers cleanly via advisorTimeoutMs
    let timeoutSignalAborted = false;
    const timeoutRegistry = new MockStreamRegistry([opus, mini], ["anthropic", "openai"], async (_m, _ctx, opts) => {
      const sig = opts?.signal as AbortSignal | undefined;
      return await new Promise<AdvisorStreamMessageLike>((_resolve, reject) => {
        const onAbort = () => {
          timeoutSignalAborted = true;
          reject(new Error("aborted"));
        };
        if (sig?.aborted) onAbort();
        else sig?.addEventListener("abort", onAbort, { once: true });
      });
    });
    const timedOut = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 48_000,
      advisorTimeoutMs: 40,
      entries: makeLongEntries(1),
      request: { question: "Hang test" },
      registry: timeoutRegistry,
    });
    expect(timedOut.ok).toBe(false);
    expect(timeoutSignalAborted).toBe(true);
    if (!timedOut.ok) {
      expect(timedOut.aborted).toBeFalsy();
      expect(timedOut.error).toMatch(/timed out|aborted/i);
    }

    // 2) Caller abort during summary phase returns aborted:true and NEVER calls main advisor model
    const callerAbort = new AbortController();
    const summaryAbortRegistry = new MockStreamRegistry([opus, mini], ["anthropic", "openai"], async (_m, _ctx, opts) => {
      const sig = opts?.signal as AbortSignal | undefined;
      return await new Promise<AdvisorStreamMessageLike>((_resolve, reject) => {
        const onAbort = () => reject(new Error("caller aborted"));
        if (sig?.aborted) onAbort();
        else sig?.addEventListener("abort", onAbort, { once: true });
        queueMicrotask(() => callerAbort.abort());
      });
    });
    const abortedDuringSummary = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 4_000,
      entries: makeLongEntries(8),
      request: { question: "Abort during summary" },
      sessionModel: mini,
      registry: summaryAbortRegistry,
      signal: callerAbort.signal,
    });
    expect(abortedDuringSummary.ok).toBe(false);
    if (!abortedDuringSummary.ok) expect(abortedDuringSummary.aborted).toBe(true);
    expect(summaryAbortRegistry.calls.map((c) => c.modelRef)).toEqual(["openai/gpt-5-mini"]);

    // 3) LLM summary output containing high-confidence secret is redacted before reaching main advisor
    const leakedToken = `ghp_${"S".repeat(36)}`;
    const secretSummaryRegistry = new MockStreamRegistry([opus, mini], ["anthropic", "openai"], async (model) => ({
      stopReason: "stop",
      content: [{ type: "text", text: model.id === "gpt-5-mini" ? `- Key found: ${leakedToken}` : "Safe advice." }],
    }));
    const redactedSummaryRes = await runAdvisorConsultation({
      modelRef: "anthropic/claude-opus-4-6",
      maxContextChars: 4_200,
      entries: makeLongEntries(8),
      request: { question: "Review summary redaction" },
      sessionModel: mini,
      registry: secretSummaryRegistry,
    });
    expect(redactedSummaryRes.ok).toBe(true);
    const mainCall = secretSummaryRegistry.calls.find((c) => c.modelRef === "anthropic/claude-opus-4-6");
    expect(mainCall).toBeDefined();
    expect(mainCall!.userPrompt).not.toContain(leakedToken);
    expect(mainCall!.userPrompt).toContain("[REDACTED");
  });
});
