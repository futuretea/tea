import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRow } from "../row-layout.js";
import {
  type FooterThemeAdapter,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import type {
  ContextViewerHitMap,
  ContextViewerPanelState,
} from "./panel-state.js";
import type { ContextViewerCategory, ContextViewerItem, ContextViewerSnapshot } from "./snapshot.js";

const DEFAULT_LIST_ROWS = 10;
const DEFAULT_DETAIL_ROWS = 14;
const BAR_CHARS = ["█", "▓", "▒", "░"] as const;
const BAR_COLORS = ["accent", "success", "warning", "muted"] as const;

export interface ContextViewerRenderOptions {
  readonly terminalRows?: number;
  readonly onHitMap?: (map: ContextViewerHitMap) => void;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function computeUsageFillCells(snapshot: ContextViewerSnapshot, barWidth: number): number {
  if (snapshot.estimatedTotalTokens <= 0) return 0;
  const windowSize = snapshot.usage?.contextWindow ?? 0;
  if (windowSize <= 0) return barWidth;
  const used = snapshot.usage?.tokens ?? snapshot.estimatedTotalTokens;
  const fraction = Math.min(1, Math.max(0, used / windowSize));
  return Math.max(1, Math.round(barWidth * fraction));
}

function renderUsageBar(snapshot: ContextViewerSnapshot, barWidth: number, theme: FooterThemeAdapter): string {
  if (barWidth < 6) return "";
  const totalEst = Math.max(1, snapshot.estimatedTotalTokens);
  const filledCells = computeUsageFillCells(snapshot, barWidth);
  const nonEmpty = snapshot.categories.filter((c) => c.estimatedTokens > 0);
  let bar = "";
  let usedCells = 0;

  for (let i = 0; i < nonEmpty.length && usedCells < filledCells; i += 1) {
    const remaining = filledCells - usedCells;
    const rawCells = Math.round((nonEmpty[i]!.estimatedTokens / totalEst) * filledCells);
    const cells = i === nonEmpty.length - 1 ? remaining : Math.min(remaining, rawCells);
    if (cells <= 0) continue;
    bar += theme.fg(BAR_COLORS[i % BAR_COLORS.length]!, BAR_CHARS[i % BAR_CHARS.length]!.repeat(cells));
    usedCells += cells;
  }
  const emptyCells = barWidth - usedCells;
  if (emptyCells > 0) bar += theme.fg("dim", "·".repeat(emptyCells));
  return `[${bar}]`;
}

function renderOverviewHeader(snapshot: ContextViewerSnapshot, width: number, theme: FooterThemeAdapter): string[] {
  const usage = snapshot.usage;
  let usageLabel: string;
  if (usage && usage.tokens !== null && usage.contextWindow > 0) {
    const pct = usage.percent !== null ? `${usage.percent.toFixed(1)}%` : `${((usage.tokens / usage.contextWindow) * 100).toFixed(1)}%`;
    usageLabel = `${formatCompactTokens(usage.tokens)} / ${formatCompactTokens(usage.contextWindow)} tok (${pct})`;
  } else if (usage && usage.contextWindow > 0) {
    usageLabel = `~${formatCompactTokens(snapshot.estimatedTotalTokens)} / ${formatCompactTokens(usage.contextWindow)} tok (est)`;
  } else {
    usageLabel = `~${formatCompactTokens(snapshot.estimatedTotalTokens)} tok (est)`;
  }
  const toolSuffix =
    snapshot.inactiveToolCount > 0
      ? `${snapshot.activeToolCount} active tools (${snapshot.inactiveToolCount} inactive)`
      : `${snapshot.activeToolCount} active tools`;
  const left = `  ${theme.bold(theme.fg("text", snapshot.modelLabel))}  ${theme.fg("muted", usageLabel)}`;
  const right = theme.fg("dim", toolSuffix);
  const barWidth = Math.max(0, Math.min(44, width - 8));
  const bar = renderUsageBar(snapshot, barWidth, theme);
  return [
    clamp(alignRow(left, right, width), width),
    ...(bar ? [clamp(`  ${bar}`, width)] : []),
  ];
}

function renderOverviewRow(
  cat: ContextViewerCategory,
  focused: boolean,
  totalEst: number,
  reportedTokens: number | null,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const empty = cat.items.length === 0;
  const labelColor = empty ? "dim" : focused ? "accent" : "text";
  const label = focused && !empty ? theme.bold(theme.fg("accent", cat.label)) : theme.fg(labelColor, cat.label);
  const countTag = theme.fg("dim", `(${cat.items.length})`);
  const share = totalEst > 0 ? (cat.estimatedTokens / totalEst) * 100 : 0;
  const displayTok =
    reportedTokens !== null && totalEst > 0
      ? Math.round((cat.estimatedTokens / totalEst) * reportedTokens)
      : cat.estimatedTokens;
  const right = theme.fg(
    empty ? "dim" : focused ? "text" : "muted",
    `~${formatCompactTokens(displayTok)} tok · ${share.toFixed(1)}%`,
  );
  return clamp(alignRow(` ${cursor} ${label} ${countTag}`, right, width), width);
}

function renderOverviewView(
  state: ContextViewerPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ContextViewerRenderOptions,
): string[] {
  const snap = state.snapshot;
  const headerLines = renderOverviewHeader(snap.data, width, theme);
  const categories = snap.data.categories;
  const maxListRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: headerLines.length + 6,
    ratio: 0.55,
    minRows: 4,
    maxRows: 16,
    defaultRows: DEFAULT_LIST_ROWS,
  });
  state.setListViewportRows(maxListRows);
  const win = computeBoundedListWindow(categories.length, snap.categoryIndex, maxListRows, state.getOverviewWindowStart());
  state.setOverviewWindowStart(win.start);

  const lines: string[] = [
    renderPanelDivider("Context Breakdown", width, theme),
    ...headerLines,
    "",
  ];
  const baseRow = lines.length;
  const rowMap = new Map<number, number>();
  const reportedTokens = snap.data.usage?.tokens ?? null;
  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(baseRow + (lines.length - baseRow), i);
    lines.push(renderOverviewRow(categories[i]!, i === snap.categoryIndex, snap.data.estimatedTotalTokens, reportedTokens, width, theme));
  }
  if (win.end < categories.length) lines.push(clamp(`  ${theme.fg("dim", `… ${categories.length - win.end} below`)}`, width));
  options?.onHitMap?.({ rowMap });

  const legend =
    reportedTokens !== null
      ? "Category totals scaled to reported usage; item details show unscaled local estimates."
      : "Local CJK-aware token estimates (provider usage reported after first reply).";
  lines.push(clamp(`  ${theme.fg("dim", legend)}`, width));

  const canOpen = (snap.selectedCategory?.items.length ?? 0) > 0;
  const hints: ActionHintItem[] = [
    { key: "↑↓", label: "move", priority: "optional" },
    ...(canOpen ? [{ key: "Enter", label: "inspect", priority: "primary" as const }] : []),
    { key: "Esc", label: "close", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, width, theme), renderPanelBottomRule(width, theme));
  return lines;
}

function renderItemRow(item: ContextViewerItem, focused: boolean, width: number, theme: FooterThemeAdapter): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const title = focused ? theme.bold(theme.fg("accent", item.label)) : theme.fg("text", item.label);
  const sub = item.sublabel ? `  ${theme.fg("dim", item.sublabel)}` : "";
  const right = theme.fg(focused ? "text" : "muted", `~${formatCompactTokens(item.estimatedTokens)} tok`);
  return clamp(alignRow(` ${cursor} ${title}${sub}`, right, width), width);
}

function renderCategoryView(
  state: ContextViewerPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ContextViewerRenderOptions,
): string[] {
  const snap = state.snapshot;
  const cat = snap.selectedCategory;
  if (!cat) return renderOverviewView(state, width, theme, options);
  const items = snap.sortedItems;
  const maxListRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 6,
    ratio: 0.6,
    minRows: 4,
    maxRows: 24,
    defaultRows: DEFAULT_LIST_ROWS,
  });
  state.setListViewportRows(maxListRows);
  const win = computeBoundedListWindow(items.length, snap.itemIndex, maxListRows, state.getItemWindowStart());
  state.setItemWindowStart(win.start);

  const sortTag = snap.sortMode === "tokens" ? "by tokens" : "chronological";
  const headerMeta = `${items.length} items · ~${formatCompactTokens(cat.estimatedTokens)} tok (est) · ${sortTag}`;
  const lines: string[] = [
    renderPanelDivider(`Context · ${cat.label}`, width, theme),
    clamp(`  ${theme.fg("dim", headerMeta)}`, width),
    "",
  ];
  const rowMap = new Map<number, number>();
  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    lines.push(renderItemRow(items[i]!, i === snap.itemIndex, width, theme));
  }
  if (win.end < items.length) lines.push(clamp(`  ${theme.fg("dim", `… ${items.length - win.end} below`)}`, width));
  options?.onHitMap?.({ rowMap });

  const hints: ActionHintItem[] = [
    { key: "↑↓", label: "move", priority: "optional" },
    ...(items.length > 0 ? [{ key: "Enter", label: "view", priority: "primary" as const }] : []),
    { key: "o", label: snap.sortMode === "tokens" ? "order" : "tokens", priority: "secondary" },
    { key: "Esc", label: "back", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, width, theme), renderPanelBottomRule(width, theme));
  return lines;
}

function buildDetailBodyLines(item: ContextViewerItem, bodyWidth: number, theme: FooterThemeAdapter): string[] {
  if (!item.detailText) return [theme.fg("dim", "(empty)")];
  const out: string[] = [];
  for (const rawLine of item.detailText.split("\n")) {
    const trimmedEnd = rawLine.trimEnd();
    if (!trimmedEnd) {
      out.push("");
      continue;
    }
    out.push(...wrapTextWithAnsi(theme.fg("text", trimmedEnd), bodyWidth));
  }
  return out;
}

function renderDetailView(
  state: ContextViewerPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ContextViewerRenderOptions,
): string[] {
  const snap = state.snapshot;
  const cat = snap.selectedCategory;
  const item = snap.selectedItem;
  if (!cat || !item) return renderCategoryView(state, width, theme, options);

  const bodyWidth = Math.max(12, width - 4);
  const viewportRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 6,
    ratio: 0.72,
    minRows: 4,
    maxRows: 48,
    defaultRows: DEFAULT_DETAIL_ROWS,
  });
  const allLines = state.getDetailBodyLines(item, bodyWidth, theme, () => buildDetailBodyLines(item, bodyWidth, theme));
  const maxScroll = Math.max(0, allLines.length - viewportRows);
  state.setDetailMaxScroll(maxScroll, viewportRows);
  const start = state.snapshot.detailScroll;
  const visible = allLines.slice(start, start + viewportRows);
  const rangeTag =
    allLines.length > viewportRows ? ` (${start + 1}-${Math.min(allLines.length, start + viewportRows)}/${allLines.length})` : "";
  const metaParts = [
    `~${formatCompactTokens(item.estimatedTokens)} tok (unscaled)`,
    `${item.charCount.toLocaleString("en-US")} chars`,
    item.sublabel,
  ].filter(Boolean);

  options?.onHitMap?.({ rowMap: new Map() });
  const lines: string[] = [
    renderPanelDivider(`${cat.label} · ${item.label}${rangeTag}`, width, theme),
    clamp(`  ${theme.fg("dim", metaParts.join(" · "))}`, width),
    "",
  ];
  for (const line of visible) lines.push(clamp(`  ${line}`, width));

  const hints: ActionHintItem[] = [
    { key: "↑↓/PgUp/PgDn", compactKey: "↑↓", label: "scroll", priority: "optional" },
    { key: "g/End", label: "top/end", priority: "optional" },
    { key: "Esc", label: "back", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, width, theme), renderPanelBottomRule(width, theme));
  return lines;
}

export function renderContextViewerPanel(
  state: ContextViewerPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ContextViewerRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const view = state.snapshot.view;
  if (view === "detail") return renderDetailView(state, safeWidth, theme, options);
  if (view === "category") return renderCategoryView(state, safeWidth, theme, options);
  return renderOverviewView(state, safeWidth, theme, options);
}
