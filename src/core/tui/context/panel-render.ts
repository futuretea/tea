import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRow, alignRowWithDroppableHint } from "../row-layout.js";
import {
  type FooterThemeAdapter,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import type {
  ContextViewerHitMap,
  ContextViewerPanelState,
  ContextViewerRenderOptions,
} from "./panel-state.js";
import type { ContextViewerCategory, ContextViewerItem, ContextViewerSnapshot } from "./snapshot.js";
import { renderShakeTabView } from "./shake-render.js";
import { renderContextTabDivider, renderUsageTabView } from "./usage-render.js";

export type { ContextViewerRenderOptions };

const DEFAULT_LIST_ROWS = 10;
const DEFAULT_DETAIL_ROWS = 14;
const BAR_CHARS = ["█", "▓", "▒", "░"] as const;
const BAR_COLORS = ["accent", "success", "warning", "muted"] as const;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function renderUsageBar(snapshot: ContextViewerSnapshot, percent: number, barWidth: number, theme: FooterThemeAdapter): string {
  if (barWidth < 6) return "";
  const totalEst = Math.max(1, snapshot.estimatedTotalTokens);
  const filledCells = percent > 0 ? Math.min(barWidth, Math.max(1, Math.round(barWidth * percent / 100))) : 0;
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
  if (nonEmpty.length === 0 && filledCells > 0) {
    bar = theme.fg("accent", "█".repeat(filledCells));
    usedCells = filledCells;
  }
  const emptyCells = barWidth - usedCells;
  if (emptyCells > 0) bar += theme.fg("dim", "·".repeat(emptyCells));
  return `[${bar}]`;
}

const SHORT_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  system_prompt: "System",
  instruction_files: "Rules",
  skills: "Skills",
  tools: "Tools",
  messages: "Msgs",
  thinking: "Think",
  tool_io: "Tool I/O",
  summaries: "Summary",
};

function renderBarLegend(snapshot: ContextViewerSnapshot, width: number, theme: FooterThemeAdapter): string {
  const nonEmpty = snapshot.categories.filter((c) => c.estimatedTokens > 0);
  if (nonEmpty.length === 0) return "";
  const totalEst = Math.max(1, snapshot.estimatedTotalTokens);
  const maxWidth = Math.max(1, width - 2);
  const parts: string[] = [];
  let usedW = 0;

  for (let i = 0; i < nonEmpty.length && parts.length < 4; i += 1) {
    const cat = nonEmpty[i]!;
    const pct = Math.round((cat.estimatedTokens / totalEst) * 100);
    const shortName = SHORT_CATEGORY_LABELS[cat.id] ?? cat.label;
    const glyph = theme.fg(BAR_COLORS[i % BAR_COLORS.length]!, BAR_CHARS[i % BAR_CHARS.length]!);
    const seg = `${glyph} ${theme.fg("dim", `${shortName} ${pct}%`)}`;
    const segW = measureVisibleWidth(seg);
    const nextW = usedW === 0 ? segW : usedW + 2 + segW;
    if (nextW > maxWidth) break;
    parts.push(seg);
    usedW = nextW;
  }
  return parts.length > 0 ? `  ${parts.join("  ")}` : "";
}

function renderOverviewHeader(snapshot: ContextViewerSnapshot, width: number, theme: FooterThemeAdapter): string[] {
  const { usage, activeToolCount, inactiveToolCount } = snapshot;
  const estimated = usage?.tokens == null;
  const used = usage?.tokens ?? snapshot.estimatedTotalTokens;
  const prefix = estimated ? "~" : "";
  const usedLabel = prefix + formatCompactTokens(used);
  const lines: string[] = [];
  if (usage && usage.contextWindow > 0) {
    const percent = usage.percent ?? (used / usage.contextWindow) * 100;
    const remaining = Math.max(0, usage.contextWindow - used);
    const label = `${usedLabel} / ${formatCompactTokens(usage.contextWindow)} tok (${percent.toFixed(1)}%${estimated ? " est" : ""})`;
    const remColor = percent >= 90 ? "error" : percent >= 70 ? "warning" : "accent";
    const compactTip = percent >= 70 && width >= 72 ? " · /compact" : "";
    const right = theme.fg(remColor, `${prefix}${formatCompactTokens(remaining)} remaining${compactTip}`);
    lines.push(alignRowWithDroppableHint(`  ${theme.bold(theme.fg("text", label))}`, right, width));
    const bar = renderUsageBar(snapshot, percent, Math.min(48, width - 8), theme);
    if (bar) lines.push(`  ${bar}`);
    const legend = renderBarLegend(snapshot, width, theme);
    if (legend) lines.push(legend);
  } else {
    const label = `${usedLabel} tok${estimated ? " (est)" : ""}`;
    lines.push(clamp(`  ${theme.bold(theme.fg("text", label))}${theme.fg("muted", " · Capacity unknown")}`, width));
  }
  const tools = `${activeToolCount} active tools${inactiveToolCount ? ` (${inactiveToolCount} inactive)` : ""}`;
  lines.push(alignRowWithDroppableHint(`  ${theme.fg("muted", snapshot.modelLabel)}`, theme.fg("dim", tools), width));
  return lines;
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
  // Leave room for the transcript and a detailed footer, including its optional status row.
  const chromeRows = headerLines.length + 6;
  const budget = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 0,
    ratio: 0.55,
    minRows: chromeRows + 5,
    maxRows: chromeRows + 16,
    defaultRows: chromeRows + DEFAULT_LIST_ROWS,
  });
  const compact = budget < chromeRows + 3;
  const compactRows = Math.min(budget, (options?.terminalRows ?? Infinity) - 4);
  const maxListRows = compact ? Math.max(1, compactRows - 3) : budget - chromeRows;
  state.setListViewportRows(maxListRows);
  const win = computeBoundedListWindow(categories.length, snap.categoryIndex, maxListRows, state.getOverviewWindowStart());
  state.setOverviewWindowStart(win.start);

  const tabBar = renderContextTabDivider("context", snap.hoveredTab, width, theme);
  const lines = [tabBar.line, headerLines[0]!];
  if (!compact) lines.push(...headerLines.slice(1), "");
  const rowMap = new Map<number, number>();
  const reportedTokens = snap.data.usage?.tokens ?? null;
  if (maxListRows >= 3 && win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    lines.push(renderOverviewRow(categories[i]!, i === snap.categoryIndex, snap.data.estimatedTotalTokens, reportedTokens, width, theme));
  }
  if (maxListRows >= 3 && win.end < categories.length) lines.push(clamp(`  ${theme.fg("dim", `… ${categories.length - win.end} below`)}`, width));
  options?.onHitMap?.({ rowMap, tabHits: tabBar.tabHits });

  const legend =
    reportedTokens !== null
      ? "Totals scaled to usage; item details are local estimates."
      : "Local estimates until the next model reply.";
  if (!compact) lines.push(clamp(`  ${theme.fg("dim", legend)}`, width), "");

  const canOpen = (snap.selectedCategory?.items.length ?? 0) > 0;
  const hints: ActionHintItem[] = [
    { key: "Tab", label: "shake", priority: "secondary" },
    { key: "↑↓", label: "move", priority: "optional" },
    ...(canOpen ? [{ key: "Enter", label: "inspect", priority: "primary" as const }] : []),
    { key: "Esc", label: "close", priority: "primary" },
  ];
  lines.push(renderFittedActionHints(hints, width, theme));
  if (!compact) lines.push(renderPanelBottomRule(width, theme));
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
  if (state.snapshot.tab === "shake") {
    return renderShakeTabView(state, safeWidth, theme, options);
  }
  if (state.snapshot.tab === "usage") {
    return renderUsageTabView(state, safeWidth, theme, options);
  }
  const view = state.snapshot.view;
  if (view === "detail") return renderDetailView(state, safeWidth, theme, options);
  if (view === "category") return renderCategoryView(state, safeWidth, theme, options);
  return renderOverviewView(state, safeWidth, theme, options);
}
