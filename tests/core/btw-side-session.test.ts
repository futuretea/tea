import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BtwStreamEvent,
  createBtwSideSession,
  formatBtwHandoffThread,
} from "../../src/core/btw/side-session.js";
import type { GuardrailsConfig } from "../../src/core/config-schema.js";

const BASE_GUARDRAILS: GuardrailsConfig = {
  readonly: false,
  gitWriteAuth: false,
  secretDrop: true,
};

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
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantStream(
  message: Record<string, unknown>,
  waitOrDelay: number | Promise<void> = 0,
  signal?: AbortSignal,
) {
  const donePromise = new Promise<Record<string, unknown>>((resolveMsg) => {
    if (signal?.aborted) {
      resolveMsg({ ...message, stopReason: "aborted", content: [{ type: "text", text: "" }] });
      return;
    }
    if (typeof waitOrDelay === "number") {
      if (waitOrDelay <= 0) {
        resolveMsg(message);
        return;
      }
      const timer = setTimeout(() => resolveMsg(message), waitOrDelay);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolveMsg({ ...message, stopReason: "aborted", content: [{ type: "text", text: "" }] });
        },
        { once: true },
      );
      return;
    }
    let settled = false;
    const finish = (msg: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      resolveMsg(msg);
    };
    signal?.addEventListener(
      "abort",
      () => finish({ ...message, stopReason: "aborted", content: [{ type: "text", text: "" }] }),
      { once: true },
    );
    void waitOrDelay.then(() => finish(message));
  });

  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      const finalMsg = await donePromise;
      if (finalMsg.stopReason === "aborted") {
        yield { type: "error", reason: "aborted", error: finalMsg };
      } else {
        yield { type: "done", reason: finalMsg.stopReason, message: finalMsg };
      }
    },
    result: () => donePromise,
  };
}

async function createOfflineRuntime(agentDir: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = runtime.getModels()[0];
  if (!model) throw new Error("Expected at least one builtin model in Pi ModelRuntime");
  await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
  return { runtime, model };
}

describe("Tea-native BTW guarded side sessions", () => {
  it("restricts /btw ask (readonly) to read/grep/find/ls and excludes nested subagents", async () => {
    const agentDir = makeTempDir("tea-btw-ro-agent-");
    const repo = makeTempDir("tea-btw-ro-repo-");
    writeFileSync(join(repo, "note.txt"), "hello btw\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const events: BtwStreamEvent[] = [];
    let turn = 0;
    const side = await createBtwSideSession({
      cwd: repo,
      agentDir,
      mode: "readonly",
      guardrails: BASE_GUARDRAILS,
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      onEvent: (ev) => events.push(ev),
      streamFn: (m: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        turn += 1;
        if (turn === 1) {
          return makeAssistantStream({
            role: "assistant",
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
            content: [{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "note.txt" } }],
          });
        }
        return makeAssistantStream({
          role: "assistant",
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
          content: [{ type: "text", text: "Read note.txt successfully." }],
        });
      },
    });

    try {
      expect(side.getActiveToolNames().sort()).toEqual(["find", "grep", "ls", "read"]);
      const answer = await side.ask("What is in note.txt?");
      expect(answer).toBe("Read note.txt successfully.");
      expect(events.filter((ev) => ev.kind === "text_delta").map((ev) => ev.text).join("")).toBe(answer);
      expect(side.getExchanges()).toEqual([{ user: "What is in note.txt?", assistant: "Read note.txt successfully." }]);
      expect(events.some((e) => e.kind === "tool" && e.tool?.toolName === "read" && e.tool.kind === "tool_end" && !e.tool.isError)).toBe(true);
    } finally {
      side.dispose();
    }
  });

  it("streams each reply once and shows provider errors without saving them as answers", async () => {
    const agentDir = makeTempDir("tea-btw-events-");
    const { runtime, model } = await createOfflineRuntime(agentDir);
    const events: BtwStreamEvent[] = [];
    let failed = false;
    const side = await createBtwSideSession({
      cwd: agentDir, agentDir, mode: "readonly", guardrails: BASE_GUARDRAILS, readonlyModeEnabled: false,
      model, modelRuntime: runtime, onEvent: (event) => events.push(event),
      streamFn: () => {
        const message = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id, usage: makeUsage(), timestamp: Date.now(),
          stopReason: failed ? "error" : "stop", errorMessage: failed ? "Model unavailable" : undefined,
          content: failed ? [] : [{ type: "text", text: "Hello" }],
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...message, content: [] } };
            if (failed) yield { type: "error", reason: "error", error: message };
            else {
              yield { type: "text_delta", contentIndex: 0, delta: "Hello", partial: message };
              yield { type: "done", reason: "stop", message };
            }
          },
          result: async () => message,
        };
      },
    });
    try {
      await side.ask("Greet me");
      expect(events.filter((ev) => ev.kind === "text_delta")).toEqual([{ kind: "text_delta", text: "Hello" }]);
      failed = true;
      await side.ask("Again");
      expect(side.getExchanges()).toEqual([{ user: "Greet me", assistant: "Hello" }]);
      expect(events).toContainEqual({ kind: "error", text: "Model unavailable" });
    } finally {
      side.dispose();
    }
  });

  it("dynamically enforces newly enabled /readonly, protectedPaths, and git commit blocks on reused contextual sessions", async () => {
    const agentDir = makeTempDir("tea-btw-dyn-agent-");
    const repo = makeTempDir("tea-btw-dyn-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let liveReadonly = false;
    let livePlanMode: { active: true; allowPlanFileWrite: false; teaHome: string } | undefined;
    const liveGuardrails: GuardrailsConfig = {
      ...BASE_GUARDRAILS,
      protectedPaths: [{ glob: "secrets/**", sourceLayer: "shared" }],
    };

    const toolEndResults: Array<{ toolName: string; isError: boolean }> = [];
    let callStep = 0;

    const side = await createBtwSideSession({
      cwd: repo,
      agentDir,
      mode: "contextual",
      guardrails: liveGuardrails,
      readonlyModeEnabled: false,
      resolvePolicy: () => ({ guardrails: liveGuardrails, readonlyModeEnabled: liveReadonly, planMode: livePlanMode }),
      model,
      modelRuntime: runtime,
      onEvent: (ev) => {
        if (ev.kind === "tool" && ev.tool?.kind === "tool_end") {
          toolEndResults.push({ toolName: ev.tool.toolName, isError: Boolean(ev.tool.isError) });
        }
      },
      streamFn: (m: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        callStep += 1;
        if (callStep === 1) {
          // Turn 1: allowed normal write + blocked protectedPaths write + blocked git commit
          return makeAssistantStream({
            role: "assistant",
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
            content: [
              { type: "toolCall", id: "tc-ok", name: "write", arguments: { path: "ok.txt", content: "v1" } },
              { type: "toolCall", id: "tc-prot", name: "write", arguments: { path: "secrets/key.txt", content: "nope" } },
              { type: "toolCall", id: "tc-commit", name: "bash", arguments: { command: "git commit -m test" } },
            ],
          });
        }
        if (callStep === 2) {
          return makeAssistantStream({
            role: "assistant",
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "stop",
            timestamp: Date.now(),
            content: [{ type: "text", text: "Turn 1 done." }],
          });
        }
        if (callStep === 3) {
          // Turn 2 (after /readonly on): write MUST now be blocked dynamically!
          return makeAssistantStream({
            role: "assistant",
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
            content: [{ type: "toolCall", id: "tc-blocked-ro", name: "write", arguments: { path: "blocked-after-ro.txt", content: "v2" } }],
          });
        }
        if (callStep === 4) {
          return makeAssistantStream({
            role: "assistant",
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "stop",
            timestamp: Date.now(),
            content: [{ type: "text", text: "Turn 2 blocked as expected." }],
          });
        }
        if (callStep === 5) {
          // Turn 3 (after /plan active with allowPlanFileWrite: false): repo write, managed plan.md write, and mutating shell all blocked!
          return makeAssistantStream({
            role: "assistant",
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
            content: [
              { type: "toolCall", id: "tc-plan-repo", name: "write", arguments: { path: "plan-blocked.txt", content: "v3" } },
              { type: "toolCall", id: "tc-plan-md", name: "write", arguments: { path: join(agentDir, "plans", "20261222-p", "plan.md"), content: "# hijack" } },
              { type: "toolCall", id: "tc-plan-sh", name: "bash", arguments: { command: "rm -f script.sh" } },
            ],
          });
        }
        return makeAssistantStream({
          role: "assistant",
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
          content: [{ type: "text", text: "Turn 3 plan-blocked as expected." }],
        });
      },
    });

    try {
      expect(side.getActiveToolNames()).not.toContain("subagent");
      expect(side.getActiveToolNames()).not.toContain("parallel_readonly_subagents");

      const t1 = await side.ask("Write ok.txt and try protected + commit");
      expect(t1).toBe("Turn 1 done.");
      expect(readFileSync(join(repo, "ok.txt"), "utf8")).toBe("v1");
      expect(existsSync(join(repo, "secrets/key.txt"))).toBe(false);
      expect(toolEndResults.find((r) => r.toolName === "bash")?.isError).toBe(true);

      // Dynamically enable /readonly on the already-created BTW session
      liveReadonly = true;
      const t2 = await side.ask("Now try writing another file");
      expect(t2).toBe("Turn 2 blocked as expected.");
      expect(existsSync(join(repo, "blocked-after-ro.txt"))).toBe(false);

      // Dynamically enable /plan (readonlyModeEnabled: false, planMode.active: true, allowPlanFileWrite: false)
      writeFileSync(join(repo, "script.sh"), "echo ok\n", "utf8");
      liveReadonly = false;
      livePlanMode = { active: true, allowPlanFileWrite: false, teaHome: agentDir };
      const resultsBeforePlan = toolEndResults.length;
      const t3 = await side.ask("Try mutating under Plan mode");
      expect(t3).toBe("Turn 3 plan-blocked as expected.");
      expect(existsSync(join(repo, "plan-blocked.txt"))).toBe(false);
      expect(existsSync(join(agentDir, "plans", "20261222-p", "plan.md"))).toBe(false);
      const planResults = toolEndResults.slice(resultsBeforePlan);
      expect(planResults).toHaveLength(3);
      expect(planResults.every((r) => r.isError)).toBe(true);
    } finally {
      side.dispose();
    }
  });

  it("guards concurrent ask/summarize, suppresses summarize stream events, and avoids returning stale seeded answers on abort", async () => {
    const agentDir = makeTempDir("tea-btw-life-agent-");
    const repo = makeTempDir("tea-btw-life-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const events: BtwStreamEvent[] = [];
    const usageRecords: Array<{ kind?: string; note?: string }> = [];
    let callNum = 0;
    let firstTurnGate = Promise.withResolvers<void>();
    const mainEntries = [
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text: "Main question" }], timestamp: Date.now() },
      },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
          content: [{ type: "text", text: "STALE_MAIN_SESSION_ANSWER" }],
        },
      },
    ];

    const side = await createBtwSideSession({
      cwd: repo,
      agentDir,
      mode: "contextual",
      guardrails: BASE_GUARDRAILS,
      readonlyModeEnabled: true,
      model,
      modelRuntime: runtime,
      mainEntries,
      mainLeafId: "m2",
      onEvent: (ev) => events.push(ev),
      onUsage: (rec) => {
        usageRecords.push(rec as { kind?: string; note?: string });
        if (usageRecords.length === 1) throw new Error("transient usage sink failure");
      },
      streamFn: (m: unknown, _ctx: unknown, opts?: { signal?: AbortSignal }) => {
        const mod = m as { api: string; provider: string; id: string };
        callNum += 1;
        if (callNum === 1) {
          return makeAssistantStream(
            {
              role: "assistant",
              api: mod.api,
              provider: mod.provider,
              model: mod.id,
              usage: makeUsage(),
              stopReason: "stop",
              timestamp: Date.now(),
              content: [{ type: "text", text: "Slow reply" }],
            },
            firstTurnGate.promise,
            opts?.signal,
          );
        }
        return makeAssistantStream({
          role: "assistant",
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
          content: [{ type: "text", text: callNum === 2 ? "Fresh reply" : "Summary text" }],
        });
      },
    });

    try {
      const slowAsk = side.ask("Slow question");
      expect(side.isBusy()).toBe(true);
      await expect(side.ask("Concurrent question")).rejects.toThrow("already processing");

      await side.abort();
      const abortedText = await slowAsk;
      expect(abortedText).not.toContain("STALE_MAIN_SESSION_ANSWER");
      expect(side.getExchanges()).toHaveLength(0);

      const okReply = await side.ask("Second question");
      expect(okReply).toBe("Fresh reply");
      expect(side.getExchanges()).toEqual([{ user: "Second question", assistant: "Fresh reply" }]);

      const eventCountBeforeSummarize = events.length;
      const summary = await side.summarize();
      expect(summary).toBe("Summary text");
      expect(events.length).toBe(eventCountBeforeSummarize);

      // onUsage recorded kind:"btw" for ask and summarize, and swallowed the first thrown error
      expect(usageRecords.some((r) => r.kind === "btw" && r.note === "btw:contextual")).toBe(true);
      expect(usageRecords.some((r) => r.kind === "btw" && r.note === "btw:contextual:summarize")).toBe(true);

      expect(formatBtwHandoffThread(side.getExchanges())).toBe("User: Second question\nAssistant: Fresh reply");
    } finally {
      firstTurnGate.resolve();
      side.dispose();
    }
  });
});
