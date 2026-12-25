import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupSpilledOutputs } from "../../src/core/guard/output-truncation.js";
import {
  DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY,
  type ParallelSubagentsProgress,
  clampParallelReadonlyCapability,
  formatParallelSubagentOutput,
  formatParallelSubagentProgress,
  resolveParallelConcurrency,
  runParallelReadonlySubagents,
} from "../../src/core/subagent-parallel.js";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  type SubagentRequest,
  type SubagentResult,
} from "../../src/core/subagent-policy.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeStreamFn(replyText: string, delayMs: number) {
  return (modelArg: unknown) => {
    const mod = (modelArg ?? {}) as { api?: string; provider?: string; id?: string };
    const assistantMsg = {
      role: "assistant",
      content: [{ type: "text", text: replyText }],
      api: mod.api ?? "openai-responses",
      provider: mod.provider ?? "openai",
      model: mod.id ?? "gpt-test",
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        await new Promise((r) => setTimeout(r, delayMs));
        yield { type: "start", partial: assistantMsg };
        yield { type: "done", reason: "stop", message: assistantMsg };
      },
      result: async () => assistantMsg,
    };
  };
}

function makeBaseResult(req: SubagentRequest, overrides: Partial<SubagentResult> = {}): SubagentResult {
  return {
    status: "completed",
    summary: `done:${req.prompt}`,
    turnsUsed: 1,
    durationMs: 5,
    toolsAllowed: req.capability === "readonly-shell" ? ["read", "grep", "find", "ls", "bash"] : ["read", "grep", "find", "ls"],
    capability: req.capability ?? "readonly",
    agent: req.agentName,
    loadedSkills: [],
    mutated: false,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("parallel read-only subagent orchestration", () => {
  it("enforces capability clamping, concurrency bounds, and non-nested tool exclusions", () => {
    expect(clampParallelReadonlyCapability("readonly")).toBe("readonly");
    expect(clampParallelReadonlyCapability("readonly-shell")).toBe("readonly-shell");
    expect(clampParallelReadonlyCapability("shell")).toBe("readonly-shell");
    expect(clampParallelReadonlyCapability("write")).toBe("readonly-shell");
    expect(clampParallelReadonlyCapability(undefined)).toBe("readonly");

    expect(resolveParallelConcurrency(undefined)).toBe(DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY);
    expect(DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY).toBe(6);
    expect(resolveParallelConcurrency(Number.NaN)).toBe(DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY);
    expect(resolveParallelConcurrency(0)).toBe(1);
    expect(resolveParallelConcurrency(12)).toBe(12);

    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("parallel_readonly_subagents");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("parallel_readonly_subagents");
  });

  it("bounds active workers to maxConcurrency while preserving deterministic input order", async () => {
    let active = 0;
    let peakActive = 0;
    const delays = [60, 10, 45, 5, 25];
    const progressEvents: ParallelSubagentsProgress[] = [];

    const res = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      tasks: delays.map((ms, i) => ({
        id: `t${i + 1}`,
        request: {
          prompt: `task-${i + 1}-${ms}`,
          cwd: "/tmp",
          agentDir: "/tmp",
          agentName: `agent-${i + 1}`,
          capability: i === 1 ? "readonly-shell" : i === 2 ? "write" : "readonly",
        },
      })),
      onProgress: (snapshot) => progressEvents.push(snapshot),
      runner: async (req) => {
        // Every parallel task must run with readonlyModeEnabled forced on and clamped capability.
        expect(req.readonlyModeEnabled).toBe(true);
        expect(req.capability === "readonly" || req.capability === "readonly-shell").toBe(true);
        active += 1;
        peakActive = Math.max(peakActive, active);
        const ms = Number(req.prompt.split("-")[2] ?? 5);
        await new Promise((r) => setTimeout(r, ms));
        active -= 1;
        return makeBaseResult(req);
      },
    });

    expect(peakActive).toBe(2);
    expect(res.total).toBe(5);
    expect(res.completed).toBe(5);
    expect(res.failed).toBe(0);
    expect(res.maxConcurrency).toBe(2);
    expect(res.results.map((r) => r.id)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    expect(res.results[1]?.result.capability).toBe("readonly-shell");
    expect(res.results[2]?.result.capability).toBe("readonly-shell");
    expect(progressEvents.length).toBeGreaterThan(2);
    expect(progressEvents[progressEvents.length - 1]?.completed).toBe(5);
    expect(formatParallelSubagentProgress(progressEvents[progressEvents.length - 1]!)).toContain("5/5 completed");
    expect(formatParallelSubagentOutput(res)).toContain("## [t1]");
  });

  it("isolates per-task runtime failures, aggregates mutations, and cancels queued tasks on parent abort", async () => {
    const res = await runParallelReadonlySubagents({
      maxConcurrency: 3,
      tasks: [
        { id: "ok-1", request: { prompt: "good-1", cwd: "/tmp", agentDir: "/tmp" } },
        { id: "boom", request: { prompt: "explode", cwd: "/tmp", agentDir: "/tmp" } },
        { id: "ok-2", request: { prompt: "good-2", cwd: "/tmp", agentDir: "/tmp", capability: "readonly-shell" } },
      ],
      runner: async (req) => {
        if (req.prompt === "explode") throw new Error("upstream 503");
        return makeBaseResult(req, { mutated: req.prompt === "good-2" });
      },
    });

    expect(res.completed).toBe(2);
    expect(res.failed).toBe(1);
    expect(res.mutated).toBe(true);
    expect(res.results[1]?.result.status).toBe("error");
    expect(res.results[1]?.result.error).toContain("upstream 503");

    const controller = new AbortController();
    let startedCount = 0;
    const abortedRes = await runParallelReadonlySubagents({
      maxConcurrency: 1,
      signal: controller.signal,
      tasks: [
        { id: "first", request: { prompt: "first", cwd: "/tmp", agentDir: "/tmp" } },
        { id: "queued", request: { prompt: "queued", cwd: "/tmp", agentDir: "/tmp" } },
      ],
      runner: async (req) => {
        startedCount += 1;
        controller.abort();
        return makeBaseResult(req);
      },
    });

    expect(startedCount).toBe(1);
    expect(abortedRes.results[0]?.result.status).toBe("completed");
    expect(abortedRes.results[1]?.result.status).toBe("aborted");
  });

  it("rejects empty task lists and executes larger batches without an artificial 6-task cap", async () => {
    await expect(runParallelReadonlySubagents({ tasks: [] })).rejects.toThrow(/at least 1 task/);
    const batch = Array.from({ length: 8 }, (_, i) => ({
      id: `t${i + 1}`,
      request: { prompt: `task-${i + 1}`, cwd: "/tmp", agentDir: "/tmp" },
    }));
    const res = await runParallelReadonlySubagents({
      tasks: batch,
      runner: async (req) => makeBaseResult(req),
    });
    expect(res.total).toBe(8);
    expect(res.completed).toBe(8);
    expect(res.maxConcurrency).toBe(DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY);
  });

  it.each(["readonly-shell", "shell", "write"] as const)("isolates parallel %s and readonly tool sets in offline Pi SDK sessions", async (capability) => {
    const dir = makeTempDir("tea-parallel-sdk-");
    const agentDir = makeTempDir("tea-parallel-agent-");
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0];
    if (!model) throw new Error("Expected at least one builtin model in Pi ModelRuntime");
    await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");

    const activeTools: Record<string, string[]> = {};
    let disposedCount = 0;

    const res = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      tasks: [
        {
          id: "sec",
          request: {
            prompt: "security review",
            cwd: dir,
            agentDir,
            agentName: "security-reviewer",
            capability: "readonly",
            modelRuntime: runtime,
            model,
            streamFn: makeFakeStreamFn("security-ok", 40),
            onSessionCreated: (info) => { activeTools.sec = info.activeTools; },
            onDispose: () => {
              disposedCount += 1;
            },
          },
        },
        {
          id: "code",
          request: {
            prompt: "code review",
            cwd: dir,
            agentDir,
            agentName: "code-reviewer",
            capability,
            modelRuntime: runtime,
            model,
            streamFn: makeFakeStreamFn("code-ok", 10),
            onSessionCreated: (info) => { activeTools.code = info.activeTools; },
            onDispose: () => {
              disposedCount += 1;
            },
          },
        },
      ],
    });

    expect(res.completed).toBe(2);
    expect(res.failed).toBe(0);
    expect(disposedCount).toBe(2);
    expect(res.results.map((r) => r.result.summary)).toEqual(["security-ok", "code-ok"]);
    expect(activeTools.sec).not.toContain("bash");
    expect(activeTools.code).toContain("bash");
    expect(res.results[1]?.result.capability).toBe("readonly-shell");
    for (const tools of Object.values(activeTools)) {
      expect(tools).not.toContain("parallel_readonly_subagents");
      expect(tools).not.toContain("subagent");
      expect(tools).not.toContain("write");
      expect(tools).not.toContain("edit");
    }
  });

  it("streams per-task lastActivity into parallel progress snapshots and survives observer errors", async () => {
    const renderedSnapshots: string[] = [];
    let progressCalls = 0;

    const res = await runParallelReadonlySubagents({
      maxConcurrency: 2,
      tasks: [
        { id: "rev-1", request: { prompt: "a", cwd: "/tmp", agentDir: "/tmp", agentName: "code-review" } },
        { id: "rev-2", request: { prompt: "b", cwd: "/tmp", agentDir: "/tmp", agentName: "security" } },
      ],
      onProgress: (snapshot) => {
        progressCalls += 1;
        renderedSnapshots.push(formatParallelSubagentProgress(snapshot));
        if (progressCalls === 2) throw new Error("ui glitch");
      },
      runner: async (req) => {
        req.onActivity?.({ kind: "tool_call", turn: 2, maxTurns: 8, toolName: "read", detail: "src/index.ts" });
        return makeBaseResult(req);
      },
    });

    expect(res.completed).toBe(2);
    expect(res.failed).toBe(0);
    expect(renderedSnapshots.some((text) => text.includes("running — turn 2/8 · read src/index.ts"))).toBe(true);
  });

  it("redacts boundary-straddling tokens and PEM private keys before formatParallelSubagentOutput truncation and /tmp spill", () => {
    const token = `ghp_${"P".repeat(36)}`;
    const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9";
    const pem = `${"-----BEGIN "}PRIVATE KEY-----\n${pemBody}\n${"-----END "}PRIVATE KEY-----`;
    const errToken = `ghp_${"Q".repeat(36)}`;
    // Place token right across the 45% head cut of 6,000 chars (~2,700) and PEM across the tail cut
    const summary = `${"a".repeat(2_685)} ${token} ${"b".repeat(2_000)} ${pem} ${"c".repeat(2_500)}`;

    try {
      const formatted = formatParallelSubagentOutput({
        total: 1,
        completed: 0,
        failed: 1,
        maxConcurrency: 2,
        durationMs: 15,
        mutated: false,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        results: [
          {
            id: "audit-1",
            skippedSkills: [],
            result: {
              status: "error",
              summary,
              error: `token leaked: ${errToken}`,
              turnsUsed: 1,
              durationMs: 15,
              toolsAllowed: ["read"],
              capability: "readonly",
              agent: "security",
              loadedSkills: [],
              mutated: false,
            },
          },
        ],
      });

      expect(formatted).not.toContain("ghp_P");
      expect(formatted).not.toContain("ghp_Q");
      expect(formatted).not.toContain(pemBody);
      expect(formatted).toContain("[REDACTED:");

      const spillMatch = /full output saved to\s+(\S+\/output\.log)/i.exec(formatted);
      expect(spillMatch?.[1]).toBeTruthy();
      const spilled = readFileSync(spillMatch![1]!, "utf8");
      expect(spilled).not.toContain(token);
      expect(spilled).not.toContain(pemBody);
      expect(spilled).toContain("[REDACTED:");
    } finally {
      cleanupSpilledOutputs();
    }
  });

  it("labels partial summaries on timeout/aborted/turn_budget_exceeded while leaving completed outputs unlabeled", () => {
    const formatted = formatParallelSubagentOutput({
      total: 2,
      completed: 1,
      failed: 1,
      maxConcurrency: 2,
      durationMs: 30,
      mutated: false,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      results: [
        {
          id: "ok-1",
          skippedSkills: [],
          result: {
            status: "completed",
            summary: "Complete audit report.",
            turnsUsed: 1,
            durationMs: 10,
            toolsAllowed: ["read"],
            capability: "readonly",
            loadedSkills: [],
            mutated: false,
          },
        },
        {
          id: "to-2",
          skippedSkills: [],
          result: {
            status: "timeout",
            summary: "Inspected first 2 modules.",
            turnsUsed: 3,
            durationMs: 20,
            toolsAllowed: ["read"],
            capability: "readonly",
            loadedSkills: [],
            mutated: false,
          },
        },
      ],
    });
    expect(formatted).toContain("Complete audit report.");
    expect(formatted).toContain("Partial output produced before timeout (incomplete evidence, not a final conclusion):");
    expect(formatted).toContain("Inspected first 2 modules.");
  });
});
