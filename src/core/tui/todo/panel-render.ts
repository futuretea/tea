import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../tui-primitives.js";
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
  TODO_PANEL_FLASH_DURATION_MS,
  type TodoEffectFrame,
  formatAnimatedTodoBurstGlyph,
  isTodoRailItemWaveHighlighted,
} from "./effects.js";
import {
  type TodoAnalyzedTask,
  type TodoBranchState,
  type TodoDerivedReadiness,
  type TodoGraphStats,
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
  readonly effectFrame?: TodoEffectFrame | null;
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
  effectFrame?: TodoEffectFrame | null,
): string {
  if (ordered.length === 0) return "";
  const shown = ordered.slice(0, maxItems);
  const items = shown.map((entry, idx) => {
    const safeId = sanitizeTerminalInlineText(entry.item.id);
    if (
      effectFrame
      && effectFrame.completedIds.has(entry.item.id)
      && (effectFrame.kind === "item_done" || effectFrame.isBurstBright)
    ) {
      const glyph = formatAnimatedTodoBurstGlyph(effectFrame, theme);
      const label = effectFrame.isBurstBright
        ? theme.bold(theme.fg("success", safeId))
        : theme.fg("muted", safeId);
      return `${glyph} ${label}`;
    }
    const wave = effectFrame ? isTodoRailItemWaveHighlighted(entry.readiness, idx, effectFrame) : null;
    if (wave === "peak") {
      return `${theme.bold(theme.fg("accent", "✦"))} ${theme.bold(theme.fg("success", safeId))}`;
    }
    if (wave === "near") {
      return `${theme.bold(theme.fg("success", "✓"))} ${theme.fg("success", safeId)}`;
    }
    const glyph = formatTodoReadinessGlyph(entry.readiness, theme);
    const label = entry.readiness === "active"
      ? theme.bold(theme.fg("text", safeId))
      : theme.fg(entry.readiness === "done" || entry.readiness === "skipped" ? "muted" : "dim", safeId);
    return `${glyph} ${label}`;
  });
  if (ordered.length > maxItems) items.push(theme.fg("dim", `+${ordered.length - maxItems}`));
  return items.join("   ");
}

function renderTodoAllDoneWidgetLine(
  stats: TodoGraphStats,
  ordered: readonly TodoAnalyzedTask[],
  safeWidth: number,
  theme: FooterThemeAdapter,
  effectFrame: TodoEffectFrame,
): string[] {
  const leadGlyph =
    effectFrame.frameIndex % 4 < 2
      ? theme.bold(theme.fg("accent", "✦"))
      : theme.bold(theme.fg("success", "✓"));
  const prefix = `${leadGlyph} ${theme.bold(theme.fg("success", "/todo"))}`;
  const progress = theme.bold(theme.fg("success", formatTodoProgress(stats)));
  const headlineText = stats.skipped > 0 ? "All tasks finished" : "All tasks complete";
  const headline = effectFrame.frameIndex < 4 ? theme.bold(theme.fg("text", headlineText)) : theme.fg("text", headlineText);
  const left = ` ${prefix}  ${progress}   ${headline}`;
  const rail = renderTodoCompactRail(ordered, theme, MAX_INLINE_RAIL_ITEMS, effectFrame);
  return [alignRowWithDroppableHint(left, rail, safeWidth, 4)];
}

function formatTodoWidgetSummary(
  stats: TodoGraphStats,
  ordered: readonly TodoAnalyzedTask[],
  theme: FooterThemeAdapter,
  effectFrame?: TodoEffectFrame | null,
): string {
  if (effectFrame?.kind === "item_done") {
    const doneTitle = sanitizeTerminalInlineText(effectFrame.headlineTitle);
    const extra = effectFrame.completedCount > 1 ? ` (+${effectFrame.completedCount - 1})` : "";
    const text = `${doneTitle}${extra}`;
    const label = effectFrame.isBurstBright ? theme.bold(theme.fg("success", text)) : theme.fg("success", text);
    return `${formatAnimatedTodoBurstGlyph(effectFrame, theme)}  ${label}`;
  }
  const focus = ordered.find((e) => e.readiness === "active") ?? ordered.find((e) => e.readiness === "ready");
  if (!focus) return theme.fg("muted", `${stats.remaining} remaining`);
  const title = sanitizeTerminalInlineText(focus.item.title);
  const label = focus.readiness === "active" ? theme.fg("text", title) : theme.fg("muted", `ready: ${title}`);
  return `${formatTodoReadinessGlyph(focus.readiness, theme)}  ${label}`;
}

function formatTodoBlockedSubline(
  stats: TodoGraphStats,
  ordered: readonly TodoAnalyzedTask[],
  safeWidth: number,
  theme: FooterThemeAdapter,
): string | null {
  const firstBlocked = ordered.find((e) => e.readiness === "blocked");
  if (!firstBlocked) return null;
  const title = sanitizeTerminalInlineText(firstBlocked.item.title);
  const note = firstBlocked.item.note ? `: ${sanitizeTerminalInlineText(firstBlocked.item.note)}` : "";
  const more = stats.blocked > 1 ? ` (+${stats.blocked - 1} more)` : "";
  const status = theme.fg("warning", `Blocked (${sanitizeTerminalInlineText(firstBlocked.item.id)})`);
  const blockedLine = `   ${theme.fg("dim", "⎿")} ${status}  ${theme.fg("muted", `${title}${note}${more}`)}`;
  return truncateAnsiToWidth(blockedLine, safeWidth);
}

export function renderTodoActiveWidgetLines(
  state: TodoBranchState | null,
  width: number,
  theme: FooterThemeAdapter,
  effectFrame?: TodoEffectFrame | null,
): string[] {
  if (!state || state.tasks.length === 0) return [];
  const { stats, ordered } = analyzeTodoGraph(state.tasks);
  const safeWidth = Math.max(1, Math.floor(width));
  if (stats.remaining === 0) {
    return effectFrame?.kind === "all_done" && stats.done > 0
      ? renderTodoAllDoneWidgetLine(stats, ordered, safeWidth, theme, effectFrame)
      : [];
  }

  const prefix = theme.bold(theme.fg(stats.blocked > 0 ? "warning" : "accent", "▸ /todo"));
  const progressText = `${stats.done}/${stats.total}`;
  const progress = effectFrame?.kind === "item_done" && effectFrame.isBurstBright
    ? theme.bold(theme.fg("success", progressText))
    : theme.fg("muted", progressText);
  const summary = formatTodoWidgetSummary(stats, ordered, theme, effectFrame);
  const left = ` ${prefix}  ${progress}   ${summary}`;
  const rail = renderTodoCompactRail(ordered, theme, MAX_INLINE_RAIL_ITEMS, effectFrame);
  const lines = [alignRowWithDroppableHint(left, rail, safeWidth, 4)];
  const blockedLine = formatTodoBlockedSubline(stats, ordered, safeWidth, theme);
  if (blockedLine) lines.push(blockedLine);
  return lines;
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

function formatTodoProgress({ done, skipped, total, remaining }: TodoGraphStats): string {
  if (!skipped) return `${done}/${total} done`;
  if (skipped === total) return `${skipped} skipped`;
  const completed = remaining ? `${done}/${total}` : String(done);
  return `${completed} done · ${skipped} skipped`;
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
  if (!state || !Array.isArray(state.tasks)) {
    const safe = sanitizeTerminalInlineText(fallbackText);
    return [truncateAnsiToWidth(`${pad}${theme.fg("error", "✕")} ${theme.fg("muted", safe || "Todo update failed.")}`, safeWidth)];
  }
  if (state.tasks.length === 0) {
    return [truncateAnsiToWidth(`${pad}${theme.fg("success", "✓")} ${theme.fg("muted", "Todo list cleared")}`, safeWidth)];
  }

  const { stats, ordered } = analyzeTodoGraph(state.tasks);
  const finished = stats.remaining === 0;
  // The live widget or open panel already shows intermediate progress.
  if (!expanded && !finished) return [];

  const status = finished ? (stats.done ? "done" : "skipped") : stats.blocked ? "blocked" : "active";
  const icon = formatTodoReadinessGlyph(status, theme);
  const progress = formatTodoProgress(stats);
  const headline = finished
    ? `Todo ${stats.skipped ? "finished" : "complete"} · ${progress}`
    : `Todo (${progress})`;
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
  effectFrame?: TodoEffectFrame | null,
): string {
  const cursor = selected ? theme.fg("accent", "›") : " ";
  const indent = entry.depth > 0 ? "  ".repeat(Math.min(entry.depth, 3)) : "";
  const isFlashing = Boolean(
    effectFrame
    && effectFrame.elapsedMs < TODO_PANEL_FLASH_DURATION_MS
    && effectFrame.completedIds.has(entry.item.id),
  );
  const glyph = isFlashing && effectFrame
    ? formatAnimatedTodoBurstGlyph(effectFrame, theme)
    : formatTodoReadinessGlyph(entry.readiness, theme);
  const id = sanitizeTerminalInlineText(entry.item.id);
  const title = sanitizeTerminalInlineText(entry.item.title);
  const titleColor = isFlashing
    ? "success"
    : entry.readiness === "done" || entry.readiness === "skipped"
      ? "muted"
      : "text";
  const styledTitle = isFlashing || selected || entry.readiness === "active"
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
  const summaryParts = [formatTodoProgress(stats)];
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
      lines.push(formatPanelTaskRow(ordered[i]!, i === snap.selectedIndex, safeWidth, theme, options?.effectFrame));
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
