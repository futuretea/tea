import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { resolveListNavigationIndex } from "../action-hint.js";
import { type NovelChapter, type ParsedNovel, wrapChapterLines } from "./parser.js";
import type { NovelShelfEntry } from "./store.js";

export type NovelPanelView = "bookshelf" | "reader" | "toc";

export type NovelPanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "open_path"; readonly rawPath: string }
  | { readonly kind: "remove_shelf"; readonly path: string }
  | { readonly kind: "save_progress" };

function extractInlineInsertText(data: string): string | null {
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

function isEnterKey(data: string): boolean {
  return data === "\r" || data === "\n" || matchesKey(data, "enter");
}

function isBackspaceKey(data: string): boolean {
  return data === "\x7f" || data === "\b" || matchesKey(data, "backspace");
}

export class NovelPanelState {
  view: NovelPanelView;
  shelf: NovelShelfEntry[];
  shelfCursor = 0;
  novel: ParsedNovel | null = null;
  chapterIndex = 0;
  lineOffset = 0;
  tocCursor = 0;
  tocQuery = "";
  tocSearchActive = false;
  pathInputActive = false;
  pathInput = "";
  errorMessage: string | null = null;
  private wrappedCache: { readonly chapterIndex: number; readonly width: number; readonly lines: string[] } | null = null;

  constructor(shelf: readonly NovelShelfEntry[], initialNovel?: { readonly novel: ParsedNovel; readonly chapterIndex: number; readonly lineOffset: number }) {
    this.shelf = [...shelf];
    if (initialNovel) {
      this.setNovel(initialNovel.novel, initialNovel.chapterIndex, initialNovel.lineOffset);
      this.view = "reader";
    } else {
      this.view = "bookshelf";
    }
  }

  setNovel(novel: ParsedNovel, chapterIndex = 0, lineOffset = 0): void {
    this.novel = novel;
    const maxCh = Math.max(0, novel.chapters.length - 1);
    this.chapterIndex = Math.max(0, Math.min(maxCh, chapterIndex));
    this.lineOffset = Math.max(0, lineOffset);
    this.tocCursor = this.chapterIndex;
    this.tocQuery = "";
    this.tocSearchActive = false;
    this.pathInputActive = false;
    this.pathInput = "";
    this.errorMessage = null;
    this.wrappedCache = null;
    this.view = "reader";
  }

  clearNovel(): void {
    this.novel = null;
    this.chapterIndex = 0;
    this.lineOffset = 0;
    this.tocCursor = 0;
    this.tocQuery = "";
    this.tocSearchActive = false;
    this.wrappedCache = null;
    this.view = "bookshelf";
  }

  setShelf(shelf: readonly NovelShelfEntry[]): void {
    this.shelf = [...shelf];
    if (this.shelf.length === 0) {
      this.shelfCursor = 0;
    } else if (this.shelfCursor >= this.shelf.length) {
      this.shelfCursor = this.shelf.length - 1;
    }
  }

  getWrappedLines(contentWidth: number): readonly string[] {
    if (!this.novel) return [];
    const safeW = Math.max(4, Math.floor(contentWidth));
    if (
      this.wrappedCache &&
      this.wrappedCache.chapterIndex === this.chapterIndex &&
      this.wrappedCache.width === safeW
    ) {
      return this.wrappedCache.lines;
    }
    const lines = wrapChapterLines(this.novel, this.chapterIndex, safeW);
    this.wrappedCache = { chapterIndex: this.chapterIndex, width: safeW, lines };
    const maxOffset = Math.max(0, lines.length - 1);
    if (this.lineOffset > maxOffset) this.lineOffset = maxOffset;
    return lines;
  }

  getFilteredChapters(): readonly NovelChapter[] {
    if (!this.novel) return [];
    const q = this.tocQuery.trim().toLowerCase();
    if (!q) return this.novel.chapters;
    return this.novel.chapters.filter(
      (ch) => ch.title.toLowerCase().includes(q) || String(ch.index + 1).includes(q),
    );
  }

  buildProgressSnapshot(): NovelShelfEntry | null {
    if (!this.novel) return null;
    const totalChapters = Math.max(1, this.novel.chapters.length);
    const chapter = this.novel.chapters[this.chapterIndex];
    const chapterLen = chapter ? Math.max(1, chapter.endLine - chapter.startLine) : 1;
    const totalLines = Math.max(1, this.novel.lines.length);
    const wrappedLen = this.wrappedCache ? Math.max(1, this.wrappedCache.lines.length) : chapterLen;
    const chapterFrac = Math.min(1, this.lineOffset / wrappedLen);
    const approxAbsLine = (chapter?.startLine ?? 0) + chapterFrac * chapterLen;
    const percent = Math.min(100, Math.max(0, Math.round((approxAbsLine / totalLines) * 100)));
    return {
      path: this.novel.filePath,
      title: this.novel.title,
      chapterIndex: this.chapterIndex,
      chapterTitle: chapter?.title ?? "",
      lineOffset: this.lineOffset,
      totalChapters,
      percent,
      updatedAt: new Date().toISOString(),
    };
  }

  jumpToChapter(chapterIndex: number): boolean {
    if (!this.novel) return false;
    const clamped = Math.max(0, Math.min(this.novel.chapters.length - 1, chapterIndex));
    this.chapterIndex = clamped;
    this.lineOffset = 0;
    this.tocCursor = clamped;
    this.errorMessage = null;
    this.wrappedCache = null;
    this.view = "reader";
    return true;
  }

  scrollReader(deltaLines: number, bodyRows: number, contentWidth: number): boolean {
    this.errorMessage = null;
    const lines = this.getWrappedLines(contentWidth);
    const maxOffset = Math.max(0, lines.length - Math.max(1, bodyRows));
    const next = Math.max(0, Math.min(maxOffset, this.lineOffset + deltaLines));
    if (next === this.lineOffset) return false;
    this.lineOffset = next;
    return true;
  }

  handleInput(data: string, bodyRows: number, contentWidth: number): NovelPanelAction | null {
    if (matchesKey(data, "ctrl+c")) return { kind: "close" };
    if (this.pathInputActive) return this.handlePathInput(data);
    if (this.view === "bookshelf") return this.handleBookshelfInput(data, bodyRows);
    if (this.view === "toc") return this.handleTocInput(data, bodyRows);
    return this.handleReaderInput(data, bodyRows, contentWidth);
  }

  private handlePathInput(data: string): NovelPanelAction | null {
    if (matchesKey(data, "escape")) {
      this.pathInputActive = false;
      this.pathInput = "";
      this.errorMessage = null;
      return null;
    }
    if (isEnterKey(data)) {
      const rawPath = this.pathInput.trim();
      if (!rawPath) {
        this.pathInputActive = false;
        this.pathInput = "";
        this.errorMessage = null;
        return null;
      }
      this.errorMessage = null;
      return { kind: "open_path", rawPath };
    }
    if (isBackspaceKey(data)) {
      this.pathInput = this.pathInput.slice(0, -1);
      this.errorMessage = null;
      return null;
    }
    const inserted = extractInlineInsertText(data);
    if (inserted) {
      this.pathInput += inserted;
      this.errorMessage = null;
    }
    return null;
  }

  private handleBookshelfInput(data: string, bodyRows: number): NovelPanelAction | null {
    if (matchesKey(data, "escape") || data === "q") {
      if (this.novel) {
        this.view = "reader";
        return null;
      }
      return { kind: "close" };
    }
    if (data === "o" || data === "/") {
      this.pathInputActive = true;
      this.pathInput = "";
      this.errorMessage = null;
      return null;
    }
    if (this.shelf.length === 0) return null;
    const nav = resolveListNavigationIndex(data, this.shelfCursor, this.shelf.length, Math.max(1, bodyRows - 2));
    if (nav !== undefined) {
      this.shelfCursor = nav;
      this.errorMessage = null;
      return null;
    }
    if (isEnterKey(data)) {
      this.errorMessage = null;
      const entry = this.shelf[this.shelfCursor];
      return entry ? { kind: "open_path", rawPath: entry.path } : null;
    }
    if (data === "d" || data === "x") {
      const entry = this.shelf[this.shelfCursor];
      return entry ? { kind: "remove_shelf", path: entry.path } : null;
    }
    return null;
  }

  private resolveTocSearchNav(data: string, total: number, pageStep: number): number | undefined {
    if (total <= 0) return undefined;
    if (matchesKey(data, "up")) return Math.max(0, this.tocCursor - 1);
    if (matchesKey(data, "down")) return Math.min(total - 1, this.tocCursor + 1);
    if (matchesKey(data, "pageUp")) return Math.max(0, this.tocCursor - pageStep);
    if (matchesKey(data, "pageDown")) return Math.min(total - 1, this.tocCursor + pageStep);
    if (matchesKey(data, "home")) return 0;
    if (matchesKey(data, "end")) return total - 1;
    return undefined;
  }

  private handleTocSearchInput(data: string, filtered: readonly NovelChapter[], bodyRows: number): NovelPanelAction | null {
    if (matchesKey(data, "escape")) {
      this.tocSearchActive = false;
      return null;
    }
    if (isEnterKey(data)) {
      this.tocSearchActive = false;
      const picked = filtered[this.tocCursor];
      if (!picked) return null;
      this.jumpToChapter(picked.index);
      return { kind: "save_progress" };
    }
    const nav = this.resolveTocSearchNav(data, filtered.length, Math.max(1, bodyRows - 2));
    if (nav !== undefined) {
      this.tocCursor = nav;
      return null;
    }
    if (isBackspaceKey(data)) {
      this.tocQuery = this.tocQuery.slice(0, -1);
      this.tocCursor = 0;
      return null;
    }
    const inserted = extractInlineInsertText(data);
    if (inserted) {
      this.tocQuery += inserted;
      this.tocCursor = 0;
    }
    return null;
  }

  private handleTocInput(data: string, bodyRows: number): NovelPanelAction | null {
    const filtered = this.getFilteredChapters();
    if (this.tocSearchActive) return this.handleTocSearchInput(data, filtered, bodyRows);

    const isEsc = matchesKey(data, "escape");
    if (isEsc || matchesKey(data, "tab") || data === "t" || data === "q") {
      if (this.tocQuery) {
        this.tocQuery = "";
        this.tocCursor = this.chapterIndex;
        if (isEsc) return null;
      }
      this.view = "reader";
      return null;
    }
    if (data === "/") {
      this.tocSearchActive = true;
      return null;
    }
    if (filtered.length === 0) return null;
    const nav = resolveListNavigationIndex(data, this.tocCursor, filtered.length, Math.max(1, bodyRows - 2));
    if (nav !== undefined) {
      this.tocCursor = nav;
      return null;
    }
    if (isEnterKey(data)) {
      const picked = filtered[this.tocCursor];
      if (!picked) return null;
      this.jumpToChapter(picked.index);
      return { kind: "save_progress" };
    }
    return null;
  }

  private handleReaderChapterStep(delta: -1 | 1): NovelPanelAction | null {
    if (!this.novel) return null;
    const next = this.chapterIndex + delta;
    if (next < 0 || next >= this.novel.chapters.length) return null;
    this.jumpToChapter(next);
    return { kind: "save_progress" };
  }

  private handleReaderScroll(data: string, bodyRows: number, contentWidth: number): NovelPanelAction | null {
    const pageStep = Math.max(1, bodyRows - 1);
    if (data === "j" || matchesKey(data, "down")) {
      this.scrollReader(1, bodyRows, contentWidth);
      return null;
    }
    if (data === "k" || matchesKey(data, "up")) {
      this.scrollReader(-1, bodyRows, contentWidth);
      return null;
    }
    if (data === " " || data === "f" || matchesKey(data, "pageDown")) {
      const moved = this.scrollReader(pageStep, bodyRows, contentWidth);
      return moved ? null : this.handleReaderChapterStep(1);
    }
    if (data === "u" || matchesKey(data, "pageUp")) {
      this.scrollReader(-pageStep, bodyRows, contentWidth);
      return null;
    }
    if (data === "g" || matchesKey(data, "home")) {
      this.errorMessage = null;
      this.lineOffset = 0;
      return null;
    }
    if (data === "G" || matchesKey(data, "end")) {
      this.errorMessage = null;
      const lines = this.getWrappedLines(contentWidth);
      this.lineOffset = Math.max(0, lines.length - Math.max(1, bodyRows));
    }
    return null;
  }

  private handleReaderInput(data: string, bodyRows: number, contentWidth: number): NovelPanelAction | null {
    if (data === "q" || matchesKey(data, "escape")) return { kind: "close" };
    if (data === "t" || matchesKey(data, "tab")) {
      this.errorMessage = null;
      this.tocQuery = "";
      this.tocSearchActive = false;
      this.tocCursor = this.chapterIndex;
      this.view = "toc";
      return null;
    }
    if (data === "b") {
      this.errorMessage = null;
      this.view = "bookshelf";
      return { kind: "save_progress" };
    }
    if (data === "o") {
      this.pathInputActive = true;
      this.pathInput = "";
      this.errorMessage = null;
      return null;
    }
    if (data === "]" || data === "n" || matchesKey(data, "right")) return this.handleReaderChapterStep(1);
    if (data === "[" || data === "p" || matchesKey(data, "left")) return this.handleReaderChapterStep(-1);
    return this.handleReaderScroll(data, bodyRows, contentWidth);
  }
}
