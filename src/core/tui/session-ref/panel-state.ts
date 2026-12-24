import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { matchesSessionSearchTokens, tokenizeSessionSearchQuery } from "./mention.js";
import type { SessionListItem } from "./service.js";
import type { AttachedSessionRef } from "./types.js";

export type SessionRefPanelTab = "current" | "all" | "attached";

const TAB_ORDER: readonly SessionRefPanelTab[] = ["current", "all", "attached"];

export type SessionRefPanelOutcome = {
  readonly kind: "close";
  readonly selectedKeys: readonly string[];
  readonly itemsByKey: ReadonlyMap<string, SessionListItem>;
};

export interface SessionRefToggleEvent {
  readonly refKey: string;
  readonly nextAttached: boolean;
  readonly item: SessionListItem;
}

export interface SessionRefPanelInputResult {
  readonly outcome?: SessionRefPanelOutcome;
  readonly needsAllLoad?: boolean;
  readonly toggled?: SessionRefToggleEvent;
  readonly clearedAll?: boolean;
  readonly previewItem?: SessionListItem;
}

export interface SessionRefPanelSnapshot {
  readonly tab: SessionRefPanelTab;
  readonly query: string;
  readonly currentCount: number;
  readonly allCount: number | null;
  readonly attachedCount: number;
  readonly loadingCurrent: boolean;
  readonly loadingAll: boolean;
  readonly loadError?: string;
  readonly statusMessage?: string;
  readonly filtered: readonly SessionListItem[];
  readonly selectedIndex: number;
  readonly attachedKeys: ReadonlySet<string>;
  readonly pinnedKeys: ReadonlySet<string>;
  readonly previewOpen: boolean;
  readonly previewLines?: readonly string[];
  readonly previewError?: string;
}

function extractPickerInsertText(data: string): string | null {
  const hasPasteMarker = data.includes("\x1b[200~") || data.includes("\x1b[201~");
  if (!hasPasteMarker && data.startsWith("\x1b")) return null;
  const cleaned = sanitizeTerminalInlineText(data, {
    newlineReplacement: " ",
    tabReplacement: "",
    collapseWhitespace: false,
    trim: false,
  });
  return cleaned.length > 0 ? cleaned : null;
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

function synthesizeAttachedItem(ref: AttachedSessionRef, unavailable: boolean): SessionListItem {
  const safeTitle = sanitizeTerminalInlineText(ref.title) || sanitizeTerminalInlineText(ref.id).slice(0, 8) || "session";
  return {
    refKey: ref.refKey,
    source: ref.source,
    id: ref.id,
    locator: ref.locator,
    cwd: ref.cwd,
    title: unavailable ? `[unavailable] ${safeTitle}` : safeTitle,
    createdAtMs: ref.attachedAtMs,
    updatedAtMs: ref.attachedAtMs,
    sourceMtimeMs: 0,
    sourceSizeBytes: 0,
    turnCount: 0,
    messageCount: 0,
    filesTouched: [],
    recentTopics: unavailable ? ["Source file missing or corrupted — press Enter to detach"] : [],
    isCurrentProject: false,
  };
}

export class SessionRefPanelState {
  private tab: SessionRefPanelTab;
  private query: string;
  private currentItems: readonly SessionListItem[];
  private allItems: readonly SessionListItem[] | null = null;
  private loadingCurrent: boolean;
  private loadingAll = false;
  private loadError: string | undefined;
  private statusMessage: string | undefined;
  private selectedIndex = 0;
  private listViewportRows = 8;
  private previewOpen = false;
  private readonly outlineCache = new Map<string, { readonly lines?: readonly string[]; readonly error?: string }>();
  private readonly attachedKeys: Set<string>;
  private readonly pinnedKeys: Set<string>;
  private readonly pinnedOrder: string[];
  private readonly brokenKeys: Set<string>;
  private readonly fallbackAttachedByKey = new Map<string, SessionListItem>();
  private readonly itemsByKey = new Map<string, SessionListItem>();

  constructor(params: {
    currentItems: readonly SessionListItem[];
    attachedRefs: readonly AttachedSessionRef[];
    allItems?: readonly SessionListItem[];
    brokenKeys?: ReadonlySet<string>;
    initialQuery?: string;
    initialTab?: SessionRefPanelTab;
    loadingCurrent?: boolean;
  }) {
    this.tab = params.initialTab ?? "current";
    this.query = params.initialQuery?.trim() ?? "";
    this.loadingCurrent = Boolean(params.loadingCurrent);
    this.brokenKeys = new Set(params.brokenKeys ?? []);
    this.attachedKeys = new Set(params.attachedRefs.map((r) => r.refKey));
    this.pinnedKeys = new Set(params.attachedRefs.map((r) => r.refKey));
    this.pinnedOrder = params.attachedRefs.map((r) => r.refKey);
    for (const ref of params.attachedRefs) {
      const synth = synthesizeAttachedItem(ref, this.brokenKeys.has(ref.refKey));
      this.fallbackAttachedByKey.set(ref.refKey, synth);
      this.itemsByKey.set(ref.refKey, synth);
    }
    this.currentItems = params.currentItems;
    this.ingestItems(params.currentItems);
    if (params.allItems) {
      this.allItems = params.allItems;
      this.ingestItems(params.allItems);
    }
  }

  private ingestItems(items: readonly SessionListItem[]): void {
    for (const item of items) {
      if (this.brokenKeys.has(item.refKey)) continue;
      this.itemsByKey.set(item.refKey, item);
    }
  }

  private resolveAttachedList(): SessionListItem[] {
    const orderedKeys: string[] = [];
    const seen = new Set<string>();
    for (const key of this.pinnedOrder) {
      if (!seen.has(key)) {
        seen.add(key);
        orderedKeys.push(key);
      }
    }
    for (const key of this.attachedKeys) {
      if (!seen.has(key)) {
        seen.add(key);
        orderedKeys.push(key);
      }
    }
    const out: SessionListItem[] = [];
    for (const key of orderedKeys) {
      const item = this.itemsByKey.get(key) ?? this.fallbackAttachedByKey.get(key);
      if (item) out.push(item);
    }
    return out;
  }

  private buildTabBaseItems(): readonly SessionListItem[] {
    if (this.tab === "attached") return this.resolveAttachedList();
    if (this.tab === "all" && this.allItems === null) return [];
    const rawList = this.tab === "current" ? this.currentItems : this.allItems!;
    if (this.pinnedOrder.length === 0) return rawList;

    const pinned: SessionListItem[] = [];
    const seen = new Set<string>();
    for (const key of this.pinnedOrder) {
      const item = this.itemsByKey.get(key) ?? this.fallbackAttachedByKey.get(key);
      if (!item || seen.has(key)) continue;
      seen.add(key);
      pinned.push(item);
    }
    const rest = rawList.filter((item) => !seen.has(item.refKey));
    return [...pinned, ...rest];
  }

  private getFilteredItems(): readonly SessionListItem[] {
    const base = this.buildTabBaseItems();
    const tokens = tokenizeSessionSearchQuery(this.query);
    return tokens.length > 0 ? base.filter((item) => matchesSessionSearchTokens(item, tokens)) : base;
  }

  get snapshot(): SessionRefPanelSnapshot {
    const filtered = this.getFilteredItems();
    const boundedIndex = filtered.length === 0 ? 0 : Math.max(0, Math.min(filtered.length - 1, this.selectedIndex));
    this.selectedIndex = boundedIndex;
    const focused = filtered[boundedIndex];
    const cachedPreview = focused ? this.outlineCache.get(focused.refKey) : undefined;
    return {
      tab: this.tab,
      query: this.query,
      currentCount: this.currentItems.length,
      allCount: this.allItems ? this.allItems.length : null,
      attachedCount: this.attachedKeys.size,
      loadingCurrent: this.loadingCurrent,
      loadingAll: this.loadingAll,
      ...(this.loadError ? { loadError: this.loadError } : {}),
      ...(this.statusMessage ? { statusMessage: this.statusMessage } : {}),
      filtered,
      selectedIndex: boundedIndex,
      attachedKeys: this.attachedKeys,
      pinnedKeys: this.pinnedKeys,
      previewOpen: this.previewOpen,
      ...(cachedPreview?.lines ? { previewLines: cachedPreview.lines } : {}),
      ...(cachedPreview?.error ? { previewError: cachedPreview.error } : {}),
    };
  }

  setListViewportRows(rows: number): void {
    this.listViewportRows = Math.max(1, Math.floor(rows));
  }

  setCurrentItems(items: readonly SessionListItem[]): void {
    const prevKey = this.getSelectedItem()?.refKey;
    this.currentItems = items;
    this.loadingCurrent = false;
    this.loadError = undefined;
    this.ingestItems(items);
    this.restoreSelectionByKey(prevKey);
  }

  setCurrentLoadError(message: string): void {
    this.loadingCurrent = false;
    this.loadError = message;
  }

  markLoadingAll(): void {
    this.loadingAll = true;
    this.loadError = undefined;
  }

  setAllItems(items: readonly SessionListItem[]): void {
    const prevKey = this.getSelectedItem()?.refKey;
    this.allItems = items;
    this.loadingAll = false;
    this.loadError = undefined;
    this.ingestItems(items);
    this.restoreSelectionByKey(prevKey);
  }

  setAllLoadError(message: string): void {
    this.loadingAll = false;
    this.loadError = message;
  }

  setStatusMessage(message: string | undefined): void {
    this.statusMessage = message ? sanitizeTerminalInlineText(message) : undefined;
  }

  setOutlinePreview(refKey: string, result: { readonly ok: true; readonly lines: readonly string[] } | { readonly ok: false; readonly error: string }): void {
    this.outlineCache.set(refKey, result.ok ? { lines: result.lines } : { error: sanitizeTerminalInlineText(result.error) });
  }

  hasOutlinePreview(refKey: string): boolean {
    return this.outlineCache.has(refKey);
  }

  getSelectedItem(): SessionListItem | undefined {
    const filtered = this.getFilteredItems();
    return filtered[this.selectedIndex];
  }

  revertToggle(refKey: string, wasAttached: boolean): void {
    if (wasAttached) this.attachedKeys.add(refKey);
    else this.attachedKeys.delete(refKey);
  }

  switchTab(next: SessionRefPanelTab): { changed: boolean; needsAllLoad: boolean } {
    if (this.tab === next) {
      return { changed: false, needsAllLoad: next === "all" && this.allItems === null && !this.loadingAll };
    }
    this.tab = next;
    this.selectedIndex = 0;
    this.statusMessage = undefined;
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

  toggleRowAt(index: number): SessionRefToggleEvent | undefined {
    const target = this.getFilteredItems()[index];
    if (!target) return undefined;
    this.selectedIndex = index;
    this.statusMessage = undefined;
    const nextAttached = !this.attachedKeys.has(target.refKey);
    if (nextAttached) {
      this.attachedKeys.add(target.refKey);
      this.itemsByKey.set(target.refKey, target);
    } else {
      this.attachedKeys.delete(target.refKey);
    }
    return { refKey: target.refKey, nextAttached, item: target };
  }

  clearAllAttached(): boolean {
    if (this.attachedKeys.size === 0) return false;
    this.attachedKeys.clear();
    this.statusMessage = "Cleared all session references.";
    return true;
  }

  buildCloseOutcome(): SessionRefPanelOutcome {
    return {
      kind: "close",
      selectedKeys: Array.from(this.attachedKeys),
      itemsByKey: new Map(this.itemsByKey),
    };
  }

  private stepTab(delta: -1 | 1): { needsAllLoad: boolean } {
    const idx = TAB_ORDER.indexOf(this.tab);
    const next = TAB_ORDER[(idx + delta + TAB_ORDER.length) % TAB_ORDER.length]!;
    return { needsAllLoad: this.switchTab(next).needsAllLoad };
  }

  private handleTabShortcut(data: string): { handled: boolean; needsAllLoad?: boolean } {
    if (matchesKey(data, "tab")) return { handled: true, ...this.stepTab(1) };
    if (matchesKey(data, "shift+tab")) return { handled: true, ...this.stepTab(-1) };
    if (this.query.length === 0 && matchesKey(data, "right")) return { handled: true, ...this.stepTab(1) };
    if (this.query.length === 0 && matchesKey(data, "left")) return { handled: true, ...this.stepTab(-1) };
    return { handled: false };
  }

  private handleQueryEdit(data: string): void {
    if (matchesKey(data, "ctrl+u")) {
      this.query = "";
      this.selectedIndex = 0;
      return;
    }
    if (matchesKey(data, "ctrl+w")) {
      if (this.query.length > 0) {
        this.query = this.query.trim() === "" ? "" : this.query.replace(/\s*\S+\s*$/, "");
        this.selectedIndex = 0;
      }
      return;
    }
    if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
      if (this.query.length > 0) {
        this.query = Array.from(this.query).slice(0, -1).join("");
        this.selectedIndex = 0;
      }
      return;
    }
    const inserted = extractPickerInsertText(data);
    if (inserted) {
      this.query += inserted;
      this.selectedIndex = 0;
    }
  }

  private previewFocusResult(): SessionRefPanelInputResult {
    if (!this.previewOpen) return {};
    const focused = this.getSelectedItem();
    return focused ? { previewItem: focused } : {};
  }

  private handleEscapeKey(): SessionRefPanelInputResult {
    if (this.previewOpen) {
      this.previewOpen = false;
      return {};
    }
    if (this.query.length > 0) {
      this.query = "";
      this.selectedIndex = 0;
      return {};
    }
    return { outcome: this.buildCloseOutcome() };
  }

  private isToggleKey(data: string): boolean {
    return matchesKey(data, "enter") || data === "\r" || data === "\n" || (data === " " && this.query.length === 0);
  }

  handleInput(data: string): SessionRefPanelInputResult {
    if (matchesKey(data, "ctrl+c")) return { outcome: this.buildCloseOutcome() };
    if (matchesKey(data, "escape")) return this.handleEscapeKey();
    if (matchesKey(data, "ctrl+x")) return this.clearAllAttached() ? { clearedAll: true } : {};
    if (matchesKey(data, "ctrl+p")) {
      this.previewOpen = !this.previewOpen;
      return this.previewFocusResult();
    }

    const tabRes = this.handleTabShortcut(data);
    if (tabRes.handled) return { needsAllLoad: tabRes.needsAllLoad, ...this.previewFocusResult() };

    const navNext = resolveArrowNavIndex(data, this.selectedIndex, this.getFilteredItems().length, this.listViewportRows);
    if (navNext !== undefined) {
      this.selectedIndex = navNext;
      return this.previewFocusResult();
    }

    if (this.isToggleKey(data)) {
      const toggled = this.toggleRowAt(this.selectedIndex);
      return toggled ? { toggled } : {};
    }

    this.handleQueryEdit(data);
    return this.previewFocusResult();
  }

  private restoreSelectionByKey(prevKey: string | undefined): void {
    const filtered = this.getFilteredItems();
    if (filtered.length === 0) {
      this.selectedIndex = 0;
      return;
    }
    if (prevKey) {
      const hit = filtered.findIndex((i) => i.refKey === prevKey);
      if (hit >= 0) {
        this.selectedIndex = hit;
        return;
      }
    }
    this.clampSelection();
  }

  private clampSelection(): void {
    const filtered = this.getFilteredItems();
    if (filtered.length === 0) this.selectedIndex = 0;
    else if (this.selectedIndex >= filtered.length) this.selectedIndex = filtered.length - 1;
  }
}
