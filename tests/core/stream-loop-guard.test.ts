import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  HARD_REPEATED_TOOL_CALL_MAX,
  RepeatedIdenticalToolCallGuard,
  StreamDegenerateLoopGuard,
  THINKING_LOOP_MIN_SPAN,
  TOOL_INPUT_RUNAWAY_WINDOW,
  findRepeatingToolInputUnit,
  formatReadableRepeatingUnit,
  isThinkingLooping,
  normalizeToolOutputForFingerprint,
} from "../../src/core/guard/stream-loop-guard.js";
import { runSubagent } from "../../src/core/subagent-policy.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";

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

function makeVariedReasoningParagraph(seed: string): string {
  return Array.from(
    { length: 18 },
    (_, i) => `[${seed}:${i}] Re-evaluating branch ${i * 3 + 1} for invariant parity and boundary alignment before selecting the next step.`,
  ).join(" ") + "\n";
}

describe("stream-loop-guard pure detectors", () => {
  it("detects verbatim thinking loops >= 4000 chars and >= 4 repeats while ignoring normal long thinking", () => {
    const nonRepeating = Array.from({ length: 120 }, (_, i) => `Step ${i}: checking module ${i * 7} for edge case #${i}.`).join("\n");
    expect(nonRepeating.length).toBeGreaterThan(THINKING_LOOP_MIN_SPAN);
    expect(isThinkingLooping(nonRepeating)).toBe(false);

    // 3 repeats is below LOOP_MIN_REPEATS (4)
    const passage = makeVariedReasoningParagraph("check");
    expect(passage.length).toBeGreaterThan(1_100);
    expect(isThinkingLooping(passage.repeat(3))).toBe(false);

    // 4 verbatim repeats spanning >= 4000 chars triggers
    expect(isThinkingLooping(`Initial thought.\n${passage.repeat(4)}`)).toBe(true);
  });

  it("detects 16 KiB repeating tool-call input units (period 1..256) and rotates readable unit", () => {
    const validCode = Array.from({ length: 500 }, (_, i) => `const value_${i} = computeStep(${i}, ${i + 1});`).join("\n");
    expect(validCode.length).toBeGreaterThan(TOOL_INPUT_RUNAWAY_WINDOW);
    expect(findRepeatingToolInputUnit(validCode)).toBeNull();

    const runaway = `{"code":"${"time ".repeat(4_000)}`;
    const unit = findRepeatingToolInputUnit(runaway);
    expect(unit).not.toBeNull();
    expect(formatReadableRepeatingUnit(unit!)).toBe("time ");

    const shifted = "e tim";
    expect(formatReadableRepeatingUnit(shifted)).toBe("time ");
  });

  it("streams incremental deltas, redacts secrets in tripped unit labels, and resets on toolcall_end / resetMessage", () => {
    const guard = new StreamDegenerateLoopGuard();
    // 1. Thinking loop over chunked deltas
    const passage = makeVariedReasoningParagraph("delta");
    let trip = null;
    guard.observeDelta({ type: "thinking_start", contentIndex: 0 });
    const fullThinking = passage.repeat(5);
    for (let i = 0; i < fullThinking.length; i += 256) {
      trip = guard.observeDelta({ type: "thinking_delta", contentIndex: 0, delta: fullThinking.slice(i, i + 256) });
      if (trip) break;
    }
    expect(trip?.kind).toBe("thinking_loop");
    // Latched until resetMessage
    expect(guard.observeDelta({ type: "thinking_delta", contentIndex: 0, delta: passage })).toBeNull();

    // 2. Runaway tool input redacts secret tokens in reported label (including cyclic wrap seams & rotated PEM keys)
    guard.resetMessage();
    const fakeKey = `sk-ant-api03-${"K".repeat(42)} `;
    const repeatedSecret = fakeKey.repeat(400);
    guard.observeDelta({ type: "toolcall_start", contentIndex: 1 });
    let toolTrip = null;
    for (let i = 0; i < repeatedSecret.length; i += 512) {
      toolTrip = guard.observeDelta({
        type: "toolcall_delta",
        contentIndex: 1,
        delta: repeatedSecret.slice(i, i + 512),
        partial: { content: [{ type: "text" }, { type: "toolCall", name: "bash" }] },
      });
      if (toolTrip) break;
    }
    expect(toolTrip?.kind).toBe("runaway_tool_input");
    expect(toolTrip?.toolName).toBe("bash");
    expect(toolTrip?.unit).toBe("[REDACTED]");
    expect(toolTrip?.message).not.toContain("sk-ant-api03");
    expect(toolTrip?.message).toContain("[REDACTED]");

    // Cyclic wrap with non-whitespace delimiter & rotated multi-line PEM block also redact completely
    guard.resetMessage();
    const wrappedSecret = `key=sk-ant-api03-${"M".repeat(42)}&`.repeat(400);
    let wrappedTrip = null;
    for (let i = 0; i < wrappedSecret.length; i += 512) {
      wrappedTrip = guard.observeDelta({ type: "toolcall_delta", contentIndex: 0, delta: wrappedSecret.slice(i, i + 512) });
      if (wrappedTrip) break;
    }
    expect(wrappedTrip?.unit).toBe("[REDACTED]");
    expect(wrappedTrip?.message).not.toContain("MMMM");

    guard.resetMessage();
    const pemBegin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const pemEnd = ["-----END", "PRIVATE KEY-----"].join(" ");
    const pemRepeat = `${pemBegin}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n${pemEnd}\n`.repeat(250);
    let pemTrip = null;
    for (let i = 0; i < pemRepeat.length; i += 512) {
      pemTrip = guard.observeDelta({ type: "toolcall_delta", contentIndex: 0, delta: pemRepeat.slice(i, i + 512) });
      if (pemTrip) break;
    }
    expect(pemTrip?.unit).toBe("[REDACTED]");
    expect(pemTrip?.message).not.toContain("MIIEvQIBADAN");
  });

  it("strips *Ms/*At timing fields in output fingerprints so legitimate polling never false-triggers", () => {
    const out1 = [{ type: "text", text: JSON.stringify({ status: "running", lines: 10, durationMs: 1200, updatedAt: 100 }) }];
    const out2 = [{ type: "text", text: JSON.stringify({ status: "running", lines: 10, durationMs: 2500, updatedAt: 200 }) }];
    const out3 = [{ type: "text", text: JSON.stringify({ status: "running", lines: 15, durationMs: 3100, updatedAt: 300 }) }];
    expect(normalizeToolOutputForFingerprint(out1)).toBe(normalizeToolOutputForFingerprint(out2));
    expect(normalizeToolOutputForFingerprint(out1)).not.toBe(normalizeToolOutputForFingerprint(out3));

    // Polling whose output advances resets streak even across 30+ calls
    const hard = new RepeatedIdenticalToolCallGuard();
    for (let i = 0; i < 30; i += 1) {
      const advancing = [{ type: "text", text: JSON.stringify({ status: "running", lines: i, durationMs: i * 100 }) }];
      expect(hard.observe({ toolName: "background_task", input: { action: "logs", id: "t1" }, isError: false, output: advancing })).toBeNull();
    }

    // Distinct *Ms/*At caller input cursors MUST NOT collapse or false-abort across 25 calls
    hard.reset();
    for (let i = 0; i < 25; i += 1) {
      expect(hard.observe({ toolName: "query_logs", input: { sinceAt: i * 1_000, timeoutMs: 5_000 + i }, isError: false, output: "[]" })).toBeNull();
    }

    // Identical output (differing only by timing keys) trips at HARD_REPEATED_TOOL_CALL_MAX (20) and latches cleanly
    hard.reset();
    for (let i = 1; i < HARD_REPEATED_TOOL_CALL_MAX; i += 1) {
      expect(hard.observe({ toolName: "bash", input: { command: "rm -f x" }, isError: false, output: out1 })).toBeNull();
    }
    expect(hard.observe({ toolName: "bash", input: { command: "rm -f x" }, isError: false, output: out2 })).toContain("same bash call");
    // Latched: subsequent identical results do NOT re-trip or spam notifications
    expect(hard.observe({ toolName: "bash", input: { command: "rm -f x" }, isError: false, output: out1 })).toBeNull();
  });
});

describe("guardrails.streamLoopGuard config & guard-gate-ext integration", () => {
  it("defaults streamLoopGuard to true, supports Layer 2-3 false, and strips Layer 4 guardrails", () => {
    const teaHome = makeTempDir("tea-slg-home-");
    const repo = makeTempDir("tea-slg-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    expect(resolveEffectiveConfig(teaHome, repo).effective.guardrails.streamLoopGuard).toBe(true);

    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ guardrails: { streamLoopGuard: false } }), "utf8");
    writeFileSync(join(repo, ".tea", "config.json"), JSON.stringify({ guardrails: { streamLoopGuard: true } }), "utf8");
    const resolved = resolveEffectiveConfig(teaHome, repo);
    expect(resolved.effective.guardrails.streamLoopGuard).toBe(false);
    expect(resolved.warnings.some((w) => w.includes('disallowed project config top-level key "guardrails"'))).toBe(true);
  });

  it("aborts main session via ctx.abort() on thinking loop and 20x identical tool results, skipping nested parentToolCallId", () => {
    const teaHome = makeTempDir("tea-slg-ext-home-");
    const repo = makeTempDir("tea-slg-ext-repo-");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const notify = vi.fn();
    const abort = vi.fn();

    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      appendEntry() {},
      getAllTools() { return []; },
    } as unknown as ExtensionAPI;

    registerGuardGateExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const ctx = {
      cwd: repo,
      hasUI: true,
      abort,
      ui: { notify, setStatus: vi.fn() },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    const emit = (name: string, payload: unknown) => {
      for (const fn of handlers.get(name) ?? []) fn(payload, ctx);
    };

    // 1. Streaming thinking loop triggers notify + ctx.abort()
    emit("message_start", { message: { role: "assistant" } });
    const passage = makeVariedReasoningParagraph("ext");
    emit("message_update", { assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    const repeated = passage.repeat(5);
    for (let i = 0; i < repeated.length; i += 512) {
      emit("message_update", { assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: repeated.slice(i, i + 512) } });
    }
    expect(abort).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);

    // 2. Nested parentToolCallId calls (e.g. codemode) never trip RepeatedIdenticalToolCallGuard
    abort.mockClear();
    notify.mockClear();
    emit("before_agent_start", {});
    for (let i = 0; i < 25; i += 1) {
      emit("tool_result", {
        toolCallId: `nested-${i}`,
        parentToolCallId: "codemode-1",
        toolName: "read",
        input: { path: "a.ts" },
        isError: false,
        content: [{ type: "text", text: "same" }],
      });
    }
    expect(abort).not.toHaveBeenCalled();

    // 3. 20 consecutive identical top-level tool_results trigger notify + ctx.abort()
    for (let i = 0; i < HARD_REPEATED_TOOL_CALL_MAX; i += 1) {
      emit("tool_result", {
        toolCallId: `top-${i}`,
        toolName: "bash",
        input: { command: "echo hi" },
        isError: false,
        content: [{ type: "text", text: "hi" }],
      });
    }
    expect(abort).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("aborts subagent with status=error when streamLoopGuard detects a thinking loop", async () => {
    const teaHome = makeTempDir("tea-slg-sub-home-");
    const repo = makeTempDir("tea-slg-sub-repo-");
    const runtime = await ModelRuntime.create({
      authPath: join(teaHome, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0];
    if (!model) throw new Error("Expected at least one built-in model");
    await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");

    const passage = makeVariedReasoningParagraph("sub");
    const fullThinking = passage.repeat(5);

    const res = await runSubagent({
      cwd: repo,
      agentDir: teaHome,
      prompt: "Inspect repo",
      capability: "readonly",
      model,
      modelRuntime: runtime,
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, streamLoopGuard: true, protectedPaths: [] },
      streamFn: (m: unknown, _c: unknown, opts?: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        const partial = {
          role: "assistant" as const,
          content: [{ type: "thinking" as const, thinking: "" }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop" as const,
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial };
            yield { type: "thinking_start", contentIndex: 0, partial };
            for (let i = 0; i < fullThinking.length; i += 512) {
              if (signal?.aborted) {
                yield { type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" as const } };
                return;
              }
              const delta = fullThinking.slice(i, i + 512);
              (partial.content[0] as { thinking: string }).thinking += delta;
              yield { type: "thinking_delta", contentIndex: 0, delta, partial };
            }
            yield { type: "done", reason: "stop", message: partial };
          },
          result: async () => partial,
        };
      },
    });

    expect(res.status).toBe("error");
    expect(res.error).toContain("repeating the same passage while thinking");

    // streamLoopGuard: false disables the streaming thinking-loop watchdog
    const disabledRes = await runSubagent({
      cwd: repo,
      agentDir: teaHome,
      prompt: "Inspect repo without watchdog",
      capability: "readonly",
      model,
      modelRuntime: runtime,
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, streamLoopGuard: false, protectedPaths: [] },
      streamFn: (m: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        const partial = {
          role: "assistant" as const,
          content: [{ type: "thinking" as const, thinking: "" }, { type: "text" as const, text: "Done anyway." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop" as const,
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial };
            yield { type: "thinking_start", contentIndex: 0, partial };
            for (let i = 0; i < fullThinking.length; i += 512) {
              const delta = fullThinking.slice(i, i + 512);
              (partial.content[0] as { thinking: string }).thinking += delta;
              yield { type: "thinking_delta", contentIndex: 0, delta, partial };
            }
            yield { type: "done", reason: "stop", message: partial };
          },
          result: async () => partial,
        };
      },
    });
    expect(disabledRes.status).toBe("completed");
    expect(disabledRes.summary).toContain("Done anyway.");
  });
});
