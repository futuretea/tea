import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  type FooterThemeAdapter,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  formatExpandCue,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRowWithDroppableHint } from "../row-layout.js";
import {
  type TodoAnalyzedTask,
  type TodoBranchState,
  type TodoDerivedReadiness,
  analyzeTodoGraph,
} from "./graph.js";
import type { TodoPanelState } from "./panel-state.js";

const MAX_INLINE_RAIL_ITEMS = 6;
const DEFAULT_PANEL_BODY_ROWS = 10;

export interface TodoPanelHitMap {
  readonly taskRowMap: ReadonlyMap<number, number>;
}

export interface TodoPanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: TodoPanelHitMap) => void;
  readonly canExportTwl?: boolean;
}

export function formatTodoReadinessGlyph(
  readiness: TodoDerivedReadiness,
  theme: FooterThemeAdapter,
): string {
  if (readiness === "done") return theme.fg("success", "✓");
  if (readiness === "active") return theme.fg("accent", "●");
  if (readiness === "blocked") return theme.fg("warning", "◐");
  if (readiness === "ready") return theme.fg("accent", "○");
  if (readiness === "skipped") return theme.fg("dim", "–");
  return theme.fg("dim", "·");
}

function renderTodoCompactRail(
  ordered: readonly TodoAnalyzedTask[],
  theme: FooterThemeAdapter,
  maxItems = MAX_INLINE_RAIL_ITEMS,
): string {
  if (ordered.length === 0) return "";
  const shown = ordered.slice(0, maxItems);
  const items = shown.map((entry) => {
    const glyph = formatTodoReadinessGlyph(entry.readiness, theme);
    const safeId = sanitizeTerminalInlineText(entry.item.id);
    const label = entry.readiness === "active"
      ? theme.bold(theme.fg("text", safeId))
      : theme.fg(entry.readiness === "done" || entry.readiness === "skipped" ? "muted" : "dim", safeId);
    return `${glyph}${label}`;
  });
  const suffix = ordered.length > maxItems ? theme.fg("dim", ` +${ordered.length - maxItems}`) : "";
  return `${items.join(theme.fg("dim", " "))}${suffix}`;
}

export function renderTodoActiveWidgetLines(
  state: TodoBranchState | null,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  if (!state || state.tasks.length === 0) return [];
  const analysis = analyzeTodoGraph(state.tasks);
  const { stats, ordered } = analysis;
  if (stats.remaining === 0) return [];

  const safeWidth = Math.max(1, Math.floor(width));
  const sep = theme.fg("dim", " · ");
  const headerColor = stats.blocked > 0 ? "warning" : "accent";
  const prefix = theme.bold(theme.fg(headerColor, "▸ Todo"));
  const progress = theme.fg("muted", `(${stats.done}/${stats.total})`);
  const activeEntry = ordered.find((e) => e.readiness === "active");
  const nextReady = ordered.find((e) => e.readiness === "ready");
  const focusLabel = activeEntry
    ? `${theme.fg("accent", "●")} ${theme.fg("text", sanitizeTerminalInlineText(activeEntry.item.title))}`
    : nextReady
      ? `${theme.fg("accent", "○")} ${theme.fg("muted", `ready: ${sanitizeTerminalInlineText(nextReady.item.title)}`)}`
      : theme.fg("muted", `${stats.remaining} remaining`);
  const panelHint = theme.fg("dim", "/todo");
  const rail = renderTodoCompactRail(ordered, theme);
  const withRail = ` ${prefix} ${progress}${sep}${focusLabel}${rail ? `${sep}${rail}` : ""}${sep}${panelHint}`;
  const compact = ` ${prefix} ${progress}${sep}${focusLabel}${sep}${panelHint}`;
  const primary = measureVisibleWidth(withRail) <= safeWidth ? withRail : compact;

  const lines: string[] = [truncateAnsiToWidth(primary, safeWidth)];
  const firstBlocked = ordered.find((e) => e.readiness === "blocked");
  if (firstBlocked) {
    const title = sanitizeTerminalInlineText(firstBlocked.item.title);
    const note = firstBlocked.item.note ? `: ${sanitizeTerminalInlineText(firstBlocked.item.note)}` : "";
    const more = stats.blocked > 1 ? ` (+${stats.blocked - 1} more)` : "";
    const blockedLine = `   ${theme.fg("dim", "⎿")} ${theme.fg("warning", `Blocked (${sanitizeTerminalInlineText(firstBlocked.item.id)})`)}${theme.fg("muted", ` ${title}${note}${more}`)}`;
    lines.push(truncateAnsiToWidth(blockedLine, safeWidth));
  }
  return lines;
}

export function renderTodoWriteCallLines(
  count: number | undefined,
  width: number,
  theme: FooterThemeAdapter,
  outputPad = 1,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, outputPad));
  const detail = typeof count === "number" && count > 0 ? ` (${count} tasks)` : "";
  const line = `${pad}${theme.fg("accent", "●")} ${theme.fg("muted", `Updating todo graph${detail}…`)}`;
  return [truncateAnsiToWidth(line, safeWidth)];
}

function formatSafeDeps(deps: readonly string[] | undefined): string {
  return deps && deps.length > 0 ? deps.map((d) => sanitizeTerminalInlineText(d)).join(", ") : "";
}

function formatExpandedTaskLine(
  entry: TodoAnalyzedTask,
  pad: string,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string {
  const glyph = formatTodoReadinessGlyph(entry.readiness, theme);
  const id = sanitizeTerminalInlineText(entry.item.id);
  const title = sanitizeTerminalInlineText(entry.item.title);
  const depsText = formatSafeDeps(entry.item.blockedBy);
  const deps = depsText ? theme.fg("dim", ` ← ${depsText}`) : "";
  const note = entry.item.note ? theme.fg("dim", ` · ${sanitizeTerminalInlineText(entry.item.note)}`) : "";
  const titleStyled = entry.readiness === "active"
    ? theme.bold(theme.fg("text", title))
    : theme.fg(entry.readiness === "done" || entry.readiness === "skipped" ? "muted" : "text", title);
  return truncateAnsiToWidth(`${pad}  ${glyph} ${theme.fg("dim", id)} ${titleStyled}${deps}${note}`, safeWidth);
}

export function renderTodoWriteResultLines(
  state: TodoBranchState | undefined,
  fallbackText: string,
  width: number,
  expanded: boolean,
  theme: FooterThemeAdapter,
  outputPad = 1,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, outputPad));
  if (!state) {
    const safe = sanitizeTerminalInlineText(fallbackText);
    return [truncateAnsiToWidth(`${pad}${theme.fg("error", "✕")} ${theme.fg("muted", safe || "Todo update failed.")}`, safeWidth)];
  }
  if (state.tasks.length === 0) {
    return [truncateAnsiToWidth(`${pad}${theme.fg("success", "✓")} ${theme.fg("muted", "Todo list cleared")}`, safeWidth)];
  }

  const { stats, ordered } = analyzeTodoGraph(state.tasks);
  const active = ordered.find((e) => e.readiness === "active");
  const isAllDone = stats.remaining === 0;
  const icon = isAllDone ? theme.fg("success", "✓") : stats.blocked > 0 ? theme.fg("warning", "◐") : theme.fg("accent", "●");
  const activeSuffix = active ? ` · ● ${sanitizeTerminalInlineText(active.item.title)}` : "";
  const headline = isAllDone
    ? `Todo complete (${stats.done}/${stats.total})`
    : `Todo (${stats.done}/${stats.total} done${activeSuffix})`;
  const cue = expanded ? "" : ` ${formatExpandCue("ctrl+o to expand", theme)}`;
  const lines: string[] = [
    truncateAnsiToWidth(`${pad}${icon} ${theme.fg("text", headline)}${cue}`, safeWidth),
  ];

  if (expanded) {
    for (const entry of ordered) {
      lines.push(formatExpandedTaskLine(entry, pad, safeWidth, theme));
    }
  }
  return lines;
}

function formatPanelTaskRow(
  entry: TodoAnalyzedTask,
  selected: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = selected ? theme.fg("accent", "›") : " ";
  const indent = entry.depth > 0 ? "  ".repeat(Math.min(entry.depth, 3)) : "";
  const glyph = formatTodoReadinessGlyph(entry.readiness, theme);
  const id = sanitizeTerminalInlineText(entry.item.id);
  const title = sanitizeTerminalInlineText(entry.item.title);
  const titleColor = entry.readiness === "done" || entry.readiness === "skipped" ? "muted" : "text";
  const styledTitle = selected || entry.readiness === "active"
    ? theme.bold(theme.fg(titleColor, title))
    : theme.fg(titleColor, title);
  const depsText = formatSafeDeps(entry.item.blockedBy);
  const deps = depsText ? theme.fg("dim", ` ← ${depsText}`) : "";
  const left = `  ${cursor} ${indent}${glyph} ${theme.fg("dim", id)} ${styledTitle}`;
  return alignRowWithDroppableHint(left, deps, width);
}

function renderPanelHeaderLine(
  panelState: TodoPanelState,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string {
  const snap = panelState.snapshot;
  const { ordered, stats } = snap.analysis;
  const planTag = snap.state.planRef ? ` · Plan rev ${snap.state.planRef.revision}` : "";
  const summaryParts = [`${stats.done}/${stats.total} done`];
  if (stats.inProgress > 0) summaryParts.push(`${stats.inProgress} active`);
  if (stats.ready > 0) summaryParts.push(`${stats.ready} ready`);
  if (stats.blocked > 0) summaryParts.push(`${stats.blocked} blocked`);
  if (stats.waiting > 0) summaryParts.push(`${stats.waiting} waiting`);
  const headerLeft = `  ${theme.fg("text", summaryParts.join(" · "))}${theme.fg("dim", planTag)}`;
  const headerRight = ordered.length > 0 ? theme.fg("dim", `${snap.selectedIndex + 1}/${ordered.length} `) : "";
  return alignRowWithDroppableHint(headerLeft, headerRight, safeWidth);
}

function renderPanelDetailLine(
  selectedTask: TodoAnalyzedTask | undefined,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string | null {
  if (!selectedTask) return null;
  const parts: string[] = [];
  const waitingText = formatSafeDeps(selectedTask.unmetDependencies);
  if (waitingText) parts.push(`waiting on: ${waitingText}`);
  if (selectedTask.item.note) parts.push(sanitizeTerminalInlineText(selectedTask.item.note));
  if (parts.length === 0) return null;
  return truncateAnsiToWidth(`  ${theme.fg("dim", "↳")} ${theme.fg("muted", parts.join(" · "))}`, safeWidth);
}

function buildPanelActionHints(
  ordered: readonly TodoAnalyzedTask[],
  canExportTwl: boolean | undefined,
): ActionHintItem[] {
  const canExport = canExportTwl !== false && ordered.some((e) => e.item.status !== "skipped");
  const hints: ActionHintItem[] = [];
  if (ordered.length > 1) {
    hints.push({ key: "↑↓/jk", compactKey: "↑↓", label: "navigate", priority: "secondary" });
  }
  if (canExport) hints.push({ key: "e", label: "export .twl", priority: "primary" });
  if (ordered.length > 0) hints.push({ key: "c", label: "clear", priority: "secondary" });
  hints.push({ key: "Esc", label: "close", priority: "primary" });
  return hints;
}

export function renderTodoPanel(
  panelState: TodoPanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: TodoPanelRenderOptions,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const snap = panelState.snapshot;
  const { ordered, stats } = snap.analysis;
  const hitMap = new Map<number, number>();
  const hasAnyDetail = ordered.some((entry) => Boolean(entry.item.note) || entry.unmetDependencies.length > 0);
  const detailLine = renderPanelDetailLine(snap.selectedTask, safeWidth, theme);

  const bodyRows = resolveAdaptivePanelViewport({
    terminalRows: options?.terminalRows,
    chromeRows: hasAnyDetail ? 7 : 6,
    ratio: 0.45,
    minRows: 4,
    maxRows: 18,
    defaultRows: DEFAULT_PANEL_BODY_ROWS,
  });
  panelState.syncViewportRows(bodyRows);

  const lines: string[] = [
    renderPanelDivider("Todo", safeWidth, theme, stats.blocked > 0 ? "warning" : "accent"),
    renderPanelHeaderLine(panelState, safeWidth, theme),
    "",
  ];

  if (ordered.length === 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("muted", "No tasks in this session branch.")}`, safeWidth));
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", "Ask the agent to break down work or approve a /plan to populate tasks.")}`, safeWidth));
  } else {
    const win = computeBoundedListWindow(ordered.length, snap.selectedIndex, bodyRows, options?.windowStart);
    options?.onWindowStart?.(win.start);
    if (win.start > 0) lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
    for (let i = win.start; i < win.end; i += 1) {
      hitMap.set(lines.length, i);
      lines.push(formatPanelTaskRow(ordered[i]!, i === snap.selectedIndex, safeWidth, theme));
    }
    if (win.end < ordered.length) {
      lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${ordered.length - win.end} below`)}`, safeWidth));
    }
  }

  if (hasAnyDetail) lines.push(detailLine ?? "");
  lines.push("");
  lines.push(renderFittedActionHints(buildPanelActionHints(ordered, options?.canExportTwl), safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));

  options?.onHitMap?.({ taskRowMap: hitMap });
  return lines;
}
