import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import {
  type PomoPanelHitMap,
  computePomoBodyRows,
  renderPomoDockWidgetLines,
  renderPomoPanel,
} from "../../../core/tui/pomo/panel-render.js";
import { type PomoPanelAction, PomoPanelState } from "../../../core/tui/pomo/panel-state.js";
import type { PomodoroService } from "../../../core/tui/pomo/service.js";
import type { PomoPanelTab, PomoSnapshot } from "../../../core/tui/pomo/types.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface PomoPanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number; readonly columns?: number };
}

export interface PomoDockWidgetComponent {
  render(width: number): string[];
  invalidate(): void;
  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
  dispose(): void;
}

export function createPomoDockWidget(params: {
  readonly service: PomodoroService;
  readonly tui: { requestRender(): void };
  readonly theme: FooterThemeAdapter;
  readonly onOpenPanel: () => void;
}): PomoDockWidgetComponent {
  let disposed = false;
  const unsubscribe = params.service.subscribe(() => {
    if (!disposed) params.tui.requestRender();
  });

  return {
    render(width: number): string[] {
      return renderPomoDockWidgetLines(params.service.getSnapshot(), width, params.theme);
    },
    invalidate() {},
    handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
      if (disposed || !isLeftClick(event)) return undefined;
      if (event.y === 0) {
        params.onOpenPanel();
        return { handled: true };
      }
      return undefined;
    },
    dispose() {
      disposed = true;
      unsubscribe();
    },
  };
}

export class TeaPomoPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: PomoPanelState;
  private readonly service: PomodoroService;
  private readonly tui: PomoPanelTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onClose: () => void;
  private lastHitMap: PomoPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private closed = false;

  constructor(params: {
    readonly service: PomodoroService;
    readonly tui: PomoPanelTuiLike;
    readonly theme: FooterThemeAdapter;
    readonly onClose: () => void;
    readonly initialTab?: PomoPanelTab;
  }) {
    this.service = params.service;
    this.tui = params.tui;
    this.theme = params.theme;
    this.onClose = params.onClose;
    this.state = new PomoPanelState(params.service.getSnapshot(), params.initialTab);
  }

  refreshSnapshot(snapshot: PomoSnapshot): void {
    if (this.closed) return;
    this.state.updateSnapshot(snapshot);
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    const pageStep = computePomoBodyRows(terminalRows);
    const prevTab = this.state.tab;
    const action = this.state.handleInput(data, pageStep);
    if (this.state.tab !== prevTab) this.lastWindowStart = undefined;

    if (!action) {
      this.tui.requestRender();
      return;
    }

    if (action.kind === "close") {
      this.close();
      return;
    }
    this.executeAction(action);
    this.tui.requestRender();
  }

  private executeAction(action: Exclude<PomoPanelAction, { kind: "close" }>): void {
    switch (action.kind) {
      case "toggle_pause_or_start":
        this.service.togglePauseOrStart();
        return;
      case "start_focus":
        this.service.startFocus();
        return;
      case "start_break":
        this.service.startBreak(action.breakKind);
        return;
      case "start_next":
        this.service.startNext();
        return;
      case "skip":
        this.service.skip();
        return;
      case "reset":
        this.service.reset();
        return;
      case "stop":
        this.service.stop();
        return;
      case "toggle_bell": {
        const enabled = this.service.toggleBell();
        this.state.noticeMessage = `Terminal bell ${enabled ? "enabled" : "muted"}.`;
        return;
      }
      case "set_label": {
        const saved = this.service.setLabel(action.label);
        this.state.noticeMessage = saved
          ? `Focus label set: ${sanitizeTerminalInlineText(saved)}`
          : "Focus label cleared.";
        return;
      }
      case "apply_preset": {
        this.service.applyPreset(action.preset.id);
        this.state.noticeMessage = `Applied preset: ${action.preset.name}`;
        return;
      }
      case "adjust_focus_minutes": {
        const next = this.service.updateSettings({
          focusMinutes: this.service.getSnapshot().settings.focusMinutes + action.delta,
        });
        this.state.noticeMessage = `Focus duration set to ${next.focusMinutes}m.`;
        return;
      }
      case "update_config": {
        const next = this.service.updateSettings(action.patch);
        this.state.noticeMessage =
          `Saved: ${next.focusMinutes}/${next.shortBreakMinutes}/${next.longBreakMinutes}m × ${next.longBreakInterval}`;
      }
    }
  }

  private handleTabMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const tabHit = this.lastHitMap ? findMouseHit(this.lastHitMap.tabHits, event.x, event.y) : undefined;
    if (tabHit === undefined) {
      if (event.type === "move" && this.state.hoveredTab !== null) {
        this.state.hoveredTab = null;
        this.tui.requestRender();
      }
      return undefined;
    }
    if (isPointerHoverOrPress(event)) {
      if (this.state.hoveredTab !== tabHit) {
        this.state.hoveredTab = tabHit;
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true, render: false };
    }
    if (isLeftClick(event)) {
      this.state.hoveredTab = null;
      if (this.state.switchTab(tabHit)) this.lastWindowStart = undefined;
      this.tui.requestRender();
      return { handled: true };
    }
    return undefined;
  }

  private handleRowMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const rowIdx = typeof event.y === "number" ? this.lastHitMap?.rowMap.get(event.y) : undefined;
    if (rowIdx === undefined) return undefined;
    if (isPointerHoverOrPress(event)) {
      if (this.state.setCursor(rowIdx)) {
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true, render: false };
    }
    if (isLeftClick(event)) {
      this.state.setCursor(rowIdx);
      const action = this.state.activateSelectedRow();
      if (action && action.kind !== "close") this.executeAction(action);
      this.tui.requestRender();
      return { handled: true };
    }
    return undefined;
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed || this.state.inputMode !== "none") return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      const step = event.wheelDelta > 0 ? 1 : -1;
      if (this.state.setCursor(this.state.cursor + step)) this.tui.requestRender();
      return { handled: true };
    }
    return this.handleTabMouse(event) ?? this.handleRowMouse(event);
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderPomoPanel(this.state, width, this.theme, {
      terminalRows,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => {
        this.lastWindowStart = start;
      },
      onHitMap: (map) => {
        this.lastHitMap = map;
      },
    });
  }

  invalidate(): void {}

  forceClose(): void {
    this.close();
  }

  dispose(): void {
    this.closed = true;
  }

  private close(): void {
    if (this.closed) return;
    this.dispose();
    this.onClose();
  }
}

export async function openPomoPanel(params: {
  readonly ctx: ExtensionContext;
  readonly service: PomodoroService;
  readonly initialTab?: PomoPanelTab;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (close: (() => void) | null) => void;
}): Promise<void> {
  const { ctx, service, initialTab, getEpoch, setActiveCloser } = params;
  const signal = ctx.signal;
  if (signal?.aborted) return;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.("Interactive /pomo panel requires TUI mode. Use /pomo start, /pomo status, or /pomo stop.", "info");
    return;
  }

  const startEpoch = getEpoch();
  let panelRef: TeaPomoPanel | null = null;
  const unsubscribe = service.subscribe((snap) => panelRef?.refreshSnapshot(snap));
  const onAbort = () => panelRef?.forceClose();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
      const panel = new TeaPomoPanel({
        service,
        tui,
        theme: theme as FooterThemeAdapter,
        onClose: () => done(undefined),
        initialTab,
      });
      panelRef = panel;
      if (signal?.aborted || getEpoch() !== startEpoch) panel.forceClose();
      else setActiveCloser(() => panel.forceClose());
      return panel;
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    unsubscribe();
    if (getEpoch() === startEpoch) setActiveCloser(null);
    const activePanel = panelRef as TeaPomoPanel | null;
    activePanel?.dispose();
    panelRef = null;
  }
}
