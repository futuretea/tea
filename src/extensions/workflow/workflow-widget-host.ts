import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  TUI_EFFECTS_CHANGED_EVENT,
  TUI_POWER_BURST_EVENT,
  isTerminalColorDisabled,
  normalizeEffectsDisplayMode,
  resolveEffectiveEffectsState,
} from "../../core/config/display-config.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  type TuiMouseEventLike,
  isLeftClick,
  makeCachedLinesComponent,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import {
  type WorkflowCompletionEffect,
  evaluateWorkflowEffectFrame,
  formatWorkflowEffectCacheKey,
  getWorkflowEffectNextDelayMs,
} from "../../core/workflow/effects.js";
import { formatWorkflowFooterBadge, renderWorkflowActiveWidgetLines } from "../../core/workflow/run-render.js";
import type { WorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

export const WORKFLOW_STATUS_KEY = "tea-workflow";
export const WORKFLOW_WIDGET_KEY = "tea-workflow-active";

export interface WorkflowWidgetRuntime {
  sessionEpoch: number;
  activeCtx: ExtensionContext | null;
  panelOpen: boolean;
  activePanelClearEffect: (() => void) | null;
  effectsEnabled: boolean;
  activeEffect: WorkflowCompletionEffect | null;
  effectTimer: ReturnType<typeof setTimeout> | null;
  widgetRequestRender: (() => void) | null;
  unsubEffectsBus: (() => void) | null;
  lastSnapshot: WorkflowRunSnapshot | null;
  lastSyncedUi: unknown;
  lastSyncedSnapshot: WorkflowRunSnapshot | null;
  onActivate?: (ctx: ExtensionContext) => void;
  readonly now: () => number;
}

interface WorkflowWidgetUiLike {
  setStatus?: (key: string, text: string | undefined) => void;
  setWidget?: (
    key: string,
    content:
      | ((tui: { requestRender?: () => void }, theme: FooterThemeAdapter) => ReturnType<typeof makeCachedLinesComponent>)
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

export function clearWorkflowEffect(runtime: WorkflowWidgetRuntime): void {
  if (runtime.effectTimer !== null) {
    clearTimeout(runtime.effectTimer);
    runtime.effectTimer = null;
  }
  runtime.activeEffect = null;
}

export function resolveWorkflowEffectsEnabled(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const display = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display;
  return resolveEffectiveEffectsState(display, env).enabled;
}

export function clearWorkflowUi(ctx: ExtensionContext, runtime?: WorkflowWidgetRuntime): void {
  const ui = ctx.ui as WorkflowWidgetUiLike | undefined;
  ui?.setStatus?.(WORKFLOW_STATUS_KEY, undefined);
  if (isInteractiveTuiMode(ctx)) {
    ui?.setWidget?.(WORKFLOW_WIDGET_KEY, undefined);
  }
  if (runtime) {
    runtime.widgetRequestRender = null;
    runtime.lastSyncedUi = null;
    runtime.lastSyncedSnapshot = null;
  }
}

function resolveWidgetCacheKey(runtime?: WorkflowWidgetRuntime): string {
  if (!runtime) return "bar";
  if (runtime.panelOpen) return "panel";
  return formatWorkflowEffectCacheKey(runtime.activeEffect, runtime.now());
}

function renderWidgetLines(
  runtime: WorkflowWidgetRuntime | undefined,
  snapshot: WorkflowRunSnapshot | null,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (runtime?.panelOpen) return [];
  const frame = runtime ? evaluateWorkflowEffectFrame(runtime.activeEffect, runtime.now()) : null;
  const renderSnapshot = frame?.kind === "run_done" && runtime?.activeEffect
    ? runtime.activeEffect.snapshot
    : snapshot;
  return renderWorkflowActiveWidgetLines(renderSnapshot, width, theme, frame);
}

function buildWorkflowWidgetComponent(params: {
  readonly runtime?: WorkflowWidgetRuntime;
  readonly ctx: ExtensionContext;
  readonly snapshot: WorkflowRunSnapshot | null;
  readonly tui: { requestRender?: () => void };
  readonly theme: FooterThemeAdapter;
}) {
  const { runtime, ctx, snapshot, tui, theme } = params;
  const requestRender = () => { tui?.requestRender?.(); };
  if (runtime) runtime.widgetRequestRender = requestRender;
  let lastLineCount = 0;
  const comp = makeCachedLinesComponent(
    (w) => {
      const lines = renderWidgetLines(runtime, snapshot, w, theme);
      lastLineCount = lines.length;
      return lines;
    },
    () => resolveWidgetCacheKey(runtime),
  );
  return {
    ...comp,
    dispose: () => {
      if (runtime && runtime.widgetRequestRender === requestRender) runtime.widgetRequestRender = null;
    },
    handleMouse: (event: TuiMouseEventLike) => {
      if (!runtime?.onActivate || !isLeftClick(event) || typeof event.y !== "number") return undefined;
      if (event.y < 0 || event.y >= lastLineCount) return undefined;
      runtime.onActivate(runtime.activeCtx ?? ctx);
      return { handled: true };
    },
  };
}

export function syncWorkflowUi(
  ctx: ExtensionContext,
  snapshot: WorkflowRunSnapshot | null,
  runtime?: WorkflowWidgetRuntime,
): void {
  const ui = ctx.ui as WorkflowWidgetUiLike | undefined;
  const canMountWidget = isInteractiveTuiMode(ctx) && typeof ui?.setWidget === "function";
  ui?.setStatus?.(WORKFLOW_STATUS_KEY, !canMountWidget ? formatWorkflowFooterBadge(snapshot) : undefined);
  if (runtime) {
    runtime.lastSyncedUi = ctx.ui;
    runtime.lastSyncedSnapshot = snapshot;
  }
  if (!canMountWidget || !ui?.setWidget) return;

  const activeFrame = runtime ? evaluateWorkflowEffectFrame(runtime.activeEffect, runtime.now()) : null;
  const keepForRunDone = activeFrame?.kind === "run_done" && !runtime?.panelOpen;
  const isVisibleStatus = Boolean(snapshot && (snapshot.status === "active" || snapshot.status === "blocked"));
  if (runtime?.panelOpen || (!isVisibleStatus && !keepForRunDone)) {
    if (runtime) runtime.widgetRequestRender = null;
    ui.setWidget(WORKFLOW_WIDGET_KEY, undefined);
    return;
  }

  ui.setWidget(
    WORKFLOW_WIDGET_KEY,
    (tui, theme) => buildWorkflowWidgetComponent({ runtime, ctx, snapshot, tui, theme }),
    { placement: "aboveEditor" },
  );
}

function finishWorkflowEffect(runtime: WorkflowWidgetRuntime, fallbackCtx: ExtensionContext): void {
  const wasRunDone = runtime.activeEffect?.kind === "run_done";
  runtime.activeEffect = null;
  if (wasRunDone) {
    syncWorkflowUi(runtime.activeCtx ?? fallbackCtx, runtime.lastSnapshot, runtime);
  } else {
    runtime.widgetRequestRender?.();
  }
}

export function scheduleWorkflowEffectTick(runtime: WorkflowWidgetRuntime, ctx: ExtensionContext): void {
  if (runtime.effectTimer !== null) {
    clearTimeout(runtime.effectTimer);
    runtime.effectTimer = null;
  }
  if (!runtime.effectsEnabled || !runtime.activeEffect || runtime.panelOpen) {
    runtime.activeEffect = null;
    return;
  }
  const scheduledEpoch = runtime.sessionEpoch;
  const delay = getWorkflowEffectNextDelayMs(runtime.activeEffect, runtime.now());
  if (delay === null) {
    finishWorkflowEffect(runtime, ctx);
    return;
  }
  runtime.effectTimer = setTimeout(() => {
    runtime.effectTimer = null;
    if (runtime.sessionEpoch !== scheduledEpoch) return;
    const activeCtx = runtime.activeCtx ?? ctx;
    if (!runtime.effectsEnabled || !runtime.activeEffect || runtime.panelOpen) {
      runtime.activeEffect = null;
      syncWorkflowUi(activeCtx, runtime.lastSnapshot, runtime);
      return;
    }
    if (getWorkflowEffectNextDelayMs(runtime.activeEffect, runtime.now()) === null) {
      finishWorkflowEffect(runtime, activeCtx);
      return;
    }
    runtime.widgetRequestRender?.();
    scheduleWorkflowEffectTick(runtime, activeCtx);
  }, delay);
  runtime.effectTimer.unref?.();
}

export function subscribeWorkflowEffectsBus(
  pi: ExtensionAPI,
  runtime: WorkflowWidgetRuntime,
  env: NodeJS.ProcessEnv,
): void {
  if (runtime.unsubEffectsBus || typeof pi.events?.on !== "function") return;
  const unsub = pi.events.on(TUI_EFFECTS_CHANGED_EVENT, (payload: unknown) => {
    const rec = payload as { mode?: unknown; enabled?: unknown } | undefined;
    const mode = normalizeEffectsDisplayMode(rec?.mode ?? rec?.enabled);
    if (!mode) return;
    const enabled = mode !== "off" && !isTerminalColorDisabled(env);
    runtime.effectsEnabled = enabled;
    if (!enabled) {
      clearWorkflowEffect(runtime);
      runtime.activePanelClearEffect?.();
      if (runtime.activeCtx) {
        syncWorkflowUi(runtime.activeCtx, runtime.lastSnapshot, runtime);
      }
    }
  });
  runtime.unsubEffectsBus = typeof unsub === "function" ? unsub : null;
}

export function emitWorkflowPowerBurst(pi: ExtensionAPI, effect: WorkflowCompletionEffect): void {
  try {
    pi.events?.emit?.(TUI_POWER_BURST_EVENT, {
      kind: effect.kind === "run_done" ? "workflow_complete" : "workflow_node",
      count: effect.completedCount,
    });
  } catch (err) {
    void err;
  }
}
