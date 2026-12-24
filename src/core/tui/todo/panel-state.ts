import { matchesKey } from "@earendil-works/pi-tui";
import { resolveListNavigationIndex } from "../action-hint.js";
import {
  type TodoAnalyzedTask,
  type TodoBranchState,
  type TodoGraphAnalysis,
  analyzeTodoGraph,
} from "./graph.js";

const DEFAULT_VIEWPORT_ROWS = 10;

export type TodoPanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "clear" }
  | { readonly kind: "export" };

export interface TodoPanelSnapshot {
  readonly state: TodoBranchState;
  readonly analysis: TodoGraphAnalysis;
  readonly selectedIndex: number;
  readonly selectedTask: TodoAnalyzedTask | undefined;
}

export class TodoPanelState {
  private branchState: TodoBranchState;
  private analysis: TodoGraphAnalysis;
  private selectedIndex = 0;
  private viewportRows = DEFAULT_VIEWPORT_ROWS;
  private readonly canExportTwl: boolean;

  constructor(initialState: TodoBranchState, options?: { readonly canExportTwl?: boolean }) {
    this.branchState = initialState;
    this.canExportTwl = options?.canExportTwl !== false;
    this.analysis = analyzeTodoGraph(initialState.tasks);
    this.selectedIndex = this.findInitialSelectionIndex();
  }

  get snapshot(): TodoPanelSnapshot {
    return {
      state: this.branchState,
      analysis: this.analysis,
      selectedIndex: this.selectedIndex,
      selectedTask: this.analysis.ordered[this.selectedIndex],
    };
  }

  updateState(next: TodoBranchState): void {
    const prevId = this.analysis.ordered[this.selectedIndex]?.item.id;
    this.branchState = next;
    this.analysis = analyzeTodoGraph(next.tasks);
    if (this.analysis.ordered.length === 0) {
      this.selectedIndex = 0;
      return;
    }
    if (prevId) {
      const idx = this.analysis.ordered.findIndex((e) => e.item.id === prevId);
      if (idx >= 0) {
        this.selectedIndex = idx;
        return;
      }
    }
    this.selectedIndex = Math.min(this.selectedIndex, this.analysis.ordered.length - 1);
  }

  syncViewportRows(rows: number): void {
    if (Number.isFinite(rows) && rows > 0) this.viewportRows = Math.floor(rows);
  }

  hoverRowAt(index: number): boolean {
    if (index < 0 || index >= this.analysis.ordered.length || this.selectedIndex === index) {
      return false;
    }
    this.selectedIndex = index;
    return true;
  }

  scrollByDelta(delta: number): void {
    const total = this.analysis.ordered.length;
    if (total === 0 || delta === 0) return;
    this.selectedIndex = Math.max(0, Math.min(total - 1, this.selectedIndex + (delta > 0 ? 1 : -1)));
  }

  handleInput(data: string): TodoPanelAction | undefined {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "Q") {
      return { kind: "close" };
    }
    if (data === "c" || data === "C") {
      return this.analysis.ordered.length > 0 ? { kind: "clear" } : undefined;
    }
    if (data === "e" || data === "E") {
      if (!this.canExportTwl) return undefined;
      const hasExportable = this.analysis.ordered.some((entry) => entry.item.status !== "skipped");
      return hasExportable ? { kind: "export" } : undefined;
    }
    const nextIdx = resolveListNavigationIndex(
      data,
      this.selectedIndex,
      this.analysis.ordered.length,
      Math.max(1, this.viewportRows - 1),
    );
    if (nextIdx !== undefined) {
      this.selectedIndex = nextIdx;
    }
    return undefined;
  }

  private findInitialSelectionIndex(): number {
    const activeIdx = this.analysis.ordered.findIndex((e) => e.readiness === "active");
    if (activeIdx >= 0) return activeIdx;
    const blockedIdx = this.analysis.ordered.findIndex((e) => e.readiness === "blocked");
    if (blockedIdx >= 0) return blockedIdx;
    const readyIdx = this.analysis.ordered.findIndex((e) => e.readiness === "ready");
    return readyIdx >= 0 ? readyIdx : 0;
  }
}
