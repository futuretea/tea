import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRow, alignRowWithDroppableHint } from "../row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import type {
  ContextViewerPanelState,
  ContextViewerRenderOptions,
  ContextViewerTab,
} from "./panel-state.js";
import type { SessionCacheStepSample, SessionUsageAnalytics, SessionUsageSourceGroup } from "./usage-analytics.js";

const DEFAULT_USAGE_LIST_ROWS = 8;
const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.000";
  if (cost < 0.0005) return "<$0.001";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(3)}`;
}

function isSourceExpandable(src: SessionUsageSourceGroup | undefined): boolean {
  if (!src) return false;
  return src.details.length > 1 || (src.details.length === 1 && src.details[0]!.label !== src.label);
}

function renderTabPill(
  tab: ContextViewerTab,
  label: string,
  activeTab: ContextViewerTab,
  hoveredTab: ContextViewerTab | null,
  theme: FooterThemeAdapter,
): { readonly styled: string; readonly w: number } {
  const active = activeTab === tab;
  const plain = `${active ? "● " : ""}${label}`;
  const styled = active
    ? theme.bold(theme.fg("accent", plain))
    : hoveredTab === tab
      ? theme.bold(theme.fg("text", plain))
      : theme.fg("muted", plain);
  return { styled, w: measureVisibleWidth(plain) };
}

export function renderContextTabDivider(
  activeTab: ContextViewerTab,
  hoveredTab: ContextViewerTab | null,
  width: number,
  theme: FooterThemeAdapter,
): { readonly line: string; readonly tabHits: readonly MouseHitBox<ContextViewerTab>[] } {
  const safeWidth = Math.max(1, Math.floor(width));
  const compactLabels = safeWidth < 60;
  const tabs: ReadonlyArray<{ readonly id: ContextViewerTab; readonly label: string }> = [
    { id: "context", label: compactLabels ? "Context" : "Context Breakdown" },
    { id: "shake", label: "Shake" },
    { id: "usage", label: compactLabels ? "Usage" : "Usage & Cache" },
  ];
  const pills = tabs.map((t) => ({ id: t.id, ...renderTabPill(t.id, t.label, activeTab, hoveredTab, theme) }));

  const lead = ` ${theme.fg("borderMuted", "╌")} `;
  const sep = theme.fg("dim", "  ·  ");
  const sepW = 5;
  let cursor = 3;
  const hits: MouseHitBox<ContextViewerTab>[] = [];
  for (let i = 0; i < pills.length; i += 1) {
    if (i > 0) cursor += sepW;
    const startX = cursor;
    cursor += pills[i]!.w;
    hits.push({ row: 0, startX, endX: cursor, value: pills[i]!.id });
  }

  if (cursor <= safeWidth) {
    const tailLen = Math.max(0, safeWidth - cursor - 1);
    const tail = tailLen > 0 ? ` ${theme.fg("borderMuted", "─".repeat(tailLen))}` : "";
    return {
      line: `${lead}${pills.map((p) => p.styled).join(sep)}${tail}`,
      tabHits: hits,
    };
  }

  const single = pills.find((p) => p.id === activeTab) ?? pills[0]!;
  const tailLen = Math.max(0, safeWidth - 3 - single.w - 1);
  const tail = tailLen > 0 ? ` ${theme.fg("borderMuted", "─".repeat(tailLen))}` : "";
  return {
    line: clamp(`${lead}${single.styled}${tail}`, safeWidth),
    tabHits: [{ row: 0, startX: 3, endX: Math.min(safeWidth, 3 + single.w), value: activeTab }],
  };
}

function renderTrendSparkline(steps: readonly SessionCacheStepSample[], theme: FooterThemeAdapter): string {
  let bars = "";
  for (const step of steps) {
    if (step.cold) {
      bars += theme.fg("dim", "░");
      continue;
    }
    if (step.hitRate === undefined) {
      bars += theme.fg("dim", "·");
      continue;
    }
    const clamped = Math.max(0, Math.min(100, step.hitRate));
    const idx = Math.min(SPARK_BLOCKS.length - 1, Math.floor((clamped / 100) * SPARK_BLOCKS.length));
    const color: FooterThemeColor = step.avoidableMiss || clamped < 40 ? "warning" : clamped >= 75 ? "success" : "accent";
    bars += theme.fg(color, SPARK_BLOCKS[idx]!);
  }
  return bars;
}

function renderCacheSplitLine(usage: SessionUsageAnalytics, width: number, theme: FooterThemeAdapter): string {
  if (!usage.hasCacheActivity || usage.cumulativeCacheHitRate === undefined) {
    return clamp(`  ${theme.fg("dim", "Prompt cache: no cache activity reported for this session.")}`, width);
  }
  const hitColor: FooterThemeColor =
    usage.cumulativeCacheHitRate >= 70 ? "success" : usage.cumulativeCacheHitRate >= 40 ? "accent" : "warning";
  const mc = usage.mainCacheTotals;
  const labelPrefix = usage.sidecarRequests > 0 ? "Main cached " : "Cached ";
  const writeNote = mc.cacheWrite > 0 ? ` (W ${formatCompactTokens(mc.cacheWrite)})` : "";
  const left =
    `  ${theme.fg("dim", labelPrefix)}${theme.fg(hitColor, `${formatCompactTokens(mc.cacheRead)} (${usage.cumulativeCacheHitRate.toFixed(1)}%)`)}`
    + `${theme.fg("dim", " · Uncached ")}${theme.fg("muted", `${formatCompactTokens(mc.uncachedInput)}${writeNote}`)}`;
  const right =
    usage.steadyCacheHitRate !== undefined
      ? `${theme.fg("dim", "steady ")}${theme.fg(usage.steadyCacheHitRate >= 70 ? "success" : "warning", `${usage.steadyCacheHitRate.toFixed(1)}%`)}`
      : theme.fg("dim", usage.latestIsCold ? "cold start" : "");
  return alignRowWithDroppableHint(left, right, width);
}

function renderCacheWasteLine(usage: SessionUsageAnalytics, width: number, theme: FooterThemeAdapter): string | undefined {
  const { cacheWaste, latestPrefixDrift } = usage;
  if (cacheWaste.missedTokens <= 0 && !latestPrefixDrift) return undefined;
  const reason = cacheWaste.latestMissReason
    ? ` · ${cacheWaste.latestMissReason}`
    : latestPrefixDrift
      ? ` · prefix changed (${latestPrefixDrift})`
      : "";
  if (cacheWaste.missedTokens <= 0) {
    return clamp(`  ${theme.fg("warning", `△ Prefix changed (${latestPrefixDrift})`)}`, width);
  }
  const missLabel = cacheWaste.missCount === 1 ? "1 miss" : `${cacheWaste.missCount} misses`;
  const costStr = cacheWaste.missedCost >= 0.0005 ? `${formatUsd(cacheWaste.missedCost)}, ` : "";
  const text = `△ Cache re-billed: ${formatCompactTokens(cacheWaste.missedTokens)} tok (${costStr}${missLabel})${reason}`;
  return clamp(`  ${theme.fg("warning", text)}`, width);
}

function renderCostBreakdownLine(usage: SessionUsageAnalytics, width: number, theme: FooterThemeAdapter): string | undefined {
  if (usage.totals.cost <= 0 || (usage.subagentRequests === 0 && usage.auxiliaryRequests === 0)) return undefined;
  const parts = [
    `${theme.fg("dim", "Main ")}${theme.fg("text", formatUsd(usage.mainTotals.cost))}`,
    `${theme.fg("dim", "Subagents ")}${theme.fg("muted", formatUsd(usage.subagentTotals.cost))}`,
    `${theme.fg("dim", "Auxiliary ")}${theme.fg("muted", formatUsd(usage.auxiliaryTotals.cost))}`,
  ];
  return clamp(`  ${theme.fg("dim", "Cost split ")}${parts.join(theme.fg("dim", " · "))}`, width);
}

function renderUsageHeaderLines(usage: SessionUsageAnalytics | undefined, width: number, theme: FooterThemeAdapter): string[] {
  if (!usage || usage.totals.totalTokens <= 0) {
    return [clamp(`  ${theme.fg("muted", "No model usage recorded in this session yet.")}`, width)];
  }
  const { totals } = usage;
  const costTag = totals.cost > 0 ? ` · ${formatUsd(totals.cost)}` : "";
  const leftSummary = `  ${theme.bold(theme.fg("text", `Session ${formatCompactTokens(totals.totalTokens)} tok${costTag}`))}`;
  const rightSplit = theme.fg("muted", `prompt ${formatCompactTokens(totals.promptTokens)} · out ${formatCompactTokens(totals.output)}`);
  const lines = [alignRowWithDroppableHint(leftSummary, rightSplit, width)];
  const costSplitLine = renderCostBreakdownLine(usage, width, theme);
  if (costSplitLine) lines.push(costSplitLine);
  lines.push(renderCacheSplitLine(usage, width, theme));

  const wasteLine = renderCacheWasteLine(usage, width, theme);
  if (wasteLine) lines.push(wasteLine);

  if (usage.hasCacheActivity && usage.recentSteps.length >= 2) {
    const leftTrend = `  ${theme.fg("dim", "Cache trend ")}${renderTrendSparkline(usage.recentSteps, theme)}`;
    const rightLegend = theme.fg("dim", `last ${usage.recentSteps.length} main calls · ░ cold`);
    lines.push(alignRowWithDroppableHint(leftTrend, rightLegend, width));
  }
  return lines;
}

function renderSourceRow(
  src: SessionUsageSourceGroup,
  focused: boolean,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const caret = isSourceExpandable(src) ? theme.fg("dim", expanded ? "▾ " : "▸ ") : "  ";
  const badge = src.category === "main" ? theme.fg("accent", "Main") : theme.fg("muted", "Side");
  const name = focused ? theme.bold(theme.fg("accent", src.label)) : theme.fg("text", src.label);
  const reqTag = theme.fg("dim", `(${src.requests})`);
  const hitStr = src.hitRate !== undefined ? ` · ${Math.round(src.hitRate)}% hit` : "";
  const costStr = src.cost > 0 ? ` · ${formatUsd(src.cost)}` : "";
  const right = theme.fg(focused ? "text" : "muted", `${formatCompactTokens(src.totalTokens)} tok${hitStr}${costStr}`);
  return clamp(alignRow(` ${cursor} ${caret}${badge} ${name} ${reqTag}`, right, width), width);
}

type FlatUsageRow =
  | { readonly kind: "source"; readonly sourceIndex: number; readonly src: SessionUsageSourceGroup; readonly expanded: boolean }
  | { readonly kind: "detail"; readonly detail: SessionUsageSourceGroup["details"][number] };

function buildFlatSourceRows(
  sources: readonly SessionUsageSourceGroup[],
  expandedIds: ReadonlySet<string>,
  compact: boolean,
  selectedSourceIndex: number,
): { readonly rows: readonly FlatUsageRow[]; readonly selectedFlatIdx: number } {
  const rows: FlatUsageRow[] = [];
  let selectedFlatIdx = 0;
  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i]!;
    const expanded = !compact && expandedIds.has(src.id);
    if (i === selectedSourceIndex) selectedFlatIdx = rows.length;
    rows.push({ kind: "source", sourceIndex: i, src, expanded });
    if (!expanded) continue;
    for (const detail of src.details) rows.push({ kind: "detail", detail });
  }
  return { rows, selectedFlatIdx };
}

function appendSourceListRows(params: {
  readonly state: ContextViewerPanelState;
  readonly sources: readonly SessionUsageSourceGroup[];
  readonly maxListRows: number;
  readonly compact: boolean;
  readonly width: number;
  readonly theme: FooterThemeAdapter;
  readonly lines: string[];
  readonly rowMap: Map<number, number>;
}): void {
  const { state, sources, maxListRows, compact, width, theme, lines, rowMap } = params;
  const snap = state.snapshot;
  if (sources.length === 0) {
    if (!compact) lines.push(clamp(`  ${theme.fg("dim", "Main and sidecar (subagent / advisor / compaction / btw) usage will appear here.")}`, width));
    return;
  }
  const { rows, selectedFlatIdx } = buildFlatSourceRows(sources, snap.expandedSourceIds, compact, snap.usageSourceIndex);
  const win = computeBoundedListWindow(rows.length, selectedFlatIdx, maxListRows, state.getUsageWindowStart());
  state.setUsageWindowStart(win.start);

  if (maxListRows >= 3 && win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    const row = rows[i]!;
    if (row.kind === "source") {
      rowMap.set(lines.length, row.sourceIndex);
      lines.push(renderSourceRow(row.src, row.sourceIndex === snap.usageSourceIndex, row.expanded, width, theme));
    } else {
      const costStr = row.detail.cost > 0 ? ` · ${formatUsd(row.detail.cost)}` : "";
      lines.push(clamp(alignRow(`       ${theme.fg("dim", row.detail.label)}`, theme.fg("dim", `${formatCompactTokens(row.detail.totalTokens)} tok${costStr}`), width), width));
    }
  }
  if (maxListRows >= 3 && win.end < rows.length) lines.push(clamp(`  ${theme.fg("dim", `… ${rows.length - win.end} below`)}`, width));
}

export function renderUsageTabView(
  state: ContextViewerPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: ContextViewerRenderOptions,
): string[] {
  const snap = state.snapshot;
  const usage = snap.data.sessionUsage;
  const tabBar = renderContextTabDivider("usage", snap.hoveredTab, width, theme);
  const headerLines = renderUsageHeaderLines(usage, width, theme);
  const sources = usage?.sources ?? [];

  const chromeRows = headerLines.length + 5;
  const budget = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: 0,
    ratio: 0.55,
    minRows: chromeRows + 4,
    maxRows: chromeRows + 16,
    defaultRows: chromeRows + DEFAULT_USAGE_LIST_ROWS,
  });
  const compact = budget < chromeRows + 2;
  const compactRows = Math.min(budget, (options?.terminalRows ?? Infinity) - 4);
  const maxListRows = compact ? Math.max(1, compactRows - 3) : Math.max(2, budget - chromeRows);
  state.setListViewportRows(maxListRows);

  const lines: string[] = [tabBar.line, headerLines[0]!];
  if (!compact) lines.push(...headerLines.slice(1), "");

  const rowMap = new Map<number, number>();
  appendSourceListRows({ state, sources, maxListRows, compact, width, theme, lines, rowMap });
  options?.onHitMap?.({ rowMap, tabHits: tabBar.tabHits });

  const hints: ActionHintItem[] = [
    { key: "Tab", label: "context", priority: "primary" },
    ...(sources.length > 1 ? [{ key: "↑↓", label: "move", priority: "optional" as const }] : []),
    ...(isSourceExpandable(sources[snap.usageSourceIndex]) ? [{ key: "Enter", label: "details", priority: "secondary" as const }] : []),
    { key: "Esc", label: "close", priority: "primary" },
  ];
  if (!compact) lines.push("");
  lines.push(renderFittedActionHints(hints, width, theme));
  if (!compact) lines.push(renderPanelBottomRule(width, theme));
  return lines;
}
