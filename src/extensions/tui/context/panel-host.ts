import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import { renderContextViewerPanel } from "../../../core/tui/context/panel-render.js";
import {
  type ContextViewerAction,
  type ContextViewerHitMap,
  ContextViewerPanelState,
} from "../../../core/tui/context/panel-state.js";
import type { ContextViewerSnapshot } from "../../../core/tui/context/snapshot.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface ContextViewerPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export class TeaContextViewerPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: ContextViewerPanelState;
  private readonly tui: ContextViewerPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (action: ContextViewerAction) => void;
  private closed = false;
  private lastHitMap: ContextViewerHitMap | null = null;

  constructor(params: {
    snapshot: ContextViewerSnapshot;
    tui: ContextViewerPanelTui;
    theme: FooterThemeAdapter;
    onDone: (action: ContextViewerAction) => void;
  }) {
    this.state = new ContextViewerPanelState(params.snapshot);
    this.tui = params.tui;
    this.theme = params.theme;
    this.onDone = params.onDone;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      this.closeWith(action);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    const outcome = this.state.handleMouse(event, this.lastHitMap);
    if (outcome.render) this.tui.requestRender();
    return outcome.result;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderContextViewerPanel(this.state, width, this.theme, {
      terminalRows,
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    this.state.invalidateDetailCache();
  }

  forceClose(): void {
    this.closeWith({ kind: "close" });
  }

  private closeWith(action: ContextViewerAction): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(action);
  }
}

export async function openContextViewerPanel(params: {
  ctx: ExtensionContext;
  snapshot: ContextViewerSnapshot;
  signal?: AbortSignal;
  getEpoch: () => number;
  setActiveCloser: (close: (() => void) | null) => void;
  clearActiveCloser?: (close: () => void) => void;
}): Promise<void> {
  const { ctx, snapshot, signal, getEpoch, setActiveCloser, clearActiveCloser } = params;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") return;
  if (signal?.aborted) return;

  const startEpoch = getEpoch();
  let panelRef: TeaContextViewerPanel | null = null;
  let ownCloser: (() => void) | null = null;
  const onAbort = () => panelRef?.forceClose();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await ctx.ui.custom<ContextViewerAction>((tui, theme, _kb, done) => {
      const panel = new TeaContextViewerPanel({
        snapshot,
        tui: tui as ContextViewerPanelTui,
        theme: theme as FooterThemeAdapter,
        onDone: (res) => done(res),
      });
      panelRef = panel;
      ownCloser = () => panel.forceClose();
      setActiveCloser(ownCloser);
      if (signal?.aborted || getEpoch() !== startEpoch) {
        panel.forceClose();
      }
      return panel;
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (ownCloser && clearActiveCloser) clearActiveCloser(ownCloser);
    else if (ownCloser) setActiveCloser(null);
    panelRef = null;
  }
}
