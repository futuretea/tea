import { decodePrintableKey, matchesKey, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { TranslateStyle } from "../../config-schema.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import { resolveListNavigationIndex } from "../action-hint.js";
import { PasteBurstDetector } from "../terminal-ux.js";
import type { SessionAssistantReplyItem, TranslateHistoryEntry } from "./history.js";
import {
  type TranslateTargetMode,
  buildDirectionCycleModes,
  getLangBaseCode,
  normalizeLangCode,
} from "./lang.js";
import type { TranslateInputKind } from "./prompt.js";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

export type TranslatePanelTab = "translate" | "history";
export type TranslatePanelMode = "compose" | "browse";
export type TranslateViewMode = "translated" | "compare";
export type TranslatePanelSizeMode = "compact" | "tall";
export type TranslateStreamStatus = "idle" | "streaming" | "done" | "error";

export type TranslatePanelAction =
  | { readonly kind: "submit"; readonly sourceText: string; readonly targetMode: TranslateTargetMode; readonly origin: TranslateInputKind }
  | { readonly kind: "load_history"; readonly entry: TranslateHistoryEntry }
  | { readonly kind: "abort" }
  | { readonly kind: "copy"; readonly text: string }
  | { readonly kind: "insert"; readonly text: string }
  | { readonly kind: "pick_model" }
  | { readonly kind: "clear_history" }
  | { readonly kind: "close" };

export interface TranslatePanelInit {
  readonly primaryLang: string;
  readonly secondaryLang: string;
  readonly style: TranslateStyle;
  readonly modelLabel: string;
  readonly initialTab?: TranslatePanelTab;
  readonly initialMode?: TranslatePanelMode;
  readonly initialSourceText?: string;
  readonly initialTargetMode?: TranslateTargetMode;
  readonly initialOrigin?: TranslateInputKind;
  readonly replies?: readonly SessionAssistantReplyItem[];
  readonly initialReplyIndex?: number;
  readonly history?: readonly TranslateHistoryEntry[];
}

export interface TranslatePanelNotice {
  readonly text: string;
  readonly level: "info" | "warning" | "error";
}

export class TranslatePanelState {
  tab: TranslatePanelTab;
  mode: TranslatePanelMode;
  viewMode: TranslateViewMode = "translated";
  sizeMode: TranslatePanelSizeMode = "compact";
  sourceText: string;
  cursor: number;
  targetMode: TranslateTargetMode;
  primaryLang: string;
  secondaryLang: string;
  style: TranslateStyle;
  modelLabel: string;
  origin: TranslateInputKind;
  replies: readonly SessionAssistantReplyItem[];
  replyIndex: number;

  status: TranslateStreamStatus = "idle";
  translatedText = "";
  resolvedSourceLang = "auto";
  resolvedTargetLang = "";
  usedModelRef = "";
  errorMessage = "";
  notice: TranslatePanelNotice | null = null;

  scrollOffset = 0;
  maxScroll = 0;
  viewportRows = 12;
  historyEntries: readonly TranslateHistoryEntry[];
  historyIndex = 0;
  historyViewportRows = 8;
  hoveredTab: TranslatePanelTab | undefined = undefined;

  private readonly pasteBurst = new PasteBurstDetector();
  private inBracketedPaste = false;
  private wrapVersion = 0;

  constructor(init: TranslatePanelInit) {
    this.primaryLang = normalizeLangCode(init.primaryLang) ?? "zh";
    this.secondaryLang = normalizeLangCode(init.secondaryLang) ?? "en";
    this.style = init.style;
    this.modelLabel = init.modelLabel;
    this.tab = init.initialTab ?? "translate";
    this.sourceText = init.initialSourceText ?? "";
    this.cursor = this.sourceText.length;
    this.mode = init.initialMode ?? (this.sourceText.trim() ? "browse" : "compose");
    this.targetMode = init.initialTargetMode ?? "auto";
    this.origin = init.initialOrigin ?? "panel";
    this.replies = init.replies ?? [];
    this.replyIndex = init.initialReplyIndex ?? -1;
    this.historyEntries = init.history ?? [];
  }

  get renderVersion(): number {
    return this.wrapVersion;
  }

  bumpWrapVersion(): void {
    this.wrapVersion += 1;
  }

  get directionModes(): readonly TranslateTargetMode[] {
    return buildDirectionCycleModes(this.primaryLang, this.secondaryLang);
  }

  setNotice(text: string, level: "info" | "warning" | "error" = "info"): void {
    this.notice = { text: sanitizeTerminalInlineText(text), level };
  }

  clearNotice(): void {
    this.notice = null;
  }

  updateConfig(next: {
    readonly primaryLang: string;
    readonly secondaryLang: string;
    readonly style: TranslateStyle;
    readonly modelLabel: string;
  }): void {
    this.primaryLang = normalizeLangCode(next.primaryLang) ?? "zh";
    this.secondaryLang = normalizeLangCode(next.secondaryLang) ?? "en";
    this.style = next.style;
    this.modelLabel = next.modelLabel;
  }

  updateHistory(entries: readonly TranslateHistoryEntry[]): void {
    this.historyEntries = entries;
    if (this.historyEntries.length === 0) this.historyIndex = 0;
    else if (this.historyIndex >= this.historyEntries.length) this.historyIndex = this.historyEntries.length - 1;
  }

  beginStream(info: { readonly sourceLang: string; readonly targetLang: string; readonly modelRef: string }): void {
    this.tab = "translate";
    this.mode = "browse";
    this.status = "streaming";
    this.translatedText = "";
    this.errorMessage = "";
    this.resolvedSourceLang = info.sourceLang;
    this.resolvedTargetLang = info.targetLang;
    this.usedModelRef = info.modelRef;
    this.scrollOffset = 0;
    this.notice = null;
    this.bumpWrapVersion();
  }

  applyStreamDelta(partialText: string): void {
    if (this.status !== "streaming") return;
    this.translatedText = sanitizeTerminalMultilineText(partialText);
    this.bumpWrapVersion();
  }

  completeStream(finalText: string): void {
    this.status = "done";
    this.translatedText = sanitizeTerminalMultilineText(finalText);
    this.errorMessage = "";
    this.bumpWrapVersion();
  }

  failStream(reason: string): void {
    this.status = "error";
    this.errorMessage = sanitizeTerminalInlineText(reason);
    this.bumpWrapVersion();
  }

  cancelStream(): void {
    if (this.status !== "streaming") return;
    this.status = this.translatedText.trim() ? "done" : "idle";
    this.setNotice("Translation cancelled.", "info");
    this.bumpWrapVersion();
  }

  loadHistoryEntry(entry: TranslateHistoryEntry): void {
    this.tab = "translate";
    this.mode = "browse";
    this.origin = entry.origin;
    this.replyIndex = -1;
    this.sourceText = entry.sourceText;
    this.cursor = entry.sourceText.length;
    this.translatedText = entry.translatedText;
    this.resolvedSourceLang = entry.sourceLang;
    this.resolvedTargetLang = entry.targetLang;
    this.usedModelRef = entry.modelRef;
    this.status = "done";
    this.errorMessage = "";
    this.scrollOffset = 0;
    this.notice = null;
    this.bumpWrapVersion();
  }

  setScrollBounds(maxScroll: number, viewportRows: number): void {
    this.maxScroll = Math.max(0, Math.floor(maxScroll));
    if (Number.isFinite(viewportRows) && viewportRows > 0) this.viewportRows = Math.floor(viewportRows);
    if (this.scrollOffset > this.maxScroll) this.scrollOffset = this.maxScroll;
  }

  setHistoryViewportRows(rows: number): void {
    if (Number.isFinite(rows) && rows > 0) this.historyViewportRows = Math.floor(rows);
  }

  scrollByDelta(delta: number): boolean {
    if (delta === 0) return false;
    if (this.tab === "history") {
      if (this.historyEntries.length === 0) return false;
      const next = Math.max(0, Math.min(this.historyEntries.length - 1, this.historyIndex + (delta > 0 ? 1 : -1)));
      if (next === this.historyIndex) return false;
      this.historyIndex = next;
      return true;
    }
    const next = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + delta));
    if (next === this.scrollOffset) return false;
    this.scrollOffset = next;
    return true;
  }

  toggleSizeMode(): void {
    this.sizeMode = this.sizeMode === "compact" ? "tall" : "compact";
    this.bumpWrapVersion();
  }

  selectTab(tab: TranslatePanelTab): boolean {
    if (this.tab === tab) return false;
    this.tab = tab;
    this.hoveredTab = undefined;
    return true;
  }

  hoverTab(tab: TranslatePanelTab | undefined): boolean {
    const next = tab && tab !== this.tab ? tab : undefined;
    if (this.hoveredTab === next) return false;
    this.hoveredTab = next;
    return true;
  }

  hoverHistoryRow(index: number): boolean {
    if (index < 0 || index >= this.historyEntries.length || this.historyIndex === index) return false;
    this.historyIndex = index;
    return true;
  }

  activateHistoryRow(index: number): boolean {
    const entry = this.historyEntries[index];
    if (!entry) return false;
    this.historyIndex = index;
    this.loadHistoryEntry(entry);
    return true;
  }

  cycleDirection(): TranslatePanelAction | null {
    const modes = this.directionModes;
    const curIdx = modes.findIndex((m) => m.toLowerCase() === this.targetMode.toLowerCase());
    this.targetMode = modes[(curIdx + 1) % modes.length] ?? "auto";
    this.notice = null;
    if (this.mode === "browse" && this.sourceText.trim()) {
      return { kind: "submit", sourceText: this.sourceText, targetMode: this.targetMode, origin: this.origin };
    }
    return null;
  }

  swapDirection(): TranslatePanelAction | null {
    const curTarget = this.resolvedTargetLang || (this.targetMode !== "auto" ? this.targetMode : this.primaryLang);
    const primaryBase = getLangBaseCode(this.primaryLang);
    const nextTarget = getLangBaseCode(curTarget) === primaryBase ? this.secondaryLang : this.primaryLang;
    this.targetMode = nextTarget;
    this.notice = null;
    if (this.sourceText.trim()) {
      return { kind: "submit", sourceText: this.sourceText, targetMode: this.targetMode, origin: this.origin };
    }
    return null;
  }

  toggleViewMode(): void {
    this.viewMode = this.viewMode === "translated" ? "compare" : "translated";
    this.scrollOffset = 0;
    this.bumpWrapVersion();
  }

  enterCompose(clearSource: boolean): void {
    this.tab = "translate";
    this.mode = "compose";
    this.notice = null;
    if (clearSource) {
      this.sourceText = "";
      this.cursor = 0;
      this.replyIndex = -1;
      this.origin = "panel";
    } else {
      this.cursor = this.sourceText.length;
    }
  }

  private insertTextAtCursor(raw: string): void {
    const clean = sanitizeTerminalMultilineText(raw);
    if (!clean) return;
    this.sourceText = `${this.sourceText.slice(0, this.cursor)}${clean}${this.sourceText.slice(this.cursor)}`;
    this.cursor += clean.length;
  }

  private handleBracketedPaste(data: string): boolean {
    if (!this.inBracketedPaste && !data.includes(BRACKETED_PASTE_START)) return false;
    let rest = data;
    if (rest.includes(BRACKETED_PASTE_START)) {
      this.inBracketedPaste = true;
      rest = rest.replaceAll(BRACKETED_PASTE_START, "");
    }
    if (rest.includes(BRACKETED_PASTE_END)) {
      this.inBracketedPaste = false;
      rest = rest.replaceAll(BRACKETED_PASTE_END, "");
    }
    if (rest) this.insertTextAtCursor(rest);
    return true;
  }

  private handleComposeDeleteKey(data: string): boolean {
    if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
      if (this.cursor > 0) {
        const chars = Array.from(this.sourceText.slice(0, this.cursor));
        const removed = chars.pop() ?? "";
        this.sourceText = `${chars.join("")}${this.sourceText.slice(this.cursor)}`;
        this.cursor -= removed.length;
      }
      return true;
    }
    if (matchesKey(data, "delete")) {
      if (this.cursor < this.sourceText.length) {
        const tail = Array.from(this.sourceText.slice(this.cursor));
        tail.shift();
        this.sourceText = `${this.sourceText.slice(0, this.cursor)}${tail.join("")}`;
      }
      return true;
    }
    if (matchesKey(data, "ctrl+u")) { this.sourceText = ""; this.cursor = 0; return true; }
    return false;
  }

  private handleComposeCursorKey(data: string): boolean {
    if (matchesKey(data, "left")) {
      if (this.cursor > 0) {
        const prev = Array.from(this.sourceText.slice(0, this.cursor)).pop() ?? "";
        this.cursor -= prev.length;
      }
      return true;
    }
    if (matchesKey(data, "right")) {
      if (this.cursor < this.sourceText.length) {
        const next = Array.from(this.sourceText.slice(this.cursor))[0] ?? "";
        this.cursor += next.length;
      }
      return true;
    }
    if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) { this.cursor = 0; return true; }
    if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) { this.cursor = this.sourceText.length; return true; }
    return false;
  }

  private handleComposeNavigationOrDelete(data: string): boolean {
    return this.handleComposeDeleteKey(data) || this.handleComposeCursorKey(data);
  }

  private handleComposeControlKey(data: string): { readonly handled: true; readonly action: TranslatePanelAction | null } | null {
    if (matchesKey(data, "ctrl+c")) {
      return { handled: true, action: this.status === "streaming" ? { kind: "abort" } : { kind: "close" } };
    }
    if (matchesKey(data, "escape")) {
      if (this.status === "streaming") return { handled: true, action: { kind: "abort" } };
      if (this.translatedText.trim()) { this.mode = "browse"; return { handled: true, action: null }; }
      return { handled: true, action: { kind: "close" } };
    }
    if (matchesKey(data, "shift+tab")) { this.toggleSizeMode(); return { handled: true, action: null }; }
    if (matchesKey(data, "tab")) { this.selectTab("history"); return { handled: true, action: null }; }
    if (matchesKey(data, "shift+enter") || matchesKey(data, "ctrl+j")) {
      this.insertTextAtCursor("\n");
      return { handled: true, action: null };
    }
    return null;
  }

  private decodeComposePrintable(data: string): string {
    if (!data) return "";
    if (data.includes("\x1b")) {
      return decodePrintableKey(data) ?? "";
    }
    return stripTerminalSequences(data);
  }

  private handleComposeInput(data: string): TranslatePanelAction | null {
    if (this.handleBracketedPaste(data)) return null;
    const ctrl = this.handleComposeControlKey(data);
    if (ctrl) return ctrl.action;
    const burst = this.pasteBurst.observe(data);
    if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
      if (burst === "newline") { this.insertTextAtCursor("\n"); return null; }
      if (!this.sourceText.trim()) { this.setNotice("Type or paste text to translate.", "warning"); return null; }
      this.replyIndex = -1;
      return { kind: "submit", sourceText: this.sourceText, targetMode: this.targetMode, origin: this.origin };
    }
    if (this.handleComposeNavigationOrDelete(data)) return null;
    const printable = this.decodeComposePrintable(data);
    if (printable) {
      this.insertTextAtCursor(printable);
      this.notice = null;
    }
    return null;
  }

  private handleHistorySelectedAction(data: string, picked: TranslateHistoryEntry): TranslatePanelAction | null {
    if (matchesKey(data, "enter")) return { kind: "load_history", entry: picked };
    if (data === "y" || data === "c") return { kind: "copy", text: picked.translatedText };
    if (data === "i") return { kind: "insert", text: picked.translatedText };
    return null;
  }

  private handleHistoryInput(data: string): TranslatePanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return { kind: "close" };
    if (matchesKey(data, "shift+tab")) { this.toggleSizeMode(); return null; }
    if (matchesKey(data, "tab") || matchesKey(data, "left") || data === "b") { this.selectTab("translate"); return null; }
    if (data === "x" && this.historyEntries.length > 0) return { kind: "clear_history" };
    const nav = resolveListNavigationIndex(
      data, this.historyIndex, this.historyEntries.length, Math.max(1, this.historyViewportRows - 1),
    );
    if (nav !== undefined) { this.historyIndex = nav; return null; }
    const picked = this.historyEntries[this.historyIndex];
    return picked ? this.handleHistorySelectedAction(data, picked) : null;
  }

  private switchReplyByDelta(delta: number): TranslatePanelAction | null {
    if (this.replies.length === 0) return null;
    const base = this.replyIndex < 0 ? 0 : this.replyIndex;
    const nextIdx = Math.max(0, Math.min(this.replies.length - 1, base + delta));
    const item = this.replies[nextIdx];
    if (!item || (this.replyIndex >= 0 && nextIdx === this.replyIndex)) return null;
    this.replyIndex = nextIdx;
    this.origin = "reply";
    this.sourceText = item.text;
    this.cursor = item.text.length;
    return { kind: "submit", sourceText: item.text, targetMode: this.targetMode, origin: "reply" };
  }

  private handleBrowseScroll(data: string): boolean {
    const pageStep = Math.max(1, this.viewportRows - 1);
    if (matchesKey(data, "up") || data === "k") { this.scrollByDelta(-1); return true; }
    if (matchesKey(data, "down") || data === "j") { this.scrollByDelta(1); return true; }
    if (matchesKey(data, "pageUp")) { this.scrollByDelta(-pageStep); return true; }
    if (matchesKey(data, "pageDown")) { this.scrollByDelta(pageStep); return true; }
    if (matchesKey(data, "home") || data === "g") { this.scrollOffset = 0; return true; }
    if (matchesKey(data, "end") || data === "G") { this.scrollOffset = this.maxScroll; return true; }
    return false;
  }

  private handleBrowseCopyOrInsert(data: string): TranslatePanelAction | null {
    const isCopy = data === "y" || data === "c";
    if (!isCopy && data !== "i") return null;
    if (!this.translatedText.trim()) {
      this.setNotice(isCopy ? "No translation ready to copy." : "No translation ready to insert.", "warning");
      return null;
    }
    return isCopy ? { kind: "copy", text: this.translatedText } : { kind: "insert", text: this.translatedText };
  }

  private handleBrowseActionKey(data: string): TranslatePanelAction | null {
    if (data === "y" || data === "c" || data === "i") return this.handleBrowseCopyOrInsert(data);
    switch (data) {
      case "v": this.toggleViewMode(); return null;
      case "d": return this.cycleDirection();
      case "s": return this.swapDirection();
      case "r":
        if (!this.sourceText.trim()) { this.enterCompose(false); return null; }
        return { kind: "submit", sourceText: this.sourceText, targetMode: this.targetMode, origin: this.origin };
      case "e": this.enterCompose(false); return null;
      case "n":
      case "/": this.enterCompose(true); return null;
      case "m": return { kind: "pick_model" };
      case "[": return this.switchReplyByDelta(1);
      case "]": return this.switchReplyByDelta(-1);
      default: return null;
    }
  }

  private handleBrowseInput(data: string): TranslatePanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") {
      return this.status === "streaming" ? { kind: "abort" } : { kind: "close" };
    }
    if (matchesKey(data, "shift+tab")) { this.toggleSizeMode(); return null; }
    if (matchesKey(data, "tab")) { this.selectTab("history"); return null; }
    if (this.handleBrowseScroll(data)) return null;
    return this.handleBrowseActionKey(data);
  }

  handleInput(data: string): TranslatePanelAction | null {
    if (this.tab === "history") return this.handleHistoryInput(data);
    if (this.mode === "compose") return this.handleComposeInput(data);
    return this.handleBrowseInput(data);
  }
}
