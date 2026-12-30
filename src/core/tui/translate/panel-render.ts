import { CURSOR_MARKER, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHintsWithHits,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolvePositiveTerminalRows,
} from "../action-hint.js";
import { alignRowWithDroppableHint } from "../row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import type { TranslateHistoryEntry } from "./history.js";
import { formatDirectionModeLabel, formatLangLabel } from "./lang.js";
import type { TranslatePanelState, TranslatePanelTab } from "./panel-state.js";

export type TranslateBodyMarkdownRenderer = (
  content: string,
  width: number,
  theme: FooterThemeAdapter,
) => readonly string[];

export interface TranslatePanelHitMap {
  readonly headerRow: number;
  readonly canResize: boolean;
  readonly tabHits: readonly MouseHitBox<TranslatePanelTab>[];
  readonly rowMap: ReadonlyMap<number, number>;
  readonly sizeToggleHits: readonly MouseHitBox<string>[];
}

export interface TranslatePanelRenderOptions {
  readonly terminalRows?: number;
  readonly focused?: boolean;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: TranslatePanelHitMap) => void;
  readonly renderBodyLines?: TranslateBodyMarkdownRenderer;
}

const COMPOSE_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "translate", priority: "primary" },
  { key: "Shift+Enter", compactKey: "S-Ent", label: "newline", priority: "secondary" },
  { key: "Ctrl+U", compactKey: "^U", label: "clear", priority: "optional" },
  { key: "Tab", label: "history", priority: "secondary" },
  { key: "Esc", label: "close", priority: "primary" },
];

const HISTORY_HINTS: readonly ActionHintItem[] = [
  { key: "Enter", label: "open", priority: "primary" },
  { key: "y", label: "copy", priority: "secondary" },
  { key: "i", label: "insert", priority: "secondary" },
  { key: "x", label: "clear", priority: "optional" },
  { key: "Tab", label: "back", priority: "secondary" },
  { key: "Esc", label: "close", priority: "primary" },
];

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function wrapPlainMultiline(text: string, width: number): string[] {
  const safeW = Math.max(1, width);
  const safeText = sanitizeTerminalMultilineText(text);
  if (!safeText) return [""];
  const out: string[] = [];
  for (const rawLine of safeText.split("\n")) {
    if (!rawLine) {
      out.push("");
      continue;
    }
    const wrapped = wrapTextWithAnsi(rawLine, safeW);
    if (wrapped.length === 0) out.push("");
    else out.push(...wrapped);
  }
  return out;
}

function computeBodyViewportRows(state: TranslatePanelState, terminalRows: number | undefined): number {
  const rows = resolvePositiveTerminalRows(terminalRows, 30);
  const chromeRows = state.notice ? 7 : 6;
  if (state.sizeMode === "tall") {
    return resolveAdaptivePanelViewport({
      terminalRows: rows,
      chromeRows,
      ratio: 0.85,
      minRows: 4,
      maxRows: 34,
      defaultRows: 18,
    });
  }
  return resolveAdaptivePanelViewport({
    terminalRows: rows,
    chromeRows,
    ratio: 0.62,
    minRows: 3,
    maxRows: 16,
    defaultRows: 10,
  });
}

function buildBrowseHints(state: TranslatePanelState): ActionHintItem[] {
  const isStreaming = state.status === "streaming";
  const hints: ActionHintItem[] = [
    { key: "y", label: "copy", priority: "primary" },
    { key: "i", label: "insert", priority: "primary" },
    { key: "v", label: state.viewMode === "compare" ? "result" : "compare", priority: "secondary" },
    { key: "d", label: "dir", priority: "secondary" },
    { key: "s", label: "swap", priority: "secondary" },
    { key: "e", label: "edit", priority: "optional" },
    { key: "n", label: "new", priority: "optional" },
    { key: "m", label: "model", priority: "optional" },
  ];
  if (state.replies.length > 1 && state.replyIndex >= 0) {
    hints.push({ key: "[/]", label: "reply", priority: "secondary" });
  }
  hints.push({
    key: "Shift+Tab",
    compactKey: "S-Tab",
    label: state.sizeMode === "tall" ? "compact" : "tall",
    priority: "optional",
  });
  hints.push({ key: "Esc", label: isStreaming ? "stop" : "close", priority: "primary" });
  return hints;
}

function pickFittedMetaRight(
  candidates: readonly string[],
  availWidth: number,
  theme: FooterThemeAdapter,
): string {
  for (const plain of candidates) {
    if (measureVisibleWidth(plain) <= availWidth) {
      return theme.fg("dim", plain);
    }
  }
  return "";
}

function renderTabBar(
  state: TranslatePanelState,
  width: number,
  theme: FooterThemeAdapter,
  rowIndex: number,
): { readonly line: string; readonly tabHits: readonly MouseHitBox<TranslatePanelTab>[] } {
  const tabHits: MouseHitBox<TranslatePanelTab>[] = [];
  const tabs: ReadonlyArray<{ readonly id: TranslatePanelTab; readonly label: string }> = [
    { id: "translate", label: "Translate" },
    { id: "history", label: `History (${state.historyEntries.length})` },
  ];
  let cursorX = 2;
  const parts: string[] = ["  "];
  for (let i = 0; i < tabs.length; i += 1) {
    const t = tabs[i]!;
    if (i > 0) { parts.push("  "); cursorX += 2; }
    const active = state.tab === t.id;
    const hovered = state.hoveredTab === t.id;
    const raw = active ? `[${t.label}]` : ` ${t.label} `;
    const styled = active
      ? theme.bold(theme.fg("accent", raw))
      : hovered ? theme.fg("text", raw) : theme.fg("muted", raw);
    const w = measureVisibleWidth(raw);
    if (cursorX < width) {
      tabHits.push({ row: rowIndex, startX: cursorX, endX: Math.min(width, cursorX + w), value: t.id });
    }
    parts.push(styled);
    cursorX += w;
  }

  const resolvedDir = state.resolvedTargetLang
    ? { sourceLang: state.resolvedSourceLang, targetLang: state.resolvedTargetLang, isAuto: state.targetMode === "auto" }
    : undefined;
  const dirLabel = formatDirectionModeLabel(state.targetMode, state.primaryLang, state.secondaryLang, resolvedDir);
  const replyBadge =
    state.origin === "reply" && state.replyIndex >= 0 && state.replies.length > 0
      ? ` · #${state.replyIndex + 1}/${state.replies.length}`
      : "";
  const modelText = sanitizeTerminalInlineText(state.usedModelRef || state.modelLabel);
  const shortDir = resolvedDir
    ? `${formatLangLabel(resolvedDir.sourceLang)}→${formatLangLabel(resolvedDir.targetLang)}`
    : `${formatLangLabel(state.targetMode)}`;
  const left = parts.join("");
  const avail = Math.max(0, width - cursorX - 2);
  const metaRight = pickFittedMetaRight(
    [
      `${dirLabel}${replyBadge} · ${state.style} · ${modelText} `,
      `${dirLabel}${replyBadge} · ${state.style} `,
      `${dirLabel}${replyBadge} `,
      `${dirLabel} `,
      `${shortDir} `,
    ],
    avail,
    theme,
  );
  return {
    line: clamp(metaRight ? alignRowWithDroppableHint(left, metaRight, width) : left, width),
    tabHits,
  };
}

function wrapSanitizedLinesWithCursor(textWithMarker: string, width: number): string[] {
  const safeW = Math.max(1, width);
  const out: string[] = [];
  for (const rawLine of textWithMarker.split("\n")) {
    if (!rawLine) { out.push(""); continue; }
    const wrapped = wrapTextWithAnsi(rawLine, safeW);
    if (wrapped.length === 0) out.push("");
    else out.push(...wrapped);
  }
  return out;
}

function sliceComposeWindow(wrapped: readonly string[], bodyRows: number, marker: string): readonly string[] {
  const limit = Math.max(1, bodyRows);
  if (wrapped.length <= limit) return wrapped;
  const cursorRow = marker ? wrapped.findIndex((l) => l.includes(marker)) : -1;
  if (cursorRow < 0) return wrapped.slice(-limit);
  const end = Math.min(wrapped.length, Math.max(limit, cursorRow + 1));
  return wrapped.slice(Math.max(0, end - limit), end);
}

function renderComposeBody(
  state: TranslatePanelState,
  width: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  focused: boolean,
): string[] {
  const innerW = Math.max(1, width - 4);
  const marker = focused ? CURSOR_MARKER : "";
  const lines: string[] = [];
  if (!state.sourceText) {
    lines.push(clamp(`  ${theme.fg("accent", "›")} ${marker}${theme.fg("dim", "Type or paste text to translate…")}`, width));
  } else {
    const safeCur = thisCursorSafe(state);
    // Sanitize slices BEFORE inserting CURSOR_MARKER so APC marker is preserved for terminal cursor/IME positioning.
    const before = sanitizeTerminalMultilineText(state.sourceText.slice(0, safeCur));
    const after = sanitizeTerminalMultilineText(state.sourceText.slice(safeCur));
    const wrapped = wrapSanitizedLinesWithCursor(`${before}${marker}${after}`, innerW);
    const visible = sliceComposeWindow(wrapped, bodyRows, marker);
    for (let i = 0; i < visible.length; i += 1) {
      const gutter = i === 0 ? theme.fg("accent", "›") : theme.fg("dim", "│");
      lines.push(clamp(`  ${gutter} ${theme.fg("text", visible[i]!)}`, width));
    }
  }
  while (lines.length < Math.min(3, bodyRows)) lines.push("");
  return lines;
}

function thisCursorSafe(state: TranslatePanelState): number {
  return Math.max(0, Math.min(state.sourceText.length, state.cursor));
}

function buildBrowseDocumentLines(
  state: TranslatePanelState,
  bodyWidth: number,
  theme: FooterThemeAdapter,
  renderBodyLines?: TranslateBodyMarkdownRenderer,
): string[] {
  const renderTranslated = (): string[] => {
    if (state.status === "error") {
      return wrapPlainMultiline(`Error: ${state.errorMessage}`, bodyWidth).map((l) => theme.fg("error", l));
    }
    if (state.status === "streaming" && !state.translatedText) {
      return [theme.fg("accent", "Translating…")];
    }
    if (!state.translatedText) {
      return [theme.fg("dim", "Press e to enter text, or run /tr <text>.")];
    }
    if (state.status === "done" && renderBodyLines) {
      const safe = sanitizeTerminalMultilineText(state.translatedText);
      return [...renderBodyLines(safe, bodyWidth, theme)];
    }
    const plain = wrapPlainMultiline(state.translatedText, bodyWidth).map((l) => theme.fg("text", l));
    if (state.status === "streaming" && plain.length > 0) {
      plain[plain.length - 1] = `${plain[plain.length - 1]}${theme.fg("accent", " ▍")}`;
    }
    return plain;
  };

  if (state.viewMode !== "compare") {
    return renderTranslated();
  }

  const rule = theme.fg("borderMuted", "─".repeat(Math.max(1, bodyWidth)));
  const srcLabel = theme.bold(
    theme.fg("muted", `Original (${formatLangLabel(state.resolvedSourceLang || "auto")})`),
  );
  const dstLabel = theme.bold(
    theme.fg("accent", `Translation (${formatLangLabel(state.resolvedTargetLang || state.targetMode)})`),
  );
  const srcLines = wrapPlainMultiline(state.sourceText, bodyWidth).map((l) => theme.fg("muted", l));
  const dstLines = renderTranslated();
  return [srcLabel, ...srcLines, rule, dstLabel, ...dstLines];
}

function renderBrowseBody(
  state: TranslatePanelState,
  width: number,
  bodyRows: number,
  theme: FooterThemeAdapter,
  renderBodyLines?: TranslateBodyMarkdownRenderer,
): string[] {
  const bodyWidth = Math.max(1, width - 4);
  const docLines = buildBrowseDocumentLines(state, bodyWidth, theme, renderBodyLines);
  const maxScroll = Math.max(0, docLines.length - bodyRows);
  state.setScrollBounds(maxScroll, bodyRows);
  const slice = docLines.slice(state.scrollOffset, state.scrollOffset + bodyRows);
  const out = slice.map((l) => clamp(`  ${l}`, width));
  if (docLines.length > bodyRows) {
    const startLine = state.scrollOffset + 1;
    const endLine = Math.min(docLines.length, state.scrollOffset + slice.length);
    const pct = maxScroll > 0 ? Math.round((state.scrollOffset / maxScroll) * 100) : 100;
    const scrollInfo = theme.fg("dim", `  lines ${startLine}-${endLine}/${docLines.length} (${pct}%)`);
    out.push(clamp(scrollInfo, width));
  }
  return out;
}

function renderHistoryRow(
  entry: TranslateHistoryEntry,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const dir = `${formatLangLabel(entry.sourceLang)}→${formatLangLabel(entry.targetLang)}`;
  const dirStyled = focused ? theme.bold(theme.fg("accent", dir)) : theme.fg("dim", dir);
  const tag = entry.origin === "reply" ? "[reply]" : entry.origin === "draft" ? "[draft]" : "";
  const tagStyled = tag ? ` ${theme.fg("dim", tag)}` : "";
  const head = ` ${cursor} ${dirStyled}${tagStyled}  `;
  const remain = Math.max(1, width - measureVisibleWidth(head));
  const rawPreview = sanitizeTerminalInlineText(entry.translatedText.split("\n").find((l) => l.trim()) ?? entry.sourceText);
  const preview = truncateAnsiToWidth(rawPreview, remain, "…");
  return clamp(`${head}${theme.fg(focused ? "text" : "muted", preview)}`, width);
}

function renderHistoryBody(
  state: TranslatePanelState,
  width: number,
  bodyRows: number,
  startRowOffset: number,
  theme: FooterThemeAdapter,
  options?: TranslatePanelRenderOptions,
): { readonly lines: string[]; readonly rowMap: ReadonlyMap<number, number> } {
  const rowMap = new Map<number, number>();
  state.setHistoryViewportRows(bodyRows);
  if (state.historyEntries.length === 0) {
    return {
      lines: [clamp(`  ${theme.fg("muted", "No translations in this session yet (history is in-memory only).")}`, width)],
      rowMap,
    };
  }
  const win = computeBoundedListWindow(state.historyEntries.length, state.historyIndex, bodyRows, options?.windowStart);
  options?.onWindowStart?.(win.start);
  const lines: string[] = [];
  for (let i = win.start; i < win.end; i += 1) {
    const entry = state.historyEntries[i]!;
    rowMap.set(startRowOffset + lines.length, i);
    lines.push(renderHistoryRow(entry, i === state.historyIndex, width, theme));
  }
  return { lines, rowMap };
}

export function renderTranslatePanel(
  state: TranslatePanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: TranslatePanelRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];

  const titleSuffix = state.status === "streaming" ? " · Translating…" : "";
  const title = `Translate${titleSuffix}`;
  const lines: string[] = [renderPanelDivider(title, safeWidth, theme)];
  const tabRowIndex = lines.length;
  const tabBar = renderTabBar(state, safeWidth, theme, tabRowIndex);
  lines.push(tabBar.line, "");

  const bodyRows = computeBodyViewportRows(state, options?.terminalRows);
  let rowMap: ReadonlyMap<number, number> = new Map();

  if (state.tab === "history") {
    const rendered = renderHistoryBody(state, safeWidth, bodyRows, lines.length, theme, options);
    lines.push(...rendered.lines);
    rowMap = rendered.rowMap;
  } else if (state.mode === "compose") {
    lines.push(...renderComposeBody(state, safeWidth, bodyRows, theme, options?.focused === true));
  } else {
    lines.push(...renderBrowseBody(state, safeWidth, bodyRows, theme, options?.renderBodyLines));
  }

  if (state.notice) {
    const color = state.notice.level === "error" ? "error" : state.notice.level === "warning" ? "warning" : "accent";
    lines.push(clamp(`  ${theme.fg(color, state.notice.text)}`, safeWidth));
  }

  lines.push("");
  const hintItems =
    state.tab === "history" ? HISTORY_HINTS : state.mode === "compose" ? COMPOSE_HINTS : buildBrowseHints(state);
  const hintRowIndex = lines.length;
  const hintRes = renderFittedActionHintsWithHits(hintItems, safeWidth, theme, hintRowIndex, "  ");
  lines.push(clamp(hintRes.line, safeWidth));
  lines.push(renderPanelBottomRule(safeWidth, theme));

  const sizeToggleHits = hintRes.hits.filter((h) => h.value === "Shift+Tab" || h.value === "S-Tab");
  options?.onHitMap?.({
    headerRow: 0,
    canResize: true,
    tabHits: tabBar.tabHits,
    rowMap,
    sizeToggleHits,
  });
  return lines;
}
