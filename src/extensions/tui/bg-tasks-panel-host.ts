import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import type { BgProcessManager, BgTaskRecord } from "../../core/tui/bg-process-manager.js";
import {
  type BgTasksPanelAction,
  type BgTasksPanelHitMap,
  BgTasksPanelState,
  formatBgTaskSummaryLine,
  renderActiveBgTasksWidgetLines,
  renderBgTasksPanel,
} from "../../core/tui/bg-tasks-panel.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

const LIVE_TICK_MS = 1000;
const OUTPUT_REFRESH_DEBOUNCE_MS = 100;

export interface BgTasksPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export class TeaBgTasksPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: BgTasksPanelState;
  private readonly tui: BgTasksPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly getTaskLogs: (taskId: string) => readonly string[];
  private readonly onLiveAction: (action: BgTasksPanelAction) => void;
  private readonly onClose: (action: BgTasksPanelAction) => void;
  private closed = false;
  private lastHitMap: BgTasksPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(params: {
    tasks: readonly BgTaskRecord[];
    tui: BgTasksPanelTui;
    theme: FooterThemeAdapter;
    getTaskLogs: (taskId: string) => readonly string[];
    onLiveAction: (action: BgTasksPanelAction) => void;
    onClose: (action: BgTasksPanelAction) => void;
    initialLogTaskId?: string;
  }) {
    this.state = new BgTasksPanelState(params.tasks, params.initialLogTaskId);
    this.tui = params.tui;
    this.theme = params.theme;
    this.getTaskLogs = params.getTaskLogs;
    this.onLiveAction = params.onLiveAction;
    this.onClose = params.onClose;
    this.syncTicker();
  }

  refreshTasks(next: readonly BgTaskRecord[]): void {
    if (this.closed) return;
    this.state.updateTasks(next);
    this.syncTicker();
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (!action) {
      this.tui.requestRender();
      return;
    }
    if (action.kind === "stop" || action.kind === "clear_completed") {
      this.onLiveAction(action);
      return;
    }
    this.closeWith(action);
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.snapshot.view === "logs") this.state.scrollLogsByDelta(event.wheelDelta);
      else this.state.scrollListByDelta(event.wheelDelta);
      this.tui.requestRender();
      return { handled: true };
    }
    if (this.state.snapshot.view !== "list" || typeof event.y !== "number") return undefined;
    const idx = this.lastHitMap?.taskRowMap.get(event.y);
    if (idx === undefined) return undefined;
    if (isPointerHoverOrPress(event)) {
      if (this.state.hoverTaskAt(idx)) {
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true, render: false };
    }
    if (isLeftClick(event) && this.state.openTaskLogsAt(idx)) {
      this.tui.requestRender();
      return { handled: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderBgTasksPanel(this.state, this.getTaskLogs, width, this.theme, undefined, {
      terminalRows,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    this.state.invalidateWrapCache();
  }

  dispose(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  forceClose(): void {
    this.closeWith({ kind: "close" });
  }

  private syncTicker(): void {
    const hasRunning = this.state.snapshot.tasks.some((t) => t.status === "running");
    if (!hasRunning && this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
      return;
    }
    if (hasRunning && this.tickTimer === null) {
      this.tickTimer = setInterval(() => {
        if (!this.closed) this.tui.requestRender();
      }, LIVE_TICK_MS);
      this.tickTimer.unref?.();
    }
  }

  private closeWith(action: BgTasksPanelAction): void {
    if (this.closed) return;
    this.closed = true;
    this.dispose();
    this.onClose(action);
  }
}

export function createBgDockOpener(params: {
  readonly manager: BgProcessManager;
  readonly getCtx: () => ExtensionContext | null;
  readonly hasActivePanel: () => boolean;
  readonly syncStatus: (ctx: ExtensionContext) => void;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (close: (() => void) | null) => void;
}): (taskId?: string) => void {
  return (taskId?: string) => {
    const ctx = params.getCtx();
    if (!ctx || params.hasActivePanel()) return;
    void openBgTasksPanel({
      ctx,
      manager: params.manager,
      syncStatus: () => params.syncStatus(ctx),
      initialLogTaskId: taskId,
      getEpoch: params.getEpoch,
      setActiveCloser: params.setActiveCloser,
    });
  };
}

export function createBgTasksDockWidget(params: {
  readonly runningTasks: readonly BgTaskRecord[];
  readonly tui: { requestRender?: () => void };
  readonly theme: FooterThemeAdapter;
  readonly tickMs: number;
  readonly onOpenTask?: (taskId?: string) => void;
}): {
  render(width: number): string[];
  invalidate(): void;
  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
  dispose(): void;
} {
  const { runningTasks, tui, theme, tickMs, onOpenTask } = params;
  let disposed = false;
  const timer = setInterval(() => {
    if (!disposed) tui?.requestRender?.();
  }, tickMs);
  timer.unref?.();
  return {
    render: (w: number) => renderActiveBgTasksWidgetLines(runningTasks, w, theme),
    invalidate() {},
    handleMouse: (event: TuiMouseEventLike) => {
      if (!onOpenTask || !isLeftClick(event) || typeof event.y !== "number") return undefined;
      const visibleCount = Math.min(runningTasks.length, 3);
      const overflowRow = runningTasks.length > 3 ? visibleCount : -1;
      if (event.y >= 0 && event.y < visibleCount) {
        onOpenTask(runningTasks[event.y]?.id);
        return { handled: true };
      }
      if (event.y === overflowRow) {
        onOpenTask(undefined);
        return { handled: true };
      }
      return undefined;
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
}

function createDebouncedTaskRefresher(
  getPanel: () => TeaBgTasksPanel | null,
  manager: BgProcessManager,
): { schedule: (immediate: boolean) => void; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
  };
  return {
    clear,
    schedule(immediate: boolean) {
      if (immediate) {
        clear();
        getPanel()?.refreshTasks(manager.list());
        return;
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        getPanel()?.refreshTasks(manager.list());
      }, OUTPUT_REFRESH_DEBOUNCE_MS);
      timer.unref?.();
    },
  };
}

export async function openBgTasksPanel(params: {
  ctx: ExtensionContext;
  manager: BgProcessManager;
  syncStatus: () => void;
  initialLogTaskId?: string;
  getEpoch: () => number;
  setActiveCloser: (close: (() => void) | null) => void;
}): Promise<void> {
  const { ctx, manager, syncStatus, initialLogTaskId, getEpoch, setActiveCloser } = params;
  const signal = ctx.signal;
  if (signal?.aborted) return;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    const tasks = manager.list();
    const summary = tasks.length === 0 ? "No managed background tasks." : tasks.map((t) => formatBgTaskSummaryLine(t)).join("\n");
    ctx.ui?.notify?.(summary, "info");
    return;
  }

  const startEpoch = getEpoch();
  let panelRef: TeaBgTasksPanel | null = null;
  const refresher = createDebouncedTaskRefresher(() => panelRef, manager);
  const unsubscribe = manager.subscribe((ev) => refresher.schedule(ev.kind !== "output"));
  const onAbort = () => panelRef?.forceClose();
  signal?.addEventListener("abort", onAbort, { once: true });
  let action: BgTasksPanelAction | undefined;
  try {
    action = await ctx.ui.custom<BgTasksPanelAction>((tui, theme, _kb, done) => {
      const panel = new TeaBgTasksPanel({
        tasks: manager.list(),
        tui,
        theme: theme as FooterThemeAdapter,
        getTaskLogs: (taskId) => manager.getLogs(taskId)?.lines ?? [],
        onLiveAction: (liveAction) => {
          if (liveAction.kind === "stop") manager.stop(liveAction.taskId);
          else if (liveAction.kind === "clear_completed") manager.clearCompleted();
          syncStatus();
          panel.refreshTasks(manager.list());
        },
        onClose: done,
        initialLogTaskId,
      });
      panelRef = panel;
      if (signal?.aborted || getEpoch() !== startEpoch) panel.forceClose();
      else setActiveCloser(() => panel.forceClose());
      return panel;
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    unsubscribe();
    refresher.clear();
    if (getEpoch() === startEpoch) setActiveCloser(null);
    const activePanel = panelRef as TeaBgTasksPanel | null;
    activePanel?.dispose();
    panelRef = null;
  }

  if (!signal?.aborted && getEpoch() === startEpoch && action?.kind === "prefill_run") {
    ctx.ui.setEditorText("/tasks run ");
  }
}
