import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { type SessionRefPanelHitMap, renderSessionRefPanel } from "../../core/tui/session-ref/panel-render.js";
import {
  type SessionRefPanelOutcome,
  SessionRefPanelState,
  type SessionRefPanelTab,
  type SessionRefToggleEvent,
} from "../../core/tui/session-ref/panel-state.js";
import type { SessionListItem } from "../../core/tui/session-ref/service.js";
import type { AttachedSessionRef } from "../../core/tui/session-ref/types.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "./branch-state.js";

export interface SessionRefPanelTui {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export type SessionRefToggleHandler = (
  event: SessionRefToggleEvent,
) => { readonly ok: true } | { readonly ok: false; readonly error: string };

export type SessionRefOutlineLoader = (
  item: SessionListItem,
) => { readonly ok: true; readonly lines: readonly string[] } | { readonly ok: false; readonly error: string };

export class TeaSessionRefPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: SessionRefPanelState;
  private readonly tui: SessionRefPanelTui;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (outcome: SessionRefPanelOutcome) => void;
  private readonly loadCurrentSessions?: () => Promise<readonly SessionListItem[]>;
  private readonly loadAllSessions: () => Promise<readonly SessionListItem[]>;
  private readonly onToggle?: SessionRefToggleHandler;
  private readonly onClearAll?: () => void;
  private readonly loadOutline?: SessionRefOutlineLoader;
  private lastHitMap: SessionRefPanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private hoveredTab: SessionRefPanelTab | undefined = undefined;
  private allLoadTriggered = false;
  private closed = false;

  constructor(
    params: {
      currentItems: readonly SessionListItem[];
      attachedRefs: readonly AttachedSessionRef[];
      brokenKeys?: ReadonlySet<string>;
      initialQuery?: string;
      initialTab?: SessionRefPanelTab;
      loadCurrentSessions?: () => Promise<readonly SessionListItem[]>;
      loadAllSessions: () => Promise<readonly SessionListItem[]>;
      onToggle?: SessionRefToggleHandler;
      onClearAll?: () => void;
      loadOutline?: SessionRefOutlineLoader;
    },
    tui: SessionRefPanelTui,
    theme: FooterThemeAdapter,
    onDone: (outcome: SessionRefPanelOutcome) => void,
  ) {
    this.state = new SessionRefPanelState({
      currentItems: params.currentItems,
      attachedRefs: params.attachedRefs,
      brokenKeys: params.brokenKeys,
      initialQuery: params.initialQuery,
      initialTab: params.initialTab,
      loadingCurrent: Boolean(params.loadCurrentSessions),
    });
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
    this.loadCurrentSessions = params.loadCurrentSessions;
    this.loadAllSessions = params.loadAllSessions;
    this.onToggle = params.onToggle;
    this.onClearAll = params.onClearAll;
    this.loadOutline = params.loadOutline;
    if (this.loadCurrentSessions) this.triggerCurrentLoad();
    if (params.initialTab === "all") this.triggerAllLoadIfNeeded();
  }

  private triggerCurrentLoad(): void {
    if (!this.loadCurrentSessions || this.closed) return;
    void this.loadCurrentSessions()
      .then((items) => {
        if (this.closed) return;
        this.state.setCurrentItems(items);
        if (this.state.snapshot.previewOpen) this.ensureOutlineLoaded(this.state.getSelectedItem());
        this.tui.requestRender();
      })
      .catch((err: unknown) => {
        if (this.closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.state.setCurrentLoadError(`Failed to load sessions: ${sanitizeTerminalInlineText(msg)}`);
        this.tui.requestRender();
      });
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
        if (this.state.snapshot.previewOpen) this.ensureOutlineLoaded(this.state.getSelectedItem());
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

  private applyToggle(toggled: SessionRefToggleEvent): void {
    if (!this.onToggle) return;
    const res = this.onToggle(toggled);
    if (!res.ok) {
      this.state.revertToggle(toggled.refKey, !toggled.nextAttached);
      this.state.setStatusMessage(res.error);
      return;
    }
    const shortId = sanitizeTerminalInlineText(toggled.item.id).slice(0, 8) || "session";
    this.state.setStatusMessage(toggled.nextAttached ? `Attached ${shortId}` : `Detached ${shortId}`);
  }

  private ensureOutlineLoaded(item: SessionListItem | undefined): void {
    if (!item || !this.loadOutline || this.state.hasOutlinePreview(item.refKey)) return;
    this.state.setOutlinePreview(item.refKey, this.loadOutline(item));
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const res = this.state.handleInput(data);
    if (res.outcome) {
      this.closeWith(res.outcome);
      return;
    }
    if (res.toggled) this.applyToggle(res.toggled);
    if (res.clearedAll) this.onClearAll?.();
    if (res.needsAllLoad) this.triggerAllLoadIfNeeded();
    if (res.previewItem) this.ensureOutlineLoaded(res.previewItem);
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
      if (rowIdx !== undefined && this.state.hoverRowAt(rowIdx)) {
        changed = true;
        if (this.state.snapshot.previewOpen) this.ensureOutlineLoaded(this.state.getSelectedItem());
      }
    }
    if (changed) this.tui.requestRender();
    return changed ? { handled: true, render: true } : undefined;
  }

  private handleClickMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const tabHit = this.lastHitMap ? findMouseHit(this.lastHitMap.tabHits, event.x, event.y) : undefined;
    if (tabHit !== undefined) {
      const switched = this.state.switchTab(tabHit);
      this.lastWindowStart = undefined;
      if (switched.needsAllLoad) this.triggerAllLoadIfNeeded();
      if (this.state.snapshot.previewOpen) this.ensureOutlineLoaded(this.state.getSelectedItem());
      this.tui.requestRender();
      return { handled: true };
    }
    if (typeof event.y !== "number") return undefined;
    const rowIdx = this.lastHitMap?.rowMap.get(event.y);
    if (rowIdx === undefined) return undefined;
    const toggled = this.state.toggleRowAt(rowIdx);
    if (!toggled) return undefined;
    this.applyToggle(toggled);
    if (this.state.snapshot.previewOpen) this.ensureOutlineLoaded(toggled.item);
    this.tui.requestRender();
    return { handled: true };
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.scrollByDelta(event.wheelDelta)) {
        if (this.state.snapshot.previewOpen) this.ensureOutlineLoaded(this.state.getSelectedItem());
        this.tui.requestRender();
      }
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

  forceClose(): void {
    this.closeWith(this.state.buildCloseOutcome());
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
  readonly brokenKeys?: ReadonlySet<string>;
  readonly initialQuery?: string;
  readonly initialTab?: SessionRefPanelTab;
  readonly loadCurrentSessions?: (signal?: AbortSignal) => Promise<readonly SessionListItem[]>;
  readonly loadAllSessions: (signal?: AbortSignal) => Promise<readonly SessionListItem[]>;
  readonly onToggle?: SessionRefToggleHandler;
  readonly onClearAll?: () => void;
  readonly loadOutline?: SessionRefOutlineLoader;
  readonly signal?: AbortSignal;
  readonly getEpoch: () => number;
  readonly setActiveCloser: (closer: () => void) => void;
  readonly clearActiveCloser: (closer: () => void) => void;
}

async function openFallbackSelectRefPanel(
  params: OpenSessionRefPanelParams,
  startEpoch: number,
  panelSignal: AbortSignal,
): Promise<SessionRefPanelOutcome | undefined> {
  const { ctx, currentItems, attachedRefs, loadCurrentSessions, loadAllSessions, onToggle, getEpoch } = params;
  if (!ctx.hasUI || typeof ctx.ui?.select !== "function") return undefined;
  const loadedCurrent = loadCurrentSessions ? await loadCurrentSessions(panelSignal) : currentItems;
  const items = loadedCurrent.length > 0 ? loadedCurrent : await loadAllSessions(panelSignal);
  if (panelSignal.aborted || getEpoch() !== startEpoch || items.length === 0) return undefined;

  const attachedSet = new Set(attachedRefs.map((r) => r.refKey));
  const options = items.map((item) => {
    const mark = attachedSet.has(item.refKey) ? "[attached] " : "";
    return `${mark}${sanitizeTerminalInlineText(item.id).slice(0, 8)} · ${sanitizeTerminalInlineText(item.title)}`;
  });
  const picked = await ctx.ui.select("Toggle session reference", options, { signal: panelSignal });
  if (!picked || panelSignal.aborted || getEpoch() !== startEpoch) return undefined;
  const chosen = items[options.indexOf(picked)];
  if (!chosen) return undefined;

  const nextAttached = !attachedSet.has(chosen.refKey);
  if (nextAttached) attachedSet.add(chosen.refKey);
  else attachedSet.delete(chosen.refKey);
  onToggle?.({ refKey: chosen.refKey, nextAttached, item: chosen });
  return {
    kind: "close",
    selectedKeys: Array.from(attachedSet),
    itemsByKey: new Map(items.map((i) => [i.refKey, i])),
  };
}

export async function openSessionRefPanel(params: OpenSessionRefPanelParams): Promise<SessionRefPanelOutcome | undefined> {
  const {
    ctx,
    currentItems,
    attachedRefs,
    brokenKeys,
    initialQuery,
    initialTab,
    loadCurrentSessions,
    loadAllSessions,
    onToggle,
    onClearAll,
    loadOutline,
    signal,
    getEpoch,
    setActiveCloser,
    clearActiveCloser,
  } = params;
  if (signal?.aborted) return undefined;
  const startEpoch = getEpoch();

  const panelAbort = new AbortController();
  let closer: (() => void) | null = null;
  const onExternalAbort = (): void => {
    panelAbort.abort();
    closer?.();
  };
  signal?.addEventListener("abort", onExternalAbort, { once: true });

  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    closer = () => panelAbort.abort();
    setActiveCloser(closer);
    try {
      return await openFallbackSelectRefPanel(params, startEpoch, panelAbort.signal);
    } finally {
      panelAbort.abort();
      signal?.removeEventListener("abort", onExternalAbort);
      clearActiveCloser(closer);
    }
  }

  try {
    const outcome = await ctx.ui.custom<SessionRefPanelOutcome>((tui, theme, _keybindings, done) => {
      if (signal?.aborted || getEpoch() !== startEpoch) {
        done({ kind: "close", selectedKeys: attachedRefs.map((r) => r.refKey), itemsByKey: new Map() });
        return { render: () => [], invalidate: () => {} };
      }
      const panel = new TeaSessionRefPanel(
        {
          currentItems,
          attachedRefs,
          brokenKeys,
          initialQuery,
          initialTab,
          ...(loadCurrentSessions ? { loadCurrentSessions: () => loadCurrentSessions(panelAbort.signal) } : {}),
          loadAllSessions: () => loadAllSessions(panelAbort.signal),
          onToggle,
          onClearAll,
          loadOutline,
        },
        tui as SessionRefPanelTui,
        theme as unknown as FooterThemeAdapter,
        done,
      );
      closer = () => {
        panelAbort.abort();
        panel.forceClose();
      };
      setActiveCloser(closer);
      if (signal?.aborted || getEpoch() !== startEpoch) closer();
      return panel;
    });
    return getEpoch() === startEpoch ? outcome : undefined;
  } finally {
    panelAbort.abort();
    signal?.removeEventListener("abort", onExternalAbort);
    if (closer) clearActiveCloser(closer);
  }
}
