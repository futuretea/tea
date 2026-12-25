import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeCardText } from "../../core/tui/tool-codeblock-render.js";
import {
  type MouseHitBox,
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  renderPanelBottomRule,
  renderPanelDivider,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import type { DiscoveredWorkflow } from "../../core/workflow/catalog.js";
import {
  type WorkflowCatalogRow,
  type WorkflowPanelTab,
  buildWorkflowCatalogRows,
  renderWorkflowCatalogSection,
  renderWorkflowPanelFooter,
  renderWorkflowPanelHeader,
  renderWorkflowPreviewLines,
  renderWorkflowRunTabLines,
} from "../../core/workflow/panel-render.js";
import { formatWorkflowStatusReport } from "../../core/workflow/run-render.js";
import type { WorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

export type WorkflowPanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "run"; readonly name: string }
  | { readonly kind: "new" }
  | { readonly kind: "save" }
  | { readonly kind: "attach"; readonly runPath: string }
  | { readonly kind: "answer" }
  | { readonly kind: "amend" }
  | { readonly kind: "resume"; readonly runPath?: string }
  | { readonly kind: "stop" }
  | { readonly kind: "detach" };

export interface WorkflowPanelTui {
  requestRender(): void;
  terminal?: { rows?: number; columns?: number };
}

export interface WorkflowPanelInput {
  readonly activeRun: WorkflowRunSnapshot | null;
  readonly discoveredRuns: readonly WorkflowRunSnapshot[];
  readonly catalog: readonly DiscoveredWorkflow[];
  readonly loadPreview: (entry: DiscoveredWorkflow, mode: "card" | "raw", signal: AbortSignal) => Promise<string>;
  readonly refreshSnapshot?: () => {
    readonly activeRun: WorkflowRunSnapshot | null;
    readonly discoveredRuns: readonly WorkflowRunSnapshot[];
  };
  readonly initialTab?: WorkflowPanelTab;
  readonly signal?: AbortSignal;
  readonly registerCloser?: (closer: (() => void) | null) => void;
}

const WORKFLOW_LIVE_REFRESH_MS = 1500;
const WORKFLOW_PREVIEW_HOVER_DEBOUNCE_MS = 120;

interface UiWithCustomPanel {
  custom?: <T>(
    factory: (
      tui: WorkflowPanelTui,
      theme: FooterThemeAdapter,
      keybindings: unknown,
      done: (result: T) => void,
    ) => WorkflowDashboardOverlay,
  ) => Promise<T>;
}

function resolveRunTabAction(data: string, run: WorkflowRunSnapshot): WorkflowPanelAction | null {
  const isEnter = matchesKey(data, "enter");
  if ((data === "a" || isEnter) && run.pendingDecisions.length > 0) return { kind: "answer" };
  if (data === "r" && run.status === "active") return { kind: "resume", runPath: run.runPath };
  if (data === "m" && run.status === "active") return { kind: "amend" };
  if (data === "x" && (run.status === "active" || run.status === "blocked")) return { kind: "stop" };
  if (data === "d") return { kind: "detach" };
  return null;
}

function snapshotFingerprint(snap: WorkflowRunSnapshot | null): string {
  if (!snap) return "none";
  return `${snap.runPath}:${snap.revision}:${snap.status}:${snap.updatedAt}:${snap.pendingDecisions.length}`;
}

function liveStateFingerprint(
  activeRun: WorkflowRunSnapshot | null,
  discoveredRuns: readonly WorkflowRunSnapshot[],
): string {
  return `${snapshotFingerprint(activeRun)}|${discoveredRuns.map(snapshotFingerprint).join(",")}`;
}
function resolveCatalogShortcutAction(data: string, row: WorkflowCatalogRow | undefined): WorkflowPanelAction | null {
  if (data === "n") return { kind: "new" };
  if (data === "s") return { kind: "save" };
  if (!matchesKey(data, "enter") || !row) return null;
  return row.kind === "workflow" ? { kind: "run", name: row.entry.name } : { kind: "attach", runPath: row.run.runPath };
}

function resolveWorkflowDialogLayout(rawRows: unknown): {
  readonly dialogHeight: number;
  readonly compactChrome: boolean;
  readonly bodyHeight: number;
} {
  const rows = typeof rawRows === "number" && Number.isFinite(rawRows) && rawRows > 0 ? Math.floor(rawRows) : 30;
  const reservedOuter = rows >= 14 ? 4 : rows >= 10 ? 3 : rows >= 6 ? 2 : 1;
  const maxPanelRows = Math.max(1, rows - reservedOuter);
  const dialogHeight = Math.min(Math.max(17, Math.floor(rows * 0.72)), 24, maxPanelRows);
  const compactChrome = dialogHeight < 10;
  const bodyHeight = compactChrome ? Math.max(0, dialogHeight - 3) : Math.max(4, dialogHeight - 6);
  return { dialogHeight, compactChrome, bodyHeight };
}

export class WorkflowDashboardOverlay {
  focused = false;
  readonly capturesViewportInput = true;
  private tab: WorkflowPanelTab;
  private activeRun: WorkflowRunSnapshot | null;
  private rows: readonly WorkflowCatalogRow[];
  private selectedIndex = 0;
  private runScroll = 0;
  private previewScroll = 0;
  private previewMode: "card" | "raw" = "card";
  private previewText = "";
  private previewLoading = false;
  private previewLoaded = false;
  private previewGen = 0;
  private previewAbort: AbortController | null = null;
  private previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly parentAbortListener?: () => void;
  private readonly previewCache = new Map<string, string>();
  private lastRunMaxScroll = 0;
  private lastRunTotalLines = 0;
  private lastRunBodyHeight = 8;
  private lastPreviewMaxScroll = 0;
  private lastPreviewBodyHeight = 6;
  private tabHits: readonly MouseHitBox<WorkflowPanelTab>[] = [];
  private hoveredTab: WorkflowPanelTab | undefined = undefined;
  private catalogRowMap: ReadonlyMap<number, number> = new Map();
  private catalogWindowStart: number | undefined = undefined;
  private catalogStartRow = 3;
  private catalogEndRow = 3;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private lastLiveFingerprint = "";
  private runLinesCache: { run: WorkflowRunSnapshot | null; width: number; theme: FooterThemeAdapter; lines: string[] } | null = null;
  private previewLinesCache: { text: string; lines: string[] } | null = null;

  constructor(
    private readonly tui: WorkflowPanelTui,
    private readonly theme: FooterThemeAdapter,
    private readonly input: WorkflowPanelInput,
    private readonly done: (action: WorkflowPanelAction) => void,
  ) {
    this.activeRun = input.activeRun;
    this.tab =
      input.initialTab ??
      (this.activeRun && (this.activeRun.status === "active" || this.activeRun.status === "blocked")
        ? "run"
        : "catalog");
    this.rows = buildWorkflowCatalogRows(input.catalog, input.discoveredRuns, this.activeRun?.runPath ?? null);
    this.lastLiveFingerprint = liveStateFingerprint(this.activeRun, input.discoveredRuns);
    if (input.signal) {
      if (input.signal.aborted) {
        this.closed = true;
        queueMicrotask(() => this.done({ kind: "close" }));
        return;
      }
      this.parentAbortListener = () => this.finish({ kind: "close" });
      input.signal.addEventListener("abort", this.parentAbortListener, { once: true });
    }
    if (this.tab === "catalog") this.refreshSelectedPreview();
    this.startLiveRefresh();
  }

  private startLiveRefresh(): void {
    if (!this.input.refreshSnapshot) return;
    this.refreshTimer = setInterval(() => { if (!this.closed) this.refreshLiveState(); }, WORKFLOW_LIVE_REFRESH_MS);
    this.refreshTimer.unref?.();
  }

  private stopLiveRefresh(): void {
    if (this.refreshTimer !== null) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
  }

  private refreshLiveState(): void {
    const next = this.input.refreshSnapshot?.();
    if (!next) return;
    const fp = liveStateFingerprint(next.activeRun, next.discoveredRuns);
    if (fp === this.lastLiveFingerprint) return;
    this.lastLiveFingerprint = fp;
    this.runLinesCache = null;
    const prevKey = this.selectedRowKey();
    this.activeRun = next.activeRun;
    this.rows = buildWorkflowCatalogRows(this.input.catalog, next.discoveredRuns, this.activeRun?.runPath ?? null);
    if (prevKey) {
      const idx = this.rows.findIndex((r) => this.rowKey(r) === prevKey);
      this.selectedIndex = idx >= 0 ? idx : Math.min(this.selectedIndex, Math.max(0, this.rows.length - 1));
    } else if (this.selectedIndex >= this.rows.length) {
      this.selectedIndex = Math.max(0, this.rows.length - 1);
    }
    const nextKey = this.selectedRowKey();
    if (nextKey !== prevKey) {
      if (this.tab === "catalog") this.refreshSelectedPreview();
      else this.resetPendingPreview();
    } else if (this.tab === "catalog") {
      const sel = this.selectedRow();
      if (sel?.kind === "discovered_run") this.previewText = formatWorkflowStatusReport(sel.run);
    }
    this.tui.requestRender();
  }

  private rowKey(row: WorkflowCatalogRow): string { return row.kind === "workflow" ? `wf:${row.entry.name}` : `run:${row.run.runPath}`; }

  private selectedRowKey(): string | undefined { const row = this.selectedRow(); return row ? this.rowKey(row) : undefined; }

  private resetPendingPreview(): void {
    this.previewGen += 1;
    this.cancelPreviewLoad();
    this.previewLoading = false;
    this.previewLoaded = false;
  }

  private setTab(next: WorkflowPanelTab): void {
    if (next !== "catalog" && (this.previewLoading || this.previewDebounceTimer !== null)) this.resetPendingPreview();
    this.tab = next;
    if (next === "catalog" && !this.previewLoaded && !this.previewLoading && this.rows.length > 0) this.refreshSelectedPreview();
  }

  private cancelPreviewLoad(): void {
    if (this.previewDebounceTimer !== null) { clearTimeout(this.previewDebounceTimer); this.previewDebounceTimer = null; }
    this.previewAbort?.abort();
    this.previewAbort = null;
  }

  private finish(action: WorkflowPanelAction): void {
    if (this.closed) return;
    this.dispose();
    this.done(action);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopLiveRefresh();
    this.previewGen += 1;
    this.cancelPreviewLoad();
    if (this.input.signal && this.parentAbortListener) {
      this.input.signal.removeEventListener("abort", this.parentAbortListener);
    }
  }

  private selectedRow(): WorkflowCatalogRow | undefined {
    return this.rows[this.selectedIndex];
  }

  private refreshSelectedPreview(): void {
    // Always invalidate prior in-flight loads before any early return (cached/discovered/empty).
    const gen = ++this.previewGen;
    this.cancelPreviewLoad();
    this.previewLoaded = true;
    const row = this.selectedRow();
    this.previewScroll = 0;
    if (!row) { this.previewText = ""; this.previewLoading = false; return; }
    if (row.kind === "discovered_run") { this.previewText = formatWorkflowStatusReport(row.run); this.previewLoading = false; return; }
    const cacheKey = `${row.entry.name}:${this.previewMode}`;
    const cached = this.previewCache.get(cacheKey);
    if (cached !== undefined) { this.previewText = cached; this.previewLoading = false; return; }
    const ac = new AbortController();
    this.previewAbort = ac;
    this.previewLoading = true;
    void this.input
      .loadPreview(row.entry, this.previewMode, ac.signal)
      .then((text) => {
        if (ac.signal.aborted || this.closed) return;
        this.previewCache.set(cacheKey, text);
        if (gen !== this.previewGen) return;
        this.previewText = text;
        this.previewLoading = false;
        this.tui.requestRender();
      })
      .catch((err) => {
        if (ac.signal.aborted || this.closed || gen !== this.previewGen) return;
        this.previewText = `Preview failed: ${err instanceof Error ? err.message : String(err)}`;
        this.previewLoading = false;
        this.tui.requestRender();
      });
  }

  private scrollRunBy(delta: number): void {
    this.runScroll = Math.max(0, Math.min(this.lastRunMaxScroll, this.runScroll + delta));
  }

  private scrollPreviewBy(delta: number): void {
    this.previewScroll = Math.max(0, Math.min(this.lastPreviewMaxScroll, this.previewScroll + delta));
  }

  private handleRunScrollKey(data: string): boolean {
    const pageStep = Math.max(1, this.lastRunBodyHeight - 1);
    if (matchesKey(data, "up") || data === "k") { this.scrollRunBy(-1); return true; }
    if (matchesKey(data, "down") || data === "j") { this.scrollRunBy(1); return true; }
    if (matchesKey(data, "pageUp")) { this.scrollRunBy(-pageStep); return true; }
    if (matchesKey(data, "pageDown")) { this.scrollRunBy(pageStep); return true; }
    if (matchesKey(data, "home") || data === "g") { this.runScroll = 0; return true; }
    if (matchesKey(data, "end") || data === "G") { this.runScroll = this.lastRunMaxScroll; return true; }
    return false;
  }

  private handleRunTabKey(data: string): boolean {
    if (this.handleRunScrollKey(data)) return true;
    if (!this.activeRun) return false;
    const action = resolveRunTabAction(data, this.activeRun);
    if (!action) return false;
    this.finish(action);
    return false;
  }

  private moveCatalogCursor(delta: number): void {
    if (this.rows.length === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + this.rows.length) % this.rows.length;
    this.refreshSelectedPreview();
  }

  private handleCatalogScrollKey(data: string): boolean {
    const pageStep = Math.max(1, this.lastPreviewBodyHeight - 1);
    if (matchesKey(data, "pageUp") || data === "[") { this.scrollPreviewBy(-pageStep); return true; }
    if (matchesKey(data, "pageDown") || data === "]") { this.scrollPreviewBy(pageStep); return true; }
    if (matchesKey(data, "home") || data === "g") { this.previewScroll = 0; return true; }
    if (matchesKey(data, "end") || data === "G") { this.previewScroll = this.lastPreviewMaxScroll; return true; }
    return false;
  }

  private handleCatalogTabKey(data: string): boolean {
    if (matchesKey(data, "up") || data === "k") { this.moveCatalogCursor(-1); return true; }
    if (matchesKey(data, "down") || data === "j") { this.moveCatalogCursor(1); return true; }
    if (this.handleCatalogScrollKey(data)) return true;
    if (data === "v") {
      this.previewMode = this.previewMode === "card" ? "raw" : "card";
      this.refreshSelectedPreview();
      return true;
    }
    const action = resolveCatalogShortcutAction(data, this.selectedRow());
    if (!action) return false;
    this.finish(action);
    return false;
  }

  private handleWheelMouse(wheelDelta: number, y: number | undefined): TuiMouseResultLike {
    if (this.tab === "run") this.scrollRunBy(wheelDelta);
    else if (typeof y === "number" && y >= this.catalogStartRow && y < this.catalogEndRow) {
      this.moveCatalogCursor(wheelDelta > 0 ? 1 : -1);
    } else {
      this.scrollPreviewBy(wheelDelta);
    }
    this.tui.requestRender();
    return { handled: true };
  }

  private scheduleHoverPreview(): void {
    const row = this.selectedRow();
    if (!row || row.kind !== "workflow" || this.previewCache.has(`${row.entry.name}:${this.previewMode}`)) {
      this.refreshSelectedPreview();
      return;
    }
    this.previewGen += 1;
    this.cancelPreviewLoad();
    this.previewLoading = true;
    this.previewDebounceTimer = setTimeout(() => {
      this.previewDebounceTimer = null;
      if (!this.closed) this.refreshSelectedPreview();
    }, WORKFLOW_PREVIEW_HOVER_DEBOUNCE_MS);
    this.previewDebounceTimer.unref?.();
  }

  private handleHoverMouse(x: number | undefined, y: number | undefined): TuiMouseResultLike | undefined {
    const hitTab = findMouseHit(this.tabHits, x, y);
    let changed = hitTab !== this.hoveredTab;
    this.hoveredTab = hitTab;
    const idx = hitTab === undefined && this.tab === "catalog" && typeof y === "number" ? this.catalogRowMap.get(y) : undefined;
    if (idx !== undefined && idx >= 0 && idx < this.rows.length && this.selectedIndex !== idx) {
      this.selectedIndex = idx;
      this.scheduleHoverPreview();
      changed = true;
    }
    if (changed) { this.tui.requestRender(); return { handled: true, render: true }; }
    return hitTab !== undefined || idx !== undefined ? { handled: true, render: false } : undefined;
  }

  private handleClickMouse(x: number | undefined, y: number | undefined): TuiMouseResultLike | undefined {
    const hitTab = findMouseHit(this.tabHits, x, y);
    if (hitTab && hitTab !== this.tab) {
      this.hoveredTab = undefined;
      this.setTab(hitTab);
      this.tui.requestRender();
      return { handled: true };
    }
    if (this.tab !== "catalog" || typeof y !== "number") return undefined;
    const idx = this.catalogRowMap.get(y);
    if (idx === undefined || idx < 0 || idx >= this.rows.length) return undefined;
    if (this.selectedIndex !== idx) {
      this.selectedIndex = idx;
      this.refreshSelectedPreview();
    }
    this.tui.requestRender();
    return { handled: true };
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      this.hoveredTab = undefined;
      return this.handleWheelMouse(event.wheelDelta, event.y);
    }
    if (isPointerHoverOrPress(event)) return this.handleHoverMouse(event.x, event.y);
    return isLeftClick(event) ? this.handleClickMouse(event.x, event.y) : undefined;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    this.hoveredTab = undefined;
    if (matchesKey(data, "ctrl+c") || matchesKey(data, "escape") || data === "q") {
      this.finish({ kind: "close" });
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.setTab(this.tab === "run" ? "catalog" : "run");
      this.tui.requestRender();
      return;
    }
    if (data === "1") { this.setTab("run"); this.tui.requestRender(); return; }
    if (data === "2") { this.setTab("catalog"); this.tui.requestRender(); return; }
    const shouldRender = this.tab === "run" ? this.handleRunTabKey(data) : this.handleCatalogTabKey(data);
    if (shouldRender && !this.closed) this.tui.requestRender();
  }

  private clampRow(content: string, innerWidth: number): string {
    const clipped = truncateAnsiToWidth(content, innerWidth);
    const pad = " ".repeat(Math.max(0, innerWidth - measureVisibleWidth(clipped)));
    return `${clipped}${pad}`;
  }

  private getRunTabLines(innerWidth: number): string[] {
    const hit = this.runLinesCache;
    if (hit && hit.run === this.activeRun && hit.width === innerWidth && hit.theme === this.theme) {
      return hit.lines;
    }
    const lines = renderWorkflowRunTabLines(this.activeRun, innerWidth, this.theme);
    this.runLinesCache = { run: this.activeRun, width: innerWidth, theme: this.theme, lines };
    return lines;
  }

  private getPreSplitPreviewLines(): readonly string[] | undefined {
    if (!this.previewText) return undefined;
    if (this.previewLinesCache && this.previewLinesCache.text === this.previewText) {
      return this.previewLinesCache.lines;
    }
    const lines = sanitizeCardText(this.previewText).split("\n");
    this.previewLinesCache = { text: this.previewText, lines };
    return lines;
  }

  private renderBodyLines(innerWidth: number, bodyHeight: number, bodyStartRow: number): string[] {
    if (this.tab === "run") {
      this.catalogRowMap = new Map();
      this.catalogStartRow = bodyStartRow;
      this.catalogEndRow = bodyStartRow;
      this.lastRunBodyHeight = Math.max(1, bodyHeight);
      const all = this.getRunTabLines(innerWidth);
      this.lastRunTotalLines = all.length;
      this.lastRunMaxScroll = Math.max(0, all.length - bodyHeight);
      this.runScroll = Math.min(this.runScroll, this.lastRunMaxScroll);
      return Array.from({ length: bodyHeight }, (_, i) => all[this.runScroll + i] ?? "");
    }
    const maxListCap = Math.max(1, bodyHeight - 3);
    const listBudget = Math.min(maxListCap, Math.max(2, Math.floor(bodyHeight * 0.35)), Math.max(1, this.rows.length));
    const listLines = renderWorkflowCatalogSection({
      rows: this.rows,
      selectedIndex: this.selectedIndex,
      maxListRows: listBudget,
      innerWidth,
      theme: this.theme,
      baseRow: bodyStartRow,
      windowStart: this.catalogWindowStart,
      onWindowStart: (start) => { this.catalogWindowStart = start; },
      onRowHits: (map) => { this.catalogRowMap = map; },
    });
    this.catalogStartRow = bodyStartRow;
    this.catalogEndRow = bodyStartRow + listLines.length;
    const rule = this.theme.fg("borderMuted", "─".repeat(innerWidth));
    const previewBudget = Math.max(1, bodyHeight - listLines.length - 1);
    this.lastPreviewBodyHeight = Math.max(1, previewBudget - 1);
    const preview = renderWorkflowPreviewLines({
      previewText: this.previewText,
      preSplitLines: this.getPreSplitPreviewLines(),
      previewMode: this.previewMode,
      loading: this.previewLoading,
      scrollOffset: this.previewScroll,
      maxLines: previewBudget,
      innerWidth,
      theme: this.theme,
    });
    this.lastPreviewMaxScroll = preview.maxScroll;
    const combined = [...listLines, rule, ...preview.lines];
    return Array.from({ length: bodyHeight }, (_, i) => combined[i] ?? "");
  }

  invalidate(): void {
    this.runLinesCache = null;
    this.previewLinesCache = null;
  }

  render(width: number): string[] {
    const innerWidth = Math.max(1, Math.floor(width));
    const clamp = (line: string) => this.clampRow(line, innerWidth);
    const { dialogHeight, compactChrome, bodyHeight } = resolveWorkflowDialogLayout(
      resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows),
    );

    const bodyStartRow = compactChrome ? 2 : 3;
    const body = bodyHeight > 0 ? this.renderBodyLines(innerWidth, bodyHeight, bodyStartRow).map(clamp) : [];
    if (bodyHeight === 0) {
      this.catalogRowMap = new Map();
      this.catalogStartRow = 0;
      this.catalogEndRow = 0;
    }
    const hasRunScroll = bodyHeight > 0 && this.lastRunMaxScroll > 0;
    const runScrollTag =
      this.tab === "run" && hasRunScroll
        ? `(${this.runScroll + 1}-${Math.min(this.lastRunTotalLines, this.runScroll + bodyHeight)}/${this.lastRunTotalLines})`
        : undefined;
    const topDivider = renderPanelDivider("Workflows", innerWidth, this.theme);
    this.tabHits = [];
    const header =
      dialogHeight > 2
        ? clamp(
            renderWorkflowPanelHeader({
              tab: this.tab,
              hoveredTab: this.hoveredTab,
              hasActiveRun: Boolean(this.activeRun),
              catalogCount: this.rows.length,
              runScrollTag,
              width: innerWidth,
              theme: this.theme,
              headerRow: 1,
              onTabHits: (hits) => { this.tabHits = hits; },
            }),
          )
        : "";
    const footer = clamp(
      renderWorkflowPanelFooter({
        tab: this.tab,
        activeRun: this.activeRun,
        selectedRow: this.selectedRow(),
        previewMode: this.previewMode,
        hasScrollableRun: hasRunScroll,
        hasScrollablePreview: bodyHeight > 0 && this.lastPreviewMaxScroll > 0,
        innerWidth,
        theme: this.theme,
      }),
    );
    if (dialogHeight <= 1) return [footer];
    if (dialogHeight === 2) return [topDivider, footer];
    if (compactChrome) return [topDivider, header, ...body, footer];
    return [topDivider, header, "", ...body, "", footer, renderPanelBottomRule(innerWidth, this.theme)];
  }
  forceClose(): void { this.finish({ kind: "close" }); }
}

export async function openWorkflowDashboardOverlay(
  ctx: ExtensionContext,
  input: WorkflowPanelInput,
): Promise<WorkflowPanelAction | null> {
  const mergedSignal = input.signal ?? ctx.signal;
  if (!isInteractiveTuiMode(ctx) || mergedSignal?.aborted) return null;
  const ui = ctx.ui as UiWithCustomPanel;
  if (typeof ui.custom !== "function") return null;
  const mergedInput: WorkflowPanelInput = { ...input, signal: mergedSignal };
  let overlayRef: WorkflowDashboardOverlay | null = null;
  try {
    const result = await ui.custom<WorkflowPanelAction | undefined>((tui, theme, _kb, done) => {
      const overlay = new WorkflowDashboardOverlay(tui, theme, mergedInput, done);
      overlayRef = overlay;
      input.registerCloser?.(() => overlay.forceClose());
      return overlay;
    });
    return result ?? { kind: "close" };
  } finally {
    input.registerCloser?.(null);
    (overlayRef as WorkflowDashboardOverlay | null)?.dispose();
    overlayRef = null;
  }
}
