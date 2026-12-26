import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { persistDisplayConfig } from "../../src/core/config/display-config.js";
import { isAnnouncedNextStepStop } from "../../src/core/guard/announced-next-step.js";
import {
  buildNarrationPromptSection,
  isOpenAiResponsesApi,
  resolveNarrationVariant,
} from "../../src/core/guard/context/narration-prompt.js";
import {
  classifyAssistantMessageText,
  parseTextSignaturePhase,
} from "../../src/core/guard/stream/message-phase.js";
import {
  LiveReasoningHeadingTracker,
  extractLatestReasoningHeading,
} from "../../src/core/guard/stream/reasoning-heading.js";
import { PrefixStabilityMonitor } from "../../src/core/tui/prefix-fingerprint.js";
import { registerNarrationExtension } from "../../src/extensions/narration-ext.js";
import {
  TEA_TURN_ORIGIN_EVENT,
  TEA_TURN_SETTLED_EVENT,
  type TeaTurnSettledPayload,
  registerTurnOriginTracker,
} from "../../src/extensions/session/turn-origin.js";
import {
  getToolsCompletions,
  handleToolsDisplayCommand,
} from "../../src/extensions/tui/tools-display-commands.js";
import {
  formatWorkingStatusMessage,
  registerWorkingStatusExtension,
} from "../../src/extensions/working-status-ext.js";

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

class MockModelRegistry {
  private readonly models: Array<{ provider: string; id: string; api: string }>;

  constructor(models: Array<{ provider: string; id: string; api: string }>) {
    this.models = models;
  }

  getAll() {
    return this.models;
  }

  find(provider: string, id: string) {
    return this.models.find((m) => m.provider === provider && m.id === id);
  }

  hasConfiguredAuth(model: { provider: string }) {
    return Boolean(this.models.some((m) => m.provider === model.provider));
  }
}

describe("Slice 1: narration prompt & extension", () => {
  it("resolves narration variants accurately for auto/openai/off modes and APIs", () => {
    expect(isOpenAiResponsesApi("openai-responses")).toBe(true);
    expect(isOpenAiResponsesApi("openai-codex-responses")).toBe(true);
    expect(isOpenAiResponsesApi("azure-openai-responses")).toBe(true);
    expect(isOpenAiResponsesApi("anthropic-messages")).toBe(false);

    expect(resolveNarrationVariant({ mode: "auto", modelApi: "openai-responses" })).toBe("openai-responses");
    expect(resolveNarrationVariant({ mode: "auto", modelApi: "anthropic-messages" })).toBe("generic");
    expect(resolveNarrationVariant({ mode: "openai", modelApi: "openai-codex-responses" })).toBe("openai-responses");
    expect(resolveNarrationVariant({ mode: "openai", modelApi: "anthropic-messages" })).toBeNull();
    expect(resolveNarrationVariant({ mode: "off", modelApi: "openai-responses" })).toBeNull();
    expect(
      resolveNarrationVariant({ mode: "openai", modelApi: "pi-virtual", allRouteTiersOpenAiResponses: true }),
    ).toBe("openai-responses");
    expect(
      resolveNarrationVariant({ mode: "openai", modelApi: "pi-virtual", allRouteTiersOpenAiResponses: false }),
    ).toBeNull();

    expect(buildNarrationPromptSection("openai-responses")).toContain("`commentary`");
    expect(buildNarrationPromptSection("openai-responses")).toContain("self-contained");
    expect(buildNarrationPromptSection("generic")).toContain("preamble");
    expect(buildNarrationPromptSection("generic")).not.toContain("`commentary`");
  });

  it("injects sections.tea_narration idempotently without touching forceSystemPrompt and stays KV-cache stable", () => {
    const teaHome = makeTempDir("tea-narration-home-");
    const repo = makeTempDir("tea-narration-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "gpt-route",
              economy: { model: "openai/gpt-5.4-mini" },
              primary: { model: "openai/gpt-5.4" },
            },
            {
              id: "mixed-route",
              economy: { model: "openai/gpt-5.4-mini" },
              primary: { model: "anthropic/claude-sonnet-4-6" },
            },
            {
              id: "mixed-fallback-route",
              economy: { model: "openai/gpt-5.4-mini" },
              primary: { model: "openai/gpt-5.4" },
              fallback: ["anthropic/claude-sonnet-4-6"],
            },
          ],
        },
      }),
      "utf8",
    );

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;

    registerNarrationExtension(pi, { ...process.env, TEA_HOME: teaHome });
    const registry = new MockModelRegistry([
      { provider: "openai", id: "gpt-5.4-mini", api: "openai-responses" },
      { provider: "openai", id: "gpt-5.4", api: "openai-responses" },
      { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages" },
    ]);

    const runBeforeStart = (model: { provider: string; id: string; api: string }, sections: Record<string, string> = {}) => {
      const event = { systemPromptOptions: { sections } };
      const ctx = { cwd: repo, model, modelRegistry: registry } as unknown as ExtensionContext;
      let returned: unknown;
      for (const fn of handlers.get("before_agent_start") ?? []) returned = fn(event, ctx);
      return { returned, sections: event.systemPromptOptions.sections };
    };

    // Direct OpenAI Responses -> commentary guidance, zero return override, zero KV-cache drift across turns
    const monitor = new PrefixStabilityMonitor();
    const first = runBeforeStart({ provider: "openai", id: "gpt-5.4", api: "openai-responses" });
    expect(first.returned).toBeUndefined();
    expect(first.sections.tea_narration).toContain("`commentary`");
    monitor.observeBeforeTurn({ modelKey: "openai/gpt-5.4", systemPromptOptions: { sections: first.sections } });
    expect(monitor.commitTurnEnd(true)).toBeUndefined();

    const second = runBeforeStart({ provider: "openai", id: "gpt-5.4", api: "openai-responses" });
    expect(second.sections.tea_narration).toBe(first.sections.tea_narration);
    monitor.observeBeforeTurn({ modelKey: "openai/gpt-5.4", systemPromptOptions: { sections: second.sections } });
    expect(monitor.commitTurnEnd(true)).toBeUndefined();

    // All-OpenAI virtual route -> commentary guidance; mixed primary or mixed fallback -> generic under auto
    const gptRoute = runBeforeStart({ provider: "tea", id: "gpt-route", api: "pi-virtual" });
    expect(gptRoute.sections.tea_narration).toContain("`commentary`");
    const mixedRoute = runBeforeStart({ provider: "tea", id: "mixed-route", api: "pi-virtual" });
    expect(mixedRoute.sections.tea_narration).toContain("preamble");
    expect(mixedRoute.sections.tea_narration).not.toContain("`commentary`");
    const mixedFallback = runBeforeStart({ provider: "tea", id: "mixed-fallback-route", api: "pi-virtual" });
    expect(mixedFallback.sections.tea_narration).toContain("preamble");
    expect(mixedFallback.sections.tea_narration).not.toContain("`commentary`");

    // Under "openai" mode, mixed fallback route gets no narration section
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { narration: "openai" } }), "utf8");
    const mixedFallbackOpenAi = runBeforeStart(
      { provider: "tea", id: "mixed-fallback-route", api: "pi-virtual" },
      { tea_narration: "stale" },
    );
    expect(mixedFallbackOpenAi.sections.tea_narration).toBeUndefined();

    // Switching config to "off" removes any stale tea_narration section
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { narration: "off" } }), "utf8");
    const offRes = runBeforeStart(
      { provider: "openai", id: "gpt-5.4", api: "openai-responses" },
      { tea_narration: "stale" },
    );
    expect(offRes.sections.tea_narration).toBeUndefined();
  });

  it("supports display.narration config layers, Layer 4 stripping, persistence, and /tools default narration", async () => {
    const teaHome = makeTempDir("tea-disp-narr-home-");
    const repo = makeTempDir("tea-disp-narr-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    expect(resolveEffectiveConfig(teaHome, repo).effective.display.narration).toBe("auto");

    const localPath = join(teaHome, "tea.local.json");
    const saved = await persistDisplayConfig(localPath, "local", { narration: "openai" });
    expect(saved.ok).toBe(true);
    expect(JSON.parse(readFileSync(localPath, "utf8")).display.narration).toBe("openai");

    // Layer 4 cannot override display.narration
    writeFileSync(join(repo, ".tea", "config.json"), JSON.stringify({ display: { narration: "off" } }), "utf8");
    const resolved = resolveEffectiveConfig(teaHome, repo);
    expect(resolved.effective.display.narration).toBe("openai");
    expect(resolved.warnings.some((w) => w.includes('disallowed project config top-level key "display"'))).toBe(true);

    // /tools default narration & completions
    expect(getToolsCompletions("default narration ")?.map((c) => c.label)).toEqual(["auto", "openai", "off"]);
    const notifications: string[] = [];
    const ctx = { cwd: repo, ui: { notify: (msg: string) => notifications.push(msg) } } as unknown as ExtensionContext;
    const pi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;
    const state = { compact: true };
    const env = { ...process.env, TEA_HOME: teaHome };
    await handleToolsDisplayCommand(pi, state, "default narration off", ctx, env, {} as never, () => {});
    expect(notifications.at(-1)).toContain('display.narration = "off"');
    await handleToolsDisplayCommand(pi, state, "status", ctx, env, {} as never, () => {});
    expect(notifications.at(-1)).toContain("narration=off");
  });
});

describe("Slice 1: live reasoning heading extraction & working status", () => {
  it("extracts latest bold/ATX heading, ignores body prose and placeholders, sanitizes escapes, and redacts secrets before clipping", () => {
    expect(extractLatestReasoningHeading("**Inspecting auth middleware**\n\nReading src/auth.ts to check tokens...")).toBe(
      "Inspecting auth middleware",
    );
    expect(
      extractLatestReasoningHeading(
        "**Step one**\n\nSome details.\n\n**Checking guardrail order**\n\nMore prose here.",
      ),
    ).toBe("Checking guardrail order");
    expect(extractLatestReasoningHeading("### Reviewing prefix rules\n<!-- -->")).toBe("Reviewing prefix rules");
    expect(extractLatestReasoningHeading("**Incomplete bold")).toBeUndefined();
    expect(extractLatestReasoningHeading("<!-- -->\n```\n**")).toBeUndefined();

    // Fenced code block comments do not replace explicit headings
    expect(
      extractLatestReasoningHeading("**Checking shell parser**\n```bash\n# inside code fence\n```"),
    ).toBe("Checking shell parser");

    // Terminal escape + BiDi sanitization
    expect(extractLatestReasoningHeading("**Checking \x1b[31mauth\x1b[0m\u202eflow**")).toBe("Checking authflow");

    // Secret redaction BEFORE markdown unwrapping and clipping (even with __ underscores inside secret)
    const secretToken = ["sk-proj-", "abcdefghijklmnopqrstuvwxyz1234567890ABCDEF"].join("");
    const heading = extractLatestReasoningHeading(`**Testing key ${secretToken} in header**`, 36);
    expect(heading).toBeDefined();
    expect(heading).not.toContain("sk-proj-");
    expect(heading).not.toContain("abcdef");

    const underscoreSecret = ["sk-proj-", "abcd__efgh__1234567890"].join("");
    const underscoreHeading = extractLatestReasoningHeading(`**Verify ${underscoreSecret} token**`);
    expect(underscoreHeading).toBeDefined();
    expect(underscoreHeading).not.toContain("sk-proj-");
    expect(underscoreHeading).not.toContain("efgh");
  });

  it("tracks incremental streaming chunks within bounded memory and renders live heading in working-status-ext", () => {
    const tracker = new LiveReasoningHeadingTracker();
    expect(tracker.pushDelta("**Check")).toBeUndefined();
    expect(tracker.pushDelta("ing tests**")).toBe("Checking tests");
    expect(tracker.pushDelta("\n\nBody paragraph should not replace the bold heading.")).toBe("Checking tests");
    expect(tracker.pushDelta("\n\n**Applying patch**")).toBe("Applying patch");

    // >32 KiB body prose evicting the explicit heading must never downgrade to random body prose
    tracker.pushDelta(`\n${"long body explanation line without heading\n".repeat(900)}`);
    expect(tracker.getHeading()).toBe("Applying patch");

    // A newer explicit heading still replaces it cleanly
    tracker.pushDelta("\n**Finalizing checks**\n");
    expect(tracker.getHeading()).toBe("Finalizing checks");

    expect(
      formatWorkingStatusMessage({
        phase: "thinking",
        activeToolLabels: [],
        elapsedMs: 3_000,
        includeInterruptHint: true,
        reasoningHeading: "Finalizing checks",
      }),
    ).toBe("Finalizing checks · 3s · Esc stop");

    // End-to-end hook wiring on registerWorkingStatusExtension (including thinking_start block separation)
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const workingMessages: Array<string | undefined> = [];
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;
    let clock = 1_000;
    registerWorkingStatusExtension(pi, () => clock);

    const ctx = {
      hasUI: true,
      ui: { setWorkingMessage: (msg: string | undefined) => workingMessages.push(msg) },
    } as unknown as ExtensionContext;
    const emit = (name: string, payload: unknown) => {
      for (const fn of handlers.get(name) ?? []) fn(payload, ctx);
    };

    emit("agent_start", {});
    clock = 4_000;
    emit("message_update", { assistantMessageEvent: { type: "thinking_start" } });
    emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "**Scanning guardrails**" } });
    expect(workingMessages.at(-1)).toBe("Scanning guardrails · 3s · Esc stop");
    emit("message_update", { assistantMessageEvent: { type: "thinking_start" } });
    emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "**Checking prefix rules**" } });
    expect(workingMessages.at(-1)).toBe("Checking prefix rules · 3s · Esc stop");

    emit("tool_execution_start", { toolCallId: "t1", toolName: "read", args: { path: "src/core/guardrails.ts" } });
    expect(workingMessages.at(-1)).toContain("Reading guardrails.ts");

    emit("tool_execution_end", { toolCallId: "t1", toolName: "read" });
    emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "plain" } });
    // Previous heading was cleared when tool started
    expect(workingMessages.at(-1)).not.toContain("Checking prefix rules");
  });
});

describe("Slice 1: OpenAI Responses message phase awareness", () => {
  it("parses textSignature phase and classifies commentary vs final_answer cleanly", () => {
    const commSig = JSON.stringify({ v: 1, id: "msg_1", phase: "commentary" });
    const finalSig = JSON.stringify({ v: 1, id: "msg_2", phase: "final_answer" });
    expect(parseTextSignaturePhase(commSig)).toBe("commentary");
    expect(parseTextSignaturePhase(finalSig)).toBe("final_answer");
    expect(parseTextSignaturePhase("legacy_id")).toBeUndefined();
    expect(parseTextSignaturePhase("{bad json")).toBeUndefined();

    const commOnly = classifyAssistantMessageText({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Checking the repository layout.", textSignature: commSig }],
    });
    expect(commOnly.isCommentaryOnly).toBe(true);
    expect(commOnly.hasExplicitFinalAnswer).toBe(false);
    expect(commOnly.commentaryText).toBe("Checking the repository layout.");

    // Announced-next-step continues deterministically on commentary-only even without CN/EN announcement regexes
    expect(
      isAnnouncedNextStepStop({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Repository layout checked.", textSignature: commSig }],
      }),
    ).toBe(true);

    // Explicit final_answer is NOT spuriously nudged even if phrasing resembles a next-step cue
    expect(
      isAnnouncedNextStepStop({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "I'll check that when you're ready.", textSignature: finalSig }],
      }),
    ).toBe(false);

    // Commentary ending in a direct question still does not force-nudge
    expect(
      isAnnouncedNextStepStop({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Should I proceed with option A?", textSignature: commSig }],
      }),
    ).toBe(false);
  });

  it("preserves final_answer over trailing commentary in turn-origin settlement and falls back to commentary when no final answer exists", () => {
    const handlers = new Map<string, Array<(event: unknown) => void>>();
    const bus = new Map<string, Set<(payload: unknown) => void>>();
    const settledPayloads: TeaTurnSettledPayload[] = [];

    const pi = {
      on(event: string, fn: (event: unknown) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const set = bus.get(name) ?? new Set();
          set.add(fn);
          bus.set(name, set);
          return () => set.delete(fn);
        },
        emit(name: string, payload: unknown) {
          if (name === TEA_TURN_SETTLED_EVENT) settledPayloads.push(payload as TeaTurnSettledPayload);
          for (const fn of bus.get(name) ?? []) fn(payload);
        },
      },
    } as unknown as ExtensionAPI;

    registerTurnOriginTracker(pi);
    const emit = (name: string, payload: unknown) => {
      for (const fn of handlers.get(name) ?? []) fn(payload);
    };

    const commSig = JSON.stringify({ v: 1, id: "msg_c", phase: "commentary" });
    const finalSig = JSON.stringify({ v: 1, id: "msg_f", phase: "final_answer" });
    const origin = { channel: "im", account: "bot", chatId: "chat-1" };

    // Case 1: commentary -> final_answer -> trailing commentary => final_answer wins
    pi.events.emit(TEA_TURN_ORIGIN_EVENT, { action: "enqueue", origin, text: "hello" });
    emit("input", { source: "extension", text: "hello" });
    emit("before_agent_start", { messageType: "user" });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "Looking up files.", textSignature: commSig }] },
    });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "All tests pass.", textSignature: finalSig }] },
    });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "Late commentary note.", textSignature: commSig }] },
    });
    emit("agent_settled", { aborted: false });

    expect(settledPayloads.at(-1)?.text).toBe("All tests pass.");
    expect(settledPayloads.at(-1)?.hasAssistantReply).toBe(true);

    // Case 2: commentary-only aborted turn falls back to redacted commentary
    const syntheticKey = ["sk-proj-", "abcdefghijklmnopqrstuvwxyz1234567890ABCDEF"].join("");
    emit("before_agent_start", { messageType: "user" });
    emit("message_end", {
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Checking token ${syntheticKey}`,
            textSignature: commSig,
          },
        ],
      },
    });
    emit("agent_settled", { aborted: true });

    expect(settledPayloads.at(-1)?.text).toContain("Checking token");
    expect(settledPayloads.at(-1)?.text).not.toContain("sk-proj-");

    // Case 3: mid-run steer switching origin A -> origin B must NOT leak origin A's final_answer
    const originB = { channel: "im", account: "bot", chatId: "chat-2" };
    pi.events.emit(TEA_TURN_ORIGIN_EVENT, { action: "enqueue", origin, text: "turn A" });
    emit("input", { source: "extension", text: "turn A" });
    emit("before_agent_start", { messageType: "user" });
    emit("message_start", { message: { role: "user" } });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "Secret answer for A.", textSignature: finalSig }] },
    });
    pi.events.emit(TEA_TURN_ORIGIN_EVENT, { action: "enqueue", origin: originB, text: "turn B" });
    emit("input", { source: "extension", text: "turn B", streamingBehavior: "steer" });
    emit("message_start", { message: { role: "user" } });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "Checking B...", textSignature: commSig }] },
    });
    emit("agent_settled", { aborted: true });
    expect(settledPayloads.at(-1)?.origin?.chatId).toBe("chat-2");
    expect(settledPayloads.at(-1)?.text).toBe("Checking B...");

    // Case 4: tea-gate-remediation clears stale final_answer; unphased pre-tool text stays commentary; mixed block keeps final_answer + error
    emit("before_agent_start", { messageType: "user" });
    emit("message_start", { message: { role: "user" } });
    emit("message_end", {
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Unphased preamble before tool" },
          { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } },
        ],
      },
    });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "Running final checks.", textSignature: commSig }] },
    });
    emit("agent_settled", { aborted: true });
    expect(settledPayloads.at(-1)?.text).toBe("Running final checks.");

    emit("before_agent_start", { messageType: "user" });
    emit("message_start", { message: { role: "user" } });
    emit("message_end", {
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Working note.", textSignature: commSig },
          { type: "text", text: "Draft final answer.", textSignature: finalSig },
        ],
      },
    });
    emit("message_start", { message: { role: "custom", customType: "tea-gate-remediation" } });
    emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "Provider timeout",
        content: [{ type: "text", text: "Retrying after gate.", textSignature: commSig }],
      },
    });
    emit("agent_settled", { aborted: false });
    expect(settledPayloads.at(-1)?.text).toBe("Retrying after gate.");
    expect(settledPayloads.at(-1)?.error).toBe("Provider timeout");

    // Case 5: mid-run steer to origin B aborted BEFORE Turn 2 emits message_end must NOT leak origin A's text
    pi.events.emit(TEA_TURN_ORIGIN_EVENT, { action: "enqueue", origin, text: "turn A2" });
    emit("input", { source: "extension", text: "turn A2" });
    emit("before_agent_start", { messageType: "user" });
    emit("message_start", { message: { role: "user" } });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "Private A2.", textSignature: finalSig }] },
    });
    pi.events.emit(TEA_TURN_ORIGIN_EVENT, { action: "enqueue", origin: originB, text: "turn B2" });
    emit("input", { source: "extension", text: "turn B2", streamingBehavior: "steer" });
    emit("message_start", { message: { role: "user" } });
    emit("agent_settled", { aborted: true });
    expect(settledPayloads.at(-1)?.origin?.chatId).toBe("chat-2");
    expect(settledPayloads.at(-1)?.text).toBe("");
    expect(settledPayloads.at(-1)?.hasAssistantReply).toBe(false);

    // Case 6: tea-gate-remediation followed by empty assistant error resets hasAssistantReply to false
    emit("before_agent_start", { messageType: "user" });
    emit("message_start", { message: { role: "user" } });
    emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "Done before gate.", textSignature: finalSig }] },
    });
    emit("message_start", { message: { role: "custom", customType: "tea-gate-remediation" } });
    emit("message_end", {
      message: { role: "assistant", stopReason: "error", errorMessage: "Rate limited", content: [] },
    });
    emit("agent_settled", { aborted: false });
    expect(settledPayloads.at(-1)?.text).toBe("");
    expect(settledPayloads.at(-1)?.hasAssistantReply).toBe(false);
    expect(settledPayloads.at(-1)?.error).toBe("Rate limited");
  });
});
