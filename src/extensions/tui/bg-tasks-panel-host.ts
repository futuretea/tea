import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FooterThemeAdapter } from "../../core/tui-footer.js";
import { resolvePositiveTerminalRows } from "../../core/tui/action-hint.js";
import type { BgProcessManager, BgTaskRecord } from "../../core/tui/bg-process-manager.js";
import {
  type BgTasksPanelAction,
  BgTasksPanelState,
  formatBgTaskSummaryLine,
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

  handleMouse(event: { type?: string; wheelDelta?: number }): { handled: boolean } | undefined {
    if (this.closed || event.type !== "wheel" || !event.wheelDelta) return undefined;
    if (this.state.snapshot.view !== "logs") return undefined;
    this.state.scrollLogsByDelta(event.wheelDelta);
    this.tui.requestRender();
    return { handled: true };
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderBgTasksPanel(this.state, this.getTaskLogs, width, this.theme, undefined, { terminalRows });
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

export async function openBgTasksPanel(params: {
  ctx: ExtensionContext;
  manager: BgProcessManager;
  syncStatus: () => void;
  initialLogTaskId?: string;
  getEpoch: () => number;
  setActiveCloser: (close: (() => void) | null) => void;
}): Promise<void> {
  const { ctx, manager, syncStatus, initialLogTaskId, getEpoch, setActiveCloser } = params;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    const tasks = manager.list();
    const summary = tasks.length === 0 ? "No managed background tasks." : tasks.map((t) => formatBgTaskSummaryLine(t)).join("\n");
    ctx.ui?.notify?.(summary, "info");
    return;
  }

  const startEpoch = getEpoch();
  let panelRef: TeaBgTasksPanel | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleRefresh = (immediate: boolean) => {
    if (immediate) {
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      panelRef?.refreshTasks(manager.list());
      return;
    }
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      panelRef?.refreshTasks(manager.list());
    }, OUTPUT_REFRESH_DEBOUNCE_MS);
    refreshTimer.unref?.();
  };

  const unsubscribe = manager.subscribe((ev) => scheduleRefresh(ev.kind !== "output"));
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
      setActiveCloser(() => panel.forceClose());
      return panel;
    });
  } finally {
    unsubscribe();
    if (refreshTimer) clearTimeout(refreshTimer);
    setActiveCloser(null);
    const activePanel = panelRef as TeaBgTasksPanel | null;
    activePanel?.dispose();
    panelRef = null;
  }

  if (getEpoch() === startEpoch && action?.kind === "prefill_run") {
    ctx.ui.setEditorText("/tasks run ");
  }
}
