import { matchesKey } from "@earendil-works/pi-tui";
import type { SessionListItem } from "./service.js";
import type { AttachedSessionRef, SessionDiscoverScope } from "./types.js";

export type SessionRefPanelOutcome =
  | { readonly kind: "cancel" }
  | {
      readonly kind: "apply";
      readonly selectedKeys: readonly string[];
      readonly itemsByKey: ReadonlyMap<string, SessionListItem>;
    };

export interface SessionRefPanelSnapshot {
  readonly scope: SessionDiscoverScope;
  readonly query: string;
  readonly currentCount: number;
  readonly allCount: number | null;
  readonly loadingAll: boolean;
  readonly loadError?: string;
  readonly filtered: readonly SessionListItem[];
  readonly selectedIndex: number;
  readonly attachedKeys: ReadonlySet<string>;
  readonly dirty: boolean;
}

function matchesFilter(item: SessionListItem, needle: string): boolean {
  if (!needle) return true;
  if (item.title.toLowerCase().includes(needle)) return true;
  if (item.id.toLowerCase().includes(needle)) return true;
  if (item.cwd.toLowerCase().includes(needle)) return true;
  if (item.filesTouched.some((f) => f.toLowerCase().includes(needle))) return true;
  if (item.recentTopics.some((t) => t.toLowerCase().includes(needle))) return true;
  return false;
}

function isPrintableInput(data: string): boolean {
  if (!data || data.startsWith("\x1b")) return false;
  for (let i = 0; i < data.length; i += 1) {
    const code = data.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function resolveArrowNavIndex(data: string, current: number, total: number, pageStep: number): number | undefined {
  if (total <= 0) return undefined;
  if (matchesKey(data, "up")) return (current - 1 + total) % total;
  if (matchesKey(data, "down")) return (current + 1) % total;
  if (matchesKey(data, "pageUp")) return Math.max(0, current - pageStep);
  if (matchesKey(data, "pageDown")) return Math.min(total - 1, current + pageStep);
  if (matchesKey(data, "home")) return 0;
  if (matchesKey(data, "end")) return total - 1;
  return undefined;
}

export class SessionRefPanelState {
  private scope: SessionDiscoverScope = "current";
  private query = "";
  private currentItems: readonly SessionListItem[];
  private allItems: readonly SessionListItem[] | null = null;
  private loadingAll = false;
  private loadError: string | undefined;
  private selectedIndex = 0;
  private listViewportRows = 8;
  private readonly attachedKeys: Set<string>;
  private readonly itemsByKey = new Map<string, SessionListItem>();
  private dirty = false;

  constructor(params: {
    currentItems: readonly SessionListItem[];
    attachedRefs: readonly AttachedSessionRef[];
    allItems?: readonly SessionListItem[];
  }) {
    this.currentItems = params.currentItems;
    this.attachedKeys = new Set(params.attachedRefs.map((r) => r.refKey));
    for (const item of params.currentItems) this.itemsByKey.set(item.refKey, item);
    if (params.allItems) {
      this.allItems = params.allItems;
      for (const item of params.allItems) this.itemsByKey.set(item.refKey, item);
    }
  }

  get snapshot(): SessionRefPanelSnapshot {
    const filtered = this.getFilteredItems();
    const boundedIndex = filtered.length === 0 ? 0 : Math.max(0, Math.min(filtered.length - 1, this.selectedIndex));
    this.selectedIndex = boundedIndex;
    return {
      scope: this.scope,
      query: this.query,
      currentCount: this.currentItems.length,
      allCount: this.allItems ? this.allItems.length : null,
      loadingAll: this.loadingAll,
      ...(this.loadError ? { loadError: this.loadError } : {}),
      filtered,
      selectedIndex: boundedIndex,
      attachedKeys: this.attachedKeys,
      dirty: this.dirty,
    };
  }

  setListViewportRows(rows: number): void {
    this.listViewportRows = Math.max(1, Math.floor(rows));
  }

  markLoadingAll(): void {
    this.loadingAll = true;
    this.loadError = undefined;
  }

  setAllItems(items: readonly SessionListItem[]): void {
    this.allItems = items;
    this.loadingAll = false;
    this.loadError = undefined;
    for (const item of items) this.itemsByKey.set(item.refKey, item);
    this.clampSelection();
  }

  setAllLoadError(message: string): void {
    this.loadingAll = false;
    this.loadError = message;
  }

  switchScope(next: SessionDiscoverScope): { changed: boolean; needsAllLoad: boolean } {
    if (this.scope === next) {
      return { changed: false, needsAllLoad: next === "all" && this.allItems === null && !this.loadingAll };
    }
    this.scope = next;
    this.selectedIndex = 0;
    this.clampSelection();
    return { changed: true, needsAllLoad: next === "all" && this.allItems === null && !this.loadingAll };
  }

  hoverRowAt(index: number): boolean {
    const filtered = this.getFilteredItems();
    if (index < 0 || index >= filtered.length || index === this.selectedIndex) return false;
    this.selectedIndex = index;
    return true;
  }

  scrollByDelta(delta: number): boolean {
    const filtered = this.getFilteredItems();
    if (filtered.length === 0 || delta === 0) return false;
    const next = Math.max(0, Math.min(filtered.length - 1, this.selectedIndex + (delta > 0 ? 1 : -1)));
    if (next === this.selectedIndex) return false;
    this.selectedIndex = next;
    return true;
  }

  activateRowAt(index: number): SessionRefPanelOutcome | undefined {
    const target = this.getFilteredItems()[index];
    if (!target) return undefined;
    this.selectedIndex = index;
    this.toggleKey(target.refKey);
    return this.buildApplyOutcome();
  }

  private handleScopeShortcut(data: string): { handled: boolean; needsAllLoad?: boolean } {
    const isTab = matchesKey(data, "tab") || matchesKey(data, "shift+tab");
    const isEmptyLR = this.query.length === 0 && (matchesKey(data, "left") || matchesKey(data, "right"));
    if (!isTab && !isEmptyLR) return { handled: false };
    const next: SessionDiscoverScope = this.scope === "current" ? "all" : "current";
    return { handled: true, needsAllLoad: this.switchScope(next).needsAllLoad };
  }

  private handleQueryEdit(data: string): void {
    if (matchesKey(data, "ctrl+u")) {
      this.query = "";
      this.selectedIndex = 0;
      return;
    }
    if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
      if (this.query.length > 0) {
        this.query = this.query.slice(0, -1);
        this.selectedIndex = 0;
      }
      return;
    }
    if (isPrintableInput(data)) {
      this.query += data;
      this.selectedIndex = 0;
    }
  }

  handleInput(data: string): { outcome?: SessionRefPanelOutcome; needsAllLoad?: boolean } {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return { outcome: { kind: "cancel" } };

    const scopeRes = this.handleScopeShortcut(data);
    if (scopeRes.handled) return { needsAllLoad: scopeRes.needsAllLoad };

    const filtered = this.getFilteredItems();
    const navNext = resolveArrowNavIndex(data, this.selectedIndex, filtered.length, this.listViewportRows);
    if (navNext !== undefined) {
      this.selectedIndex = navNext;
      return {};
    }

    if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
      if (!this.dirty && filtered[this.selectedIndex]) this.toggleKey(filtered[this.selectedIndex]!.refKey);
      return { outcome: this.buildApplyOutcome() };
    }

    if (data === " " && this.query.length === 0) {
      if (filtered[this.selectedIndex]) this.toggleKey(filtered[this.selectedIndex]!.refKey);
      return {};
    }

    this.handleQueryEdit(data);
    return {};
  }

  private toggleKey(refKey: string): void {
    if (this.attachedKeys.has(refKey)) this.attachedKeys.delete(refKey);
    else this.attachedKeys.add(refKey);
    this.dirty = true;
  }

  private buildApplyOutcome(): SessionRefPanelOutcome {
    return {
      kind: "apply",
      selectedKeys: Array.from(this.attachedKeys),
      itemsByKey: new Map(this.itemsByKey),
    };
  }

  private getFilteredItems(): readonly SessionListItem[] {
    if (this.scope === "all" && this.allItems === null) return [];
    const base = this.scope === "current" ? this.currentItems : this.allItems!;
    const needle = this.query.trim().toLowerCase();
    return needle ? base.filter((item) => matchesFilter(item, needle)) : base;
  }

  private clampSelection(): void {
    const filtered = this.getFilteredItems();
    if (filtered.length === 0) this.selectedIndex = 0;
    else if (this.selectedIndex >= filtered.length) this.selectedIndex = filtered.length - 1;
  }
}
