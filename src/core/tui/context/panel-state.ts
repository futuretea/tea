import { matchesKey } from "@earendil-works/pi-tui";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolveListNavigationIndex,
} from "../action-hint.js";
import type { ContextViewerCategory, ContextViewerItem, ContextViewerSnapshot } from "./snapshot.js";

export type ContextViewerView = "overview" | "category" | "detail";
export type ContextSortMode = "tokens" | "order";
export type ContextViewerAction = { readonly kind: "close" };

export interface ContextViewerHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface ContextViewerStateSnapshot {
  readonly view: ContextViewerView;
  readonly sortMode: ContextSortMode;
  readonly categoryIndex: number;
  readonly itemIndex: number;
  readonly detailScroll: number;
  readonly selectedCategory: ContextViewerCategory | undefined;
  readonly sortedItems: readonly ContextViewerItem[];
  readonly selectedItem: ContextViewerItem | undefined;
  readonly data: ContextViewerSnapshot;
}

export class ContextViewerPanelState {
  private readonly data: ContextViewerSnapshot;
  private view: ContextViewerView = "overview";
  private sortMode: ContextSortMode = "tokens";
  private categoryIndex = 0;
  private itemIndex = 0;
  private overviewWindowStart: number | undefined = undefined;
  private itemWindowStart: number | undefined = undefined;
  private listViewportRows = 10;
  private detailScroll = 0;
  private detailMaxScroll = 0;
  private detailViewportRows = 14;
  private detailCache: { itemId: string; bodyWidth: number; theme: unknown; lines: string[] } | null = null;

  constructor(data: ContextViewerSnapshot) {
    this.data = data;
  }

  getOverviewWindowStart(): number | undefined {
    return this.overviewWindowStart;
  }

  setOverviewWindowStart(start: number): void {
    this.overviewWindowStart = start;
  }

  getItemWindowStart(): number | undefined {
    return this.itemWindowStart;
  }

  setItemWindowStart(start: number): void {
    this.itemWindowStart = start;
  }

  setListViewportRows(rows: number): void {
    if (Number.isFinite(rows) && rows > 0) this.listViewportRows = Math.floor(rows);
  }

  setDetailMaxScroll(maxScroll: number, viewportRows?: number): void {
    this.detailMaxScroll = Math.max(0, maxScroll);
    if (viewportRows !== undefined && viewportRows > 0) this.detailViewportRows = Math.floor(viewportRows);
    if (this.detailScroll > this.detailMaxScroll) this.detailScroll = this.detailMaxScroll;
  }

  getDetailBodyLines<TTheme>(
    item: ContextViewerItem,
    bodyWidth: number,
    theme: TTheme,
    build: () => string[],
  ): string[] {
    const hit = this.detailCache;
    if (hit && hit.itemId === item.id && hit.bodyWidth === bodyWidth && hit.theme === theme) {
      return hit.lines;
    }
    const lines = build();
    this.detailCache = { itemId: item.id, bodyWidth, theme, lines };
    return lines;
  }

  invalidateDetailCache(): void {
    this.detailCache = null;
  }

  private getSortedItems(category: ContextViewerCategory | undefined): readonly ContextViewerItem[] {
    if (!category) return [];
    if (this.sortMode === "order") return category.items;
    return [...category.items].sort((a, b) => b.estimatedTokens - a.estimatedTokens || a.index - b.index);
  }

  get snapshot(): ContextViewerStateSnapshot {
    const selectedCategory = this.data.categories[this.categoryIndex];
    const sortedItems = this.getSortedItems(selectedCategory);
    const selectedItem = sortedItems[this.itemIndex];
    return {
      view: this.view,
      sortMode: this.sortMode,
      categoryIndex: this.categoryIndex,
      itemIndex: this.itemIndex,
      detailScroll: this.detailScroll,
      selectedCategory,
      sortedItems,
      selectedItem,
      data: this.data,
    };
  }

  openCategoryAt(index: number): boolean {
    const cat = this.data.categories[index];
    if (!cat || cat.items.length === 0) return false;
    this.categoryIndex = index;
    this.itemIndex = 0;
    this.itemWindowStart = undefined;
    this.view = "category";
    return true;
  }

  openItemAt(index: number): boolean {
    const items = this.getSortedItems(this.data.categories[this.categoryIndex]);
    if (index < 0 || index >= items.length) return false;
    this.itemIndex = index;
    this.detailScroll = 0;
    this.detailCache = null;
    this.view = "detail";
    return true;
  }

  scrollByDelta(delta: number): boolean {
    if (delta === 0) return false;
    const step = delta > 0 ? 1 : -1;
    if (this.view === "detail") {
      const next = Math.max(0, Math.min(this.detailMaxScroll, this.detailScroll + delta));
      if (next === this.detailScroll) return false;
      this.detailScroll = next;
      return true;
    }
    if (this.view === "overview") {
      const total = this.data.categories.length;
      if (total === 0) return false;
      const next = Math.max(0, Math.min(total - 1, this.categoryIndex + step));
      if (next === this.categoryIndex) return false;
      this.categoryIndex = next;
      return true;
    }
    const total = this.getSortedItems(this.data.categories[this.categoryIndex]).length;
    if (total === 0) return false;
    const next = Math.max(0, Math.min(total - 1, this.itemIndex + step));
    if (next === this.itemIndex) return false;
    this.itemIndex = next;
    return true;
  }

  private hoverRowAt(idx: number): boolean {
    if (this.view === "overview") {
      if (idx === this.categoryIndex || idx < 0 || idx >= this.data.categories.length) return false;
      this.categoryIndex = idx;
      return true;
    }
    const total = this.getSortedItems(this.data.categories[this.categoryIndex]).length;
    if (idx === this.itemIndex || idx < 0 || idx >= total) return false;
    this.itemIndex = idx;
    return true;
  }

  handleMouse(
    event: TuiMouseEventLike,
    hitMap: ContextViewerHitMap | null,
  ): { readonly result?: TuiMouseResultLike; readonly render?: boolean } {
    if (event.type === "wheel" && event.wheelDelta) {
      return { result: { handled: true }, render: this.scrollByDelta(event.wheelDelta) };
    }
    if (this.view === "detail" || !hitMap || typeof event.y !== "number") return {};
    const idx = hitMap.rowMap.get(event.y);
    if (idx === undefined) return {};
    if (isPointerHoverOrPress(event)) {
      const moved = this.hoverRowAt(idx);
      return moved ? { result: { handled: true, render: true }, render: true } : { result: { handled: true, render: false } };
    }
    if (isLeftClick(event)) {
      const opened = this.view === "overview" ? this.openCategoryAt(idx) : this.openItemAt(idx);
      return opened ? { result: { handled: true }, render: true } : { result: { handled: true, render: false } };
    }
    return {};
  }

  handleInput(data: string): ContextViewerAction | null {
    if (matchesKey(data, "ctrl+c") || data === "q") return { kind: "close" };
    if (this.view === "detail") return this.handleDetailInput(data);
    if (this.view === "category") return this.handleCategoryInput(data);
    return this.handleOverviewInput(data);
  }

  private handleOverviewInput(data: string): ContextViewerAction | null {
    if (matchesKey(data, "escape")) return { kind: "close" };
    const total = this.data.categories.length;
    const nav = resolveListNavigationIndex(data, this.categoryIndex, total, Math.max(1, this.listViewportRows - 1));
    if (nav !== undefined) {
      this.categoryIndex = nav;
      return null;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "right")) {
      this.openCategoryAt(this.categoryIndex);
    }
    return null;
  }

  private handleCategoryInput(data: string): ContextViewerAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "b") {
      this.view = "overview";
      return null;
    }
    if (data === "o") {
      this.sortMode = this.sortMode === "tokens" ? "order" : "tokens";
      this.itemIndex = 0;
      this.itemWindowStart = undefined;
      return null;
    }
    const items = this.getSortedItems(this.data.categories[this.categoryIndex]);
    const nav = resolveListNavigationIndex(data, this.itemIndex, items.length, Math.max(1, this.listViewportRows - 1));
    if (nav !== undefined) {
      this.itemIndex = nav;
      return null;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "right")) {
      this.openItemAt(this.itemIndex);
    }
    return null;
  }

  private handleDetailInput(data: string): ContextViewerAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "b") {
      this.view = "category";
      return null;
    }
    const pageStep = Math.max(1, this.detailViewportRows - 1);
    if (matchesKey(data, "up") || data === "k") this.detailScroll = Math.max(0, this.detailScroll - 1);
    else if (matchesKey(data, "down") || data === "j") this.detailScroll = Math.min(this.detailMaxScroll, this.detailScroll + 1);
    else if (matchesKey(data, "pageUp")) this.detailScroll = Math.max(0, this.detailScroll - pageStep);
    else if (matchesKey(data, "pageDown")) this.detailScroll = Math.min(this.detailMaxScroll, this.detailScroll + pageStep);
    else if (matchesKey(data, "home") || data === "g") this.detailScroll = 0;
    else if (matchesKey(data, "end") || data === "G") this.detailScroll = this.detailMaxScroll;
    return null;
  }
}
