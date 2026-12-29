import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { resolveListNavigationIndex } from "../action-hint.js";
import { BUILTIN_FM_STATIONS } from "./catalog.js";
import type { FmPanelTab, FmPlaybackSnapshot, FmStation } from "./types.js";

export type FmInputMode = "none" | "search" | "add_url";

export type FmPanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "play"; readonly station: FmStation }
  | { readonly kind: "toggle_pause" }
  | { readonly kind: "stop" }
  | { readonly kind: "step"; readonly delta: 1 | -1; readonly list: readonly FmStation[] }
  | { readonly kind: "adjust_volume"; readonly delta: number }
  | { readonly kind: "toggle_mute" }
  | { readonly kind: "toggle_favorite"; readonly station: FmStation }
  | { readonly kind: "remove_saved"; readonly station: FmStation }
  | { readonly kind: "search"; readonly query: string }
  | { readonly kind: "add_custom"; readonly rawUrl: string; readonly rawName?: string };

const STATIC_COMMAND_KEYS: Readonly<Record<string, FmPanelAction>> = {
  " ": { kind: "toggle_pause" },
  p: { kind: "toggle_pause" },
  P: { kind: "toggle_pause" },
  s: { kind: "stop" },
  S: { kind: "stop" },
  "+": { kind: "adjust_volume", delta: 5 },
  "=": { kind: "adjust_volume", delta: 5 },
  "-": { kind: "adjust_volume", delta: -5 },
  _: { kind: "adjust_volume", delta: -5 },
  m: { kind: "toggle_mute" },
  M: { kind: "toggle_mute" },
};

const TAB_ORDER: readonly FmPanelTab[] = ["presets", "saved", "search"];

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const MAX_SEARCH_INPUT_CHARS = 256;
const MAX_ADD_URL_INPUT_CHARS = 2048;

function extractInsertableText(data: string): string {
  if (!data) return "";
  const isBracketedPaste = data.includes(BRACKETED_PASTE_START) || data.includes(BRACKETED_PASTE_END);
  if (!isBracketedPaste && data.includes("\x1b")) return "";
  const unwrapped = isBracketedPaste
    ? data.replaceAll(BRACKETED_PASTE_START, "").replaceAll(BRACKETED_PASTE_END, "")
    : data;
  return sanitizeTerminalInlineText(unwrapped, {
    collapseWhitespace: false,
    trim: false,
    newlineReplacement: " ",
    tabReplacement: " ",
  });
}

function stripLastGrapheme(text: string): string {
  const chars = Array.from(text);
  chars.pop();
  return chars.join("");
}

export function parseAddStationInput(raw: string): { readonly url: string; readonly name?: string } {
  const trimmed = raw.trim();
  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx > 0) {
    const url = trimmed.slice(0, pipeIdx).trim();
    const name = trimmed.slice(pipeIdx + 1).trim();
    return { url, name: name || undefined };
  }
  const spaceIdx = trimmed.search(/\s+/);
  if (spaceIdx > 0) {
    const url = trimmed.slice(0, spaceIdx).trim();
    const name = trimmed.slice(spaceIdx).trim();
    return { url, name: name || undefined };
  }
  return { url: trimmed };
}

export class FmPanelState {
  tab: FmPanelTab = "presets";
  inputMode: FmInputMode = "none";
  inputBuffer = "";
  hoveredTab: FmPanelTab | null = null;
  searchQuery = "";
  searchResults: readonly FmStation[] = [];
  searchLoading = false;
  searchError: string | null = null;
  noticeMessage: string | null = null;
  private readonly cursors: Record<FmPanelTab, number> = { presets: 0, saved: 0, search: 0 };
  private snapshot: FmPlaybackSnapshot;

  constructor(snapshot: FmPlaybackSnapshot, initialTab?: FmPanelTab, initialSearchQuery?: string) {
    this.snapshot = snapshot;
    if (initialTab) this.tab = initialTab;
    if (initialSearchQuery) this.searchQuery = initialSearchQuery;
    this.alignInitialCursor();
  }

  private alignInitialCursor(): void {
    const active = this.snapshot.station;
    if (!active) return;
    const idx = BUILTIN_FM_STATIONS.findIndex((s) => s.id === active.id || s.url === active.url);
    if (idx >= 0) this.cursors.presets = idx;
  }

  get playback(): FmPlaybackSnapshot {
    return this.snapshot;
  }

  updateSnapshot(next: FmPlaybackSnapshot): void {
    this.snapshot = next;
    this.clampCursors();
  }

  setSearchLoading(query: string): void {
    this.searchQuery = query;
    this.searchLoading = true;
    this.searchError = null;
  }

  setSearchResult(query: string, stations: readonly FmStation[], error?: string): void {
    this.searchQuery = query;
    this.searchLoading = false;
    this.searchResults = stations;
    this.searchError = error ?? null;
    this.cursors.search = 0;
  }

  getSavedStations(): readonly FmStation[] {
    const combined: FmStation[] = [];
    const seen = new Set<string>();
    for (const group of [this.snapshot.favorites, this.snapshot.customStations]) {
      for (const item of group) {
        if (seen.has(item.id) || seen.has(item.url)) continue;
        seen.add(item.id);
        seen.add(item.url);
        combined.push(item);
      }
    }
    return combined;
  }

  getTabStations(tab: FmPanelTab = this.tab): readonly FmStation[] {
    if (tab === "presets") return BUILTIN_FM_STATIONS;
    if (tab === "saved") return this.getSavedStations();
    return this.searchResults;
  }

  get cursor(): number {
    const list = this.getTabStations();
    if (list.length === 0) return 0;
    return Math.max(0, Math.min(list.length - 1, this.cursors[this.tab]));
  }

  setCursor(index: number): boolean {
    const list = this.getTabStations();
    if (list.length === 0) return false;
    const clamped = Math.max(0, Math.min(list.length - 1, index));
    if (clamped === this.cursors[this.tab]) return false;
    this.cursors[this.tab] = clamped;
    return true;
  }

  getSelectedStation(): FmStation | null {
    const list = this.getTabStations();
    return list[this.cursor] ?? null;
  }

  switchTab(next: FmPanelTab): boolean {
    if (this.tab === next) return false;
    this.tab = next;
    this.noticeMessage = null;
    this.clampCursors();
    return true;
  }

  cycleTab(delta: 1 | -1): void {
    const idx = TAB_ORDER.indexOf(this.tab);
    const next = TAB_ORDER[(idx + delta + TAB_ORDER.length) % TAB_ORDER.length]!;
    this.switchTab(next);
  }

  private clampCursors(): void {
    for (const tab of TAB_ORDER) {
      const len = this.getTabStations(tab).length;
      if (len === 0) this.cursors[tab] = 0;
      else if (this.cursors[tab] >= len) this.cursors[tab] = len - 1;
    }
  }

  openInput(mode: Exclude<FmInputMode, "none">): void {
    this.inputMode = mode;
    this.inputBuffer = mode === "search" ? this.searchQuery : "";
    this.noticeMessage = null;
  }

  handleInput(data: string, pageStep: number): FmPanelAction | null {
    if (this.inputMode !== "none") return this.handleTextInput(data);
    this.noticeMessage = null;

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "Q") {
      return { kind: "close" };
    }
    if (matchesKey(data, "tab") || matchesKey(data, "right") || data === "l") {
      this.cycleTab(1);
      return null;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "left") || data === "h") {
      this.cycleTab(-1);
      return null;
    }

    const list = this.getTabStations();
    const navIdx = resolveListNavigationIndex(data, this.cursor, list.length, pageStep);
    if (navIdx !== undefined) {
      this.cursors[this.tab] = navIdx;
      return null;
    }

    return this.handleCommandKey(data, list);
  }

  private handleCommandKey(data: string, list: readonly FmStation[]): FmPanelAction | null {
    if (data === "\r" || matchesKey(data, "enter")) {
      const selected = this.getSelectedStation();
      if (selected) return { kind: "play", station: selected };
      return this.tab === "search" && !this.searchLoading ? { kind: "search", query: this.searchQuery } : null;
    }
    const direct = STATIC_COMMAND_KEYS[data];
    if (direct) return direct;
    if (data === "]") return { kind: "step", delta: 1, list };
    if (data === "[") return { kind: "step", delta: -1, list };
    return this.handleContextualKey(data.toLowerCase());
  }

  private handleContextualKey(lowerKey: string): FmPanelAction | null {
    if (lowerKey === "/") {
      this.tab = "search";
      this.openInput("search");
      return null;
    }
    if (lowerKey === "a") {
      this.openInput("add_url");
      return null;
    }
    if (lowerKey === "f") {
      const selected = this.getSelectedStation() ?? this.snapshot.station;
      return selected ? { kind: "toggle_favorite", station: selected } : null;
    }
    if (lowerKey === "d" && this.tab === "saved") {
      const selected = this.getSelectedStation();
      return selected ? { kind: "remove_saved", station: selected } : null;
    }
    return null;
  }

  private handleTextInput(data: string): FmPanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.inputMode = "none";
      this.inputBuffer = "";
      return null;
    }
    if (data === "\r" || data === "\n" || matchesKey(data, "enter")) {
      const mode = this.inputMode;
      const value = this.inputBuffer.trim();
      this.inputMode = "none";
      this.inputBuffer = "";
      if (mode === "search") {
        this.tab = "search";
        return { kind: "search", query: value };
      }
      if (!value) return null;
      const parsed = parseAddStationInput(value);
      return { kind: "add_custom", rawUrl: parsed.url, rawName: parsed.name };
    }
    if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
      this.inputBuffer = stripLastGrapheme(this.inputBuffer);
      return null;
    }
    if (data === "\x15") {
      this.inputBuffer = "";
      return null;
    }
    const inserted = extractInsertableText(data);
    if (inserted) {
      const maxLen = this.inputMode === "add_url" ? MAX_ADD_URL_INPUT_CHARS : MAX_SEARCH_INPUT_CHARS;
      this.inputBuffer = `${this.inputBuffer}${inserted}`.slice(0, maxLen);
    }
    return null;
  }
}
