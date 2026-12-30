import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
import { clearEffectiveConfigCache } from "../../src/core/config/config-cache.js";
import { extractAccessedPathsFromToolEvent } from "../../src/core/guard/context/accessed-paths.js";
import {
  REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE,
  REPO_CONTRACTS_UPDATE_MESSAGE_TYPE,
  discoverUndisclosedRepoContracts,
  extractContractSectionOutline,
  formatRepoContractsReminder,
} from "../../src/core/guard/context/repo-contracts.js";
import { buildAppendSections } from "../../src/core/subagent/policy-hooks.js";
import { SubagentRunHistoryStore } from "../../src/core/subagent/run-history.js";
import {
  createSubagentLazyContextHook,
  resolveSubagentGlobalRules,
} from "../../src/core/subagent/subagent-context.js";
import { runSubagent } from "../../src/core/subagent-policy.js";
import { registerMountsExtension } from "../../src/extensions/mounts-ext.js";
import { registerSessionRemindersExtension } from "../../src/extensions/session/reminders/index.js";
import { resolveConfiguredSubagentInput } from "../../src/extensions/subagent/subagent-runner.js";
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
      yield { type: "start", partial: { ...message, content: [] } };
      yield { type: "done", reason: message.stopReason ?? "stop", message };
    },
    result: async () => message,
  };
}

function createRemindersRefreshHarness(env: NodeJS.ProcessEnv, cwd: string) {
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
      getSessionId: () => "sess-contracts-1",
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

describe("repo-contracts lazy disclosure (REVIEW.md inline + CONTRACT.md outline)", () => {
  it("extracts fence-aware sanitized ## section outlines with accurate line ranges and heading caps", () => {
    const headings = Array.from({ length: 24 }, (_, idx) => `## Section ${idx + 1}\nline a\nline b\n`).join("\n");
    const md = [
      "# Title",
      "```markdown",
      "## Fake Heading Inside Fence",
      "```",
      "## Real\u202e\x1b[31m First ##",
      "body 1",
      headings,
    ].join("\n");

    const outline = extractContractSectionOutline(md);
    expect(outline.totalHeadings).toBe(25);
    expect(outline.headings).toHaveLength(20);
    expect(outline.headings[0]).toEqual({ startLine: 5, endLine: 6, title: "Real First" });
    expect(outline.headings[1]).toEqual({ startLine: 7, endLine: 10, title: "Section 1" });
    expect(outline.headings.some((h) => h.title.includes("Fake Heading"))).toBe(false);
  });

  it("extracts paths from lens and read-only git inspection while marking bare root ls/find as bareRootListing", () => {
    const root = makeTempDir("tea-paths-");
    mkdirSync(join(root, "src", "tui"), { recursive: true });
    writeFileSync(join(root, "src", "tui", "panel.ts"), "export const a = 1;");

    expect(extractAccessedPathsFromToolEvent({ toolName: "ls", input: {}, cwd: root }).bareRootListing).toBe(true);
    expect(extractAccessedPathsFromToolEvent({ toolName: "ls", input: { path: "." }, cwd: root }).bareRootListing).toBe(true);
    expect(extractAccessedPathsFromToolEvent({ toolName: "bash", input: { command: "ls -la" }, cwd: root }).bareRootListing).toBe(true);
    expect(extractAccessedPathsFromToolEvent({ toolName: "ls", input: { path: "src/tui" }, cwd: root }).bareRootListing).toBe(false);

    const lensTarget = extractAccessedPathsFromToolEvent({
      toolName: "lens",
      input: { action: "inspect", target: "src/tui/panel.ts::a" },
      cwd: root,
    });
    expect(lensTarget.bareRootListing).toBe(false);
    expect(lensTarget.accessedPaths).toEqual([join(root, "src", "tui", "panel.ts")]);

    const gitDiff = extractAccessedPathsFromToolEvent({
      toolName: "bash",
      input: { command: "git diff -- src/tui/panel.ts" },
      cwd: root,
    });
    expect(gitDiff.bareRootListing).toBe(false);
    expect(gitDiff.accessedPaths).toEqual([root, join(root, "src", "tui", "panel.ts")]);

    const gitStatus = extractAccessedPathsFromToolEvent({
      toolName: "bash",
      input: { command: "git status" },
      cwd: root,
    });
    expect(gitStatus.bareRootListing).toBe(false);
    expect(gitStatus.accessedPaths).toEqual([root]);
  });

  it("discloses root+nested REVIEW.md inline and CONTRACT.md as outline pointers, skips bare root ls/selfKnown/symlinks, resets on compaction, and syncs on /refresh", async () => {
    const teaHome = makeTempDir("tea-home-");
    const root = makeTempDir("tea-contracts-repo-");
    const outside = makeTempDir("tea-outside-contracts-");
    mkdirSync(join(root, "src", "tui"), { recursive: true });
    writeFileSync(join(root, "REVIEW.md"), "Root pitfall #1: never bypass fs-atomic.\n");
    writeFileSync(
      join(root, "CONTRACT.md"),
      "# Root Contract\n\n## Module Boundaries\nCore never imports CLI.\n\n## Primitives\nUse fs-atomic.\n",
    );
    writeFileSync(join(root, "src", "tui", "REVIEW.md"), "TUI pitfall: no floating overlay.\n");
    writeFileSync(join(root, "src", "tui", "CONTRACT.md"), "# TUI Contract\n\n## Panel Lifecycle\nInline custom only.\n");
    writeFileSync(join(root, "src", "tui", "panel.ts"), "export const panel = true;\n");
    writeFileSync(join(outside, "REVIEW.md"), "SECRET OUTSIDE REVIEW\n");
    mkdirSync(join(root, "src", "escape"), { recursive: true });
    symlinkSync(join(outside, "REVIEW.md"), join(root, "src", "escape", "REVIEW.md"));
    writeFileSync(join(root, "src", "escape", "x.ts"), "export const x = 1;\n");

    const env = { ...process.env, TEA_HOME: teaHome, HOME: teaHome };
    const harness = createRemindersRefreshHarness(env, root);
    await harness.emit("session_start", { reason: "startup" });

    // Bare root ls must NOT dump root REVIEW.md / CONTRACT.md
    const bareLs = (await harness.emit("tool_result", {
      toolName: "ls",
      input: { path: "." },
      isError: false,
      content: [{ type: "text", text: "src\nREVIEW.md" }],
    })).find(Boolean);
    expect(bareLs).toBeUndefined();

    // Reading src/tui/panel.ts discloses root + nested REVIEW.md inline and root + nested CONTRACT.md outlines
    const first = (await harness.emit("tool_result", {
      toolName: "read",
      input: { path: "src/tui/panel.ts" },
      isError: false,
      content: [{ type: "text", text: "export const panel = true;" }],
      structuredContent: { kept: 1 },
    })).find(Boolean) as { content: Array<{ text: string }>; structuredContent?: unknown } | undefined;

    expect(first).toBeDefined();
    expect(first?.structuredContent).toEqual({ kept: 1 });
    const reminder = first?.content.at(-1)?.text ?? "";
    expect(reminder).toContain("--- REVIEW.md ---");
    expect(reminder).toContain("Root pitfall #1: never bypass fs-atomic.");
    expect(reminder).toContain("--- src/tui/REVIEW.md ---");
    expect(reminder).toContain("TUI pitfall: no floating overlay.");
    expect(reminder.indexOf("--- REVIEW.md ---")).toBeLessThan(reminder.indexOf("--- src/tui/REVIEW.md ---"));
    expect(reminder).toContain("- CONTRACT.md (");
    expect(reminder).toContain("L3-L5: Module Boundaries");
    expect(reminder).toContain("L6-L7: Primitives");
    expect(reminder).not.toContain("Core never imports CLI.");
    expect(reminder).toContain("- src/tui/CONTRACT.md (");
    expect(reminder).toContain("L3-L4: Panel Lifecycle");
    expect(reminder).not.toContain("Inline custom only.");

    // Symlink pointing outside cwd is strictly refused
    const escaped = discoverUndisclosedRepoContracts({
      accessedPaths: [join(root, "src", "escape", "x.ts")],
      cwd: root,
      disclosedCanonicalPaths: new Set(),
    });
    expect(formatRepoContractsReminder(escaped)).not.toContain("SECRET OUTSIDE REVIEW");

    // Second access in same subtree does not re-emit already-disclosed contracts
    const second = (await harness.emit("tool_result", {
      toolName: "lens",
      input: { action: "inspect", target: "src/tui/panel.ts::panel" },
      isError: false,
      content: [{ type: "text", text: "panel" }],
    })).find(Boolean);
    expect(second).toBeUndefined();

    // Update REVIEW.md and delete src/tui/CONTRACT.md -> /refresh detects both and delivers one-shot update
    writeFileSync(join(root, "REVIEW.md"), "Root pitfall #1 UPDATED.\n");
    unlinkSync(join(root, "src", "tui", "CONTRACT.md"));
    await harness.commands.get("refresh")!.handler("", harness.ctx);

    expect(harness.notifications.at(-1)?.text).toContain("REVIEW.md");
    expect(harness.notifications.at(-1)?.text).toContain("src/tui/CONTRACT.md");

    const beforeStartOpts = { contextFiles: [] as Array<{ path: string; content: string }>, skills: [], sections: {} };
    const refreshMsgs = (
      await harness.emit("before_agent_start", { messageType: "user", systemPromptOptions: beforeStartOpts })
    )
      .map((r) => (r as { message?: { customType?: string; content?: string } } | undefined)?.message)
      .filter(Boolean);
    const contractRefreshMsg = refreshMsgs.find((m) => m?.content?.includes("Root pitfall #1 UPDATED."));
    expect(contractRefreshMsg).toBeDefined();
    expect(contractRefreshMsg?.content).not.toContain("TUI pitfall: no floating overlay.");
    // KV-cache safety: REVIEW.md and CONTRACT.md must never be injected into systemPromptOptions.contextFiles
    expect(beforeStartOpts.contextFiles.some((f) => f.path.endsWith("REVIEW.md") || f.path.endsWith("CONTRACT.md"))).toBe(false);
    expect(REPO_CONTRACTS_UPDATE_MESSAGE_TYPE).toBe("tea-repo-contracts-update");

    // After compaction, branch fold resets and re-discovers on next read (skipping directly read selfKnown file)
    harness.branchEntries.push({ type: "compaction", id: "cmp-contracts" });
    const directReadReview = (await harness.emit("tool_result", {
      toolName: "read",
      input: { path: "REVIEW.md" },
      isError: false,
      content: [{ type: "text", text: "Root pitfall #1 UPDATED." }],
    })).find(Boolean) as { content: Array<{ text: string }> } | undefined;
    // Direct read of REVIEW.md must NOT echo REVIEW.md, though sibling CONTRACT.md outline may be disclosed
    const directReminder = directReadReview?.content.at(-1)?.text ?? "";
    expect(directReminder).not.toContain("--- REVIEW.md ---");
    expect(directReminder).toContain("- CONTRACT.md (");
    expect(
      harness.branchEntries.some(
        (e) => (e as { customType?: unknown }).customType === REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE,
      ),
    ).toBe(true);
  });
});

describe("subagent global rules prefix & lazy workspace context (cache-safe)", () => {
  it("resolves Layer 2-3 global rules + TEA_HOME rules deduplicated, never reading cwd AGENTS.md, and orders global rules FIRST for cross-role cache sharing", () => {
    const teaHome = makeTempDir("tea-sub-home-");
    const repo = makeTempDir("tea-sub-repo-");
    const userRulePath = join(teaHome, "global-rules.md");
    writeFileSync(userRulePath, "Global Rule: respond in Chinese; never greenwash tests.\n");
    writeFileSync(join(teaHome, "AGENTS.md"), "TeaHome extra rule.\n");
    writeFileSync(join(repo, "AGENTS.md"), "Repo local AGENTS should NOT enter globalRules.\n");

    const resolved = resolveSubagentGlobalRules(
      [
        { path: userRulePath, content: "Global Rule: respond in Chinese; never greenwash tests.\n" },
        { path: join(teaHome, "AGENTS.md"), content: "TeaHome extra rule.\n" },
      ],
      teaHome,
      repo,
    );
    expect(resolved).toHaveLength(2);
    expect(resolved.map((r) => r.content).join("\n")).not.toContain("Repo local AGENTS");

    const reviewerSections = buildAppendSections(
      {
        prompt: "review",
        cwd: repo,
        agentDir: teaHome,
        agentName: "code-reviewer",
        rolePrompt: "Review code strictly.",
        globalRules: resolved,
        grantedSkills: [{ name: "review-code", filePath: "/s/review-code/SKILL.md", content: "skill body" }],
      },
      "readonly-shell",
      ["read", "grep", "find", "ls", "bash"],
    );
    const researchSections = buildAppendSections(
      {
        prompt: "research",
        cwd: repo,
        agentDir: teaHome,
        agentName: "research",
        rolePrompt: "Explore codebase.",
        globalRules: resolved,
      },
      "readonly",
      ["read", "grep", "find", "ls"],
    );

    // Global rules MUST sit at index 0 and be byte-identical across roles for provider KV-cache hits
    expect(reviewerSections[0]).toContain("# Global User Rules (Subagent Scope)");
    expect(reviewerSections[0]).toContain("isolated, non-nested subagent");
    expect(reviewerSections[0]).toBe(researchSections[0]);
    expect(reviewerSections[1]).toContain("# Subagent Runtime Policy");
    expect(reviewerSections[2]).toContain("# Subagent Role Instructions (code-reviewer)");
  });

  it("lazily discloses cwd AGENTS.md, REVIEW.md, and CONTRACT.md in subagent tool_result while keeping system prompt static and resume cache-stable", async () => {
    const teaHome = makeTempDir("tea-sub-cache-home-");
    const repo = makeTempDir("tea-sub-cache-repo-");
    mkdirSync(join(repo, "src", "core"), { recursive: true });
    writeFileSync(join(teaHome, "AGENTS.md"), "Global rule v1: concise Chinese replies.\n");
    writeFileSync(join(repo, "AGENTS.md"), "Repo root AGENTS: run pnpm test.\n");
    writeFileSync(join(repo, "REVIEW.md"), "Repo REVIEW: check prompt cache.\n");
    writeFileSync(join(repo, "CONTRACT.md"), "# Contract\n\n## Boundaries\nNo cycles.\n");
    writeFileSync(join(repo, "src", "core", "mod.ts"), "export const v = 42;\n");

    const runtime = await ModelRuntime.create({
      authPath: join(teaHome, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "offline");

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

    const historyStore = new SubagentRunHistoryStore();
    const prep1 = resolveConfiguredSubagentInput({
      task: { prompt: "Read mod.ts twice and summarize." },
      mode: "configured",
      toolLabel: "subagent",
      historyStore,
      ctx,
      env,
    });
    expect(prep1.ok).toBe(true);
    if (!prep1.ok) return;

    const capturedCalls: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = [];
    let step = 0;
    const streamFn = vi.fn((_m: unknown, ctxArg: { messages: Array<{ role?: string; content?: unknown }> }) => {
      capturedCalls.push({ messages: ctxArg.messages.map((msg) => ({ ...msg })) });
      step += 1;
      if (step === 1) {
        return makeAssistantStream({
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          usage: makeUsage(),
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/core/mod.ts" } }],
        });
      }
      if (step === 2) {
        return makeAssistantStream({
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          usage: makeUsage(),
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "tc-2", name: "read", arguments: { path: "src/core/mod.ts" } }],
        });
      }
      return makeAssistantStream({
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        usage: makeUsage(),
        stopReason: "stop",
        content: [{ type: "text", text: "Segment 1 done." }],
      });
    });

    let loadedContextFiles = -1;
    const res1 = await runSubagent({
      ...prep1.request,
      modelRuntime: runtime,
      streamFn,
      onSessionCreated: (info) => {
        loadedContextFiles = info.loadedContextFiles;
      },
    });
    expect(res1.status).toBe("completed");
    expect(loadedContextFiles).toBe(0);
    // System message stayed static across all 3 LLM turns in segment 1
    expect(capturedCalls).toHaveLength(3);
    expect(capturedCalls[0]?.messages.filter((m) => m.role === "system")).toHaveLength(1);
    expect(capturedCalls[2]?.messages.filter((m) => m.role === "system")).toHaveLength(1);

    // First tool_result lazily attached repo AGENTS.md + REVIEW.md + CONTRACT.md outline
    const toolResults = capturedCalls[2]?.messages.filter((m) => m.role === "toolResult") ?? [];
    expect(toolResults).toHaveLength(2);
    const firstResultText = JSON.stringify(toolResults[0]?.content ?? "");
    const secondResultText = JSON.stringify(toolResults[1]?.content ?? "");
    expect(firstResultText).toContain("Repo root AGENTS: run pnpm test.");
    expect(firstResultText).toContain("Repo REVIEW: check prompt cache.");
    expect(firstResultText).toContain("CONTRACT.md");
    expect(firstResultText).toContain("L3-L4: Boundaries");
    expect(firstResultText).not.toContain("No cycles.");
    // Second read in the same run must NOT re-emit already disclosed files
    expect(secondResultText).not.toContain("Repo root AGENTS");
    expect(secondResultText).not.toContain("Repo REVIEW");

    // Persist history strips globalRules & disclosedContextPaths from public details, keeps them in memory
    const publicRes1 = persistRunHistory(historyStore, res1, { prompt: "Read mod.ts", cwd: repo });
    expect("globalRules" in publicRes1).toBe(false);
    expect("disclosedContextPaths" in publicRes1).toBe(false);
    expect(publicRes1.runId).toBeTruthy();

    // Mutate global rules on disk BEFORE resume: resumed segment MUST reuse segment 1 globalRules for 100% cache hit
    writeFileSync(join(teaHome, "AGENTS.md"), "Global rule v2 MUTATED ON DISK.\n");
    const prep2 = resolveConfiguredSubagentInput({
      task: { prompt: "Re-read mod.ts", resume: publicRes1.runId },
      mode: "configured",
      toolLabel: "subagent",
      historyStore,
      ctx,
      env,
    });
    expect(prep2.ok).toBe(true);
    if (!prep2.ok) return;

    const resumedCalls: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = [];
    let rStep = 0;
    const resumeStreamFn = vi.fn((_m: unknown, ctxArg: { messages: Array<{ role?: string; content?: unknown }> }) => {
      resumedCalls.push({ messages: ctxArg.messages.map((msg) => ({ ...msg })) });
      rStep += 1;
      if (rStep === 1) {
        return makeAssistantStream({
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          usage: makeUsage(),
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "tc-3", name: "read", arguments: { path: "src/core/mod.ts" } }],
        });
      }
      return makeAssistantStream({
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        usage: makeUsage(),
        stopReason: "stop",
        content: [{ type: "text", text: "Resumed done." }],
      });
    });

    const res2 = await runSubagent({
      ...prep2.request,
      modelRuntime: runtime,
      resumeMessages: prep2.resumeMessages,
      resumeSessionId: prep2.resumeSessionId,
      streamFn: resumeStreamFn,
    });
    expect(res2.status).toBe("completed");
    // Prompt-cache check: ZERO extra role: "system" diff messages emitted on resume!
    expect(resumedCalls[0]?.messages[0]?.role).toBe("system");
    expect(resumedCalls[0]?.messages.filter((m) => m.role === "system")).toHaveLength(1);
    expect(resumedCalls[1]?.messages.filter((m) => m.role === "system")).toHaveLength(1);
    // Dedup check: re-reading mod.ts in resumed segment does NOT duplicate already-disclosed contracts!
    const resumedToolResults = resumedCalls[1]?.messages.filter((m) => m.role === "toolResult") ?? [];
    const latestToolResultText = JSON.stringify(resumedToolResults.at(-1)?.content ?? "");
    expect(latestToolResultText).not.toContain("Repo root AGENTS");
    expect(latestToolResultText).not.toContain("Repo REVIEW");

    // Unit check: git diff in subagent lazy hook triggers root contracts without needing explicit file path
    const lazy = createSubagentLazyContextHook(repo);
    const gitNotice = lazy.onToolResult("bash", { command: "git diff" }, false);
    expect(gitNotice).toContain("Repo root AGENTS: run pnpm test.");
    expect(gitNotice).toContain("Repo REVIEW: check prompt cache.");
    expect(gitNotice).toContain("- CONTRACT.md (");
    expect(lazy.getDisclosedPaths()).toContain(realpathSync(join(repo, "REVIEW.md")));
  });
});
