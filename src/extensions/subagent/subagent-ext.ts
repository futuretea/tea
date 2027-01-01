import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatAgentCatalogSection } from "../../core/agent-cards.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { TEA_CONTEXT_REFRESH_EVENT } from "../../core/guard/context/context-refresh.js";
import { cleanupSpilledOutputs } from "../../core/guard/output-truncation.js";
import type { ActiveSubagentWidgetEntry } from "../../core/subagent/parallel-render.js";
import { SubagentPersistenceStore, SubagentRunHistoryStore } from "../../core/subagent/run-history.js";
import { SessionModelRuntimeCache } from "../../core/guard/session/usage-bridge.js";
import type { TeaLensRuntimeHandle } from "../session/lens/index.js";
import { attachAgentAutocompleteProvider } from "./agent-autocomplete.js";
import { BackgroundSubagentManager, registerBackgroundSubagentRenderer } from "./background-manager.js";
import { ForegroundSubagentTracker } from "./foreground-tracker.js";
import { executeSubagentOverrideCommand } from "./subagent-override-commands.js";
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
import { buildSubagentDashboardData, openSubagentDashboard } from "./subagent-panel.js";
import {
  ParallelReadonlySubagentsParams,
  type QueuedAssistantToolCall,
  SubagentParams,
  hasQueuedReadonlySubagentAfter,
  loadSubagentRuntimeContext,
  registerQueuedTurnBatchTracker,
} from "./subagent-request.js";
import {
  executeConfiguredSubagent,
  executeParallelReadonlySubagents,
  executeSubagentToolCall,
  publishManualResultCard,
  resolveConfiguredSubagentInput,
} from "./subagent-runner.js";
import { getSubagentArgumentCompletions } from "./subagent-slash.js";
import { createUnifiedSubagentSteerer } from "./subagent-steer.js";
import {
  type SubagentBlinkController,
  createSubagentBlinkController,
  handleSubagentSlashCommand,
  registerSubagentWidgetOpener,
  renderParallelCallComponent,
  renderParallelResultComponent,
  renderSubagentCallComponent,
  renderSubagentResultComponent,
  syncActiveSubagentsWidget,
} from "./subagent-ui.js";

export { readSessionReadonlyMode };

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
      defaultModel: overrides.defaultModel,
      defaultEffort: overrides.defaultEffort,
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
  pi: ExtensionAPI, env: NodeJS.ProcessEnv,
  foregroundTracker: ForegroundSubagentTracker, historyStore: SubagentRunHistoryStore,
  blink: SubagentBlinkController, runtimeCache: SessionModelRuntimeCache, lensHandle?: TeaLensRuntimeHandle,
): void {
  pi.registerTool({
    name: "parallel_readonly_subagents",
    label: "Parallel Read-Only Subagents",
    description:
      "Runs multiple isolated, non-nested read-only Pi subagents concurrently in a single batch (default concurrency 6), with live progress updates and deterministic ordered results in one turn. Preferred over multiple subagent calls for parallel research/review. Roles with Bash (readonly-shell, shell, write) run as readonly-shell with read-only command guards; readonly has no Bash.",
    promptSnippet:
      "Run multiple isolated read-only subagents concurrently in one batch (preferred for parallel research/review; caps shell/write at readonly-shell).",
    parameters: ParallelReadonlySubagentsParams,
    annotations: { readOnlyHint: true },
    exposure: "model-only", executionMode: "parallel",
    renderShell: "self",
    renderCall: (args, theme, context) => renderParallelCallComponent(args, theme, context, blink),
    renderResult: (result, options, theme, context) => renderParallelResultComponent(result, options, theme, context, blink),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const outcome = await executeParallelReadonlySubagents({
        tasks: params.tasks, maxConcurrency: params.maxConcurrency,
        foregroundTracker, historyStore, signal, onUpdate, ctx, env, pi, runtimeCache, lensHandle,
      });
      return { content: [{ type: "text", text: outcome.text }], details: outcome.result, ...(outcome.isError ? { isError: true } : {}) };
    },
  });
}

function registerSingleSubagentTool(
  pi: ExtensionAPI, env: NodeJS.ProcessEnv,
  foregroundTracker: ForegroundSubagentTracker, historyStore: SubagentRunHistoryStore,
  blink: SubagentBlinkController, runtimeCache: SessionModelRuntimeCache, bgManager: BackgroundSubagentManager,
  consumePreQueuedSteer: (ctx: ExtensionContext) => boolean,
  getQueuedTurnToolCalls: () => readonly QueuedAssistantToolCall[],
  loadRuntime: (cwd: string) => ReturnType<typeof loadSubagentRuntimeContext>,
  lensHandle?: TeaLensRuntimeHandle,
): void {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Runs an isolated, non-nested Pi subagent with an optional mounted agent role (from mounts.agents or mounts.packs), configured capability policy (fail-closed readonly by default; guardrails enforced for readonly-shell/shell/write), optional on-demand skill grants, optional same-session resume via prior run ID, and optional background: true non-blocking execution (readonly/readonly-shell only). Execution is sequential; when multiple readonly/readonly-shell subagent calls are emitted in the same turn, earlier ones auto-promote to background so they run concurrently while the last runs foreground (shell/write roles remain strictly sequential). For a deterministic single-turn read-only batch, prefer parallel_readonly_subagents.",
    promptSnippet:
      "Run or resume one isolated subagent (same-turn readonly/readonly-shell calls auto-background earlier siblings; shell/write runs strictly sequentially).",
    promptGuidelines: [
      "Shell/write subagents always execute strictly sequentially (never in parallel or background); do not emit multiple shell/write subagent calls expecting parallel execution.",
      "For concurrent read-only research or review with deterministic single-turn results, prefer parallel_readonly_subagents (or use subagent with background: true; multiple same-turn readonly/readonly-shell subagent calls auto-promote earlier ones to background).",
    ],
    parameters: SubagentParams,
    exposure: "model-only", executionMode: "sequential",
    renderShell: "self",
    renderCall: (args, theme, context) => renderSubagentCallComponent(args, theme, context, blink),
    renderResult: (result, options, theme, context) => renderSubagentResultComponent(result, options, theme, context, blink),
    execute: (toolCallId, params, signal, onUpdate, ctx) =>
      executeSubagentToolCall({
        toolCallId, params, signal, onUpdate, ctx, env, pi,
        foregroundTracker, historyStore, runtimeCache, bgManager, lensHandle, consumePreQueuedSteer,
        shouldAutoBackground: (id, task, cwd) =>
          hasQueuedReadonlySubagentAfter({
            toolCallId: id, currentResume: task.resume, queuedToolCalls: getQueuedTurnToolCalls(),
            cwd, env, historyStore, loadRuntime,
          }),
      }),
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

const SUBAGENT_STEER_QUEUED_EVENT = "tea:subagent-steer-queued";

function safeNotifyPromoted(ctx: ExtensionContext | null, count: number): void {
  if (count <= 0 || !ctx?.hasUI) return;
  try { ctx.ui.notify(`Moved ${count} foreground read-only subagent${count === 1 ? "" : "s"} to background to answer your steer.`, "info"); } catch (err) { void err; }
}

function safeHasPendingMessages(ctx: ExtensionContext): boolean | undefined {
  if (typeof ctx.hasPendingMessages !== "function") return undefined;
  try { return ctx.hasPendingMessages(); } catch (err) { void err; return false; }
}

function registerSteerPromotionHook(
  pi: ExtensionAPI,
  foregroundTracker: ForegroundSubagentTracker,
): {
  clearPendingTimer: () => void;
  consumePreQueuedSteer: (ctx: ExtensionContext) => boolean;
  disposeEventListener: () => void;
} {
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSteerCtx: ExtensionContext | null = null;
  let preQueuedSteerEpoch = -1;
  const clearPendingTimer = (): void => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    lastSteerCtx = null;
    preQueuedSteerEpoch = -1;
  };
  const consumePreQueuedSteer = (ctx: ExtensionContext): boolean => {
    const matched = preQueuedSteerEpoch === foregroundTracker.getSessionEpoch();
    preQueuedSteerEpoch = -1;
    return matched && safeHasPendingMessages(ctx) !== false;
  };
  const unsubscribeSteerEvent =
    typeof pi.events?.on === "function"
      ? pi.events.on(SUBAGENT_STEER_QUEUED_EVENT, () => {
          const ctx = lastSteerCtx;
          clearPendingTimer();
          if (!foregroundTracker.hasPromotableRuns()) return;
          const promotedCount = foregroundTracker.promoteAllPromotable();
          safeNotifyPromoted(ctx, promotedCount);
        })
      : undefined;

  pi.on("input", (event, ctx) => {
    if (event.streamingBehavior === "steer") {
      if (foregroundTracker.hasPromotableRuns()) {
        clearPendingTimer();
        lastSteerCtx = ctx;
        const startEpoch = foregroundTracker.getSessionEpoch();
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          if (foregroundTracker.getSessionEpoch() !== startEpoch) return;
          if (safeHasPendingMessages(ctx) === false) return;
          safeNotifyPromoted(ctx, foregroundTracker.promoteAllPromotable());
        }, 0);
        pendingTimer.unref?.();
      } else {
        preQueuedSteerEpoch = foregroundTracker.getSessionEpoch();
      }
    }
    return { action: "continue" as const };
  });

  return {
    clearPendingTimer,
    consumePreQueuedSteer,
    disposeEventListener: () => {
      clearPendingTimer();
      lastSteerCtx = null;
      unsubscribeSteerEvent?.();
    },
  };
}

function createSubagentContextRefreshSubscriber(args: {
  pi: ExtensionAPI;
  getActiveCtx: () => ExtensionContext | null;
  completionCache: SubagentCompletionCache;
  resetCachedCatalog: () => void;
  loadSessionCatalogRuntime: (cwd: string, forceRefresh?: boolean) => ReturnType<typeof loadSubagentRuntimeContext>;
}): { ensure: () => void; dispose: () => void } {
  let unsubscribe: (() => void) | undefined;
  return {
    ensure: () => {
      if (unsubscribe || typeof args.pi.events?.on !== "function") return;
      const off = args.pi.events.on(TEA_CONTEXT_REFRESH_EVENT, (payload) => {
        args.resetCachedCatalog();
        const eventCtx = (payload as { ctx?: ExtensionContext } | undefined)?.ctx ?? args.getActiveCtx();
        const cwd = (payload as { cwd?: string } | undefined)?.cwd ?? eventCtx?.cwd;
        if (cwd) {
          refreshCompletionCache(args.completionCache, args.loadSessionCatalogRuntime(cwd, true).mounted.agents, eventCtx?.modelRegistry);
        }
      });
      if (typeof off === "function") unsubscribe = off;
    },
    dispose: () => {
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
}

interface SubagentLifecycleArgs {
  pi: ExtensionAPI; activeRuns: Map<string, ActiveSubagentWidgetEntry>; historyStore: SubagentRunHistoryStore;
  completionCache: SubagentCompletionCache; blink: SubagentBlinkController; runtimeCache: SessionModelRuntimeCache;
  bgManager: BackgroundSubagentManager; foregroundTracker: ForegroundSubagentTracker; onSessionLifecycleChange: () => void;
  catalogWindow: AgentCatalogWindowState; resetCachedCatalog: () => void;
  loadSessionCatalogRuntime: (cwd: string, forceRefresh?: boolean) => ReturnType<typeof loadSubagentRuntimeContext>;
  onDockActivate: (ctx: ExtensionContext, runId?: string) => void; onActiveCwdChange: (cwd: string) => void;
}

function registerSubagentLifecycleHooks(args: SubagentLifecycleArgs): {
  consumePreQueuedSteer: (ctx: ExtensionContext) => boolean;
  getQueuedTurnToolCalls: () => readonly QueuedAssistantToolCall[];
} {
  const { pi, activeRuns, historyStore, completionCache, blink, runtimeCache, bgManager, foregroundTracker, onSessionLifecycleChange, catalogWindow, resetCachedCatalog, loadSessionCatalogRuntime, onDockActivate, onActiveCwdChange } = args;

  const steerPromotion = registerSteerPromotionHook(pi, foregroundTracker);
  const queuedTurnBatch = registerQueuedTurnBatchTracker(pi);
  let activeCtx: ExtensionContext | null = null;
  const contextRefresh = createSubagentContextRefreshSubscriber({
    pi, getActiveCtx: () => activeCtx, completionCache, resetCachedCatalog, loadSessionCatalogRuntime,
  });
  contextRefresh.ensure();

  const resetActiveUiState = (ctx: ExtensionContext, clearHistory: boolean): void => {
    activeCtx = ctx;
    onActiveCwdChange(ctx.cwd);
    queuedTurnBatch.clear();
    steerPromotion.clearPendingTimer();
    blink.stop();
    onSessionLifecycleChange();
    bgManager.resetSession();
    foregroundTracker.resetSession();
    activeRuns.clear();
    if (clearHistory) {
      historyStore.clear();
      runtimeCache.clear();
      resetCachedCatalog();
    }
    resetAgentCatalogWindow(catalogWindow);
    registerSubagentWidgetOpener(ctx, onDockActivate);
    syncActiveSubagentsWidget(ctx, activeRuns);
    syncSubagentOverridesStatus(ctx, readSessionSubagentOverrides(ctx));
  };

  pi.on("session_start", (_event, ctx) => {
    contextRefresh.ensure();
    resetActiveUiState(ctx, true);
    attachAgentAutocompleteProvider(ctx, completionCache);
    refreshCompletionCache(completionCache, loadSessionCatalogRuntime(ctx.cwd, true).mounted.agents, ctx.modelRegistry);
  });
  pi.on("session_tree", (_event, ctx) => resetActiveUiState(ctx, false));
  pi.on("session_compact", () => resetAgentCatalogWindow(catalogWindow));
  pi.on("before_agent_start", (event, ctx) => {
    activeCtx = ctx;
    onActiveCwdChange(ctx.cwd);
    const updateMessage = injectMountedAgentCatalog(event.systemPromptOptions, ctx, loadSessionCatalogRuntime, completionCache, catalogWindow);
    return updateMessage ? { message: updateMessage } : undefined;
  });
  pi.on("turn_start", () => steerPromotion.clearPendingTimer());
  pi.on("agent_end", (event) => {
    steerPromotion.clearPendingTimer();
    blink.stop();
    commitAgentCatalogWindow(catalogWindow, event);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    activeCtx = null;
    queuedTurnBatch.clear();
    contextRefresh.dispose();
    steerPromotion.disposeEventListener();
    blink.stop();
    onSessionLifecycleChange();
    bgManager.disposeSession();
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

  return { consumePreQueuedSteer: steerPromotion.consumePreQueuedSteer, getQueuedTurnToolCalls: queuedTurnBatch.getToolCalls };
}

function registerAgentsSlashCommand(args: {
  pi: ExtensionAPI; env: NodeJS.ProcessEnv; activeRuns: Map<string, ActiveSubagentWidgetEntry>;
  foregroundTracker: ForegroundSubagentTracker; historyStore: SubagentRunHistoryStore;
  completionCache: SubagentCompletionCache; runtimeCache: SessionModelRuntimeCache;
  bgManager: BackgroundSubagentManager; getEpoch: () => number;
  setActiveCloser: (close: (() => void) | null) => void;
  setOverrideCancel: (cancel: (() => void) | null, expected?: () => void) => void;
  loadRuntime: (cwd: string) => ReturnType<typeof loadSubagentRuntimeContext>;
  loadLiveRuns: () => Pick<ReturnType<typeof buildSubagentDashboardData>, "running" | "history" | "completedIdMap">;
  getActiveCwd: () => string | undefined;
  onWorkspaceMutated?: () => void; lensHandle?: TeaLensRuntimeHandle;
}): void {
  const { pi, env, activeRuns, foregroundTracker, historyStore, completionCache, runtimeCache, bgManager, getEpoch, setActiveCloser, setOverrideCancel, loadRuntime, loadLiveRuns, getActiveCwd, onWorkspaceMutated, lensHandle } = args;
  pi.registerCommand("agents", {
    description:
      "Open agents dashboard, switch model/effort, or run/bg/resume/steer/stop: /agents [dashboard | bg [@<agent>] <prompt> | model ... | effort ... | @<agent> <prompt> | resume [--allow-write-recovery] <id> <prompt> | steer <run-id> <message> | stop <run-id> | history [id] | list]",
    getArgumentCompletions: (prefix) =>
      getSubagentArgumentCompletions(prefix, completionCache, {
        listRunning: () => [...bgManager.listRunning(), ...foregroundTracker.listRunning().filter((r) => r.stoppable)],
        listSteerable: () => [
          ...bgManager.listRunning().filter((r) => r.steerable),
          ...foregroundTracker.listRunning().filter((r) => r.steerable),
        ],
        listHistory: () => historyStore.listWithPersisted(getActiveCwd()),
        listResumable: () => {
          const inMemory = historyStore.listResumable();
          const seen = new Set(inMemory.map((e) => e.id.toLowerCase()));
          const persisted = historyStore.listPersistedRecoverable(getActiveCwd()).filter((e) => !seen.has(e.id.toLowerCase()));
          return [...inMemory, ...persisted];
        },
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
              return buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker, env });
            },
          }),
        stopBackground: (runId) => bgManager.stop(runId) || foregroundTracker.stop(runId),
        steerRunning: createUnifiedSubagentSteerer(bgManager, foregroundTracker),
        launchBackground: (task) => {
          const resolved = resolveConfiguredSubagentInput({ task, mode: "configured", toolLabel: "subagent", historyStore, signal: ctx.signal, ctx, pi, env, lensHandle });
          return resolved.ok ? bgManager.launch({ ...resolved, ctx, pi, env, historyStore, runtimeCache }) : resolved;
        },
        publishResultCard: (text, result) => publishManualResultCard(pi, text, result),
        onOverrideCommand: (kind, overrideArgs) =>
          executeSubagentOverrideCommand({ kind, rawArgs: overrideArgs, pi, ctx, env, completionCache, loadRuntime, getEpoch, setOverrideCancel }),
        runTask: (task) =>
          executeConfiguredSubagent({
            task, mode: "configured", toolLabel: "subagent", runKey: `cmd-${Date.now()}`,
            dockRuns: activeRuns, foregroundTracker, historyStore, signal: ctx.signal, ctx, env, pi, runtimeCache, lensHandle,
            stoppable: true, onWorkspaceMutated, onResumed: (runId) => bgManager.markConsumedByRunId(runId),
          }),
      });
    },
  });
}

export function registerSubagentExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  foregroundTracker: ForegroundSubagentTracker = new ForegroundSubagentTracker(),
  onWorkspaceMutated?: () => void,
  lensHandle?: TeaLensRuntimeHandle,
): { readonly listRunningBackgroundSubagents: () => Array<{ readonly id: string; readonly label: string }> } {
  const activeRuns = new Map<string, ActiveSubagentWidgetEntry>();
  const historyStore = new SubagentRunHistoryStore({ persistence: new SubagentPersistenceStore(resolveTeaHome(env)) });
  const completionCache = createCompletionCache();
  const blink = createSubagentBlinkController();
  const runtimeCache = new SessionModelRuntimeCache();
  const bgManager = new BackgroundSubagentManager(activeRuns, { pi, ...(onWorkspaceMutated ? { onWorkspaceMutated } : {}) });
  let sessionEpoch = 0;
  let activeCwd: string | undefined;
  let closeActiveDashboard: (() => void) | null = null;
  let cancelActiveOverride: (() => void) | null = null;
  const setOverrideCancel = (cancel: (() => void) | null, expected?: () => void) => {
    if (cancel) { cancelActiveOverride?.(); cancelActiveOverride = cancel; }
    else if (!expected || cancelActiveOverride === expected) cancelActiveOverride = null;
  };
  const onSessionLifecycleChange = () => {
    sessionEpoch += 1;
    const close = closeActiveDashboard; closeActiveDashboard = null; close?.();
    const cancel = cancelActiveOverride; cancelActiveOverride = null; cancel?.();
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
    history: historyStore.listWithPersisted(activeCwd),
    completedIdMap: { ...bgManager.getCompletedHistoryIdMap(), ...foregroundTracker.getCompletedHistoryIdMap() },
  });

  const onDockActivate = (ctx: ExtensionContext, runId?: string) => {
    if (closeActiveDashboard) return;
    const loadData = () => {
      const { effective, mounted } = loadRuntime(ctx.cwd);
      return buildSubagentDashboardData({ ctx, effective, mounted, historyStore, bgManager, foregroundTracker, env });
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

  const { consumePreQueuedSteer, getQueuedTurnToolCalls } = registerSubagentLifecycleHooks({ pi, activeRuns, historyStore, completionCache, blink, runtimeCache, bgManager, foregroundTracker, onSessionLifecycleChange, catalogWindow, resetCachedCatalog: () => { cachedCatalog = null; }, loadSessionCatalogRuntime, onDockActivate, onActiveCwdChange: (cwd) => { activeCwd = cwd; } });
  registerBackgroundSubagentRenderer(pi);
  registerSingleSubagentTool(pi, env, foregroundTracker, historyStore, blink, runtimeCache, bgManager, consumePreQueuedSteer, getQueuedTurnToolCalls, loadRuntime, lensHandle);
  registerParallelReadonlySubagentsTool(pi, env, foregroundTracker, historyStore, blink, runtimeCache, lensHandle);
  registerAgentsSlashCommand({
    pi, env, activeRuns, foregroundTracker, historyStore, completionCache, runtimeCache, bgManager,
    getEpoch: () => sessionEpoch, setActiveCloser: (close) => { closeActiveDashboard = close; },
    setOverrideCancel, loadRuntime, loadLiveRuns, getActiveCwd: () => activeCwd, onWorkspaceMutated, lensHandle,
  });

  return {
    listRunningBackgroundSubagents: () =>
      bgManager.listRunning().map((run) => ({ id: run.id, label: run.role ? `@${run.role}: ${run.prompt}` : run.prompt })),
  };
}
