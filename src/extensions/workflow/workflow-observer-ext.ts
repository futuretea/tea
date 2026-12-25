import { lstatSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { type TuiMouseEventLike, isLeftClick, makeCachedLinesComponent } from "../../core/tui/action-hint.js";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { formatWorkflowFooterBadge, renderWorkflowActiveWidgetLines } from "../../core/workflow/run-render.js";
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
import type { ForegroundSubagentTracker } from "../subagent/foreground-tracker.js";

const WORKFLOW_STATUS_KEY = "tea-workflow";
const WORKFLOW_WIDGET_KEY = "tea-workflow-active";

interface WorkflowObserverState {
  trackedPath: string | null;
  lastStatKey: string | null;
  lastSnapshot: WorkflowRunSnapshot | null;
  lastObservedBashKey: string | null;
  lastScannedBashHeadKey: string | null;
  lastSyncedUi: unknown;
  lastSyncedSnapshot: WorkflowRunSnapshot | null;
  openingDashboard?: boolean;
  sessionEpoch: number;
  activePanelCloser: (() => void) | null;
  onActivate?: (ctx: ExtensionContext) => void;
}

function isTeaWorkflowEnabled(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.bundledExtensions.teaWorkflow !== false;
}

function clearWorkflowUi(ctx: ExtensionContext, state?: WorkflowObserverState): void {
  const ui = ctx.ui as {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (key: string, content: unknown, options?: { placement?: string }) => void;
  };
  ui.setStatus?.(WORKFLOW_STATUS_KEY, undefined);
  if (isInteractiveTuiMode(ctx)) {
    ui.setWidget?.(WORKFLOW_WIDGET_KEY, undefined);
  }
  if (state) {
    state.lastSyncedUi = null;
    state.lastSyncedSnapshot = null;
  }
}

function syncWorkflowUi(
  ctx: ExtensionContext,
  snapshot: WorkflowRunSnapshot | null,
  state?: WorkflowObserverState,
): void {
  const ui = ctx.ui as {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (
      key: string,
      content: ((tui: unknown, theme: FooterThemeAdapter) => ReturnType<typeof makeCachedLinesComponent>) | undefined,
      options?: { placement?: "aboveEditor" | "belowEditor" },
    ) => void;
  };
  const canMountWidget = isInteractiveTuiMode(ctx) && typeof ui.setWidget === "function";
  ui.setStatus?.(WORKFLOW_STATUS_KEY, !canMountWidget ? formatWorkflowFooterBadge(snapshot) : undefined);
  if (state) {
    state.lastSyncedUi = ctx.ui;
    state.lastSyncedSnapshot = snapshot;
  }
  if (!isInteractiveTuiMode(ctx) || typeof ui.setWidget !== "function") return;
  if (!snapshot || (snapshot.status !== "active" && snapshot.status !== "blocked")) {
    ui.setWidget(WORKFLOW_WIDGET_KEY, undefined);
    return;
  }
  ui.setWidget(
    WORKFLOW_WIDGET_KEY,
    (_tui, theme) => {
      let lastLineCount = 1;
      const comp = makeCachedLinesComponent((w) => {
        const lines = renderWorkflowActiveWidgetLines(snapshot, w, theme);
        lastLineCount = lines.length;
        return lines;
      });
      return {
        ...comp,
        handleMouse: (event: TuiMouseEventLike) => {
          if (!state?.onActivate || !isLeftClick(event) || typeof event.y !== "number") return undefined;
          if (event.y < 0 || event.y >= lastLineCount) return undefined;
          state.onActivate(ctx);
          return { handled: true };
        },
      };
    },
    { placement: "aboveEditor" },
  );
}

function invalidateSessionPanel(state: WorkflowObserverState): void {
  state.sessionEpoch += 1;
  const closer = state.activePanelCloser;
  state.activePanelCloser = null;
  state.openingDashboard = false;
  closer?.();
}

function resetState(state: WorkflowObserverState): void {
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

function refreshTrackedSnapshot(
  ctx: ExtensionContext,
  state: WorkflowObserverState,
  options: { notifyOnTerminalTransition: boolean; force?: boolean },
): WorkflowRunSnapshot | null {
  if (!state.trackedPath) {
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
  syncWorkflowUi(ctx, next, state);

  if (
    options.notifyOnTerminalTransition &&
    prev &&
    next &&
    prev.runPath === next.runPath &&
    prev.status === "active" &&
    (next.status === "completed" || next.status === "stopped")
  ) {
    const safeWfId = sanitizeCardText(next.workflowId).replace(/\n+/g, " ");
    const safeRunId = sanitizeCardText(next.runId).replace(/\n+/g, " ");
    ctx.ui.notify(`Workflow "${safeWfId}" (${safeRunId}) ${next.status}.`, "info");
  }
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
  return refreshTrackedSnapshot(ctx, state, { notifyOnTerminalTransition, force: changed });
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
  if (!isTeaWorkflowEnabled(ctx.cwd, env)) {
    clearWorkflowUi(ctx);
    return;
  }
  const branch = readSessionWorkflowRunPath(ctx);
  if (branch.pinned) {
    if (branch.runPath === null) {
      if (!syncFromBranchBashExecution(pi, ctx, state, env, false)) clearWorkflowUi(ctx);
      return;
    }
    state.trackedPath = branch.runPath;
    if (!syncFromBranchBashExecution(pi, ctx, state, env, false)) {
      refreshTrackedSnapshot(ctx, state, { notifyOnTerminalTransition: false, force: true });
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
  clearWorkflowUi(ctx);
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
      clearWorkflowUi(ctx);
    },
    refreshRun: (ctx, opts) =>
      refreshTrackedSnapshot(ctx, state, {
        notifyOnTerminalTransition: opts?.notifyOnTerminal ?? false,
        force: opts?.force,
      }),
    syncFromBranchBash: (ctx, notify = false) => syncFromBranchBashExecution(pi, ctx, state, env, notify),
    isEnabled: (cwd) => isTeaWorkflowEnabled(cwd, env),
    clearUi: (ctx) => clearWorkflowUi(ctx, state),
    getSessionEpoch: () => state.sessionEpoch,
    registerActivePanelCloser: (closer) => {
      state.activePanelCloser = closer;
    },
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
  if (state.trackedPath) refreshTrackedSnapshot(ctx, state, { notifyOnTerminalTransition: true });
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

export function registerWorkflowObserverExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  foregroundTracker?: ForegroundSubagentTracker,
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
  };
  let lastCwd: string | null = null;
  const completionCache: Parameters<typeof getWorkflowArgumentCompletions>[3] = { cwd: "", atMs: 0, entries: [] };
  const controller = createObserverController(pi, state, env);
  state.onActivate = (ctx: ExtensionContext) => {
    lastCwd = ctx.cwd;
    void dispatchGuardedWorkflowCommand(pi, "", ctx, state, controller, env);
  };
  const tools = registerWorkflowTools(pi, controller, env, undefined, foregroundTracker);

  pi.on("session_start", (_event, ctx) => {
    lastCwd = ctx.cwd;
    invalidateSessionPanel(state);
    tools.clearRuntimeCache();
    restoreFromSessionOrDiscovery(pi, ctx, state, env);
  });
  pi.on("session_tree", (_event, ctx) => {
    lastCwd = ctx.cwd;
    invalidateSessionPanel(state);
    restoreFromSessionOrDiscovery(pi, ctx, state, env);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    invalidateSessionPanel(state);
    tools.clearRuntimeCache();
    resetState(state);
    clearWorkflowUi(ctx);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    lastCwd = ctx.cwd;
    if (!isTeaWorkflowEnabled(ctx.cwd, env)) { clearWorkflowUi(ctx, state); return undefined; }
    syncFromBranchBashExecution(pi, ctx, state, env, true);
    refreshTrackedSnapshot(ctx, state, { notifyOnTerminalTransition: true });
    return undefined;
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (!isTeaWorkflowEnabled(ctx.cwd, env)) { clearWorkflowUi(ctx, state); return; }
    syncFromBranchBashExecution(pi, ctx, state, env, true);
    refreshTrackedSnapshot(ctx, state, { notifyOnTerminalTransition: true });
  });
  pi.on("tool_result", (event, ctx) => {
    handleObserverToolResult(pi, event, ctx, state, env);
    return undefined;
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
