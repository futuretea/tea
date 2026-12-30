import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  ModelRuntime,
  createEventBus,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../src/core/config/config-cache.js";
import { extractAccessedPathsFromToolEvent } from "../../src/core/guard/context/accessed-paths.js";
import {
  discoverUndisclosedNestedAgentsFiles,
  inspectDisclosedNestedAgentsChanges,
  snapshotSelfKnownNestedAgentsFiles,
} from "../../src/core/guard/context/nested-agents-md.js";
import {
  discoverUndisclosedRepoContracts,
  extractContractSectionOutline,
  inspectDisclosedRepoContractsChanges,
  snapshotSelfKnownRepoContracts,
} from "../../src/core/guard/context/repo-contracts.js";
import { SessionModelRuntimeCache } from "../../src/core/guard/session/usage-bridge.js";
import { createEmptySubagentUsage } from "../../src/core/subagent/activity-log.js";
import {
  buildSubagentResult,
  createInitialSubagentTracker,
  createSubagentPolicyExtension,
} from "../../src/core/subagent/policy-hooks.js";
import { SubagentRunHistoryStore } from "../../src/core/subagent/run-history.js";
import {
  createSubagentLazyContextHook,
  resolveSubagentGlobalRules,
} from "../../src/core/subagent/subagent-context.js";
import type { SubagentResult } from "../../src/core/subagent-policy.js";
import { registerMountsExtension } from "../../src/extensions/mounts-ext.js";
import { registerSessionRemindersExtension } from "../../src/extensions/session/reminders/index.js";
import { ForegroundSubagentTracker } from "../../src/extensions/subagent/foreground-tracker.js";
import { buildParallelTaskSpecs } from "../../src/extensions/subagent/subagent-request.js";
import {
  executeParallelReadonlySubagents,
  publishManualResultCard,
  resolveConfiguredSubagentInput,
} from "../../src/extensions/subagent/subagent-runner.js";
import { persistRunHistory } from "../../src/extensions/subagent/subagent-ui.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearEffectiveConfigCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createRemindersHarness(env: NodeJS.ProcessEnv, cwd: string) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void }
  >();
  const eventBus = createEventBus();
  const branchEntries: unknown[] = [];
  const notifications: Array<{ text: string; level: string }> = [];

  const pi = {
    events: eventBus,
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void }) {
      commands.set(name, spec);
    },
    appendEntry(customType: string, data: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    getCommands: () => [],
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    ui: {
      notify: (text: string, level = "info") => notifications.push({ text, level }),
    },
    sessionManager: {
      getBranch: () => branchEntries,
      getEntries: () => branchEntries,
      getSessionId: () => "sess-contracts-reg",
    },
    getSystemPromptOptions: () => ({ contextFiles: [], skills: [], sections: {} }),
  } as unknown as ExtensionCommandContext;

  registerMountsExtension(pi, env);
  registerSessionRemindersExtension(pi, env);

  const emit = async (eventName: string, event: unknown) => {
    const out: unknown[] = [];
    for (const fn of handlers.get(eventName) ?? []) {
      out.push(await fn(event, ctx));
    }
    return out;
  };

  return { pi, ctx, commands, branchEntries, notifications, emit };
}

describe("repo-contracts and path-extraction regressions", () => {
  it("delivers /refresh updates one-shot and handles /reload diff + tombstone + re-disclosure", async () => {
    const teaHome = makeTempDir("tea-reg-home-");
    const root = makeTempDir("tea-reg-repo-");
    mkdirSync(join(root, "src", "sub"), { recursive: true });
    writeFileSync(join(root, "REVIEW.md"), "Root review v1.\n");
    writeFileSync(join(root, "src", "sub", "CONTRACT.md"), "# Sub\n\n## API\nOld body.\n");
    writeFileSync(join(root, "src", "sub", "mod.ts"), "export const x = 1;\n");

    const env = { ...process.env, TEA_HOME: teaHome, HOME: teaHome };
    const harness = createRemindersHarness(env, root);
    await harness.emit("session_start", { reason: "startup" });

    // Initial discovery
    await harness.emit("tool_result", {
      toolName: "read",
      input: { path: "src/sub/mod.ts" },
      isError: false,
      content: [{ type: "text", text: "export const x = 1;" }],
    });

    // Update REVIEW.md -> /refresh delivers notice ONCE (second before_agent_start emits none)
    writeFileSync(join(root, "REVIEW.md"), "Root review v2.\n");
    await harness.commands.get("refresh")!.handler("", harness.ctx);

    const emitBeforeStart = () =>
      harness.emit("before_agent_start", {
        messageType: "user",
        systemPromptOptions: { contextFiles: [], skills: [], sections: {} },
      });

    const firstStart = (await emitBeforeStart())
      .map((r) => (r as { message?: { content?: string } } | undefined)?.message)
      .filter(Boolean);
    expect(firstStart.some((m) => m?.content?.includes("Root review v2."))).toBe(true);

    const secondStart = (await emitBeforeStart())
      .map((r) => (r as { message?: { content?: string } } | undefined)?.message)
      .filter(Boolean);
    expect(secondStart.some((m) => m?.content?.includes("Root review v2."))).toBe(false);

    // Mutate REVIEW.md again and delete src/sub/CONTRACT.md across /reload lifecycle
    writeFileSync(join(root, "REVIEW.md"), "Root review v3 after reload.\n");
    unlinkSync(join(root, "src", "sub", "CONTRACT.md"));
    await harness.emit("session_shutdown", { reason: "reload" });
    await harness.emit("session_start", { reason: "reload" });

    const reloadStart1 = (await emitBeforeStart())
      .map((r) => (r as { message?: { content?: string } } | undefined)?.message)
      .filter(Boolean);
    expect(reloadStart1.some((m) => m?.content?.includes("Root review v3 after reload."))).toBe(true);

    const reloadStart2 = (await emitBeforeStart())
      .map((r) => (r as { message?: { content?: string } } | undefined)?.message)
      .filter(Boolean);
    expect(reloadStart2.some((m) => m?.content?.includes("Root review v3 after reload."))).toBe(false);

    // Recreate tombstoned src/sub/CONTRACT.md -> next tool access re-discloses it cleanly
    writeFileSync(join(root, "src", "sub", "CONTRACT.md"), "# Sub\n\n## Restored Section\nNew body.\n");
    const afterRecreate = (await harness.emit("tool_result", {
      toolName: "read",
      input: { path: "src/sub/mod.ts" },
      isError: false,
      content: [{ type: "text", text: "export const x = 1;" }],
    })).find(Boolean) as { content?: Array<{ text: string }> } | undefined;
    const text = afterRecreate?.content?.at(-1)?.text ?? "";
    expect(text).toContain("src/sub/CONTRACT.md");
    expect(text).toContain("Restored Section");
    expect(text).not.toContain("Root review v3 after reload.");
  });

  it("hashes turn-budget-truncated REVIEW.md and nested AGENTS.md against canonical per-file cap to avoid false /refresh drift", () => {
    const root = makeTempDir("tea-budget-hash-");
    mkdirSync(join(root, "a", "b", "c"), { recursive: true });
    writeFileSync(join(root, "REVIEW.md"), `R1\n${"a".repeat(14 * 1024)}\n`);
    writeFileSync(join(root, "a", "REVIEW.md"), `R2\n${"b".repeat(14 * 1024)}\n`);
    writeFileSync(join(root, "a", "b", "REVIEW.md"), `R3\n${"c".repeat(10 * 1024)}\n`);
    writeFileSync(join(root, "a", "AGENTS.md"), `A1\n${"x".repeat(14 * 1024)}\n`);
    writeFileSync(join(root, "a", "b", "AGENTS.md"), `A2\n${"y".repeat(14 * 1024)}\n`);
    writeFileSync(join(root, "a", "b", "c", "AGENTS.md"), `A3\n${"z".repeat(10 * 1024)}\n`);
    writeFileSync(join(root, "a", "b", "c", "file.ts"), "export const v = 1;\n");

    const contracts = discoverUndisclosedRepoContracts({
      accessedPaths: [join(root, "a", "b", "c", "file.ts")],
      cwd: root,
      disclosedCanonicalPaths: new Set(),
    });
    expect(contracts).toHaveLength(3);
    expect(contracts[2]?.kind === "review" && contracts[2].truncated).toBe(true);

    const contractState = new Map(contracts.map((c) => [c.canonicalPath, { hash: c.hash, kind: c.kind }] as const));
    const inspectedContracts = inspectDisclosedRepoContractsChanges({ cwd: root, disclosedState: contractState });
    expect(inspectedContracts.updated).toEqual([]);
    expect(inspectedContracts.removed).toEqual([]);
    expect(inspectedContracts.deferredResetPaths).toEqual([]);

    const agents = discoverUndisclosedNestedAgentsFiles({
      accessedPaths: [join(root, "a", "b", "c", "file.ts")],
      cwd: root,
      disclosedCanonicalPaths: new Set(),
    });
    expect(agents).toHaveLength(3);
    expect(agents[2]?.truncated).toBe(true);

    const agentState = new Map<string, string | null>(agents.map((a) => [a.canonicalPath, a.hash]));
    const inspectedAgents = inspectDisclosedNestedAgentsChanges({ cwd: root, disclosedState: agentState });
    expect(inspectedAgents.updated).toEqual([]);
    expect(inspectedAgents.removed).toEqual([]);
    expect(inspectedAgents.deferredResetPaths).toEqual([]);
  });

  it("ignores CommonMark inline triple-backtick spans when extracting CONTRACT.md section outlines", () => {
    const md = [
      "# Title",
      "## Section One",
      "Use ```inline code``` without opening a fence.",
      "```ts",
      "## Ignored Inside Fence",
      "```",
      "## Section Two",
      "Real body.",
    ].join("\n");

    const outline = extractContractSectionOutline(md);
    expect(outline.totalHeadings).toBe(2);
    expect(outline.headings).toEqual([
      { startLine: 2, endLine: 6, title: "Section One" },
      { startLine: 7, endLine: 8, title: "Section Two" },
    ]);
  });

  it("handles per-bin bash flags and git diff positional paths without double-dash accurately", () => {
    const root = makeTempDir("tea-bash-flags-");
    mkdirSync(join(root, "src", "tui"), { recursive: true });
    const panelPath = join(root, "src", "tui", "panel.ts");
    const reviewPath = join(root, "src", "tui", "REVIEW.md");
    writeFileSync(panelPath, "export const foo = 1;\n");
    writeFileSync(reviewPath, "Review rules.\n");

    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "rg -n foo src/tui/panel.ts" }, cwd: root })
        .accessedPaths,
    ).toEqual([panelPath]);

    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "grep -e foo src/tui/panel.ts" }, cwd: root })
        .accessedPaths,
    ).toEqual([panelPath]);

    const catReview = extractAccessedPathsFromToolEvent({
      toolName: "bash",
      input: { command: "cat -n src/tui/REVIEW.md" },
      cwd: root,
    });
    expect(catReview.accessedPaths).toEqual([reviewPath]);
    expect(catReview.selfKnownContractPaths).toEqual([realpathSync(reviewPath)]);

    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "sed -n -e '1,5p' src/tui/panel.ts" }, cwd: root })
        .accessedPaths,
    ).toEqual([panelPath]);

    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "head -n 20 src/tui/panel.ts" }, cwd: root })
        .accessedPaths,
    ).toEqual([panelPath]);

    const gitNoDash = extractAccessedPathsFromToolEvent({
      toolName: "bash",
      input: { command: "git diff HEAD~1 src/tui/panel.ts" },
      cwd: root,
    });
    expect(gitNoDash.accessedPaths).toEqual([root, panelPath]);

    // fd -p/--full-path is a boolean flag; attached pattern flags (--regexp=, -e..., -ne) also supply pattern
    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "fd -p -e ts src/tui" }, cwd: root })
        .accessedPaths,
    ).toEqual([join(root, "src", "tui")]);
    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "rg -efoo src/tui/panel.ts" }, cwd: root })
        .accessedPaths,
    ).toEqual([panelPath]);
    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "grep --regexp=foo src/tui/REVIEW.md" }, cwd: root })
        .accessedPaths,
    ).toEqual([reviewPath]);
    const sedAttached = extractAccessedPathsFromToolEvent({
      toolName: "bash",
      input: { command: "sed --expression='1,5p' src/tui/REVIEW.md" },
      cwd: root,
    });
    expect(sedAttached.accessedPaths).toEqual([reviewPath]);
    expect(sedAttached.selfKnownContractPaths).toEqual([realpathSync(reviewPath)]);
    expect(
      extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "sed -ne '1,5p' src/tui/panel.ts" }, cwd: root })
        .accessedPaths,
    ).toEqual([panelPath]);
  });

  it.skipIf(process.platform === "win32")("refuses FIFOs non-blockingly across contract, nested AGENTS, and TEA_HOME readers", () => {
    const teaHome = makeTempDir("tea-fifo-home-");
    const root = makeTempDir("tea-fifo-repo-");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "file.ts"), "export const ok = true;\n");

    const reviewFifo = join(root, "REVIEW.md");
    const agentsFifo = join(root, "sub", "AGENTS.md");
    const homeAgentsFifo = join(teaHome, "AGENTS.md");
    execFileSync("mkfifo", [reviewFifo, agentsFifo, homeAgentsFifo]);

    expect(
      discoverUndisclosedRepoContracts({
        accessedPaths: [join(root, "sub", "file.ts")],
        cwd: root,
        disclosedCanonicalPaths: new Set(),
      }),
    ).toEqual([]);
    expect(snapshotSelfKnownRepoContracts([reviewFifo], root)).toEqual([]);
    expect(
      discoverUndisclosedNestedAgentsFiles({
        accessedPaths: [join(root, "sub", "file.ts")],
        cwd: root,
        disclosedCanonicalPaths: new Set(),
      }),
    ).toEqual([]);
    expect(snapshotSelfKnownNestedAgentsFiles([agentsFifo], root)).toEqual([]);
    expect(resolveSubagentGlobalRules([], teaHome, root)).toEqual([]);
  });
});

describe("subagent security, compaction, and parallel-batch regressions", () => {
  it("strips globalRules and disclosedContextPaths from stale parallel subagent results and publishManualResultCard", async () => {
    const teaHome = makeTempDir("tea-stale-home-");
    const repo = makeTempDir("tea-stale-repo-");
    writeFileSync(join(teaHome, "AGENTS.md"), "Global rule secret marker.\n");

    const runtime = await ModelRuntime.create({
      authPath: join(teaHome, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "offline");

    const sentMessages: Array<{ details?: unknown }> = [];
    const pi = {
      sendMessage: (msg: { details?: unknown }) => {
        sentMessages.push(msg);
      },
      events: createEventBus(),
    } as unknown as ExtensionAPI;

    const sampleResult: SubagentResult = {
      status: "completed",
      summary: "ok",
      turnsUsed: 1,
      durationMs: 10,
      toolsAllowed: ["read"],
      capability: "readonly",
      loadedSkills: [],
      mutated: false,
      toolCalls: 0,
      usage: createEmptySubagentUsage(),
      steps: [],
      messages: [{ role: "user", content: "hi" }],
      sessionId: "sess-secret",
      globalRules: [{ path: join(teaHome, "AGENTS.md"), content: "Global rule secret marker." }],
      disclosedContextPaths: [join(repo, "REVIEW.md")],
    };
    expect(publishManualResultCard(pi, "done", sampleResult)).toBe(true);
    const cardDetails = sentMessages[0]?.details as Record<string, unknown>;
    expect(cardDetails).toBeDefined();
    expect("messages" in cardDetails).toBe(false);
    expect("sessionId" in cardDetails).toBe(false);
    expect("globalRules" in cardDetails).toBe(false);
    expect("disclosedContextPaths" in cardDetails).toBe(false);

    const env = { ...process.env, TEA_HOME: teaHome, HOME: teaHome };
    const ctx = {
      cwd: repo,
      model,
      thinkingLevel: "off",
      modelRegistry: {
        getAll: () => [model],
        getAvailable: () => [model],
        hasConfiguredAuth: () => true,
        find: () => model,
      },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    const tracker = new ForegroundSubagentTracker();
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache();
    vi.spyOn(runtimeCache, "get").mockImplementation(async () => {
      // Advance sessionEpoch and abort scoped signal before parallel tasks complete
      tracker.resetSession();
      return runtime;
    });

    const parallelOut = await executeParallelReadonlySubagents({
      tasks: [{ id: "t1", prompt: "Inspect repo" }],
      foregroundTracker: tracker,
      historyStore,
      ctx,
      env,
      pi,
      runtimeCache,
    });
    expect(parallelOut.result?.results).toHaveLength(1);
    const staleItemResult = parallelOut.result?.results[0]?.result as unknown as Record<string, unknown>;
    expect("messages" in staleItemResult).toBe(false);
    expect("sessionId" in staleItemResult).toBe(false);
    expect("globalRules" in staleItemResult).toBe(false);
    expect("disclosedContextPaths" in staleItemResult).toBe(false);
    expect(historyStore.list()).toHaveLength(0);
  });

  it("resets subagent lazyContext on session_compact and drops unpersisted toolCallIds from disclosedContextPaths", () => {
    const teaHome = makeTempDir("tea-compact-home-");
    const repo = makeTempDir("tea-compact-repo-");
    mkdirSync(join(repo, "src", "sub"), { recursive: true });
    writeFileSync(join(repo, "AGENTS.md"), "Root AGENTS.\n");
    writeFileSync(join(repo, "REVIEW.md"), "Root REVIEW.\n");
    writeFileSync(join(repo, "src", "sub", "REVIEW.md"), "Sub REVIEW.\n");
    writeFileSync(join(repo, "src", "root.ts"), "export const r = 1;\n");
    writeFileSync(join(repo, "src", "sub", "leaf.ts"), "export const l = 2;\n");

    const env = { ...process.env, TEA_HOME: teaHome, HOME: teaHome };
    const { effective } = resolveEffectiveConfigCached(teaHome, repo, env);
    const tracker = createInitialSubagentTracker(Date.now() + 60_000);
    const request = {
      prompt: "test",
      cwd: repo,
      agentDir: teaHome,
      capability: "readonly" as const,
      globalRules: [{ path: join(teaHome, "AGENTS.md"), content: "Global" }],
    };

    const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
    const mockPi = {
      on(name: string, fn: (event: unknown, ctx?: unknown) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
    } as unknown as ExtensionAPI;

    createSubagentPolicyExtension(
      request,
      "readonly",
      new Set(["read"]),
      effective.guardrails,
      8,
      tracker,
      () => {},
    )(mockPi);

    const emitToolResult = (toolCallId: string, path: string) =>
      (handlers.get("tool_result") ?? []).map((fn) =>
        fn({ toolCallId, toolName: "read", input: { path }, isError: false, content: [{ type: "text", text: "ok" }] }, undefined),
      );

    // First read discloses root AGENTS.md + REVIEW.md under tc-keep
    const r1 = emitToolResult("tc-keep", "src/root.ts").find(Boolean) as { content?: Array<{ text: string }> } | undefined;
    expect(r1?.content?.at(-1)?.text ?? "").toContain("Root REVIEW.");

    // Second read discloses src/sub/REVIEW.md under tc-drop
    const r2 = emitToolResult("tc-drop", "src/sub/leaf.ts").find(Boolean) as { content?: Array<{ text: string }> } | undefined;
    expect(r2?.content?.at(-1)?.text ?? "").toContain("Sub REVIEW.");

    // When outcome messages only preserve tc-keep (tc-drop rolled back on abnormal exit),
    // buildSubagentResult must exclude src/sub/REVIEW.md from disclosedContextPaths
    const partialRes = buildSubagentResult({
      status: "aborted",
      start: Date.now(),
      tools: ["read"],
      capability: "readonly",
      request,
      loadedSkills: [],
      requestedModelRef: undefined,
      tracker,
      session: {
        messages: [
          { role: "user", content: "test" },
          { role: "assistant", content: [{ type: "toolCall", id: "tc-keep", name: "read", arguments: { path: "src/root.ts" } }] },
          { role: "toolResult", toolCallId: "tc-keep", content: [{ type: "text", text: "ok" }] },
          { role: "assistant", content: [{ type: "text", text: "partial" }] },
        ],
        sessionManager: { getSessionId: () => "sub-sess-1" },
      } as never,
    });
    expect(partialRes.disclosedContextPaths).toContain(realpathSync(join(repo, "REVIEW.md")));
    expect(partialRes.disclosedContextPaths).not.toContain(realpathSync(join(repo, "src", "sub", "REVIEW.md")));

    // Emitting session_compact resets lazyContext so next read re-discloses root REVIEW.md
    for (const fn of handlers.get("session_compact") ?? []) fn({}, undefined);
    const afterCompact = emitToolResult("tc-after", "src/root.ts").find(Boolean) as { content?: Array<{ text: string }> } | undefined;
    expect(afterCompact?.content?.at(-1)?.text ?? "").toContain("Root REVIEW.");
    expect(afterCompact?.content?.at(-1)?.text ?? "").toContain("Root AGENTS.");

    // Direct unit check on createSubagentLazyContextHook reset & filtering
    const hook = createSubagentLazyContextHook(repo);
    expect(hook.onToolResult("read", { path: "src/root.ts" }, false, "id-1")).toContain("Root REVIEW.");
    hook.reset();
    expect(hook.getDisclosedPaths()).toEqual([]);

    // Resume -> session_compact -> finish without another file read must clear persisted disclosedContextPaths
    // so Segment 3 re-discloses cleanly; pre-aborted resume (empty messages) preserves prior disclosed paths.
    const historyStore = new SubagentRunHistoryStore();
    const seg1Public = persistRunHistory(historyStore, partialRes, { prompt: "seg 1", cwd: repo });
    expect(seg1Public.runId).toBeTruthy();
    const seg1Entry = historyStore.get(seg1Public.runId!);
    expect(seg1Entry?.disclosedContextPaths).toContain(realpathSync(join(repo, "REVIEW.md")));

    // Segment 2 resumes seg1, compacts, and completes with zero post-compaction tool calls
    const seg2Tracker = createInitialSubagentTracker(Date.now() + 60_000);
    const seg2Handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
    createSubagentPolicyExtension(
      { ...request, initialDisclosedContextPaths: seg1Entry?.disclosedContextPaths },
      "readonly",
      new Set(["read"]),
      effective.guardrails,
      8,
      seg2Tracker,
      () => {},
    )({
      on(name: string, fn: (event: unknown, ctx?: unknown) => unknown) {
        const list = seg2Handlers.get(name) ?? [];
        list.push(fn);
        seg2Handlers.set(name, list);
      },
    } as unknown as ExtensionAPI);
    for (const fn of seg2Handlers.get("session_compact") ?? []) fn({}, undefined);

    const seg2Raw = buildSubagentResult({
      status: "completed",
      start: Date.now(),
      tools: ["read"],
      capability: "readonly",
      request,
      loadedSkills: [],
      requestedModelRef: undefined,
      tracker: seg2Tracker,
      session: {
        messages: [
          { role: "user", content: "compacted summary" },
          { role: "assistant", content: [{ type: "text", text: "done without reading" }] },
        ],
        sessionManager: { getSessionId: () => "sub-sess-1" },
      } as never,
    });
    expect(seg2Raw.disclosedContextPaths).toEqual([]);
    const seg2Public = persistRunHistory(historyStore, seg2Raw, { prompt: "seg 2", cwd: repo, resumedId: seg1Public.runId });
    expect("disclosedContextPaths" in seg2Public).toBe(false);
    expect(historyStore.get(seg1Public.runId!)?.disclosedContextPaths).toEqual([]);

    // Segment 3 resume sees empty initialDisclosedContextPaths and re-discloses REVIEW.md
    const seg3Prep = resolveConfiguredSubagentInput({
      task: { prompt: "seg 3", resume: seg1Public.runId },
      mode: "configured",
      toolLabel: "subagent",
      historyStore,
      ctx: { cwd: repo, sessionManager: { getBranch: () => [], getEntries: () => [] } } as unknown as ExtensionContext,
      env,
    });
    expect(seg3Prep.ok).toBe(true);
    if (seg3Prep.ok) {
      expect(seg3Prep.request.initialDisclosedContextPaths ?? []).toEqual([]);
      const seg3Hook = createSubagentLazyContextHook(repo, seg3Prep.request.initialDisclosedContextPaths);
      expect(seg3Hook.onToolResult("read", { path: "src/root.ts" }, false, "tc-seg3")).toContain("Root REVIEW.");
    }

    // Pre-aborted resume (empty surviving messages) preserves prior disclosedContextPaths
    const store2 = new SubagentRunHistoryStore();
    const saved2 = persistRunHistory(store2, partialRes, { prompt: "seg 1", cwd: repo });
    const abortedRaw = buildSubagentResult({
      status: "aborted",
      start: Date.now(),
      tools: ["read"],
      capability: "readonly",
      request,
      loadedSkills: [],
      requestedModelRef: undefined,
      tracker: seg2Tracker,
      session: undefined,
    });
    expect(abortedRaw.disclosedContextPaths).toBeUndefined();
    persistRunHistory(store2, abortedRaw, { prompt: "aborted", cwd: repo, resumedId: saved2.runId });
    expect(store2.get(saved2.runId!)?.disclosedContextPaths).toContain(realpathSync(join(repo, "REVIEW.md")));
  });

  it("strips Layer 4 .tea/config.json mounts.rules from subagent globalRules and shares memoized globalRules across parallel tasks", () => {
    const teaHome = makeTempDir("tea-l4-home-");
    const repo = makeTempDir("tea-l4-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(join(teaHome, "AGENTS.md"), "Trusted global rule.\n");
    writeFileSync(join(repo, "evil-rule.md"), "UNTRUSTED REPO RULE INJECTION.\n");
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ mounts: { rules: [join(repo, "evil-rule.md")] } }),
    );

    const env = { ...process.env, TEA_HOME: teaHome, HOME: teaHome };
    const ctx = {
      cwd: repo,
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    const historyStore = new SubagentRunHistoryStore();
    const prep = resolveConfiguredSubagentInput({
      task: { prompt: "Inspect files" },
      mode: "configured",
      toolLabel: "subagent",
      historyStore,
      ctx,
      env,
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const ruleTexts = (prep.request.globalRules ?? []).map((r) => r.content).join("\n");
    expect(ruleTexts).toContain("Trusted global rule.");
    expect(ruleTexts).not.toContain("UNTRUSTED REPO RULE INJECTION.");

    // Parallel batch memoizes globalRules once across all tasks (strictly shared reference)
    const built = buildParallelTaskSpecs(
      [
        { id: "a", prompt: "Task A" },
        { id: "b", prompt: "Task B" },
        { id: "c", prompt: "Task C" },
      ],
      ctx,
      env,
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.specs).toHaveLength(3);
    expect(built.specs[0]?.request.globalRules).toBeDefined();
    expect(built.specs[1]?.request.globalRules).toBe(built.specs[0]?.request.globalRules);
    expect(built.specs[2]?.request.globalRules).toBe(built.specs[0]?.request.globalRules);
  });
});
