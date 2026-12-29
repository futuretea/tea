import { lstatSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import { detectWorkflowCompletionEffect, shouldClearExistingWorkflowEffect } from "../../core/workflow/effects.js";
import {
  type WorkflowRunSnapshot,
  discoverActiveWorkflowRuns,
  extractWorkflowRunHintsFromBash,
  readWorkflowRunSnapshot,
} from "../../core/workflow/run-snapshot.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import {
  WORKFLOW_ACTIVE_RUN_ENTRY_TYPE,
  type WorkflowObserverController,
  extractBashExecutionsSinceRunEntry,
  readSessionWorkflowRunPath,
} from "./active-run-state.js";
import { dispatchWorkflowSlashCommand, getWorkflowArgumentCompletions } from "./workflow-commands.js";
import { registerWorkflowTools } from "./workflow-tools.js";
import {
  type WorkflowWidgetRuntime,
  clearWorkflowEffect,
  clearWorkflowUi,
  emitWorkflowPowerBurst,
  resolveWorkflowEffectsEnabled,
  scheduleWorkflowEffectTick,
  subscribeWorkflowEffectsBus,
  syncWorkflowUi,
} from "./workflow-widget-host.js";
import type { TeaLensRuntimeHandle } from "../session/lens/index.js";
import type { ForegroundSubagentTracker } from "../subagent/foreground-tracker.js";

interface WorkflowObserverState extends WorkflowWidgetRuntime {
  trackedPath: string | null;
  lastStatKey: string | null;
  lastObservedBashKey: string | null;
  lastScannedBashHeadKey: string | null;
  openingDashboard?: boolean;
  activePanelCloser: (() => void) | null;
}

function isTeaWorkflowEnabled(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.bundledExtensions.teaWorkflow !== false;
}

function invalidateSessionPanel(state: WorkflowObserverState): void {
  state.sessionEpoch += 1;
  clearWorkflowEffect(state);
  const closer = state.activePanelCloser;
  state.activePanelCloser = null;
  state.activePanelClearEffect = null;
  state.panelOpen = false;
  state.openingDashboard = false;
  closer?.();
}

function resetState(state: WorkflowObserverState): void {
  clearWorkflowEffect(state);
  state.trackedPath = null;
  state.lastStatKey = null;
  state.lastSnapshot = null;
  state.lastObservedBashKey = null;
  state.lastScannedBashHeadKey = null;
  state.lastSyncedUi = null;
  state.lastSyncedSnapshot = null;
}

function readStatKey(filePath: string): string | null {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function applyWorkflowSnapshotEffects(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  prev: WorkflowRunSnapshot | null,
  next: WorkflowRunSnapshot | null,
): boolean {
  const completionEffect =
    state.effectsEnabled && isInteractiveTuiMode(ctx)
      ? detectWorkflowCompletionEffect(prev, next, state.now())
      : null;
  if (completionEffect) {
    clearWorkflowEffect(state);
    if (!state.panelOpen) state.activeEffect = completionEffect;
    emitWorkflowPowerBurst(pi, completionEffect);
    return !state.panelOpen;
  }
  if (state.activeEffect && shouldClearExistingWorkflowEffect(state.activeEffect, next)) {
    clearWorkflowEffect(state);
  }
  return false;
}

function notifyTerminalWorkflowTransition(
  ctx: ExtensionContext,
  prev: WorkflowRunSnapshot | null,
  next: WorkflowRunSnapshot | null,
): void {
  if (!prev || !next || prev.runPath !== next.runPath || prev.status !== "active") return;
  if (next.status !== "completed" && next.status !== "stopped") return;
  const safeWfId = sanitizeCardText(next.workflowId).replace(/\n+/g, " ");
  const safeRunId = sanitizeCardText(next.runId).replace(/\n+/g, " ");
  ctx.ui.notify(`Workflow "${safeWfId}" (${safeRunId}) ${next.status}.`, "info");
}

function refreshTrackedSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  options: { notifyOnTerminalTransition: boolean; force?: boolean },
): WorkflowRunSnapshot | null {
  state.activeCtx = ctx;
  if (!state.trackedPath) {
    clearWorkflowEffect(state);
    state.lastSnapshot = null;
    state.lastStatKey = null;
    clearWorkflowUi(ctx, state);
    return null;
  }

  const statKey = readStatKey(state.trackedPath);
  if (!options.force && statKey !== null && statKey === state.lastStatKey && state.lastSnapshot) {
    if (state.lastSyncedUi !== ctx.ui || state.lastSyncedSnapshot !== state.lastSnapshot) {
      syncWorkflowUi(ctx, state.lastSnapshot, state);
    }
    return state.lastSnapshot;
  }

  const prev = state.lastSnapshot;
  const next = readWorkflowRunSnapshot(state.trackedPath);
  state.lastStatKey = statKey;
  state.lastSnapshot = next;

  const shouldScheduleEffect = applyWorkflowSnapshotEffects(pi, ctx, state, prev, next);
  syncWorkflowUi(ctx, next, state);
  if (shouldScheduleEffect) scheduleWorkflowEffectTick(state, ctx);
  if (options.notifyOnTerminalTransition) notifyTerminalWorkflowTransition(ctx, prev, next);
  return next;
}

function pinActiveRunPath(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  runPath: string,
  notifyOnTerminalTransition: boolean,
): WorkflowRunSnapshot | null {
  const changed = state.trackedPath !== runPath;
  state.trackedPath = runPath;
  const currentBranch = readSessionWorkflowRunPath(ctx);
  if (currentBranch.runPath !== runPath) {
    pi.appendEntry(WORKFLOW_ACTIVE_RUN_ENTRY_TYPE, { runPath });
  }
  return refreshTrackedSnapshot(pi, ctx, state, { notifyOnTerminalTransition, force: changed });
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: string; text?: unknown } => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text"))
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function syncFromBranchBashExecution(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  env: NodeJS.ProcessEnv,
  notifyOnTerminalTransition: boolean,
): boolean {
  const bashEntries = extractBashExecutionsSinceRunEntry(ctx);
  const head = bashEntries[0];
  if (!head) return false;
  const headKey = `${head.index}\0${head.command}\0${head.output}`;
  if (headKey === state.lastObservedBashKey || headKey === state.lastScannedBashHeadKey) return false;
  for (const entry of bashEntries) {
    const key = `${entry.index}\0${entry.command}\0${entry.output}`;
    if (key === state.lastObservedBashKey || key === state.lastScannedBashHeadKey) break;
    const hints = extractWorkflowRunHintsFromBash(entry.command, entry.output, ctx.cwd, env);
    const newest = hints[hints.length - 1];
    if (newest) {
      state.lastObservedBashKey = headKey;
      state.lastScannedBashHeadKey = headKey;
      pinActiveRunPath(pi, ctx, state, newest, notifyOnTerminalTransition);
      return true;
    }
  }
  state.lastScannedBashHeadKey = headKey;
  return false;
}

function restoreFromSessionOrDiscovery(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  env: NodeJS.ProcessEnv,
): void {
  resetState(state);
  state.activeCtx = ctx;
  if (!isTeaWorkflowEnabled(ctx.cwd, env)) {
    clearWorkflowUi(ctx, state);
    return;
  }
  const branch = readSessionWorkflowRunPath(ctx);
  if (branch.pinned) {
    if (branch.runPath === null) {
      if (!syncFromBranchBashExecution(pi, ctx, state, env, false)) clearWorkflowUi(ctx, state);
      return;
    }
    state.trackedPath = branch.runPath;
    if (!syncFromBranchBashExecution(pi, ctx, state, env, false)) {
      refreshTrackedSnapshot(pi, ctx, state, { notifyOnTerminalTransition: false, force: true });
    }
    return;
  }

  if (syncFromBranchBashExecution(pi, ctx, state, env, false)) return;
  const discovered = discoverActiveWorkflowRuns(ctx.cwd, { maxRuns: 50 });
  if (discovered[0]) {
    state.trackedPath = discovered[0].runPath;
    state.lastSnapshot = discovered[0];
    state.lastStatKey = readStatKey(discovered[0].runPath);
    syncWorkflowUi(ctx, discovered[0], state);
    return;
  }
  clearWorkflowUi(ctx, state);
}

function createObserverController(
  pi: ExtensionAPI,
  state: WorkflowObserverState,
  env: NodeJS.ProcessEnv,
): WorkflowObserverController {
  return {
    getTrackedPath: () => state.trackedPath,
    pinRun: (ctx, runPath, notify = false) => pinActiveRunPath(pi, ctx, state, runPath, notify),
    detachRun: (ctx) => {
      resetState(state);
      pi.appendEntry(WORKFLOW_ACTIVE_RUN_ENTRY_TYPE, { runPath: null });
      clearWorkflowUi(ctx, state);
    },
    refreshRun: (ctx, opts) =>
      refreshTrackedSnapshot(pi, ctx, state, {
        notifyOnTerminalTransition: opts?.notifyOnTerminal ?? false,
        force: opts?.force,
      }),
    syncFromBranchBash: (ctx, notify = false) => syncFromBranchBashExecution(pi, ctx, state, env, notify),
    isEnabled: (cwd) => isTeaWorkflowEnabled(cwd, env),
    clearUi: (ctx) => {
      clearWorkflowEffect(state);
      clearWorkflowUi(ctx, state);
    },
    getSessionEpoch: () => state.sessionEpoch,
    registerActivePanelCloser: (closer, expected) => {
      if (closer === null && expected && state.activePanelCloser !== expected) return;
      state.activePanelCloser = closer;
      const nextOpen = closer !== null;
      if (nextOpen) clearWorkflowEffect(state);
      if (state.panelOpen !== nextOpen) {
        state.panelOpen = nextOpen;
        if (state.activeCtx) syncWorkflowUi(state.activeCtx, state.lastSnapshot, state);
      }
    },
    registerActivePanelClearEffect: (clearEffect, expected) => {
      if (clearEffect === null && expected && state.activePanelClearEffect !== expected) return;
      state.activePanelClearEffect = clearEffect;
    },
    isEffectsEnabled: () => state.effectsEnabled,
    now: () => state.now(),
  };
}

function handleObserverToolResult(
  pi: ExtensionAPI,
  event: { toolName: string; isError?: boolean; input?: unknown; content?: unknown },
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  env: NodeJS.ProcessEnv,
): void {
  if (event.toolName !== "bash" && event.toolName !== "powershell") return;
  if (!isTeaWorkflowEnabled(ctx.cwd, env)) {
    clearWorkflowEffect(state);
    clearWorkflowUi(ctx, state);
    return;
  }
  const input = (event.input ?? {}) as Record<string, unknown>;
  const command = typeof input.command === "string" ? input.command : "";
  if (!event.isError && command) {
    const hints = extractWorkflowRunHintsFromBash(command, extractTextContent(event.content), ctx.cwd, env);
    const newest = hints[hints.length - 1];
    if (newest) {
      pinActiveRunPath(pi, ctx, state, newest, true);
      return;
    }
  }
  if (state.trackedPath) refreshTrackedSnapshot(pi, ctx, state, { notifyOnTerminalTransition: true });
}

async function dispatchGuardedWorkflowCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  controller: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const isDashboardLaunch = !args.trim();
  const startEpoch = state.sessionEpoch;
  if (isDashboardLaunch) {
    if (state.openingDashboard) return;
    state.openingDashboard = true;
  }
  try {
    await dispatchWorkflowSlashCommand(pi, args, ctx, controller, env);
  } finally {
    if (isDashboardLaunch && state.sessionEpoch === startEpoch) state.openingDashboard = false;
  }
}

function registerWorkflowObserverHooks(params: {
  readonly pi: ExtensionAPI;
  readonly state: WorkflowObserverState;
  readonly env: NodeJS.ProcessEnv;
  readonly clearRuntimeCache: () => void;
  readonly setLastCwd: (cwd: string) => void;
}): void {
  const { pi, state, env, clearRuntimeCache, setLastCwd } = params;
  subscribeWorkflowEffectsBus(pi, state, env);

  pi.on("session_start", (_event, ctx) => {
    setLastCwd(ctx.cwd);
    state.activeCtx = ctx;
    state.effectsEnabled = resolveWorkflowEffectsEnabled(ctx, env);
    subscribeWorkflowEffectsBus(pi, state, env);
    invalidateSessionPanel(state);
    clearRuntimeCache();
    restoreFromSessionOrDiscovery(pi, ctx, state, env);
  });
  pi.on("session_tree", (_event, ctx) => {
    setLastCwd(ctx.cwd);
    state.activeCtx = ctx;
    invalidateSessionPanel(state);
    restoreFromSessionOrDiscovery(pi, ctx, state, env);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    state.unsubEffectsBus?.();
    state.unsubEffectsBus = null;
    state.effectsEnabled = false;
    state.activeCtx = null;
    invalidateSessionPanel(state);
    clearRuntimeCache();
    resetState(state);
    clearWorkflowUi(ctx, state);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    setLastCwd(ctx.cwd);
    if (!isTeaWorkflowEnabled(ctx.cwd, env)) {
      clearWorkflowEffect(state);
      clearWorkflowUi(ctx, state);
      return undefined;
    }
    syncFromBranchBashExecution(pi, ctx, state, env, true);
    refreshTrackedSnapshot(pi, ctx, state, { notifyOnTerminalTransition: true });
    return undefined;
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (!isTeaWorkflowEnabled(ctx.cwd, env)) {
      clearWorkflowEffect(state);
      clearWorkflowUi(ctx, state);
      return;
    }
    syncFromBranchBashExecution(pi, ctx, state, env, true);
    refreshTrackedSnapshot(pi, ctx, state, { notifyOnTerminalTransition: true });
  });
  pi.on("tool_result", (event, ctx) => {
    handleObserverToolResult(pi, event, ctx, state, env);
    return undefined;
  });
}

export function registerWorkflowObserverExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  foregroundTracker?: ForegroundSubagentTracker,
  now: () => number = Date.now,
  lensHandle?: TeaLensRuntimeHandle,
): void {
  const state: WorkflowObserverState = {
    trackedPath: null,
    lastStatKey: null,
    lastSnapshot: null,
    lastObservedBashKey: null,
    lastScannedBashHeadKey: null,
    lastSyncedUi: null,
    lastSyncedSnapshot: null,
    openingDashboard: false,
    sessionEpoch: 0,
    activePanelCloser: null,
    activePanelClearEffect: null,
    panelOpen: false,
    activeCtx: null,
    effectsEnabled: false,
    activeEffect: null,
    effectTimer: null,
    widgetRequestRender: null,
    unsubEffectsBus: null,
    now,
  };
  let lastCwd: string | null = null;
  const completionCache: Parameters<typeof getWorkflowArgumentCompletions>[3] = { cwd: "", atMs: 0, entries: [] };
  const controller = createObserverController(pi, state, env);
  state.onActivate = (ctx: ExtensionContext) => {
    lastCwd = ctx.cwd;
    void dispatchGuardedWorkflowCommand(pi, "", ctx, state, controller, env).catch((err: unknown) => {
      void err;
    });
  };
  const tools = registerWorkflowTools(pi, controller, env, undefined, foregroundTracker, lensHandle);
  registerWorkflowObserverHooks({
    pi,
    state,
    env,
    clearRuntimeCache: () => tools.clearRuntimeCache(),
    setLastCwd: (cwd) => { lastCwd = cwd; },
  });

  const commandHandler = async (args: string, ctx: ExtensionContext) => {
    lastCwd = ctx.cwd;
    await dispatchGuardedWorkflowCommand(pi, args, ctx, state, controller, env);
  };
  const completeArgs = (prefix: string) => {
    const cwd = lastCwd ?? process.cwd();
    if (!controller.isEnabled(cwd)) return null;
    return getWorkflowArgumentCompletions(prefix, cwd, env, completionCache);
  };
  pi.registerCommand("workflow", {
    description: "Open workflow dashboard or run TWL subcommands: /workflow [list|show|new|save|run|status|answer|amend|stop|resume|attach|detach]",
    getArgumentCompletions: completeArgs,
    handler: commandHandler,
  });
  pi.registerCommand("wf", {
    description: "Alias for /workflow (opens interactive workflow panel when invoked without arguments)",
    getArgumentCompletions: completeArgs,
    handler: commandHandler,
  });
}
