import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExtensionContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VIRTUAL_MODEL_STATE_ENTRY,
  createAgentSessionFromServices,
  createAgentSessionServices,
  createEventBus,
  defineTool,
  resolveCliModel,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VIRTUAL_MODEL_API,
  VIRTUAL_ROUTE_PROVIDER,
  isTeaVirtualRouteModel,
} from "../../src/core/config/routing/config.js";
import { readLatestRouteBranchState } from "../../src/core/config/routing/engine.js";
import { resolveAvailableMainEfforts } from "../../src/extensions/effort-ext.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import { PLAN_STATE_ENTRY_TYPE } from "../../src/extensions/plan/plan-state.js";
import { ROUTE_STATE_CHANGED_EVENT } from "../../src/extensions/router/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface OfflineModelConfig {
  id: string;
  name: string;
  reasoning: boolean;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

function registerOfflineProvider(
  runtime: ModelRuntime,
  providerId: string,
  models: readonly OfflineModelConfig[],
  options?: {
    authenticated?: boolean;
    streamSimple?: (...args: unknown[]) => unknown;
  },
): void {
  const authenticated = options?.authenticated ?? true;
  const catalog = models.map((m) => ({
    id: m.id,
    name: m.name,
    api: "openai-responses" as const,
    provider: providerId,
    baseUrl: "http://127.0.0.1:1",
    reasoning: m.reasoning,
    input: ["text", "image"] as ("text" | "image")[],
    cost: m.cost,
    contextWindow: 128_000,
    maxTokens: 8_192,
  }));
  runtime.registerNativeProvider({
    id: providerId,
    name: providerId,
    auth: authenticated
      ? { apiKey: { name: "Offline Test Key", resolve: async () => ({ auth: { apiKey: "offline-key" }, source: "test" }) } }
      : {},
    getModels: () => catalog,
    stream: (() => {
      throw new Error("unexpected direct stream call");
    }) as never,
    streamSimple: (options?.streamSimple ??
      (() => {
        throw new Error("unexpected direct streamSimple call");
      })) as never,
  } as never);
}

function makeAssistantMessage(
  model: { api: string; provider: string; id: string },
  opts: {
    text?: string;
    toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
    stopReason?: "stop" | "toolUse" | "error" | "aborted";
    errorMessage?: string;
    inputTokens?: number;
    outputTokens?: number;
    costTotal?: number;
  } = {},
) {
  const content: Array<Record<string, unknown>> = [];
  if (opts.text !== undefined) content.push({ type: "text", text: opts.text });
  if (opts.toolCall) content.push({ type: "toolCall", ...opts.toolCall });
  const input = opts.inputTokens ?? 1000;
  const output = opts.outputTokens ?? 200;
  const total = opts.costTotal ?? 0.005;
  return {
    role: "assistant" as const,
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
    },
    content,
    stopReason: opts.stopReason ?? (opts.toolCall ? "toolUse" : "stop"),
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
  };
}

function makeStreamForMessage(message: ReturnType<typeof makeAssistantMessage>) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        yield { type: "error", reason: message.stopReason, error: message };
      } else {
        yield { type: "done", reason: message.stopReason, message };
      }
    },
    result: async () => message,
  };
}

async function createOfflineRouterSession(args: {
  teaHome: string;
  cwd: string;
  settings?: Record<string, unknown>;
  sessionManager?: SessionManager;
  customTools?: ReturnType<typeof defineTool>[];
  setupProviders?: (runtime: ModelRuntime) => Promise<void> | void;
  cliModelSpec?: string;
}) {
  const env = { ...process.env, HOME: args.teaHome, TEA_HOME: args.teaHome };
  const eventBus = createEventBus();
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 },
    ...(args.settings ?? {}),
  });
  const sessionManager = args.sessionManager ?? SessionManager.inMemory(args.cwd);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(args.teaHome, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  if (args.setupProviders) await args.setupProviders(modelRuntime);

  const services = await createAgentSessionServices({
    cwd: args.cwd,
    agentDir: args.teaHome,
    modelRuntime,
    settingsManager,
    resourceLoaderOptions: {
      eventBus,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [(pi) => registerTeaBuiltinExtensions(pi, env)],
    },
  });

  const cliResolved = args.cliModelSpec
    ? resolveCliModel({ cliModel: args.cliModelSpec, modelRuntime: services.modelRuntime })
    : undefined;

  const result = await createAgentSessionFromServices({
    services,
    sessionManager,
    ...(cliResolved?.model ? { model: cliResolved.model } : {}),
    noTools: "all",
    ...(args.customTools ? { customTools: args.customTools } : {}),
  });
  cleanups.push(() => result.session.dispose());

  const notifications: Array<{ message: string; level: string }> = [];
  let footerFactory: ((tui: unknown, theme: unknown, footerData: unknown) => {
    render(width: number): string[];
    invalidate(): void;
    dispose?(): void;
  }) | undefined;
  const baseUi = result.session.extensionRunner.createContext().ui;
  await result.session.bindExtensions({
    mode: "tui",
    uiContext: {
      ...baseUi,
      notify: (message: string, level = "info") => {
        notifications.push({ message, level });
      },
      setFooter: (factory?: typeof footerFactory) => {
        footerFactory = factory;
      },
    } as never,
  });

  return {
    ...result,
    services,
    modelRuntime: services.modelRuntime,
    sessionManager,
    settingsManager,
    resourceLoader: services.resourceLoader,
    eventBus,
    notifications,
    getFooterFactory: () => footerFactory,
    env,
  };
}

describe("offline Pi 1.12.0 smart router extension self-check", () => {
  it("registers zero virtual models when routing.routes is unconfigured", async () => {
    const teaHome = makeTempDir("tea-rt-empty-home-");
    const cwd = makeTempDir("tea-rt-empty-cwd-");

    const { modelRuntime } = await createOfflineRouterSession({
      teaHome,
      cwd,
      setupProviders: async (rt) => {
        registerOfflineProvider(rt, "mockprov", [
          { id: "fast", name: "Fast", reasoning: false, cost: { input: 0.5, output: 1.5, cacheRead: 0, cacheWrite: 0 } },
        ]);
        await rt.setRuntimeApiKey("mockprov", "offline");
      },
    });

    const virtuals = modelRuntime.getModels().filter((m) => isTeaVirtualRouteModel(m));
    expect(virtuals).toEqual([]);
  });

  it("supports load-time synchronous registration for default model, session resume, /model effort skip, and same-model dual-effort routing", async () => {
    const teaHome = makeTempDir("tea-rt-dual-home-");
    const cwd = makeTempDir("tea-rt-dual-cwd-");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto-effort",
              name: "Auto Effort",
              economy: { model: "mockprov/sonnet-4-6", effort: "low" },
              primary: { model: "mockprov/sonnet-4-6", effort: "high" },
            },
          ],
        },
      }),
      "utf8",
    );

    const setupProviders = async (rt: ModelRuntime) => {
      registerOfflineProvider(rt, "mockprov", [
        { id: "sonnet-4-6", name: "Sonnet 4.6", reasoning: true, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
      ]);
      await rt.setRuntimeApiKey("mockprov", "offline");
    };

    const sessionFile = join(teaHome, "resume-session.jsonl");
    const sm1 = SessionManager.open(sessionFile);

    const { session, modelRuntime } = await createOfflineRouterSession({
      teaHome,
      cwd,
      settings: { defaultProvider: VIRTUAL_ROUTE_PROVIDER, defaultModel: "auto-effort" },
      sessionManager: sm1,
      setupProviders,
    });

    // Synchronous load-time registration allowed settings defaultProvider/defaultModel to select tea/auto-effort directly
    expect(session.model?.provider).toBe(VIRTUAL_ROUTE_PROVIDER);
    expect(session.model?.id).toBe("auto-effort");
    expect(session.model?.api).toBe(VIRTUAL_MODEL_API);
    expect(session.model?.reasoning).toBe(false);
    expect(resolveAvailableMainEfforts(session.model)).toEqual(["off"]);

    const recordedCalls: Array<{ model: string; reasoning: unknown }> = [];
    session.agent.streamFunction = ((model: { api: string; provider: string; id: string }, _ctx: unknown, opts?: { reasoning?: unknown }) => {
      recordedCalls.push({ model: `${model.provider}/${model.id}`, reasoning: opts?.reasoning });
      return makeStreamForMessage(makeAssistantMessage(model, { text: "ok" }));
    }) as never;

    // Simple read-only prompt -> economy (low)
    await session.prompt("解释一下 resolveTeaHome 的作用");
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]).toEqual({ model: "mockprov/sonnet-4-6", reasoning: "low" });

    // Enter /plan planning phase -> primary (high)
    sm1.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, { phase: "planning", planId: "11111111-1111-4111-8111-111111111111", revision: 1 });
    await session.prompt("解释一下配置结构");
    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[1]).toEqual({ model: "mockprov/sonnet-4-6", reasoning: "high" });

    // Verify --model tea/auto-effort resolves cleanly via load-time synchronous registration
    const cliStarted = await createOfflineRouterSession({
      teaHome,
      cwd,
      cliModelSpec: "tea/auto-effort",
      setupProviders,
    });
    expect(cliStarted.session.model?.provider).toBe(VIRTUAL_ROUTE_PROVIDER);
    expect(cliStarted.session.model?.id).toBe("auto-effort");

    // Resume saved session in a brand-new AgentSession + ModelRuntime -> stays on tea/auto-effort
    const sm2 = SessionManager.open(sessionFile);
    const resumed = await createOfflineRouterSession({
      teaHome,
      cwd,
      sessionManager: sm2,
      setupProviders,
    });
    expect(resumed.session.model?.provider).toBe(VIRTUAL_ROUTE_PROVIDER);
    expect(resumed.session.model?.id).toBe("auto-effort");
    expect(resumed.modelFallbackMessage).toBeUndefined();
  });

  it("reconciles added and removed routes on /reload (session_start)", async () => {
    const teaHome = makeTempDir("tea-rt-reload-home-");
    const cwd = makeTempDir("tea-rt-reload-cwd-");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            { id: "alpha", name: "Alpha", economy: { model: "mockprov/eco" }, primary: { model: "mockprov/pri" } },
            { id: "beta", name: "Beta", economy: { model: "mockprov/eco" }, primary: { model: "mockprov/pri" } },
          ],
        },
      }),
      "utf8",
    );

    const { session, modelRuntime } = await createOfflineRouterSession({
      teaHome,
      cwd,
      setupProviders: async (rt) => {
        registerOfflineProvider(rt, "mockprov", [
          { id: "eco", name: "Eco", reasoning: false, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
          { id: "pri", name: "Pri", reasoning: true, cost: { input: 5, output: 15, cacheRead: 0, cacheWrite: 0 } },
        ]);
        await rt.setRuntimeApiKey("mockprov", "offline");
      },
    });

    expect(modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "alpha")?.api).toBe(VIRTUAL_MODEL_API);
    expect(modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "beta")?.api).toBe(VIRTUAL_MODEL_API);

    // Delete alpha, keep beta, add gamma -> reload
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            { id: "beta", name: "Beta Updated", economy: { model: "mockprov/eco" }, primary: { model: "mockprov/pri" } },
            { id: "gamma", name: "Gamma", economy: { model: "mockprov/eco" }, primary: { model: "mockprov/pri" } },
          ],
        },
      }),
      "utf8",
    );

    await session.reload();

    expect(modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "alpha")).toBeUndefined();
    expect(modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "beta")?.name).toBe("Beta Updated");
    expect(modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "gamma")?.api).toBe(VIRTUAL_MODEL_API);
  });

  it("enforces continuation lock across tool calls, monotonic retry escalation, and stateless direct routing", async () => {
    const teaHome = makeTempDir("tea-rt-loop-home-");
    const cwd = makeTempDir("tea-rt-loop-cwd-");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Auto",
              economy: { model: "mockprov/eco", effort: "low" },
              primary: { model: "mockprov/pri", effort: "high" },
              fallback: ["mockprov/fb"],
            },
          ],
        },
      }),
      "utf8",
    );

    const pingTool = defineTool({
      name: "ping_test",
      label: "Ping",
      description: "Read-only test ping",
      annotations: { readOnlyHint: true },
      parameters: { type: "object", properties: {} } as never,
      async execute() {
        return { content: [{ type: "text", text: "pong" }], details: {} };
      },
    });

    const { session, modelRuntime, sessionManager } = await createOfflineRouterSession({
      teaHome,
      cwd,
      settings: { defaultProvider: VIRTUAL_ROUTE_PROVIDER, defaultModel: "auto" },
      customTools: [pingTool],
      setupProviders: async (rt) => {
        registerOfflineProvider(rt, "mockprov", [
          { id: "eco", name: "Eco", reasoning: true, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
          { id: "pri", name: "Pri", reasoning: true, cost: { input: 5, output: 15, cacheRead: 0, cacheWrite: 0 } },
          { id: "fb", name: "Fallback", reasoning: true, cost: { input: 4, output: 12, cacheRead: 0, cacheWrite: 0 } },
        ]);
        await rt.setRuntimeApiKey("mockprov", "offline");
      },
    });

    const calls: Array<{ model: string; reasoning: unknown }> = [];
    let turnStep = 0;
    session.agent.streamFunction = ((model: { api: string; provider: string; id: string }, _ctx: unknown, opts?: { reasoning?: unknown }) => {
      calls.push({ model: `${model.provider}/${model.id}`, reasoning: opts?.reasoning });
      turnStep += 1;
      if (turnStep === 1) {
        return makeStreamForMessage(
          makeAssistantMessage(model, {
            toolCall: { id: "tc-1", name: "ping_test", arguments: {} },
          }),
        );
      }
      return makeStreamForMessage(makeAssistantMessage(model, { text: "All done" }));
    }) as never;

    // 1. User simple prompt -> economy, then tool continuation locks exact economy + low
    await session.prompt("What is resolveTeaHome?");
    expect(calls).toEqual([
      { model: "mockprov/eco", reasoning: "low" },
      { model: "mockprov/eco", reasoning: "low" },
    ]);

    // 2. Retry escalation: economy fails -> primary fails -> fallback succeeds (no downgrade)
    calls.length = 0;
    let retryStep = 0;
    session.agent.streamFunction = ((model: { api: string; provider: string; id: string }, _ctx: unknown, opts?: { reasoning?: unknown }) => {
      calls.push({ model: `${model.provider}/${model.id}`, reasoning: opts?.reasoning });
      retryStep += 1;
      if (retryStep <= 2) {
        return makeStreamForMessage(
          makeAssistantMessage(model, {
            stopReason: "error",
            errorMessage: "429 rate_limit_error",
          }),
        );
      }
      return makeStreamForMessage(makeAssistantMessage(model, { text: "Recovered on fallback" }));
    }) as never;

    await session.prompt("Explain this file");
    expect(calls).toEqual([
      { model: "mockprov/eco", reasoning: "low" },
      { model: "mockprov/pri", reasoning: "high" },
      { model: "mockprov/fb", reasoning: "high" },
    ]);

    const stateBeforeDirect = readLatestRouteBranchState(
      sessionManager.getBranch() as never,
      VIRTUAL_ROUTE_PROVIDER,
      "auto",
    );
    expect(stateBeforeDirect?.tier).toBe("fallback");

    // 3. Direct request routes to economy without mutating branch state
    const virtualModel = modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "auto")!;
    const directRoute = await modelRuntime.resolveModel(virtualModel, [], {
      reason: "direct",
      thinkingLevel: "off",
    });
    expect(`${directRoute.model.provider}/${directRoute.model.id}`).toBe("mockprov/eco");
    expect(directRoute.thinkingLevel).toBe("low");
    expect(directRoute.state).toBeUndefined();

    const stateAfterDirect = readLatestRouteBranchState(
      sessionManager.getBranch() as never,
      VIRTUAL_ROUTE_PROVIDER,
      "auto",
    );
    expect(stateAfterDirect).toEqual(stateBeforeDirect);
  });

  it("falls back safely on classifier runtime timeout/error without leaking secrets, and fails closed on missing/unauthenticated targets", async () => {
    const teaHome = makeTempDir("tea-rt-cls-home-");
    const cwd = makeTempDir("tea-rt-cls-cwd-");
    const leakedSecret = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "with-cls",
              name: "With Classifier",
              economy: { model: "mockprov/eco", effort: "low" },
              primary: { model: "mockprov/pri", effort: "high" },
              classifier: { model: "mockprov/cls", timeoutMs: 500 },
            },
            {
              id: "bad-unauth",
              name: "Unauthenticated Target",
              economy: { model: "unauthprov/eco" },
              primary: { model: "mockprov/pri" },
            },
            {
              id: "bad-missing-cls",
              name: "Missing Classifier",
              economy: { model: "mockprov/eco" },
              primary: { model: "mockprov/pri" },
              classifier: { model: "mockprov/does-not-exist", timeoutMs: 500 },
            },
          ],
        },
      }),
      "utf8",
    );

    let clsMode: "error-secret" | "timeout" | "ok-economy" = "error-secret";
    let timeoutSignalAborted = false;
    const { session, modelRuntime, sessionManager } = await createOfflineRouterSession({
      teaHome,
      cwd,
      settings: { defaultProvider: VIRTUAL_ROUTE_PROVIDER, defaultModel: "with-cls" },
      setupProviders: async (rt) => {
        registerOfflineProvider(
          rt,
          "mockprov",
          [
            { id: "eco", name: "Eco", reasoning: true, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
            { id: "pri", name: "Pri", reasoning: true, cost: { input: 5, output: 15, cacheRead: 0, cacheWrite: 0 } },
            { id: "cls", name: "Cls", reasoning: false, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } },
          ],
          {
            streamSimple: (modelArg: unknown, _context: unknown, optionsArg?: unknown) => {
              const mod = modelArg as { api: string; provider: string; id: string };
              const options = optionsArg as { signal?: AbortSignal } | undefined;
              if (clsMode === "ok-economy") {
                return makeStreamForMessage(
                  makeAssistantMessage(mod, { text: JSON.stringify({ tier: "economy", reason: "simple factual query" }) }),
                );
              }
              if (clsMode === "error-secret") {
                const err = new Error(`Upstream 500 with token ${leakedSecret}`);
                return {
                  async *[Symbol.asyncIterator]() {
                    throw err;
                  },
                  result: async () => {
                    throw err;
                  },
                };
              }
              // Hang until AbortSignal.timeout(500) fires on options.signal
              const waitAbort = () =>
                new Promise<never>((_resolve, reject) => {
                  const sig = options?.signal;
                  const onAbort = () => {
                    timeoutSignalAborted = true;
                    const err = new Error("classifier timed out");
                    err.name = "TimeoutError";
                    reject(err);
                  };
                  if (sig?.aborted) {
                    onAbort();
                  } else {
                    sig?.addEventListener("abort", onAbort, { once: true });
                  }
                });
              return {
                async *[Symbol.asyncIterator]() {
                  await waitAbort();
                },
                result: () => waitAbort(),
              };
            },
          },
        );
        registerOfflineProvider(
          rt,
          "unauthprov",
          [{ id: "eco", name: "Unauth Eco", reasoning: false, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
          { authenticated: false },
        );
        await rt.setRuntimeApiKey("mockprov", "offline");
      },
    });

    const calls: string[] = [];
    session.agent.streamFunction = ((model: { api: string; provider: string; id: string }) => {
      calls.push(`${model.provider}/${model.id}`);
      return makeStreamForMessage(makeAssistantMessage(model, { text: "ok" }));
    }) as never;

    // 1. Classifier throws error containing secret -> falls back to heuristic (simple readonly -> economy), secret redacted
    await session.prompt("What is tea?");
    expect(calls[0]).toBe("mockprov/eco");
    const state1 = readLatestRouteBranchState(sessionManager.getBranch() as never, VIRTUAL_ROUTE_PROVIDER, "with-cls");
    expect(state1?.lastReason).toContain("classifier fallback");
    expect(state1?.lastReason).toContain("Upstream 500");
    expect(state1?.lastReason).toContain("[REDACTED");
    expect(state1?.lastReason).not.toContain(leakedSecret);

    // 2. Classifier times out -> triggers AbortSignal.timeout(500) and falls back safely to primary for ambiguous prompt
    clsMode = "timeout";
    await session.prompt("帮我看下这个");
    expect(calls[1]).toBe("mockprov/pri");
    expect(timeoutSignalAborted).toBe(true);
    const state2 = readLatestRouteBranchState(sessionManager.getBranch() as never, VIRTUAL_ROUTE_PROVIDER, "with-cls");
    expect(state2?.lastReason).toContain("classifier fallback");
    expect(state2?.lastReason).toMatch(/timed out|timeout|aborted/i);

    // 3. Positive end-to-end classifier call -> routes directly via createClassifierCaller (source === "classifier")
    clsMode = "ok-economy";
    await session.prompt("帮我看下这个");
    expect(calls[2]).toBe("mockprov/eco");
    const state3 = readLatestRouteBranchState(sessionManager.getBranch() as never, VIRTUAL_ROUTE_PROVIDER, "with-cls");
    expect(state3?.lastSource).toBe("classifier");
    expect(state3?.lastReason).toContain("simple factual query");

    // 3. Unauthenticated physical target fails closed
    const unauthVirtual = modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "bad-unauth")!;
    await expect(
      modelRuntime.resolveModel(unauthVirtual, [{ role: "user", content: "hi", timestamp: Date.now() }], {
        reason: "user",
        thinkingLevel: "off",
      }),
    ).rejects.toThrow(/no configured authentication/i);

    // 4. Missing classifier target fails closed up front
    const missingClsVirtual = modelRuntime.getModel(VIRTUAL_ROUTE_PROVIDER, "bad-missing-cls")!;
    await expect(
      modelRuntime.resolveModel(missingClsVirtual, [{ role: "user", content: "hi", timestamp: Date.now() }], {
        reason: "user",
        thinkingLevel: "off",
      }),
    ).rejects.toThrow(/was not found/i);
  });

  it("handles /route pin|status|explain|completions, /effort hint on virtual route, and cache_warming_decision stop", async () => {
    const teaHome = makeTempDir("tea-rt-cmd-home-");
    const cwd = makeTempDir("tea-rt-cmd-cwd-");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Auto",
              economy: { model: "mockprov/eco", effort: "low" },
              primary: { model: "mockprov/pri", effort: "high" },
            },
          ],
        },
      }),
      "utf8",
    );

    const { session, modelRuntime, sessionManager, notifications, eventBus } = await createOfflineRouterSession({
      teaHome,
      cwd,
      settings: { defaultProvider: VIRTUAL_ROUTE_PROVIDER, defaultModel: "auto" },
      setupProviders: async (rt) => {
        registerOfflineProvider(rt, "mockprov", [
          { id: "eco", name: "Eco", reasoning: true, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
          { id: "pri", name: "Pri", reasoning: true, cost: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 } },
        ]);
        await rt.setRuntimeApiKey("mockprov", "offline");
      },
    });

    const runner = session.extensionRunner;
    const routeCmd = runner.getCommand("route");
    const effortCmd = runner.getCommand("effort");
    expect(routeCmd).toBeDefined();
    expect(effortCmd).toBeDefined();

    // Static completions check
    const allRouteCompletions = await routeCmd!.getArgumentCompletions?.("");
    expect(allRouteCompletions?.map((c) => c.value)).toEqual([
      "status",
      "pin primary",
      "pin economy",
      "pin auto",
      "explain",
      "help",
    ]);
    const pinCompletions = await routeCmd!.getArgumentCompletions?.("pin p");
    expect(pinCompletions?.map((c) => c.value)).toEqual(["pin primary"]);

    // Subscribe to ROUTE_STATE_CHANGED_EVENT via eventBus
    const emittedEvents: unknown[] = [];
    eventBus.on(ROUTE_STATE_CHANGED_EVENT, (data) => emittedEvents.push(data));

    const cmdCtx = runner.createCommandContext();

    // 1. /route pin primary writes standard VIRTUAL_MODEL_STATE_ENTRY and emits event
    await routeCmd!.handler("pin primary", cmdCtx);
    const branchEntries = sessionManager.getBranch();
    const stateEntries = branchEntries.filter(
      (e) => e.type === "custom" && e.customType === VIRTUAL_MODEL_STATE_ENTRY,
    );
    expect(stateEntries).toHaveLength(1);
    expect((stateEntries[0] as { data: { provider: string; modelId: string; state: { pin: string } } }).data).toMatchObject({
      provider: VIRTUAL_ROUTE_PROVIDER,
      modelId: "auto",
      state: { pin: "primary", tier: "primary", modelRef: "mockprov/pri", thinkingLevel: "high" },
    });
    expect(emittedEvents).toEqual([{ routeId: "auto", pin: "primary" }]);

    // Prompt while pinned to primary -> even simple readonly prompt uses primary!
    const routedModels: string[] = [];
    session.agent.streamFunction = ((model: { api: string; provider: string; id: string }) => {
      routedModels.push(`${model.provider}/${model.id}`);
      return makeStreamForMessage(makeAssistantMessage(model, { text: "ok", inputTokens: 100_000, outputTokens: 10_000, costTotal: 1.3 }));
    }) as never;
    await session.prompt("What is tea?");
    expect(routedModels).toEqual(["mockprov/pri"]);

    // Pin economy & pin auto
    await routeCmd!.handler("pin economy", cmdCtx);
    await session.prompt("Refactor everything");
    expect(routedModels[1]).toBe("mockprov/eco");

    await routeCmd!.handler("pin auto", cmdCtx);
    expect(readLatestRouteBranchState(sessionManager.getBranch() as never, VIRTUAL_ROUTE_PROVIDER, "auto")?.pin).toBe("auto");

    // 2. /route status & /route explain report accurate session info
    notifications.length = 0;
    await routeCmd!.handler("status", cmdCtx);
    expect(notifications.at(-1)?.message).toContain("Route: tea/auto (Auto) | pin: auto");
    expect(notifications.at(-1)?.message).toContain("Session: 2 turn(s)");
    expect(notifications.at(-1)?.message).toContain("Estimated primary-only:");

    await routeCmd!.handler("explain", cmdCtx);
    expect(notifications.at(-1)?.message).toContain("Route: tea/auto (Auto)");
    expect(notifications.at(-1)?.message).toContain("Recent decisions:");

    // 3. /effort on virtual route prints clear /route pin hint without calling setThinkingLevel
    const setThinkingSpy = vi.spyOn(session, "setThinkingLevel");
    notifications.length = 0;
    await effortCmd!.handler("high", cmdCtx);
    expect(setThinkingSpy).not.toHaveBeenCalled();
    expect(notifications.at(-1)?.message).toContain(
      'Reasoning effort for virtual route "tea/auto" is managed per route tier. Use /route pin primary|economy|auto to override.',
    );
    setThinkingSpy.mockRestore();

    // 4. cache_warming_decision stops warming for virtual route and leaves physical model unchanged
    const warmEvent = {
      type: "cache_warming_decision" as const,
      warmCost: 0.01,
      missCost: 0.05,
      continuationProbability: 0.8,
      action: "warm" as const,
    };
    const virtualWarmAction = await runner.emitCacheWarmingDecision(warmEvent);
    expect(virtualWarmAction).toBe("stop");

    // Switch to physical model -> cache_warming_decision keeps original "warm" action (handler returns undefined)
    const physicalPri = modelRuntime.getModel("mockprov", "pri")!;
    await session.setModel(physicalPri);
    const physicalWarmAction = await runner.emitCacheWarmingDecision(warmEvent);
    expect(physicalWarmAction).toBe("warm");

    // /route status on non-virtual model notifies clearly and lists configured routes
    notifications.length = 0;
    await routeCmd!.handler("status", runner.createCommandContext());
    expect(notifications.at(-1)?.message).toContain("No Tea virtual route is currently active");
    expect(notifications.at(-1)?.message).toContain("tea/auto");

    // Verify ctx type compatibility for direct command invocation
    const typedCtx: ExtensionContext = runner.createContext();
    expect(typedCtx.model?.id).toBe("pri");
  });

  it("updates the installed TUI Footer live on /route pin and routed turns", async () => {
    const teaHome = makeTempDir("tea-rt-footer-home-");
    const cwd = makeTempDir("tea-rt-footer-cwd-");

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "auto",
              name: "Auto",
              economy: { model: "mockprov/eco", effort: "low" },
              primary: { model: "mockprov/pri", effort: "high" },
            },
          ],
        },
      }),
      "utf8",
    );

    const { session, getFooterFactory } = await createOfflineRouterSession({
      teaHome,
      cwd,
      settings: { defaultProvider: VIRTUAL_ROUTE_PROVIDER, defaultModel: "auto" },
      setupProviders: async (rt) => {
        registerOfflineProvider(rt, "mockprov", [
          { id: "eco", name: "Eco", reasoning: true, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
          { id: "pri", name: "Pri", reasoning: true, cost: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 } },
        ]);
        await rt.setRuntimeApiKey("mockprov", "offline");
      },
    });

    const factory = getFooterFactory();
    expect(factory).toBeDefined();
    let renderRequests = 0;
    const footer = factory!(
      { requestRender: () => { renderRequests += 1; } },
      { fg: (_c: string, text: string) => text, bold: (text: string) => text },
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map<string, string>(),
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      },
    );
    cleanups.push(() => footer.dispose?.());

    // Initial state before any branch route state: displays route id without arrow
    expect(footer.render(100)[0]).toContain("auto");
    expect(footer.render(100)[0]).not.toContain("→");

    const runner = session.extensionRunner;
    const routeCmd = runner.getCommand("route")!;
    const cmdCtx = runner.createCommandContext();

    // /route pin primary triggers immediate Footer re-render with [pin:pri]
    const beforePin = renderRequests;
    await routeCmd.handler("pin primary", cmdCtx);
    expect(renderRequests).toBeGreaterThan(beforePin);
    expect(footer.render(100)[0]).toContain("auto → pri · high [pin:pri]");

    // /route pin economy updates live to [pin:eco]
    await routeCmd.handler("pin economy", cmdCtx);
    expect(footer.render(100)[0]).toContain("auto → eco · low [pin:eco]");

    // /route pin auto clears pin badge, and subsequent routed turn reflects resolved physical tier
    await routeCmd.handler("pin auto", cmdCtx);
    session.agent.streamFunction = ((model: { api: string; provider: string; id: string }) =>
      makeStreamForMessage(makeAssistantMessage(model, { text: "ok" }))) as never;
    await session.prompt("What is tea?");
    const afterPrompt = footer.render(100)[0];
    expect(afterPrompt).toContain("auto → eco · low");
    expect(afterPrompt).not.toContain("[pin:");
  });
});
