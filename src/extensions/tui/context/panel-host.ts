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
  type ContextViewerTab,
} from "../../../core/tui/context/panel-state.js";
import type { ContextViewerSnapshot } from "../../../core/tui/context/snapshot.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface ContextViewerPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export interface ContextViewerShakeMutationOutcome {
  readonly snapshot: ContextViewerSnapshot;
  readonly message: string;
}

export class TeaContextViewerPanel {
  private _focused = false;
  private hasBeenFocused = false;
  readonly capturesViewportInput = true;
  readonly state: ContextViewerPanelState;
  private readonly tui: ContextViewerPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (action: ContextViewerAction) => void;
  private readonly onApplyShake?: (selectedIds: ReadonlySet<string>) => ContextViewerShakeMutationOutcome | null;
  private readonly onUndoShake?: () => ContextViewerShakeMutationOutcome | null;
  private closed = false;
  private lastHitMap: ContextViewerHitMap | null = null;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    if (value) this.hasBeenFocused = true;
  }

  get isBuried(): boolean {
    return this.hasBeenFocused && !this._focused;
  }

  constructor(params: {
    snapshot: ContextViewerSnapshot;
    initialTab?: ContextViewerTab;
    tui: ContextViewerPanelTui;
    theme: FooterThemeAdapter;
    onDone: (action: ContextViewerAction) => void;
    onApplyShake?: (selectedIds: ReadonlySet<string>) => ContextViewerShakeMutationOutcome | null;
    onUndoShake?: () => ContextViewerShakeMutationOutcome | null;
  }) {
    this.state = new ContextViewerPanelState(params.snapshot, params.initialTab);
    this.tui = params.tui;
    this.theme = params.theme;
    this.onDone = params.onDone;
    this.onApplyShake = params.onApplyShake;
    this.onUndoShake = params.onUndoShake;
  }

  get activeTab(): ContextViewerTab {
    return this.state.snapshot.tab;
  }

  switchTab(tab: ContextViewerTab): void {
    if (this.closed) return;
    if (this.state.setTab(tab)) {
      this.tui.requestRender();
    }
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action?.kind === "apply-shake") {
      const outcome = this.onApplyShake?.(action.selectedIds);
      if (outcome) this.state.replaceData(outcome.snapshot, outcome.message);
      this.tui.requestRender();
      return;
    }
    if (action?.kind === "undo-shake") {
      const outcome = this.onUndoShake?.();
      if (outcome) this.state.replaceData(outcome.snapshot, outcome.message);
      this.tui.requestRender();
      return;
    }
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
  initialTab?: ContextViewerTab;
  signal?: AbortSignal;
  getEpoch: () => number;
  setActivePanel?: (panel: TeaContextViewerPanel | null) => void;
  setActiveCloser: (close: (() => void) | null) => void;
  clearActiveCloser?: (close: () => void) => void;
  onApplyShake?: (selectedIds: ReadonlySet<string>) => ContextViewerShakeMutationOutcome | null;
  onUndoShake?: () => ContextViewerShakeMutationOutcome | null;
}): Promise<void> {
  const {
    ctx,
    snapshot,
    initialTab,
    signal,
    getEpoch,
    setActivePanel,
    setActiveCloser,
    clearActiveCloser,
    onApplyShake,
    onUndoShake,
  } = params;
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
        initialTab,
        tui: tui as ContextViewerPanelTui,
        theme: theme as FooterThemeAdapter,
        onDone: (res) => done(res),
        onApplyShake,
        onUndoShake,
      });
      panelRef = panel;
      ownCloser = () => panel.forceClose();
      setActivePanel?.(panel);
      setActiveCloser(ownCloser);
      if (signal?.aborted || getEpoch() !== startEpoch) {
        panel.forceClose();
      }
      return panel;
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    setActivePanel?.(null);
    if (ownCloser && clearActiveCloser) clearActiveCloser(ownCloser);
    else if (ownCloser) setActiveCloser(null);
    panelRef = null;
  }
}
