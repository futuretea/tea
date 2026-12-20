import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui-footer.js";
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
  readonly signal?: AbortSignal;
}

interface UiWithCustomOverlay {
  custom?: <T>(
    factory: (
      tui: WorkflowPanelTui,
      theme: FooterThemeAdapter,
      keybindings: unknown,
      done: (result: T) => void,
    ) => WorkflowDashboardOverlay,
    options?: {
      overlay?: boolean;
      overlayOptions?: () => Record<string, unknown>;
    },
  ) => Promise<T>;
}

function resolveDashboardOverlayOptions(): Record<string, unknown> {
  const cols = process.stdout.columns;
  const width =
    typeof cols === "number" && cols > 0
      ? Math.min(108, Math.max(54, Math.floor(cols * 0.84)))
      : "84%";
  return { width, minWidth: 54, anchor: "center" };
}

function resolveRunTabAction(data: string, run: WorkflowRunSnapshot): WorkflowPanelAction | null {
  const isEnter = matchesKey(data, "enter");
  if ((data === "a" || isEnter) && run.pendingDecisions.length > 0) return { kind: "answer" };
  if ((data === "r" || isEnter) && run.status === "active") return { kind: "resume", runPath: run.runPath };
  if (data === "m" && run.status === "active") return { kind: "amend" };
  if (data === "x" && (run.status === "active" || run.status === "blocked")) return { kind: "stop" };
  if (data === "d") return { kind: "detach" };
  return null;
}

function resolveCatalogShortcutAction(data: string, row: WorkflowCatalogRow | undefined): WorkflowPanelAction | null {
  if (data === "n") return { kind: "new" };
  if (data === "s") return { kind: "save" };
  if (!matchesKey(data, "enter") || !row) return null;
  return row.kind === "workflow" ? { kind: "run", name: row.entry.name } : { kind: "attach", runPath: row.run.runPath };
}

export class WorkflowDashboardOverlay {
  private tab: WorkflowPanelTab;
  private readonly rows: readonly WorkflowCatalogRow[];
  private selectedIndex = 0;
  private runScroll = 0;
  private previewScroll = 0;
  private previewMode: "card" | "raw" = "card";
  private previewText = "";
  private previewLoading = false;
  private previewGen = 0;
  private previewAbort: AbortController | null = null;
  private closed = false;
  private readonly parentAbortListener?: () => void;
  private readonly previewCache = new Map<string, string>();
  private lastRunMaxScroll = 0;
  private lastPreviewMaxScroll = 0;

  constructor(
    private readonly tui: WorkflowPanelTui,
    private readonly theme: FooterThemeAdapter,
    private readonly input: WorkflowPanelInput,
    private readonly done: (action: WorkflowPanelAction) => void,
  ) {
    this.tab = input.activeRun && (input.activeRun.status === "active" || input.activeRun.status === "blocked")
      ? "run"
      : "catalog";
    this.rows = buildWorkflowCatalogRows(input.catalog, input.discoveredRuns, input.activeRun?.runPath ?? null);
    if (input.signal) {
      this.parentAbortListener = () => this.finish({ kind: "close" });
      input.signal.addEventListener("abort", this.parentAbortListener, { once: true });
    }
    this.refreshSelectedPreview();
  }

  private cancelPreviewLoad(): void {
    this.previewAbort?.abort();
    this.previewAbort = null;
  }

  private finish(action: WorkflowPanelAction): void {
    if (this.closed) return;
    this.closed = true;
    this.previewGen += 1;
    this.cancelPreviewLoad();
    if (this.input.signal && this.parentAbortListener) {
      this.input.signal.removeEventListener("abort", this.parentAbortListener);
    }
    this.done(action);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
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
    const row = this.selectedRow();
    this.previewScroll = 0;
    if (!row) {
      this.previewText = "";
      this.previewLoading = false;
      return;
    }
    if (row.kind === "discovered_run") {
      this.previewText = formatWorkflowStatusReport(row.run);
      this.previewLoading = false;
      return;
    }
    const cacheKey = `${row.entry.name}:${this.previewMode}`;
    const cached = this.previewCache.get(cacheKey);
    if (cached !== undefined) {
      this.previewText = cached;
      this.previewLoading = false;
      return;
    }
    const ac = new AbortController();
    this.previewAbort = ac;
    this.previewLoading = true;
    this.previewText = "";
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

  private handleRunTabKey(data: string): boolean {
    if (matchesKey(data, "up") || data === "k") {
      this.runScroll = Math.max(0, this.runScroll - 1);
      return true;
    }
    if (matchesKey(data, "down") || data === "j") {
      this.runScroll = Math.min(this.lastRunMaxScroll, this.runScroll + 1);
      return true;
    }
    if (!this.input.activeRun) return false;
    const action = resolveRunTabAction(data, this.input.activeRun);
    if (!action) return false;
    this.finish(action);
    return false;
  }

  private moveCatalogCursor(delta: number): void {
    if (this.rows.length === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + this.rows.length) % this.rows.length;
    this.refreshSelectedPreview();
  }

  private handleCatalogTabKey(data: string): boolean {
    if (matchesKey(data, "up") || data === "k") { this.moveCatalogCursor(-1); return true; }
    if (matchesKey(data, "down") || data === "j") { this.moveCatalogCursor(1); return true; }
    if (matchesKey(data, "pageUp") || data === "[") {
      this.previewScroll = Math.max(0, this.previewScroll - 4);
      return true;
    }
    if (matchesKey(data, "pageDown") || data === "]") {
      this.previewScroll = Math.min(this.lastPreviewMaxScroll, this.previewScroll + 4);
      return true;
    }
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

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, "escape") || data === "q") {
      this.finish({ kind: "close" });
      return;
    }
    if (matchesKey(data, "tab")) {
      this.tab = this.tab === "run" ? "catalog" : "run";
      this.tui.requestRender();
      return;
    }
    if (data === "1") { this.tab = "run"; this.tui.requestRender(); return; }
    if (data === "2") { this.tab = "catalog"; this.tui.requestRender(); return; }
    const shouldRender = this.tab === "run" ? this.handleRunTabKey(data) : this.handleCatalogTabKey(data);
    if (shouldRender && !this.closed) this.tui.requestRender();
  }

  private frameRow(content: string, innerWidth: number, borderless: boolean): string {
    const clipped = truncateAnsiToWidth(content, innerWidth);
    const pad = " ".repeat(Math.max(0, innerWidth - measureVisibleWidth(clipped)));
    if (borderless) return `${clipped}${pad}`;
    const bar = this.theme.fg("borderMuted", "│");
    return `${bar}${clipped}${pad}${bar}`;
  }

  private renderBodyLines(innerWidth: number, bodyHeight: number): string[] {
    if (this.tab === "run") {
      const all = renderWorkflowRunTabLines(this.input.activeRun, innerWidth, this.theme);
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
    });
    const rule = this.theme.fg("borderMuted", "─".repeat(innerWidth));
    const previewBudget = Math.max(1, bodyHeight - listLines.length - 1);
    const preview = renderWorkflowPreviewLines({
      previewText: this.previewText,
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

  invalidate(): void {}

  render(width: number): string[] {
    const outerWidth = Math.max(1, Math.floor(width));
    const borderless = outerWidth < 10;
    const innerWidth = Math.max(1, outerWidth - (borderless ? 0 : 2));
    const frame = (line: string) => this.frameRow(line, innerWidth, borderless);
    const rows = this.tui.terminal?.rows ?? process.stdout.rows ?? 30;
    const dialogHeight = Math.min(Math.max(14, Math.floor(rows * 0.78)), 28, Math.max(8, rows - 2));
    const bodyHeight = Math.max(4, dialogHeight - 6);

    const header = frame(
      renderWorkflowPanelHeader({
        tab: this.tab,
        hasActiveRun: Boolean(this.input.activeRun),
        catalogCount: this.input.catalog.length,
        width: innerWidth,
        theme: this.theme,
      }),
    );
    const body = this.renderBodyLines(innerWidth, bodyHeight).map(frame);
    const footer = frame(
      renderWorkflowPanelFooter({
        tab: this.tab,
        activeRun: this.input.activeRun,
        selectedRow: this.selectedRow(),
        previewMode: this.previewMode,
        innerWidth,
        theme: this.theme,
      }),
    );
    const line = "─".repeat(innerWidth);
    const border = (l: string, r: string) =>
      borderless ? this.theme.fg("borderMuted", line) : this.theme.fg("borderMuted", `${l}${line}${r}`);
    const rule = border("├", "┤");
    return [border("╭", "╮"), header, rule, ...body, rule, footer, border("╰", "╯")];
  }
}

export async function openWorkflowDashboardOverlay(
  ctx: ExtensionContext,
  input: WorkflowPanelInput,
): Promise<WorkflowPanelAction | null> {
  if (!isInteractiveTuiMode(ctx) || ctx.signal?.aborted) return null;
  const ui = ctx.ui as UiWithCustomOverlay;
  if (typeof ui.custom !== "function") return null;
  const mergedInput: WorkflowPanelInput = { ...input, signal: input.signal ?? ctx.signal };
  return await ui.custom<WorkflowPanelAction>(
    (tui, theme, _kb, done) => new WorkflowDashboardOverlay(tui, theme, mergedInput, done),
    { overlay: true, overlayOptions: resolveDashboardOverlayOptions },
  );
}
