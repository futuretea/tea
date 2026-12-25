import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRowWithDroppableHint } from "../row-layout.js";
import type { NovelPanelState } from "./panel-state.js";

export interface NovelPanelHitMap {
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface NovelPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: NovelPanelHitMap) => void;
}

const BOOKSHELF_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "open", priority: "primary" },
  { key: "o", label: "open path", priority: "primary" },
  { key: "↑↓", label: "select", priority: "secondary" },
  { key: "d", label: "remove", priority: "optional" },
  { key: "Esc", label: "close", priority: "primary" },
];

const READER_HINTS: readonly ActionHintItem[] = [
  { key: "Space/PgDn", compactKey: "Space", label: "next page", priority: "primary" },
  { key: "t/Tab", compactKey: "t", label: "TOC", priority: "primary" },
  { key: "[ / ]", compactKey: "[]", label: "chapter", priority: "primary" },
  { key: "b", label: "shelf", priority: "secondary" },
  { key: "o", label: "open", priority: "optional" },
  { key: "Esc", label: "close", priority: "primary" },
];

const TOC_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "jump", priority: "primary" },
  { key: "/", label: "search", priority: "primary" },
  { key: "↑↓/PgDn", compactKey: "↑↓", label: "browse", priority: "secondary" },
  { key: "t/Esc", compactKey: "Esc", label: "back", priority: "primary" },
];

const PATH_INPUT_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "open .txt", priority: "primary" },
  { key: "Esc", label: "cancel", priority: "primary" },
];

export function computeNovelBodyRows(terminalRows?: number): number {
  return resolveAdaptivePanelViewport({
    terminalRows,
    chromeRows: 7,
    ratio: 0.65,
    minRows: 6,
    maxRows: 24,
    defaultRows: 14,
  });
}

export function computeNovelContentWidth(panelWidth: number): number {
  return Math.max(4, Math.floor(panelWidth) - 4);
}

function sliceTrailingTextToWidth(text: string, maxCols: number): string {
  if (maxCols <= 0 || !text) return "";
  if (measureVisibleWidth(text) <= maxCols) return text;
  if (maxCols === 1) return "…";
  const chars = Array.from(text);
  let width = 1; // leading ellipsis
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const chWidth = Math.max(1, measureVisibleWidth(chars[i]!));
    if (width + chWidth > maxCols) break;
    width += chWidth;
    start = i;
  }
  return `…${chars.slice(start).join("")}`;
}

function renderPathInputPrompt(state: NovelPanelState, safeWidth: number, theme: FooterThemeAdapter): string[] {
  const safeInput = sanitizeTerminalInlineText(state.pathInput, { collapseWhitespace: false, trim: false });
  const labelText = safeWidth >= 26 ? "  Open .txt path: " : "  Path: ";
  const inputBudget = Math.max(1, safeWidth - measureVisibleWidth(labelText) - 1);
  const visibleInput = sliceTrailingTextToWidth(safeInput, inputBudget);
  const prompt = `${labelText.slice(0, 2)}${theme.bold(theme.fg("accent", labelText.slice(2).trimEnd()))} ${theme.fg("text", visibleInput)}${theme.fg("accent", "▏")}`;
  return [
    truncateAnsiToWidth(prompt, safeWidth, ""),
    truncateAnsiToWidth(theme.fg("dim", "  Supports absolute, relative, or ~/ paths (UTF-8 / GB18030)"), safeWidth, ""),
  ];
}

function renderBookshelfView(
  state: NovelPanelState,
  safeWidth: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  options: NovelPanelRenderOptions,
): string[] {
  const lines: string[] = [];
  const rowMap = new Map<number, number>();
  lines.push(renderPanelDivider("Novel · Bookshelf", safeWidth, theme));
  lines.push("");

  if (state.errorMessage) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("error", sanitizeTerminalInlineText(state.errorMessage))}`, safeWidth, ""));
  }

  if (state.pathInputActive) {
    lines.push(...renderPathInputPrompt(state, safeWidth, theme));
  } else if (state.shelf.length === 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("muted", "No recent novels yet.")}`, safeWidth, ""));
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", "Press o to open a .txt file, or run /novel <path>")}`, safeWidth, ""));
  } else {
    const win = computeBoundedListWindow(state.shelf.length, state.shelfCursor, bodyRows, options.windowStart);
    options.onWindowStart?.(win.start);
    if (win.start > 0) lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${win.start} more above`)}`, safeWidth, ""));
    for (let i = win.start; i < win.end; i += 1) {
      const entry = state.shelf[i]!;
      const selected = i === state.shelfCursor;
      const cursor = selected ? theme.bold(theme.fg("accent", "›")) : " ";
      const titleStyled = selected ? theme.bold(theme.fg("text", entry.title)) : theme.fg("text", entry.title);
      const chapHint = entry.chapterTitle ? ` · ${entry.chapterTitle}` : "";
      const left = `  ${cursor} ${titleStyled}${theme.fg("muted", chapHint)}`;
      const right = theme.fg("dim", `${entry.percent}% (${entry.chapterIndex + 1}/${entry.totalChapters})`);
      rowMap.set(lines.length, i);
      lines.push(alignRowWithDroppableHint(left, right, safeWidth));
    }
    if (win.end < state.shelf.length) {
      lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${state.shelf.length - win.end} more below`)}`, safeWidth, ""));
    }
  }

  options.onHitMap?.({ rowMap });
  lines.push("");
  lines.push(renderFittedActionHints(state.pathInputActive ? PATH_INPUT_HINTS : BOOKSHELF_HINTS, safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));
  return lines;
}

function renderTocView(
  state: NovelPanelState,
  safeWidth: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  options: NovelPanelRenderOptions,
): string[] {
  const novel = state.novel!;
  const filtered = state.getFilteredChapters();
  const lines: string[] = [];
  const rowMap = new Map<number, number>();
  const tocSuffix = novel.generatedToc ? " (auto sections)" : "";
  const title = `Novel · TOC · ${novel.title} (${novel.chapters.length}${tocSuffix})`;

  lines.push(renderPanelDivider(title, safeWidth, theme));
  lines.push("");

  if (state.tocSearchActive || state.tocQuery) {
    const safeQ = sanitizeTerminalInlineText(state.tocQuery, { collapseWhitespace: false, trim: false });
    const caret = state.tocSearchActive ? theme.fg("accent", "▏") : "";
    const countLabel = theme.fg("dim", ` (${filtered.length}/${novel.chapters.length})`);
    lines.push(truncateAnsiToWidth(`  ${theme.fg("accent", "/")} ${theme.fg("text", safeQ)}${caret}${countLabel}`, safeWidth, ""));
  }

  const listBudget = Math.max(3, bodyRows - (state.tocSearchActive || state.tocQuery ? 1 : 0));
  if (filtered.length === 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("muted", "No chapters match your search.")}`, safeWidth, ""));
  } else {
    const clampedCursor = Math.max(0, Math.min(filtered.length - 1, state.tocCursor));
    const win = computeBoundedListWindow(filtered.length, clampedCursor, listBudget, options.windowStart);
    options.onWindowStart?.(win.start);
    if (win.start > 0) lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${win.start} more above`)}`, safeWidth, ""));
    for (let i = win.start; i < win.end; i += 1) {
      const ch = filtered[i]!;
      const selected = i === clampedCursor;
      const isCurrent = ch.index === state.chapterIndex;
      const cursor = selected ? theme.bold(theme.fg("accent", "›")) : " ";
      const marker = isCurrent ? theme.fg("accent", "●") : theme.fg("dim", "·");
      const num = theme.fg("dim", `${String(ch.index + 1).padStart(3, " ")}.`);
      const text = selected ? theme.bold(theme.fg("text", ch.title)) : theme.fg(isCurrent ? "text" : "muted", ch.title);
      rowMap.set(lines.length, i);
      lines.push(truncateAnsiToWidth(`  ${cursor} ${marker} ${num} ${text}`, safeWidth, ""));
    }
    if (win.end < filtered.length) {
      lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${filtered.length - win.end} more below`)}`, safeWidth, ""));
    }
  }

  options.onHitMap?.({ rowMap });
  lines.push("");
  lines.push(renderFittedActionHints(TOC_HINTS, safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));
  return lines;
}

function renderReaderView(
  state: NovelPanelState,
  safeWidth: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  options: NovelPanelRenderOptions,
): string[] {
  const novel = state.novel!;
  const chapter = novel.chapters[state.chapterIndex];
  const contentW = computeNovelContentWidth(safeWidth);
  const wrapped = state.getWrappedLines(contentW);
  const lines: string[] = [];

  const snap = state.buildProgressSnapshot();
  const headerTitle = `Novel · ${novel.title} · ${snap?.percent ?? 0}%`;
  lines.push(renderPanelDivider(headerTitle, safeWidth, theme));
  lines.push("");

  const chapMetaLeft = `  ${theme.bold(theme.fg("accent", chapter?.title ?? "正文"))}`;
  const chapMetaRight = theme.fg(
    "dim",
    `${state.chapterIndex + 1}/${novel.chapters.length} · ${novel.encoding} · L${state.lineOffset + 1}/${wrapped.length}`,
  );
  lines.push(alignRowWithDroppableHint(chapMetaLeft, chapMetaRight, safeWidth));

  if (state.errorMessage) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("error", sanitizeTerminalInlineText(state.errorMessage))}`, safeWidth, ""));
  }

  if (state.pathInputActive) {
    lines.push(...renderPathInputPrompt(state, safeWidth, theme));
  } else {
    const visibleEnd = Math.min(wrapped.length, state.lineOffset + bodyRows);
    for (let i = state.lineOffset; i < visibleEnd; i += 1) {
      const textLine = wrapped[i] ?? "";
      lines.push(truncateAnsiToWidth(`  ${theme.fg("text", textLine)}`, safeWidth, ""));
    }
    const renderedBody = visibleEnd - state.lineOffset;
    for (let pad = renderedBody; pad < bodyRows; pad += 1) {
      lines.push("");
    }
  }

  options.onHitMap?.({ rowMap: new Map() });
  lines.push("");
  lines.push(renderFittedActionHints(state.pathInputActive ? PATH_INPUT_HINTS : READER_HINTS, safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));
  return lines;
}

export function renderNovelPanel(
  state: NovelPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options: NovelPanelRenderOptions = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const bodyRows = computeNovelBodyRows(options.terminalRows);
  const lines =
    state.view === "bookshelf" || !state.novel
      ? renderBookshelfView(state, safeWidth, bodyRows, theme, options)
      : state.view === "toc"
        ? renderTocView(state, safeWidth, bodyRows, theme, options)
        : renderReaderView(state, safeWidth, bodyRows, theme, options);
  return lines.map((line) => truncateAnsiToWidth(line, safeWidth, ""));
}
