import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  applySubagentStreamOptions,
  buildStepBudgetRampNotice,
  describeEmptySubagentResult,
  formatSubagentPartialBody,
  isFinalReportTurn,
  runSubagent,
  supportsFinalTurnToolChoiceNone,
} from "../../src/core/subagent-policy.js";
import { formatParallelSubagentOutput } from "../../src/core/subagent-parallel.js";
import { formatSubagentOutput } from "../../src/extensions/subagent/subagent-slash.js";
import { CORRUPTED_IMAGE_PLACEHOLDER } from "../../src/core/guard/context/message-sanitizer.js";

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

function makeUsage() {
  return {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantStream(message: Record<string, unknown>) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: message };
      yield { type: "done", reason: message.stopReason ?? "stop", message };
    },
    result: async () => message,
  };
}

async function createOfflineRuntime(agentDir: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const models = runtime.getModels();
  const model = models.find((m) => m.api !== "bedrock-converse-stream") ?? models[0];
  if (!model) throw new Error("Expected at least one built-in model");
  await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
  return { runtime, model };
}

describe("subagent step-budget ramp, final-turn toolChoice, and empty-answer diagnostics", () => {
  it("computes final report turn and last-20% step-budget ramp boundaries accurately", () => {
    expect(isFinalReportTurn(0, undefined)).toBe(false);
    expect(isFinalReportTurn(0, 1)).toBe(false);
    expect(isFinalReportTurn(0, 2)).toBe(false);
    expect(isFinalReportTurn(1, 2)).toBe(true);
    expect(isFinalReportTurn(2, 3)).toBe(true);

    expect(supportsFinalTurnToolChoiceNone({ api: "anthropic-messages" })).toBe(true);
    expect(supportsFinalTurnToolChoiceNone({ api: "openai-responses" })).toBe(true);
    expect(supportsFinalTurnToolChoiceNone({ api: "bedrock-converse-stream" })).toBe(false);

    expect(applySubagentStreamOptions({ cacheRetention: "long", sessionId: "s1" }, false)).toEqual({
      cacheRetention: "short",
      sessionId: "s1",
    });
    expect(applySubagentStreamOptions({ cacheRetention: "long", sessionId: "s1" }, true)).toEqual({
      cacheRetention: "short",
      sessionId: "s1",
      toolChoice: "none",
    });
    expect(applySubagentStreamOptions(undefined, true)).toEqual({
      cacheRetention: "short",
      toolChoice: "none",
    });

    // No ramp below maxTurns=10 or when unbounded
    expect(buildStepBudgetRampNotice(6, undefined)).toBeNull();
    expect(buildStepBudgetRampNotice(6, 9)).toBeNull();

    // maxTurns=10 => rampStartTurn = 10 - ceil(10/5) = 8; nextTurn = turnsUsed + 2
    expect(buildStepBudgetRampNotice(5, 10)).toBeNull(); // nextTurn=7
    expect(buildStepBudgetRampNotice(6, 10)).toContain("entering turn 8/10 (2 tool-calling turns left");
    expect(buildStepBudgetRampNotice(7, 10)).toContain("entering turn 9/10 (1 tool-calling turn left");
    expect(buildStepBudgetRampNotice(8, 10)).toBeNull(); // nextTurn=10 handled by final-turn notice

    // maxTurns=15 => rampStartTurn = 15 - 3 = 12; nextTurn 12, 13, 14
    expect(buildStepBudgetRampNotice(9, 15)).toBeNull(); // nextTurn=11
    expect(buildStepBudgetRampNotice(10, 15)).toContain("entering turn 12/15 (3 tool-calling turns left");
    expect(buildStepBudgetRampNotice(12, 15)).toContain("entering turn 14/15 (1 tool-calling turn left");
    expect(buildStepBudgetRampNotice(13, 15)).toBeNull(); // nextTurn=15
  });

  it("formats structured empty-answer diagnostics while excluding synthetic steer entries", () => {
    const diag = describeEmptySubagentResult({
      status: "completed",
      turnsUsed: 4,
      toolCalls: 3,
      steps: [
        { toolCallId: "c1", toolName: "read", status: "done" },
        { toolCallId: "c2", toolName: "read", status: "done" },
        { toolCallId: "c3", toolName: "grep", status: "done" },
        { toolName: "steer", detail: "soft-deadline wrap-up", status: "done" },
      ],
      lastStopReason: "length",
      mutated: true,
    });
    expect(diag).toContain("finished without writing a final answer");
    expect(diag).toContain("It ran 3 tool call(s) over 4 turn(s): read×2, grep.");
    expect(diag).not.toContain("steer");
    expect(diag).toContain("Finish reason: length.");
    expect(diag).toContain("hit the output token limit");
    expect(diag).toContain("Workspace files were modified during this run.");
    expect(diag).toContain("INCOMPLETE");

    // Truncated step log (> 20 calls) appends ellipsis and preserves total toolCalls count
    const truncatedDiag = describeEmptySubagentResult({
      status: "timeout",
      turnsUsed: 12,
      toolCalls: 25,
      steps: [{ toolCallId: "c1", toolName: "ls\x1b[31m", status: "done" }],
      mutated: false,
    });
    expect(truncatedDiag).toContain("timed out without writing a final answer");
    expect(truncatedDiag).toContain("It ran 25 tool call(s) over 12 turn(s): ls, ...");
    expect(truncatedDiag).not.toContain("\x1b");

    // No tools run
    const noToolsDiag = describeEmptySubagentResult({
      status: "completed",
      turnsUsed: 1,
      toolCalls: 0,
      steps: [],
    });
    expect(noToolsDiag).toContain("It ran no tools over 1 turn(s).");

    // Non-empty summary still wins over empty diagnostic
    expect(
      formatSubagentPartialBody("completed", "All good.", undefined, { turnsUsed: 1, toolCalls: 0 }),
    ).toBe("All good.");
    // Backward compatibility when 4th argument is omitted
    expect(formatSubagentPartialBody("completed", "", undefined)).toBe("");
  });

  it("forces toolChoice='none' on the final turn of a bounded subagent run", async () => {
    const agentDir = makeTempDir("tea-sub-final-tc-agent-");
    const repo = makeTempDir("tea-sub-final-tc-repo-");
    writeFileSync(join(repo, "a.txt"), "hello\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const seenToolChoices: Array<unknown> = [];
    const seenToolResults: string[] = [];
    let callCount = 0;

    const res = await runSubagent({
      prompt: "Inspect repo",
      cwd: repo,
      agentDir,
      maxTurns: 3,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, ctx: unknown, opts?: unknown) => {
        callCount += 1;
        seenToolChoices.push((opts as { toolChoice?: unknown } | undefined)?.toolChoice);
        const mod = m as { api: string; provider: string; id: string };
        const msgs = (ctx as { messages?: Array<{ role?: string; content?: Array<{ text?: string }> }> })?.messages ?? [];
        for (const msg of msgs) {
          if (msg.role === "toolResult") {
            for (const part of msg.content ?? []) {
              if (typeof part.text === "string") seenToolResults.push(part.text);
            }
          }
        }
        if (callCount <= 2) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: `tc-${callCount}`, name: "ls", arguments: { path: "." } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Final report produced on turn 3." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(res.turnsUsed).toBe(3);
    expect(res.summary).toBe("Final report produced on turn 3.");
    expect(seenToolChoices).toEqual([undefined, undefined, "none"]);
    expect(seenToolResults.some((t) => t.includes("Final turn remaining (turn 3/3)"))).toBe(true);
  });

  it("emits at most one last-20% budget ramp notice per turn on maxTurns>=10 and locks toolChoice='none' on turn 10", async () => {
    const agentDir = makeTempDir("tea-sub-ramp-agent-");
    const repo = makeTempDir("tea-sub-ramp-repo-");
    writeFileSync(join(repo, "file1.txt"), "one\n", "utf8");
    writeFileSync(join(repo, "file2.txt"), "two\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const seenToolChoices: Array<unknown> = [];
    const noticesByCall: Array<{ call: number; rampCount: number; finalCount: number }> = [];
    let callCount = 0;

    const res = await runSubagent({
      prompt: "Long bounded audit",
      cwd: repo,
      agentDir,
      maxTurns: 10,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, ctx: unknown, opts?: unknown) => {
        callCount += 1;
        seenToolChoices.push((opts as { toolChoice?: unknown } | undefined)?.toolChoice);
        const mod = m as { api: string; provider: string; id: string };
        const msgs = (ctx as { messages?: Array<{ role?: string; content?: Array<{ text?: string }> }> })?.messages ?? [];
        let rampCount = 0;
        let finalCount = 0;
        for (const msg of msgs) {
          if (msg.role === "toolResult") {
            for (const part of msg.content ?? []) {
              if (typeof part.text === "string") {
                if (part.text.includes("[tea-subagent] Step budget:")) rampCount += 1;
                if (part.text.includes("[tea-subagent] Final turn remaining")) finalCount += 1;
              }
            }
          }
        }
        noticesByCall.push({ call: callCount, rampCount, finalCount });

        if (callCount === 7) {
          // Two parallel tool calls on turn 7 (entering turn 8/10) must emit ONLY ONE ramp notice
          return makeAssistantStream({
            role: "assistant",
            content: [
              { type: "toolCall", id: "tc-7a", name: "read", arguments: { path: "file1.txt" } },
              { type: "toolCall", id: "tc-7b", name: "read", arguments: { path: "file2.txt" } },
            ],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        if (callCount < 10) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: `tc-${callCount}`, name: "ls", arguments: { path: ".", limit: callCount } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Wrapped up cleanly on turn 10." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(res.turnsUsed).toBe(10);
    expect(seenToolChoices.slice(0, 9)).toEqual(Array(9).fill(undefined));
    expect(seenToolChoices[9]).toBe("none");

    // Cumulative counts observed at each turn start:
    // Turns 1..7: 0 ramp, 0 final
    expect(noticesByCall[6]).toEqual({ call: 7, rampCount: 0, finalCount: 0 });
    // Turn 8 (after 2 parallel calls on turn 7): exactly 1 ramp notice, 0 final
    expect(noticesByCall[7]).toEqual({ call: 8, rampCount: 1, finalCount: 0 });
    // Turn 9 (after turn 8): 2 ramp notices total, 0 final
    expect(noticesByCall[8]).toEqual({ call: 9, rampCount: 2, finalCount: 0 });
    // Turn 10 (after turn 9): 2 ramp notices total, 1 final notice
    expect(noticesByCall[9]).toEqual({ call: 10, rampCount: 2, finalCount: 1 });
  });

  it("surfaces structured empty-answer diagnostics across single and parallel output formatters", async () => {
    const agentDir = makeTempDir("tea-sub-empty-agent-");
    const repo = makeTempDir("tea-sub-empty-repo-");
    writeFileSync(join(repo, "item.txt"), "x\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let calls = 0;
    const res = await runSubagent({
      prompt: "Inspect and summarize",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown) => {
        calls += 1;
        const mod = m as { api: string; provider: string; id: string };
        if (calls <= 2) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: `tc-${calls}`, name: "ls", arguments: { path: ".", limit: calls } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "thinking", thinking: "running out of output tokens..." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "length",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(res.summary).toBe("");
    expect(res.lastStopReason).toBe("length");

    const singleOut = formatSubagentOutput("subagent", res);
    expect(singleOut).toContain("The subagent finished without writing a final answer.");
    expect(singleOut).toContain("It ran 2 tool call(s) over 3 turn(s): ls×2.");
    expect(singleOut).toContain("Finish reason: length.");
    expect(singleOut).toContain("hit the output token limit");
    expect(singleOut).not.toContain("(no summary returned)");

    const parallelOut = formatParallelSubagentOutput({
      total: 1,
      completed: 1,
      failed: 0,
      maxConcurrency: 1,
      durationMs: res.durationMs,
      mutated: false,
      results: [{ id: "task-1", result: res, skippedSkills: [] }],
    });
    expect(parallelOut).toContain("The subagent finished without writing a final answer.");
    expect(parallelOut).toContain("ls×2");
    expect(parallelOut).not.toContain("(no summary returned)");
  });

  it("sanitizes corrupted base64 images and malformed toolCall arguments in resumed subagent context", async () => {
    const agentDir = makeTempDir("tea-sub-sanitize-agent-");
    const repo = makeTempDir("tea-sub-sanitize-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let capturedMessages: Array<{ role?: string; content?: unknown }> = [];
    const res = await runSubagent({
      prompt: "Continue from prior history",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      resumeMessages: [
        { role: "user", content: [{ type: "text", text: "check screenshot" }] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-old", name: "ls", arguments: '{"path":"."}' }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: makeUsage(),
          stopReason: "toolUse",
          timestamp: Date.now() - 2000,
        },
        {
          role: "toolResult",
          toolCallId: "tc-old",
          toolName: "ls",
          content: [
            { type: "text", text: "ok" },
            { type: "image", data: "not-valid-[REDACTED]-base64", mimeType: "image/png" },
          ],
          isError: false,
          timestamp: Date.now() - 1000,
        },
      ],
      streamFn: (m: unknown, ctx: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        capturedMessages = ((ctx as { messages?: Array<{ role?: string; content?: unknown }> })?.messages ?? []);
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Recovered cleanly." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    const assistantMsg = capturedMessages.find((m) => m.role === "assistant") as
      | { content?: Array<{ type?: string; arguments?: unknown }> }
      | undefined;
    expect(assistantMsg?.content?.[0]?.arguments).toEqual({ path: "." });

    const toolMsg = capturedMessages.find((m) => m.role === "toolResult") as
      | { content?: Array<{ type?: string; text?: string }> }
      | undefined;
    expect(toolMsg?.content?.[1]).toEqual({ type: "text", text: CORRUPTED_IMAGE_PLACEHOLDER });
  });

  it("skips toolChoice='none' on bedrock-converse-stream and still emits final-turn notice after blocked penultimate calls", async () => {
    const agentDir = makeTempDir("tea-sub-bedrock-blocked-agent-");
    const repo = makeTempDir("tea-sub-bedrock-blocked-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);
    const bedrockModel = { ...model, api: "bedrock-converse-stream" };

    const seenToolChoices: Array<unknown> = [];
    const seenNoticeTexts: string[] = [];
    let callCount = 0;

    const res = await runSubagent({
      prompt: "Attempt disallowed write then wrap up",
      cwd: repo,
      agentDir,
      capability: "readonly-shell",
      maxTurns: 2,
      model: bedrockModel,
      modelRuntime: runtime,
      streamFn: (m: unknown, ctx: unknown, opts?: unknown) => {
        callCount += 1;
        seenToolChoices.push((opts as { toolChoice?: unknown } | undefined)?.toolChoice);
        const mod = m as { api: string; provider: string; id: string };
        const msgs = (ctx as { messages?: Array<{ role?: string; content?: unknown }> })?.messages ?? [];
        for (const msg of msgs) {
          if (typeof msg.content === "string") {
            seenNoticeTexts.push(msg.content);
          } else if (Array.isArray(msg.content)) {
            for (const part of msg.content as Array<{ text?: unknown }>) {
              if (typeof part?.text === "string") seenNoticeTexts.push(part.text);
            }
          }
        }
        if (callCount === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: "tc-blocked", name: "bash", arguments: { command: "touch forbidden.txt" } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Wrapped up on Bedrock turn 2." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(res.turnsUsed).toBe(2);
    expect(seenToolChoices).toEqual([undefined, undefined]);
    expect(seenNoticeTexts.some((t) => t.includes("Final turn remaining (turn 2/2)"))).toBe(true);
  });
});
