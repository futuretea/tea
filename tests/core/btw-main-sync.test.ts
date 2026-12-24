import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  BTW_MAIN_SYNC_MESSAGE_TYPE,
  type BtwMainActivitySnapshot,
  BtwMainSyncTracker,
  countSafeSeedEntries,
  formatBtwMainToolArgsSummary,
} from "../../src/core/btw/main-sync.js";
import { createBtwSideSession } from "../../src/core/btw/side-session.js";
import type { GuardrailsConfig } from "../../src/core/config-schema.js";
import { BtwMainActivityTracker } from "../../src/extensions/btw/main-activity.js";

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
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeSystemEntry(id: string) {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "system",
      content: "",
      sections: { preamble: "PARENT_PREAMBLE" },
      toolsAdded: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }],
      timestamp: 1000,
    },
  };
}

function makeUserEntry(id: string, parentId: string | null, text: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1001 },
  };
}

function makeAssistantEntry(
  id: string,
  parentId: string | null,
  model: { api: string; provider: string; id: string },
  content: unknown[],
  stopReason = "stop",
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: makeUsage(),
      stopReason,
      content,
      timestamp: 1002,
    },
  };
}

function makeToolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:03.000Z",
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError,
      timestamp: 1003,
    },
  };
}

function extractMessagesText(messages: ReadonlyArray<{ content?: unknown }>): string {
  return messages
    .map((m) => {
      if (typeof m.content === "string") return m.content;
      if (!Array.isArray(m.content)) return "";
      return m.content
        .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
        .join("");
    })
    .join("\n");
}

async function createOfflineRuntime(agentDir: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = runtime.getModels()[0]!;
  await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
  return { runtime, model };
}

describe("BTW main-session incremental sync", () => {
  it("syncs new main-session turns into a reused contextual BTW session while preserving parent system prompt and skipping unchanged turns", async () => {
    const dir = makeTempDir("tea-btw-sync-");
    const { runtime, model } = await createOfflineRuntime(dir);

    const mainEntries: unknown[] = [
      makeSystemEntry("m0"),
      makeUserEntry("m1", "m0", "Initial main task"),
      makeAssistantEntry("m2", "m1", model, [{ type: "text", text: "Initial main reply." }]),
    ];
    let mainLeafId: string | null = "m2";
    let activity: BtwMainActivitySnapshot = { busy: false, activeTools: [] };

    const capturedCalls: Array<Array<{ role?: string; content?: unknown }>> = [];
    const side = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "contextual",
      guardrails: BASE_GUARDRAILS,
      readonlyModeEnabled: true,
      model,
      modelRuntime: runtime,
      readMainSession: () => ({ entries: [...mainEntries], leafId: mainLeafId, activity }),
      streamFn: (_m: unknown, ctxArg: unknown) => {
        const msgs = (ctxArg as { messages: Array<{ role?: string; content?: unknown }> }).messages;
        capturedCalls.push(msgs.map((msg) => ({ role: msg.role, content: msg.content })));
        const text = `BTW reply #${capturedCalls.length}`;
        const message = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
          content: [{ type: "text", text }],
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...message, content: [] } };
            yield { type: "done", reason: "stop", message };
          },
          result: async () => message,
        };
      },
    });

    try {
      // Turn 1: main session unchanged and idle -> boundary notice only, zero main-sync notice
      expect(await side.ask("First side question")).toBe("BTW reply #1");
      expect(capturedCalls).toHaveLength(1);
      expect(capturedCalls[0]!.filter((m) => m.role === "system")).toHaveLength(1);
      expect(JSON.stringify(capturedCalls[0])).toContain("[tea-btw]");
      expect(JSON.stringify(capturedCalls[0])).not.toContain(BTW_MAIN_SYNC_MESSAGE_TYPE);

      // Main session advances with a new user prompt, tool call, tool result, bashExecution (one excluded), and assistant reply
      mainEntries.push(
        makeUserEntry("m3", "m2", "Run tests and fix bug"),
        makeAssistantEntry(
          "m4",
          "m3",
          model,
          [
            { type: "text", text: "Running vitest now." },
            { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pnpm test" } },
          ],
          "toolUse",
        ),
        makeToolResultEntry("m5", "m4", "tc-1", "bash", "3 tests passed"),
        {
          type: "message",
          id: "m6",
          parentId: "m5",
          timestamp: "2026-01-01T00:00:04.000Z",
          message: {
            role: "bashExecution",
            command: "echo private",
            output: "SHOULD_NOT_APPEAR",
            exitCode: 0,
            cancelled: false,
            truncated: false,
            excludeFromContext: true,
            timestamp: 1004,
          },
        },
        makeAssistantEntry("m7", "m6", model, [{ type: "text", text: "All tests green now." }]),
      );
      mainLeafId = "m7";

      // summarize() must NOT consume or inject pending main-session updates
      const summary = await side.summarize();
      expect(summary).toBe("BTW reply #2");
      expect(JSON.stringify(capturedCalls[1])).not.toContain("All tests green now.");

      // Turn 2: next ask() receives the pending main-session delta and keeps parent system prompt intact
      expect(await side.ask("What is the latest status in main?")).toBe("BTW reply #3");
      const turn2Messages = capturedCalls[2]!;
      expect(turn2Messages.filter((m) => m.role === "system")).toHaveLength(1);
      const turn2Trailing = extractMessagesText(turn2Messages.slice(-2));
      expect(turn2Trailing).toContain(BTW_MAIN_SYNC_MESSAGE_TYPE);
      expect(turn2Trailing).toContain("Run tests and fix bug");
      expect(turn2Trailing).toContain('bash("pnpm test")');
      expect(turn2Trailing).toContain("3 tests passed");
      expect(turn2Trailing).toContain("All tests green now.");
      expect(turn2Trailing).not.toContain("SHOULD_NOT_APPEAR");

      // Turn 3: main session idle & unchanged -> no new sync notice appended
      const msgCountBeforeTurn3 = turn2Messages.length;
      expect(await side.ask("Follow-up without main changes")).toBe("BTW reply #4");
      const turn3Messages = capturedCalls[3]!;
      // Only +1 assistant from turn 2 and +1 user for turn 3 (no extra sync message)
      expect(turn3Messages.length).toBe(msgCountBeforeTurn3 + 2);
      expect(JSON.stringify(turn3Messages.at(-1))).not.toContain(BTW_MAIN_SYNC_MESSAGE_TYPE);
    } finally {
      side.dispose();
    }
  });

  it("trims dangling toolCalls at seed time, surfaces mid-turn busy state, and syncs completion without duplicating earlier entries", async () => {
    const dir = makeTempDir("tea-btw-midturn-");
    const { runtime, model } = await createOfflineRuntime(dir);

    const mainEntries: unknown[] = [
      makeSystemEntry("m0"),
      makeUserEntry("m1", "m0", "Check repo"),
      makeAssistantEntry(
        "m2",
        "m1",
        model,
        [
          { type: "toolCall", id: "tc-read", name: "read", arguments: { path: "README.md" } },
          { type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "pnpm test" } },
        ],
        "toolUse",
      ),
      makeToolResultEntry("m3", "m2", "tc-read", "read", "README content"),
    ];
    let mainLeafId: string | null = "m3";
    let activity: BtwMainActivitySnapshot = {
      busy: true,
      activeTools: [{ toolCallId: "tc-bash", toolName: "bash", argsSummary: "pnpm test" }],
      streamingText: "Still waiting on tests...",
    };

    const capturedCalls: Array<Array<{ role?: string; content?: unknown }>> = [];
    const side = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "readonly",
      guardrails: BASE_GUARDRAILS,
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      readMainSession: () => ({ entries: [...mainEntries], leafId: mainLeafId, activity }),
      streamFn: (_m: unknown, ctxArg: unknown) => {
        const msgs = (ctxArg as { messages: Array<{ role?: string; content?: unknown }> }).messages;
        capturedCalls.push(msgs.map((msg) => ({ role: msg.role, content: msg.content })));
        const message = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
          content: [{ type: "text", text: `Status #${capturedCalls.length}` }],
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...message, content: [] } };
            yield { type: "done", reason: "stop", message };
          },
          result: async () => message,
        };
      },
    });

    try {
      // Turn 1: dangling m2/m3 must NOT be seeded as raw assistant(toolCall) messages,
      // and must appear inside the sync notice along with live busy tool + streaming preview.
      expect(await side.ask("What is main doing right now?")).toBe("Status #1");
      const turn1Msgs = capturedCalls[0]!;
      const rawAssistantToolCalls = turn1Msgs.filter(
        (m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: { type?: string }) => b.type === "toolCall"),
      );
      expect(rawAssistantToolCalls).toHaveLength(0);
      const turn1Notice = extractMessagesText(turn1Msgs.slice(-1));
      expect(turn1Notice).toContain("[tea-btw]");
      expect(turn1Notice).toContain(BTW_MAIN_SYNC_MESSAGE_TYPE);
      expect(turn1Notice).toContain("README content");
      expect(turn1Notice).toContain('Main session status: busy — running tools: bash("pnpm test")');
      expect(turn1Notice).toContain("Still waiting on tests...");

      // Main finishes tc-bash and produces final assistant reply, then goes idle
      mainEntries.push(
        makeToolResultEntry("m4", "m3", "tc-bash", "bash", "All 42 tests passed"),
        makeAssistantEntry("m5", "m4", model, [{ type: "text", text: "Finished verification." }]),
      );
      mainLeafId = "m5";
      activity = { busy: false, activeTools: [] };

      // Turn 2: gets ONLY m4 + m5 + idle transition, NOT duplicated m3 ("README content")
      expect(await side.ask("Did it finish?")).toBe("Status #2");
      const turn2Notice = extractMessagesText(capturedCalls[1]!.slice(-1));
      expect(turn2Notice).toContain("All 42 tests passed");
      expect(turn2Notice).toContain("Finished verification.");
      expect(turn2Notice).toContain("Main session status: idle (previous run finished).");
      expect(turn2Notice).not.toContain("README content");
    } finally {
      side.dispose();
    }
  });

  it("handles main-session compaction without duplicating already-seen kept entries, redacts secrets, enforces recency budget, and keeps tangent isolated", () => {
    const dir = makeTempDir("tea-btw-compact-");
    const fakeModel = { api: "openai-responses", provider: "openai", id: "gpt-5" };
    const entries: unknown[] = [
      makeUserEntry("e1", null, "Old question"),
      makeAssistantEntry("e2", "e1", fakeModel, [{ type: "text", text: "Old answer" }]),
      makeUserEntry("e3", "e2", "Kept question"),
      makeAssistantEntry("e4", "e3", fakeModel, [{ type: "text", text: "Kept answer" }]),
    ];

    const tracker = new BtwMainSyncTracker(true);
    tracker.seedSession(dir, { entries, leafId: "e4" });
    expect(tracker.consumeDelta({ entries, leafId: "e4" })).toBeNull();

    // Compact e1..e2, keeping e3..e4, and append new e5 with a high-confidence secret
    const secret = `sk-ant-api03-${"S".repeat(32)}`;
    entries.push(
      {
        type: "compaction",
        id: "c1",
        parentId: "e4",
        timestamp: "2026-01-01T00:00:10.000Z",
        summary: "Compacted summary of earlier work",
        firstKeptEntryId: "e3",
        tokensBefore: 5000,
      },
      makeUserEntry("e5", "c1", `Post-compaction question with ${secret}`),
    );
    const delta = tracker.consumeDelta({ entries, leafId: "e5" });
    expect(delta).not.toBeNull();
    expect(delta).toContain("Compacted summary of earlier work");
    expect(delta).toContain("Post-compaction question with [REDACTED:");
    expect(delta).not.toContain(secret);
    // Already-seen kept entries e3/e4 must NOT be duplicated!
    expect(delta).not.toContain("Kept question");
    expect(delta).not.toContain("Kept answer");

    // Recency budget: flood 20 large updates and verify newest update + live status survive
    let parent = "e5";
    for (let i = 1; i <= 20; i += 1) {
      const id = `bulk-${i}`;
      entries.push(makeUserEntry(id, parent, `BULK_${i}: ${"x".repeat(1200)}`));
      parent = id;
    }
    const boundedDelta = tracker.consumeDelta({
      entries,
      leafId: parent,
      activity: { busy: true, activeTools: [{ toolCallId: "t-live", toolName: "grep", argsSummary: "sync" }] },
    });
    expect(boundedDelta).not.toBeNull();
    expect(boundedDelta!.length).toBeLessThanOrEqual(12_200);
    expect(boundedDelta).toContain("older main-session updates omitted");
    expect(boundedDelta).toContain("BULK_20:");
    expect(boundedDelta).toContain('grep("sync")');

    // Tangent tracker stays permanently isolated
    const tangentTracker = new BtwMainSyncTracker(false);
    tangentTracker.seedSession(dir, { entries, leafId: parent });
    expect(tangentTracker.consumeDelta({ entries, leafId: parent })).toBeNull();

    // Direct countSafeSeedEntries check for complete tool turn vs incomplete tool turn
    expect(
      countSafeSeedEntries([
        { sourceEntry: { id: "a" } as never, messages: [makeAssistantEntry("a", null, fakeModel, [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], "toolUse").message as never] },
        { sourceEntry: { id: "r" } as never, messages: [makeToolResultEntry("r", "a", "t1", "read", "ok").message as never] },
      ]),
    ).toBe(2);
    expect(
      countSafeSeedEntries([
        { sourceEntry: { id: "a" } as never, messages: [makeAssistantEntry("a", null, fakeModel, [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], "toolUse").message as never] },
      ]),
    ).toBe(0);
  });

  it("syncs empty-to-populated main session transitions, formats bash/branch/custom notices, and redacts streaming rollover secrets", async () => {
    const dir = makeTempDir("tea-btw-edge-");
    const { runtime, model } = await createOfflineRuntime(dir);

    // 1. Empty main session at BTW creation -> populated main session on Turn 2 (including bashExecution, branch_summary, custom_message)
    const entries: unknown[] = [];
    let leafId: string | null = null;
    const tracker = new BtwMainSyncTracker(true);
    tracker.seedSession(dir, { entries, leafId });
    expect(tracker.consumeDelta({ entries, leafId })).toBeNull();

    entries.push(
      makeSystemEntry("s0"),
      makeUserEntry("u1", "s0", "First main prompt"),
      {
        type: "message",
        id: "b1",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "bashExecution",
          command: "git status -s",
          output: "M src/index.ts",
          exitCode: 0,
          cancelled: false,
          truncated: false,
          excludeFromContext: false,
          timestamp: 1002,
        },
      },
      {
        type: "branch_summary",
        id: "bs1",
        parentId: "b1",
        timestamp: "2026-01-01T00:00:03.000Z",
        summary: "Came back from feature branch",
        fromId: "old-leaf",
      },
      {
        type: "custom_message",
        id: "cm1",
        parentId: "bs1",
        timestamp: "2026-01-01T00:00:04.000Z",
        customType: "tea-plan-notice",
        content: "Plan phase switched to executing",
        display: false,
      },
      makeAssistantEntry("a1", "cm1", model, [{ type: "text", text: "Started executing plan." }]),
    );
    leafId = "a1";
    const populatedDelta = tracker.consumeDelta({ entries, leafId });
    expect(populatedDelta).not.toBeNull();
    expect(populatedDelta).toContain("First main prompt");
    expect(populatedDelta).toContain("User shell (! git status -s, exit 0):\nM src/index.ts");
    expect(populatedDelta).toContain("[Main session branch summary]\nCame back from feature branch");
    expect(populatedDelta).toContain("[Notice (tea-plan-notice)]: Plan phase switched to executing");
    expect(populatedDelta).toContain("Started executing plan.");
    expect(populatedDelta).not.toContain("PARENT_PREAMBLE");

    // 2. BtwMainActivityTracker redacts high-confidence secrets BEFORE rollover slicing (straddling length - 2000 boundary)
    const activity = new BtwMainActivityTracker();
    activity.onAgentStart();
    const secretTail = "Z".repeat(32);
    const boundarySecret = `sk-ant-api03-${secretTail}`;
    // Place secret so its prefix is before index (total - 2000) and its tail crosses into the kept 2000-char tail
    const prefixPad = "a".repeat(2_020);
    const suffixPad = "b".repeat(1_990);
    activity.onMessageStart("assistant");
    activity.onMessageUpdate("assistant", { type: "text_delta", delta: prefixPad + boundarySecret + suffixPad });
    const snap = activity.snapshot();
    expect(snap.busy).toBe(true);
    expect(snap.streamingText).toBeDefined();
    expect(snap.streamingText).not.toContain(secretTail);
    expect(snap.streamingText).not.toContain("sk-ant-api03-");

    // Duplicate toolCallId must not evict an unrelated active tool at MAX_ACTIVE_TOOLS
    for (let i = 1; i <= 8; i += 1) {
      activity.onToolStart({ toolCallId: `tc-${i}`, toolName: "read", args: { path: `f${i}.ts` } });
    }
    activity.onToolStart({ toolCallId: "tc-2", toolName: "read", args: { path: "f2-updated.ts" } });
    expect(activity.snapshot().activeTools.map((t) => t.toolCallId)).toContain("tc-1");
    expect(activity.snapshot().activeTools).toHaveLength(8);

    // message_end clears streaming preview while staying busy; agent_settled resets all state
    activity.onMessageEnd("assistant");
    expect(activity.snapshot().busy).toBe(true);
    expect(activity.snapshot().streamingText).toBeUndefined();
    activity.onAgentFinish();
    expect(activity.snapshot()).toEqual({ busy: false, activeTools: [] });

    // 3. Failed ask() after before_agent_start keeps synced main-session update in BTW transcript without duplicating it on retry
    const mainEntries2: unknown[] = [makeSystemEntry("p0"), makeUserEntry("p1", "p0", "Initial")];
    let mainLeaf2: string | null = "p1";
    let callIdx = 0;
    const seenContexts: string[] = [];
    const side = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "contextual",
      guardrails: BASE_GUARDRAILS,
      readonlyModeEnabled: true,
      model,
      modelRuntime: runtime,
      readMainSession: () => ({ entries: [...mainEntries2], leafId: mainLeaf2 }),
      streamFn: (_m: unknown, ctxArg: unknown) => {
        callIdx += 1;
        const msgs = (ctxArg as { messages: Array<{ content?: unknown }> }).messages;
        seenContexts.push(extractMessagesText(msgs));
        const isErr = callIdx === 1;
        const message = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: makeUsage(),
          stopReason: isErr ? "error" : "stop",
          errorMessage: isErr ? "Transient failure" : undefined,
          timestamp: Date.now(),
          content: isErr ? [] : [{ type: "text", text: "Recovered answer" }],
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...message, content: [] } };
            if (isErr) yield { type: "error", reason: "error", error: message };
            else yield { type: "done", reason: "stop", message };
          },
          result: async () => message,
        };
      },
    });
    try {
      mainEntries2.push(makeAssistantEntry("p2", "p1", model, [{ type: "text", text: "UNIQUE_MAIN_UPDATE_42" }]));
      mainLeaf2 = "p2";
      await side.ask("First attempt (fails)");
      expect(await side.ask("Retry question")).toBe("Recovered answer");
      // The synced notice was persisted on attempt 1, stays visible in attempt 2's history, and is NOT duplicated
      const matches = seenContexts[1]!.match(/UNIQUE_MAIN_UPDATE_42/g) ?? [];
      expect(matches).toHaveLength(1);
    } finally {
      side.dispose();
    }
  });

  it("strips ANSI/OSC/BiDi before redacting secrets across sync & activity, trims orphan trailing toolResults, and preserves surrogate pairs", () => {
    const secretTail = "Q".repeat(36);
    const ansiWrappedSecret = `\x1b[31msk-ant-\x1b[0mapi03-${secretTail}\u202e\x1b]0;evil\x07`;

    // 1. formatBtwMainToolArgsSummary strips ANSI/BiDi before redacting and avoids splitting trailing emoji surrogate pairs
    const summarized = formatBtwMainToolArgsSummary("bash", { command: `curl -H ${ansiWrappedSecret}` });
    expect(summarized).toBeDefined();
    expect(summarized).not.toContain(secretTail);
    expect(summarized).not.toContain("\x1b");
    expect(summarized).not.toContain("\u202e");

    const emojiCmd = `${"x".repeat(118)}😀tail`;
    const truncated = formatBtwMainToolArgsSummary("bash", { command: emojiCmd })!;
    expect(truncated.endsWith("…")).toBe(true);
    const beforeEllipsis = truncated.charCodeAt(truncated.length - 2);
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true);

    // 2. BtwMainSyncTracker.consumeDelta sanitizes ANSI/BiDi before redaction (toolName, content, live activity)
    const tracker = new BtwMainSyncTracker(true);
    tracker.seedSession("/tmp", { entries: [], leafId: null });
    const delta = tracker.consumeDelta({
      entries: [
        {
          type: "message",
          id: "e1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { role: "user", content: `Check ${ansiWrappedSecret}` },
        },
      ],
      leafId: "e1",
      activity: {
        busy: true,
        activeTools: [{ toolCallId: "t1", toolName: "bash\x1b[31m", argsSummary: ansiWrappedSecret }],
        streamingText: `Draft ${ansiWrappedSecret}`,
      },
    });
    expect(delta).toBeTruthy();
    expect(delta).not.toContain(secretTail);
    expect(delta).not.toContain("\x1b");
    expect(delta).not.toContain("\u202e");

    // 3. BtwMainActivityTracker rollover sanitizes ANSI-wrapped secrets before slicing
    const act = new BtwMainActivityTracker();
    act.onAgentStart();
    act.onMessageStart("assistant");
    act.onMessageUpdate("assistant", {
      type: "text_delta",
      delta: `${"a".repeat(2_020)}${ansiWrappedSecret}${"b".repeat(1_990)}`,
    });
    const snap = act.snapshot();
    expect(snap.streamingText).toBeDefined();
    expect(snap.streamingText).not.toContain(secretTail);
    expect(snap.streamingText).not.toContain("\x1b");

    // 4. countSafeSeedEntries trims orphan trailing toolResult runs with no preceding assistant toolCall
    const projected = [
      { sourceEntry: { id: "u1" }, messages: [{ role: "user", content: "hi" }] },
      { sourceEntry: { id: "tr1" }, messages: [{ role: "toolResult", toolCallId: "orphan-1", content: "out" }] },
      { sourceEntry: { id: "tr2" }, messages: [{ role: "toolResult", toolCallId: "orphan-2", content: "out2" }] },
    ];
    expect(countSafeSeedEntries(projected as never)).toBe(1);
  });
});
