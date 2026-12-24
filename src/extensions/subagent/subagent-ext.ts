import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatAgentCatalogSection, formatModelRef } from "../../core/agent-cards.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { type SubagentCapability, resolveTeaHome } from "../../core/config-layers.js";
import {
  type ParallelReadonlySubagentsResult,
  formatParallelSubagentOutput,
  formatParallelSubagentProgress,
  runParallelReadonlySubagents,
} from "../../core/subagent-parallel.js";
import { cleanupSpilledOutputs } from "../../core/guard/output-truncation.js";
import { SubagentRunHistoryStore } from "../../core/subagent-activity.js";
import { SessionModelRuntimeCache, recordSubagentUsage } from "../../core/subagent/usage-bridge.js";
import { type SubagentRequest, type SubagentResult, runSubagent } from "../../core/subagent-policy.js";
import type { ActiveSubagentWidgetEntry } from "../../core/subagent-render.js";
import {
  clampCapabilityCeiling,
  createInitialSubagentProgress,
  createSingleActivityUpdater,
  formatSubagentOutput,
  handleSubagentSlashCommand,
  persistRunHistory,
  renderParallelCallComponent,
  renderParallelResultComponent,
  renderSubagentCallComponent,
  renderSubagentResultComponent,
  resolveResumeTarget,
  type SubagentBlinkController,
  createSubagentBlinkController,
  registerSubagentWidgetOpener,
  syncActiveSubagentsWidget,
} from "./subagent-ui.js";
import { executeSubagentOverrideCommand } from "./subagent-override-commands.js";
import { getSubagentArgumentCompletions } from "./subagent-slash.js";
import {
  type SubagentCompletionCache,
  applyOverridesToMountedAgents,
  createCompletionCache,
  createEmptySessionOverrides,
  readSessionReadonlyMode,
  readSessionSubagentOverrides,
  refreshCompletionCache,
  syncSubagentOverridesStatus,
} from "./subagent-overrides.js";
import {
  type CapabilityClampMode,
  ParallelReadonlySubagentsParams,
  type SingleTaskInput,
  SubagentParams,
  buildParallelTaskSpecs,
  loadSubagentRuntimeContext,
  prepareSubagentRequest,
} from "./subagent-request.js";
import { attachAgentAutocompleteProvider } from "./agent-autocomplete.js";
import { BG_SUBAGENT_RESULT_MESSAGE_TYPE, BackgroundSubagentManager, registerBackgroundSubagentRenderer } from "./background-manager.js";
import { ForegroundSubagentTracker, instrumentParallelSpecsForTracker } from "./foreground-tracker.js";
import { buildSubagentDashboardData, openSubagentDashboard } from "./subagent-panel.js";

export { readSessionReadonlyMode };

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
      resumeSessionId?: string;
    }
  | { ok: false; errorText: string } {
  let effectiveTask = args.task;
  let resumeMessages: ReadonlyArray<unknown> | undefined;
  let resumeSessionId: string | undefined;
  let resumedId: string | undefined;
  let resumeCeiling: SubagentCapability | undefined;

  if (args.task.resume?.trim()) {
    const resolved = resolveResumeTarget(args.task.resume, args.task.agent, args.ctx.cwd, args.historyStore);
    if (!resolved.ok) return { ok: false, errorText: `[${args.toolLabel}] ${resolved.error}` };
    resumedId = resolved.entry.id;
    resumeMessages = resolved.entry.messages;
    resumeSessionId = resolved.entry.sessionId;
    resumeCeiling = resolved.entry.capability;
    effectiveTask = { ...args.task, agent: args.task.agent?.trim() || resolved.entry.agent };
  }

  const { teaHome, effective, configErrors, mounted } = loadSubagentRuntimeContext(args.ctx.cwd, args.env);
  const prepared = prepareSubagentRequest({
    task: effectiveTask,
    mode: args.mode,
    teaHome,
    effective,
    configErrors,
    mounted,
    readonlyModeEnabled: readSessionReadonlyMode(args.ctx),
    signal: args.signal,
    ctx: args.ctx,
    env: args.env,
  });
  if (!prepared.ok) return { ok: false, errorText: `[${args.toolLabel}] ${prepared.error}` };

  const capability = clampCapabilityCeiling(prepared.request.capability ?? "readonly", resumeCeiling);
  return {
    ok: true,
    request: { ...prepared.request, capability },
    skipped: prepared.skipped,
    resumedId,
    resumeMessages,
    resumeSessionId,
  };
}

async function executeConfiguredSubagent(args: {
  task: SingleTaskInput; mode: CapabilityClampMode; toolLabel: string; runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>; foregroundTracker: ForegroundSubagentTracker;
  historyStore: SubagentRunHistoryStore; signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; pi: ExtensionAPI; runtimeCache: SessionModelRuntimeCache;
  stoppable?: boolean; onWorkspaceMutated?: () => void;
}): Promise<{ text: string; result?: SubagentResult; isError?: boolean; stale?: boolean }> {
  const scope = args.foregroundTracker.createScopedSignal(args.signal);
  const resolved = resolveConfiguredSubagentInput({ ...args, signal: scope.signal });
  if (!resolved.ok) { scope.dispose(); return { text: resolved.errorText, isError: true }; }

  const { request, skipped, resumedId, resumeMessages, resumeSessionId } = resolved;
  const role = request.agentName ?? "subagent";
  const capability = request.capability ?? "readonly";
  const model = formatModelRef(request.model);
  const startedAt = Date.now();
  const initialProgress = createInitialSubagentProgress({ role, capability, model, effort: request.thinkingLevel, maxTurns: request.maxTurns, startedAt });
  args.onUpdate?.({ content: [{ type: "text", text: `[${args.toolLabel}] Running @${role} [${capability}]...` }], details: initialProgress });

  const initialDetail = resumedId ? `resuming #${resumedId}` : "starting";
  const fgHandle = args.foregroundTracker.start({
    role, capability, prompt: request.prompt, model, effort: request.thinkingLevel,
    startedAt, maxTurns: initialProgress.maxTurns, detail: initialDetail,
    ...(args.stoppable ? { onStop: () => scope.abort() } : {}),
  });
  args.activeRuns.set(args.runKey, { id: args.runKey, dashboardRunId: fgHandle.id, role, model, detail: initialDetail, startedAt });
  syncActiveSubagentsWidget(args.ctx, args.activeRuns);

  const onActivity = createSingleActivityUpdater({
    toolLabel: args.toolLabel, role, capability, model, effort: request.thinkingLevel,
    maxTurns: initialProgress.maxTurns, startedAt,
    onUpdate: (partial) => {
      if (!scope.isCurrent()) return;
      fgHandle.updateFromProgress(partial.details as never);
      args.onUpdate?.(partial);
    },
    onDetailChange: (detail) => {
      if (!scope.isCurrent()) return;
      fgHandle.updateDetail(detail);
      args.activeRuns.set(args.runKey, { id: args.runKey, dashboardRunId: fgHandle.id, role, model, detail, startedAt });
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    },
  });

  let completedRunId: string | undefined;
  try {
    const modelRuntime = await args.runtimeCache.get(request.agentDir).catch(() => undefined);
    const rawResult = await runSubagent({ ...request, signal: scope.signal, modelRuntime, resumeMessages, resumeSessionId, onActivity });
    if (!scope.isCurrent()) {
      const { messages: _m, sessionId: _s, ...staleResult } = rawResult;
      return { text: formatSubagentOutput(args.toolLabel, staleResult, skipped), result: staleResult, stale: true };
    }
    const publicResult = persistRunHistory(args.historyStore, rawResult, { prompt: request.prompt, cwd: args.ctx.cwd, resumedId });
    completedRunId = publicResult.runId;
    if (rawResult.mutated) args.onWorkspaceMutated?.();
    recordSubagentUsage(args.pi, publicResult, "subagent");
    return {
      text: formatSubagentOutput(args.toolLabel, publicResult, skipped),
      result: publicResult,
      ...(publicResult.status === "error" ? { isError: true } : {}),
    };
  } finally {
    scope.dispose();
    fgHandle.finish(completedRunId);
    if (scope.isCurrent()) {
      args.activeRuns.delete(args.runKey);
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    }
  }
}

async function executeParallelReadonlySubagents(args: {
  tasks: ReadonlyArray<SingleTaskInput & { id?: string }>; maxConcurrency?: number; runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>; foregroundTracker: ForegroundSubagentTracker;
  historyStore: SubagentRunHistoryStore; signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; pi: ExtensionAPI; runtimeCache: SessionModelRuntimeCache;
}): Promise<{ text: string; result?: ParallelReadonlySubagentsResult; isError?: boolean }> {
  const scope = args.foregroundTracker.createScopedSignal(args.signal);
  const built = buildParallelTaskSpecs(args.tasks, args.ctx, args.env, scope.signal);
  if (!built.ok) { scope.dispose(); return { text: built.errorText, isError: true }; }
  const sharedRuntime = built.specs[0]
    ? await args.runtimeCache.get(built.specs[0].request.agentDir).catch(() => undefined)
    : undefined;
  const baseSpecs = sharedRuntime ? built.specs.map((s) => ({ ...s, request: { ...s.request, modelRuntime: sharedRuntime } })) : built.specs;
  const tracked = instrumentParallelSpecsForTracker(args.foregroundTracker, baseSpecs);
  const specs = tracked.specs;

  const startedAt = Date.now();
  if (scope.isCurrent()) {
    args.activeRuns.set(args.runKey, { id: args.runKey, role: `parallel(${specs.length})`, detail: `0/${specs.length} done`, startedAt });
    syncActiveSubagentsWidget(args.ctx, args.activeRuns);
  }

  let savedRunIds: Array<string | undefined> | undefined;
  try {
    const rawResult = await runParallelReadonlySubagents({
      tasks: specs, maxConcurrency: args.maxConcurrency, signal: scope.signal,
      onProgress: (progress) => {
        if (!scope.isCurrent()) return;
        tracked.syncProgress(progress);
        args.activeRuns.set(args.runKey, { id: args.runKey, role: `parallel(${progress.total})`, detail: `${progress.completed}/${progress.total} done, ${progress.running} running`, startedAt });
        syncActiveSubagentsWidget(args.ctx, args.activeRuns);
        args.onUpdate?.({ content: [{ type: "text", text: formatParallelSubagentProgress(progress) }], details: progress });
      },
    });
    const publicResults = rawResult.results.map((item, idx) => {
      if (!scope.isCurrent()) {
        const { messages: _m, sessionId: _s, ...staleItem } = item.result;
        return { ...item, result: staleItem };
      }
      const saved = persistRunHistory(args.historyStore, item.result, { prompt: specs[idx]?.request.prompt ?? "", cwd: args.ctx.cwd });
      recordSubagentUsage(args.pi, saved, "subagent");
      return { ...item, result: saved };
    });
    savedRunIds = scope.isCurrent() ? publicResults.map((item) => item.result.runId) : undefined;
    const publicSuite: ParallelReadonlySubagentsResult = { ...rawResult, results: publicResults };
    return {
      text: formatParallelSubagentOutput(publicSuite),
      result: publicSuite,
      ...(publicSuite.completed === 0 ? { isError: true } : {}),
    };
  } finally {
    scope.dispose();
    tracked.finishAll(savedRunIds);
    if (scope.isCurrent()) {
      args.activeRuns.delete(args.runKey);
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    }
  }
}

const AGENTS_UPDATE_MESSAGE_TYPE = "tea-agents-update";

interface AgentCatalogWindowState {
  committedCatalog: string | null;
  pendingCatalog: string | null;
  lastAnnouncedCatalog: string | null;
}

function applyAgentCatalogSection(
  systemPromptOptions: { sections?: Record<string, string> } | undefined,
  catalog: string,
): void {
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

function injectMountedAgentCatalog(
  systemPromptOptions: { sections?: Record<string, string> } | undefined,
  ctx: ExtensionContext,
  loadCachedRuntime: (cwd: string) => ReturnType<typeof loadSubagentRuntimeContext>,
  completionCache: SubagentCompletionCache,
  catalogWindow: AgentCatalogWindowState,
): { customType: string; content: string; display: false } | undefined {
  const { effective, mounted } = loadCachedRuntime(ctx.cwd);
  const overrides = readSessionSubagentOverrides(ctx);
  refreshCompletionCache(completionCache, mounted.agents, ctx.modelRegistry);
  syncSubagentOverridesStatus(ctx, overrides);

  const effectiveAgents = applyOverridesToMountedAgents(mounted.agents, overrides);
  const liveCatalog =
    formatAgentCatalogSection(effectiveAgents, {
      defaultModel: overrides.defaultModel ?? effective.subagents.defaultModel,
      defaultEffort: overrides.defaultEffort ?? effective.subagents.defaultEffort,
    }) ?? "";

  if (catalogWindow.committedCatalog === null) {
    catalogWindow.pendingCatalog = liveCatalog;
    applyAgentCatalogSection(systemPromptOptions, liveCatalog);
    return undefined;
  }

  // Keep sections.tea_agents frozen for the active prefix window so mid-session /agents model/effort
  // or config updates do not invalidate prompt caches; deliver changes via an append-only tail note.
  applyAgentCatalogSection(systemPromptOptions, catalogWindow.committedCatalog);
  if (liveCatalog === catalogWindow.lastAnnouncedCatalog) return undefined;
  catalogWindow.lastAnnouncedCatalog = liveCatalog;
  return {
    customType: AGENTS_UPDATE_MESSAGE_TYPE,
    content: liveCatalog
      ? `[tea-agents-update] Updated subagent catalog/overrides for subsequent subagent calls:\n${liveCatalog}`
      : "[tea-agents-update] All mounted subagents are currently unavailable.",
    display: false,
  };
}

function registerParallelReadonlySubagentsTool(
  pi: ExtensionAPI, env: NodeJS.ProcessEnv, activeRuns: Map<string, ActiveSubagentWidgetEntry>,
  foregroundTracker: ForegroundSubagentTracker, historyStore: SubagentRunHistoryStore,
  blink: SubagentBlinkController, runtimeCache: SessionModelRuntimeCache,
): void {
  pi.registerTool({
    name: "parallel_readonly_subagents",
    label: "Parallel Read-Only Subagents",
    description:
      "Runs isolated, non-nested read-only Pi subagents concurrently (default concurrency 6), with live progress updates and deterministic ordered results. Roles with Bash (readonly-shell, shell, write) run as readonly-shell with read-only command guards; readonly has no Bash.",
    promptSnippet: "Run multiple isolated read-only subagents concurrently (e.g., parallel code/security/structure review or research).",
    parameters: ParallelReadonlySubagentsParams,
    annotations: { readOnlyHint: true },
    exposure: "model-only", executionMode: "parallel",
    renderShell: "self",
    renderCall: (args, theme, context) => renderParallelCallComponent(args, theme, context, blink),
    renderResult: (result, options, theme, context) => renderParallelResultComponent(result, options, theme, context, blink),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const outcome = await executeParallelReadonlySubagents({
        tasks: params.tasks, maxConcurrency: params.maxConcurrency, runKey: `parallel:${toolCallId}`,
        activeRuns, foregroundTracker, historyStore, signal, onUpdate, ctx, env, pi, runtimeCache,
      });
      return { content: [{ type: "text", text: outcome.text }], details: outcome.result, ...(outcome.isError ? { isError: true } : {}) };
    },
  });
}

function registerSingleSubagentTool(
  pi: ExtensionAPI, env: NodeJS.ProcessEnv, activeRuns: Map<string, ActiveSubagentWidgetEntry>,
  foregroundTracker: ForegroundSubagentTracker, historyStore: SubagentRunHistoryStore,
  blink: SubagentBlinkController, runtimeCache: SessionModelRuntimeCache, bgManager: BackgroundSubagentManager,
): void {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Runs an isolated, non-nested Pi subagent with an optional mounted agent role (from mounts.agents or mounts.packs), configured capability policy (fail-closed readonly by default; guardrails enforced for readonly-shell/shell/write), optional on-demand skill grants, optional same-session resume via prior run ID, and optional background: true non-blocking execution (readonly/readonly-shell only).",
    promptSnippet: "Run or resume an isolated subagent (foreground or background: true for read-only research/review).",
    parameters: SubagentParams,
    exposure: "model-only", executionMode: "sequential",
    renderShell: "self",
    renderCall: (args, theme, context) => renderSubagentCallComponent(args, theme, context, blink),
    renderResult: (result, options, theme, context) => renderSubagentResultComponent(result, options, theme, context, blink),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (params.background === true) {
        const resolved = resolveConfiguredSubagentInput({ task: params, mode: "configured", toolLabel: "subagent", historyStore, signal, ctx, env });
        if (!resolved.ok) return { content: [{ type: "text", text: resolved.errorText }], details: undefined, isError: true };
        const launched = bgManager.launch({ ...resolved, ctx, pi, env, historyStore, runtimeCache });
        if (!launched.ok) return { content: [{ type: "text", text: launched.errorText }], details: undefined, isError: true };
        return {
          content: [{ type: "text", text: `[subagent] Started background run ${launched.bgId} (@${launched.role} [${launched.capability}]). Continue working; results will arrive automatically when complete.` }],
          details: { status: "running_background", ...launched },
        };
      }
      const outcome = await executeConfiguredSubagent({ task: params, mode: "configured", toolLabel: "subagent", runKey: `sub:${toolCallId}`, activeRuns, foregroundTracker, historyStore, signal, onUpdate, ctx, env, pi, runtimeCache });
      return { content: [{ type: "text", text: outcome.text }], details: outcome.result, ...(outcome.isError ? { isError: true } : {}) };
    },
  });
}

function resetAgentCatalogWindow(windowState: AgentCatalogWindowState): void {
  windowState.committedCatalog = null;
  windowState.pendingCatalog = null;
  windowState.lastAnnouncedCatalog = null;
}

function commitAgentCatalogWindow(windowState: AgentCatalogWindowState, event: unknown): void {
  if (windowState.committedCatalog !== null || windowState.pendingCatalog === null) return;
  const messages = (event as { messages?: ReadonlyArray<{ role?: unknown; stopReason?: unknown }> } | undefined)?.messages;
  const answered =
    !Array.isArray(messages) ||
    messages.some((m) => m?.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted");
  if (!answered) return;
  windowState.committedCatalog = windowState.pendingCatalog;
  windowState.lastAnnouncedCatalog = windowState.pendingCatalog;
}

function registerSubagentLifecycleHooks(args: {
  pi: ExtensionAPI;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>;
  historyStore: SubagentRunHistoryStore;
  completionCache: SubagentCompletionCache;
  blink: SubagentBlinkController;
  runtimeCache: SessionModelRuntimeCache;
  bgManager: BackgroundSubagentManager;
  foregroundTracker: ForegroundSubagentTracker;
  onSessionLifecycleChange: () => void;
  catalogWindow: AgentCatalogWindowState;
  resetCachedCatalog: () => void;
  loadSessionCatalogRuntime: (cwd: string, forceRefresh?: boolean) => ReturnType<typeof loadSubagentRuntimeContext>;
  onDockActivate: (ctx: ExtensionContext, runId?: string) => void;
}): void {
  const { pi, activeRuns, historyStore, completionCache, blink, runtimeCache, bgManager, foregroundTracker, onSessionLifecycleChange, catalogWindow, resetCachedCatalog, loadSessionCatalogRuntime, onDockActivate } = args;

  pi.on("session_start", (_event, ctx) => {
    blink.stop();
    onSessionLifecycleChange();
    bgManager.resetSession();
    foregroundTracker.resetSession();
    activeRuns.clear();
    historyStore.clear();
    runtimeCache.clear();
    resetCachedCatalog();
    resetAgentCatalogWindow(catalogWindow);
    attachAgentAutocompleteProvider(ctx, completionCache);
    registerSubagentWidgetOpener(ctx, onDockActivate);
    syncActiveSubagentsWidget(ctx, activeRuns);
    refreshCompletionCache(completionCache, loadSessionCatalogRuntime(ctx.cwd, true).mounted.agents, ctx.modelRegistry);
    syncSubagentOverridesStatus(ctx, readSessionSubagentOverrides(ctx));
  });

  pi.on("session_tree", (_event, ctx) => {
    blink.stop();
    onSessionLifecycleChange();
    bgManager.resetSession();
    foregroundTracker.resetSession();
    activeRuns.clear();
    registerSubagentWidgetOpener(ctx, onDockActivate);
    syncActiveSubagentsWidget(ctx, activeRuns);
    resetAgentCatalogWindow(catalogWindow);
    syncSubagentOverridesStatus(ctx, readSessionSubagentOverrides(ctx));
  });

  pi.on("session_compact", () => resetAgentCatalogWindow(catalogWindow));

  pi.on("before_agent_start", (event, ctx) => {
    const updateMessage = injectMountedAgentCatalog(event.systemPromptOptions, ctx, loadSessionCatalogRuntime, completionCache, catalogWindow);
    return updateMessage ? { message: updateMessage } : undefined;
  });

  pi.on("agent_end", (event) => {
    blink.stop();
    commitAgentCatalogWindow(catalogWindow, event);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    blink.stop();
    onSessionLifecycleChange();
    bgManager.resetSession();
    foregroundTracker.resetSession();
    activeRuns.clear();
    historyStore.clear();
    runtimeCache.clear();
    resetCachedCatalog();
    resetAgentCatalogWindow(catalogWindow);
    cleanupSpilledOutputs();
    completionCache.roles = [];
    completionCache.models = [];
    syncActiveSubagentsWidget(ctx, activeRuns);
    syncSubagentOverridesStatus(ctx, createEmptySessionOverrides());
  });
}

function publishManualResultCard(pi: ExtensionAPI, text: string, result: SubagentResult): boolean {
  if (typeof pi.sendMessage !== "function") return false;
  const { messages: _messages, sessionId: _sessionId, ...safeDetails } = result;
  try {
    pi.sendMessage({ customType: BG_SUBAGENT_RESULT_MESSAGE_TYPE, content: text, display: true, details: safeDetails }, { triggerTurn: false });
    return true;
  } catch {
    return false;
  }
}

function registerAgentsSlashCommand(args: {
  pi: ExtensionAPI; env: NodeJS.ProcessEnv; activeRuns: Map<string, ActiveSubagentWidgetEntry>;
  foregroundTracker: ForegroundSubagentTracker; historyStore: SubagentRunHistoryStore;
  completionCache: SubagentCompletionCache; runtimeCache: SessionModelRuntimeCache;
  bgManager: BackgroundSubagentManager; getEpoch: () => number;
  setActiveCloser: (close: (() => void) | null) => void;
  loadRuntime: (cwd: string) => ReturnType<typeof loadSubagentRuntimeContext>;
  loadLiveRuns: () => Pick<ReturnType<typeof buildSubagentDashboardData>, "running" | "history" | "completedIdMap">;
  onWorkspaceMutated?: () => void;
}): void {
  const { pi, env, activeRuns, foregroundTracker, historyStore, completionCache, runtimeCache, bgManager, getEpoch, setActiveCloser, loadRuntime, loadLiveRuns, onWorkspaceMutated } = args;
  pi.registerCommand("agents", {
    description:
      "Open agents dashboard, switch model/effort, or run/bg/resume/stop: /agents [dashboard | bg [@<agent>] <prompt> | model ... | effort ... | @<agent> <prompt> | resume <id> <prompt> | stop <run-id> | history [id] | list]",
    getArgumentCompletions: (prefix) =>
      getSubagentArgumentCompletions(prefix, completionCache, {
        listRunning: () => [...bgManager.listRunning(), ...foregroundTracker.listRunning().filter((r) => r.stoppable)],
        listHistory: () => historyStore.list(),
      }),
    async handler(rawArgs, ctx) {
      await handleSubagentSlashCommand({
        rawArgs, ctx, historyStore,
        loadMounted: () => {
          const { mounted } = loadRuntime(ctx.cwd);
          return { ...mounted, agents: applyOverridesToMountedAgents(mounted.agents, readSessionSubagentOverrides(ctx)) };
        },
        openDashboard: (initialRunId) =>
          openSubagentDashboard({
            pi, ctx, bgManager, foregroundTracker, initialRunId, env, getEpoch, setActiveCloser, loadLiveRuns,
            loadData: () => {
              const { effective, mounted } = loadRuntime(ctx.cwd);
              return buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker });
            },
          }),
        stopBackground: (runId) => bgManager.stop(runId) || foregroundTracker.stop(runId),
        launchBackground: (task) => {
          const resolved = resolveConfiguredSubagentInput({ task, mode: "configured", toolLabel: "subagent", historyStore, signal: ctx.signal, ctx, env });
          return resolved.ok ? bgManager.launch({ ...resolved, ctx, pi, env, historyStore, runtimeCache }) : resolved;
        },
        publishResultCard: (text, result) => publishManualResultCard(pi, text, result),
        onOverrideCommand: (kind, overrideArgs) =>
          executeSubagentOverrideCommand({ kind, rawArgs: overrideArgs, pi, ctx, env, completionCache, loadRuntime }),
        runTask: (task) =>
          executeConfiguredSubagent({ task, mode: "configured", toolLabel: "subagent", runKey: `cmd-${Date.now()}`, activeRuns, foregroundTracker, historyStore, signal: ctx.signal, ctx, env, pi, runtimeCache, stoppable: true, onWorkspaceMutated }),
      });
    },
  });
}

export function registerSubagentExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  foregroundTracker: ForegroundSubagentTracker = new ForegroundSubagentTracker(),
  onWorkspaceMutated?: () => void,
): void {
  const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
  const historyStore = new SubagentRunHistoryStore();
  const completionCache = createCompletionCache();
  const blink = createSubagentBlinkController();
  const runtimeCache = new SessionModelRuntimeCache();
  const bgManager = new BackgroundSubagentManager(activeRuns, onWorkspaceMutated ? { onWorkspaceMutated } : undefined);
  let sessionEpoch = 0;
  let closeActiveDashboard: (() => void) | null = null;
  const onSessionLifecycleChange = () => {
    sessionEpoch += 1;
    const close = closeActiveDashboard;
    closeActiveDashboard = null;
    close?.();
  };
  let cachedCatalog: { cwd: string; runtime: ReturnType<typeof loadSubagentRuntimeContext> } | null = null;
  const catalogWindow: AgentCatalogWindowState = { committedCatalog: null, pendingCatalog: null, lastAnnouncedCatalog: null };
  const loadRuntime = (cwd: string) => loadSubagentRuntimeContext(cwd, env);
  const loadSessionCatalogRuntime = (cwd: string, forceRefresh = false) => {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
    if (!forceRefresh && cachedCatalog && cachedCatalog.cwd === cwd && cachedCatalog.runtime.effective === effective) {
      return cachedCatalog.runtime;
    }
    const runtime = loadRuntime(cwd);
    cachedCatalog = { cwd, runtime };
    return runtime;
  };

  const loadLiveRuns = () => ({
    running: [...bgManager.listRunning(), ...foregroundTracker.listRunning()],
    history: historyStore.list(),
    completedIdMap: { ...bgManager.getCompletedHistoryIdMap(), ...foregroundTracker.getCompletedHistoryIdMap() },
  });

  const onDockActivate = (ctx: ExtensionContext, runId?: string) => {
    if (closeActiveDashboard) return;
    const loadData = () => {
      const { effective, mounted } = loadRuntime(ctx.cwd);
      return buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker });
    };
    const initialData = loadData();
    const validRunId = runId && (initialData.running.some((r) => r.id === runId) || initialData.history.some((h) => h.id === runId))
      ? runId
      : undefined;
    void openSubagentDashboard({
      pi, ctx, bgManager, foregroundTracker, initialRunId: validRunId, env,
      getEpoch: () => sessionEpoch,
      setActiveCloser: (close) => { closeActiveDashboard = close; },
      loadData, loadLiveRuns,
    });
  };

  registerSubagentLifecycleHooks({ pi, activeRuns, historyStore, completionCache, blink, runtimeCache, bgManager, foregroundTracker, onSessionLifecycleChange, catalogWindow, resetCachedCatalog: () => { cachedCatalog = null; }, loadSessionCatalogRuntime, onDockActivate });
  registerBackgroundSubagentRenderer(pi);
  registerSingleSubagentTool(pi, env, activeRuns, foregroundTracker, historyStore, blink, runtimeCache, bgManager);
  registerParallelReadonlySubagentsTool(pi, env, activeRuns, foregroundTracker, historyStore, blink, runtimeCache);
  registerAgentsSlashCommand({
    pi, env, activeRuns, foregroundTracker, historyStore, completionCache, runtimeCache, bgManager,
    getEpoch: () => sessionEpoch,
    setActiveCloser: (close) => { closeActiveDashboard = close; },
    loadRuntime, loadLiveRuns, onWorkspaceMutated,
  });
}
