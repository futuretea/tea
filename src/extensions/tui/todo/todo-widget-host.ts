import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import {
  TUI_EFFECTS_CHANGED_EVENT,
  normalizeEffectsDisplayMode,
  resolveEffectiveEffectsState,
} from "../../../core/config/display-config.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  type TuiMouseEventLike,
  isLeftClick,
  makeCachedLinesComponent,
} from "../../../core/tui/action-hint.js";
import {
  type TodoCompletionEffect,
  evaluateTodoEffectFrame,
  formatTodoEffectCacheKey,
  getTodoEffectNextDelayMs,
} from "../../../core/tui/todo/effects.js";
import { type TodoBranchState, analyzeTodoGraph } from "../../../core/tui/todo/graph.js";
import { renderTodoActiveWidgetLines } from "../../../core/tui/todo/panel-render.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import type { TeaTodoPanel } from "./todo-panel-host.js";
import { TODO_WIDGET_KEY, readSessionTodoState } from "./todo-state.js";

export interface TodoWidgetRuntime {
  sessionEpoch: number;
  midRunRecoveryPending: boolean;
  activePanel: TeaTodoPanel | null;
  openingPanel: boolean;
  activeCtx: ExtensionContext | null;
  effectsEnabled: boolean;
  activeEffect: TodoCompletionEffect | null;
  effectTimer: ReturnType<typeof setTimeout> | null;
  widgetRequestRender: (() => void) | null;
  unsubEffectsBus: (() => void) | null;
  readonly now: () => number;
}

interface WidgetUiLike {
  setWidget?: (
    key: string,
    content:
      | ((tui: { requestRender?: () => void }, theme: FooterThemeAdapter) => ReturnType<typeof makeCachedLinesComponent>)
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

export function clearTodoEffect(runtime: TodoWidgetRuntime): void {
  if (runtime.effectTimer !== null) {
    clearTimeout(runtime.effectTimer);
    runtime.effectTimer = null;
  }
  runtime.activeEffect = null;
}

export function resolveTodoEffectsEnabled(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const display = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display;
  return resolveEffectiveEffectsState(display, env).enabled;
}

function buildTodoWidgetComponent(params: {
  readonly runtime: TodoWidgetRuntime;
  readonly ctx: ExtensionContext;
  readonly state: TodoBranchState;
  readonly onActivate?: (targetCtx: ExtensionContext) => void;
  readonly tui: { requestRender?: () => void };
  readonly theme: FooterThemeAdapter;
}) {
  const { runtime, ctx, state, onActivate, tui, theme } = params;
  const requestRender = () => { tui?.requestRender?.(); };
  runtime.widgetRequestRender = requestRender;
  let lastLineCount = 0;
  const comp = makeCachedLinesComponent((w) => {
    if (runtime.activePanel) {
      lastLineCount = 0;
      return [];
    }
    const frame = evaluateTodoEffectFrame(runtime.activeEffect, runtime.now());
    const renderState = frame?.kind === "all_done" && runtime.activeEffect
      ? runtime.activeEffect.snapshotState
      : state;
    const lines = renderTodoActiveWidgetLines(renderState, w, theme, frame);
    lastLineCount = lines.length;
    return lines;
  }, () => runtime.activePanel ? "panel" : formatTodoEffectCacheKey(runtime.activeEffect, runtime.now()));
  return {
    ...comp,
    dispose: () => {
      if (runtime.widgetRequestRender === requestRender) runtime.widgetRequestRender = null;
    },
    handleMouse: (event: TuiMouseEventLike) => {
      if (!onActivate || !isLeftClick(event) || typeof event.y !== "number") return undefined;
      if (event.y < 0 || event.y >= lastLineCount) return undefined;
      onActivate(ctx);
      return { handled: true };
    },
  };
}

export function syncTodoWidget(
  runtime: TodoWidgetRuntime,
  ctx: ExtensionContext,
  state: TodoBranchState,
  onActivate?: (targetCtx: ExtensionContext) => void,
): void {
  const ui = ctx.ui as WidgetUiLike | undefined;
  if (!isInteractiveTuiMode(ctx) || typeof ui?.setWidget !== "function") return;
  const remaining = state.tasks.length > 0 ? analyzeTodoGraph(state.tasks).stats.remaining : 0;
  const activeFrame = evaluateTodoEffectFrame(runtime.activeEffect, runtime.now());
  const keepForAllDone = activeFrame?.kind === "all_done" && !runtime.activePanel;
  if (remaining === 0 && !keepForAllDone) {
    runtime.widgetRequestRender = null;
    ui.setWidget(TODO_WIDGET_KEY, undefined);
    return;
  }
  ui.setWidget(
    TODO_WIDGET_KEY,
    (tui, theme) => buildTodoWidgetComponent({ runtime, ctx, state, onActivate, tui, theme }),
    { placement: "aboveEditor" },
  );
}

function finishTodoEffect(
  runtime: TodoWidgetRuntime,
  ctx: ExtensionContext,
  onActivate: (targetCtx: ExtensionContext) => void,
): void {
  const wasAllDone = runtime.activeEffect?.kind === "all_done";
  runtime.activeEffect = null;
  if (wasAllDone) {
    syncTodoWidget(runtime, ctx, readSessionTodoState(ctx), onActivate);
  } else {
    runtime.widgetRequestRender?.();
  }
}

export function scheduleTodoEffectTick(
  runtime: TodoWidgetRuntime,
  ctx: ExtensionContext,
  onActivate: (targetCtx: ExtensionContext) => void,
): void {
  if (runtime.effectTimer !== null) {
    clearTimeout(runtime.effectTimer);
    runtime.effectTimer = null;
  }
  if (!runtime.effectsEnabled || !runtime.activeEffect) {
    runtime.activeEffect = null;
    return;
  }
  const scheduledEpoch = runtime.sessionEpoch;
  const delay = getTodoEffectNextDelayMs(runtime.activeEffect, runtime.now());
  if (delay === null) {
    finishTodoEffect(runtime, ctx, onActivate);
    return;
  }
  runtime.effectTimer = setTimeout(() => {
    runtime.effectTimer = null;
    if (runtime.sessionEpoch !== scheduledEpoch) return;
    if (!runtime.effectsEnabled || !runtime.activeEffect) {
      runtime.activeEffect = null;
      syncTodoWidget(runtime, ctx, readSessionTodoState(ctx), onActivate);
      return;
    }
    if (getTodoEffectNextDelayMs(runtime.activeEffect, runtime.now()) === null) {
      finishTodoEffect(runtime, ctx, onActivate);
      return;
    }
    runtime.widgetRequestRender?.();
    scheduleTodoEffectTick(runtime, ctx, onActivate);
  }, delay);
  runtime.effectTimer.unref?.();
}

export function subscribeTodoEffectsBus(
  pi: ExtensionAPI,
  runtime: TodoWidgetRuntime,
  onActivate: (targetCtx: ExtensionContext) => void,
): void {
  if (runtime.unsubEffectsBus || typeof pi.events?.on !== "function") return;
  const unsub = pi.events.on(TUI_EFFECTS_CHANGED_EVENT, (payload: unknown) => {
    const rec = payload as { mode?: unknown; enabled?: unknown } | undefined;
    const mode = normalizeEffectsDisplayMode(rec?.mode ?? rec?.enabled);
    if (!mode) return;
    const enabled = mode !== "off";
    runtime.effectsEnabled = enabled;
    if (!enabled) {
      clearTodoEffect(runtime);
      runtime.activePanel?.clearEffect();
      if (runtime.activeCtx) {
        syncTodoWidget(runtime, runtime.activeCtx, readSessionTodoState(runtime.activeCtx), onActivate);
      }
    }
  });
  runtime.unsubEffectsBus = typeof unsub === "function" ? unsub : null;
}
