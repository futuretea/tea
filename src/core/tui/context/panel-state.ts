import { matchesKey } from "@earendil-works/pi-tui";
import type { ContextPanelTab } from "../../config/display-config.js";
import {
  type MouseHitBox,
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolveListNavigationIndex,
} from "../action-hint.js";
import type { ContextViewerCategory, ContextViewerItem, ContextViewerSnapshot } from "./snapshot.js";

export type ContextViewerTab = ContextPanelTab;
export type ContextViewerView = "overview" | "category" | "detail";
export type ContextSortMode = "tokens" | "order";
export type ContextViewerAction = { readonly kind: "close" };

export interface ContextViewerHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
  readonly tabHits?: readonly MouseHitBox<ContextViewerTab>[];
}

export interface ContextViewerRenderOptions {
  readonly terminalRows?: number;
  readonly onHitMap?: (map: ContextViewerHitMap) => void;
}

export interface ContextViewerStateSnapshot {
  readonly tab: ContextViewerTab;
  readonly hoveredTab: ContextViewerTab | null;
  readonly view: ContextViewerView;
  readonly sortMode: ContextSortMode;
  readonly categoryIndex: number;
  readonly itemIndex: number;
  readonly detailScroll: number;
  readonly usageSourceIndex: number;
  readonly expandedSourceIds: ReadonlySet<string>;
  readonly selectedCategory: ContextViewerCategory | undefined;
  readonly sortedItems: readonly ContextViewerItem[];
  readonly selectedItem: ContextViewerItem | undefined;
  readonly data: ContextViewerSnapshot;
}

export class ContextViewerPanelState {
  private readonly data: ContextViewerSnapshot;
  private tab: ContextViewerTab;
  private hoveredTab: ContextViewerTab | null = null;
  private view: ContextViewerView = "overview";
  private sortMode: ContextSortMode = "tokens";
  private categoryIndex = 0;
  private itemIndex = 0;
  private usageSourceIndex = 0;
  private readonly expandedSourceIds = new Set<string>();
  private overviewWindowStart: number | undefined = undefined;
  private itemWindowStart: number | undefined = undefined;
  private usageWindowStart: number | undefined = undefined;
  private listViewportRows = 10;
  private detailScroll = 0;
  private detailMaxScroll = 0;
  private detailViewportRows = 14;
  private detailCache: { itemId: string; bodyWidth: number; theme: unknown; lines: string[] } | null = null;

  constructor(data: ContextViewerSnapshot, initialTab: ContextViewerTab = "context") {
    this.data = data;
    this.tab = initialTab;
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

  getUsageWindowStart(): number | undefined {
    return this.usageWindowStart;
  }

  setUsageWindowStart(start: number): void {
    this.usageWindowStart = start;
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

  setTab(next: ContextViewerTab): boolean {
    if (this.tab === next && (next !== "context" || this.view === "overview")) return false;
    this.tab = next;
    this.hoveredTab = null;
    if (next === "context") this.view = "overview";
    return true;
  }

  toggleTab(): boolean {
    return this.setTab(this.tab === "context" ? "usage" : "context");
  }

  toggleUsageSourceAt(index: number): boolean {
    const sources = this.data.sessionUsage?.sources ?? [];
    const src = sources[index];
    if (!src) return false;
    this.usageSourceIndex = index;
    const hasExpandableDetails = src.details.length > 1 || (src.details.length === 1 && src.details[0]!.label !== src.label);
    if (!hasExpandableDetails) return false;
    if (this.expandedSourceIds.has(src.id)) this.expandedSourceIds.delete(src.id);
    else this.expandedSourceIds.add(src.id);
    return true;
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
      tab: this.tab,
      hoveredTab: this.hoveredTab,
      view: this.view,
      sortMode: this.sortMode,
      categoryIndex: this.categoryIndex,
      itemIndex: this.itemIndex,
      detailScroll: this.detailScroll,
      usageSourceIndex: this.usageSourceIndex,
      expandedSourceIds: this.expandedSourceIds,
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
    if (this.tab === "usage") {
      const total = this.data.sessionUsage?.sources.length ?? 0;
      if (total === 0) return false;
      const next = Math.max(0, Math.min(total - 1, this.usageSourceIndex + step));
      if (next === this.usageSourceIndex) return false;
      this.usageSourceIndex = next;
      return true;
    }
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
    if (this.tab === "usage") {
      const total = this.data.sessionUsage?.sources.length ?? 0;
      if (idx === this.usageSourceIndex || idx < 0 || idx >= total) return false;
      this.usageSourceIndex = idx;
      return true;
    }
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

  private handleMouseHover(
    tabHit: ContextViewerTab | undefined,
    rowY: number,
    hitMap: ContextViewerHitMap,
  ): { readonly result?: TuiMouseResultLike; readonly render?: boolean } {
    if (tabHit !== undefined) {
      const changed = this.hoveredTab !== tabHit;
      this.hoveredTab = tabHit;
      return { result: { handled: true, render: changed }, render: changed };
    }
    const clearedTab = this.hoveredTab !== null;
    this.hoveredTab = null;
    const idx = this.tab === "context" && this.view === "detail" ? undefined : hitMap.rowMap.get(rowY);
    if (idx === undefined) {
      return clearedTab ? { result: { handled: true, render: true }, render: true } : {};
    }
    const moved = this.hoverRowAt(idx);
    const needsRender = moved || clearedTab;
    return { result: { handled: true, render: needsRender }, render: needsRender };
  }

  private handleMouseClick(
    tabHit: ContextViewerTab | undefined,
    rowY: number,
    hitMap: ContextViewerHitMap,
  ): { readonly result?: TuiMouseResultLike; readonly render?: boolean } {
    if (tabHit !== undefined) {
      return { result: { handled: true }, render: this.setTab(tabHit) };
    }
    if (this.tab === "context" && this.view === "detail") return {};
    const idx = hitMap.rowMap.get(rowY);
    if (idx === undefined) return {};
    if (this.tab === "usage") {
      const prevIdx = this.usageSourceIndex;
      const toggled = this.toggleUsageSourceAt(idx);
      return { result: { handled: true }, render: toggled || idx !== prevIdx };
    }
    const opened = this.view === "overview" ? this.openCategoryAt(idx) : this.openItemAt(idx);
    return { result: { handled: true, render: opened }, render: opened };
  }

  handleMouse(
    event: TuiMouseEventLike,
    hitMap: ContextViewerHitMap | null,
  ): { readonly result?: TuiMouseResultLike; readonly render?: boolean } {
    if (event.type === "wheel" && event.wheelDelta) {
      return { result: { handled: true }, render: this.scrollByDelta(event.wheelDelta) };
    }
    if (!hitMap || typeof event.y !== "number") return {};
    const tabHit = hitMap.tabHits ? findMouseHit(hitMap.tabHits, event.x, event.y) : undefined;
    if (isPointerHoverOrPress(event)) return this.handleMouseHover(tabHit, event.y, hitMap);
    if (isLeftClick(event)) return this.handleMouseClick(tabHit, event.y, hitMap);
    return {};
  }

  handleInput(data: string): ContextViewerAction | null {
    if (matchesKey(data, "ctrl+c") || data === "q") return { kind: "close" };
    if (this.tab === "usage") return this.handleUsageInput(data);
    if (this.view === "detail") return this.handleDetailInput(data);
    if (this.view === "category") return this.handleCategoryInput(data);
    return this.handleOverviewInput(data);
  }

  private handleUsageInput(data: string): ContextViewerAction | null {
    if (matchesKey(data, "escape")) return { kind: "close" };
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab") || matchesKey(data, "left") || matchesKey(data, "right")) {
      this.toggleTab();
      return null;
    }
    const sources = this.data.sessionUsage?.sources ?? [];
    const nav = resolveListNavigationIndex(data, this.usageSourceIndex, sources.length, Math.max(1, this.listViewportRows - 1));
    if (nav !== undefined) {
      this.usageSourceIndex = nav;
      return null;
    }
    if (matchesKey(data, "enter") || data === " ") {
      this.toggleUsageSourceAt(this.usageSourceIndex);
    }
    return null;
  }

  private handleOverviewInput(data: string): ContextViewerAction | null {
    if (matchesKey(data, "escape")) return { kind: "close" };
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.toggleTab();
      return null;
    }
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
