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
  type FmPanelHitMap,
  computeFmBodyRows,
  renderFmDockWidgetLines,
  renderFmPanel,
} from "../../../core/tui/fm/panel-render.js";
import { FmPanelState } from "../../../core/tui/fm/panel-state.js";
import { searchRadioBrowserStations } from "../../../core/tui/fm/radio-browser.js";
import type { FmRadioService } from "../../../core/tui/fm/service.js";
import type { FmPanelTab, FmPlaybackSnapshot } from "../../../core/tui/fm/types.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface FmPanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number; readonly columns?: number };
}

export interface FmDockWidgetComponent {
  render(width: number): string[];
  invalidate(): void;
  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined;
  dispose(): void;
}

export function createFmDockWidget(params: {
  readonly service: FmRadioService;
  readonly tui: { requestRender(): void };
  readonly theme: FooterThemeAdapter;
  readonly onOpenPanel: () => void;
}): FmDockWidgetComponent {
  let disposed = false;
  const unsubscribe = params.service.subscribe(() => {
    if (!disposed) params.tui.requestRender();
  });

  return {
    render(width: number): string[] {
      return renderFmDockWidgetLines(params.service.getSnapshot(), width, params.theme);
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

export class TeaFmPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: FmPanelState;
  private readonly service: FmRadioService;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tui: FmPanelTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onClose: () => void;
  private readonly searchFn: typeof searchRadioBrowserStations;
  private lastHitMap: FmPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private searchAbort: AbortController | null = null;
  private searchSeq = 0;
  private closed = false;

  constructor(params: {
    readonly service: FmRadioService;
    readonly env: NodeJS.ProcessEnv;
    readonly tui: FmPanelTuiLike;
    readonly theme: FooterThemeAdapter;
    readonly onClose: () => void;
    readonly initialTab?: FmPanelTab;
    readonly initialSearchQuery?: string;
    readonly searchFn?: typeof searchRadioBrowserStations;
  }) {
    this.service = params.service;
    this.env = params.env;
    this.tui = params.tui;
    this.theme = params.theme;
    this.onClose = params.onClose;
    this.searchFn = params.searchFn ?? searchRadioBrowserStations;
    this.state = new FmPanelState(params.service.getSnapshot(), params.initialTab, params.initialSearchQuery);

    if (params.initialTab === "search" && params.initialSearchQuery !== undefined) {
      this.runSearch(params.initialSearchQuery);
    }
  }

  refreshSnapshot(snapshot: FmPlaybackSnapshot): void {
    if (this.closed) return;
    this.state.updateSnapshot(snapshot);
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    const pageStep = computeFmBodyRows(terminalRows);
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

  private executeAction(action: Exclude<ReturnType<FmPanelState["handleInput"]>, null | { kind: "close" }>): void {
    switch (action.kind) {
      case "play":
        void this.service.play(action.station);
        return;
      case "toggle_pause":
        this.service.togglePause();
        return;
      case "stop":
        this.service.stop();
        return;
      case "step":
        void this.service.stepStation(action.delta, action.list);
        return;
      case "adjust_volume":
        this.service.adjustVolume(action.delta);
        return;
      case "toggle_mute":
        this.service.toggleMute();
        return;
      case "toggle_favorite": {
        const added = this.service.toggleFavorite(action.station);
        const name = sanitizeTerminalInlineText(action.station.name);
        this.state.noticeMessage = added ? `Favorited: ${name}` : `Removed favorite: ${name}`;
        return;
      }
      case "remove_saved": {
        this.service.removeCustomStation(action.station.id, action.station.url);
        this.state.noticeMessage = `Removed: ${sanitizeTerminalInlineText(action.station.name)}`;
        return;
      }
      case "search":
        this.runSearch(action.query);
        return;
      case "add_custom": {
        const res = this.service.addCustomStation(action.rawUrl, action.rawName);
        if (!res.ok) {
          this.state.noticeMessage = res.reason;
          return;
        }
        this.state.switchTab("saved");
        this.lastWindowStart = undefined;
        this.state.noticeMessage = `Added custom station: ${res.station.name}`;
        void this.service.play(res.station);
      }
    }
  }

  private runSearch(query: string): void {
    this.searchAbort?.abort();
    const controller = new AbortController();
    this.searchAbort = controller;
    const seq = ++this.searchSeq;
    this.state.setSearchLoading(query);
    this.lastWindowStart = undefined;
    this.tui.requestRender();

    void this.searchFn(query, { env: this.env, signal: controller.signal })
      .then((result) => {
        if (this.closed || seq !== this.searchSeq) return;
        this.state.setSearchResult(query, result.stations, result.ok ? undefined : result.error);
        this.tui.requestRender();
      })
      .catch((err: unknown) => {
        if (this.closed || seq !== this.searchSeq) return;
        const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || "Radio directory search failed.";
        this.state.setSearchResult(query, [], msg);
        this.tui.requestRender();
      });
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
      const selected = this.state.getSelectedStation();
      if (selected) void this.service.play(selected);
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
    return renderFmPanel(this.state, width, this.theme, {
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
    this.searchAbort?.abort();
    this.searchAbort = null;
  }

  private close(): void {
    if (this.closed) return;
    this.dispose();
    this.onClose();
  }
}

export async function openFmPanel(params: {
  readonly ctx: ExtensionContext;
  readonly service: FmRadioService;
  readonly env: NodeJS.ProcessEnv;
  readonly initialTab?: FmPanelTab;
  readonly initialSearchQuery?: string;
  readonly searchFn?: typeof searchRadioBrowserStations;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (close: (() => void) | null) => void;
}): Promise<void> {
  const { ctx, service, env, initialTab, initialSearchQuery, searchFn, getEpoch, setActiveCloser } = params;
  const signal = ctx.signal;
  if (signal?.aborted) return;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.("Interactive /fm panel requires TUI mode. Use /fm play, /fm stop, or /fm status.", "info");
    return;
  }

  const startEpoch = getEpoch();
  let panelRef: TeaFmPanel | null = null;
  const unsubscribe = service.subscribe((snap) => panelRef?.refreshSnapshot(snap));
  const onAbort = () => panelRef?.forceClose();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
      const panel = new TeaFmPanel({
        service,
        env,
        tui,
        theme: theme as FooterThemeAdapter,
        onClose: () => done(undefined),
        initialTab,
        initialSearchQuery,
        searchFn,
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
    const activePanel = panelRef as TeaFmPanel | null;
    activePanel?.dispose();
    panelRef = null;
  }
}
