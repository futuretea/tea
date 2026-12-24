import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { type SessionRefPanelHitMap, renderSessionRefPanel } from "../../core/tui/session-ref/panel-render.js";
import { type SessionRefPanelOutcome, SessionRefPanelState } from "../../core/tui/session-ref/panel-state.js";
import type { SessionListItem } from "../../core/tui/session-ref/service.js";
import type { AttachedSessionRef, SessionDiscoverScope } from "../../core/tui/session-ref/types.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui-footer.js";
import { isInteractiveTuiMode } from "./branch-state.js";

export interface SessionRefPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export class TeaSessionRefPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: SessionRefPanelState;
  private readonly tui: SessionRefPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (outcome: SessionRefPanelOutcome) => void;
  private readonly loadAllSessions: () => Promise<readonly SessionListItem[]>;
  private lastHitMap: SessionRefPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private hoveredTab: SessionDiscoverScope | undefined = undefined;
  private allLoadTriggered = false;
  private closed = false;

  constructor(
    params: {
      currentItems: readonly SessionListItem[];
      attachedRefs: readonly AttachedSessionRef[];
      loadAllSessions: () => Promise<readonly SessionListItem[]>;
    },
    tui: SessionRefPanelTui,
    theme: FooterThemeAdapter,
    onDone: (outcome: SessionRefPanelOutcome) => void,
  ) {
    this.state = new SessionRefPanelState({
      currentItems: params.currentItems,
      attachedRefs: params.attachedRefs,
    });
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
    this.loadAllSessions = params.loadAllSessions;
  }

  private triggerAllLoadIfNeeded(): void {
    if (this.allLoadTriggered || this.closed) return;
    this.allLoadTriggered = true;
    this.state.markLoadingAll();
    this.tui.requestRender();
    void this.loadAllSessions()
      .then((items) => {
        if (this.closed) return;
        this.state.setAllItems(items);
        this.lastWindowStart = undefined;
        this.tui.requestRender();
      })
      .catch((err: unknown) => {
        if (this.closed) return;
        this.allLoadTriggered = false;
        const msg = err instanceof Error ? err.message : String(err);
        this.state.setAllLoadError(`Failed to load all sessions: ${sanitizeTerminalInlineText(msg)}`);
        this.tui.requestRender();
      });
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const res = this.state.handleInput(data);
    if (res.outcome) {
      this.closeWith(res.outcome);
      return;
    }
    if (res.needsAllLoad) this.triggerAllLoadIfNeeded();
    this.tui.requestRender();
  }

  private handleHoverMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const tabHit = this.lastHitMap ? findMouseHit(this.lastHitMap.tabHits, event.x, event.y) : undefined;
    if (tabHit !== undefined) {
      const changed = this.hoveredTab !== tabHit;
      this.hoveredTab = tabHit;
      if (changed) this.tui.requestRender();
      return { handled: true, render: changed };
    }
    let changed = this.hoveredTab !== undefined;
    this.hoveredTab = undefined;
    if (typeof event.y === "number") {
      const rowIdx = this.lastHitMap?.rowMap.get(event.y);
      if (rowIdx !== undefined && this.state.hoverRowAt(rowIdx)) changed = true;
    }
    if (changed) this.tui.requestRender();
    return changed ? { handled: true, render: true } : undefined;
  }

  private handleClickMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const tabHit = this.lastHitMap ? findMouseHit(this.lastHitMap.tabHits, event.x, event.y) : undefined;
    if (tabHit !== undefined) {
      const switched = this.state.switchScope(tabHit);
      this.lastWindowStart = undefined;
      if (switched.needsAllLoad) this.triggerAllLoadIfNeeded();
      this.tui.requestRender();
      return { handled: true };
    }
    if (typeof event.y !== "number") return undefined;
    const rowIdx = this.lastHitMap?.rowMap.get(event.y);
    if (rowIdx === undefined) return undefined;
    const outcome = this.state.activateRowAt(rowIdx);
    if (!outcome) return undefined;
    this.closeWith(outcome);
    return { handled: true };
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.scrollByDelta(event.wheelDelta)) this.tui.requestRender();
      return { handled: true };
    }
    if (isPointerHoverOrPress(event)) return this.handleHoverMouse(event);
    if (isLeftClick(event)) return this.handleClickMouse(event);
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderSessionRefPanel(this.state, width, this.theme, {
      terminalRows,
      windowStart: this.lastWindowStart,
      hoveredTab: this.hoveredTab,
      onWindowStart: (start) => {
        this.lastWindowStart = start;
      },
      onHitMap: (map) => {
        this.lastHitMap = map;
      },
    });
  }

  invalidate(): void {
    // Stateless per-width rendering.
  }

  forceClose(outcome: SessionRefPanelOutcome): void {
    this.closeWith(outcome);
  }

  private closeWith(outcome: SessionRefPanelOutcome): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(outcome);
  }
}

export interface OpenSessionRefPanelParams {
  readonly ctx: ExtensionContext;
  readonly currentItems: readonly SessionListItem[];
  readonly attachedRefs: readonly AttachedSessionRef[];
  readonly loadAllSessions: (signal?: AbortSignal) => Promise<readonly SessionListItem[]>;
  readonly signal?: AbortSignal;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (closer: () => void) => void;
  readonly clearActiveCloser: (closer: () => void) => void;
}

async function openFallbackSelectRefPanel(
  params: OpenSessionRefPanelParams,
  startEpoch: number,
): Promise<SessionRefPanelOutcome> {
  const { ctx, currentItems, attachedRefs, loadAllSessions, signal, getEpoch } = params;
  if (!ctx.hasUI || typeof ctx.ui?.select !== "function") return { kind: "cancel" };
  const items = currentItems.length > 0 ? currentItems : await loadAllSessions(signal);
  if (signal?.aborted || getEpoch() !== startEpoch || items.length === 0) return { kind: "cancel" };

  const attachedSet = new Set(attachedRefs.map((r) => r.refKey));
  const options = items.map((item) => {
    const mark = attachedSet.has(item.refKey) ? "[attached] " : "";
    return `${mark}${sanitizeTerminalInlineText(item.id).slice(0, 8)} · ${sanitizeTerminalInlineText(item.title)}`;
  });
  const picked = await ctx.ui.select("Toggle session reference", options, { signal });
  if (!picked || signal?.aborted || getEpoch() !== startEpoch) return { kind: "cancel" };
  const chosen = items[options.indexOf(picked)];
  if (!chosen) return { kind: "cancel" };

  if (attachedSet.has(chosen.refKey)) attachedSet.delete(chosen.refKey);
  else attachedSet.add(chosen.refKey);
  return {
    kind: "apply",
    selectedKeys: Array.from(attachedSet),
    itemsByKey: new Map(items.map((i) => [i.refKey, i])),
  };
}

export async function openSessionRefPanel(params: OpenSessionRefPanelParams): Promise<SessionRefPanelOutcome> {
  const { ctx, currentItems, attachedRefs, loadAllSessions, signal, getEpoch, setActiveCloser, clearActiveCloser } = params;
  if (signal?.aborted) return { kind: "cancel" };
  const startEpoch = getEpoch();

  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    return openFallbackSelectRefPanel(params, startEpoch);
  }

  const panelAbort = new AbortController();
  let closer: (() => void) | null = null;
  const onExternalAbort = (): void => {
    panelAbort.abort();
    closer?.();
  };
  signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const outcome = await ctx.ui.custom<SessionRefPanelOutcome>((tui, theme, _keybindings, done) => {
      const panel = new TeaSessionRefPanel(
        {
          currentItems,
          attachedRefs,
          loadAllSessions: () => loadAllSessions(panelAbort.signal),
        },
        tui as SessionRefPanelTui,
        theme as unknown as FooterThemeAdapter,
        done,
      );
      closer = () => {
        panelAbort.abort();
        panel.forceClose({ kind: "cancel" });
      };
      setActiveCloser(closer);
      if (signal?.aborted || getEpoch() !== startEpoch) closer();
      return panel;
    });
    return getEpoch() === startEpoch ? (outcome ?? { kind: "cancel" }) : { kind: "cancel" };
  } finally {
    panelAbort.abort();
    signal?.removeEventListener("abort", onExternalAbort);
    if (closer) clearActiveCloser(closer);
  }
}
