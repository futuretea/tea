import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBtwStreamOptions, createBtwSideSession } from "../../src/core/btw/side-session.js";
import { resolveExternalMounts } from "../../src/core/mounts.js";
import { extractResumableMessages } from "../../src/core/subagent-activity.js";
import {
  clampEphemeralCacheRetention,
  createSubagentIsolationSettings,
  runSubagent,
} from "../../src/core/subagent-policy.js";
import {
  buildPromptSuggestionStreamOptions,
  buildRecentConversationPromptFromEntries,
} from "../../src/core/suggestion/prompt-suggestion.js";
import { PrefixStabilityMonitor, fingerprintSystemPromptOptions } from "../../src/core/tui/prefix-fingerprint.js";
import { formatTurnTimingLines, parseTurnTimingData } from "../../src/core/tui/turn-telemetry.js";
import { measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { registerSubagentExtension } from "../../src/extensions/subagent/subagent-ext.js";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("prompt-cache optimizations", () => {
  it("disables background CacheWarmer in subagent/BTW isolation settings and clamps ephemeral cacheRetention to short", () => {
    const settings = createSubagentIsolationSettings();
    expect(settings.getCacheWarmingMode()).toBe("off");

    expect(clampEphemeralCacheRetention(undefined)).toEqual({ cacheRetention: "short" });
    expect(clampEphemeralCacheRetention({ sessionId: "s1" })).toEqual({ sessionId: "s1", cacheRetention: "short" });
    expect(clampEphemeralCacheRetention({ cacheRetention: "long", signal: undefined })).toEqual({
      cacheRetention: "short",
      signal: undefined,
    });
    expect(clampEphemeralCacheRetention({ cacheRetention: "short" })).toEqual({ cacheRetention: "short" });
    expect(clampEphemeralCacheRetention({ cacheRetention: "none" })).toEqual({ cacheRetention: "none" });
  });

  it("sets cacheRetention: 'none' on prompt suggestions and orders static instructions/skills ahead of rolling conversation", () => {
    const controller = new AbortController();
    expect(buildPromptSuggestionStreamOptions({ reasoning: true }, controller.signal)).toEqual({
      maxRetries: 0,
      signal: controller.signal,
      cacheRetention: "none",
      disableContinuation: true,
      reasoning: "minimal",
    });
    expect(buildPromptSuggestionStreamOptions({ reasoning: false }, controller.signal)).toEqual({
      maxRetries: 0,
      signal: controller.signal,
      cacheRetention: "none",
      disableContinuation: true,
      maxTokens: 220,
    });

    const built = buildRecentConversationPromptFromEntries(
      [
        { type: "message", message: { role: "user", content: "Review code for the auth bug" } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Reviewed." }], stopReason: "stop" } },
      ],
      { availableSkills: [{ name: "review-code", description: "Review code" }] },
    );
    expect(built.hasContext).toBe(true);
    const skillsIdx = built.prompt.indexOf("<available_skills>");
    const convIdx = built.prompt.indexOf("<conversation>");
    expect(skillsIdx).toBeGreaterThan(0);
    expect(convIdx).toBeGreaterThan(skillsIdx);
  });

  it("preserves role: 'system' messages and sessionId across subagent resume and clamps stream cacheRetention to short", async () => {
    const cleaned = extractResumableMessages([
      { role: "system", content: "", sections: { preamble: "SYS" }, toolsAdded: [{ name: "read" }] },
      { role: "user", content: "inspect" },
      { role: "assistant", content: [{ type: "text", text: "Checked." }], stopReason: "stop" },
      { role: "user", content: "aborted turn" },
    ]);
    expect(cleaned).toHaveLength(3);
    expect((cleaned[0] as { role: string }).role).toBe("system");
    expect((cleaned[2] as { role: string }).role).toBe("assistant");

    const dir = makeTempDir("tea-cache-subagent-");
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "offline");

    const capturedCalls: Array<{ messages: Array<{ role?: string }>; options?: { sessionId?: string; cacheRetention?: string } }> = [];
    const makeStream = () =>
      vi.fn((_m: unknown, ctxArg: { messages: Array<{ role?: string }> }, optsArg?: { sessionId?: string; cacheRetention?: string }) => {
        capturedCalls.push({ messages: ctxArg.messages, options: optsArg });
        const msg = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [{ type: "text", text: "Done." }],
          stopReason: "stop",
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...msg, content: [] } };
            yield { type: "done", reason: "stop", message: msg };
          },
          result: async () => msg,
        };
      });

    const first = await runSubagent({
      prompt: "First check",
      cwd: dir,
      agentDir: dir,
      capability: "readonly",
      modelRuntime: runtime,
      model,
      streamFn: makeStream(),
    });
    expect(first.status).toBe("completed");
    expect(first.sessionId).toBeTruthy();
    expect(first.messages?.[0]).toMatchObject({ role: "system" });
    expect(capturedCalls[0]?.options?.cacheRetention).toBe("short");

    const resumed = await runSubagent({
      prompt: "Follow-up check",
      cwd: dir,
      agentDir: dir,
      capability: "readonly",
      modelRuntime: runtime,
      model,
      resumeMessages: first.messages,
      resumeSessionId: first.sessionId,
      streamFn: makeStream(),
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.sessionId).toBe(first.sessionId);
    expect(capturedCalls[1]?.options?.sessionId).toBe(first.sessionId);
    expect(capturedCalls[1]?.options?.cacheRetention).toBe("short");
    // Leading role: "system" stays at index 0 (not moved after history!)
    expect(capturedCalls[1]?.messages[0]?.role).toBe("system");
    expect(capturedCalls[1]?.messages.filter((m) => m.role === "system")).toHaveLength(1);
  });

  it("preserves parent leading system message verbatim in seeded BTW side sessions while keeping readonly tools enforced", async () => {
    const dir = makeTempDir("tea-cache-btw-");
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "offline");

    const parentSystemMsg = {
      role: "system",
      content: "",
      sections: { preamble: "PARENT_SYSTEM_PREAMBLE", project_context: "PARENT_PROJECT_RULES" },
      toolsAdded: [
        { name: "read", description: "read", parameters: { type: "object", properties: {} } },
        { name: "edit", description: "edit", parameters: { type: "object", properties: {} } },
        { name: "subagent", description: "subagent", parameters: { type: "object", properties: {} } },
      ],
      timestamp: 1000,
    };
    const mainEntries = [
      { type: "message", id: "m0", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: parentSystemMsg },
      { type: "message", id: "m1", parentId: "m0", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "Parent Q", timestamp: 1001 } },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: "text", text: "Parent A" }],
          stopReason: "stop",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: 1002,
        },
      },
    ];

    const captured: Array<{
      messages: Array<{ role?: string; content?: unknown; sections?: unknown; toolsAdded?: unknown }>;
      options?: { cacheRetention?: string; sessionId?: string; disableContinuation?: boolean };
    }> = [];
    const streamFn = vi.fn((
      _m: unknown,
      ctxArg: { messages: Array<{ role?: string; content?: unknown; sections?: unknown; toolsAdded?: unknown }> },
      optsArg?: { cacheRetention?: string; sessionId?: string; disableContinuation?: boolean },
    ) => {
      captured.push({ messages: ctxArg.messages, options: optsArg });
      const msg = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        usage: { input: 5, output: 4, cacheRead: 100, cacheWrite: 0, totalTokens: 109, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: "text", text: "Side answer." }],
        stopReason: "stop",
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...msg, content: [] } };
          yield { type: "done", reason: "stop", message: msg };
        },
        result: async () => msg,
      };
    });

    const realInMemory = SessionManager.inMemory.bind(SessionManager);
    const createdChildManagers: Array<{ opts: unknown; manager: SessionManager }> = [];
    const inMemorySpy = vi.spyOn(SessionManager, "inMemory").mockImplementation((cwdArg, optsArg, entriesArg) => {
      const manager = realInMemory(cwdArg, optsArg, entriesArg);
      createdChildManagers.push({ opts: optsArg, manager });
      return manager;
    });
    cleanups.push(() => inMemorySpy.mockRestore());

    const side = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "readonly",
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      parentSessionId: "main-session-cache-1",
      mainEntries,
      mainLeafId: "m2",
    });
    cleanups.push(() => side.dispose());

    // Child SessionManager MUST keep a distinct random lifecycle sessionId so dispose() never cleans up parentSessionId
    expect(createdChildManagers).toHaveLength(1);
    expect(createdChildManagers[0]!.opts).toBeUndefined();
    const childLifecycleId = createdChildManagers[0]!.manager.getSessionId();
    expect(childLifecycleId).toBeTruthy();
    expect(childLifecycleId).not.toBe("main-session-cache-1");

    // Executable active tools stay strictly readonly
    expect(side.getActiveToolNames().sort()).toEqual(["find", "grep", "ls", "read"]);

    const answer = await side.ask("Explain Parent A");
    expect(answer).toBe("Side answer.");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.options?.cacheRetention).toBe("short");
    expect(captured[0]?.options?.sessionId).toBe("main-session-cache-1");
    expect(captured[0]?.options?.disableContinuation).toBe(true);
    // Exactly 1 system message (the parent's verbatim leading system message, no child system diff!)
    const systemMsgs = captured[0]!.messages.filter((m) => m.role === "system");
    expect(systemMsgs).toHaveLength(1);
    expect(systemMsgs[0]?.sections).toEqual(parentSystemMsg.sections);
    expect(systemMsgs[0]?.toolsAdded).toEqual(parentSystemMsg.toolsAdded);
    // BTW boundary guidance is delivered as a trailing message after parent history
    const trailingText = JSON.stringify(captured[0]!.messages.slice(3));
    expect(trailingText).toContain("[tea-btw]");
    expect(trailingText).toContain("Explain Parent A");

    // summarize() also inherits parentSessionId + disableContinuation on the shared prefix
    const summary = await side.summarize();
    expect(summary).toBe("Side answer.");
    expect(captured).toHaveLength(2);
    expect(captured[1]?.options?.cacheRetention).toBe("short");
    expect(captured[1]?.options?.sessionId).toBe("main-session-cache-1");
    expect(captured[1]?.options?.disableContinuation).toBe(true);

    // Disposing the side session uses the child lifecycle ID, never the parent sessionId
    side.dispose();
    expect(createdChildManagers[0]!.manager.getSessionId()).toBe(childLifecycleId);
    expect(createdChildManagers[0]!.manager.getSessionId()).not.toBe("main-session-cache-1");

    // Uncached calls (cacheRetention: "none", e.g., internal Pi compaction summaries) must NOT inherit parentSessionId
    expect(
      applyBtwStreamOptions({ cacheRetention: "none", sessionId: "summary-call-id" }, "main-session-cache-1"),
    ).toEqual({ cacheRetention: "none", sessionId: "summary-call-id" });

    // Tangent mode does NOT share parent token-0 prefix and must NOT inherit parentSessionId or force disableContinuation
    const tangent = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "tangent",
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      parentSessionId: "main-session-cache-1",
      mainEntries,
      mainLeafId: "m2",
    });
    cleanups.push(() => tangent.dispose());
    expect(await tangent.ask("Unrelated tangent")).toBe("Side answer.");
    expect(captured).toHaveLength(3);
    expect(captured[2]?.options?.sessionId).toBeTruthy();
    expect(captured[2]?.options?.sessionId).not.toBe("main-session-cache-1");
    expect(captured[2]?.options?.disableContinuation).toBeUndefined();

    // Unseeded contextual/readonly mode (no parent leading role: "system" message) must NOT inherit parentSessionId
    const unseeded = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "contextual",
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      parentSessionId: "main-session-cache-1",
      mainEntries: [],
      mainLeafId: null,
    });
    cleanups.push(() => unseeded.dispose());
    expect(await unseeded.ask("Fresh session question")).toBe("Side answer.");
    expect(captured).toHaveLength(4);
    expect(captured[3]?.options?.sessionId).toBeTruthy();
    expect(captured[3]?.options?.sessionId).not.toBe("main-session-cache-1");
    expect(captured[3]?.options?.disableContinuation).toBeUndefined();

    // Seeded /btw applies active branch tea-compaction-cache-watermark so prefix stays byte-aligned with main session
    const watermarkEntries = [
      ...mainEntries,
      {
        type: "message",
        id: "m3",
        parentId: "m2",
        timestamp: "2026-01-01T00:00:03.000Z",
        message: {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: "toolCall", id: "tc-old", name: "bash", arguments: { command: "echo hi" } }],
          stopReason: "toolUse",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: 1003,
        },
      },
      {
        type: "message",
        id: "m4",
        parentId: "m3",
        timestamp: "2026-01-01T00:00:04.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc-old",
          toolName: "bash",
          content: [{ type: "text", text: "Z".repeat(2_000) }],
          isError: false,
          timestamp: 1004,
        },
      },
      {
        type: "custom",
        id: "c1",
        parentId: "m4",
        timestamp: "2026-01-01T00:00:05.000Z",
        customType: "tea-compaction-cache-watermark",
        data: { watermarkToolCallId: "tc-old", clearedCount: 1, savedTokens: 8_500 },
      },
    ];
    const aligned = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "readonly",
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      parentSessionId: "main-session-cache-1",
      mainEntries: watermarkEntries,
      mainLeafId: "c1",
    });
    cleanups.push(() => aligned.dispose());
    expect(await aligned.ask("Check cleared prefix")).toBe("Side answer.");
    expect(captured).toHaveLength(5);
    const alignedSerialized = JSON.stringify(captured[4]!.messages);
    expect(alignedSerialized).toContain("[Output cleared at compaction to save context: 2000 chars from bash (tc-old).");
    expect(alignedSerialized).not.toContain("Z".repeat(2_000));

    // When toolOutputClearing is disabled, /btw preserves raw tool output verbatim
    const rawBtw = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "readonly",
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      parentSessionId: "main-session-cache-1",
      toolOutputClearing: false,
      mainEntries: watermarkEntries,
      mainLeafId: "c1",
    });
    cleanups.push(() => rawBtw.dispose());
    expect(await rawBtw.ask("Check raw prefix")).toBe("Side answer.");
    expect(captured).toHaveLength(6);
    expect(JSON.stringify(captured[5]!.messages)).toContain("Z".repeat(2_000));

    // Inactive sibling branch watermark must NEVER leak onto or shadow the active branch when seeding /btw
    const branchedEntries = [
      ...watermarkEntries,
      {
        type: "custom",
        id: "sibling-wm",
        parentId: "m4",
        timestamp: "2026-01-01T00:00:06.000Z",
        customType: "tea-compaction-cache-watermark",
        data: { watermarkToolCallId: "tc-sibling-only", clearedCount: 1, savedTokens: 8_500 },
      },
    ];
    // Leaf is m4 (before both c1 and sibling-wm): neither watermark is on the active branch -> raw output stays intact!
    const preWatermarkBranch = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "readonly",
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      parentSessionId: "main-session-cache-1",
      mainEntries: branchedEntries,
      mainLeafId: "m4",
    });
    cleanups.push(() => preWatermarkBranch.dispose());
    expect(await preWatermarkBranch.ask("Check branch isolation")).toBe("Side answer.");
    expect(captured).toHaveLength(7);
    expect(JSON.stringify(captured[6]!.messages)).toContain("Z".repeat(2_000));

    // Leaf is c1 (active branch has c1 = tc-old, even though sibling-wm appears later in the flat tree array!)
    const activeBranchWithLaterSibling = await createBtwSideSession({
      cwd: dir,
      agentDir: dir,
      mode: "readonly",
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      parentSessionId: "main-session-cache-1",
      mainEntries: branchedEntries,
      mainLeafId: "c1",
    });
    cleanups.push(() => activeBranchWithLaterSibling.dispose());
    expect(await activeBranchWithLaterSibling.ask("Check non-shadowed active branch")).toBe("Side answer.");
    expect(captured).toHaveLength(8);
    expect(JSON.stringify(captured[7]!.messages)).toContain("[Output cleared at compaction to save context: 2000 chars from bash (tc-old).");
  });

  it("sorts mounted skill files deterministically and freezes tea_agents mid-window with tail update messages", async () => {
    const dir = makeTempDir("tea-cache-mounts-");
    for (const name of ["z-skill", "a-skill", "m-skill"]) {
      const sdir = join(dir, "skills", name);
      mkdirSync(sdir, { recursive: true });
      writeFileSync(join(sdir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\nBody`, "utf8");
    }
    const resolved = resolveExternalMounts(
      { rules: [], skills: [join(dir, "skills")], agents: [], packs: [], skillTiers: [] },
      dir,
    );
    expect(resolved.skills.always.map((s) => s.name)).toEqual(["a-skill", "m-skill", "z-skill"]);

    // Verify subagent-ext freezes sections.tea_agents after first answered turn and emits tail update on override
    const teaHome = makeTempDir("tea-cache-home-");
    const repo = makeTempDir("tea-cache-repo-");
    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "reviewer.md"), "---\nname: reviewer\ndescription: Review\ncapability: readonly\n---\nReview.", "utf8");
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ mounts: { agents: [agentsDir] }, bundledExtensions: { teaStack: false } }), "utf8");

    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const branchEntries: Array<Record<string, unknown>> = [];
    const fakePi = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool: () => {},
      registerCommand: () => {},
      appendEntry: (customType: string, data: unknown) => {
        branchEntries.push({ type: "custom", customType, data });
      },
    };
    registerSubagentExtension(fakePi as never, { ...process.env, TEA_HOME: teaHome });

    const fakeCtx = {
      cwd: repo,
      hasUI: false,
      ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      modelRegistry: { getAll: () => [], hasConfiguredAuth: () => true },
    };

    const runBeforeStart = (sections: Record<string, string>) =>
      (handlers.get("before_agent_start") ?? []).map((fn) => fn({ systemPromptOptions: { sections } }, fakeCtx));

    // Turn 1: initial catalog written into sections.tea_agents; aborted turn must NOT freeze it
    const sec1: Record<string, string> = {};
    const res1 = runBeforeStart(sec1);
    expect(sec1.tea_agents).toContain("reviewer [readonly]");
    expect(res1.filter(Boolean)).toHaveLength(0);
    for (const fn of handlers.get("agent_end") ?? []) {
      fn({ messages: [{ role: "assistant", stopReason: "aborted" }] }, fakeCtx);
    }

    // Override before first answered turn still updates sections.tea_agents directly
    branchEntries.push({
      type: "custom",
      customType: "tea-subagent-overrides",
      data: { defaultModel: "openai/gpt-4.1", defaultEffort: "medium", roles: {} },
    });
    const sec1Retry: Record<string, string> = {};
    const res1Retry = runBeforeStart(sec1Retry);
    expect(sec1Retry.tea_agents).toContain("openai/gpt-4.1");
    expect(res1Retry.filter(Boolean)).toHaveLength(0);

    // Commit turn 1 on answered agent_end
    for (const fn of handlers.get("agent_end") ?? []) {
      fn({ messages: [{ role: "assistant", stopReason: "stop" }] }, fakeCtx);
    }

    // Mid-session override added AFTER first answered turn
    branchEntries.push({
      type: "custom",
      customType: "tea-subagent-overrides",
      data: { defaultModel: "openai/gpt-5", defaultEffort: "high", roles: {} },
    });

    // Turn 2: sections.tea_agents stays frozen at committed value, and tail update message is returned
    const sec2: Record<string, string> = {};
    const res2 = runBeforeStart(sec2);
    expect(sec2.tea_agents).toBe(sec1Retry.tea_agents);
    const updateMsg = res2
      .map((r) => (r as { message?: { customType?: string; content?: string; display?: boolean } } | undefined)?.message)
      .find((m) => m?.customType === "tea-agents-update");
    expect(updateMsg?.display).toBe(false);
    expect(updateMsg?.content).toContain("openai/gpt-5");
  });

  it("re-announces /readonly tail notice after session_compact drops earlier notice from buildContextEntries", async () => {
    const teaHome = makeTempDir("tea-cache-ro-home-");
    const repo = makeTempDir("tea-cache-ro-repo-");
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const fullBranch: Array<Record<string, unknown>> = [];
    let contextEntries: Array<Record<string, unknown>> = [];

    const fakePi = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        commands.set(name, def);
      },
      registerMessageRenderer: () => {},
      appendEntry: (customType: string, data: unknown) => {
        fullBranch.push({ type: "custom", customType, data });
      },
    };
    registerGuardGateExtension(fakePi as never, { ...process.env, TEA_HOME: teaHome });

    const fakeCtx = {
      cwd: repo,
      hasUI: false,
      ui: { setStatus: () => {}, notify: () => {} },
      sessionManager: {
        getBranch: () => fullBranch,
        getEntries: () => fullBranch,
        buildContextEntries: () => contextEntries,
      },
    };

    await commands.get("readonly")!.handler("on", fakeCtx);
    const emitStart = () =>
      (handlers.get("before_agent_start") ?? [])
        .map((fn) => fn({ systemPromptOptions: { sections: {} } }, fakeCtx))
        .map((r) => (r as { message?: { customType?: string; content?: string; details?: { enabled?: boolean } } } | undefined)?.message)
        .find((m) => m?.customType === "tea-readonly-notice");

    // First turn announces [tea-readonly]
    const firstNotice = emitStart();
    expect(firstNotice?.details?.enabled).toBe(true);
    const noticeEntry = { type: "custom_message", customType: "tea-readonly-notice", details: { enabled: true } };
    fullBranch.push(noticeEntry);
    contextEntries = [noticeEntry];

    // Simulate compaction: fullBranch still retains old notice, but buildContextEntries dropped it
    contextEntries = [];
    for (const fn of handlers.get("session_compact") ?? []) fn({}, fakeCtx);

    // Next turn re-announces [tea-readonly] so model sees it after compaction
    const postCompactNotice = emitStart();
    expect(postCompactNotice?.details?.enabled).toBe(true);
    expect(postCompactNotice?.content).toContain("[tea-readonly]");
  });

  it("monitors prefix stability across answered turns and renders subtle drift cue only on unexpected drift", () => {
    const monitor = new PrefixStabilityMonitor();
    const baseOpts = {
      cwd: "/repo",
      sections: { tea_agents: "a", preamble: "p" },
      selectedTools: ["read", "edit"],
      skills: [{ name: "s1", filePath: "/s1/SKILL.md", disableModelInvocation: false }],
    };

    // Order-insensitive section keys hash identically
    const fp1 = fingerprintSystemPromptOptions(baseOpts);
    const fp2 = fingerprintSystemPromptOptions({
      ...baseOpts,
      sections: { preamble: "p", tea_agents: "a" },
    });
    expect(fp1).toEqual(fp2);

    // Turn 1 establishes baseline (no drift)
    monitor.observeBeforeTurn({ modelKey: "anthropic/claude-sonnet-4-5", systemPromptOptions: baseOpts });
    expect(monitor.commitTurnEnd(true)).toBeUndefined();

    // Turn 2 identical -> no drift
    monitor.observeBeforeTurn({ modelKey: "anthropic/claude-sonnet-4-5", systemPromptOptions: baseOpts });
    expect(monitor.commitTurnEnd(true)).toBeUndefined();

    // Aborted turn with mutated options does not poison baseline
    monitor.observeBeforeTurn({
      modelKey: "anthropic/claude-sonnet-4-5",
      systemPromptOptions: { ...baseOpts, selectedTools: ["read"] },
    });
    expect(monitor.commitTurnEnd(false)).toBeUndefined();

    // Turn 3 mutates system prompt -> reports "system"
    monitor.observeBeforeTurn({
      modelKey: "anthropic/claude-sonnet-4-5",
      systemPromptOptions: { ...baseOpts, sections: { preamble: "CHANGED", tea_agents: "a" } },
    });
    expect(monitor.commitTurnEnd(true)).toBe("system");

    // Turn 4 mutates tools order -> reports "tools"
    monitor.observeBeforeTurn({
      modelKey: "anthropic/claude-sonnet-4-5",
      systemPromptOptions: { ...baseOpts, sections: { preamble: "CHANGED", tea_agents: "a" }, selectedTools: ["edit", "read"] },
    });
    expect(monitor.commitTurnEnd(true)).toBe("tools");

    // Intentional model switch starts a new epoch -> no drift
    monitor.observeBeforeTurn({
      modelKey: "openai/gpt-5",
      systemPromptOptions: { ...baseOpts, selectedTools: ["read"] },
    });
    expect(monitor.commitTurnEnd(true)).toBeUndefined();

    // Turn telemetry renders drift cue cleanly and respects width bounds
    const plainTheme = { fg: (_c: string, s: string) => s };
    const parsed = parseTurnTimingData({
      durationMs: 4200,
      steps: 1,
      toolCalls: 0,
      outcome: "completed",
      prefixDrift: "system",
      usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 500 },
    });
    expect(parsed?.prefixDrift).toBe("system");
    const lines = formatTurnTimingLines(parsed!, 100, plainTheme);
    expect(lines).toHaveLength(2);
    expect(stripAnsi(lines[1]!)).toContain("prefix changed (system)");
    expect(measureVisibleWidth(lines[1]!)).toBeLessThanOrEqual(100);
  });
});
