import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type ResolvedAgentCards,
  formatAgentCatalogSection,
  formatAgentProfileBadge,
  formatModelRef,
  resolveGrantedSkills,
  resolveMountedAgents,
} from "../core/agent-cards.js";
import {
  type TeaEffectiveConfig,
  resolveEffectiveConfig,
  resolveTeaHome,
  type SubagentCapability,
} from "../core/config-layers.js";
import {
  DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY,
  HARD_MAX_PARALLEL_SUBAGENT_CONCURRENCY,
  HARD_MAX_PARALLEL_SUBAGENT_TASKS,
  type ParallelReadonlySubagentsResult,
  type ParallelSubagentTaskSpec,
  clampParallelReadonlyCapability,
  formatParallelSubagentOutput,
  formatParallelSubagentProgress,
  runParallelReadonlySubagents,
} from "../core/subagent-parallel.js";
import { SubagentRunHistoryStore } from "../core/subagent-activity.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TURNS,
  type SubagentRequest,
  type SubagentResult,
  runSubagent,
} from "../core/subagent-policy.js";
import type { ActiveSubagentWidgetEntry } from "../core/subagent-render.js";
import {
  clampCapabilityCeiling,
  clampOptionalCeiling,
  createInitialSubagentProgress,
  createSingleActivityUpdater,
  formatSubagentOutput,
  handleSubagentSlashCommand,
  normalizeTaskId,
  persistRunHistory,
  renderParallelCallComponent,
  renderParallelResultComponent,
  renderSubagentCallComponent,
  renderSubagentResultComponent,
  resolveResumeTarget,
  type SubagentBlinkController,
  createSubagentBlinkController,
  syncActiveSubagentsWidget,
} from "./subagent-ui.js";
import { registerSubagentOverrideCommands } from "./subagent-override-commands.js";
import {
  type SubagentCompletionCache,
  applyOverridesToMountedAgents,
  createCompletionCache,
  createEmptySessionOverrides,
  readSessionReadonlyMode,
  readSessionSubagentOverrides,
  refreshCompletionCache,
  resolveEffectiveSubagentEffort,
  resolveEffectiveSubagentModel,
  syncSubagentOverridesStatus,
} from "./subagent-overrides.js";

export { readSessionReadonlyMode };

const CommonTaskBudgetFields = {
  skills: Type.Optional(Type.Array(Type.String(), { description: "Optional skill names to grant on demand (respects skillTiers; disabled skills are rejected)." })),
  maxTurns: Type.Optional(Type.Number({ description: `Maximum turns (default ${DEFAULT_SUBAGENT_MAX_TURNS}, hard cap ${HARD_MAX_SUBAGENT_TURNS}).` })),
  timeoutMs: Type.Optional(Type.Number({ description: `Hard timeout in milliseconds (default ${DEFAULT_SUBAGENT_TIMEOUT_MS}, hard cap ${HARD_MAX_SUBAGENT_TIMEOUT_MS}).` })),
};

const SubagentParams = Type.Object({
  agent: Type.Optional(Type.String({ description: "Optional mounted agent role name (from mounts.agents or mounts.packs). Defaults to an isolated read-only subagent." })),
  prompt: Type.String({ description: "Scoped task prompt for the isolated subagent." }),
  resume: Type.Optional(Type.String({ description: "Optional prior subagent run ID from this session to continue its conversation with a fresh turn budget." })),
  ...CommonTaskBudgetFields,
});

const ParallelSubagentTaskItemParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Optional short label for this task in progress and summary output." })),
  agent: Type.Optional(Type.String({ description: "Optional mounted agent role name (allows readonly and readonly-shell; shell/write cards are clamped to readonly)." })),
  prompt: Type.String({ description: "Read-only research or review task prompt for this parallel worker." }),
  ...CommonTaskBudgetFields,
});

const ParallelReadonlySubagentsParams = Type.Object({
  tasks: Type.Array(ParallelSubagentTaskItemParams, {
    minItems: 1,
    maxItems: HARD_MAX_PARALLEL_SUBAGENT_TASKS,
    description: `1 to ${HARD_MAX_PARALLEL_SUBAGENT_TASKS} independent read-only subagent tasks to execute in parallel.`,
  }),
  maxConcurrency: Type.Optional(
    Type.Number({
      description: `Maximum concurrent workers (default ${DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY}, hard cap ${HARD_MAX_PARALLEL_SUBAGENT_CONCURRENCY}).`,
    }),
  ),
});

type CapabilityClampMode = "configured" | "parallel-readonly";

interface SingleTaskInput {
  agent?: string;
  prompt: string;
  resume?: string;
  skills?: string[];
  maxTurns?: number;
  timeoutMs?: number;
}

function resolveEffectiveCapability(
  mode: CapabilityClampMode,
  cardCapability: SubagentCapability | undefined,
  defaultCapability: SubagentCapability,
): SubagentCapability {
  const base = cardCapability ?? defaultCapability;
  if (mode === "parallel-readonly") return clampParallelReadonlyCapability(base);
  return base;
}

function prepareSubagentRequest(args: {
  task: SingleTaskInput;
  mode: CapabilityClampMode;
  teaHome: string;
  effective: TeaEffectiveConfig;
  mounted: ResolvedAgentCards;
  readonlyModeEnabled: boolean;
  signal?: AbortSignal;
  ctx: ExtensionContext;
}):
  | { ok: true; request: SubagentRequest; skipped: Array<{ name: string; reason: string }> }
  | { ok: false; error: string } {
  if (!args.task.prompt || !args.task.prompt.trim()) {
    return { ok: false, error: "Subagent prompt must be a non-empty string." };
  }

  const requestedAgent = args.task.agent?.trim();
  const card = requestedAgent ? args.mounted.byName.get(requestedAgent) : undefined;
  if (requestedAgent && !card) {
    const available = args.mounted.agents.map((a) => `${a.name} [${formatAgentProfileBadge(a)}]`).join(", ") || "none";
    return { ok: false, error: `Unknown agent "${requestedAgent}". Mounted agents: ${available}.` };
  }

  const overrides = readSessionSubagentOverrides(args.ctx);
  const resolvedModel = resolveEffectiveSubagentModel({
    card,
    configDefaultModel: args.effective.subagents.defaultModel,
    overrides,
    ctx: args.ctx,
  });
  if (!resolvedModel.ok) return { ok: false, error: resolvedModel.error };

  const capability = resolveEffectiveCapability(args.mode, card?.capability, args.effective.subagents.defaultCapability);
  const { granted, skipped } = resolveGrantedSkills(args.task.skills ?? [], args.effective.mounts, args.ctx.cwd, args.teaHome);
  const { thinkingLevel, effortPolicy } = resolveEffectiveSubagentEffort({
    card,
    configDefaultEffort: args.effective.subagents.defaultEffort,
    overrides,
    parentThinkingLevel: args.ctx.thinkingLevel,
  });

  return {
    ok: true,
    skipped,
    request: {
      prompt: args.task.prompt,
      cwd: args.ctx.cwd,
      agentDir: args.teaHome,
      capability,
      agentName: card?.name,
      rolePrompt: card?.body,
      grantedSkills: granted,
      guardrails: args.effective.guardrails,
      readonlyModeEnabled: args.mode === "parallel-readonly" ? true : args.readonlyModeEnabled,
      maxTurns: clampOptionalCeiling(args.task.maxTurns, card?.maxTurns),
      timeoutMs: clampOptionalCeiling(args.task.timeoutMs, card?.timeoutMs),
      signal: args.signal,
      model: resolvedModel.model,
      thinkingLevel,
      effortPolicy,
    },
  };
}

function loadSubagentRuntimeContext(cwd: string, env: NodeJS.ProcessEnv): {
  teaHome: string;
  effective: TeaEffectiveConfig;
  mounted: ResolvedAgentCards;
} {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
  const mounted = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    cwd,
    undefined,
    effective.mounts.packs,
  );
  return { teaHome, effective, mounted };
}

function resolveConfiguredSubagentInput(args: {
  task: SingleTaskInput;
  mode: CapabilityClampMode;
  toolLabel: string;
  historyStore: SubagentRunHistoryStore;
  signal?: AbortSignal;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}):
  | {
      ok: true;
      request: SubagentRequest;
      skipped: Array<{ name: string; reason: string }>;
      resumedId?: string;
      resumeMessages?: ReadonlyArray<unknown>;
    }
  | { ok: false; errorText: string } {
  let effectiveTask = args.task;
  let resumeMessages: ReadonlyArray<unknown> | undefined;
  let resumedId: string | undefined;
  let resumeCeiling: SubagentCapability | undefined;

  if (args.task.resume?.trim()) {
    const resolved = resolveResumeTarget(args.task.resume, args.task.agent, args.ctx.cwd, args.historyStore);
    if (!resolved.ok) return { ok: false, errorText: `[${args.toolLabel}] ${resolved.error}` };
    resumedId = resolved.entry.id;
    resumeMessages = resolved.entry.messages;
    resumeCeiling = resolved.entry.capability;
    effectiveTask = { ...args.task, agent: args.task.agent?.trim() || resolved.entry.agent };
  }

  const { teaHome, effective, mounted } = loadSubagentRuntimeContext(args.ctx.cwd, args.env);
  const prepared = prepareSubagentRequest({
    task: effectiveTask,
    mode: args.mode,
    teaHome,
    effective,
    mounted,
    readonlyModeEnabled: readSessionReadonlyMode(args.ctx),
    signal: args.signal,
    ctx: args.ctx,
  });
  if (!prepared.ok) return { ok: false, errorText: `[${args.toolLabel}] ${prepared.error}` };

  const capability = clampCapabilityCeiling(prepared.request.capability ?? "readonly", resumeCeiling);
  return {
    ok: true,
    request: { ...prepared.request, capability },
    skipped: prepared.skipped,
    resumedId,
    resumeMessages,
  };
}

async function executeConfiguredSubagent(args: {
  task: SingleTaskInput;
  mode: CapabilityClampMode;
  toolLabel: string;
  runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>;
  historyStore: SubagentRunHistoryStore;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}): Promise<{ text: string; result?: SubagentResult; isError?: boolean }> {
  const resolved = resolveConfiguredSubagentInput(args);
  if (!resolved.ok) return { text: resolved.errorText, isError: true };

  const { request, skipped, resumedId, resumeMessages } = resolved;
  const role = request.agentName ?? "subagent";
  const capability = request.capability ?? "readonly";
  const model = formatModelRef(request.model);
  const startedAt = Date.now();
  const initialProgress = createInitialSubagentProgress({
    role,
    capability,
    model,
    effort: request.thinkingLevel,
    maxTurns: request.maxTurns,
    startedAt,
  });
  args.onUpdate?.({
    content: [{ type: "text", text: `[${args.toolLabel}] Running @${role} [${capability}]...` }],
    details: initialProgress,
  });

  args.activeRuns.set(args.runKey, { id: args.runKey, role, detail: resumedId ? `resuming #${resumedId}` : "starting", startedAt });
  syncActiveSubagentsWidget(args.ctx, args.activeRuns);

  const onActivity = createSingleActivityUpdater({
    toolLabel: args.toolLabel,
    role,
    capability,
    model,
    effort: request.thinkingLevel,
    maxTurns: initialProgress.maxTurns,
    startedAt,
    onUpdate: args.onUpdate,
    onDetailChange: (detail) => {
      args.activeRuns.set(args.runKey, { id: args.runKey, role, detail, startedAt });
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    },
  });

  try {
    const rawResult = await runSubagent({ ...request, resumeMessages, onActivity });
    const publicResult = persistRunHistory(args.historyStore, rawResult, {
      prompt: request.prompt,
      cwd: args.ctx.cwd,
      resumedId,
    });
    return {
      text: formatSubagentOutput(args.toolLabel, publicResult, skipped),
      result: publicResult,
      ...(publicResult.status === "error" ? { isError: true } : {}),
    };
  } finally {
    args.activeRuns.delete(args.runKey);
    syncActiveSubagentsWidget(args.ctx, args.activeRuns);
  }
}

function buildParallelTaskSpecs(
  tasks: ReadonlyArray<SingleTaskInput & { id?: string }>,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): { ok: true; specs: ParallelSubagentTaskSpec[] } | { ok: false; errorText: string } {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { ok: false, errorText: "[parallel_readonly_subagents] At least 1 task is required." };
  }
  if (tasks.length > HARD_MAX_PARALLEL_SUBAGENT_TASKS) {
    return {
      ok: false,
      errorText: `[parallel_readonly_subagents] At most ${HARD_MAX_PARALLEL_SUBAGENT_TASKS} tasks are allowed (received ${tasks.length}).`,
    };
  }
  const { teaHome, effective, mounted } = loadSubagentRuntimeContext(ctx.cwd, env);
  const usedIds = new Set<string>();
  const specs: ParallelSubagentTaskSpec[] = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const raw = tasks[i];
    if (!raw) continue;
    const id = normalizeTaskId(raw.id, raw.agent, i, usedIds);
    const prepared = prepareSubagentRequest({
      task: raw,
      mode: "parallel-readonly",
      teaHome,
      effective,
      mounted,
      readonlyModeEnabled: true,
      signal,
      ctx,
    });
    if (!prepared.ok) {
      return { ok: false, errorText: `[parallel_readonly_subagents] Task "${id}" preflight failed: ${prepared.error}` };
    }
    specs.push({ id, request: prepared.request, skippedSkills: prepared.skipped });
  }
  return { ok: true, specs };
}

async function executeParallelReadonlySubagents(args: {
  tasks: ReadonlyArray<SingleTaskInput & { id?: string }>;
  maxConcurrency?: number;
  runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>;
  historyStore: SubagentRunHistoryStore;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}): Promise<{ text: string; result?: ParallelReadonlySubagentsResult; isError?: boolean }> {
  const built = buildParallelTaskSpecs(args.tasks, args.ctx, args.env, args.signal);
  if (!built.ok) return { text: built.errorText, isError: true };
  const { specs } = built;

  const startedAt = Date.now();
  args.activeRuns.set(args.runKey, { id: args.runKey, role: `parallel(${specs.length})`, detail: `0/${specs.length} done`, startedAt });
  syncActiveSubagentsWidget(args.ctx, args.activeRuns);

  try {
    const rawResult = await runParallelReadonlySubagents({
      tasks: specs,
      maxConcurrency: args.maxConcurrency,
      signal: args.signal,
      onProgress: (progress) => {
        args.activeRuns.set(args.runKey, {
          id: args.runKey,
          role: `parallel(${progress.total})`,
          detail: `${progress.completed}/${progress.total} done, ${progress.running} running`,
          startedAt,
        });
        syncActiveSubagentsWidget(args.ctx, args.activeRuns);
        args.onUpdate?.({
          content: [{ type: "text", text: formatParallelSubagentProgress(progress) }],
          details: progress,
        });
      },
    });
    const publicResults = rawResult.results.map((item, idx) => ({
      ...item,
      result: persistRunHistory(args.historyStore, item.result, {
        prompt: specs[idx]?.request.prompt ?? "",
        cwd: args.ctx.cwd,
      }),
    }));
    const publicSuite: ParallelReadonlySubagentsResult = { ...rawResult, results: publicResults };
    return {
      text: formatParallelSubagentOutput(publicSuite),
      result: publicSuite,
      ...(publicSuite.completed === 0 ? { isError: true } : {}),
    };
  } finally {
    args.activeRuns.delete(args.runKey);
    syncActiveSubagentsWidget(args.ctx, args.activeRuns);
  }
}

function injectMountedAgentCatalog(
  systemPromptOptions: { sections?: Record<string, string> } | undefined,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  completionCache: SubagentCompletionCache,
): void {
  const { effective, mounted } = loadSubagentRuntimeContext(ctx.cwd, env);
  const overrides = readSessionSubagentOverrides(ctx);
  refreshCompletionCache(completionCache, mounted.agents, ctx.modelRegistry);
  syncSubagentOverridesStatus(ctx, overrides);

  const effectiveAgents = applyOverridesToMountedAgents(mounted.agents, overrides);
  const catalog = formatAgentCatalogSection(effectiveAgents, {
    defaultModel: overrides.defaultModel ?? effective.subagents.defaultModel,
    defaultEffort: overrides.defaultEffort ?? effective.subagents.defaultEffort,
  });
  if (!systemPromptOptions) return;
  if (!catalog) {
    if (systemPromptOptions.sections && "tea_agents" in systemPromptOptions.sections) {
      delete systemPromptOptions.sections.tea_agents;
    }
    return;
  }
  if (!systemPromptOptions.sections) systemPromptOptions.sections = {};
  systemPromptOptions.sections.tea_agents = catalog;
}

function registerParallelReadonlySubagentsTool(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  activeRuns: Map<string, ActiveSubagentWidgetEntry>,
  historyStore: SubagentRunHistoryStore,
  blink: SubagentBlinkController,
): void {
  pi.registerTool({
    name: "parallel_readonly_subagents",
    label: "Parallel Read-Only Subagents",
    description:
      "Runs 1 to 6 isolated, non-nested read-only Pi subagents concurrently with bounded worker concurrency (default 3, hard cap 4), live progress updates, and deterministic ordered results. Mounted readonly and readonly-shell roles are preserved under read-only guardrails; shell/write roles are clamped to readonly.",
    promptSnippet: "Run multiple isolated read-only subagents concurrently (e.g., parallel code/security/structure review or research).",
    parameters: ParallelReadonlySubagentsParams,
    annotations: { readOnlyHint: true },
    executionMode: "parallel",
    renderShell: "self",
    renderCall: (args, theme, context) => renderParallelCallComponent(args, theme, context, blink),
    renderResult: (result, options, theme, context) => renderParallelResultComponent(result, options, theme, context, blink),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const outcome = await executeParallelReadonlySubagents({
        tasks: params.tasks,
        maxConcurrency: params.maxConcurrency,
        runKey: `parallel:${toolCallId}`,
        activeRuns,
        historyStore,
        signal,
        onUpdate,
        ctx,
        env,
      });
      return {
        content: [{ type: "text", text: outcome.text }],
        details: outcome.result,
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });
}

function registerSingleSubagentTool(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  activeRuns: Map<string, ActiveSubagentWidgetEntry>,
  historyStore: SubagentRunHistoryStore,
  blink: SubagentBlinkController,
): void {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Runs an isolated, non-nested Pi subagent with an optional mounted agent role (from mounts.agents or mounts.packs), configured capability policy (fail-closed readonly by default; guardrails enforced for readonly-shell/shell/write), optional on-demand skill grants, and optional same-session resume via prior run ID.",
    promptSnippet: "Run or resume an isolated subagent (optionally selecting a mounted agent role and granting specific skills on demand).",
    parameters: SubagentParams,
    executionMode: "sequential",
    renderShell: "self",
    renderCall: (args, theme, context) => renderSubagentCallComponent(args, theme, context, blink),
    renderResult: (result, options, theme, context) => renderSubagentResultComponent(result, options, theme, context, blink),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const outcome = await executeConfiguredSubagent({
        task: params,
        mode: "configured",
        toolLabel: "subagent",
        runKey: `sub:${toolCallId}`,
        activeRuns,
        historyStore,
        signal,
        onUpdate,
        ctx,
        env,
      });
      return {
        content: [{ type: "text", text: outcome.text }],
        details: outcome.result,
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });
}

export function registerSubagentExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
  const historyStore = new SubagentRunHistoryStore();
  const completionCache = createCompletionCache();
  const blink = createSubagentBlinkController();
  const loadRuntime = (cwd: string) => loadSubagentRuntimeContext(cwd, env);

  pi.on("session_start", (_event, ctx) => {
    blink.stop();
    activeRuns.clear();
    historyStore.clear();
    syncActiveSubagentsWidget(ctx, activeRuns);
    refreshCompletionCache(completionCache, loadRuntime(ctx.cwd).mounted.agents, ctx.modelRegistry);
    syncSubagentOverridesStatus(ctx, readSessionSubagentOverrides(ctx));
  });

  pi.on("before_agent_start", (event, ctx) => {
    injectMountedAgentCatalog(event.systemPromptOptions, ctx, env, completionCache);
    return undefined;
  });

  pi.on("agent_end", () => blink.stop());

  pi.on("session_shutdown", (_event, ctx) => {
    blink.stop();
    activeRuns.clear();
    historyStore.clear();
    completionCache.roles = [];
    completionCache.models = [];
    syncActiveSubagentsWidget(ctx, activeRuns);
    syncSubagentOverridesStatus(ctx, createEmptySessionOverrides());
  });

  registerSingleSubagentTool(pi, env, activeRuns, historyStore, blink);
  registerParallelReadonlySubagentsTool(pi, env, activeRuns, historyStore, blink);
  registerSubagentOverrideCommands({ pi, env, completionCache, loadRuntime });

  pi.registerCommand("subagent", {
    description: "Run, resume, or inspect session subagents: /subagent [@<agent>] <prompt> | resume <id> <prompt> | history [id] | list",
    async handler(args, ctx) {
      await handleSubagentSlashCommand({
        rawArgs: args,
        ctx,
        historyStore,
        loadMounted: () => {
          const { mounted } = loadRuntime(ctx.cwd);
          return { ...mounted, agents: applyOverridesToMountedAgents(mounted.agents, readSessionSubagentOverrides(ctx)) };
        },
        runTask: (task) =>
          executeConfiguredSubagent({ task, mode: "configured", toolLabel: "subagent", runKey: `cmd-${Date.now()}`, activeRuns, historyStore, ctx, env }),
      });
    },
  });
}
