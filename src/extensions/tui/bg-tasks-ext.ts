import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { createPlanRedirMatcher, createTempRedirMatcher } from "../../core/guard/plan-guard.js";
import {
  detectGitWriteSubcommand,
  evaluateToolCallGuardrail,
  isShellMutatingCommand,
} from "../../core/guardrails.js";
import { findProtectedPathHitForFile, formatProtectedPathBlockReason } from "../../core/protected-paths.js";
import { makeCachedLinesComponent } from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import {
  type BgProcessManager,
  type BgTaskEvent,
  formatIncrementalBgLogsBody,
  getSharedBgProcessManager,
  resolveBgTargetCwd,
} from "../../core/tui/bg-process-manager.js";
import {
  formatBgTaskSummaryLine,
  renderBgCallLines,
  renderBgResultLines,
} from "../../core/tui/bg-tasks-panel.js";
import { evaluateWorkflowStateGuard } from "../../core/guard/workflow-run-guard.js";
import { resolveActivePlanGuardState } from "../plan/plan-state.js";
import { isInteractiveTuiMode, readSessionReadonlyMode } from "../session/branch-state.js";
import { createBgTaskWakeController, type BgTaskWakeController } from "./bg-task-wake.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";
import {
  type BgTasksPanelTui,
  TeaBgTasksPanel,
  createBgDockOpener,
  createBgTasksDockWidget,
  openBgTasksPanel,
} from "./bg-tasks-panel-host.js";

export { type BgTasksPanelTui, TeaBgTasksPanel };

export const BG_TASK_TOOL_NAME = "background_task";
export const BG_TASKS_STATUS_KEY = "tea-bg-tasks";
export const BG_TASKS_WIDGET_KEY = "tea-bg-tasks-widget";
const BG_WIDGET_TICK_MS = 1000;

const DEFAULT_TOOL_LOG_TAIL = 80;
const DEFAULT_SLASH_LOG_TAIL = 30;

const BgTaskParameters = Type.Object({
  action: Type.Union(
    [Type.Literal("start"), Type.Literal("list"), Type.Literal("logs"), Type.Literal("stop")],
    { description: "Action to perform on managed background processes." },
  ),
  command: Type.Optional(Type.String({ description: "Shell command to run in the background (required for start)." })),
  label: Type.Optional(Type.String({ description: "Optional short display label (defaults to command summary)." })),
  cwd: Type.Optional(Type.String({ description: "Optional working directory relative to current cwd or absolute." })),
  id: Type.Optional(Type.String({ description: "Managed task id such as sh-1 (required for logs and stop)." })),
  tail: Type.Optional(Type.Number({ description: "Number of recent log lines to return for logs (default 80)." })),
  wakeOnExit: Type.Optional(Type.Boolean({ description: "On start, trigger a follow-up model turn when the process exits naturally (not manual stop). Default false." })),
});

function isBgCommandMutating(
  trimmed: string,
  planMode: ReturnType<typeof resolveActivePlanGuardState>,
  blockedRoots: readonly string[],
): boolean {
  const allowRedir = planMode?.active
    ? createPlanRedirMatcher(planMode, blockedRoots)
    : createTempRedirMatcher(blockedRoots);
  return isShellMutatingCommand(trimmed, 0, { isAllowedRedirTarget: allowRedir });
}

function checkMutatedTargetCwd(
  targetCwd: string,
  baseCwd: string,
  guardrails: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["guardrails"],
  activeWorkflowRunPaths: readonly string[],
): string | null {
  const protectedPaths = guardrails.protectedPaths ?? [];
  const hit =
    findProtectedPathHitForFile(targetCwd, protectedPaths, baseCwd) ??
    findProtectedPathHitForFile(resolve(targetCwd, "__bg_probe__"), protectedPaths, baseCwd);
  if (hit) return formatProtectedPathBlockReason(hit);

  if (guardrails.protectWorkflowState !== false) {
    const wfDecision = evaluateWorkflowStateGuard(
      { toolName: "write", input: { path: resolve(targetCwd, "run.json") }, cwd: baseCwd },
      activeWorkflowRunPaths,
    );
    if (wfDecision?.action === "block") return wfDecision.reason;
  }
  return null;
}

function validateBgStartCommand(
  command: string,
  rawCwd: string | undefined,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): { ok: true; cwd: string; mutated: boolean } | { ok: false; reason: string; hardTerminate: boolean } {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, reason: "Background command cannot be empty.", hardTerminate: false };
  let targetCwd: string;
  try {
    targetCwd = resolveBgTargetCwd(rawCwd, ctx.cwd);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err), hardTerminate: false };
  }

  if (detectGitWriteSubcommand(trimmed).isGitCommit) {
    return {
      ok: false,
      reason: '[guard-git-write-auth] Blocked "git commit" in background task. Run git commit foreground so pre_commit gates can execute.',
      hardTerminate: true,
    };
  }

  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const readonlyModeEnabled = readSessionReadonlyMode(ctx);
  const planMode = resolveActivePlanGuardState(ctx, env);
  const activeWorkflowRunPaths = readSessionActiveWorkflowRunPaths(ctx).map((p) =>
    isAbsolute(p) ? resolve(p) : resolve(ctx.cwd, p),
  );
  const decision = evaluateToolCallGuardrail(
    { toolName: "bash", input: { command: trimmed }, cwd: targetCwd, policyBaseCwd: ctx.cwd },
    effective.guardrails,
    { readonlyModeEnabled, gitWriteAuthorizedOnce: false, activeWorkflowRunPaths, planMode, teaHome },
  );
  if (decision.action === "block") {
    return { ok: false, reason: decision.reason, hardTerminate: true };
  }

  const mutated = isBgCommandMutating(trimmed, planMode, [targetCwd, ctx.cwd, teaHome]);
  if (planMode?.active && mutated) {
    return {
      ok: false,
      reason: "[guard-plan-readonly] Blocked mutating background command while Plan mode is active.",
      hardTerminate: true,
    };
  }
  if (mutated && targetCwd !== ctx.cwd) {
    const cwdBlock = checkMutatedTargetCwd(targetCwd, ctx.cwd, effective.guardrails, activeWorkflowRunPaths);
    if (cwdBlock) return { ok: false, reason: cwdBlock, hardTerminate: true };
  }
  return { ok: true, cwd: targetCwd, mutated };
}

const bgDockOpeners = new WeakMap<BgProcessManager, (taskId?: string) => void>();

function syncBgStatusBar(ctx: ExtensionContext | null, manager: BgProcessManager): void {
  if (!ctx) return;
  const ui = ctx.ui as {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (key: string, content: ((tui: { requestRender?: () => void }, theme: FooterThemeAdapter) => ReturnType<typeof createBgTasksDockWidget>) | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }) => void;
  } | undefined;
  const runningTasks = manager.list().filter((t) => t.status === "running");
  const running = runningTasks.length;
  const canMountWidget = isInteractiveTuiMode(ctx) && typeof ui?.setWidget === "function";
  ui?.setStatus?.(BG_TASKS_STATUS_KEY, !canMountWidget && running > 0 ? `[bg: ${running} running · /tasks]` : undefined);
  if (!isInteractiveTuiMode(ctx) || typeof ui?.setWidget !== "function") return;
  if (running === 0) { ui.setWidget(BG_TASKS_WIDGET_KEY, undefined); return; }
  ui.setWidget(BG_TASKS_WIDGET_KEY, (tui, theme) => createBgTasksDockWidget({ runningTasks, tui, theme, tickMs: BG_WIDGET_TICK_MS, onOpenTask: bgDockOpeners.get(manager) }), { placement: "belowEditor" });
}

type BgTaskToolParams = {
  action: "start" | "list" | "logs" | "stop";
  command?: string;
  label?: string;
  cwd?: string;
  id?: string;
  tail?: number;
  wakeOnExit?: boolean;
};

type BgTaskToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
};

function runBgToolStart(
  params: BgTaskToolParams,
  ctx: ExtensionContext,
  manager: BgProcessManager,
  env: NodeJS.ProcessEnv,
): BgTaskToolResult {
  const check = validateBgStartCommand(params.command ?? "", params.cwd, ctx, env);
  if (!check.ok) throw new Error(check.reason);
  const task = manager.start({
    command: params.command ?? "",
    cwd: check.cwd,
    baseCwd: ctx.cwd,
    env,
    ...(params.label ? { label: params.label } : {}),
  });
  syncBgStatusBar(ctx, manager);
  return {
    content: [
      {
        type: "text",
        text: `Started background task ${task.id} (${task.label}, pid ${task.pid ?? "pending"}). Use /tasks or background_task(action="logs"|"stop", id="${task.id}") to inspect or stop it.`,
      },
    ],
    details: { action: "start", task, mutated: check.mutated },
  };
}

function runBgToolLogs(id: string, tailRaw: number | undefined, manager: BgProcessManager, cursors: Map<string, number>): BgTaskToolResult {
  const hasTail = typeof tailRaw === "number" && Number.isFinite(tailRaw);
  const found = manager.getIncrementalLogs(id, hasTail ? undefined : cursors.get(id.replace(/^#/, "")), hasTail ? tailRaw : DEFAULT_TOOL_LOG_TAIL);
  if (!found) throw new Error(`Unknown background task: ${id}`);
  cursors.set(found.task.id, found.nextCursor);
  return {
    content: [{ type: "text", text: `${formatBgTaskSummaryLine(found.task)}\n$ ${found.task.command}\n\n${formatIncrementalBgLogsBody(found)}` }],
    details: { action: "logs", task: found.task, returnedLines: found.newLines.length, usedCursor: found.usedCursor },
  };
}

function runBgToolStop(id: string, ctx: ExtensionContext, manager: BgProcessManager): BgTaskToolResult {
  const stopped = manager.stop(id);
  syncBgStatusBar(ctx, manager);
  if (!stopped) {
    const existing = manager.get(id);
    if (!existing) throw new Error(`Unknown background task: ${id}`);
    return {
      content: [{ type: "text", text: `Background task ${existing.id} is already ${existing.status}.` }],
      details: { action: "stop", task: existing, stopped: false },
    };
  }
  return {
    content: [{ type: "text", text: `Stopping background task ${id} (SIGTERM sent; SIGKILL after 2s if needed).` }],
    details: { action: "stop", id, stopped: true },
  };
}

function executeBgTaskTool(
  params: BgTaskToolParams,
  ctx: ExtensionContext,
  manager: BgProcessManager,
  env: NodeJS.ProcessEnv,
  cursors: Map<string, number>,
): BgTaskToolResult {
  if (params.action === "start") return runBgToolStart(params, ctx, manager, env);
  if (params.action === "list") {
    const tasks = manager.list();
    const text = tasks.length === 0 ? "No managed background tasks." : tasks.map((t) => formatBgTaskSummaryLine(t)).join("\n");
    return { content: [{ type: "text", text }], details: { action: "list", count: tasks.length, tasks } };
  }
  const id = params.id?.trim();
  if (!id) throw new Error(`Parameter "id" is required for action="${params.action}".`);
  if (params.action === "logs") return runBgToolLogs(id, params.tail, manager, cursors);
  return runBgToolStop(id, ctx, manager);
}

function handleTasksRunSubcommand(rest: string, ctx: ExtensionContext, manager: BgProcessManager, env: NodeJS.ProcessEnv): void {
  if (!rest) {
    ctx.ui.notify("Usage: /tasks run <command>", "warning");
    return;
  }
  const check = validateBgStartCommand(rest, undefined, ctx, env);
  if (!check.ok) {
    ctx.ui.notify(check.reason, "error");
    return;
  }
  try {
    const task = manager.start({ command: rest, cwd: check.cwd, baseCwd: ctx.cwd, env });
    syncBgStatusBar(ctx, manager);
    ctx.ui.notify(`Started ${task.id} (${task.label}, pid ${task.pid ?? "pending"}). Use /tasks to view logs or stop.`, "info");
  } catch (err) {
    ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
  }
}

function handleTasksStopSubcommand(rest: string, ctx: ExtensionContext, manager: BgProcessManager): void {
  if (!rest) {
    ctx.ui.notify("Usage: /tasks stop <id|all>", "warning");
    return;
  }
  if (rest.toLowerCase() === "all") {
    const count = manager.runningCount();
    if (count === 0) {
      ctx.ui.notify("No running background tasks to stop.", "info");
      return;
    }
    manager.stopAll();
    syncBgStatusBar(ctx, manager);
    ctx.ui.notify(`Stopping ${count} running background task(s)...`, "info");
    return;
  }
  const ok = manager.stop(rest);
  syncBgStatusBar(ctx, manager);
  ctx.ui.notify(ok ? `Stopping background task ${rest}...` : `Background task ${rest} is not running.`, ok ? "info" : "warning");
}

async function handleTasksLogsSubcommand(params: {
  rest: string;
  ctx: ExtensionContext;
  manager: BgProcessManager;
  getEpoch: () => number;
  setActiveCloser: (close: (() => void) | null) => void;
}): Promise<void> {
  const { rest, ctx, manager, getEpoch, setActiveCloser } = params;
  if (!rest) {
    ctx.ui.notify("Usage: /tasks logs <id>", "warning");
    return;
  }
  const found = manager.getLogs(rest, DEFAULT_SLASH_LOG_TAIL);
  if (!found) {
    ctx.ui.notify(`Unknown background task: ${rest}`, "warning");
    return;
  }
  if (isInteractiveTuiMode(ctx) && typeof ctx.ui?.custom === "function") {
    await openBgTasksPanel({
      ctx,
      manager,
      syncStatus: () => syncBgStatusBar(ctx, manager),
      initialLogTaskId: found.task.id,
      getEpoch,
      setActiveCloser,
    });
    return;
  }
  ctx.ui.notify(`${formatBgTaskSummaryLine(found.task)}\n${found.lines.join("\n") || "(no output captured)"}`, "info");
}

async function handleTasksSlashCommand(params: {
  rawArgs: string;
  ctx: ExtensionContext;
  manager: BgProcessManager;
  env: NodeJS.ProcessEnv;
  getEpoch: () => number;
  setActiveCloser: (close: (() => void) | null) => void;
}): Promise<void> {
  const { rawArgs, ctx, manager, env, getEpoch, setActiveCloser } = params;
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    await openBgTasksPanel({
      ctx,
      manager,
      syncStatus: () => syncBgStatusBar(ctx, manager),
      getEpoch,
      setActiveCloser,
    });
    return;
  }
  const spaceIdx = trimmed.indexOf(" ");
  const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (sub === "help" || sub === "-h" || sub === "--help") {
    ctx.ui.notify("Usage: /tasks [run <command> | list | logs <id> | stop <id|all> | clear]", "info");
    return;
  }
  if (sub === "list") {
    const tasks = manager.list();
    ctx.ui.notify(tasks.length === 0 ? "No managed background tasks." : tasks.map((t) => formatBgTaskSummaryLine(t)).join("\n"), "info");
    return;
  }
  if (sub === "clear") {
    const removed = manager.clearCompleted();
    ctx.ui.notify(removed > 0 ? `Cleared ${removed} completed background task(s).` : "No completed background tasks to clear.", "info");
    return;
  }
  if (sub === "run") return handleTasksRunSubcommand(rest, ctx, manager, env);
  if (sub === "stop") return handleTasksStopSubcommand(rest, ctx, manager);
  if (sub === "logs") return handleTasksLogsSubcommand({ rest, ctx, manager, getEpoch, setActiveCloser });
  ctx.ui.notify("Unknown subcommand. Usage: /tasks [run <command> | list | logs <id> | stop <id|all> | clear]", "warning");
}

function getTasksCommandCompletions(prefix: string, manager: BgProcessManager) {
  const lower = prefix.trimStart().toLowerCase();
  const parts = lower.split(/\s+/);
  if (parts.length <= 1 && !prefix.endsWith(" ")) {
    const subcommands = [
      { value: "run ", label: "run", description: "Start a managed background command" },
      { value: "list", label: "list", description: "List running and recent background tasks" },
      { value: "logs ", label: "logs", description: "Inspect live logs for a task id" },
      { value: "stop ", label: "stop", description: "Stop a task id or all running tasks" },
      { value: "clear", label: "clear", description: "Remove completed tasks from history" },
    ].filter((item) => item.label.startsWith(parts[0] ?? ""));
    return subcommands.length > 0 ? subcommands : null;
  }
  const sub = parts[0];
  const argPrefix = parts.slice(1).join(" ");
  if (sub === "stop") {
    const running = manager
      .list()
      .filter((t) => t.status === "running")
      .map((t) => ({ value: `stop ${t.id}`, label: t.id, description: t.label }));
    const all = running.length > 0 ? [{ value: "stop all", label: "all", description: "Stop all running tasks" }, ...running] : [];
    const filtered = all.filter((item) => item.label.toLowerCase().startsWith(argPrefix));
    return filtered.length > 0 ? filtered : null;
  }
  if (sub === "logs") {
    const filtered = manager
      .list()
      .map((t) => ({ value: `logs ${t.id}`, label: t.id, description: `[${t.status}] ${t.label}` }))
      .filter((item) => item.label.toLowerCase().startsWith(argPrefix));
    return filtered.length > 0 ? filtered : null;
  }
  return null;
}

function extractResultText(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function notifyBgTaskTransition(ctx: ExtensionContext | null, event: BgTaskEvent): void {
  if (event.kind !== "exited" || !event.task || !ctx?.ui?.notify) return;
  const task = event.task;
  if (task.status === "failed") {
    const exitTag = task.exitCode !== null ? `exit ${task.exitCode}` : task.signal ?? "failed";
    ctx.ui.notify(
      `Background task ${task.id} (${task.label}) failed (${exitTag}). Run /tasks logs ${task.id} to inspect.`,
      "warning",
    );
  } else if (task.status === "exited") {
    ctx.ui.notify(`Background task ${task.id} (${task.label}) finished (exit 0).`, "info");
  }
}

function syncWakeAfterBgTool(
  params: BgTaskToolParams,
  result: BgTaskToolResult,
  ctx: ExtensionContext,
  wake: Pick<BgTaskWakeController, "arm" | "markConsumed">,
): void {
  const task = (result.details as { task?: { id?: unknown; status?: unknown } }).task;
  const taskId = typeof task?.id === "string" ? task.id : undefined;
  if (params.action === "start" && params.wakeOnExit === true && taskId) {
    wake.arm(taskId, ctx);
  } else if (params.action === "logs" && taskId && task?.status !== "running") {
    wake.markConsumed(taskId);
  } else if (params.action === "stop") {
    const normalizedId = taskId ?? params.id?.trim().replace(/^#/, "");
    if (normalizedId) wake.markConsumed(normalizedId);
  }
}

function registerBgTaskTool(
  pi: ExtensionAPI,
  manager: BgProcessManager,
  env: NodeJS.ProcessEnv,
  activateCtx: (ctx: ExtensionContext) => void,
  wake: Pick<BgTaskWakeController, "arm" | "markConsumed">,
  logCursors: Map<string, number>,
): void {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== BG_TASK_TOOL_NAME) return undefined;
    const input = (event.input ?? {}) as { action?: unknown; command?: unknown; cwd?: unknown };
    if (input.action !== "start") return undefined;
    const cmd = typeof input.command === "string" ? input.command : "";
    const rawCwd = typeof input.cwd === "string" ? input.cwd : undefined;
    const check = validateBgStartCommand(cmd, rawCwd, ctx, env);
    if (!check.ok && check.hardTerminate) {
      return { block: true, reason: check.reason, terminate: true };
    }
    return undefined;
  });

  pi.registerTool({
    name: BG_TASK_TOOL_NAME,
    label: "Background Task",
    description:
      "Start, list, inspect logs of, or stop managed long-running background shell processes (such as dev servers, watchers, or daemons) so they remain visible in the TUI status bar and /tasks panel and are cleaned up when tea exits. Pass wakeOnExit=true on start to get a follow-up turn on natural process exit (not manual stop).",
    promptSnippet:
      "Manage background shell processes (start, list, logs, stop) in status bar and /tasks; wakeOnExit triggers a follow-up turn on natural exit.",
    parameters: BgTaskParameters,
    exposure: "model-only",
    executionMode: "sequential",
    renderShell: "self",
    renderCall: (args, theme, context) =>
      makeCachedLinesComponent((width) => renderBgCallLines(args, width, theme as FooterThemeAdapter, context.outputPad)),
    renderResult: (result, options, theme, context) =>
      makeCachedLinesComponent((width) =>
        renderBgResultLines(extractResultText(result.content), width, theme as FooterThemeAdapter, {
          expanded: options.expanded,
          isError: Boolean((context as { isError?: unknown }).isError),
          padX: context.outputPad,
        }),
      ),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      activateCtx(ctx);
      const result = executeBgTaskTool(params, ctx, manager, env, logCursors);
      syncWakeAfterBgTool(params, result, ctx, wake);
      return result;
    },
  });
}

function clearBgUiOnShutdown(ctx: ExtensionContext): void {
  const ui = ctx.ui as {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (key: string, content: undefined) => void;
  } | undefined;
  ui?.setStatus?.(BG_TASKS_STATUS_KEY, undefined);
  if (isInteractiveTuiMode(ctx)) ui?.setWidget?.(BG_TASKS_WIDGET_KEY, undefined);
}

export function registerBgTasksExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  managerOverride?: BgProcessManager,
): void {
  const manager = managerOverride ?? getSharedBgProcessManager();
  let activeCtx: ExtensionContext | null = null;
  let closeActivePanel: (() => void) | null = null;
  let sessionEpoch = 0;
  let unsubscribeManager: (() => void) | null = null;
  bgDockOpeners.set(manager, createBgDockOpener({
    manager, getCtx: () => activeCtx, hasActivePanel: () => closeActivePanel !== null,
    syncStatus: (ctx) => syncBgStatusBar(ctx, manager), getEpoch: () => sessionEpoch,
    setActiveCloser: (close) => { closeActivePanel = close; },
  }));

  const activateCtx = (ctx: ExtensionContext) => {
    activeCtx = ctx;
    if (unsubscribeManager) return;
    unsubscribeManager = manager.subscribe((event: BgTaskEvent) => {
      if (event.kind === "output") return;
      syncBgStatusBar(activeCtx, manager);
      notifyBgTaskTransition(activeCtx, event);
    });
  };

  const logCursors = new Map<string, number>();
  const resetUiForBoundary = (ctx: ExtensionContext) => {
    sessionEpoch += 1;
    logCursors.clear();
    const close = closeActivePanel;
    closeActivePanel = null;
    close?.();
    activateCtx(ctx);
    syncBgStatusBar(ctx, manager);
  };

  pi.on("session_start", (_event, ctx) => resetUiForBoundary(ctx));
  pi.on("session_tree", (_event, ctx) => resetUiForBoundary(ctx));
  pi.on("session_compact", () => { logCursors.clear(); });
  pi.on("session_shutdown", (event, ctx) => {
    sessionEpoch += 1;
    logCursors.clear();
    const close = closeActivePanel;
    closeActivePanel = null;
    close?.();
    unsubscribeManager?.();
    unsubscribeManager = null;
    activeCtx = null;
    clearBgUiOnShutdown(ctx);
    if ((event as { reason?: unknown } | undefined)?.reason === "quit") manager.stopAll();
  });

  const wake = createBgTaskWakeController(pi, manager);
  registerBgTaskTool(pi, manager, env, activateCtx, wake, logCursors);

  const commandSpec = {
    description: "Inspect and manage background processes: /tasks [run <cmd> | list | logs <id> | stop <id|all> | clear]",
    getArgumentCompletions: (prefix: string) => getTasksCommandCompletions(prefix, manager),
    async handler(args: string, ctx: ExtensionContext) {
      activateCtx(ctx);
      await handleTasksSlashCommand({
        rawArgs: args,
        ctx,
        manager,
        env,
        getEpoch: () => sessionEpoch,
        setActiveCloser: (close) => {
          closeActivePanel = close;
        },
      });
    },
  };

  pi.registerCommand("tasks", commandSpec);
  pi.registerCommand("bg", { ...commandSpec, description: "Alias for /tasks — inspect and manage background processes" });
}
