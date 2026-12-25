import { alignRowWithDroppableHint } from "../tui/row-layout.js";
import { type ActionHintItem, type MouseHitBox, renderFittedActionHints } from "../tui/action-hint.js";
import { sanitizeCardText } from "../tui/tool-codeblock-render.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui/tui-primitives.js";
import type { DiscoveredWorkflow, WorkflowSource } from "./catalog.js";
import { formatWorkflowNodeGlyph, renderWorkflowNodeRail } from "./run-render.js";
import type { WorkflowNodeSnapshot, WorkflowRunSnapshot } from "./run-snapshot.js";

export type WorkflowPanelTab = "run" | "catalog";

export type WorkflowCatalogRow =
  | { readonly kind: "workflow"; readonly entry: DiscoveredWorkflow }
  | { readonly kind: "discovered_run"; readonly run: WorkflowRunSnapshot };

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ");
}

function sourceBadgeColor(source: WorkflowSource): "accent" | "success" | "warning" | "dim" {
  if (source === "project") return "accent";
  if (source === "user") return "success";
  if (source === "pack") return "warning";
  return "dim";
}

function statusBadge(snapshot: WorkflowRunSnapshot, theme: FooterThemeAdapter): string {
  if (snapshot.status === "blocked") return theme.bold(theme.fg("error", "BLOCKED"));
  if (snapshot.status === "completed") return theme.bold(theme.fg("success", "COMPLETED"));
  if (snapshot.status === "stopped") return theme.fg("dim", "STOPPED");
  if (snapshot.pendingDecisions.length > 0) return theme.bold(theme.fg("warning", "DECISION"));
  return theme.bold(theme.fg("accent", "ACTIVE"));
}

function formatNodeRow(node: WorkflowNodeSnapshot, innerWidth: number, theme: FooterThemeAdapter): string {
  const { glyph } = formatWorkflowNodeGlyph(node.status, theme);
  const safeId = sanitizeSingleLine(node.nodeId);
  const nameText = node.status === "running" ? theme.bold(theme.fg("text", safeId)) : theme.fg("text", safeId);
  const modeTag = node.executionMode === "delegated"
    ? node.readonly ? "delegated·ro" : "delegated"
    : "coord";
  const skillPart = node.skill ? `:${sanitizeSingleLine(node.skill)}` : "";
  const visitsPart = node.maxVisits !== undefined ? `${node.visits}/${node.maxVisits}` : `${node.visits}`;
  const execPart = node.lastExecutor ? `  ${theme.fg("dim", `@${sanitizeSingleLine(node.lastExecutor)}`)}` : "";
  const left = `  ${glyph} ${nameText}  ${theme.fg("muted", `[${modeTag}${skillPart}]`)}  ${theme.fg("dim", `${sanitizeSingleLine(node.status)} · visits ${visitsPart}`)}${execPart}`;
  return truncateAnsiToWidth(left, innerWidth);
}

export function renderWorkflowPanelHeader(args: {
  tab: WorkflowPanelTab;
  hoveredTab?: WorkflowPanelTab;
  hasActiveRun: boolean;
  catalogCount: number;
  runScrollTag?: string;
  width: number;
  theme: FooterThemeAdapter;
  headerRow?: number;
  onTabHits?: (hits: readonly MouseHitBox<WorkflowPanelTab>[]) => void;
}): string {
  const { tab, hoveredTab, hasActiveRun, catalogCount, runScrollTag, width, theme, headerRow = 1, onTabHits } = args;
  const runPill = tab === "run"
    ? theme.bold(theme.fg("accent", "[Active Run]"))
    : theme.fg(hoveredTab === "run" ? "text" : hasActiveRun ? "muted" : "dim", "Active Run");
  const catPill = tab === "catalog"
    ? theme.bold(theme.fg("accent", `[Catalog (${catalogCount})]`))
    : theme.fg(hoveredTab === "catalog" ? "text" : "muted", `Catalog (${catalogCount})`);
  if (onTabHits) {
    const runStart = 2;
    const runEnd = Math.min(width, runStart + measureVisibleWidth(runPill));
    const catStart = runEnd + 2;
    const catEnd = Math.min(width, catStart + measureVisibleWidth(catPill));
    const hits: MouseHitBox<WorkflowPanelTab>[] = [];
    if (runEnd > runStart) hits.push({ row: headerRow, startX: runStart, endX: runEnd, value: "run" });
    if (catEnd > catStart) hits.push({ row: headerRow, startX: catStart, endX: catEnd, value: "catalog" });
    onTabHits(hits);
  }
  const left = `  ${runPill}  ${catPill}`;
  const right = tab === "run" && runScrollTag ? theme.fg("dim", `${runScrollTag} `) : "";
  return alignRowWithDroppableHint(left, right, width);
}

export function renderWorkflowRunTabLines(
  snapshot: WorkflowRunSnapshot | null,
  innerWidth: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!snapshot) {
    return [
      truncateAnsiToWidth(`  ${theme.fg("muted", "No active workflow run tracked in this session.")}`, innerWidth),
      truncateAnsiToWidth(`  ${theme.fg("dim", "Press Tab to browse the Catalog and run or create a workflow.")}`, innerWidth),
    ];
  }
  const sep = theme.fg("dim", " · ");
  const budgetText = snapshot.budget.limit !== undefined
    ? `budget ${snapshot.budget.used}/${snapshot.budget.limit}`
    : `budget ${snapshot.budget.used}`;
  const lines: string[] = [
    truncateAnsiToWidth(
      `  ${theme.bold(theme.fg("text", sanitizeSingleLine(snapshot.workflowId)))} ${theme.fg("dim", `(${sanitizeSingleLine(snapshot.runId)})`)}${sep}${statusBadge(snapshot, theme)}${sep}${theme.fg("dim", `rev ${snapshot.revision}`)}${sep}${theme.fg("muted", budgetText)}`,
      innerWidth,
    ),
  ];

  const rail = renderWorkflowNodeRail(snapshot.nodes, theme, 8);
  if (rail) lines.push(truncateAnsiToWidth(`  ${rail}`, innerWidth));

  lines.push("");
  lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `Nodes (${snapshot.nodeStats.done}/${snapshot.nodeStats.total} done)`)}`, innerWidth));
  for (const node of snapshot.nodes) {
    lines.push(formatNodeRow(node, innerWidth, theme));
  }

  if (snapshot.pendingDecisions.length > 0) {
    lines.push("");
    lines.push(truncateAnsiToWidth(`  ${theme.bold(theme.fg("warning", "Pending Decision"))}`, innerWidth));
    for (const d of snapshot.pendingDecisions) {
      lines.push(truncateAnsiToWidth(`  ${theme.fg("warning", "◐")} ${theme.fg("text", `${sanitizeSingleLine(d.id)} (${sanitizeSingleLine(d.nodeId)})`)}: ${theme.fg("muted", sanitizeSingleLine(d.promptPreview || "(no prompt)"))}`, innerWidth));
    }
  } else if (snapshot.status === "blocked") {
    lines.push("");
    lines.push(truncateAnsiToWidth(`  ${theme.bold(theme.fg("error", "Blocked"))}: ${theme.fg("text", sanitizeSingleLine(snapshot.blockReason ?? "workflow blocked"))}`, innerWidth));
  }

  lines.push("");
  lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `Run file: ${sanitizeSingleLine(snapshot.runPath)}`)}`, innerWidth));
  return lines;
}

export function buildWorkflowCatalogRows(
  catalog: readonly DiscoveredWorkflow[],
  discoveredRuns: readonly WorkflowRunSnapshot[],
  activeRunPath: string | null,
): WorkflowCatalogRow[] {
  const rows: WorkflowCatalogRow[] = catalog.map((entry) => ({ kind: "workflow", entry }));
  for (const run of discoveredRuns) {
    if (activeRunPath && run.runPath === activeRunPath) continue;
    rows.push({ kind: "discovered_run", run });
  }
  return rows;
}

function renderCatalogRowLine(
  row: WorkflowCatalogRow,
  selected: boolean,
  innerWidth: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = selected ? theme.bold(theme.fg("accent", "›")) : " ";
  if (row.kind === "workflow") {
    const badge = theme.fg(sourceBadgeColor(row.entry.source), `[${row.entry.source}]`);
    const safeName = sanitizeSingleLine(row.entry.name);
    const name = selected ? theme.bold(theme.fg("text", safeName)) : theme.fg("text", safeName);
    const desc = theme.fg("dim", ` — ${sanitizeSingleLine(row.entry.description)}`);
    return truncateAnsiToWidth(` ${cursor} ${name} ${badge}${desc}`, innerWidth);
  }
  const badgeColor = row.run.status === "blocked" ? "error" : row.run.status === "active" ? "accent" : "warning";
  const badge = theme.fg(badgeColor, `[run:${row.run.status}]`);
  const safeTitle = `${sanitizeSingleLine(row.run.workflowId)}/${sanitizeSingleLine(row.run.runId)}`;
  const title = selected ? theme.bold(theme.fg("text", safeTitle)) : theme.fg("text", safeTitle);
  const prog = theme.fg("dim", ` (${row.run.nodeStats.done}/${row.run.nodeStats.total} done · attach)`);
  return truncateAnsiToWidth(` ${cursor} ${title} ${badge}${prog}`, innerWidth);
}

export function renderWorkflowCatalogSection(args: {
  rows: readonly WorkflowCatalogRow[];
  selectedIndex: number;
  maxListRows: number;
  innerWidth: number;
  theme: FooterThemeAdapter;
  baseRow?: number;
  windowStart?: number;
  onWindowStart?: (start: number) => void;
  onRowHits?: (rowMap: ReadonlyMap<number, number>) => void;
}): string[] {
  const { rows, selectedIndex, maxListRows, innerWidth, theme, baseRow = 3, windowStart, onWindowStart, onRowHits } = args;
  const rowMap = new Map<number, number>();
  if (rows.length === 0) {
    onRowHits?.(rowMap);
    return [truncateAnsiToWidth(`  ${theme.fg("dim", "No workflows found. Press n to create one.")}`, innerWidth)];
  }
  const totalBudget = Math.max(1, maxListRows);
  const paginated = rows.length > totalBudget && totalBudget > 1;
  const windowSize = paginated ? totalBudget - 1 : totalBudget;
  const maxStart = Math.max(0, rows.length - windowSize);
  let start: number;
  if (windowStart !== undefined && Number.isFinite(windowStart)) {
    start = Math.max(0, Math.min(Math.floor(windowStart), maxStart));
    if (selectedIndex < start) start = selectedIndex;
    else if (selectedIndex >= start + windowSize) start = Math.min(maxStart, selectedIndex - windowSize + 1);
  } else {
    start = Math.max(0, Math.min(selectedIndex - Math.floor(windowSize / 2), maxStart));
  }
  onWindowStart?.(start);
  const end = Math.min(rows.length, start + windowSize);
  const out: string[] = [];
  for (let i = start; i < end; i += 1) {
    rowMap.set(baseRow + out.length, i);
    out.push(renderCatalogRowLine(rows[i]!, i === selectedIndex, innerWidth, theme));
  }
  onRowHits?.(rowMap);
  if (paginated) {
    out.push(truncateAnsiToWidth(`  ${theme.fg("dim", `Showing ${start + 1}-${end} of ${rows.length} (↑/↓ to move)`)}`, innerWidth));
  }
  return out;
}

export function renderWorkflowPreviewLines(args: {
  previewText: string;
  preSplitLines?: readonly string[];
  previewMode: "card" | "raw";
  loading: boolean;
  scrollOffset: number;
  maxLines: number;
  innerWidth: number;
  theme: FooterThemeAdapter;
}): { lines: string[]; maxScroll: number } {
  const { previewText, preSplitLines, previewMode, loading, scrollOffset, maxLines, innerWidth, theme } = args;
  const label = previewMode === "raw" ? "Preview (raw .twl)" : "Preview (contract)";
  const header = truncateAnsiToWidth(`  ${theme.fg("accent", label)}${loading ? theme.fg("dim", " · loading…") : ""}`, innerWidth);
  const bodyBudget = Math.max(1, maxLines - 1);
  const rawLines = preSplitLines
    ? preSplitLines
    : previewText
      ? sanitizeCardText(previewText).split("\n")
      : [loading ? "Loading workflow preview…" : "(select a workflow to preview)"];
  const maxScroll = Math.max(0, rawLines.length - bodyBudget);
  const clamped = Math.max(0, Math.min(scrollOffset, maxScroll));
  const slice = rawLines.slice(clamped, clamped + bodyBudget).map((line) =>
    truncateAnsiToWidth(`  ${theme.fg(previewMode === "raw" ? "muted" : "text", line)}`, innerWidth),
  );
  if (maxScroll > 0 && slice.length > 0) {
    const scrollHint = theme.fg("dim", ` [${clamped + 1}-${Math.min(rawLines.length, clamped + bodyBudget)}/${rawLines.length}]`);
    const headerWithScroll = measureVisibleWidth(header) + measureVisibleWidth(scrollHint) <= innerWidth ? `${header}${scrollHint}` : header;
    return { lines: [headerWithScroll, ...slice], maxScroll };
  }
  return { lines: [header, ...slice], maxScroll };
}

export function renderWorkflowPanelFooter(args: {
  tab: WorkflowPanelTab;
  activeRun: WorkflowRunSnapshot | null;
  selectedRow?: WorkflowCatalogRow;
  previewMode: "card" | "raw";
  hasScrollableRun?: boolean;
  hasScrollablePreview?: boolean;
  innerWidth: number;
  theme: FooterThemeAdapter;
}): string {
  const { tab, activeRun, selectedRow, previewMode, hasScrollableRun, hasScrollablePreview, innerWidth, theme } = args;
  const items: ActionHintItem[] = [];
  if (tab === "run") {
    if (activeRun?.pendingDecisions.length) items.push({ key: "a", label: "answer", priority: "primary" });
    if (activeRun?.status === "active") {
      items.push(
        { key: "r", label: "resume", priority: "primary" },
        { key: "m", label: "amend", priority: "secondary" },
        { key: "x", label: "stop", priority: "primary" },
      );
    } else if (activeRun?.status === "blocked") {
      items.push({ key: "x", label: "stop", priority: "primary" });
    }
    if (activeRun) items.push({ key: "d", label: "detach", priority: "secondary" });
    if (hasScrollableRun) {
      items.push({ key: "↑↓/PgUp/PgDn", compactKey: "↑↓", label: "scroll", priority: "optional" });
    }
    items.push({ key: "Tab", label: "catalog", priority: "secondary" }, { key: "Esc", label: "close", priority: "primary" });
  } else {
    items.push(
      { key: "Enter", label: selectedRow?.kind === "discovered_run" ? "attach" : "run", priority: "primary" },
      { key: "v", label: previewMode === "raw" ? "contract" : "raw .twl", priority: "secondary" },
    );
    if (hasScrollablePreview) items.push({ key: "PgUp/PgDn", label: "scroll", priority: "optional" });
    items.push(
      { key: "n", label: "new", priority: "secondary" },
      { key: "s", label: "save session", priority: "secondary" },
      { key: "Tab", label: "run", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    );
  }
  return renderFittedActionHints(items, innerWidth, theme);
}
