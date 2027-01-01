import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentBeforeSettleEvent,
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  ResourcesDiscoverEvent,
  Skill,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { TeaBtwOverlay } from "../../src/extensions/btw/overlay.js";
import { countDiffLineStats } from "../../src/extensions/compact-tools-ext.js";
import { formatCompactThinkingLine, formatGroupedToolBulletLine } from "../../src/extensions/tool-timeline-group.js";
import { TeaPromptEditor } from "../../src/extensions/prompt-editor-ext.js";
import { renderTeaStartupHeaderLines } from "../../src/extensions/startup-header-ext.js";
import {
  TURN_TIMING_ENTRY_TYPE,
  formatToolWorkingLabel,
  formatTurnDuration,
  formatTurnTimingLine,
  formatTurnTimingLines,
  formatWorkingStatusMessage,
  registerWorkingStatusExtension,
} from "../../src/extensions/working-status-ext.js";
import { measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";
import { readSessionReadonlyMode } from "../../src/extensions/subagent/subagent-ext.js";
import { isEffectiveSessionReadonly, readSessionPlanState } from "../../src/extensions/plan/plan-state.js";
import { clampCapabilityCeiling, persistRunHistory, resolveResumeTarget } from "../../src/extensions/subagent/subagent-ui.js";
import { SubagentRunHistoryStore } from "../../src/core/subagent-activity.js";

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

interface MockCommandSpec {
  handler: (args: string, ctx: ExtensionContext) => Promise<void>;
  getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
}

interface MockHarness {
  pi: ExtensionAPI;
  handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
  commands: Map<string, MockCommandSpec>;
  tools: Map<string, Record<string, unknown>>;
  entries: Array<{ type: "custom"; customType: string; data: unknown }>;
  sentUserMessages: Array<{ content: unknown; options?: unknown }>;
  getConfirmCalls(): number;
  notifications: Array<{ message: string; level: string }>;
  statuses: Map<string, string>;
  widgets: Map<string, unknown>;
  headerFactories: Array<unknown>;
  footerFactories: Array<
    ((tui: unknown, theme: unknown, footerData: unknown) => {
      render(w: number): string[];
      invalidate(): void;
      dispose?(): void;
    }) | undefined
  >;
  workingMessages: Array<string | undefined>;
  toolRenderers: Array<(toolName: string, next: () => unknown) => unknown>;
  markdownTransformers: Array<{
    transformer: (markdown: string, context: { messageType: string; isStreaming: boolean; availableWidth: number; messageId?: string }) => string;
    messageTypes?: readonly string[];
  }>;
  entryRenderers: Map<string, (entry: unknown, options: unknown, theme: unknown) => { render(width: number): string[]; invalidate(): void } | undefined>;
  getThinkingLevel(): string;
  makeCtx(
    cwd: string,
    options?: {
      hasUI?: boolean;
      confirmResult?: boolean;
      selectResult?: string | undefined;
      signal?: AbortSignal;
      model?: Record<string, unknown>;
      newSession?: (options?: { withSession?: (nextCtx: ExtensionContext) => Promise<void> }) => Promise<{ cancelled: boolean }>;
    },
  ): ExtensionContext;
  emit(eventName: string, event: unknown, ctx: ExtensionContext): Promise<unknown[]>;
  runCommand(name: string, args: string, ctx: ExtensionContext): Promise<void>;
}

function createMockExtensionHarness(env: NodeJS.ProcessEnv): MockHarness {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, MockCommandSpec>();
  const tools = new Map<string, Record<string, unknown>>();
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  let confirmCalls = 0;
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses = new Map<string, string>();
  const widgets = new Map<string, unknown>();
  const headerFactories: Array<unknown> = [];
  const footerFactories: MockHarness["footerFactories"] = [];
  const workingMessages: Array<string | undefined> = [];
  const toolRenderers: Array<(toolName: string, next: () => unknown) => unknown> = [];
  const markdownTransformers: Array<{
    transformer: (markdown: string, context: { messageType: string; isStreaming: boolean; availableWidth: number }) => string;
    messageTypes?: readonly string[];
  }> = [];
  const entryRenderers = new Map<string, (entry: unknown, options: unknown, theme: unknown) => { render(width: number): string[]; invalidate(): void } | undefined>();
  let thinkingLevel = "high";

  const pi = {
    on(event: string, handler: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, opts: MockCommandSpec) {
      commands.set(name, opts);
    },
    registerTool(tool: Record<string, unknown> & { name: string }) {
      tools.set(tool.name, tool);
    },
    registerToolRenderer(resolver: (toolName: string, next: () => unknown) => unknown) {
      toolRenderers.push(resolver);
    },
    registerMarkdownTransformer(
      transformer: (markdown: string, context: { messageType: string; isStreaming: boolean; availableWidth: number }) => string,
      options?: { messageTypes?: readonly string[] },
    ) {
      markdownTransformers.push({ transformer, messageTypes: options?.messageTypes });
    },
    registerEntryRenderer(
      customType: string,
      renderer: (entry: unknown, options: unknown, theme: unknown) => { render(width: number): string[]; invalidate(): void } | undefined,
    ) {
      entryRenderers.set(customType, renderer);
    },
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendUserMessage(content: unknown, options?: unknown) {
      sentUserMessages.push({ content, options });
    },
    getSettings() {
      return {};
    },
    getThinkingLevel() {
      return thinkingLevel;
    },
    setThinkingLevel(level: string) {
      thinkingLevel = level;
    },
  } as unknown as ExtensionAPI;

  registerTeaBuiltinExtensions(pi, env);

  const makeCtx = (
    cwd: string,
    options: {
      hasUI?: boolean;
      confirmResult?: boolean;
      selectResult?: string | undefined;
      signal?: AbortSignal;
      model?: Record<string, unknown>;
      newSession?: (options?: { withSession?: (nextCtx: ExtensionContext) => Promise<void> }) => Promise<{ cancelled: boolean }>;
    } = {},
  ): ExtensionContext =>
    ({
      cwd,
      mode: "tui",
      hasUI: options.hasUI ?? false,
      ...(options.signal ? { signal: options.signal } : {}),
      model: options.model ?? { provider: "test-prov", id: "test-model", reasoning: true },
      getContextUsage: () => ({ tokens: 80_000, contextWindow: 200_000, percent: 40 }),
      ...(options.newSession ? { newSession: options.newSession } : {}),
      sessionManager: {
        getSessionId: () => "self-check-session",
        getEntries: () => [...entries],
      },
      ui: {
        notify: (message: string, level = "info") => {
          notifications.push({ message, level });
        },
        confirm: async () => {
          confirmCalls += 1;
          return options.confirmResult ?? false;
        },
        ...("selectResult" in options ? { select: async () => options.selectResult } : {}),
        setStatus: (key: string, text: string | undefined) => {
          if (text === undefined) statuses.delete(key);
          else statuses.set(key, text);
        },
        setWidget: (key: string, content: unknown) => {
          if (content === undefined) widgets.delete(key);
          else widgets.set(key, content);
        },
        setHeader: (factory: unknown) => {
          headerFactories.push(factory);
        },
        setFooter: (factory: MockHarness["footerFactories"][number]) => {
          footerFactories.push(factory);
        },
        setWorkingMessage: (message?: string) => {
          workingMessages.push(message);
        },
      },
    }) as unknown as ExtensionContext;

  const emit = async (eventName: string, event: unknown, ctx: ExtensionContext) => {
    const results: unknown[] = [];
    for (const h of handlers.get(eventName) ?? []) {
      results.push(await h(event, ctx));
    }
    return results;
  };

  const runCommand = async (name: string, args: string, ctx: ExtensionContext) => {
    const cmd = commands.get(name);
    if (!cmd) throw new Error(`Command /${name} not registered`);
    await cmd.handler(args, ctx);
  };

  return {
    pi,
    handlers,
    commands,
    tools,
    entries,
    sentUserMessages,
    getConfirmCalls: () => confirmCalls,
    notifications,
    statuses,
    widgets,
    headerFactories,
    footerFactories,
    workingMessages,
    toolRenderers,
    markdownTransformers,
    entryRenderers,
    getThinkingLevel: () => thinkingLevel,
    makeCtx,
    emit,
    runCommand,
  };
}

describe("offline Pi 1.12.0 extensions self-check suite", () => {
  it("registers builtin commands/tools and handles zero-mount & 3-tier mounted skills idempotently across /reload (S3, Seam #2)", async () => {
    const teaHome = makeTempDir("tea-sc-mounts-home-");
    const repo = makeTempDir("tea-sc-mounts-repo-");
    const extDir = makeTempDir("tea-sc-mounts-ext-");

    // Zero-mount check first (use isolated HOME so host ~/.agents/skills does not affect default count)
    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    const harness = createMockExtensionHarness(env);
    expect(harness.tools.has("subagent")).toBe(true);
    expect(harness.tools.has("parallel_readonly_subagents")).toBe(true);
    expect(harness.tools.has("readonly_subagent")).toBe(false);
    expect(harness.tools.has("plan_submit")).toBe(true);
    expect(harness.commands.has("readonly")).toBe(true);
    expect(harness.commands.has("plan")).toBe(true);
    expect(harness.commands.has("gate")).toBe(true);
    expect(harness.commands.has("git-allow")).toBe(true);
    expect(harness.commands.has("adapter")).toBe(false);
    expect(harness.commands.has("agents")).toBe(true);
    expect(harness.commands.has("subagent")).toBe(false);
    expect(harness.commands.has("autoupdate")).toBe(true);
    expect(harness.commands.has("effort")).toBe(true);
    expect(harness.commands.has("tools")).toBe(true);
    expect(harness.commands.has("footer")).toBe(true);
    expect(harness.commands.has("workflow")).toBe(true);
    expect(harness.commands.has("memory")).toBe(true);
    expect(harness.commands.has("lens")).toBe(true);
    expect(harness.commands.has("context")).toBe(true);
    expect(harness.commands.has("refresh")).toBe(true);

    const ctx = harness.makeCtx(repo);
    const defaultDiscover = await harness.emit(
      "resources_discover",
      { type: "resources_discover", cwd: repo, reason: "startup" } satisfies ResourcesDiscoverEvent,
      ctx,
    );
    expect((defaultDiscover[0] as { skillPaths: string[] }).skillPaths).toHaveLength(12);

    // Explicit opt-out of bundled packs yields true zero-mount
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false, teaLens: false } }),
      "utf8",
    );
    const zeroDiscover = await harness.emit(
      "resources_discover",
      { type: "resources_discover", cwd: repo, reason: "reload" } satisfies ResourcesDiscoverEvent,
      ctx,
    );
    expect((zeroDiscover[0] as { skillPaths: string[] }).skillPaths).toEqual([]);

    // Now configure external rule + 3 skills (always / manual / disabled)
    const ruleFile = join(extDir, "team-rules.md");
    writeFileSync(ruleFile, "# External Rules\nAlways keep diffs minimal.\n", "utf8");

    const mkSkill = (name: string, fm: string) => {
      const dir = join(extDir, "skills", name);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "SKILL.md");
      writeFileSync(file, `---\nname: ${name}\n${fm}\n---\n# ${name}\n`, "utf8");
      return realpathSync(file);
    };
    const alwaysPath = mkSkill("alpha-skill", "mode: core");
    const manualPath = mkSkill("beta-skill", "mode: ondemand");
    const disabledPath = mkSkill("gamma-skill", "mode: off");
    // Native Pi skill outside mounted dir, disabled strictly via frontmatter
    const nativeSkillDir = join(repo, ".agents", "skills", "native-off");
    mkdirSync(nativeSkillDir, { recursive: true });
    const nativeOffPath = join(nativeSkillDir, "SKILL.md");
    writeFileSync(nativeOffPath, "---\nname: native-off\nmode: off\n---\n# native-off\n", "utf8");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaConfig: false, teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false },
        mounts: {
          rules: [ruleFile],
          skills: [join(extDir, "skills")],
          skillTiers: [
            { match: { frontmatter: { mode: "off" } }, tier: "disabled" },
            { match: { frontmatter: { mode: "ondemand" } }, tier: "manual" },
          ],
        },
      }),
      "utf8",
    );

    // Reload discovers always + manual only (excludes disabled)
    const reloadDiscover = await harness.emit(
      "resources_discover",
      { type: "resources_discover", cwd: repo, reason: "reload" } satisfies ResourcesDiscoverEvent,
      ctx,
    );
    const skillPaths = (reloadDiscover[0] as { skillPaths: string[] }).skillPaths;
    expect(skillPaths).toContain(alwaysPath);
    expect(skillPaths).toContain(manualPath);
    expect(skillPaths).not.toContain(disabledPath);

    // before_agent_start mutates contextFiles & skills idempotently
    const promptOpts = {
      cwd: repo,
      contextFiles: [] as Array<{ path: string; content: string }>,
      skills: [
        { name: "alpha-skill", description: "a", filePath: alwaysPath, baseDir: extDir, sourceInfo: {} as never, disableModelInvocation: false },
        { name: "beta-skill", description: "b", filePath: manualPath, baseDir: extDir, sourceInfo: {} as never, disableModelInvocation: false },
        { name: "gamma-skill", description: "g", filePath: disabledPath, baseDir: extDir, sourceInfo: {} as never, disableModelInvocation: false },
        { name: "native-off", description: "n", filePath: nativeOffPath, baseDir: nativeSkillDir, sourceInfo: {} as never, disableModelInvocation: false },
      ] as Skill[],
      sections: {} as Record<string, string>,
      selectedTools: [],
      hiddenTools: [],
      toolSnippets: {},
      toolGuidelines: {},
      promptGuidelines: [],
      appendSystemPrompt: "",
    };

    const basEvent = {
      type: "before_agent_start",
      prompt: "hello",
      systemPrompt: "",
      systemPromptOptions: promptOpts,
    } as unknown as BeforeAgentStartEvent;

    await harness.emit("before_agent_start", basEvent, ctx);
    await harness.emit("before_agent_start", basEvent, ctx); // Second run verifies idempotency!

    expect(promptOpts.contextFiles).toHaveLength(1);
    expect(promptOpts.skills.map((s) => s.name)).toEqual(["alpha-skill", "beta-skill"]);
    expect(promptOpts.skills.find((s) => s.name === "alpha-skill")?.disableModelInvocation).toBe(false);
    expect(promptOpts.skills.find((s) => s.name === "beta-skill")?.disableModelInvocation).toBe(true);

    // Input hook blocks /skill:gamma-skill AND native-off (disabled via frontmatter), but allows /skill:beta-skill
    const blockedInput = await harness.emit(
      "input",
      { type: "input", text: "/skill:gamma-skill run", source: "interactive" } satisfies InputEvent,
      ctx,
    );
    expect(blockedInput).toContainEqual({ action: "handled" });

    const blockedNativeInput = await harness.emit(
      "input",
      { type: "input", text: "/skill:native-off run", source: "interactive" } satisfies InputEvent,
      ctx,
    );
    expect(blockedNativeInput).toContainEqual({ action: "handled" });

    const allowedInput = await harness.emit(
      "input",
      { type: "input", text: "/skill:beta-skill run", source: "interactive" } satisfies InputEvent,
      ctx,
    );
    expect(allowedInput).not.toContainEqual({ action: "handled" });
  });

  it("enforces read-only guardrail mode, Git commit auth->gate->token order, single-use bypass audit, and settle loop-breaker (S4, S7, Seams #3 & #4)", async () => {
    const teaHome = makeTempDir("tea-sc-guard-home-");
    const repo = makeTempDir("tea-sc-guard-repo-");
    const failGateScript = join(repo, "always-fail-gate.mjs");
    writeFileSync(failGateScript, `process.stdout.write("violation: bad code"); process.exit(1);\n`, "utf8");

    // Configure failing local gate (trusted local layer) with opt-in gitWriteAuth enabled
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        guardrails: { gitWriteAuth: true },
        gates: [
          {
            id: "local-fail-gate",
            command: [process.execPath, failGateScript],
            triggers: ["pre_commit", "before_settle"],
            timeoutMs: 3000,
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
      "utf8",
    );

    const env = { ...process.env, TEA_HOME: teaHome };
    const harness = createMockExtensionHarness(env);
    const ctx = harness.makeCtx(repo, { hasUI: false });

    // S4: /readonly on blocks edit & mutating bash, updates status bar, and delivers append-only tail notice without mutating systemPromptOptions.sections
    await harness.runCommand("readonly", "on", ctx);
    expect(harness.statuses.get("tea-readonly")).toBe("[READONLY]");
    const readonlySections: Record<string, string> = {};
    const roBeforeStart = await harness.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "inspect",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections: readonlySections },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    expect(roBeforeStart.every((r) => !(r as { systemPrompt?: string } | undefined)?.systemPrompt)).toBe(true);
    expect(readonlySections.tea_readonly).toBeUndefined();
    const roOnNotice = roBeforeStart
      .map((r) => (r as { message?: { customType?: string; content?: string; display?: boolean } } | undefined)?.message)
      .find((m) => m?.customType === "tea-readonly-notice");
    expect(roOnNotice?.display).toBe(false);
    expect(roOnNotice?.content).toContain("[tea-readonly]");

    // Consecutive readonly turn emits no duplicate notice and keeps sections untouched
    const roRepeatStart = await harness.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "inspect again",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections: readonlySections },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    expect(
      roRepeatStart
        .map((r) => (r as { message?: { customType?: string } } | undefined)?.message)
        .find((m) => m?.customType === "tea-readonly-notice"),
    ).toBeUndefined();

    const editBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "1", toolName: "edit", input: { path: "a.ts", oldText: "a", newText: "b" } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(editBlocked.some((r) => (r as { block?: boolean } | undefined)?.block === true)).toBe(true);

    const redirectBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "2", toolName: "bash", input: { command: "echo x > a.txt" } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(redirectBlocked.some((r) => (r as { block?: boolean } | undefined)?.block === true)).toBe(true);

    // Turn off read-only mode; status bar clears, append-only OFF notice fires once, and sections remain untouched
    await harness.runCommand("readonly", "off", ctx);
    expect(harness.statuses.has("tea-readonly")).toBe(false);
    const roOffStart = await harness.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "edit",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections: readonlySections },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    expect(readonlySections.tea_readonly).toBeUndefined();
    const roOffNotice = roOffStart
      .map((r) => (r as { message?: { customType?: string; content?: string; display?: boolean } } | undefined)?.message)
      .find((m) => m?.customType === "tea-readonly-notice");
    expect(roOffNotice?.display).toBe(false);
    expect(roOffNotice?.content).toContain("now OFF");

    // Bare /readonly toggles on then off, and legacy "tea-plan-mode" entry restores on session_start
    await harness.runCommand("readonly", "", ctx);
    expect(harness.statuses.get("tea-readonly")).toBe("[READONLY]");
    await harness.runCommand("readonly", "", ctx);
    expect(harness.statuses.has("tea-readonly")).toBe(false);

    harness.entries.push({ type: "custom", customType: "tea-plan-mode", data: { enabled: true } });
    await harness.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(harness.statuses.get("tea-readonly")).toBe("[READONLY]");
    await harness.runCommand("readonly", "off", ctx);
    expect(harness.statuses.has("tea-readonly")).toBe(false);
    const gitBlockedNoAuth = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "3", toolName: "bash", input: { command: 'git commit -m "wip"' } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(gitBlockedNoAuth.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-git-write-auth"))).toBe(true);

    // Seam #3: /git-allow --once passes auth, then hits failing pre_commit gate -> MUST NOT consume git-allow token!
    await harness.runCommand("git-allow", "--once", ctx);
    const gitBlockedByGate = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "4", toolName: "bash", input: { command: 'git commit -m "wip"' } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(gitBlockedByGate.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("pre_commit gate blocked"))).toBe(true);

    // S7: Issue single-use bypass -> git-allow token is STILL intact from Seam #3, so first commit now passes and writes audit!
    await harness.runCommand("gate", 'bypass --once "hotfix verification"', ctx);
    const gitAllowedBypass = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "5", toolName: "bash", input: { command: 'git commit -m "hotfix"' } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(gitAllowedBypass.some((r) => (r as { block?: boolean } | undefined)?.block === true)).toBe(false);
    expect(harness.entries.some((e) => e.customType === "tea-gate-audit")).toBe(true);

    // Second commit: re-grant git-allow, bypass token is ALREADY spent -> blocked by pre_commit gate!
    await harness.runCommand("git-allow", "--once", ctx);
    const gitBlockedSecond = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "6", toolName: "bash", input: { command: 'git commit -m "second"' } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(gitBlockedSecond.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("pre_commit gate blocked"))).toBe(true);

    // Seam #4: agent_before_settle skips aborted or non-mutated runs, and enforces dual loop breaker on mutated runs
    const settleBase = (outcome: "completed" | "aborted" | "error"): AgentBeforeSettleEvent =>
      ({
        type: "agent_before_settle",
        outcome,
        entries: [],
        continue: false,
        context: {} as never,
      }) as AgentBeforeSettleEvent;

    // No mutation -> skipped
    const skipNoMutation = await harness.emit("agent_before_settle", settleBase("completed"), ctx);
    expect(skipNoMutation.every((r) => r === undefined)).toBe(true);

    // Tea built-in /plan private artifact write/edit under <TEA_HOME>/plans/<planId>/plan.md MUST NOT trigger before_settle
    const planDraftFile = join(teaHome, "plans", "11111111-1111-4111-8111-111111111111", "plan.md");
    await harness.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "draft1",
        toolName: "write",
        input: { path: planDraftFile, content: "# Plan draft" },
        content: [],
        isError: false,
        details: undefined,
      } as unknown as ToolResultEvent,
      ctx,
    );
    await harness.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "draft2",
        toolName: "edit",
        input: { path: planDraftFile, edits: [{ oldText: "draft", newText: "draft v2" }] },
        content: [],
        isError: false,
        details: undefined,
      } as unknown as ToolResultEvent,
      ctx,
    );
    const skipPlanDraftOnly = await harness.emit("agent_before_settle", settleBase("completed"), ctx);
    expect(skipPlanDraftOnly.every((r) => r === undefined)).toBe(true);

    // Sibling prefix path outside <TEA_HOME>/plans/ MUST still count as mutation
    const siblingEvilPath = join(teaHome, "plans-evil", "plan.md");
    await harness.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "evil1",
        toolName: "write",
        input: { path: siblingEvilPath, content: "x" },
        content: [],
        isError: false,
        details: undefined,
      } as unknown as ToolResultEvent,
      ctx,
    );
    const siblingTriggersSettle = (await harness.emit("agent_before_settle", settleBase("completed"), ctx)).find(Boolean) as {
      continue?: boolean;
    };
    expect(siblingTriggersSettle.continue).toBe(true);
    await harness.emit("agent_settled", { type: "agent_settled" }, ctx);

    // Record mutation via workspace write tool_result
    await harness.emit(
      "tool_result",
      { type: "tool_result", toolCallId: "w1", toolName: "write", input: { path: "x.ts", content: "1" }, content: [], isError: false, details: undefined } as unknown as ToolResultEvent,
      ctx,
    );

    // outcome === "aborted" -> MUST skip even with mutation
    const skipAborted = await harness.emit("agent_before_settle", settleBase("aborted"), ctx);
    expect(skipAborted.every((r) => r === undefined)).toBe(true);

    // outcome === "completed" -> attempt 1 & 2 continue: true, attempt 3 hits consecutiveSameSummary > 2 -> continue: false!
    // Also tolerate omitted event.entries on both remediation (continue: true) and blocked (continue: false) branches.
    const settleMissingEntries = { type: "agent_before_settle", outcome: "completed" } as unknown as AgentBeforeSettleEvent;
    const s1 = (await harness.emit("agent_before_settle", settleMissingEntries, ctx)).find(Boolean) as { continue?: boolean; entries?: unknown[] };
    const s2 = (await harness.emit("agent_before_settle", settleBase("completed"), ctx)).find(Boolean) as { continue?: boolean; entries?: unknown[] };
    const s3 = (await harness.emit("agent_before_settle", settleMissingEntries, ctx)).find(Boolean) as { continue?: boolean; entries?: unknown[] };
    expect(s1.continue).toBe(true);
    expect(s1.entries).toHaveLength(1);
    expect(s2.continue).toBe(true);
    expect(s3.continue).toBe(false);
    expect(s3.entries).toHaveLength(1);

    // Config-forced guardrails.readonly: true stays ON across bare /readonly and /readonly off
    const forcedHome = makeTempDir("tea-sc-forced-ro-home-");
    writeFileSync(join(forcedHome, "tea.config.json"), JSON.stringify({ guardrails: { readonly: true } }), "utf8");
    const forcedHarness = createMockExtensionHarness({ ...process.env, TEA_HOME: forcedHome });
    const forcedCtx = forcedHarness.makeCtx(repo);
    await forcedHarness.emit("session_start", { type: "session_start", reason: "startup" }, forcedCtx);
    expect(forcedHarness.statuses.get("tea-readonly")).toBe("[READONLY]");
    await forcedHarness.runCommand("readonly", "", forcedCtx);
    expect(forcedHarness.statuses.get("tea-readonly")).toBe("[READONLY]");
    expect(forcedHarness.notifications.some((n) => n.message.includes("guardrails.readonly config keeps read-only mode ON"))).toBe(true);

    // Legacy "tea-plan-mode" entry restores readonly state for subagent-ext and yields to newer "tea-readonly-mode" entry
    forcedHarness.entries.length = 0;
    forcedHarness.entries.push({ type: "custom", customType: "tea-plan-mode", data: { enabled: true } });
    expect(readSessionReadonlyMode(forcedCtx)).toBe(true);
    forcedHarness.entries.push({ type: "custom", customType: "tea-readonly-mode", data: { enabled: false } });
    expect(readSessionReadonlyMode(forcedCtx)).toBe(false);
  });

  it("emits skillBudget advisory on session_start, blocks Turn-1 native disabled skill, and enforces global + repo protectedPaths", async () => {
    const teaHome = makeTempDir("tea-sc-p2-home-");
    const repo = makeTempDir("tea-sc-p2-repo-");
    const extDir = makeTempDir("tea-sc-p2-ext-");

    for (const s of ["s-one", "s-two"]) {
      const d = join(extDir, "skills", s);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "SKILL.md"), `---\nname: ${s}\ndescription: Desc for ${s}\n---\n# ${s}\n`, "utf8");
    }
    // Native Pi skill disabled solely by frontmatter, tested on Turn 1 BEFORE before_agent_start
    const nativeDir = join(repo, ".pi", "skills", "turn1-off");
    mkdirSync(nativeDir, { recursive: true });
    writeFileSync(join(nativeDir, "SKILL.md"), "---\nname: turn1-off\nmode: off\n---\n# off\n", "utf8");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          rules: [],
          skills: [join(extDir, "skills")],
          skillTiers: [{ match: { frontmatter: { mode: "off" } }, tier: "disabled" }],
          skillBudget: { maxAlwaysCount: 1, maxAlwaysChars: 5000 },
        },
        guardrails: {
          protectedPaths: [{ glob: "**/.state/v1/**/state.json", reason: "Use state CLI." }],
        },
      }),
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(join(repo, ".tea", "config.json"), JSON.stringify({ protectedPaths: [".github/workflows/**"] }), "utf8");

    const env = { ...process.env, TEA_HOME: teaHome };
    const harness = createMockExtensionHarness(env);
    const ctx = harness.makeCtx(repo);

    await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(harness.notifications.some((n) => n.level === "warning" && n.message.includes("budget exceeded"))).toBe(true);

    // Turn-1 input check BEFORE any before_agent_start fires
    const turn1Blocked = await harness.emit(
      "input",
      { type: "input", text: "/skill:turn1-off go", source: "interactive" } satisfies InputEvent,
      ctx,
    );
    expect(turn1Blocked).toContainEqual({ action: "handled" });

    // Frontmatter-allowed skill followed by wildcard disabled rule MUST NOT be falsely blocked on /skill:<name>
    const fmHome = makeTempDir("tea-sc-fm-home-");
    const fmSkills = join(extDir, "fm-skills");
    mkdirSync(join(fmSkills, "core-ok"), { recursive: true });
    writeFileSync(join(fmSkills, "core-ok", "SKILL.md"), "---\nname: core-ok\nmode: core\n---\n# ok\n", "utf8");
    writeFileSync(
      join(fmHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          rules: [],
          skills: [fmSkills],
          skillTiers: [
            { match: { frontmatter: { mode: "core" } }, tier: "always" },
            { match: { nameGlob: "*" }, tier: "disabled" },
          ],
        },
      }),
      "utf8",
    );
    const fmHarness = createMockExtensionHarness({ ...process.env, TEA_HOME: fmHome });
    const fmAllowed = await fmHarness.emit(
      "input",
      { type: "input", text: "/skill:core-ok run", source: "interactive" } satisfies InputEvent,
      fmHarness.makeCtx(repo),
    );
    expect(fmAllowed).not.toContainEqual({ action: "handled" });

    // Global protectedPath blocks write, allows controller CLI
    const writeStateBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "p1", toolName: "write", input: { path: ".state/v1/r1/state.json", content: "{}" } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(writeStateBlocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-protected-paths"))).toBe(true);

    const cliAllowed = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "p2", toolName: "bash", input: { command: "node scripts/ctl.js run --file .state/v1/r1/state.json" } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(cliAllowed.some((r) => (r as { block?: boolean } | undefined)?.block === true)).toBe(false);

    // Layer 4 repo-appended protectedPath blocks edit on .github/workflows/ci.yml
    const repoProtectedBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "p3", toolName: "edit", input: { path: ".github/workflows/ci.yml", edits: [{ oldText: "a", newText: "b" }] } } as unknown as ToolCallEvent,
      ctx,
    );
    expect(repoProtectedBlocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-protected-paths"))).toBe(true);
  });

  it("injects mounted agent catalog into before_agent_start, rejects unknown subagent roles, and propagates subagent mutations to settle gates", async () => {
    const teaHome = makeTempDir("tea-sc-agents-home-");
    const repo = makeTempDir("tea-sc-agents-repo-");
    const agentsDir = join(repo, "agents-fixture");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "research.md"),
      "---\nname: research\ndescription: Read-only fact finder\n---\nFind facts.\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "coding.md"),
      "---\nname: coding\ndescription: Scoped coder\n---\nWrite code.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { agents: [agentsDir] },
        subagents: {
          defaultCapability: "readonly",
          profiles: { coding: "write" },
        },
        gates: [
          {
            id: "fail-gate",
            command: [process.execPath, "-e", "process.stderr.write('gate violation\\n'); process.exit(1)"],
            triggers: ["before_settle"],
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
      "utf8",
    );

    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    expect(harness.tools.has("subagent")).toBe(true);
    expect(harness.tools.has("parallel_readonly_subagents")).toBe(true);
    expect(harness.tools.has("readonly_subagent")).toBe(false);
    const ctx = harness.makeCtx(repo);

    // 1. before_agent_start injects compact [tea-agents] catalog via structured sections without returning forceSystemPrompt
    const agentSections: Record<string, string> = {};
    const beforeResults = await harness.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: "BASE_PROMPT",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections: agentSections },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    expect(beforeResults.every((r) => !(r as { systemPrompt?: string } | undefined)?.systemPrompt)).toBe(true);
    expect(agentSections.tea_agents).toContain("[tea-agents]");
    expect(agentSections.tea_agents).toContain("`shell`/`write` subagents run strictly sequentially");
    expect(agentSections.tea_agents).toContain("auto-background earlier siblings");
    expect(agentSections.tea_agents).toContain("parallel_readonly_subagents");
    expect(agentSections.tea_agents).toContain("research [write]");
    expect(agentSections.tea_agents).toContain("coding [write, role=worker]");

    // 2. Unknown agent name fails explicitly with available list, and /agents @coding without prompt warns cleanly
    const subagentTool = harness.tools.get("subagent") as {
      execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, c: ExtensionContext) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    };
    const unknownRes = await subagentTool.execute("u1", { agent: "nonexistent", prompt: "test" }, undefined, undefined, ctx);
    expect(unknownRes.isError).toBe(true);
    expect(unknownRes.content[0]?.text).toContain('Unknown agent "nonexistent"');
    expect(unknownRes.content[0]?.text).toContain("coding [write, role=worker]");

    const prevNotifies = harness.notifications.length;
    await harness.runCommand("agents", "@coding", ctx);
    expect(harness.notifications.slice(prevNotifies).some((n) => n.message.includes("Usage: /agents @<agent> <prompt>"))).toBe(true);

    // 3. subagent tool_result with details.mutated === true triggers before_settle gate
    await harness.emit(
      "tool_result",
      { type: "tool_result", toolCallId: "sub1", toolName: "subagent", input: { agent: "coding", prompt: "edit" }, content: [], isError: false, details: { mutated: true } } as unknown as ToolResultEvent,
      ctx,
    );
    const settleRes = (
      await harness.emit(
        "agent_before_settle",
        {
          type: "agent_before_settle",
          outcome: "completed",
          entries: [],
          continue: false,
          context: {} as never,
        } as AgentBeforeSettleEvent,
        ctx,
      )
    ).find(Boolean) as { continue?: boolean } | undefined;
    expect(settleRes?.continue).toBe(true);
  });

  it("enforces fail-closed model resolution for configured review subagent and forwards resolved model & effort", async () => {
    const teaHome = makeTempDir("tea-sc-rev-model-home-");
    const repo = makeTempDir("tea-sc-rev-model-repo-");
    const agentsDir = join(repo, "agents-review");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "code-review.md"),
      "---\nname: code-review\ndescription: Dedicated reviewer\n---\nReview carefully.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { agents: [agentsDir] },
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            "code-review": {
              model: "prov/review-strong",
              effort: "xhigh",
            },
          },
        },
      }),
      "utf8",
    );

    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const sections: Record<string, string> = {};
    const baseCtx = harness.makeCtx(repo);
    await harness.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections },
      } as unknown as BeforeAgentStartEvent,
      baseCtx,
    );
    expect(sections.tea_agents).toContain("code-review [write, role=reviewer, model=prov/review-strong, effort=xhigh]");

    const subagentTool = harness.tools.get("subagent") as {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        c: ExtensionContext,
      ) => Promise<{
        content: Array<{ text: string }>;
        details?: { capability?: string; model?: string; effort?: string; effortPolicy?: string };
        isError?: boolean;
      }>;
    };

    // 1. Missing model in registry -> MUST fail closed (never silently fall back to parent model!)
    const missingCtx = {
      ...baseCtx,
      model: { provider: "parent", id: "parent-model" },
      modelRegistry: {
        getAll: () => [{ provider: "parent", id: "parent-model" }],
        hasConfiguredAuth: () => true,
      },
    } as unknown as ExtensionContext;
    const missingRes = await subagentTool.execute("m1", { agent: "code-review", prompt: "review" }, undefined, undefined, missingCtx);
    expect(missingRes.isError).toBe(true);
    expect(missingRes.content[0]?.text).toContain("prov/review-strong");
    expect(missingRes.content[0]?.text).toContain("was not found");

    // 2. Model present & authenticated -> resolves configured model + effort (verified via pre-aborted fast path)
    const authedCtx = {
      ...baseCtx,
      model: { provider: "parent", id: "parent-model" },
      modelRegistry: {
        getAll: () => [
          { provider: "parent", id: "parent-model" },
          { provider: "prov", id: "review-strong" },
        ],
        hasConfiguredAuth: (m: { provider: string }) => m.provider === "prov",
      },
    } as unknown as ExtensionContext;
    const preAborted = new AbortController();
    preAborted.abort();
    const resolvedRes = await subagentTool.execute("m2", { agent: "code-review", prompt: "review" }, preAborted.signal, undefined, authedCtx);
    expect(resolvedRes.isError).toBeUndefined();
    expect(resolvedRes.details?.capability).toBe("write");
    expect(resolvedRes.details?.model).toBe("prov/review-strong");
    expect(resolvedRes.details?.effort).toBe("xhigh");
    expect(resolvedRes.details?.effortPolicy).toBe("profile_override");
    expect(resolvedRes.content[0]?.text).toContain("model=prov/review-strong effort=xhigh");

    // 3. parallel_readonly_subagents also honors configured model & effort,
    //    and omitted profile effort inherits parent ctx.thinkingLevel (inherit_parent)
    const parallelTool = harness.tools.get("parallel_readonly_subagents") as {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        c: ExtensionContext,
      ) => Promise<{ details?: { results?: Array<{ result: { capability?: string; model?: string; effort?: string } }> } }>;
    };
    const parReviewRes = await parallelTool.execute(
      "m3",
      { tasks: [{ agent: "code-review", prompt: "review" }] },
      preAborted.signal,
      undefined,
      authedCtx,
    );
    expect(parReviewRes.details?.results?.[0]?.result.capability).toBe("readonly-shell");
    expect(parReviewRes.details?.results?.[0]?.result.model).toBe("prov/review-strong");
    expect(parReviewRes.details?.results?.[0]?.result.effort).toBe("xhigh");

    const inheritCtx = { ...authedCtx, thinkingLevel: "medium" } as unknown as ExtensionContext;
    const inheritRes = await subagentTool.execute("m4", { prompt: "default task" }, preAborted.signal, undefined, inheritCtx);
    expect(inheritRes.details?.effort).toBe("medium");
    expect(inheritRes.details?.effortPolicy).toBe("inherit_parent");
  });

  it("mounts rules, skills, and agents from mounts.packs and supports readonly-shell reviewer profile", async () => {
    const teaHome = makeTempDir("tea-sc-pack-home-");
    const repo = makeTempDir("tea-sc-pack-repo-");
    const packDir = join(repo, "starter-pack");
    mkdirSync(join(packDir, "rules"), { recursive: true });
    mkdirSync(join(packDir, "skills", "review-code"), { recursive: true });
    mkdirSync(join(packDir, "agents"), { recursive: true });

    writeFileSync(join(packDir, "rules", "AGENTS.md"), "# Pack Baseline Rules\n", "utf8");
    writeFileSync(
      join(packDir, "skills", "review-code", "SKILL.md"),
      "---\nname: review-code\ndescription: Evidence-based review\n---\n# Review\n",
      "utf8",
    );
    writeFileSync(
      join(packDir, "agents", "code-reviewer.md"),
      "---\nname: code-reviewer\ndescription: Independent reviewer\n---\nAudit diff read-only.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { packs: [packDir] },
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            "code-reviewer": { capability: "readonly-shell" },
          },
        },
      }),
      "utf8",
    );

    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctx = harness.makeCtx(repo);

    const discover = await harness.emit(
      "resources_discover",
      { type: "resources_discover", cwd: repo, reason: "startup" } as unknown as ResourcesDiscoverEvent,
      ctx,
    );
    const skillPaths = discover.flatMap((r) => (r as { skillPaths?: string[] } | undefined)?.skillPaths ?? []);
    expect(skillPaths.some((p) => p.endsWith("review-code/SKILL.md"))).toBe(true);

    const contextFiles: Array<{ path: string; content: string }> = [];
    const sections: Record<string, string> = {};
    await harness.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles, skills: [], sections },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    expect(contextFiles.some((f) => f.content.includes("# Pack Baseline Rules"))).toBe(true);
    expect(sections.tea_agents).toContain("code-reviewer [readonly-shell, role=reviewer]");
  });

  it("enforces executionMode, preflight fail-closed, capability clamping, progress updates, and settle-gate propagation for parallel_readonly_subagents", async () => {
    const teaHome = makeTempDir("tea-parallel-ext-home-");
    const repo = makeTempDir("tea-parallel-ext-repo-");
    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "code-reviewer.md"), "---\nname: code-reviewer\ndescription: Code review\n---\nReview code.\n", "utf8");
    writeFileSync(join(agentsDir, "coding.md"), "---\nname: coding\ndescription: Coder\n---\nImplement changes.\n", "utf8");
    writeFileSync(join(agentsDir, "sec-reviewer.md"), "---\nname: sec-reviewer\ndescription: Security review\n---\nAudit security.\n", "utf8");

    const gateLog = join(repo, "parallel-gate.log");
    const gateScript = join(repo, "parallel-gate.mjs");
    writeFileSync(
      gateScript,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(gateLog)}, "hit\\n"); process.exit(0);\n`,
      "utf8",
    );

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { agents: [agentsDir] },
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            "code-reviewer": { capability: "readonly-shell" },
            coding: { capability: "write" },
            "sec-reviewer": { capability: "readonly", model: "missing-provider/sec-model" },
          },
        },
        gates: [{ id: "parallel-settle", command: [process.execPath, gateScript], triggers: ["before_settle"] }],
      }),
      "utf8",
    );

    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctx = harness.makeCtx(repo);

    // 1. Execution modes & annotations are correctly declared on subagent tools
    const subTool = harness.tools.get("subagent") as {
      executionMode?: string;
      description?: string;
      promptSnippet?: string;
      promptGuidelines?: string[];
    };
    const parTool = harness.tools.get("parallel_readonly_subagents") as {
      executionMode?: string;
      description?: string;
      promptSnippet?: string;
      annotations?: { readOnlyHint?: boolean };
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: ((partial: { content: Array<{ type: string; text: string }>; details: unknown }) => void) | undefined,
        c: ExtensionContext,
      ) => Promise<{
        content: Array<{ text: string }>;
        isError?: boolean;
        details?: { results?: Array<{ id: string; result: { capability: string; status: string } }> };
      }>;
    };

    expect(subTool.executionMode).toBe("sequential");
    expect(subTool.description).toContain("auto-promote to background");
    expect(subTool.description).toContain("shell/write roles remain strictly sequential");
    expect(subTool.promptSnippet).toContain("auto-background earlier siblings");
    expect(subTool.promptGuidelines?.join("\n")).toContain("Shell/write subagents always execute strictly sequentially");
    expect(subTool.promptGuidelines?.join("\n")).toContain("parallel_readonly_subagents");
    expect(harness.tools.has("readonly_subagent")).toBe(false);
    expect(parTool.executionMode).toBe("parallel");
    expect(parTool.description).toContain("Preferred over multiple subagent calls");
    expect(parTool.promptSnippet).toContain("caps shell/write at readonly-shell");
    expect(parTool.annotations?.readOnlyHint).toBe(true);

    // 2. Preflight fails closed on unknown agent or unresolved configured model without spawning any session
    const unknownRes = await parTool.execute(
      "p1",
      { tasks: [{ agent: "code-reviewer", prompt: "ok" }, { agent: "ghost", prompt: "bad" }] },
      undefined,
      undefined,
      ctx,
    );
    expect(unknownRes.isError).toBe(true);
    expect(unknownRes.content[0]?.text).toContain('Unknown agent "ghost"');

    const modelFailCtx = {
      ...ctx,
      modelRegistry: { getAll: () => [], hasConfiguredAuth: () => false },
    } as unknown as ExtensionContext;
    const unauthModelRes = await parTool.execute(
      "p2",
      { tasks: [{ agent: "sec-reviewer", prompt: "audit" }] },
      undefined,
      undefined,
      modelFailCtx,
    );
    expect(unauthModelRes.isError).toBe(true);
    expect(unauthModelRes.content[0]?.text).toContain("missing-provider/sec-model");

    // 3. Cap coding at readonly-shell, preserve the anonymous readonly default, deduplicate IDs, and stream updates.
    const updates: string[] = [];
    const preAborted = new AbortController();
    preAborted.abort();
    const clampedRes = await parTool.execute(
      "p3",
      {
        tasks: [
          { id: "dup", agent: "code-reviewer", prompt: "diff audit" },
          { id: "dup", agent: "coding", prompt: "code audit" },
          { id: "default", prompt: "inspect files" },
        ],
      },
      preAborted.signal,
      (partial) => updates.push(partial.content[0]?.text ?? ""),
      ctx,
    );
    expect(clampedRes.details?.results?.map((r) => r.id)).toEqual(["dup", "dup#2", "default"]);
    expect(clampedRes.details?.results?.[0]?.result.capability).toBe("readonly-shell");
    expect(clampedRes.details?.results?.[1]?.result.capability).toBe("readonly-shell");
    expect(clampedRes.details?.results?.[2]?.result.capability).toBe("readonly");
    expect(updates.some((u) => u.includes("[parallel_readonly_subagents]"))).toBe(true);

    // 4. parallel_readonly_subagents tool_result with details.mutated === true triggers before_settle gate even when isError is true
    await harness.emit("agent_start", { type: "agent_start" }, ctx);
    await harness.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "par1",
        toolName: "parallel_readonly_subagents",
        input: { tasks: [] },
        content: [],
        isError: true,
        details: { mutated: true },
      } as unknown as ToolResultEvent,
      ctx,
    );
    await harness.emit("agent_before_settle", { type: "agent_before_settle", outcome: "completed" }, ctx);
    expect(readFileSync(gateLog, "utf8")).toContain("hit");
  });

  it("installs custom TUI footer on UI session_start, streams live tok/s and context bar, preserves extension statuses, and toggles via /footer", async () => {
    const teaHome = makeTempDir("tea-sc-footer-home-");
    const repo = makeTempDir("tea-sc-footer-repo-");
    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctx = harness.makeCtx(repo, { hasUI: true });

    await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(harness.footerFactories).toHaveLength(1);
    const factory = harness.footerFactories[0] as (
      tui: { requestRender(): void },
      theme: { fg(c: string, t: string): string; bold(t: string): string },
      footerData: {
        getGitBranch(): string | null;
        getExtensionStatuses(): ReadonlyMap<string, string>;
        getAvailableProviderCount(): number;
        onBranchChange(cb: () => void): () => void;
      },
    ) => { render(w: number): string[]; invalidate(): void; dispose?(): void };

    let renderRequests = 0;
    let unsubscribed = false;
    const component = factory(
      { requestRender: () => { renderRequests += 1; } },
      { fg: (_c, t) => t, bold: (t) => t },
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => harness.statuses,
        getAvailableProviderCount: () => 2,
        onBranchChange: () => () => { unsubscribed = true; },
      },
    );

    await harness.runCommand("readonly", "on", ctx);
    await harness.emit("message_start", { type: "message_start", message: { role: "assistant" } }, ctx);
    await harness.emit(
      "message_update",
      {
        type: "message_update",
        message: { role: "assistant" },
        assistantMessageEvent: { type: "text_delta", delta: "hello world ".repeat(10), partial: { role: "assistant", usage: { output: 40 } } },
      },
      ctx,
    );
    // Default layout is clean single-line compact: shows workspace, branch, safety badge, model, live tok/s, and % ctx
    const streamingLines = component.render(100);
    expect(renderRequests).toBeGreaterThanOrEqual(1);
    expect(streamingLines).toHaveLength(1);
    expect(streamingLines[0]).toContain("main");
    expect(streamingLines[0]).toContain("test-model");
    expect(streamingLines[0]).toMatch(/\d+(?:\.\d+)?\s+tok\/s/);
    expect(streamingLines[0]).toContain("40%");
    expect(streamingLines[0]).toContain("[READONLY]");

    await harness.emit(
      "message_end",
      { type: "message_end", message: { role: "assistant", usage: { output: 80 } } },
      ctx,
    );
    // Settled compact layout drops tok/s clutter when idle
    const settledCompact = component.render(100);
    expect(settledCompact).toHaveLength(1);
    expect(settledCompact[0]).not.toContain("tok/s");

    // Switching to /footer detailed reveals 3-row Telemetry Deck + settled tok/s + inline status badge
    await harness.runCommand("footer", "detailed", ctx);
    const detailedFactory = harness.footerFactories[harness.footerFactories.length - 1]!;
    const detailedComp = detailedFactory(
      { requestRender: () => { renderRequests += 1; } },
      { fg: (_c: string, s: string) => s, bold: (s: string) => s },
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map([["tea-readonly", "[READONLY]"]]),
        getAvailableProviderCount: () => 2,
        onBranchChange: () => () => {},
      },
    );
    const settledLines = detailedComp.render(100);
    expect(settledLines).toHaveLength(3);
    expect(settledLines[0]).toContain("│ main");
    expect(settledLines[0]).toContain("[READONLY]");
    expect(settledLines[1]).toMatch(/\d+(?:\.\d+)?\s+tok\/s/);
    expect(settledLines[1]).not.toContain("-- tok/s");
    expect(settledLines[1]).not.toContain("... tok/s");
    expect(settledLines[1]).not.toContain("~");
    expect(settledLines[2]).toContain("40% · 80k/200k");
    detailedComp.dispose?.();

    // /footer off persists across simulated /reload (session_start entry replay)
    component.dispose?.();
    expect(unsubscribed).toBe(true);
    await harness.runCommand("footer", "off", ctx);
    expect(harness.footerFactories[harness.footerFactories.length - 1]).toBeUndefined();
    const reloadHarness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    reloadHarness.entries.push(...harness.entries);
    await reloadHarness.emit("session_start", { type: "session_start", reason: "reload" }, reloadHarness.makeCtx(repo, { hasUI: true }));
    expect(reloadHarness.footerFactories[reloadHarness.footerFactories.length - 1]).toBeUndefined();

    await harness.runCommand("footer", "on", ctx);
    expect(typeof harness.footerFactories[harness.footerFactories.length - 1]).toBe("function");

    // Caching & incremental usage accumulation: O(1) getEntryCount fast path, incremental append, branch-switch rebuild, and render-key invalidation
    let branchName: string | null = "main";
    let leafId: string | null = "leaf-1";
    let sessionId = "sess-cache-1";
    let ctxPercent = 40;
    const footerEntries: unknown[] = [
      { id: "e1", type: "message", message: { role: "assistant", content: [], usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, cost: { total: 0.01 } } } },
    ];
    let getEntriesCalls = 0;
    const cacheStatuses = new Map<string, string>();
    const cacheCtx = {
      ...ctx,
      getContextUsage: () => ({ tokens: Math.round(ctxPercent * 2000), contextWindow: 200000, percent: ctxPercent }),
      sessionManager: {
        getSessionId: () => sessionId,
        getLeafId: () => leafId,
        getEntryCount: () => footerEntries.length,
        getEntries: () => {
          getEntriesCalls += 1;
          return [...footerEntries];
        },
        getBranch: () => [...footerEntries],
        getSessionName: () => "cache-session",
        getSessionFile: () => undefined,
      },
    } as unknown as ExtensionContext;
    await harness.emit("session_start", { type: "session_start", reason: "startup" }, cacheCtx);
    await harness.runCommand("footer", "detailed", cacheCtx);
    const cacheFactory = harness.footerFactories[harness.footerFactories.length - 1]!;
    const cacheComp = cacheFactory(
      { requestRender: () => {} },
      { fg: (_c: string, s: string) => s, bold: (s: string) => s },
      {
        getGitBranch: () => branchName,
        getExtensionStatuses: () => cacheStatuses,
        getAvailableProviderCount: () => 2,
        onBranchChange: () => () => {},
      },
    );
    const firstDetailed = cacheComp.render(100);
    expect(firstDetailed[1]).toContain("$0.010");
    const callsAfterFirst = getEntriesCalls;
    // Unchanged frame hits both O(1) getEntryCount usage cache (no extra getEntries copy) AND footer frame cache (exact reference)
    expect(cacheComp.render(100)).toBe(firstDetailed);
    expect(getEntriesCalls).toBe(callsAfterFirst);

    // Incremental append updates totals without double-counting
    leafId = "leaf-2";
    footerEntries.push({
      id: "e2",
      type: "message",
      message: { role: "assistant", content: [], usage: { input: 500, output: 100, cacheRead: 500, cacheWrite: 0, cost: { total: 0.02 } } },
    });
    const afterAppend = cacheComp.render(100);
    expect(afterAppend).not.toBe(firstDetailed);
    expect(afterAppend[1]).toContain("$0.030");

    // Branch switch / replaced entries (same length, different leafId & last entry) rebuilds from scratch without double-counting
    leafId = "leaf-alt";
    footerEntries[1] = {
      id: "e2-alt",
      type: "message",
      message: { role: "assistant", content: [], usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } } },
    };
    const afterBranch = cacheComp.render(100);
    expect(afterBranch).not.toBe(afterAppend);
    expect(afterBranch[1]).toContain("$0.015");

    // Render-key invalidation on width, gitBranch, extensionStatuses, contextUsage, and explicit invalidate()
    const atWidth80 = cacheComp.render(80);
    expect(atWidth80).not.toBe(afterBranch);
    branchName = "feat/perf";
    const afterBranchName = cacheComp.render(80);
    expect(afterBranchName).not.toBe(atWidth80);
    expect(afterBranchName[0]).toContain("feat/perf");
    cacheStatuses.set("tea-readonly", "[READONLY]");
    const afterStatus = cacheComp.render(80);
    expect(afterStatus).not.toBe(afterBranchName);
    expect(afterStatus.join("\n")).toContain("[READONLY]");
    ctxPercent = 75;
    const afterCtx = cacheComp.render(80);
    expect(afterCtx).not.toBe(afterStatus);
    expect(afterCtx[2]).toContain("75%");
    cacheComp.invalidate();
    expect(cacheComp.render(80)).not.toBe(afterCtx);
    const callsBeforeSessionSwitch = getEntriesCalls;
    sessionId = "sess-cache-2";
    footerEntries[0] = {
      id: "s2-e1",
      type: "message",
      message: { role: "assistant", content: [], usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } } },
    };
    footerEntries[1] = {
      id: "s2-e2",
      type: "message",
      message: { role: "assistant", content: [], usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.04 } } },
    };
    const afterSessionSwitch = cacheComp.render(80);
    expect(getEntriesCalls).toBe(callsBeforeSessionSwitch + 1);
    expect(afterSessionSwitch[1]).toContain("$0.090");
    cacheComp.dispose?.();

    // Both subagent tools register renderCall & renderResult components and clear active widget after execution
    const subTool = harness.tools.get("subagent") as {
      renderCall?: (args: Record<string, unknown>, theme: unknown) => { render(w: number): string[] };
      renderResult?: (res: unknown, opts: { expanded: boolean; isPartial: boolean }, theme: unknown) => { render(w: number): string[] };
      execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, c: ExtensionContext) => Promise<unknown>;
    };
    const parTool = harness.tools.get("parallel_readonly_subagents") as {
      renderCall?: (args: Record<string, unknown>, theme: unknown) => { render(w: number): string[] };
      renderResult?: (res: unknown, opts: { expanded: boolean; isPartial: boolean }, theme: unknown) => { render(w: number): string[] };
      execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, c: ExtensionContext) => Promise<unknown>;
    };
    const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    expect(typeof subTool.renderCall).toBe("function");
    expect(typeof subTool.renderResult).toBe("function");
    expect(typeof parTool.renderCall).toBe("function");
    expect(typeof parTool.renderResult).toBe("function");

    expect(subTool.renderCall?.({ agent: "research", prompt: "check footer" }, plainTheme).render(80)[0]).toContain("○ Running @research (check footer)");
    expect(parTool.renderCall?.({ tasks: [{ id: "a" }, { id: "b" }] }, plainTheme).render(80)[0]).toContain("○ Running 2 agents (a, b)");

    const preAborted = new AbortController();
    preAborted.abort();
    const res = await subTool.execute("r1", { prompt: "quick check" }, preAborted.signal, undefined, ctx);
    expect(harness.widgets.has("tea-subagents")).toBe(false);
    const resObj = res as { details?: { runId?: string; messages?: unknown } };
    expect(resObj.details?.runId).toMatch(/^subagent-1-[0-9a-f]{6}$/);
    const firstRunId = resObj.details!.runId!;
    // Raw child messages MUST be stripped from persisted tool details
    expect(resObj.details?.messages).toBeUndefined();

    const renderedCard = subTool.renderResult?.(res, { expanded: false, isPartial: false }, plainTheme).render(90) ?? [];
    expect(renderedCard[0]).toContain("● Ran @subagent");
    expect(renderedCard[0]).toContain("aborted");
    expect(renderedCard.join("\n")).toContain(`#${firstRunId}`);

    // parallel_readonly_subagents records child runIds and strips raw messages from details
    const parRes = await parTool.execute(
      "p1",
      { tasks: [{ id: "t1", prompt: "check a" }, { id: "t2", prompt: "check b" }] },
      preAborted.signal,
      undefined,
      ctx,
    );
    const parDetails = (parRes as { details?: { results?: Array<{ result: { runId?: string; messages?: unknown } }> } }).details;
    expect(parDetails?.results).toHaveLength(2);
    for (const item of parDetails?.results ?? []) {
      expect(item.result.runId).toMatch(/^subagent-\d+-[0-9a-f]{6}$/);
      expect(item.result.messages).toBeUndefined();
    }

    // /agents history inspects session runs, and resume enforces same-cwd, same-role, non-empty, and non-escalating capability
    const prevNotifies = harness.notifications.length;
    await harness.runCommand("agents", "history", ctx);
    expect(harness.notifications.slice(prevNotifies).some((n) => n.message.includes(firstRunId))).toBe(true);

    const store = new SubagentRunHistoryStore();
    const saved = store.record({
      role: "research",
      agent: "research",
      capability: "readonly",
      cwd: repo,
      prompt: "inspect",
      status: "completed",
      summary: "found x",
      turnsUsed: 1,
      durationMs: 200,
      toolCalls: 1,
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [],
      mutated: false,
      completedAt: Date.now(),
      messages: [
        { role: "user", content: "inspect" },
        { role: "assistant", content: [{ type: "text", text: "found x" }], stopReason: "stop" },
      ],
    });
    const emptyMsgRun = store.record({ ...saved, role: "empty", agent: "empty", messages: [] });
    expect(resolveResumeTarget("nonexistent", undefined, repo, store).ok).toBe(false);
    expect(resolveResumeTarget(saved.id, undefined, makeTempDir("other-cwd-"), store).ok).toBe(false);
    expect(resolveResumeTarget(saved.id, "coding", repo, store).ok).toBe(false);
    expect(resolveResumeTarget(emptyMsgRun.id, "empty", repo, store).ok).toBe(false);
    expect(resolveResumeTarget(saved.id, "research", repo, store).ok).toBe(true);
    expect(clampCapabilityCeiling("write", "readonly")).toBe("readonly");
    expect(clampCapabilityCeiling("write", "readonly-shell")).toBe("readonly-shell");
    expect(clampCapabilityCeiling("readonly", "write")).toBe("readonly");

    // persistRunHistory on resumedId updates history, stamps resumedFrom, and strips raw messages from public details
    const resumedPublic = persistRunHistory(
      store,
      {
        status: "completed",
        summary: "follow-up ok",
        turnsUsed: 1,
        durationMs: 120,
        toolsAllowed: ["read"],
        capability: "readonly",
        agent: "research",
        loadedSkills: [],
        mutated: false,
        messages: [
          { role: "user", content: "inspect" },
          { role: "assistant", content: [{ type: "text", text: "follow-up ok" }], stopReason: "stop" },
        ],
      },
      { prompt: "follow up", cwd: repo, resumedId: saved.id },
    );
    expect(resumedPublic.runId).toBe(saved.id);
    expect(resumedPublic.resumedFrom).toBe(saved.id);
    expect(resumedPublic.messages).toBeUndefined();
    expect(store.get(saved.id)?.resumedCount).toBe(1);

    // Extension-level subagent resume & /agents help/resume wiring
    const unknownResume = (await subTool.execute("r-unk", { resume: "does-not-exist", prompt: "continue" }, undefined, undefined, ctx)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(unknownResume.isError).toBe(true);
    expect(unknownResume.content[0]?.text).toContain("Unknown subagent run");

    const emptyResume = (await subTool.execute("r-empty", { resume: firstRunId, prompt: "continue" }, undefined, undefined, ctx)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(emptyResume.isError).toBe(true);
    expect(emptyResume.content[0]?.text).toContain("no resumable conversation history");

    const beforeHelpNotifies = harness.notifications.length;
    await harness.runCommand("agents", "help", ctx);
    expect(harness.notifications.slice(beforeHelpNotifies).some((n) => n.message.includes("Usage: /agents"))).toBe(true);

    const beforeSlashResume = harness.notifications.length;
    await harness.runCommand("agents", "resume nonexistent follow up", ctx);
    expect(harness.notifications.slice(beforeSlashResume).some((n) => n.message.includes("Unknown subagent run"))).toBe(true);

    // session_start and session_shutdown both clear history so prior runs cannot leak across sessions
    await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    const postReset = harness.notifications.length;
    await harness.runCommand("agents", "history", ctx);
    expect(harness.notifications.slice(postReset).some((n) => n.message.includes("No subagent runs recorded") && n.message.includes("Usage: /agents"))).toBe(true);

    await subTool.execute("r2", { prompt: "post-start check" }, preAborted.signal, undefined, ctx);
    await harness.emit("session_shutdown", { type: "session_shutdown" }, ctx);
    const postShutdown = harness.notifications.length;
    await harness.runCommand("agents", "history", ctx);
    expect(harness.notifications.slice(postShutdown).some((n) => n.message.includes("No subagent runs recorded"))).toBe(true);
  });

  it("enforces fail-closed /gate bypass parsing, session token reset, interactive confirm -> pre_commit order, failing bash mutation tracking, and Turn-1 frontmatter.name blocking", async () => {
    const teaHome = makeTempDir("tea-guard-sec-home-");
    const repo = makeTempDir("tea-guard-sec-repo-");
    const failScript = join(repo, "always-fail.mjs");
    writeFileSync(failScript, 'process.stderr.write("gate-failed\\n"); process.exit(1);\n', "utf8");
    const nativeSkillDir = join(teaHome, "skills", "alias-dir");
    mkdirSync(nativeSkillDir, { recursive: true });
    writeFileSync(join(nativeSkillDir, "SKILL.md"), "---\nname: blocked-alias\ndescription: test\n---\nbody\n", "utf8");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: { gitWriteAuth: true },
        mounts: {
          skillTiers: [{ match: { nameGlob: "blocked-*" }, tier: "disabled" }],
        },
        gates: [
          {
            id: "pre-commit-fail",
            command: [process.execPath, failScript],
            triggers: ["pre_commit", "before_settle", "manual"],
            onMissing: "block",
            enabled: true,
          },
        ],
      }),
      "utf8",
    );

    const env = { ...process.env, TEA_HOME: teaHome };
    const harness = createMockExtensionHarness(env);

    // 1. Turn-1 /skill:<name> blocks native skill even when directory name differs from frontmatter.name
    const ctxNonUi = harness.makeCtx(repo, { hasUI: false });
    const dirBlocked = await harness.emit("input", { type: "input", text: "/skill:alias-dir run" } as InputEvent, ctxNonUi);
    expect(dirBlocked.some((r) => (r as { action?: string } | undefined)?.action === "handled")).toBe(true);
    const fmBlocked = await harness.emit("input", { type: "input", text: "/skill:blocked-alias run" } as InputEvent, ctxNonUi);
    expect(fmBlocked.some((r) => (r as { action?: string } | undefined)?.action === "handled")).toBe(true);

    // 2. /gate bypass rejects typo --trigger pre-commit, supports bypass clear, and rejects unknown /gate & /git-allow subcommands
    const n0 = harness.notifications.length;
    await harness.runCommand("gate", 'bypass --once "hotfix" --trigger pre-commit', ctxNonUi);
    expect(harness.notifications.slice(n0).some((n) => n.message.includes('Invalid --trigger value "pre-commit"'))).toBe(true);
    await harness.runCommand("gate", "status", ctxNonUi);
    expect(harness.notifications[harness.notifications.length - 1]?.message).toContain("Pending bypass: none");

    await harness.runCommand("gate", 'bypass --once "hotfix" --trigger pre_commit', ctxNonUi);
    await harness.runCommand("gate", "bypass clear", ctxNonUi);
    await harness.runCommand("gate", "status", ctxNonUi);
    expect(harness.notifications[harness.notifications.length - 1]?.message).toContain("Pending bypass: none");

    const nUnknown = harness.notifications.length;
    await harness.runCommand("gate", "unknown-subcmd", ctxNonUi);
    expect(harness.notifications.slice(nUnknown).some((n) => n.message.includes("Usage: /gate"))).toBe(true);
    await harness.runCommand("git-allow", "unknown-subcmd", ctxNonUi);
    expect(harness.notifications[harness.notifications.length - 1]?.message).toContain("Usage: /git-allow");

    // 3. Pending /git-allow --once and /gate bypass --once clear on session_start and session_shutdown
    await harness.runCommand("git-allow", "--once", ctxNonUi);
    await harness.runCommand("gate", 'bypass --once "temp"', ctxNonUi);
    await harness.emit("session_start", { type: "session_start", reason: "new" }, ctxNonUi);
    await harness.runCommand("git-allow", "status", ctxNonUi);
    expect(harness.notifications[harness.notifications.length - 1]?.message).toContain("NONE");
    await harness.runCommand("gate", "status", ctxNonUi);
    expect(harness.notifications[harness.notifications.length - 1]?.message).toContain("Pending bypass: none");

    await harness.runCommand("git-allow", "--once", ctxNonUi);
    await harness.emit("session_shutdown", { type: "session_shutdown" }, ctxNonUi);
    await harness.runCommand("git-allow", "status", ctxNonUi);
    expect(harness.notifications[harness.notifications.length - 1]?.message).toContain("NONE");

    // 4. Interactive hasUI:true ctx.ui.confirm: denial blocks without pre_commit; approval still enforces pre_commit gate
    const ctxDeny = harness.makeCtx(repo, { hasUI: true, confirmResult: false });
    const denied = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "git-1", toolName: "bash", input: { command: 'git commit -m "x"' } } as ToolCallEvent,
      ctxDeny,
    );
    expect(denied.some((r) => (r as { block?: boolean; reason?: string } | undefined)?.block === true && (r as { reason?: string }).reason?.includes("guard-git-write-auth"))).toBe(true);

    const ctxAllow = harness.makeCtx(repo, { hasUI: true, confirmResult: true });
    const confirmedThenGateBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "git-2", toolName: "bash", input: { command: 'git commit -m "x"' } } as ToolCallEvent,
      ctxAllow,
    );
    expect(confirmedThenGateBlocked.some((r) => (r as { block?: boolean; reason?: string } | undefined)?.block === true && (r as { reason?: string }).reason?.includes("[pre_commit gate blocked]"))).toBe(true);

    await harness.runCommand("gate", 'bypass --once "verified" --trigger pre_commit', ctxAllow);
    expect(harness.statuses.get("tea-gate-bypass")).toBe("[GATE-BYPASS once:pre_commit]");
    const confirmedAndBypassed = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "git-3", toolName: "bash", input: { command: 'git commit -m "x"' } } as ToolCallEvent,
      ctxAllow,
    );
    expect(confirmedAndBypassed.every((r) => !(r as { block?: boolean } | undefined)?.block)).toBe(true);
    expect(harness.statuses.get("tea-gate-bypass")).toBeUndefined();

    // /git-allow and /gate bypass surface persistent status badges while armed and clear on clear/session reset
    await harness.runCommand("git-allow", "--once", ctxAllow);
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-ALLOW once]");
    await harness.runCommand("git-allow", "clear", ctxAllow);
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();

    await harness.runCommand("git-allow", "--once", ctxAllow);
    await harness.runCommand("gate", 'bypass --once "check"', ctxAllow);
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-ALLOW once]");
    expect(harness.statuses.get("tea-gate-bypass")).toBe("[GATE-BYPASS once]");
    await harness.emit("session_shutdown", { type: "session_shutdown" }, ctxAllow);
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();
    expect(harness.statuses.get("tea-gate-bypass")).toBeUndefined();

    // 5. Blocked bash does NOT mark mutation, while executed failing mutating bash (isError: true) triggers before_settle
    await harness.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "x", systemPrompt: "BASE", systemPromptOptions: { cwd: repo, contextFiles: [], skills: [] } } as unknown as BeforeAgentStartEvent,
      ctxNonUi,
    );
    // Blocked tool call (git-blocked) -> tool_result must NOT trigger before_settle
    const blockedCall = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "git-blocked", toolName: "bash", input: { command: 'git commit -m "blocked"' } } as ToolCallEvent,
      ctxNonUi,
    );
    expect(blockedCall.some((r) => (r as { block?: boolean } | undefined)?.block === true)).toBe(true);
    await harness.emit(
      "tool_result",
      { type: "tool_result", toolCallId: "git-blocked", toolName: "bash", input: { command: "touch ignored.txt" }, isError: true } as unknown as ToolResultEvent,
      ctxNonUi,
    );
    const settleAfterBlocked = await harness.emit("agent_before_settle", { type: "agent_before_settle", outcome: "completed", entries: [] } as unknown as AgentBeforeSettleEvent, ctxNonUi);
    expect(settleAfterBlocked.every((r) => r === undefined)).toBe(true);

    // Unblocked failing mutating bash -> MUST trigger before_settle gate
    await harness.emit(
      "tool_result",
      { type: "tool_result", toolCallId: "bash-fail-1", toolName: "bash", input: { command: "touch dirty.txt && exit 1" }, isError: true } as unknown as ToolResultEvent,
      ctxNonUi,
    );
    const settleAfterFailingBash = await harness.emit(
      "agent_before_settle",
      { type: "agent_before_settle", outcome: "completed", entries: [] } as unknown as AgentBeforeSettleEvent,
      ctxNonUi,
    );
    expect(settleAfterFailingBash.some((r) => (r as { continue?: boolean } | undefined)?.continue === true)).toBe(true);
  });

  it("registers /effort for main session thinking level with picker, completions, validation, and footer redraw", async () => {
    const teaHome = makeTempDir("tea-sc-effort-home-");
    const repo = makeTempDir("tea-sc-effort-repo-");
    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });

    const modelWithXhigh = {
      provider: "test-prov",
      id: "reasoning-pro",
      reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh" },
    };
    const ctxUi = harness.makeCtx(repo, { hasUI: true, model: modelWithXhigh, selectResult: "low" });
    await harness.emit("session_start", { type: "session_start" }, ctxUi);

    // Completions reflect active model capabilities (xhigh included, max omitted)
    const effortCmd = harness.commands.get("effort");
    const completions = effortCmd?.getArgumentCompletions?.("") ?? [];
    expect(completions.map((c) => c.value)).toContain("xhigh");
    expect(completions.map((c) => c.value)).not.toContain("max");

    // Direct set succeeds and updates thinking level
    await harness.runCommand("effort", "xhigh", ctxUi);
    expect(harness.getThinkingLevel()).toBe("xhigh");
    expect(harness.notifications.at(-1)).toEqual({ message: "Main session effort: xhigh", level: "info" });

    // Unsupported level for current model fails with clear warning
    await harness.runCommand("effort", "max", ctxUi);
    expect(harness.getThinkingLevel()).toBe("xhigh");
    expect(harness.notifications.at(-1)?.level).toBe("warning");
    expect(harness.notifications.at(-1)?.message).toContain("not supported by the current model");

    // Unknown level fails with clear warning
    await harness.runCommand("effort", "turbo", ctxUi);
    expect(harness.notifications.at(-1)?.level).toBe("warning");
    expect(harness.notifications.at(-1)?.message).toContain('Unknown effort level "turbo"');

    // Interactive picker applies selected level and cancel is a no-op
    await harness.runCommand("effort", "", ctxUi);
    expect(harness.getThinkingLevel()).toBe("low");
    const ctxCancel = harness.makeCtx(repo, { hasUI: true, model: modelWithXhigh, selectResult: undefined });
    await harness.runCommand("effort", "", ctxCancel);
    expect(harness.getThinkingLevel()).toBe("low");

    // Status and help report cleanly; non-reasoning model restricts available levels to off
    const ctxNoReason = harness.makeCtx(repo, { hasUI: false, model: { provider: "p", id: "fast", reasoning: false } });
    await harness.emit("model_select", { type: "model_select", model: ctxNoReason.model }, ctxNoReason);
    const noReasonCompletions = effortCmd?.getArgumentCompletions?.("") ?? [];
    expect(noReasonCompletions.map((c) => c.value)).toEqual(["off", "status", "help"]);
    await harness.runCommand("effort", "status", ctxNoReason);
    expect(harness.notifications.at(-1)?.message).toContain("available: off");

    // Footer immediately triggers redraw on thinking_level_select
    let renderRequests = 0;
    const footerFactory = harness.footerFactories.at(-1) as (
      tui: { requestRender(): void },
      theme: Record<string, (k: string, s: string) => string>,
      footerData: {
        getGitBranch(): string | null;
        getExtensionStatuses(): ReadonlyMap<string, string>;
        getAvailableProviderCount(): number;
        onBranchChange(cb: () => void): () => void;
      },
    ) => { dispose?(): void };
    footerFactory(
      { requestRender: () => { renderRequests += 1; } },
      { fg: (_c, s) => s, bold: (s) => s, dim: (s) => s },
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map(),
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      },
    );
    await harness.emit("thinking_level_select", { type: "thinking_level_select", level: "medium", previousLevel: "low" }, ctxUi);
    expect(renderRequests).toBe(1);

    // session_shutdown records Tea resume hint only when session file exists on disk, and removes stale hint otherwise
    const hintDir = makeTempDir("tea-sc-resume-hint-");
    const hintFile = join(hintDir, "resume.json");
    const sessionDir = join(hintDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, "sess-123.jsonl");
    writeFileSync(sessionFile, '{"type":"session"}\n', "utf8");

    const hintHarness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome, TEA_RESUME_HINT_FILE: hintFile });
    const ctxPersisted = hintHarness.makeCtx(repo);
    Object.assign(ctxPersisted.sessionManager, {
      getSessionId: () => "sess-123",
      getSessionDir: () => sessionDir,
      getSessionFile: () => sessionFile,
      getCustomSessionDir: () => undefined,
    });
    await hintHarness.emit("session_shutdown", { type: "session_shutdown" }, ctxPersisted);
    expect(JSON.parse(readFileSync(hintFile, "utf8"))).toEqual({ sessionTarget: "sess-123" });

    // Unpersisted session clears stale hint file
    const ctxUnpersisted = hintHarness.makeCtx(repo);
    Object.assign(ctxUnpersisted.sessionManager, {
      getSessionId: () => "sess-empty",
      getSessionDir: () => sessionDir,
      getSessionFile: () => undefined,
    });
    await hintHarness.emit("session_shutdown", { type: "session_shutdown" }, ctxUnpersisted);
    expect(existsSync(hintFile)).toBe(false);
  });

  it("renders minimal grouped bullet tool timeline & compact thinking by default while delegating full output on expand or /tools verbose", async () => {
    const teaHome = makeTempDir("tea-sc-tools-home-");
    const repo = makeTempDir("tea-sc-tools-repo-");
    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctx = harness.makeCtx(repo);

    expect(countDiffLineStats("  1 a\n- 2 old\n+ 2 new1\n+ 3 new2")).toEqual({ added: 2, removed: 1 });
    expect(
      formatCompactThinkingLine("Target testing paths require coverage for extension hooks managing prompt editor lifecycles.", {
        isStreaming: false,
        durationMs: 104_000,
        availableWidth: 64,
      }),
    ).toMatch(/^○ Thought for 1m 44s \(Target testing paths.+\.\.\.\)$/);

    // 4-state dot palette & tense transitions: thinking (○), running (○ <-> yellow ●, Running), success (green ●, Ran), error (red ●, failed)
    const dotTheme = {
      fg: (c: string, s: string) => `<${c}>${s}</${c}>`,
      bold: (s: string) => s,
    };
    const runningNode = {
      id: "r1",
      toolName: "bash",
      category: "run" as const,
      epoch: 0,
      label: "pnpm test",
      isPartial: true,
      isError: false,
      expanded: false,
      groupId: 1,
    };
    expect(formatGroupedToolBulletLine([runningNode], 80, 1, dotTheme, { runningFilled: false })).toContain("<dim>○</dim> <toolTitle>Running</toolTitle>");
    expect(formatGroupedToolBulletLine([runningNode], 80, 1, dotTheme, { runningFilled: true })).toContain("<warning>●</warning> <toolTitle>Running</toolTitle>");
    expect(formatGroupedToolBulletLine([{ ...runningNode, isPartial: false }], 80, 1, dotTheme)).toContain("<success>●</success> <toolTitle>Ran</toolTitle>");
    expect(formatGroupedToolBulletLine([{ ...runningNode, isPartial: false, isError: true }], 80, 1, dotTheme)).toContain("<error>●</error> <toolTitle>Ran</toolTitle>");

    expect(harness.toolRenderers).toHaveLength(1);
    const resolver = harness.toolRenderers[0]!;
    const ansiTheme = {
      fg: (c: string, s: string) =>
        c === "success" ? `\x1b[32m${s}\x1b[0m` : c === "error" ? `\x1b[31m${s}\x1b[0m` : c === "warning" ? `\x1b[33m${s}\x1b[0m` : s,
      bg: (_c: string, s: string) => `[BG:${s}]`,
      bold: (s: string) => s,
    };
    let baseCallCount = 0;
    let baseResultCount = 0;
    const baseMock = {
      renderCall: () => {
        baseCallCount += 1;
        return { render: () => ["BASE_CALL"], invalidate() {} };
      },
      renderResult: () => {
        baseResultCount += 1;
        return { render: () => ["BASE_RESULT"], invalidate() {} };
      },
    };

    // Subagent tools and custom third-party renderers pass through untouched; read is now bullet-compacted
    expect(resolver("subagent", () => baseMock)).toBe(baseMock);
    expect(resolver("parallel_readonly_subagents", () => baseMock)).toBe(baseMock);
    expect(resolver("custom_ext_tool", () => baseMock)).toBe(baseMock);

    const readWrapped = resolver("read", () => baseMock) as {
      renderShell?: string;
      renderCall: (a: unknown, t: unknown, c: unknown) => { render(w: number): string[] };
      renderResult: (r: unknown, o: unknown, t: unknown, c: unknown) => { render(w: number): string[] };
    };
    expect(readWrapped.renderShell).toBe("self");

    // Explored 1 file (settings-defaults.js) without background slab
    const read1 = readWrapped.renderCall({ path: "src/settings-defaults.js" }, ansiTheme, {
      toolCallId: "read-1",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    const read1Line = read1.render(80)[0] ?? "";
    expect(stripAnsi(read1Line)).toBe(" ● Explored 1 file (settings-defaults.js) (ctrl+o to expand)");
    expect(read1Line).not.toContain("[BG:");
    expect(baseCallCount).toBe(0);

    // Consecutive edit/write calls group cleanly into "Edited 3 files (...)" and hide earlier members
    const editWrapped = resolver("edit", () => baseMock) as typeof readWrapped;
    const writeWrapped = resolver("write", () => baseMock) as typeof readWrapped;
    const e1 = writeWrapped.renderCall({ path: "src/extensions/prompt-editor-ext.ts", content: "x" }, ansiTheme, {
      toolCallId: "edit-1",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    const e2 = editWrapped.renderCall({ path: "src/extensions/index.ts" }, ansiTheme, {
      toolCallId: "edit-2",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    const e3 = editWrapped.renderCall({ path: "tests/self-check/extensions-self-check.test.ts" }, ansiTheme, {
      toolCallId: "edit-3",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    expect(read1.render(100)).toEqual([]);
    expect(e1.render(100)).toEqual([]);
    expect(e2.render(100)).toEqual([]);
    expect(e3.render(120).map((l) => stripAnsi(l))).toEqual([
      " ● Explored 1 file (settings-defaults.js)",
      " ● Edited 3 files (prompt-editor-ext.ts, index.ts, extensions-self-check.test.ts) (ctrl+o to expand)",
    ]);

    // Consecutive bash commands with shared prefix collapse to "×N"; diverse commands show "+N · <latest>"
    const bashWrapped = resolver("bash", () => baseMock) as typeof readWrapped;
    const b1 = bashWrapped.renderCall({ command: "node -e ' const fs = require(\"fs\"); console.log(1); '" }, ansiTheme, {
      toolCallId: "bash-1",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    const b2 = bashWrapped.renderCall({ command: "node -e ' const fs = require(\"fs\"); console.log(2); '" }, ansiTheme, {
      toolCallId: "bash-2",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    expect(e3.render(90)).toEqual([]);
    expect(b1.render(90)).toEqual([]);
    expect(stripAnsi(b2.render(90).at(-1) ?? "")).toMatch(/^ ● Ran 2 commands \(node -e ' const fs =.*\.\.\. ×2\) \(ctrl\+o to expand\)$/);

    // Diverse bash commands show "<latest>, +N" (consistent with file list "+N" suffix)
    const bDiv = bashWrapped.renderCall({ command: 'grep -rn "setEditorComponent" src/' }, ansiTheme, {
      toolCallId: "bash-div",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    expect(stripAnsi(bDiv.render(98).at(-1) ?? "")).toBe(
      ' ● Ran 3 commands (grep -rn "setEditorComponent" src/, +2) (ctrl+o to expand)',
    );

    // Failed bash splits out of the prior success group as a clean 1-line failed bullet
    const b3State: Record<string, unknown> = {};
    const b3Call = bashWrapped.renderCall({ command: "pnpm build && pnpm run typecheck && pnpm test && pnpm run self-check" }, ansiTheme, {
      toolCallId: "bash-3",
      state: b3State,
      cwd: repo,
      argsComplete: true,
      isPartial: true,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    bashWrapped.renderResult(
      { content: [{ type: "text", text: "error" }] },
      { expanded: false, isPartial: false },
      ansiTheme,
      { toolCallId: "bash-3", state: b3State, cwd: repo, argsComplete: true, isPartial: false, expanded: false, isError: true, outputPad: 1 },
    );
    // Epoch leader renders all 4 tightly stacked flat group bullets (no inline error dump when collapsed)
    expect(bDiv.render(90)).toEqual([]);
    const stackedLines = b3Call.render(90);
    expect(stackedLines).toHaveLength(4);
    expect(stripAnsi(stackedLines[2] ?? "")).toContain("Ran 3 commands");
    const failedNarrowLines = b3Call.render(56);
    const failedNarrow = failedNarrowLines[3] ?? "";
    expect(failedNarrow).toContain("\x1b[31m●\x1b[0m");
    expect(failedNarrow).toContain("\x1b[31mfailed\x1b[0m");
    expect(stripAnsi(failedNarrow)).toContain("failed (ctrl+o to expand)");
    expect(measureVisibleWidth(failedNarrow)).toBeLessThanOrEqual(56);

    // Width invariance across 48 / 60 / 80 / 110 cols and secret redaction
    const fakeSecret = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const secretBash = bashWrapped.renderCall({ command: `curl -H "Authorization: Bearer ${fakeSecret}" https://example.com` }, ansiTheme, {
      toolCallId: "bash-secret",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    for (const width of [48, 60, 80, 110]) {
      for (const line of [...e3.render(width), ...b3Call.render(width), ...secretBash.render(width)]) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
        expect(stripAnsi(line)).not.toContain(fakeSecret);
      }
    }

    // Expanded thinking markdown transformer preserves full thinking text with a collapsible header and blockquote rail
    const thinkingReg = harness.markdownTransformers.find((t) => t.messageTypes?.includes("assistant-thinking"));
    expect(thinkingReg).toBeDefined();
    const expandedThinking = thinkingReg!.transformer("First line of thought.\n\nSecond line of thought.", {
      messageType: "assistant-thinking",
      isStreaming: false,
      availableWidth: 72,
    });
    expect(expandedThinking).toBe("> **▾ Thought** · _click to collapse_\n>\n> First line of thought.\n>\n> Second line of thought.");

    // Expanded (Ctrl+O) renders Tea's 4-side tech-blog code-block card with diff and [copy]
    const editExpandedState: Record<string, unknown> = {};
    const editExpandedCall = editWrapped.renderCall({ path: "src/foo.ts" }, ansiTheme, {
      toolCallId: "edit-expanded",
      state: editExpandedState,
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: true,
      isError: false,
      outputPad: 1,
    });
    const editExpandedResult = editWrapped.renderResult(
      { content: [{ type: "text", text: "ok" }], details: { diff: "@@ -1 +1 @@\n-old\n+new" } },
      { expanded: true, isPartial: false },
      ansiTheme,
      {
        toolCallId: "edit-expanded",
        args: { path: "src/foo.ts" },
        state: editExpandedState,
        cwd: repo,
        argsComplete: true,
        isPartial: false,
        expanded: true,
        isError: false,
        outputPad: 1,
      },
    );
    const expandedCardText = [...editExpandedCall.render(76), ...editExpandedResult.render(76)].map(stripAnsi).join("\n");
    expect(expandedCardText).toContain("╭─ edit · src/foo.ts");
    expect(expandedCardText).toContain("├─ diff · 3 lines");
    expect(expandedCardText).toContain("[copy]");
    expect(expandedCardText).toContain("+new");
    expect(expandedCardText).toContain("╰─");

    // /tools verbose (alias for expanded) enables code-block cards while keeping blockquote thinking; persists across reload
    await harness.runCommand("tools", "verbose", ctx);
    expect(
      thinkingReg!.transformer("Raw\n\nthinking", { messageType: "assistant-thinking", isStreaming: false, availableWidth: 72 }),
    ).toBe("> **▾ Thought** · _click to collapse_\n>\n> Raw\n>\n> thinking");
    const editVerboseCall = editWrapped.renderCall({ path: "src/foo.ts" }, ansiTheme, {
      toolCallId: "edit-verbose",
      state: {},
      cwd: repo,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    });
    expect(stripAnsi(editVerboseCall.render(76)[0]!)).toContain("╭─ edit · src/foo.ts");

    const reloadedHarness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    reloadedHarness.entries.push(...harness.entries);
    await reloadedHarness.emit("session_start", { type: "session_start" }, reloadedHarness.makeCtx(repo));
    await reloadedHarness.runCommand("tools", "status", reloadedHarness.makeCtx(repo));
    expect(reloadedHarness.notifications.at(-1)?.message).toContain("expanded");

    // /tools default expanded persists display.tools to tea.local.json and applies to fresh sessions with no branch entry
    await harness.runCommand("tools", "default expanded", ctx);
    const freshHarness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    await freshHarness.emit("session_start", { type: "session_start" }, freshHarness.makeCtx(repo));
    await freshHarness.runCommand("tools", "status", freshHarness.makeCtx(repo));
    expect(freshHarness.notifications.at(-1)?.message).toContain("Tool display: expanded");
    expect(freshHarness.notifications.at(-1)?.message).toContain("defaults: tools=expanded");
  });

  it("updates working status dynamically across thinking, tool execution, concurrent tools, response drafting, and reset", async () => {
    const teaHome = makeTempDir("tea-sc-working-home-");
    const repo = makeTempDir("tea-sc-working-repo-");
    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctxUi = harness.makeCtx(repo, { hasUI: true });

    const fakeToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    expect(formatToolWorkingLabel("read", { path: "src/core/tui-footer.ts" })).toBe("Reading tui-footer.ts");
    expect(formatToolWorkingLabel("edit", { path: "src/cli/main.ts" })).toBe("Editing main.ts");
    expect(formatToolWorkingLabel("subagent", { agent: "code-review" })).toBe("Waiting on subagent");
    expect(formatToolWorkingLabel("parallel_readonly_subagents", { tasks: [{}] })).toBe("Waiting on subagent");
    expect(formatToolWorkingLabel("parallel_readonly_subagents", { tasks: [{}, {}, {}] })).toBe("Waiting on 3 subagents");
    expect(formatToolWorkingLabel("parallel_readonly_subagents", {})).toBe("Waiting on subagents");
    expect(formatToolWorkingLabel("todo_write", { tasks: [] })).toBe("Updating todo");
    expect(formatToolWorkingLabel("ask_user", { questions: [] })).toBe("Waiting for input");
    expect(formatToolWorkingLabel("html_view", { title: "Demo" })).toBe("Waiting on HTML view");
    expect(formatToolWorkingLabel("advisor", { question: "Check" })).toBe("Consulting advisor");
    expect(formatToolWorkingLabel("background_task", { action: "start" })).toBe("Starting background task");
    expect(formatToolWorkingLabel("background_task", { action: "stop" })).toBe("Stopping background task");
    expect(formatToolWorkingLabel("background_task", { action: "logs" })).toBe("Reading task logs");
    expect(formatToolWorkingLabel("background_task", { action: "list" })).toBe("Listing background tasks");
    expect(formatToolWorkingLabel("background_task", { action: "constructor" })).toBe("Managing background task");
    expect(formatToolWorkingLabel("plan_submit", { summary: "Done" })).toBe("Submitting plan");
    expect(formatToolWorkingLabel("workflow_draft", { action: "validate" })).toBe("Validating workflow");
    expect(formatToolWorkingLabel("workflow_draft", { action: "save" })).toBe("Saving workflow");
    expect(formatToolWorkingLabel("workflow_step", { action: "start" })).toBe("Starting workflow");
    expect(formatToolWorkingLabel("workflow_step", { action: "dispatch_delegated" })).toBe("Waiting on workflow agent");
    expect(formatToolWorkingLabel("workflow_step", { action: "toString" })).toBe("Running workflow step");
    expect(formatToolWorkingLabel("read_referenced_session", { action: "outline" })).toBe("Reading referenced session");
    expect(formatToolWorkingLabel("bash", { command: `curl -H "Authorization: ${fakeToken}"` })).not.toContain(fakeToken);

    expect(formatWorkingStatusMessage({ phase: "starting", activeToolLabels: [], elapsedMs: 0 })).toBe("Brewing");
    expect(formatWorkingStatusMessage({ phase: "starting", activeToolLabels: [], elapsedMs: 4200 })).toBe("Steeping · 4s");
    expect(formatWorkingStatusMessage({ phase: "thinking", activeToolLabels: [], elapsedMs: 5500 })).toBe("Steeping · 5s");
    expect(formatWorkingStatusMessage({ phase: "tool", activeToolLabels: ["Reading a.ts", "Searching /foo/"], elapsedMs: 3000 })).toBe(
      "Searching /foo/ (+1) · 3s",
    );

    await harness.emit("agent_start", { type: "agent_start" }, ctxUi);
    expect(harness.workingMessages.at(-1)).toBe("Brewing");

    await harness.emit("message_update", { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "..." } }, ctxUi);
    expect(harness.workingMessages.at(-1)).toContain("Thinking");

    await harness.emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "src/a.ts" } }, ctxUi);
    expect(harness.workingMessages.at(-1)).toContain("Reading a.ts");

    await harness.emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: {}, isError: false }, ctxUi);
    expect(harness.workingMessages.at(-1)).toContain("Analyzing results");

    await harness.emit("message_update", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Done" } }, ctxUi);
    expect(harness.workingMessages.at(-1)).toContain("Drafting response");

    await harness.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done" }],
          usage: { input: 600, output: 180, reasoning: 50, cacheRead: 2400, cacheWrite: 300, cost: { total: 0.008 } },
        },
      },
      ctxUi,
    );

    await harness.emit("agent_end", { type: "agent_end", messages: [] }, ctxUi);
    expect(harness.workingMessages.at(-1)).toBeUndefined();

    // Records non-context tea-turn-timing custom entry and renders a 2-line turn telemetry summary
    const timingEntries = harness.entries.filter((e) => e.customType === TURN_TIMING_ENTRY_TYPE);
    expect(timingEntries).toHaveLength(1);
    const recorded = timingEntries[0]?.data as {
      durationMs: number;
      ttftMs?: number;
      finishedAt?: number;
      steps: number;
      toolCalls: number;
      outcome: string;
      usage?: { input: number; output: number; reasoning?: number; cacheRead: number; cacheWrite: number; cost?: number };
    };
    expect(recorded.durationMs).toBeGreaterThanOrEqual(0);
    expect(recorded.ttftMs).toBeGreaterThanOrEqual(0);
    expect(recorded.finishedAt).toBeTypeOf("number");
    expect(recorded.toolCalls).toBe(1);
    expect(recorded.outcome).toBe("completed");
    expect(recorded.usage).toEqual({ input: 600, output: 180, reasoning: 50, cacheRead: 2400, cacheWrite: 300, cost: 0.008 });

    const plainTheme = { fg: (_c: string, s: string) => s };
    const renderer = harness.entryRenderers.get(TURN_TIMING_ENTRY_TYPE);
    expect(renderer).toBeTypeOf("function");
    // Default (compact) renders minimal 1-line turn timing
    const timingComponent = renderer?.(timingEntries[0], { expanded: false }, plainTheme);
    const minimalLines = timingComponent?.render(96) ?? [];
    expect(minimalLines).toHaveLength(1);
    expect(minimalLines[0]).toContain("1 tool");
    expect(minimalLines[0]).not.toContain("TTFT");
    // Switching /footer detailed dynamically re-renders the EXISTING timing component to 2-line detailed telemetry
    await harness.runCommand("footer", "detailed", ctxUi);
    const detailedLines = timingComponent?.render(96) ?? [];
    expect(detailedLines).toHaveLength(2);
    expect(detailedLines[0]).toMatch(/^ ╌ \d{2}:\d{2}:\d{2} · /);
    expect(detailedLines[0]).toContain("TTFT");
    expect(detailedLines[0]).toContain("1 tool");
    expect(detailedLines[1]).toContain("in 3.3k");
    expect(detailedLines[1]).toContain("out 180 (think 50)");
    expect(detailedLines[1]).toContain("cache R 2.4k / W 300 (73%)");
    expect(detailedLines[1]).toContain("$0.0080");
    // Switching back to /footer compact reverts the existing timing component back to 1-line minimal
    await harness.runCommand("footer", "compact", ctxUi);
    const revertedMinimal = timingComponent?.render(96) ?? [];
    expect(revertedMinimal).toHaveLength(1);
    expect(revertedMinimal[0]).toContain("73% cached");
    // Left-clicking the minimal turn timing line toggles it open to full 2-line telemetry
    const clickRes = (timingComponent as { handleMouse?: (ev: unknown) => { handled?: boolean; render?: boolean } | undefined })?.handleMouse?.({
      type: "click",
      button: "left",
      x: 4,
      y: 0,
    });
    expect(clickRes?.handled).toBe(true);
    expect(timingComponent?.render(96)).toHaveLength(2);
    // Clicking again collapses back to 1 line
    (timingComponent as { handleMouse?: (ev: unknown) => unknown })?.handleMouse?.({
      type: "click",
      button: "left",
      x: 4,
      y: 0,
    });
    expect(timingComponent?.render(96)).toHaveLength(1);
    // Expanded entry renders full 2-line telemetry even in compact mode
    const renderedComponent = renderer?.(timingEntries[0], { expanded: true }, plainTheme);
    const renderedLines = renderedComponent?.render(96) ?? [];
    expect(renderedLines).toHaveLength(2);
    expect(renderer?.({ type: "custom", customType: TURN_TIMING_ENTRY_TYPE, data: null }, { expanded: false }, plainTheme)).toBeUndefined();

    // Cached detailed-mode reader: O(1) getEntryCount hit across multi-turn components, leafId branch-switch, sessionId switch, partial mock, and undefined sessionManager
    let branchScans = 0;
    let activeLeaf: string | null = "l-1";
    let activeSession = "s-1";
    let branchData: unknown[] = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "detailed" } }];
    let totalEntriesCount = 1;
    const richCtx = {
      ...ctxUi,
      sessionManager: {
        getSessionId: () => activeSession,
        getLeafId: () => activeLeaf,
        getEntryCount: () => totalEntriesCount,
        getBranch: () => {
          branchScans += 1;
          return branchData;
        },
        getEntries: () => branchData,
      },
    } as unknown as ExtensionContext;
    await harness.emit("session_start", { type: "session_start", reason: "startup" }, richCtx);
    branchScans = 0; // Reset after other extensions' session_start handlers ran
    const compA = renderer?.(timingEntries[0], { expanded: false }, plainTheme)!;
    const compB = renderer?.(timingEntries[0], { expanded: false }, plainTheme)!;
    expect(compA.render(96)).toHaveLength(2);
    expect(compB.render(96)).toHaveLength(2);
    // Both components share the cached detailed mode on the same (sessionId, leafId, entryCount) -> only 1 branch scan
    expect(branchScans).toBe(1);

    // leafId-only branch switch (same sessionId & entryCount) invalidates cache and flips to compact (1 line)
    activeLeaf = "l-2";
    branchData = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "compact" } }];
    expect(compA.render(96)).toHaveLength(1);
    expect(compB.render(96)).toHaveLength(1);
    expect(branchScans).toBe(2);

    // sessionId switch (same leafId & entryCount) invalidates cache
    activeSession = "s-2";
    branchData = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "detailed" } }];
    expect(compA.render(96)).toHaveLength(2);
    expect(branchScans).toBe(3);

    // entryCount-only change (same sessionId & leafId) invalidates cache
    totalEntriesCount = 2;
    branchData = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "compact" } }];
    expect(compA.render(96)).toHaveLength(1);
    expect(branchScans).toBe(4);

    // Partial mock without getLeafId/getEntries and undefined sessionManager (isolated working-status extension)
    const isolatedHandlers = new Map<string, Array<(ev: unknown, c: ExtensionContext) => void>>();
    let isolatedRenderer: ((entry: unknown, opts: unknown, theme: unknown) => { render(w: number): string[] } | undefined) | undefined;
    registerWorkingStatusExtension({
      on: (event: string, fn: (ev: unknown, c: ExtensionContext) => void) => {
        const list = isolatedHandlers.get(event) ?? [];
        list.push(fn);
        isolatedHandlers.set(event, list);
      },
      registerEntryRenderer: (_type: string, fn: typeof isolatedRenderer) => { isolatedRenderer = fn; },
      appendEntry: () => {},
    } as unknown as ExtensionAPI);
    const emitIsolated = (event: string, c: ExtensionContext) => {
      for (const fn of isolatedHandlers.get(event) ?? []) fn({ type: event }, c);
    };
    let partialBranch: unknown[] = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "compact" } }];
    const partialCtx = { ...ctxUi, sessionManager: { getBranch: () => partialBranch } } as unknown as ExtensionContext;
    emitIsolated("session_start", partialCtx);
    const isoComp = isolatedRenderer?.(timingEntries[0], { expanded: false }, plainTheme)!;
    expect(isoComp.render(96)).toHaveLength(1);
    partialBranch = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "detailed" } }];
    expect(isoComp.render(96)).toHaveLength(2);

    // Missing sessionManager (e.g. RPC/headless partial ctx) returns minimal safely without TypeError
    const noSmCtx = { ...ctxUi, sessionManager: undefined } as unknown as ExtensionContext;
    emitIsolated("session_tree", noSmCtx);
    expect(isoComp.render(96)).toHaveLength(1);

    // Formatting covers ms / s / min / hr, outcomes, and narrow-width bounds
    expect(formatTurnDuration(420)).toBe("420ms");
    expect(formatTurnDuration(18_400)).toBe("18.4s");
    expect(formatTurnDuration(74_000)).toBe("1m 14s");
    expect(formatTurnDuration(3_725_000)).toBe("1h 02m 05s");
    expect(formatTurnTimingLines({ durationMs: 2_400, steps: 1, toolCalls: 0, outcome: "completed" }, 80, plainTheme)).toEqual([" ╌ 2.4s"]);
    expect(formatTurnTimingLines({ durationMs: 18_400, steps: 3, toolCalls: 4, outcome: "completed" }, 80, plainTheme)).toEqual([
      " ╌ 18.4s · 3 steps · 4 tools",
    ]);
    expect(formatTurnTimingLines({ durationMs: 6_200, steps: 2, toolCalls: 1, outcome: "aborted" }, 80, plainTheme)).toEqual([
      " ╌ Interrupted 6.2s · 2 steps · 1 tool",
    ]);
    expect(formatTurnTimingLines({ durationMs: 1_300, steps: 1, toolCalls: 0, outcome: "error" }, 80, plainTheme)).toEqual([
      " ╌ Failed 1.3s",
    ]);
    const narrowTiming = formatTurnTimingLine({ durationMs: 18_400, steps: 3, toolCalls: 4, outcome: "completed" }, 22, plainTheme);
    expect(measureVisibleWidth(narrowTiming)).toBeLessThanOrEqual(22);

    // Records aborted outcome and counts multi-step turns; skips recording when hasUI is false
    await harness.emit("agent_start", { type: "agent_start" }, ctxUi);
    await harness.emit("turn_end", { type: "turn_end", turnIndex: 0 }, ctxUi);
    await harness.emit("turn_end", { type: "turn_end", turnIndex: 1 }, ctxUi);
    await harness.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] }, ctxUi);
    const abortedRecord = harness.entries.filter((e) => e.customType === TURN_TIMING_ENTRY_TYPE).at(-1)?.data as {
      steps: number;
      outcome: string;
    };
    expect(abortedRecord).toMatchObject({ steps: 2, outcome: "aborted" });

    const ctxHeadless = harness.makeCtx(repo, { hasUI: false });
    const countBeforeHeadless = harness.entries.filter((e) => e.customType === TURN_TIMING_ENTRY_TYPE).length;
    await harness.emit("agent_start", { type: "agent_start" }, ctxHeadless);
    await harness.emit("agent_end", { type: "agent_end", messages: [] }, ctxHeadless);
    expect(harness.entries.filter((e) => e.customType === TURN_TIMING_ENTRY_TYPE)).toHaveLength(countBeforeHeadless);
  });

  it("installs minimal TEA block wordmark startup header on UI session_start and respects narrow width bounds", async () => {
    const teaHome = makeTempDir("tea-sc-header-home-");
    const repo = makeTempDir("tea-sc-header-repo-");
    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctxUi = harness.makeCtx(repo, { hasUI: true });

    await harness.emit("session_start", { type: "session_start" }, ctxUi);
    expect(harness.headerFactories.length).toBeGreaterThanOrEqual(1);
    const factory = harness.headerFactories.at(-1) as (
      tui: { requestRender(): void },
      theme: { fg: (c: string, s: string) => string; bold: (s: string) => string },
    ) => { render(width: number): string[]; dispose?(): void };

    const plainTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
    const comp = factory({ requestRender: () => {} }, plainTheme);
    try {
      const wideLines = comp.render(90);
      expect(wideLines).toHaveLength(2);
      expect(wideLines[0]).toContain("▀█▀ █▀▀ ▄▀█");
      expect(wideLines[1]).toContain("█  ██▄ █▀█");
      expect(wideLines.join("\n")).not.toContain("/effort");
      expect(wideLines.join("\n")).not.toContain("/goal");

      const narrowLines = comp.render(44);
      expect(narrowLines).toHaveLength(1);
      expect(narrowLines[0]).toContain("tea v");
      expect(narrowLines.join("\n")).not.toContain("▀█▀");
      expect(narrowLines.join("\n")).not.toContain("/effort");
      for (const w of [36, 44, 52, 80, 110]) {
        const rendered = renderTeaStartupHeaderLines(
          { version: "0.2.0", cwd: "/Users/dev/project", homeDir: "/Users/dev", agentCount: 6, enabledGateCount: 1, frameIndex: 2 },
          w,
          plainTheme,
        );
        for (const line of rendered) {
          expect(measureVisibleWidth(line)).toBeLessThanOrEqual(w);
          expect(stripAnsi(line)).not.toContain("—");
        }
      }
    } finally {
      comp.dispose?.();
    }
  });

  it("counts agents mounted via mounts.packs in startup header and only shortens cwd on exact homeDir boundary", async () => {
    const fakeHome = makeTempDir("tea-sc-header-pack-home-");
    const teaHome = join(fakeHome, ".tea");
    const repo = makeTempDir("tea-sc-header-pack-repo-");
    const packAgentsDir = join(fakeHome, "starter-pack", "agents");
    mkdirSync(teaHome, { recursive: true });
    mkdirSync(packAgentsDir, { recursive: true });
    writeFileSync(
      join(packAgentsDir, "reviewer.md"),
      "---\nname: reviewer\ndescription: Pack reviewer\n---\nReview code carefully.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ mounts: { packs: ["~/starter-pack"] } }, null, 2),
      "utf8",
    );

    const harness = createMockExtensionHarness({ ...process.env, HOME: fakeHome, TEA_HOME: teaHome });
    const ctxUi = harness.makeCtx(repo, { hasUI: true });
    await harness.emit("session_start", { type: "session_start" }, ctxUi);

    const factory = harness.headerFactories.at(-1) as (
      tui: { requestRender(): void },
      theme: { fg: (c: string, s: string) => string; bold: (s: string) => string },
    ) => { render(width: number): string[]; dispose?(): void };
    const plainTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
    const comp = factory({ requestRender: () => {} }, plainTheme);
    try {
      const renderedPack = comp.render(120).map(stripAnsi).join("\n");
      expect(renderedPack).toContain("2 agents");
    } finally {
      comp.dispose?.();
    }

    const exactHome = renderTeaStartupHeaderLines(
      { version: "0.3.0", cwd: "/Users/dev", homeDir: "/Users/dev", agentCount: 0, enabledGateCount: 0, frameIndex: 0 },
      120,
      plainTheme,
    )[1];
    expect(exactHome).toContain("~");
    expect(exactHome).not.toContain("/Users/dev");

    const nestedHome = renderTeaStartupHeaderLines(
      { version: "0.3.0", cwd: "/Users/dev/project", homeDir: "/Users/dev/", agentCount: 0, enabledGateCount: 0, frameIndex: 0 },
      120,
      plainTheme,
    )[1];
    expect(nestedHome).toContain("~/project");
    expect(nestedHome).not.toContain("~//project");

    const siblingPrefix = renderTeaStartupHeaderLines(
      { version: "0.3.0", cwd: "/Users/dev-extra/project", homeDir: "/Users/dev", agentCount: 0, enabledGateCount: 0, frameIndex: 0 },
      120,
      plainTheme,
    )[1];
    expect(siblingPrefix).toContain("/Users/dev-extra/project");
    expect(siblingPrefix).not.toContain("~-extra");

    const posixRootHome = renderTeaStartupHeaderLines(
      { version: "0.3.0", cwd: "/workspace/repo", homeDir: "/", agentCount: 0, enabledGateCount: 0, frameIndex: 0 },
      120,
      plainTheme,
    )[1];
    expect(posixRootHome).toContain("/workspace/repo");
    expect(posixRootHome).not.toContain("~/");

    const winRootHome = renderTeaStartupHeaderLines(
      { version: "0.3.0", cwd: "C:\\repo", homeDir: "C:\\\\", agentCount: 0, enabledGateCount: 0, frameIndex: 0 },
      120,
      plainTheme,
    )[1];
    expect(winRootHome).toContain("C:\\repo");
    expect(winRootHome).not.toContain("~\\");
  });

  it("registers /clear as an alias for /new with cancellation and argument validation", async () => {
    const teaHome = makeTempDir("tea-sc-clear-home-");
    const repo = makeTempDir("tea-sc-clear-repo-");
    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });

    let newSessionCalls = 0;
    let staleOldCtx = false;
    const ctxOk = harness.makeCtx(repo, {
      hasUI: true,
      newSession: async (options) => {
        newSessionCalls += 1;
        staleOldCtx = true;
        const freshCtx = harness.makeCtx(repo, { hasUI: true });
        await options?.withSession?.(freshCtx);
        return { cancelled: false };
      },
    });
    const origNotify = ctxOk.ui.notify;
    ctxOk.ui.notify = (message: string, level?: "info" | "warning" | "error") => {
      if (staleOldCtx) throw new Error("This extension ctx is stale after session replacement or reload.");
      origNotify(message, level);
    };
    await harness.runCommand("clear", "", ctxOk);
    expect(newSessionCalls).toBe(1);
    expect(harness.notifications.at(-1)).toEqual({ message: "New session started", level: "info" });

    // Respects session switch cancellation without notifying success
    const notifCountBeforeCancel = harness.notifications.length;
    const ctxCancel = harness.makeCtx(repo, {
      hasUI: true,
      newSession: async () => {
        newSessionCalls += 1;
        return { cancelled: true };
      },
    });
    await harness.runCommand("clear", "", ctxCancel);
    expect(newSessionCalls).toBe(2);
    expect(harness.notifications.length).toBe(notifCountBeforeCancel);

    // Help and unexpected arguments do not trigger newSession (using fresh non-stale ctx)
    const ctxHelp = harness.makeCtx(repo, { hasUI: true });
    await harness.runCommand("clear", "help", ctxHelp);
    expect(newSessionCalls).toBe(2);
    expect(harness.notifications.at(-1)?.level).toBe("info");
    expect(harness.notifications.at(-1)?.message).toContain("Usage: /clear");

    await harness.runCommand("clear", "extra", ctxHelp);
    expect(newSessionCalls).toBe(2);
    expect(harness.notifications.at(-1)?.level).toBe("warning");
    expect(harness.notifications.at(-1)?.message).toContain("Usage: /clear");
  });

  it("installs TeaPromptEditor with colored > prompt gutter, exact width accounting, and multiline alignment", async () => {
    const teaHome = makeTempDir("tea-sc-editor-home-");
    const repo = makeTempDir("tea-sc-editor-repo-");
    const editorEnv: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TERM: "xterm-256color" };
    delete editorEnv.NO_COLOR;
    const harness = createMockExtensionHarness(editorEnv);

    let installedFactory: ((tui: unknown, editorTheme: unknown, keybindings: unknown) => TeaPromptEditor) | undefined;
    const styledTheme = {
      fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
      bold: (text: string) => `<b>${text}</b>`,
    };
    const ctxUi = harness.makeCtx(repo, { hasUI: true });
    Object.assign(ctxUi.ui as unknown as Record<string, unknown>, {
      theme: styledTheme,
      getEditorComponent: () => installedFactory,
      setEditorComponent: (factory: typeof installedFactory) => {
        installedFactory = factory;
      },
    });

    await harness.emit("session_start", { type: "session_start" }, ctxUi);
    expect(installedFactory).toBeTypeOf("function");

    const fakeTui = { terminal: { rows: 30, columns: 80 }, requestRender: () => {} };
    const fakeEditorTheme = {
      borderColor: (s: string) => s,
      selectList: {
        selectedPrefix: (s: string) => s,
        selectedText: (s: string) => s,
        description: (s: string) => s,
        scrollInfo: (s: string) => s,
        noMatch: (s: string) => s,
      },
    };
    const fakeKeybindings = { matches: () => false };
    const editor = installedFactory?.(fakeTui, fakeEditorTheme, fakeKeybindings);
    expect(editor).toBeInstanceOf(TeaPromptEditor);
    expect(editor?.embedWorkingStatus).toBe(false);

    const stripTestMarkers = (line: string): string =>
      stripAnsi(line.replace(/\x1b_[^\x07]*\x07/g, "")).replace(/<\/?(?:b|accent|warning|dim|borderMuted)>/g, "");

    // Single-line prompt under default Power Mode (>= 18 rows) renders 4 lines:
    // [topBorder, inner particle sky row, neutral monochrome '>' prompt, bottomBorder]
    editor?.setText("hello world");
    const singleLines = editor?.render(40) ?? [];
    expect(singleLines).toHaveLength(4);
    expect(singleLines[0]).toContain("<borderMuted>");
    expect(stripTestMarkers(singleLines[0] ?? "")).toBe(` ╶${"─".repeat(36)}╴ `);
    expect(singleLines[1]).toBe("");
    expect(singleLines[2]).toContain("<dim>></dim>");
    expect(singleLines[2]).not.toContain("<accent>");
    expect(singleLines[3]).toContain("<borderMuted>");
    expect(stripTestMarkers(singleLines[3] ?? "")).toBe(` ╶${"─".repeat(36)}╴ `);
    expect(stripTestMarkers(singleLines[2] ?? "")).toMatch(/^ > hello world/);
    expect(measureVisibleWidth(stripTestMarkers(singleLines[0] ?? ""))).toBe(40);
    expect(measureVisibleWidth(stripTestMarkers(singleLines[1] ?? ""))).toBeLessThanOrEqual(40);
    expect(measureVisibleWidth(stripTestMarkers(singleLines[2] ?? ""))).toBe(40);
    expect(measureVisibleWidth(stripTestMarkers(singleLines[3] ?? ""))).toBe(40);

    // Multiline input aligns continuation lines cleanly under text column
    editor?.setText("line one\nline two");
    const multiLines = editor?.render(40) ?? [];
    expect(multiLines).toHaveLength(5);
    expect(stripTestMarkers(multiLines[2] ?? "")).toMatch(/^ > line one/);
    expect(stripTestMarkers(multiLines[3] ?? "")).toMatch(/^   line two/);

    // Intent-reactive coloring: !bash uses warning, /cmd and /skill: use accent, normal/empty stays neutral dim
    editor?.setText("!git status");
    const bashLines = editor?.render(40) ?? [];
    expect(bashLines[0]).toContain("<warning>");
    expect(bashLines[2]).toContain("<warning>></warning>");
    editor?.setText("/skill:debug fix");
    const skillLines = editor?.render(40) ?? [];
    expect(skillLines[0]).toContain("<accent>");
    expect(skillLines[2]).toContain("<accent>></accent>");
    editor?.setText("/tools status");
    const cmdLines = editor?.render(40) ?? [];
    expect(cmdLines[0]).toContain("<accent>");
    expect(cmdLines[2]).toContain("<accent>></accent>");

    // Non-zero editorPaddingX shrinks gutter to 2 cols so prompt stays single-spaced
    editor?.setPaddingX(1);
    editor?.setText("padded");
    const paddedLines = editor?.render(40) ?? [];
    expect(paddedLines).toHaveLength(4);
    expect(stripTestMarkers(paddedLines[2] ?? "")).toMatch(/^ > padded/);
    expect(measureVisibleWidth(stripTestMarkers(paddedLines[0] ?? ""))).toBe(40);
    expect(measureVisibleWidth(stripTestMarkers(paddedLines[2] ?? ""))).toBe(40);
    expect(measureVisibleWidth(stripTestMarkers(paddedLines[3] ?? ""))).toBe(40);

    // Short terminal pane (< 18 rows) automatically falls back to 3 compact rows with exact outer width
    editor?.setPaddingX(0);
    editor?.setText("hello world");
    fakeTui.terminal.rows = 14;
    const compactLines = editor?.render(40) ?? [];
    expect(compactLines).toHaveLength(3);
    expect(stripTestMarkers(compactLines[1] ?? "")).toMatch(/^ > hello world/);
    for (const line of compactLines) {
      expect(measureVisibleWidth(stripTestMarkers(line))).toBe(40);
    }
    fakeTui.terminal.rows = 30;

    // Ultra-narrow width falls back cleanly without throwing
    const narrowLines = editor?.render(6) ?? [];
    expect(narrowLines.length).toBeGreaterThanOrEqual(3);

    // Does not clobber a pre-existing custom editor component
    const customSentinel = () => editor as TeaPromptEditor;
    installedFactory = customSentinel;
    await harness.emit("session_start", { type: "session_start" }, ctxUi);
    expect(installedFactory).toBe(customSentinel);

    // Turn divider + borderless > user message header in main session
    const headerRenderer = harness.entryRenderers.get("tea-turn-header");
    expect(headerRenderer).toBeDefined();
    await harness.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "一起push\n第二行", systemPromptOptions: { contextFiles: [], skills: [], sections: {} } },
      ctxUi,
    );
    const headerEntry = [...harness.entries].reverse().find((e) => e.customType === "tea-turn-header");
    expect(headerEntry?.data).toEqual({ text: "一起push\n第二行", startedAt: expect.any(Number) });
    const headerTheme = {
      fg: (c: string, s: string) =>
        c === "accent" ? `\x1b[36m${s}\x1b[0m` : c === "borderMuted" ? `\x1b[90m${s}\x1b[0m` : c === "dim" ? `\x1b[2m${s}\x1b[0m` : s,
      bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
    };
    const headerComp = headerRenderer?.({ customType: "tea-turn-header", data: headerEntry?.data }, { expanded: false }, headerTheme);
    const headerLines = headerComp?.render(40) ?? [];
    expect(headerLines).toHaveLength(3);
    expect(headerLines[0]).toBe("\x1b]133;A\x07");
    expect(stripAnsi(headerLines[0] ?? "")).toBe("");
    expect(stripAnsi(headerLines[1] ?? "").trimEnd()).toBe(" ┃ 一起push");
    expect(stripAnsi(headerLines[2] ?? "").trimEnd()).toBe(" ┃ 第二行");

    // Legacy header without startedAt still renders Hero Callout Banner cleanly
    const legacyHeaderComp = headerRenderer?.({ customType: "tea-turn-header", data: { text: "legacy" } }, { expanded: false }, headerTheme);
    const legacyLines = legacyHeaderComp?.render(40) ?? [];
    expect(legacyLines).toHaveLength(2);
    expect(stripAnsi(legacyLines[0] ?? "")).toBe("");
    expect(stripAnsi(legacyLines[1] ?? "").trimEnd()).toBe(" ┃ legacy");

    // Suppresses duplicate UserMessageComponent on live turns while preserving un-headed user messages
    const runUserTransformers = (md: string, messageId?: string) =>
      harness.markdownTransformers
        .filter((t) => !t.messageTypes || t.messageTypes.includes("user"))
        .reduce(
          (acc, t) => t.transformer(acc, { messageType: "user", isStreaming: false, availableWidth: 80, messageId }),
          md,
        );
    expect(runUserTransformers("一起push\n第二行")).toBe("");
    expect(runUserTransformers("legacy message without header")).toBe("legacy message without header");

    // On session reload, suppresses only user messages paired with a preceding tea-turn-header
    const reloadCtx = {
      ...ctxUi,
      sessionManager: {
        getEntries: () => [
          { id: "h1", type: "custom", customType: "tea-turn-header", data: { text: "reloaded prompt" } },
          { id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "reloaded prompt" }] } },
          { id: "u2", type: "message", message: { role: "user", content: [{ type: "text", text: "older unheaded prompt" }] } },
        ],
      },
    };
    await harness.emit("session_start", { type: "session_start" }, reloadCtx as unknown as ExtensionContext);
    expect(runUserTransformers("reloaded prompt", "u1")).toBe("");
    expect(runUserTransformers("older unheaded prompt", "u2")).toBe("older unheaded prompt");
  });

  it("keeps user and thinking transforms active in Pi's single markdown registration", async () => {
    const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const dir = makeTempDir("tea-sc-markdown-");
    const loader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      noContextFiles: true, settingsManager: SettingsManager.inMemory(),
      extensionFactories: [(pi) => registerTeaBuiltinExtensions(pi, { TEA_HOME: dir })],
    });
    await loader.reload();
    const registration = loader.getExtensions().extensions[0]?.markdownTransformer;
    expect(registration?.messageTypes?.has("user")).toBe(true);
    expect(registration?.messageTypes?.has("assistant")).toBe(true);
    expect(registration?.messageTypes?.has("assistant-thinking")).toBe(true);
  });

  it.each(["ask", "new", "tangent"])("keeps /btw %s mounted inline across height toggles, clear resets, and exit closes", async (sub) => {
    const harness = createMockExtensionHarness({ TEA_HOME: makeTempDir("tea-sc-overlay-") });
    const ctx = harness.makeCtx(makeTempDir("tea-sc-repo-"), { hasUI: true });
    const views: TeaBtwOverlay[] = [];
    let visible = false;
    let passedOptions: unknown;
    ctx.ui.custom = async (factory, options) => {
      passedOptions = options;
      visible = true;
      const component = await factory({ terminal: { rows: 30 }, requestRender() {} } as never, { fg: (_: string, s: string) => s, bold: (s: string) => s } as never, {} as never, () => { visible = false; });
      views.push(component as TeaBtwOverlay);
      return undefined as never;
    };
    try {
      await harness.runCommand("btw", sub, ctx);
      expect.soft(visible).toBe(true);
      expect.soft(passedOptions).toBeUndefined();
      const view = views[0]!;
      const initialRows = view.render(76).length;
      view.handleInput("draft");
      view.handleInput("\x1bw");
      await Promise.resolve();
      expect(views).toHaveLength(1);
      expect(view.render(76).length).toBeGreaterThan(initialRows);
      expect(view.render(76).join("\n")).toContain("draft");
      view.handleInput("\x1b/");
      expect.soft(visible).toBe(false);
      await harness.runCommand("btw", "clear", ctx);
      expect(visible).toBe(true);
      expect(views.at(-1)?.render(76).join("\n")).not.toContain("draft");
      await harness.runCommand("btw", "exit", ctx);
      expect(visible).toBe(false);
      await harness.runCommand("btw", "ask", ctx);
      expect(visible).toBe(true);
      expect(views.at(-1)?.render(76).join("\n")).not.toContain("draft");
    } finally {
      await harness.runCommand("btw", "exit", ctx);
    }
  });

  it("labels a reopened BTW thread with its own model and effort until replaced", async () => {
    const btw = await import("../../src/core/btw/side-session.js");
    const create = vi.spyOn(btw, "createBtwSideSession");
    const harness = createMockExtensionHarness({ TEA_HOME: makeTempDir("tea-sc-side-model-") });
    const model = { provider: "local", id: "one", reasoning: true };
    const ctx = harness.makeCtx(makeTempDir("tea-sc-repo-"), { hasUI: true, model });
    let view: TeaBtwOverlay;
    ctx.ui.custom = async (factory) => {
      view = await factory({ requestRender() {} } as never, { fg: (_: string, s: string) => s, bold: (s: string) => s } as never, {} as never, () => {}) as TeaBtwOverlay;
      return undefined as never;
    };
    const header = () => view.render(112)[1];
    try {
      harness.pi.setThinkingLevel("low");
      await harness.runCommand("btw", "new", ctx);
      await create.mock.results[0]!.value;
      expect(header()).toContain("one · low");
      view!.handleInput("\x1b");
      const next = harness.makeCtx(ctx.cwd, { hasUI: true, model: { ...model, id: "two" } });
      next.ui.custom = ctx.ui.custom;
      harness.pi.setThinkingLevel("high");
      await harness.runCommand("btw", "", next);
      expect.soft(header()).toContain("one · low");
      expect(create).toHaveBeenCalledTimes(1);
      await harness.runCommand("btw", "new", next);
      await create.mock.results[1]!.value;
      expect(header()).toContain("two · high");
    } finally {
      create.mockRestore();
      await harness.runCommand("btw", "exit", ctx);
    }
  });

  it("preserves narrow BTW controls, physical lines, code and errors", () => {
    let busy = true;
    const overlay = new TeaBtwOverlay({ requestRender() {} }, {
      fg: (_color, s) => `\x1b[36m${s}\x1b[0m`, bold: (s) => s,
    }, "readonly", {
      onSubmit() {}, onAbortOrClose() {}, onUnfocus() {}, onToggleSize() {},
      getSizeMode: () => "compact", getMetaLabel: () => "model-with-long-name · high", isBusy: () => busy,
    });
    const lines = (width: number) => overlay.render(width).map(stripAnsi);
    for (const width of [32, 46, 76, 112]) {
      const rows = lines(width);
      expect.soft(rows[1]).toMatch(/BTW · read-only.*Esc stop/);
      expect.soft(rows.join(" ")).toContain("Enter");
      expect.soft(rows.join(" ")).toContain("Ctrl+\\");
    }
    expect(lines(112)[1]).toContain("model-with-long-name · high");
    overlay.pushStreamEvent({ kind: "user", text: "Line one\r\n第二行" });
    overlay.pushStreamEvent({ kind: "text_delta", text: "```\n" + "x".repeat(41) + "Z\n```" });
    expect.soft(lines(46).join("")).toContain("Z▍");
    overlay.pushStreamEvent({ kind: "error", text: "Could not complete request.\nPlease try again after checking the connection." });
    busy = false;
    const output = lines(46);
    expect.soft(output[1]).toContain("Esc close");
    expect.soft(output.every((s) => !/[\r\n]/.test(s) && measureVisibleWidth(s) === 46)).toBe(true);
    expect.soft(output.join("")).toContain("第二行");
    expect.soft(output.join("")).toContain("connection.");
    overlay.dispose();
  });

  it("registers Tea-native /btw commands and renders overlay matching main-session > prompt, single-line thinking, 4-state grouped tools, and turn timing", async () => {
    const teaHome = makeTempDir("tea-sc-btw-home-");
    const repo = makeTempDir("tea-sc-btw-repo-");
    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });

    expect(harness.commands.has("btw")).toBe(true);
    for (const removed of ["side", "btw:ask", "btw:tangent", "btw:new", "btw:clear", "btw:inject", "btw:summarize"]) {
      expect(harness.commands.has(removed)).toBe(false);
    }

    const btwTheme = {
      fg: (c: string, s: string) =>
        c === "accent" ? `\x1b[36m${s}\x1b[0m` : c === "success" ? `\x1b[32m${s}\x1b[0m` : c === "error" ? `\x1b[31m${s}\x1b[0m` : `\x1b[2m${s}\x1b[0m`,
      bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
    };
    let renders = 0;
    let submitted = "";
    const overlay = new TeaBtwOverlay(
      { requestRender: () => { renders += 1; } },
      btwTheme,
      "readonly",
      {
        onSubmit: (t) => { submitted = t; },
        onAbortOrClose: () => {},
        onUnfocus: () => {},
        onToggleSize: () => {},
        getSizeMode: () => "compact",
        getMetaLabel: () => "test-model · high",
        isBusy: () => false,
      },
    );

    overlay.pushStreamEvent({ kind: "user", text: "What does auth.ts do?" });
    overlay.pushStreamEvent({ kind: "thinking_delta", text: "Inspecting auth helper paths first." });
    overlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: "t1", toolName: "read", args: { path: "src/auth.ts" } } });
    overlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_end", toolCallId: "t1", toolName: "read", isError: false } });
    overlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: "t2", toolName: "read", args: { path: "src/index.ts" } } });
    overlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_end", toolCallId: "t2", toolName: "read", isError: false } });
    overlay.pushStreamEvent({ kind: "text_delta", text: "It validates **tokens** cleanly." });
    overlay.pushStreamEvent({
      kind: "agent_end",
      durationMs: 2400,
      ttftMs: 420,
      steps: 2,
      toolCalls: 2,
      outcome: "completed",
      finishedAt: new Date(2026, 11, 20, 17, 42, 20).getTime(),
      usage: { input: 500, output: 140, cacheRead: 2000, cacheWrite: 0, cost: 0.005 },
    });

    const lines = overlay.render(76);
    for (const line of lines) {
      expect(measureVisibleWidth(line)).toBe(76);
    }
    const plain = lines.map((l) => stripAnsi(l)).join("\n");
    expect(plain).toContain("BTW · read-only");
    expect(plain).not.toContain("┃ You");
    expect(plain).toContain("┃ What does auth.ts do?");
    expect(plain).toContain("○ Thought (Inspecting auth helper paths first.)");
    expect(plain).toContain("● Explored 2 files (auth.ts, index.ts)");
    // Consecutive thinking + tool rows stack tightly without a blank line between them
    const plainLines = lines.map((l) => stripAnsi(l));
    const thoughtIdx = plainLines.findIndex((l) => l.includes("○ Thought"));
    const toolIdx = plainLines.findIndex((l) => l.includes("● Explored 2 files"));
    expect(toolIdx).toBe(thoughtIdx + 1);

    // Second BTW turn separates cleanly with a blank line above the user Hero Banner
    overlay.pushStreamEvent({ kind: "user", text: "Second question?", startedAt: new Date(2026, 11, 20, 17, 43, 5).getTime() });
    const turn2Lines = overlay.render(76).map((l) => stripAnsi(l));
    const q2Idx = turn2Lines.findIndex((l) => l.includes("┃ Second question?"));
    expect(q2Idx).toBeGreaterThan(0);
    expect(turn2Lines[q2Idx - 1]?.trim()).toBe("");
    expect(turn2Lines.join("\n")).not.toContain("┃ You");
    expect(plain).toContain("It validates tokens cleanly.");
    expect(plain).toContain(" 2.4s · 2 steps · 2 tools");
    expect(plain).not.toContain("TTFT");
    expect(plain).not.toContain("[YOU]");
    expect(plain).not.toContain("[THINKING]");
    expect(plain).not.toContain("[TOOL]");
    expect(renders).toBeGreaterThan(0);

    // Failed tool line inside BTW overlay omits non-functional (ctrl+o to expand)
    overlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: "t3", toolName: "bash", args: { command: "false" } } });
    overlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_end", toolCallId: "t3", toolName: "bash", isError: true } });
    const failedPlain = overlay.render(76).map((l) => stripAnsi(l)).join("\n");
    expect(failedPlain).toContain("● Ran (false) failed");
    expect(failedPlain).not.toContain("ctrl+o to expand");

    // Focused composer with CURSOR_MARKER (\x1b_pi:c\x07) preserves exact 76-col box width even on long drafts
    let busy = false;
    let aborted = 0;
    let toggledSize = 0;
    const focusedOverlay = new TeaBtwOverlay(
      { requestRender: () => {} },
      btwTheme,
      "contextual",
      {
        onSubmit: (t) => { submitted = t; },
        onAbortOrClose: () => { aborted += 1; },
        onUnfocus: () => {},
        onToggleSize: () => { toggledSize += 1; },
        getSizeMode: () => "compact",
        getMetaLabel: () => "test-model",
        isBusy: () => busy,
      },
    );
    focusedOverlay.focused = true;
    focusedOverlay.handleInput("\x1b[200~hello\nworld\x1b[201~");
    const focusedLines = focusedOverlay.render(76);
    for (const line of focusedLines) {
      expect(measureVisibleWidth(line)).toBe(76);
    }
    expect(focusedLines.some((l) => l.includes("\x1b_pi:c\x07"))).toBe(true);
    expect(stripAnsi(focusedLines.join("\n"))).not.toContain("_pi:c");

    // Enter while busy does not wipe draft or submit; Enter when idle submits normalized paste
    busy = true;
    submitted = "";
    focusedOverlay.handleInput("\x1b[13u");
    expect(submitted).toBe("");
    busy = false;
    focusedOverlay.handleInput("\x1b[13u");
    expect(submitted).toBe("hello world");

    // Fullscreen viewport PageUp/PageDown keys stay inside focused BTW drawer
    expect(focusedOverlay.capturesViewportInput).toBe(true);

    // Kitty CSI-u Escape, Shift+Tab, and legacy Alt+W work cleanly
    focusedOverlay.handleInput("\x1b[27u");
    focusedOverlay.handleInput("\x1b[Z");
    focusedOverlay.handleInput("\x1b[119;3u");
    expect(aborted).toBe(1);
    expect(toggledSize).toBe(2);

    // Narrow terminal width never overflows requested width
    for (const line of focusedOverlay.render(12)) {
      expect(measureVisibleWidth(line)).toBe(12);
    }
    focusedOverlay.dispose();
    overlay.dispose();

    // Subagent renderShell: "self", renderCall/renderResult dedup, and per-registration blink cleanup
    const subTool = harness.tools.get("subagent");
    expect((subTool as { renderShell?: string } | undefined)?.renderShell).toBe("self");
    const sharedState: Record<string, unknown> = {};
    let invalidated = 0;
    const callComp = (subTool as { renderCall?: (a: unknown, t: unknown, c: unknown) => { render(w: number): string[] } }).renderCall?.(
      { agent: "research", prompt: "inspect" },
      btwTheme,
      { state: sharedState, invalidate: () => { invalidated += 1; } },
    );
    expect(stripAnsi(callComp?.render(80).join("\n") ?? "")).toContain("Running @research");
    const resultComp = (subTool as { renderResult?: (r: unknown, o: unknown, t: unknown, c: unknown) => { render(w: number): string[] } }).renderResult?.(
      { content: [{ type: "text", text: "ok" }], details: { status: "completed", agent: "research", capability: "readonly", model: "m", durationMs: 500, turnsUsed: 1, toolCalls: 1, summary: "done", mutated: false, truncated: false, grantedSkills: [] } },
      { expanded: false, isPartial: false },
      btwTheme,
      { state: sharedState, invalidate: () => { invalidated += 1; } },
    );
    expect(sharedState.__teaHasSubagentResult).toBe(true);
    expect(callComp?.render(80)).toEqual([]);
    expect(stripAnsi(resultComp?.render(80).join("\n") ?? "")).toContain("● Ran @research");
    await harness.emit("agent_end", { type: "agent_end" }, harness.makeCtx(repo));
    expect(invalidated).toBe(0);

    // /btw clear and /btw exit notify cleanly
    await harness.runCommand("btw", "clear", harness.makeCtx(repo));
    expect(harness.notifications.at(-1)?.message).toContain("Started a new BTW session");
    await harness.runCommand("btw", "exit", harness.makeCtx(repo));
    expect(harness.notifications.at(-1)?.message).toContain("Closed BTW side session");
  });

  it("auto-resumes blocked pre_commit commits on /gate bypass or passing /gate run and preserves exact-command confirm auth safely", async () => {
    const teaHome = makeTempDir("tea-sc-precommit-resume-home-");
    const repo = makeTempDir("tea-sc-precommit-resume-repo-");
    const gateFlagFile = join(repo, "gate-pass.flag");
    const preCommitOnlyFlag = join(repo, "precommit-only-pass.flag");
    const toggleGate = join(repo, "toggle-gate.mjs");
    const preCommitOnlyGate = join(repo, "precommit-only-gate.mjs");
    writeFileSync(
      toggleGate,
      `import { existsSync } from "node:fs";\nif (!existsSync(${JSON.stringify(gateFlagFile)})) { console.log("lint error"); process.exit(1); }\nconsole.log("lint ok");\n`,
      "utf8",
    );
    writeFileSync(
      preCommitOnlyGate,
      `import { existsSync } from "node:fs";\nif (!existsSync(${JSON.stringify(preCommitOnlyFlag)})) { console.log("pre_commit_only error"); process.exit(1); }\nconsole.log("pre_commit_only ok");\n`,
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        bundledExtensions: { teaGuard: false },
        guardrails: { gitWriteAuth: true },
        gates: [
          { id: "toggle-gate", command: [process.execPath, toggleGate], triggers: ["pre_commit", "manual"], timeoutMs: 3000, enabled: true, onMissing: "block" },
          { id: "pre-commit-only", command: [process.execPath, preCommitOnlyGate], triggers: ["pre_commit"], timeoutMs: 3000, enabled: true, onMissing: "block" },
        ],
      }),
      "utf8",
    );

    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctxAllow = harness.makeCtx(repo, { hasUI: true, confirmResult: true });
    const ctxDeny = harness.makeCtx(repo, { hasUI: true, confirmResult: false });

    // 1) Confirm Yes -> pre_commit blocks -> preserves exact-command commit auth ([GIT-COMMIT once])
    const commitCmd = 'git commit -m "feat: safe commit"';
    const blocked1 = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-1", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxAllow,
    );
    expect(blocked1.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("[pre_commit gate blocked]"))).toBe(true);
    expect(harness.getConfirmCalls()).toBe(1);
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-COMMIT once]");

    // Security: preserved commit auth MUST NOT authorize a different/chained command, different toolName, or different cwd
    const chainedBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-chain", toolName: "bash", input: { command: `${commitCmd} && git push` } } as ToolCallEvent,
      ctxDeny,
    );
    expect(chainedBlocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-git-write-auth"))).toBe(true);
    expect(harness.getConfirmCalls()).toBe(2);

    const psBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-ps", toolName: "powershell", input: { command: commitCmd } } as ToolCallEvent,
      ctxDeny,
    );
    expect(psBlocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-git-write-auth"))).toBe(true);
    expect(harness.getConfirmCalls()).toBe(3);

    const otherRepo = makeTempDir("tea-sc-precommit-other-repo-");
    const otherCwdDeny = harness.makeCtx(otherRepo, { hasUI: true, confirmResult: false });
    const otherCwdBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-other-cwd", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      otherCwdDeny,
    );
    expect(otherCwdBlocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-git-write-auth"))).toBe(true);
    expect(harness.getConfirmCalls()).toBe(4);

    // 2) Wrong bypass scope (--trigger before_settle) and wrong cwd MUST NOT auto-resume a pre_commit block
    await harness.runCommand("gate", 'bypass --once "wrong scope" --trigger before_settle', ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(0);
    await harness.runCommand("gate", 'bypass --once "wrong cwd" --trigger pre_commit', otherCwdDeny);
    expect(harness.sentUserMessages).toHaveLength(0);
    await harness.runCommand("gate", "bypass clear", ctxAllow);

    // 3) Matching bypass scope auto-resumes via followUp; mid-turn agent_settled while "queued" MUST NOT wipe preserved auth;
    //    before_agent_start transitions "queued" -> "active"; retrying exact commit skips second confirm, writes audit & clears badges
    await harness.runCommand("gate", 'bypass --once "hotfix approved" --trigger pre_commit', ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(1);
    expect(String(harness.sentUserMessages[0]?.content)).toContain(commitCmd);
    expect(harness.sentUserMessages[0]?.options).toEqual({ deliverAs: "followUp" });

    // Simulate Turn 1 settling right after followUp was queued (must keep pendingBlockedCommit intact!)
    await harness.emit("agent_settled", { type: "agent_settled" }, ctxAllow);
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-COMMIT once]");

    // Resumed Turn 2 starts -> transitions "queued" -> "active" (must keep pendingBlockedCommit intact!)
    await harness.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "retry", systemPrompt: "BASE", systemPromptOptions: { cwd: repo, contextFiles: [], skills: [] } } as unknown as BeforeAgentStartEvent,
      ctxAllow,
    );
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-COMMIT once]");

    const confirmBeforeRetry = harness.getConfirmCalls();
    const auditBefore = harness.entries.filter((e) => e.customType === "tea-gate-audit").length;
    const retryPassed = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-2", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxAllow,
    );
    expect(retryPassed.every((r) => !(r as { block?: boolean } | undefined)?.block)).toBe(true);
    expect(harness.getConfirmCalls()).toBe(confirmBeforeRetry);
    expect(harness.entries.filter((e) => e.customType === "tea-gate-audit").length).toBe(auditBefore + 1);
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();
    expect(harness.statuses.get("tea-gate-bypass")).toBeUndefined();

    // 4) Passing /gate run auto-resumes ONLY when both manual and pre_commit-only gates pass (and not under /readonly)
    const blocked2 = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-3", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxAllow,
    );
    expect(blocked2.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("[pre_commit gate blocked]"))).toBe(true);
    writeFileSync(gateFlagFile, "ok\n", "utf8");
    // manual gate passes, but pre_commit-only gate still fails -> MUST NOT auto-resume
    await harness.runCommand("gate", "run", ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(1);

    // Fix pre_commit-only gate, but /readonly is ON -> MUST NOT auto-resume
    writeFileSync(preCommitOnlyFlag, "ok\n", "utf8");
    await harness.runCommand("readonly", "on", ctxAllow);
    await harness.runCommand("gate", "run", ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(1);

    // Turn /readonly off and run /gate run -> auto-resumes blocked commit and includes pre-commit-only gate summary!
    await harness.runCommand("readonly", "off", ctxAllow);
    await harness.runCommand("gate", "run", ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(2);
    expect(String(harness.sentUserMessages[1]?.content)).toContain("Pre-commit gate checks now pass.");
    expect(harness.notifications.at(-1)?.message).toContain("pre-commit-only");

    // Resumed turn starts ("queued" -> "active") and settles without committing -> clears stale preserved commit auth
    await harness.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "retry", systemPrompt: "BASE", systemPromptOptions: { cwd: repo, contextFiles: [], skills: [] } } as unknown as BeforeAgentStartEvent,
      ctxAllow,
    );
    await harness.emit("agent_settled", { type: "agent_settled" }, ctxAllow);
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();

    // 5) Non-resumed unrelated user turn (before_agent_start while "waiting") clears stale pendingBlockedCommit
    rmSync(gateFlagFile, { force: true });
    await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-stale", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxAllow,
    );
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-COMMIT once]");
    await harness.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "unrelated edit", systemPrompt: "BASE", systemPromptOptions: { cwd: repo, contextFiles: [], skills: [] } } as unknown as BeforeAgentStartEvent,
      ctxAllow,
    );
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();
    writeFileSync(gateFlagFile, "ok\n", "utf8");
    await harness.runCommand("gate", "run", ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(2);

    // 6) Aborted pre_commit retry while a PRIOR pendingBlockedCommit is already armed MUST clear it (P1-2)
    rmSync(gateFlagFile, { force: true });
    await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-arm-abort", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxAllow,
    );
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-COMMIT once]");
    const abortAc = new AbortController();
    abortAc.abort();
    const ctxAborted = harness.makeCtx(repo, { hasUI: true, confirmResult: true, signal: abortAc.signal });
    await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-abort", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxAborted,
    );
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();
    writeFileSync(gateFlagFile, "ok\n", "utf8");
    await harness.runCommand("gate", "run", ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(2);

    // 7) /git-allow clear revokes interactiveAuthPreserved (forcing fresh confirm), and session_tree clears pendingBlockedCommit
    rmSync(gateFlagFile, { force: true });
    await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-clear", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxAllow,
    );
    expect(harness.statuses.get("tea-git-allow")).toBe("[GIT-COMMIT once]");
    await harness.runCommand("git-allow", "clear", ctxAllow);
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();
    const confirmBeforeDeny = harness.getConfirmCalls();
    const reconfirmBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-reconfirm", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      ctxDeny,
    );
    expect(reconfirmBlocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-git-write-auth"))).toBe(true);
    expect(harness.getConfirmCalls()).toBe(confirmBeforeDeny + 1);

    await harness.emit("session_tree", { type: "session_tree" }, ctxAllow);
    writeFileSync(gateFlagFile, "ok\n", "utf8");
    await harness.runCommand("gate", "run", ctxAllow);
    expect(harness.sentUserMessages).toHaveLength(2);

    // 8) Non-bypassable untrusted_block repo gate MUST NOT arm preserved commit auth or auto-resume
    const untrustedRepo = makeTempDir("tea-sc-precommit-untrusted-");
    mkdirSync(join(untrustedRepo, ".tea"), { recursive: true });
    writeFileSync(
      join(untrustedRepo, ".tea", "config.json"),
      JSON.stringify({
        gates: [{ id: "repo-untrusted", command: [process.execPath, "-e", "process.exit(0)"], triggers: ["pre_commit"], enabled: true, onMissing: "block" }],
      }),
      "utf8",
    );
    const untrustedCtx = harness.makeCtx(untrustedRepo, { hasUI: true, confirmResult: true });
    const untrustedBlocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "pc-untrusted", toolName: "bash", input: { command: commitCmd } } as ToolCallEvent,
      untrustedCtx,
    );
    expect(untrustedBlocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("untrusted_block"))).toBe(true);
    expect(harness.statuses.get("tea-git-allow")).toBeUndefined();
    await harness.runCommand("gate", 'bypass --once "cannot bypass untrusted" --trigger pre_commit', untrustedCtx);
    expect(harness.sentUserMessages).toHaveLength(2);
  });

  it("enforces fail-closed Plan Mode read-only guard across write channels without triggering before_settle on allowed plan/tmp writes", async () => {
    const teaHome = makeTempDir("tea-sc-plan-home-");
    const repo = makeTempDir("tea-sc-plan-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    // Configure a failing before_settle gate to prove allowed plan/tmp operations never mark workspace mutated
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        gates: [{ id: "fail-settle", command: [process.execPath, "-e", "process.exit(1)"], triggers: ["before_settle"], enabled: true }],
      }),
      "utf8",
    );

    const harness = createMockExtensionHarness(env);
    const ctx = harness.makeCtx(repo, { hasUI: false });
    await harness.emit("session_start", { type: "session_start" }, ctx);
    await harness.runCommand("plan", "start", ctx);
    const planId = readSessionPlanState(ctx).planId!;
    const planFile = join(teaHome, "plans", planId, "plan.md");
    expect(isEffectiveSessionReadonly(ctx, env)).toBe(true);

    // 1. Managed plan.md write & literal /tmp shell redirection allowed AND do NOT trigger before_settle
    const allowPlanWrite = (await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "p-w1", toolName: "write", input: { path: planFile, content: "# Plan\n" } } as ToolCallEvent,
      ctx,
    )).find(Boolean);
    expect(allowPlanWrite).toBeUndefined();
    await harness.emit(
      "tool_result",
      { type: "tool_result", toolCallId: "p-w1", toolName: "write", input: { path: planFile, content: "# Plan\n" }, content: [], isError: false, details: undefined } as unknown as ToolResultEvent,
      ctx,
    );

    const allowTmpBash = (await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "p-b1", toolName: "bash", input: { command: "echo ok > /tmp/tea-plan-sc-check.log" } } as ToolCallEvent,
      ctx,
    )).find(Boolean);
    expect(allowTmpBash).toBeUndefined();
    await harness.emit(
      "tool_result",
      { type: "tool_result", toolCallId: "p-b1", toolName: "bash", input: { command: "echo ok > /tmp/tea-plan-sc-check.log" }, content: [], isError: false, details: undefined } as unknown as ToolResultEvent,
      ctx,
    );

    const planDir = join(teaHome, "plans", planId);
    const allowPlanDirBash = (await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "p-b2", toolName: "bash", input: { command: `echo ok > ${join(planDir, "probe.log")}` } } as ToolCallEvent,
      ctx,
    )).find(Boolean);
    expect(allowPlanDirBash).toBeUndefined();
    await harness.emit(
      "tool_result",
      { type: "tool_result", toolCallId: "p-b2", toolName: "bash", input: { command: `echo ok > ${join(planDir, "probe.log")}` }, content: [], isError: false, details: undefined } as unknown as ToolResultEvent,
      ctx,
    );

    const settleSkip = await harness.emit(
      "agent_before_settle",
      { type: "agent_before_settle", outcome: "completed", entries: [], continue: false, context: {} as never } as AgentBeforeSettleEvent,
      ctx,
    );
    expect(settleSkip.every((r) => r === undefined)).toBe(true);

    // 2. Explicit mutating shell, relative redirection, and backtick redirection blocked
    for (const badCmd of ["echo x > `echo /tmp/pwn`", "rm -f evil.txt", "echo x > rel.log"]) {
      const blocked = (await harness.emit(
        "tool_call",
        { type: "tool_call", toolCallId: `bad-${badCmd}`, toolName: "bash", input: { command: badCmd } } as ToolCallEvent,
        ctx,
      )).find(Boolean) as { block?: boolean; reason?: string };
      expect(blocked?.block, badCmd).toBe(true);
      expect(blocked?.reason, badCmd).toContain("[guard-plan-readonly]");
    }

    // 3. background_task mutating start blocked under Plan Mode
    const bgTool = harness.tools.get("background_task") as {
      execute?: (...args: unknown[]) => Promise<unknown>;
    };
    await expect(
      bgTool.execute!("bg-1", { action: "start", command: "touch evil.txt" }, undefined, undefined, ctx),
    ).rejects.toThrow(/guard-plan-readonly/);

    // 4. workflow_draft(save) blocked for BOTH project and user scopes under Plan Mode
    const wfDraftTool = harness.tools.get("workflow_draft") as {
      execute?: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
    };
    for (const scope of ["project", "user"] as const) {
      const wfDraftRes = await wfDraftTool.execute!(
        `wf-${scope}`,
        { action: "save", name: "demo", twlContent: "workflow demo {}", scope, confirmed: true },
        undefined,
        undefined,
        ctx,
      );
      expect(wfDraftRes.isError, scope).toBe(true);
      expect(wfDraftRes.content[0]?.text, scope).toContain("guard-plan-readonly");
    }

    // 5. Exiting Plan Mode clears effective readonly
    await harness.runCommand("plan", "exit", ctx);
    expect(isEffectiveSessionReadonly(ctx, env)).toBe(false);
  });

  it("allows git commit without gitWriteAuth prompt by default while still enforcing pre_commit gates", async () => {
    const teaHome = makeTempDir("tea-sc-default-git-home-");
    const repo = makeTempDir("tea-sc-default-git-repo-");
    const flagFile = join(repo, "precommit-pass.flag");
    const gateScript = join(repo, "precommit-check.mjs");
    writeFileSync(
      gateScript,
      `import { existsSync } from "node:fs";\nif (!existsSync(${JSON.stringify(flagFile)})) { console.log("precommit-fail"); process.exit(1); }\nconsole.log("precommit-ok");\n`,
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        bundledExtensions: { teaGuard: false },
        gates: [
          {
            id: "default-precommit-gate",
            command: [process.execPath, gateScript],
            triggers: ["pre_commit"],
            timeoutMs: 3000,
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
      "utf8",
    );

    const harness = createMockExtensionHarness({ ...process.env, TEA_HOME: teaHome });
    const ctx = harness.makeCtx(repo, { hasUI: true, confirmResult: false });

    // Default gitWriteAuth is false -> no confirm prompt / guard-git-write-auth, but pre_commit gate STILL blocks
    const blocked = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "dg-1", toolName: "bash", input: { command: 'git commit -m "default"' } } as ToolCallEvent,
      ctx,
    );
    expect(harness.getConfirmCalls()).toBe(0);
    expect(blocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("guard-git-write-auth"))).toBe(false);
    expect(blocked.some((r) => (r as { reason?: string } | undefined)?.reason?.includes("[pre_commit gate blocked]"))).toBe(true);

    // Once pre_commit gate passes, git commit succeeds directly without /git-allow
    writeFileSync(flagFile, "ok\n", "utf8");
    const allowed = await harness.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "dg-2", toolName: "bash", input: { command: 'git commit -m "default"' } } as ToolCallEvent,
      ctx,
    );
    expect(harness.getConfirmCalls()).toBe(0);
    expect(allowed.every((r) => r === undefined)).toBe(true);
  });

  it("injects default/capped bash timeout in-place on tool_call (S3) and preserves mid-gate markWorkspaceMutated across before_settle/agent_settled races (S5)", async () => {
    const teaHome = makeTempDir("tea-sc-timeout-bg-home-");
    const repo = makeTempDir("tea-sc-timeout-bg-repo-");
    const counterFile = join(repo, "gate-runs.txt");
    const gateScript = join(repo, "slow-gate.mjs");
    writeFileSync(
      gateScript,
      `import { appendFileSync } from "node:fs";\nsetTimeout(() => { appendFileSync(${JSON.stringify(counterFile)}, "run\\n"); process.exit(0); }, 60);\n`,
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        bundledExtensions: { teaGuard: false },
        gates: [
          {
            id: "slow-settle-gate",
            command: [process.execPath, gateScript],
            triggers: ["before_settle"],
            timeoutMs: 3000,
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
      "utf8",
    );

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const fakePi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      appendEntry() {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const fakeCtx = {
      cwd: repo,
      hasUI: false,
      ui: { notify() {}, setStatus() {}, confirm: async () => false },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;

    const { markWorkspaceMutated } = registerGuardGateExtension(fakePi, { ...process.env, TEA_HOME: teaHome });
    const toolCall = handlers.get("tool_call")?.[0]!;
    const beforeSettle = handlers.get("agent_before_settle")?.[0]!;
    const agentSettled = handlers.get("agent_settled")?.[0]!;

    // S3: allowed bash call mutates original event.input.timeout in-place (default 120s, cap 600s)
    const bashInput: Record<string, unknown> = { command: "echo hi" };
    expect(await toolCall({ toolCallId: "t-def", toolName: "bash", input: bashInput }, fakeCtx)).toBeUndefined();
    expect(bashInput.timeout).toBe(120);

    const cappedInput: Record<string, unknown> = { command: "echo hi", timeout: 900 };
    expect(await toolCall({ toolCallId: "t-cap", toolName: "bash", input: cappedInput }, fakeCtx)).toBeUndefined();
    expect(cappedInput.timeout).toBe(600);

    // S5: mutation arriving while handleBeforeSettle is awaiting slow gate MUST NOT be wiped on settle
    markWorkspaceMutated();
    const firstSettlePromise = Promise.resolve(
      beforeSettle({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, fakeCtx),
    );
    await new Promise((r) => setTimeout(r, 15));
    // Background subagent finishes with mutated: true MID-GATE!
    markWorkspaceMutated();
    await firstSettlePromise;
    await agentSettled({ aborted: false }, fakeCtx);

    // Next agent_before_settle MUST run the gate a second time instead of losing the mid-gate mutation
    await beforeSettle({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, fakeCtx);
    await agentSettled({ aborted: false }, fakeCtx);
    const runs = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
    expect(runs).toHaveLength(2);

    // S5(c): session_start (resetRunTracking) bumps mutationVersion so an in-flight old-session settle cannot leak into a fresh session
    const sessionStart = handlers.get("session_start")?.[0]!;
    markWorkspaceMutated();
    const staleSettlePromise = Promise.resolve(
      beforeSettle({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, fakeCtx),
    );
    await new Promise((r) => setTimeout(r, 15));
    await sessionStart({}, fakeCtx);
    markWorkspaceMutated();
    await staleSettlePromise;
    await agentSettled({ aborted: false }, fakeCtx);
    await beforeSettle({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, fakeCtx);
    const runsAfterReset = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
    expect(runsAfterReset).toHaveLength(4);
  });
});
