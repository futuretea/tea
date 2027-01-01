import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as btwSideSession from "../../src/core/btw/side-session.js";
import * as subagentPolicy from "../../src/core/subagent-policy.js";
import { VIRTUAL_MODEL_API, VIRTUAL_ROUTE_PROVIDER } from "../../src/core/config/routing/config.js";
import { registerBtwExtension } from "../../src/extensions/btw/index.js";
import { resolveBtwSessionModelAndEffort } from "../../src/extensions/btw/suggestion.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import { SubagentRunHistoryStore } from "../../src/core/subagent-activity.js";
import { BackgroundSubagentManager } from "../../src/extensions/subagent/background-manager.js";
import { ForegroundSubagentTracker } from "../../src/extensions/subagent/foreground-tracker.js";
import { registerSubagentExtension } from "../../src/extensions/subagent/subagent-ext.js";
import { pickSubagentModelWithEffortCascade, resolveTargetSubagentEfforts } from "../../src/extensions/subagent/subagent-model-cascade.js";
import { buildSubagentDashboardData } from "../../src/extensions/subagent/subagent-panel.js";
import { loadSubagentRuntimeContext, precomputeSubagentContext, prepareSubagentRequest } from "../../src/extensions/subagent/subagent-request.js";
import { persistRunHistory } from "../../src/extensions/subagent/subagent-ui.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface MockModel {
  provider: string;
  id: string;
  authed: boolean;
  api?: string;
  reasoning?: boolean;
}

interface RegisteredCmd {
  description?: string;
  getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
  handler: (args: string, ctx: ExtensionContext) => Promise<void>;
}

function createOverrideHarness(env: NodeJS.ProcessEnv, models: MockModel[]) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, RegisteredCmd>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
  let activeBranchEntries: Array<{ type: "custom"; customType: string; data: unknown }> | null = null;
  const sentMessages: Array<{ msg: unknown; opts: unknown }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses = new Map<string, string>();
  const selectQueue: Array<string | undefined> = [];
  const selectPrompts: Array<{ title: string; options: string[] }> = [];

  const pi = {
    on(event: string, handler: (e: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, opts: RegisteredCmd) {
      commands.set(name, opts);
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(tool.name, tool);
    },
    registerMessageRenderer() {},
    sendMessage(msg: unknown, opts?: unknown) {
      sentMessages.push({ msg, opts });
    },
    appendEntry(customType: string, data?: unknown) {
      const entry = { type: "custom" as const, customType, data };
      entries.push(entry);
      if (activeBranchEntries) activeBranchEntries.push(entry);
    },
    getThinkingLevel() {
      return "low";
    },
  } as unknown as ExtensionAPI;

  registerTeaBuiltinExtensions(pi, env);

  const makeCtx = (
    cwd: string,
    opts: {
      hasUI?: boolean;
      parentModel?: { provider: string; id: string; api?: string; reasoning?: boolean };
      thinkingLevel?: string;
      modelsOverride?: MockModel[];
    } = {},
  ): ExtensionContext => {
    const activeModels = opts.modelsOverride ?? models;
    return {
      cwd,
      mode: "tui",
      hasUI: opts.hasUI ?? false,
      model: opts.parentModel ?? { provider: "parent", id: "parent-main" },
      thinkingLevel: opts.thinkingLevel,
      modelRegistry: {
        getAll: () =>
          activeModels.map((m) => ({
            provider: m.provider,
            id: m.id,
            ...(m.api ? { api: m.api } : {}),
            ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
          })),
        hasConfiguredAuth: (m: { provider: string; id: string }) =>
          activeModels.some((item) => item.provider === m.provider && item.id === m.id && item.authed),
      },
      sessionManager: {
        getSessionId: () => "override-test-session",
        getEntries: () => [...entries],
        getBranch: () => [...(activeBranchEntries ?? entries)],
      },
      ui: {
        notify: (message: string, level = "info") => {
          notifications.push({ message, level });
        },
        select: async (title: string, options: string[]) => {
          selectPrompts.push({ title, options });
          return selectQueue.shift();
        },
        setStatus: (key: string, text: string | undefined) => {
          if (text === undefined) statuses.delete(key);
          else statuses.set(key, text);
        },
        setWidget: () => {},
        setFooter: () => {},
      },
    } as unknown as ExtensionContext;
  };

  const emit = async (eventName: string, event: unknown, ctx: ExtensionContext) => {
    for (const h of handlers.get(eventName) ?? []) {
      await h(event, ctx);
    }
  };

  const runCmd = async (name: string, args: string, ctx: ExtensionContext) => {
    const cmd = commands.get(name);
    if (!cmd) throw new Error(`Missing command ${name}`);
    await cmd.handler(args, ctx);
  };

  const setActiveBranch = (nextBranch: Array<{ type: "custom"; customType: string; data: unknown }> | null) => {
    activeBranchEntries = nextBranch ? [...nextBranch] : null;
  };

  return {
    commands,
    tools,
    entries,
    sentMessages,
    notifications,
    statuses,
    selectQueue,
    selectPrompts,
    setActiveBranch,
    makeCtx,
    emit,
    runCmd,
  };
}

function setupAgentsFixture() {
  const teaHome = makeTempDir("tea-ov-home-");
  const repo = makeTempDir("tea-ov-repo-");
  const agentsDir = join(repo, "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, "review.md"), "---\nname: review\ndescription: Reviewer\n---\nReview code.\n", "utf8");
  writeFileSync(join(agentsDir, "helper.md"), "---\nname: helper\ndescription: Helper\n---\nHelp read-only.\n", "utf8");
  writeFileSync(
    join(teaHome, "tea.config.json"),
    JSON.stringify({
      mounts: { agents: [agentsDir] },
      team: {
        worker: { model: "prov/cfg-default", effort: "low" },
      },
      subagents: {
        defaultCapability: "readonly",
        profiles: {
          review: { capability: "readonly-shell", model: "prov/review-cfg", effort: "high" },
          helper: { capability: "readonly" },
        },
      },
    }),
    "utf8",
  );
  return { teaHome, repo };
}

const DEFAULT_MODELS: MockModel[] = [
  { provider: "parent", id: "parent-main", authed: true },
  { provider: "prov", id: "cfg-default", authed: true },
  { provider: "prov", id: "review-cfg", authed: true },
  { provider: "prov", id: "session-default", authed: true },
  { provider: "prov", id: "review-session", authed: true },
  { provider: "prov", id: "helper-session", authed: true },
  { provider: "unauth", id: "locked-model", authed: false },
];

async function runPreAbortedSubagent(
  tools: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
) {
  const controller = new AbortController();
  controller.abort();
  const tool = tools.get("subagent")!;
  return (await tool.execute("t", params, controller.signal, undefined, ctx)) as {
    isError?: boolean;
    content: Array<{ text: string }>;
    details?: { model?: string; effort?: string; effortPolicy?: string };
  };
}

describe("session & persistent /agents model and /agents effort commands", () => {
  it("enforces 5-level precedence independently for model and effort across single and parallel subagents", async () => {
    const { teaHome, repo } = setupAgentsFixture();
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createOverrideHarness(env, DEFAULT_MODELS);
    const ctx = h.makeCtx(repo, { thinkingLevel: "minimal" });
    expect(h.commands.has("agents")).toBe(true);
    expect(h.commands.has("subagent")).toBe(false);
    expect(h.commands.has("subagent-model")).toBe(false);
    expect(h.commands.has("subagent-effort")).toBe(false);

    // Baseline: team.worker applies to built-in @worker; profile config applies to @review; non-role @helper inherits parent
    const baseWorker = await runPreAbortedSubagent(h.tools, { agent: "worker", prompt: "code" }, ctx);
    expect(baseWorker.details?.model).toBe("prov/cfg-default");
    expect(baseWorker.details?.effort).toBe("low");
    expect(baseWorker.details?.effortPolicy).toBe("config_default");

    const baseHelper = await runPreAbortedSubagent(h.tools, { agent: "helper", prompt: "read" }, ctx);
    expect(baseHelper.details?.model).toBe("parent/parent-main");
    expect(baseHelper.details?.effort).toBe("minimal");
    expect(baseHelper.details?.effortPolicy).toBe("inherit_parent");

    const baseReview = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(baseReview.details?.model).toBe("prov/review-cfg");
    expect(baseReview.details?.effort).toBe("high");
    expect(baseReview.details?.effortPolicy).toBe("profile_override");

    // Set session default model & effort -> affects @helper / default, does NOT override @review's profile config
    await h.runCmd("agents", "model prov/session-default", ctx);
    await h.runCmd("agents", "effort medium", ctx);

    const defHelper = await runPreAbortedSubagent(h.tools, { agent: "helper", prompt: "read" }, ctx);
    expect(defHelper.details?.model).toBe("prov/session-default");
    expect(defHelper.details?.effort).toBe("medium");
    expect(defHelper.details?.effortPolicy).toBe("session_override");

    const stillReview = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(stillReview.details?.model).toBe("prov/review-cfg");
    expect(stillReview.details?.effort).toBe("high");

    // Override @review model only -> model changes, effort keeps profile config ("high")
    await h.runCmd("agents", "model @review prov/review-session", ctx);
    const reviewModelOverridden = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(reviewModelOverridden.details?.model).toBe("prov/review-session");
    expect(reviewModelOverridden.details?.effort).toBe("high");

    // Override @review effort -> takes highest precedence
    await h.runCmd("agents", "effort @review xhigh", ctx);
    const reviewBoth = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(reviewBoth.details?.model).toBe("prov/review-session");
    expect(reviewBoth.details?.effort).toBe("xhigh");
    expect(reviewBoth.details?.effortPolicy).toBe("session_override");

    // Verify parallel_readonly_subagents honors the exact same precedence
    const preAborted = new AbortController();
    preAborted.abort();
    const parRes = (await h.tools.get("parallel_readonly_subagents")!.execute(
      "p1",
      {
        tasks: [
          { agent: "helper", prompt: "p-helper" },
          { agent: "review", prompt: "p-review" },
        ],
      },
      preAborted.signal,
      undefined,
      ctx,
    )) as { details?: { results?: Array<{ result: { model?: string; effort?: string } }> } };
    expect(parRes.details?.results?.[0]?.result.model).toBe("prov/session-default");
    expect(parRes.details?.results?.[0]?.result.effort).toBe("medium");
    expect(parRes.details?.results?.[1]?.result.model).toBe("prov/review-session");
    expect(parRes.details?.results?.[1]?.result.effort).toBe("xhigh");

    // `clear` clears default slot only; @review override remains intact; effort remains intact
    await h.runCmd("agents", "model clear", ctx);
    const afterDefaultClearHelper = await runPreAbortedSubagent(h.tools, { agent: "helper", prompt: "read" }, ctx);
    expect(afterDefaultClearHelper.details?.model).toBe("parent/parent-main");
    expect(afterDefaultClearHelper.details?.effort).toBe("medium");
    const afterDefaultClearReview = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(afterDefaultClearReview.details?.model).toBe("prov/review-session");

    // `clear --all` clears all model overrides without touching effort overrides
    await h.runCmd("agents", "model clear --all", ctx);
    const afterAllModelClear = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(afterAllModelClear.details?.model).toBe("prov/review-cfg");
    expect(afterAllModelClear.details?.effort).toBe("xhigh");

    // Clearing session effort overrides causes an anonymous default subagent (no `agent`) to inherit parent model & thinkingLevel
    await h.runCmd("agents", "effort clear --all", ctx);
    const inheritedAnon = await runPreAbortedSubagent(h.tools, { prompt: "anonymous task" }, ctx);
    expect(inheritedAnon.details?.model).toBe("parent/parent-main");
    expect(inheritedAnon.details?.effort).toBe("minimal");
    expect(inheritedAnon.details?.effortPolicy).toBe("inherit_parent");
  });

  it("fails closed on invalid/unauthenticated models, invalid effort, unknown roles, and revoked auth at dispatch time", async () => {
    const { teaHome, repo } = setupAgentsFixture();
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createOverrideHarness(env, DEFAULT_MODELS);
    const ctx = h.makeCtx(repo);

    await h.runCmd("agents", "model unauth/locked-model", ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toContain("no configured authentication");

    await h.runCmd("agents", "model @ghost prov/session-default", ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toContain('Unknown subagent role "@ghost"');

    await h.runCmd("agents", "effort turbo", ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toContain('Invalid subagent effort "turbo"');

    // Valid at set time, then auth is revoked before subagent dispatch -> MUST fail closed (no parent fallback)
    await h.runCmd("agents", "model prov/session-default", ctx);
    const revokedCtx = h.makeCtx(repo, {
      modelsOverride: DEFAULT_MODELS.map((m) =>
        m.id === "session-default" ? { ...m, authed: false } : m,
      ),
    });
    const dispatchRes = await runPreAbortedSubagent(h.tools, { agent: "helper", prompt: "read" }, revokedCtx);
    expect(dispatchRes.isError).toBe(true);
    expect(dispatchRes.content[0]?.text).toContain("no configured authentication");
  });

  it("persists to shared tea.config.json (--save) and tea.local.json (--save=local) and warns on layer shadowing", async () => {
    const { teaHome, repo } = setupAgentsFixture();
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createOverrideHarness(env, DEFAULT_MODELS);
    const ctx = h.makeCtx(repo);

    // Save @helper model to shared tea.config.json
    await h.runCmd("agents", "model @helper prov/helper-session --save", ctx);
    const sharedCfg = JSON.parse(readFileSync(join(teaHome, "tea.config.json"), "utf8")) as {
      subagents: { profiles: Record<string, { model?: string; capability?: string }> };
    };
    expect(sharedCfg.subagents.profiles.helper?.model).toBe("prov/helper-session");
    expect(sharedCfg.subagents.profiles.helper?.capability).toBe("readonly");
    // Session status badge stays clean because persisted config directly governs it
    expect(h.statuses.get("tea-subagent-overrides")).toBeUndefined();

    // Save local override to tea.local.json -> wins over tea.config.json
    await h.runCmd("agents", "model @helper prov/session-default --save=local", ctx);
    const localCfg = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as {
      subagents: { profiles: Record<string, { model?: string }> };
    };
    expect(localCfg.subagents.profiles.helper?.model).toBe("prov/session-default");

    const res = await runPreAbortedSubagent(h.tools, { agent: "helper", prompt: "read" }, ctx);
    expect(res.details?.model).toBe("prov/session-default");

    // Updating shared while local still overrides prints shadowing note
    await h.runCmd("agents", "model @helper prov/review-cfg --save", ctx);
    expect(h.notifications.at(-1)?.message).toContain("tea.local.json overrides this");

    // Clearing local falls back to shared config
    await h.runCmd("agents", "model @helper clear --save=local", ctx);
    expect(h.notifications.at(-1)?.message).toContain("tea.config.json still sets");
    const afterLocalClear = await runPreAbortedSubagent(h.tools, { agent: "helper", prompt: "read" }, ctx);
    expect(afterLocalClear.details?.model).toBe("prov/review-cfg");
  });

  it("supports TUI two-step interactive picker (value -> session/shared/local) and updates catalog/status/completions", async () => {
    const { teaHome, repo } = setupAgentsFixture();
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createOverrideHarness(env, DEFAULT_MODELS);
    const ctx = h.makeCtx(repo, { hasUI: true });

    await h.emit("session_start", { type: "session_start" }, ctx);

    // Completions populated after session_start under /agents
    const topComps = h.commands.get("agents")!.getArgumentCompletions!("m") ?? [];
    expect(topComps.some((c) => c.value === "model")).toBe(true);
    const modelComps = h.commands.get("agents")!.getArgumentCompletions!("model @r") ?? [];
    expect(modelComps.some((c) => c.value === "model @review")).toBe(true);
    const roleModelComps = h.commands.get("agents")!.getArgumentCompletions!("model @review prov/s") ?? [];
    expect(roleModelComps.some((c) => c.value === "model @review prov/session-default")).toBe(true);
    const effortComps = h.commands.get("agents")!.getArgumentCompletions!("effort xh") ?? [];
    expect(effortComps.some((c) => c.value === "effort xhigh")).toBe(true);

    // Interactive picker: select model for @review -> cascade effort (keep current) -> choose "Current session only"
    h.selectQueue.push("prov/review-session", "(keep current effort)", "Current session only");
    await h.runCmd("agents", "model @review", ctx);
    expect(h.statuses.get("tea-subagent-overrides")).toBe("[subagent: @review=review-session]");

    // Interactive picker: select effort for @helper -> choose "Save to tea.local.json (local override)"
    h.selectQueue.push("max", "Save to tea.local.json (local override)");
    await h.runCmd("agents", "effort @helper", ctx);
    const localCfg = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as {
      subagents?: { profiles?: Record<string, { effort?: string }> };
    };
    expect(localCfg.subagents?.profiles?.helper?.effort).toBe("max");

    // before_agent_start injects updated [tea-agents] catalog idempotently
    const sections: Record<string, string> = {};
    await h.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    expect(sections.tea_agents).toContain("helper [readonly, effort=max]");
    expect(sections.tea_agents).toContain("review [readonly-shell, model=prov/review-session, effort=high]");

    // Simulate reload: session_start restores status badge from persisted session entries
    h.statuses.clear();
    await h.emit("session_start", { type: "session_start" }, ctx);
    expect(h.statuses.get("tea-subagent-overrides")).toBe("[subagent: @review=review-session]");

    // Esc / cancel on save step makes no mutation
    h.selectQueue.push("prov/helper-session", "high", undefined);
    await h.runCmd("agents", "model @helper", ctx);
    expect(h.statuses.get("tea-subagent-overrides")).toBe("[subagent: @review=review-session]");
  });

  it("scopes tea-subagent-overrides to active getBranch() and resyncs status, dispatch, and catalog on session_tree", async () => {
    const { teaHome, repo } = setupAgentsFixture();
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createOverrideHarness(env, DEFAULT_MODELS);
    const ctx = h.makeCtx(repo);

    // Branch A: override @review model & effort
    await h.runCmd("agents", "model @review prov/review-session", ctx);
    await h.runCmd("agents", "effort @review xhigh", ctx);
    expect(h.statuses.get("tea-subagent-overrides")).toContain("@review=review-session");

    const sectionsA: Record<string, string> = {};
    await h.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "branch A",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections: sectionsA },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    await h.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
    expect(sectionsA.tea_agents).toContain("review [readonly-shell, model=prov/review-session, effort=xhigh]");

    // Switch to Branch B (empty overrides, while Branch A entries remain in getEntries())
    h.setActiveBranch([]);
    await h.emit("session_tree", { type: "session_tree" }, ctx);

    expect(h.statuses.get("tea-subagent-overrides")).toBeUndefined();
    const branchBDispatch = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(branchBDispatch.details?.model).toBe("prov/review-cfg");
    expect(branchBDispatch.details?.effort).toBe("high");

    const sectionsB: Record<string, string> = {};
    await h.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "branch B",
        systemPrompt: "BASE",
        systemPromptOptions: { cwd: repo, contextFiles: [], skills: [], sections: sectionsB },
      } as unknown as BeforeAgentStartEvent,
      ctx,
    );
    expect(sectionsB.tea_agents).toContain("review [readonly-shell, model=prov/review-cfg, effort=high]");
  });

  it("enforces background capability ceiling on subagent tool and /agents bg, and strips sessionId/messages from persisted details", async () => {
    const teaHome = makeTempDir("tea-bg-gate-home-");
    const repo = makeTempDir("tea-bg-gate-repo-");
    const agentsDir = join(repo, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "writer.md"), "---\nname: writer\ndescription: Writer\n---\nWrite.\n", "utf8");
    writeFileSync(join(agentsDir, "runner.md"), "---\nname: runner\ndescription: Runner\n---\nRun shell.\n", "utf8");
    writeFileSync(join(agentsDir, "reader.md"), "---\nname: reader\ndescription: Reader\n---\nRead only.\n", "utf8");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { agents: [agentsDir] },
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            writer: { capability: "write" },
            runner: { capability: "shell" },
            reader: { capability: "readonly" },
          },
        },
      }),
      "utf8",
    );

    const h = createOverrideHarness({ ...process.env, TEA_HOME: teaHome }, DEFAULT_MODELS);
    const ctx = h.makeCtx(repo);
    const subagentTool = h.tools.get("subagent")!;

    // Tool-level background: true rejects write and shell roles fail-closed
    const writeBg = (await subagentTool.execute(
      "bg-w",
      { agent: "writer", prompt: "edit files", background: true },
      undefined,
      undefined,
      ctx,
    )) as { isError?: boolean; content: Array<{ text: string }> };
    expect(writeBg.isError).toBe(true);
    expect(writeBg.content[0]?.text).toContain("only supports readonly and readonly-shell");

    const shellBg = (await subagentTool.execute(
      "bg-s",
      { agent: "runner", prompt: "run cmd", background: true },
      undefined,
      undefined,
      ctx,
    )) as { isError?: boolean; content: Array<{ text: string }> };
    expect(shellBg.isError).toBe(true);
    expect(shellBg.content[0]?.text).toContain("only supports readonly and readonly-shell");

    // End-to-end /agents bg rejects shell & write roles with warning notification
    h.notifications.length = 0;
    await h.runCmd("agents", "bg @writer edit files", ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toContain("only supports readonly and readonly-shell");

    await h.runCmd("agents", "bg @runner run cmd", ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toContain("only supports readonly and readonly-shell");

    // Tool-level background: true accepts readonly role and returns running_background details
    const okBg = (await subagentTool.execute(
      "bg-r",
      { agent: "reader", prompt: "inspect repo", background: true },
      undefined,
      undefined,
      ctx,
    )) as { isError?: boolean; details?: { status?: string; bgId?: string; role?: string; capability?: string } };
    expect(okBg.isError).toBeUndefined();
    expect(okBg.details).toMatchObject({ status: "running_background", role: "reader", capability: "readonly" });
    expect(typeof okBg.details?.bgId).toBe("string");
    await h.emit("session_shutdown", { type: "session_shutdown" }, ctx);

    // Same-turn message_end with multiple readonly subagents auto-backgrounds the earlier call via extension hook
    await h.emit("session_start", { type: "session_start" }, ctx);
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "auto-1", name: "subagent", arguments: { agent: "reader", prompt: "inspect 1" } },
            { type: "toolCall", id: "auto-2", name: "subagent", arguments: { agent: "reader", prompt: "inspect 2" } },
          ],
        },
      },
      ctx,
    );
    const autoBg = (await subagentTool.execute(
      "auto-1",
      { agent: "reader", prompt: "inspect 1" },
      undefined,
      undefined,
      ctx,
    )) as { isError?: boolean; details?: { status?: string; autoBackgrounded?: boolean; role?: string; capability?: string } };
    expect(autoBg.isError).toBeUndefined();
    expect(autoBg.details).toMatchObject({
      status: "running_background",
      autoBackgrounded: true,
      role: "reader",
      capability: "readonly",
    });
    await h.emit("turn_end", { type: "turn_end" }, ctx);
    // After turn_end clears the batch, invoking auto-1 must enter foreground (calling onUpdate) rather than auto-backgrounding
    const afterTurnAbort = new AbortController();
    let sawForegroundProgress = false;
    const afterTurnRes = (await subagentTool.execute(
      "auto-1",
      { agent: "reader", prompt: "inspect after turn_end" },
      afterTurnAbort.signal,
      () => {
        sawForegroundProgress = true;
        afterTurnAbort.abort();
      },
      ctx,
    )) as { details?: { status?: string; autoBackgrounded?: boolean } };
    expect(sawForegroundProgress).toBe(true);
    expect(afterTurnRes.details?.autoBackgrounded).toBeUndefined();
    expect(afterTurnRes.details?.status).not.toBe("running_background");
    await h.emit("session_shutdown", { type: "session_shutdown" }, ctx);

    // persistRunHistory preserves sessionId in historyStore while stripping both sessionId and messages from public details
    const store = new SubagentRunHistoryStore();
    const publicRes = persistRunHistory(
      store,
      {
        status: "completed",
        summary: "done",
        turnsUsed: 1,
        durationMs: 100,
        toolsAllowed: ["read"],
        capability: "readonly",
        agent: "reader",
        loadedSkills: [],
        mutated: false,
        sessionId: "secret-child-session-id",
        messages: [{ role: "user", content: "hi" }],
      },
      { prompt: "inspect", cwd: repo },
    );
    expect(publicRes.sessionId).toBeUndefined();
    expect(publicRes.messages).toBeUndefined();
    expect(publicRes.runId).toBeDefined();
    expect(store.get(publicRes.runId!)?.sessionId).toBe("secret-child-session-id");

    // Manual /agents slash result card also strips sessionId and messages from details
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedCtx = { ...ctx, signal: preAborted.signal } as ExtensionContext;
    const preAbortedTool = (await subagentTool.execute(
      "fg-strip",
      { agent: "reader", prompt: "inspect" },
      preAborted.signal,
      undefined,
      preAbortedCtx,
    )) as { details?: { sessionId?: string; messages?: unknown } };
    expect(preAbortedTool.details?.sessionId).toBeUndefined();
    expect(preAbortedTool.details?.messages).toBeUndefined();

    h.sentMessages.length = 0;
    await h.runCmd("agents", "@reader inspect", preAbortedCtx);
    expect(h.sentMessages).toHaveLength(1);
    const cardDetails = (h.sentMessages[0]?.msg as { details?: { sessionId?: string; messages?: unknown } })?.details;
    expect(cardDetails?.sessionId).toBeUndefined();
    expect(cardDetails?.messages).toBeUndefined();

    // precomputeSubagentContext memoizes getExternalMounts() across multiple prepareSubagentRequest calls
    const skillsDir = join(repo, "skills");
    mkdirSync(join(skillsDir, "audit-skill"), { recursive: true });
    writeFileSync(join(skillsDir, "audit-skill", "SKILL.md"), "---\nname: audit-skill\n---\n# Audit\n", "utf8");
    const effective = {
      mounts: { rules: [], skills: [skillsDir], agents: [agentsDir], packs: [], skillTiers: [] },
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      subagents: { defaultCapability: "readonly" as const, profiles: {} },
      bundledExtensions: { plan: true },
      models: { groups: [] },
    } as never;
    const pre = precomputeSubagentContext(ctx, effective, teaHome);
    let mountCalls = 0;
    const origGet = pre.getExternalMounts;
    pre.getExternalMounts = () => { mountCalls += 1; return origGet(); };
    const mounted = { agents: [], byName: new Map(), warnings: [] };
    const r1 = prepareSubagentRequest({ task: { prompt: "a", skills: ["audit-skill"] }, mode: "readonly-ceiling", teaHome, effective, mounted, readonlyModeEnabled: true, ctx, precomputed: pre });
    const r2 = prepareSubagentRequest({ task: { prompt: "b", skills: ["audit-skill"] }, mode: "readonly-ceiling", teaHome, effective, mounted, readonlyModeEnabled: true, ctx, precomputed: pre });
    expect(r1.ok && r1.request.grantedSkills?.map((s) => s.name)).toEqual(["audit-skill"]);
    expect(r2.ok && r2.request.grantedSkills?.map((s) => s.name)).toEqual(["audit-skill"]);
    expect(mountCalls).toBe(2);
    // Underlying resolveExternalMounts result is memoized by reference
    expect(origGet()).toBe(origGet());
  });

  it("unwraps virtual session routes across subagents, parallel clamp, /agents status/dashboard/picker, and effort inspection", async () => {
    const teaHome = makeTempDir("tea-route-sub-home-");
    const repo = makeTempDir("tea-route-sub-repo-");
    const agentsDir = join(repo, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "reader.md"), "---\nname: reader\ndescription: Reader\n---\nInspect.\n", "utf8");
    writeFileSync(join(agentsDir, "writer.md"), "---\nname: writer\ndescription: Writer\n---\nEdit.\n", "utf8");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { agents: [agentsDir] },
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            reader: { capability: "readonly-shell" },
            writer: { capability: "write" },
          },
        },
        routing: {
          routes: [
            {
              id: "auto",
              name: "Auto Router",
              economy: { model: "prov/eco", effort: "low" },
              primary: { model: "prov/pri", effort: "high" },
            },
          ],
        },
      }),
      "utf8",
    );

    const routeModels: MockModel[] = [
      { provider: "prov", id: "eco", authed: true, api: "openai-responses", reasoning: false },
      { provider: "prov", id: "pri", authed: true, api: "anthropic-messages", reasoning: true },
      { provider: VIRTUAL_ROUTE_PROVIDER, id: "auto", authed: true, api: VIRTUAL_MODEL_API, reasoning: false },
    ];
    const virtualParent = { provider: VIRTUAL_ROUTE_PROVIDER, id: "auto", api: VIRTUAL_MODEL_API, reasoning: false };
    const env = { ...process.env, TEA_HOME: teaHome };
    const h = createOverrideHarness(env, routeModels);
    const ctx = h.makeCtx(repo, { hasUI: true, parentModel: virtualParent, thinkingLevel: "off" });
    await h.emit("session_start", { type: "session_start" }, ctx);

    // 1. Subagent execution unwraps economy for readonly-shell and primary for write, inheriting tier effort (not dummy "off")
    const readerRes = await runPreAbortedSubagent(h.tools, { agent: "reader", prompt: "inspect" }, ctx);
    expect(readerRes.details?.model).toBe("prov/eco");
    expect(readerRes.details?.effort).toBe("low");
    expect(readerRes.details?.effortPolicy).toBe("inherit_parent");

    const writerRes = await runPreAbortedSubagent(h.tools, { agent: "writer", prompt: "edit" }, ctx);
    expect(writerRes.details?.model).toBe("prov/pri");
    expect(writerRes.details?.effort).toBe("high");
    expect(writerRes.details?.effortPolicy).toBe("inherit_parent");

    // 2. parallel_readonly_subagents clamps @writer to readonly-shell BEFORE unwrapping -> economy model & effort
    const preAborted = new AbortController();
    preAborted.abort();
    const parRes = (await h.tools.get("parallel_readonly_subagents")!.execute(
      "p-route",
      { tasks: [{ agent: "writer", prompt: "read only check" }] },
      preAborted.signal,
      undefined,
      ctx,
    )) as { details?: { results?: Array<{ result: { model?: string; effort?: string } }> } };
    expect(parRes.details?.results?.[0]?.result.model).toBe("prov/eco");
    expect(parRes.details?.results?.[0]?.result.effort).toBe("low");

    // 3. /agents model status & effort status reflect unwrapped models and efforts per role capability
    await h.runCmd("agents", "model status", ctx);
    const modelStatus = h.notifications.at(-1)?.message ?? "";
    expect(modelStatus).toContain("- default: prov/eco (inherit parent)");
    expect(modelStatus).toContain("- @reader: prov/eco (inherit parent)");
    expect(modelStatus).toContain("- @writer: prov/pri (inherit parent)");

    await h.runCmd("agents", "effort status", ctx);
    const effortStatus = h.notifications.at(-1)?.message ?? "";
    expect(effortStatus).toContain("- default: low (inherit parent)");
    expect(effortStatus).toContain("- @reader: low (inherit parent)");
    expect(effortStatus).toContain("- @writer: high (inherit parent)");

    // 4. Dashboard data matches unwrapped physical models and tier efforts
    const runtime = loadSubagentRuntimeContext(repo, env);
    const dash = buildSubagentDashboardData({
      ctx,
      effective: runtime.effective,
      mounted: runtime.mounted,
      historyStore: new SubagentRunHistoryStore(),
      bgManager: new BackgroundSubagentManager(new Map()),
    });
    expect(dash.agents.find((a) => a.isDefault)).toMatchObject({ modelLabel: "prov/eco", effortLabel: "low" });
    expect(dash.agents.find((a) => a.name === "reader")).toMatchObject({ modelLabel: "prov/eco", effortLabel: "low" });
    expect(dash.agents.find((a) => a.name === "writer")).toMatchObject({ modelLabel: "prov/pri", effortLabel: "high" });

    // 5. Completions include tea/auto (Tea smart routes are supported for subagents); explicit /agents model tea/auto succeeds while unknown routes fail closed
    const comps = h.commands.get("agents")!.getArgumentCompletions!("model ") ?? [];
    expect(comps.some((c) => c.value === "model tea/auto")).toBe(true);
    expect(comps.some((c) => c.value === "model prov/eco")).toBe(true);

    await h.runCmd("agents", "model tea/nonexistent-route", ctx);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toMatch(/unknown smart route/i);

    h.selectPrompts.length = 0;
    h.selectQueue.push(undefined);
    await pickSubagentModelWithEffortCascade({
      ctx,
      title: "Pick subagent model",
      targetLabel: "default subagents",
      customGroups: [],
      clearLabel: "clear",
      env,
    });
    expect(h.selectPrompts[0]?.options.some((opt) => opt.includes("tea/auto"))).toBe(false);
    expect(h.selectPrompts[0]?.options.some((opt) => opt.includes("prov/eco"))).toBe(true);

    // 6. resolveTargetSubagentEfforts inspects unwrapped physical model reasoning capabilities
    expect(
      resolveTargetSubagentEfforts(ctx, undefined, { routingRoutes: runtime.effective.routing.routes, capability: "readonly" }),
    ).toEqual(["off"]);
    expect(
      resolveTargetSubagentEfforts(ctx, undefined, { routingRoutes: runtime.effective.routing.routes, capability: "write" }),
    ).toContain("high");
  });

  it("unwraps virtual session routes for /btw modes (model + effort) and fails closed on broken routes", async () => {
    const teaHome = makeTempDir("tea-route-btw-home-");
    const repo = makeTempDir("tea-route-btw-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Auto Router",
              economy: { model: "prov/eco", effort: "low" },
              primary: { model: "prov/pri", effort: "high" },
            },
            {
              id: "no-effort",
              name: "No Effort Router",
              economy: { model: "prov/eco" },
              primary: { model: "prov/pri" },
            },
          ],
        },
      }),
      "utf8",
    );

    const ecoModel = { provider: "prov", id: "eco", api: "openai-responses", reasoning: true };
    const priModel = { provider: "prov", id: "pri", api: "anthropic-messages", reasoning: true };
    const virtualAuto = { provider: VIRTUAL_ROUTE_PROVIDER, id: "auto", api: VIRTUAL_MODEL_API, reasoning: false };
    const virtualNoEffort = { provider: VIRTUAL_ROUTE_PROVIDER, id: "no-effort", api: VIRTUAL_MODEL_API, reasoning: false };
    const virtualMissing = { provider: VIRTUAL_ROUTE_PROVIDER, id: "missing", api: VIRTUAL_MODEL_API, reasoning: false };
    const allModels = [ecoModel, priModel, virtualAuto, virtualNoEffort, virtualMissing];
    const registry = {
      getAll: () => allModels,
      hasConfiguredAuth: (m: { provider: string; id: string }) => m.provider === "prov" || m.provider === VIRTUAL_ROUTE_PROVIDER,
    };

    const env = { ...process.env, TEA_HOME: teaHome };
    const commands = new Map<string, RegisteredCmd>();
    const pi = {
      on() { return () => {}; },
      registerCommand(name: string, opts: RegisteredCmd) { commands.set(name, opts); },
      registerShortcut() {},
      sendUserMessage() {},
      getThinkingLevel: () => "medium",
    } as unknown as ExtensionAPI;

    const makeBtwCtx = (model: unknown): ExtensionContext => ({
      cwd: repo,
      mode: "print",
      hasUI: false,
      model,
      modelRegistry: registry,
      sessionManager: { getEntries: () => [], getBranch: () => [], getLeafId: () => null },
      ui: { notify: () => {} },
    }) as unknown as ExtensionContext;

    // Direct helper check: tier without explicit effort falls back to pi.getThinkingLevel()
    const noEffortResolved = resolveBtwSessionModelAndEffort({
      ctx: makeBtwCtx(virtualNoEffort),
      mode: "readonly",
      routes: loadSubagentRuntimeContext(repo, env).effective.routing.routes,
      pi,
    });
    expect(noEffortResolved).toEqual({ ok: true, model: ecoModel, thinkingLevel: "medium" });

    registerBtwExtension(pi, env);
    const btwCmd = commands.get("btw")!;
    const received: Array<{ mode: string; model: unknown; thinkingLevel?: string }> = [];
    const spy = vi.spyOn(btwSideSession, "createBtwSideSession").mockImplementation(async (opts) => {
      received.push({ mode: opts.mode, model: opts.model, thinkingLevel: opts.thinkingLevel });
      return {
        mode: opts.mode,
        modelId: (opts.model as { id?: string } | undefined)?.id,
        thinkingLevel: opts.thinkingLevel ?? "off",
        ask: async () => "ok",
        abort: async () => {},
        summarize: async () => "sum",
        getExchanges: () => [],
        getActiveToolNames: () => [],
        isBusy: () => false,
        dispose: () => {},
      };
    });

    await btwCmd.handler("ask check this", makeBtwCtx(virtualAuto));
    await btwCmd.handler("deep question", makeBtwCtx(virtualAuto));
    await btwCmd.handler("tangent side topic", makeBtwCtx(virtualAuto));

    expect(received).toEqual([
      { mode: "readonly", model: ecoModel, thinkingLevel: "low" },
      { mode: "contextual", model: priModel, thinkingLevel: "high" },
      { mode: "tangent", model: priModel, thinkingLevel: "high" },
    ]);

    // Missing/broken virtual route fails closed without calling createBtwSideSession
    const callsBeforeFailure = spy.mock.calls.length;
    await expect(btwCmd.handler("ask broken", makeBtwCtx(virtualMissing))).rejects.toThrow(/missing|route/i);
    expect(spy.mock.calls.length).toBe(callsBeforeFailure);
  });

  it("allows stopping idle manual /agents runs in-session and propagates workspace mutation only in current sessionEpoch", async () => {
    const teaHome = makeTempDir("tea-sub-manual-home-");
    const repo = makeTempDir("tea-sub-manual-repo-");
    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "writer.md"),
      "---\nname: writer\ndescription: Writable test agent\n---\nWrite code.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ mounts: { agents: [agentsDir] } }),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome };
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, RegisteredCmd>();
    const notifications: Array<{ text: string; level: string }> = [];
    const foregroundTracker = new ForegroundSubagentTracker();
    let workspaceMutatedCount = 0;

    const pi = {
      on(event: string, handler: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerCommand(name: string, opts: RegisteredCmd) {
        commands.set(name, opts);
      },
      registerTool() {},
      registerMessageRenderer() {},
      sendMessage() {},
      appendEntry() {},
      getThinkingLevel: () => "medium",
    } as unknown as ExtensionAPI;

    registerSubagentExtension(pi, env, foregroundTracker, () => {
      workspaceMutatedCount += 1;
    });

    const model = { provider: "openai", id: "gpt-5", api: "openai-responses", reasoning: true };
    const mountedWidgets = new Map<string, boolean>();
    const statusBadges = new Map<string, string | undefined>();
    const makeCtx = (): ExtensionContext => ({
      cwd: repo,
      mode: "tui",
      hasUI: true,
      signal: undefined,
      model,
      modelRegistry: {
        getAll: () => [model],
        hasConfiguredAuth: () => true,
      },
      sessionManager: { getEntries: () => [], getBranch: () => [], getLeafId: () => null },
      ui: {
        notify: (text: string, level: string) => { notifications.push({ text, level }); },
        setStatus: (key: string, text: string | undefined) => { statusBadges.set(key, text); },
        setWidget: (key: string, factory: unknown) => { mountedWidgets.set(key, typeof factory === "function"); },
        setEditorText: () => {},
        custom: async <T,>(factory: (tui: { requestRender(): void }, theme: unknown, kb: unknown, done: (v: T) => void) => { handleInput(k: string): void; render(w: number): string[]; dispose?(): void }): Promise<T> => {
          return await new Promise<T>((resolve) => {
            const panel = factory(
              { requestRender() {} },
              { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => s },
              {},
              (val) => resolve(val),
            );
            // Verify x stop is visible in detail view and pressing x stops the foreground run
            const rendered = panel.render(80).join("\n");
            expect(rendered).toContain("x");
            panel.handleInput("x");
            panel.handleInput("\u001b");
            panel.handleInput("\u001b");
          });
        },
      },
    }) as unknown as ExtensionContext;

    const agentsCmd = commands.get("agents")!;
    let capturedAbortSignal: AbortSignal | undefined;
    let resolveRun: ((res: subagentPolicy.SubagentResult) => void) | undefined;
    let signalRunEntered: (() => void) | undefined;
    let runEntered = new Promise<void>((r) => { signalRunEntered = r; });
    const armNextRun = () => {
      capturedAbortSignal = undefined;
      resolveRun = undefined;
      runEntered = new Promise<void>((r) => { signalRunEntered = r; });
    };
    const spy = vi.spyOn(subagentPolicy, "runSubagent").mockImplementation(async (req) => {
      capturedAbortSignal = req.signal;
      const makeAborted = (): subagentPolicy.SubagentResult => ({
        status: "aborted",
        summary: "",
        turnsUsed: 1,
        durationMs: 10,
        toolsAllowed: ["read", "write"],
        capability: req.capability ?? "write",
        agent: req.agentName,
        loadedSkills: [],
        mutated: false,
      });
      if (req.signal?.aborted) {
        signalRunEntered?.();
        return makeAborted();
      }
      return await new Promise<subagentPolicy.SubagentResult>((resolve) => {
        resolveRun = resolve;
        signalRunEntered?.();
        req.signal?.addEventListener("abort", () => resolve(makeAborted()), { once: true });
      });
    });

    // 1) Idle manual /agents run is stoppable via /agents dashboard (x) and /agents stop completions
    const ctx1 = makeCtx();
    armNextRun();
    const firstRunPromise = agentsCmd.handler("@writer slow task", ctx1);
    await runEntered;
    expect(foregroundTracker.listRunning()).toHaveLength(1);
    const runningItem = foregroundTracker.listRunning()[0]!;
    expect(runningItem.stoppable).toBe(true);
    expect(mountedWidgets.get("tea-subagents")).toBe(true);
    expect(statusBadges.get("tea-subagents-active")).toBeUndefined();
    const stopCompletions = agentsCmd.getArgumentCompletions?.("stop ") ?? [];
    expect(stopCompletions.some((c) => c.value === `stop ${runningItem.id}`)).toBe(true);

    // Open dashboard focused on the running fg id and press x to stop it
    await agentsCmd.handler(`history ${runningItem.id}`, ctx1);
    await firstRunPromise;
    expect(mountedWidgets.get("tea-subagents")).toBe(false);
    expect(capturedAbortSignal?.aborted).toBe(true);
    expect(workspaceMutatedCount).toBe(0);

    // 2) Second idle manual /agents run stopped via `/agents stop <fg-id>`
    armNextRun();
    const secondRunPromise = agentsCmd.handler("@writer stop by command", ctx1);
    await runEntered;
    expect(foregroundTracker.listRunning()).toHaveLength(1);
    const fg2 = foregroundTracker.listRunning()[0]!;
    await agentsCmd.handler(`stop ${fg2.id}`, ctx1);
    await secondRunPromise;
    expect(capturedAbortSignal?.aborted).toBe(true);

    // 2b) Pre-entry abort (stopping immediately upon tracker registration before runSubagent settles) must never deadlock
    armNextRun();
    const preAbortRun = agentsCmd.handler("@writer pre-entry abort", ctx1);
    await vi.waitFor(() => {
      expect(foregroundTracker.listRunning()).toHaveLength(1);
    });
    const fgPre = foregroundTracker.listRunning()[0]!;
    await agentsCmd.handler(`stop ${fgPre.id}`, ctx1);
    await preAbortRun;
    expect(foregroundTracker.listRunning()).toHaveLength(0);

    // 3) Mutating manual /agents run in current sessionEpoch propagates to onWorkspaceMutated
    spy.mockImplementationOnce(async (req) => ({
      status: "completed",
      summary: "Edited file.",
      turnsUsed: 1,
      durationMs: 12,
      toolsAllowed: ["read", "write"],
      capability: req.capability ?? "write",
      agent: req.agentName,
      loadedSkills: [],
      mutated: true,
      messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "done" }] as unknown as subagentPolicy.SubagentResult["messages"],
    }));
    await agentsCmd.handler("@writer update readme", ctx1);
    expect(workspaceMutatedCount).toBe(1);

    // 4) Mutating `/agents resume` run in current sessionEpoch also propagates to onWorkspaceMutated
    const resumeCompletions = agentsCmd.getArgumentCompletions?.("resume ") ?? [];
    const writerResumeToken = resumeCompletions.find((c) => c.value.startsWith("resume writer-"))?.value.slice("resume ".length);
    expect(writerResumeToken).toMatch(/^writer-4-[0-9a-f]{6}$/);
    spy.mockImplementationOnce(async (req) => ({
      status: "completed",
      summary: "Resumed edit.",
      turnsUsed: 1,
      durationMs: 12,
      toolsAllowed: ["read", "write"],
      capability: req.capability ?? "write",
      agent: req.agentName,
      loadedSkills: [],
      mutated: true,
    }));
    await agentsCmd.handler(`resume #${writerResumeToken} apply follow-up`, ctx1);
    expect(workspaceMutatedCount).toBe(2);

    // 5) Stale manual /agents run completing after session_start does NOT mark new session mutated
    armNextRun();
    const stalePromise = agentsCmd.handler("@writer stale mutation", ctx1);
    await runEntered;
    expect(foregroundTracker.listRunning()).toHaveLength(1);
    const resolveStale = resolveRun!;
    for (const h of handlers.get("session_start") ?? []) {
      await h({}, ctx1);
    }
    resolveStale({
      status: "completed",
      summary: "Late edit.",
      turnsUsed: 1,
      durationMs: 15,
      toolsAllowed: ["read", "write"],
      capability: "write",
      agent: "writer",
      loadedSkills: [],
      mutated: true,
    });
    await stalePromise;
    expect(workspaceMutatedCount).toBe(2);
  });
});
