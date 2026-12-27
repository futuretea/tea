import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { TUI_POWER_BURST_EVENT } from "../../../core/config/display-config.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import {
  makeCachedLinesComponent,
  makeLinesComponent,
} from "../../../core/tui/action-hint.js";
import { detectTodoCompletionEffect } from "../../../core/tui/todo/effects.js";
import {
  type TodoBranchState,
  type TodoTaskInput,
  formatTodoPlainText,
  formatTodoToolSummary,
  validateAndNormalizeTodoTasks,
} from "../../../core/tui/todo/graph.js";
import { renderTodoWriteResultLines } from "../../../core/tui/todo/panel-render.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../../plan/plan-state.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  openTodoInlinePanel,
  parseTodoExportArgs,
  runTodoTwlExportFlow,
} from "./todo-panel-host.js";
import {
  type TodoContextMessageLike,
  buildMidRunTodoResumeMessage,
  buildTodoContextSyncNotice,
  createEmptyTodoState,
  persistSessionTodoState,
  readSessionTodoState,
  restoreLastContextTodoState,
} from "./todo-state.js";
import {
  type TodoWidgetRuntime,
  clearTodoEffect,
  resolveTodoEffectsEnabled,
  scheduleTodoEffectTick,
  subscribeTodoEffectsBus,
  syncTodoWidget,
} from "./todo-widget-host.js";

const TODO_SUBCOMMANDS = [
  { value: "show", label: "show", description: "Open the interactive todo task graph panel" },
  { value: "clear", label: "clear", description: "Clear all tasks in the current session branch" },
  { value: "export", label: "export", description: "Export current tasks to a validated .twl workflow" },
] as const;

const TodoTaskSchema = Type.Object({
  id: Type.String({ description: "Short unique task identifier (e.g. '1', 't1', 'parse-cli')." }),
  title: Type.String({ description: "Concise imperative task title." }),
  status: Type.Union([
    Type.Literal("pending"),
    Type.Literal("in_progress"),
    Type.Literal("done"),
    Type.Literal("blocked"),
    Type.Literal("skipped"),
  ]),
  blockedBy: Type.Optional(
    Type.Array(Type.String({ description: "IDs of prerequisite tasks that must complete before this task." })),
  ),
  note: Type.Optional(Type.String({ description: "Optional brief note or blocker reason." })),
});

const TodoWriteParams = Type.Object({
  tasks: Type.Array(TodoTaskSchema, {
    description: "Complete ordered task list for this session branch (pass an empty array to clear).",
  }),
});

function isTeaWorkflowAvailable(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.bundledExtensions.teaWorkflow !== false;
}

function firstResultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  const hit = result.content.find((p) => p.type === "text" && typeof p.text === "string");
  return hit?.text ?? "";
}

function clearTodoTasks(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  runtime: TodoWidgetRuntime,
  onActivate: (targetCtx: ExtensionContext) => void,
): void {
  const current = readSessionTodoState(ctx);
  if (current.tasks.length === 0) {
    ctx.ui?.notify?.("Todo list is already empty.", "info");
    return;
  }
  const cleared = createEmptyTodoState(current.revision + 1);
  persistSessionTodoState(pi, cleared);
  runtime.midRunRecoveryPending = false;
  clearTodoEffect(runtime);
  syncTodoWidget(runtime, ctx, cleared, onActivate);
  runtime.activePanel?.updateState(cleared, null);
  ctx.ui?.notify?.("Cleared session todo list.", "info");
}

function resolveExecutingPlanRef(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): TodoBranchState["planRef"] {
  if (!isPlanExtensionEnabled(ctx.cwd, env)) return undefined;
  const plan = readSessionPlanState(ctx);
  if (plan.phase !== "executing" || !plan.planId) return undefined;
  return { planId: plan.planId, revision: plan.approvedRevision ?? plan.revision };
}

function executeTodoWrite(
  pi: ExtensionAPI,
  rawTasks: readonly TodoTaskInput[],
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  runtime: TodoWidgetRuntime,
  onActivate: (targetCtx: ExtensionContext) => void,
) {
  const validated = validateAndNormalizeTodoTasks(rawTasks);
  if (!validated.ok) {
    return {
      content: [{ type: "text" as const, text: `[todo_write] ${validated.error}` }],
      details: { error: validated.error },
      isError: true,
    };
  }
  const prev = readSessionTodoState(ctx);
  const planRef = validated.tasks.length > 0 ? (resolveExecutingPlanRef(ctx, env) ?? prev.planRef) : undefined;
  const next: TodoBranchState = {
    revision: prev.revision + 1,
    tasks: validated.tasks,
    updatedAt: new Date().toISOString(),
    ...(planRef ? { planRef } : {}),
  };
  persistSessionTodoState(pi, next);
  runtime.midRunRecoveryPending = false;
  runtime.activeCtx = ctx;
  clearTodoEffect(runtime);
  const completionEffect =
    runtime.effectsEnabled && isInteractiveTuiMode(ctx)
      ? detectTodoCompletionEffect(prev, next, runtime.now())
      : null;
  if (runtime.activePanel) {
    syncTodoWidget(runtime, ctx, next, onActivate);
    runtime.activePanel.updateState(next, completionEffect);
  } else {
    runtime.activeEffect = completionEffect;
    syncTodoWidget(runtime, ctx, next, onActivate);
    if (completionEffect) scheduleTodoEffectTick(runtime, ctx, onActivate);
  }
  if (completionEffect) {
    try {
      pi.events?.emit?.(TUI_POWER_BURST_EVENT, {
        kind: completionEffect.kind === "all_done" ? "todo_complete" : "todo_item",
        count: completionEffect.completedCount,
      });
    } catch (err) {
      void err;
    }
  }

  return {
    content: [{ type: "text" as const, text: formatTodoToolSummary(next) }],
    details: { revision: next.revision, cleared: next.tasks.length === 0, state: next },
  };
}

function registerTodoWriteTool(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: TodoWidgetRuntime,
  onActivate: (targetCtx: ExtensionContext) => void,
): void {
  pi.registerTool({
    name: "todo_write",
    label: "Todo",
    description:
      "Replace the current session-branch task graph (lightweight checklist with optional blockedBy DAG dependencies). Persists across compaction and /rewind; pass an empty array to clear.",
    promptSnippet: "Maintain a lightweight session task checklist / DAG (supports optional blockedBy dependencies) for multi-step work.",
    parameters: TodoWriteParams,
    exposure: "model-only",
    executionMode: "sequential",
    renderShell: "self",
    renderCall: () => makeLinesComponent(() => []),
    renderResult: (result, options, theme, context) => {
      const details = result.details as { state?: TodoBranchState } | undefined;
      const fallbackText = firstResultText(result);
      return makeCachedLinesComponent((w) =>
        renderTodoWriteResultLines(
          details?.state,
          fallbackText,
          w,
          Boolean(options.expanded),
          theme as FooterThemeAdapter,
          context.outputPad,
        ),
      );
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return executeTodoWrite(pi, params.tasks as readonly TodoTaskInput[], ctx, env, runtime, onActivate);
    },
  });
}

async function openTodoPanelAndHandleAction(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  runtime: TodoWidgetRuntime;
  onActivate: (targetCtx: ExtensionContext) => void;
}): Promise<void> {
  const { pi, ctx, env, runtime, onActivate } = params;
  const state = readSessionTodoState(ctx);
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.(formatTodoPlainText(state), "info");
    return;
  }
  if (runtime.openingPanel || runtime.activePanel) return;
  const openEpoch = runtime.sessionEpoch;
  clearTodoEffect(runtime);
  runtime.openingPanel = true;
  let action;
  try {
    action = await openTodoInlinePanel({
      ctx,
      state,
      canExportTwl: isTeaWorkflowAvailable(ctx.cwd, env),
      signal: ctx.signal,
      getEpoch: () => runtime.sessionEpoch,
      setActivePanel: (panel) => { runtime.activePanel = panel; },
      clearActivePanel: (panel) => { if (runtime.activePanel === panel) runtime.activePanel = null; },
      now: runtime.now,
    });
  } finally {
    runtime.openingPanel = false;
    if (runtime.sessionEpoch === openEpoch) {
      syncTodoWidget(runtime, ctx, readSessionTodoState(ctx), onActivate);
    }
  }
  if (!action || action.kind === "close") return;
  if (action.kind === "clear") {
    clearTodoTasks(pi, ctx, runtime, onActivate);
    return;
  }
  await runTodoTwlExportFlow({
    ctx,
    env,
    state: readSessionTodoState(ctx),
    options: { scope: "project", overwrite: false },
    signal: ctx.signal,
    getEpoch: () => runtime.sessionEpoch,
  });
}

function registerTodoLifecycleHooks(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  runtime: TodoWidgetRuntime,
  onActivate: (targetCtx: ExtensionContext) => void,
): void {
  const resyncFromBranch = (ctx: ExtensionContext, closePanel: boolean) => {
    runtime.activeCtx = ctx;
    if (closePanel) {
      runtime.sessionEpoch += 1;
      runtime.midRunRecoveryPending = false;
      clearTodoEffect(runtime);
      const panel = runtime.activePanel;
      runtime.activePanel = null;
      panel?.forceClose();
    }
    const state = readSessionTodoState(ctx);
    syncTodoWidget(runtime, ctx, state, onActivate);
    runtime.activePanel?.updateState(state, null);
    return state;
  };

  subscribeTodoEffectsBus(pi, runtime, onActivate);

  pi.on("session_start", (_event, ctx) => {
    runtime.effectsEnabled = resolveTodoEffectsEnabled(ctx, env);
    subscribeTodoEffectsBus(pi, runtime, onActivate);
    resyncFromBranch(ctx, true);
  });
  pi.on("session_tree", (_event, ctx) => { resyncFromBranch(ctx, true); });
  pi.on("session_compact", (_event, ctx) => {
    const state = resyncFromBranch(ctx, false);
    const windowState = restoreLastContextTodoState(ctx);
    const needsResume = Boolean(buildTodoContextSyncNotice(state, windowState).message?.details.kind === "resume");
    runtime.midRunRecoveryPending = needsResume;
  });
  pi.on("session_shutdown", (_event, ctx) => {
    runtime.unsubEffectsBus?.();
    runtime.unsubEffectsBus = null;
    runtime.effectsEnabled = false;
    runtime.activeCtx = null;
    runtime.sessionEpoch += 1;
    runtime.midRunRecoveryPending = false;
    clearTodoEffect(runtime);
    const panel = runtime.activePanel;
    runtime.activePanel = null;
    panel?.forceClose();
    syncTodoWidget(runtime, ctx, createEmptyTodoState(0));
  });

  pi.on("before_agent_start", (_event, ctx) => {
    runtime.midRunRecoveryPending = false;
    const state = readSessionTodoState(ctx);
    syncTodoWidget(runtime, ctx, state, onActivate);
    const windowState = restoreLastContextTodoState(ctx);
    const sync = buildTodoContextSyncNotice(state, windowState);
    return sync.message ? { message: sync.message } : undefined;
  });

  pi.on("context", (event, ctx) => {
    if (!runtime.midRunRecoveryPending) return undefined;
    const state = readSessionTodoState(ctx);
    const messages = (event as { messages?: TodoContextMessageLike[] } | undefined)?.messages;
    if (!Array.isArray(messages)) return undefined;
    const injected = buildMidRunTodoResumeMessage(state, messages);
    if (!injected) return undefined;
    return { messages: [...messages, injected] as unknown as typeof event.messages };
  });
}

export function registerTodoExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): void {
  const runtime: TodoWidgetRuntime = {
    sessionEpoch: 0,
    midRunRecoveryPending: false,
    activePanel: null,
    openingPanel: false,
    activeCtx: null,
    effectsEnabled: false,
    activeEffect: null,
    effectTimer: null,
    widgetRequestRender: null,
    unsubEffectsBus: null,
    now,
  };

  const onActivate = (targetCtx: ExtensionContext) => {
    void openTodoPanelAndHandleAction({ pi, ctx: targetCtx, env, runtime, onActivate }).catch((err: unknown) => {
      void err;
    });
  };

  registerTodoWriteTool(pi, env, runtime, onActivate);
  registerTodoLifecycleHooks(pi, env, runtime, onActivate);

  pi.registerCommand("todo", {
    description: "Inspect, clear, or export the session todo task graph: /todo [show | clear | export [name] [--scope project|user] [--overwrite]]",
    getArgumentCompletions: (prefix) => {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const matched = TODO_SUBCOMMANDS.filter((c) => c.value.startsWith(needle));
      return matched.length > 0 ? [...matched] : null;
    },
    async handler(args, ctx) {
      const trimmed = args.trim();
      const [headRaw = "", ...rest] = trimmed.split(/\s+/);
      const head = headRaw.toLowerCase();
      const tail = trimmed.slice(headRaw.length).trim();

      if (!trimmed || head === "show") {
        if (rest.length > 0) {
          ctx.ui?.notify?.("Usage: /todo [show | clear | export [name] [--scope project|user] [--overwrite]]", "warning");
          return;
        }
        await openTodoPanelAndHandleAction({ pi, ctx, env, runtime, onActivate });
        return;
      }
      if (head === "clear") {
        if (rest.length > 0) {
          ctx.ui?.notify?.("Usage: /todo clear", "warning");
          return;
        }
        clearTodoTasks(pi, ctx, runtime, onActivate);
        return;
      }
      if (head === "export") {
        const parsed = parseTodoExportArgs(tail);
        if (!parsed.ok) {
          ctx.ui?.notify?.(sanitizeTerminalInlineText(parsed.error), "warning");
          return;
        }
        await runTodoTwlExportFlow({
          ctx,
          env,
          state: readSessionTodoState(ctx),
          options: parsed.options,
          signal: ctx.signal,
          getEpoch: () => runtime.sessionEpoch,
        });
        return;
      }
      ctx.ui?.notify?.("Usage: /todo [show | clear | export [name] [--scope project|user] [--overwrite]]", "warning");
    },
  });
}
