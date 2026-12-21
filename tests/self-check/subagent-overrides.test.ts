import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";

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

interface MockModel {
  provider: string;
  id: string;
  authed: boolean;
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
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: "custom", customType, data });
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
      parentModel?: { provider: string; id: string };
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
        getAll: () => activeModels.map((m) => ({ provider: m.provider, id: m.id })),
        hasConfiguredAuth: (m: { provider: string; id: string }) =>
          activeModels.some((item) => item.provider === m.provider && item.id === m.id && item.authed),
      },
      sessionManager: {
        getSessionId: () => "override-test-session",
        getEntries: () => [...entries],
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

  return { commands, tools, entries, notifications, statuses, selectQueue, selectPrompts, makeCtx, emit, runCmd };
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
      subagents: {
        defaultCapability: "readonly",
        defaultModel: "prov/cfg-default",
        defaultEffort: "low",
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

    // Baseline: config default applies to unconfigured roles; profile config applies to @review
    const baseHelper = await runPreAbortedSubagent(h.tools, { agent: "helper", prompt: "read" }, ctx);
    expect(baseHelper.details?.model).toBe("prov/cfg-default");
    expect(baseHelper.details?.effort).toBe("low");
    expect(baseHelper.details?.effortPolicy).toBe("config_default");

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
    expect(afterDefaultClearHelper.details?.model).toBe("prov/cfg-default");
    expect(afterDefaultClearHelper.details?.effort).toBe("medium");
    const afterDefaultClearReview = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(afterDefaultClearReview.details?.model).toBe("prov/review-session");

    // `clear --all` clears all model overrides without touching effort overrides
    await h.runCmd("agents", "model clear --all", ctx);
    const afterAllModelClear = await runPreAbortedSubagent(h.tools, { agent: "review", prompt: "audit" }, ctx);
    expect(afterAllModelClear.details?.model).toBe("prov/review-cfg");
    expect(afterAllModelClear.details?.effort).toBe("xhigh");

    // Clearing config defaults too causes an anonymous default subagent (no `agent`) to inherit parent model & thinkingLevel
    await h.runCmd("agents", "model clear --save", ctx);
    await h.runCmd("agents", "effort clear --all --save", ctx);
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

    // Interactive picker: select effort -> choose "Save to tea.local.json (local override)"
    h.selectQueue.push("max", "Save to tea.local.json (local override)");
    await h.runCmd("agents", "effort", ctx);
    const localCfg = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as {
      subagents?: { defaultEffort?: string };
    };
    expect(localCfg.subagents?.defaultEffort).toBe("max");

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
    expect(sections.tea_agents).toContain("effort=max");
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
});
