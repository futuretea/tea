import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode } from "../config-schema.js";
import {
  clipRedactedPreview,
  clipRedactedTailPreview,
  sanitizeRedactedMultilineText,
} from "../guard/redacted-preview.js";
import { sanitizeSubagentDisplayText, sumSubagentUsageTokens } from "./activity-log.js";
import { formatSubagentArtifactLine, formatSubagentSummaryPreview, rewriteExpiredSpillPathsInText } from "./run-history.js";
import {
  FLOW_RAIL_COLS,
  FLOW_RAIL_MIN_PANEL_WIDTH,
  renderSubagentFlowRail,
} from "./flow-rail.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolvePositiveTerminalRows,
} from "../tui/action-hint.js";
import {
  type FooterThemeAdapter,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui/tui-primitives.js";
import type {
  DashboardAgentItem,
  SubagentDashboardRunRow,
  SubagentDashboardState,
  SubagentDashboardTab,
} from "./panel-state.js";
import {
  alignRow,
  formatRelativeAge,
  formatSubagentDuration,
  formatSubagentStatusMeta,
} from "./subagent-render-helpers.js";

const MAX_LIST_ROWS = 8;
const MAX_DETAIL_VIEWPORT_ROWS = 14;
const STATUS_BADGE_WIDTH = 7;

export interface SubagentDashboardHitMap {
  readonly tabHits: readonly MouseHitBox<SubagentDashboardTab>[];
  readonly runRowMap: ReadonlyMap<number, number>;
  readonly agentRowMap: ReadonlyMap<number, number>;
}

export interface SubagentDashboardRenderOptions {
  readonly terminalRows?: number;
  readonly effectsMode?: EffectsDisplayMode;
  readonly onHitMap?: (map: SubagentDashboardHitMap) => void;
}

function formatStatusInline(status: string, theme: FooterThemeAdapter, padWidth = 0): string {
  if (status === "running") {
    const label = padWidth > 0 ? "running".padEnd(padWidth) : "running";
    return `${theme.fg("warning", "●")} ${theme.fg("warning", label)}`;
  }
  const meta = formatSubagentStatusMeta(status);
  const glyph = meta.color === "success" ? "✓" : meta.color === "error" ? "✗" : "○";
  const label = padWidth > 0 ? meta.label.padEnd(padWidth) : meta.label;
  return `${theme.fg(meta.color, glyph)} ${theme.fg(meta.color, label)}`;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function renderTabBar(
  active: SubagentDashboardTab,
  hovered: SubagentDashboardTab | undefined,
  runningCount: number,
  historyCount: number,
  agentCount: number,
  width: number,
  theme: FooterThemeAdapter,
  tabRow: number,
): { readonly line: string; readonly tabHits: readonly MouseHitBox<SubagentDashboardTab>[] } {
  const totalRuns = runningCount + historyCount;
  const tabs: Array<{ id: SubagentDashboardTab; label: string }> = [
    { id: "runs", label: `Runs (${runningCount > 0 ? `${runningCount} running/` : ""}${totalRuns})` },
    { id: "agents", label: `Agents (${agentCount})` },
    { id: "settings", label: "Settings" },
  ];
  const tabHits: MouseHitBox<SubagentDashboardTab>[] = [];
  let cursorX = 2;
  const rendered = tabs.map((t, idx) => {
    if (idx > 0) cursorX += 2;
    const styled =
      t.id === active
        ? theme.bold(theme.fg("accent", `[${t.label}]`))
        : theme.fg(t.id === hovered ? "text" : "dim", t.label);
    const w = measureVisibleWidth(styled);
    if (cursorX < width) {
      tabHits.push({ row: tabRow, startX: cursorX, endX: Math.min(width, cursorX + w), value: t.id });
    }
    cursorX += w;
    return styled;
  });
  return { line: clamp(`  ${rendered.join("  ")}`, width), tabHits };
}

function renderRunningRow(
  r: Extract<SubagentDashboardRunRow, { kind: "running" }>["item"],
  cursor: string,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
  nowMs: number,
): string {
  const elapsed = formatSubagentDuration(Math.max(0, nowMs - r.startedAt));
  const idleMs = r.lastActivityAt !== undefined ? Math.max(0, nowMs - r.lastActivityAt) : 0;
  const idleTag = idleMs >= 30_000 ? `idle ${formatSubagentDuration(idleMs)}` : undefined;
  const head = ` ${cursor} ${formatStatusInline("running", theme, STATUS_BADGE_WIDTH)} ${theme.bold(theme.fg(focused ? "accent" : "text", `#${r.id}`))} ${theme.fg("muted", `@${r.role}`)}`;
  const turnTag = r.maxTurns !== undefined ? `t${r.turn}/${r.maxTurns}` : `t${r.turn}`;
  const tok = sumSubagentUsageTokens(r.usage);
  const rightParts = [turnTag, `${r.toolCalls}t`, tok > 0 ? formatCompactTokens(tok) : undefined, idleTag, elapsed].filter(Boolean);
  const right = theme.fg("dim", rightParts.join(" · "));
  const clippedDetail = r.detail
    ? r.preview && r.detail === r.preview
      ? clipRedactedTailPreview(r.preview, 42)
      : clipRedactedPreview(r.detail, 42)
    : "";
  const detail = clippedDetail ? `  ${theme.fg("muted", clippedDetail)}` : "";
  return clamp(alignRow(`${head}${detail}`, right, width), width);
}

function renderRunRow(row: SubagentDashboardRunRow, focused: boolean, width: number, theme: FooterThemeAdapter, nowMs: number): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  if (row.kind === "running") {
    return renderRunningRow(row.item, cursor, focused, width, theme, nowMs);
  }
  const h = row.item;
  const tok = sumSubagentUsageTokens(h.usage);
  const rightParts = [
    `${h.toolCalls}t`,
    tok > 0 ? formatCompactTokens(tok) : undefined,
    formatSubagentDuration(h.durationMs),
    formatRelativeAge(h.completedAt, nowMs),
  ].filter(Boolean);
  const head = ` ${cursor} ${formatStatusInline(h.status, theme, STATUS_BADGE_WIDTH)} ${theme.bold(theme.fg(focused ? "accent" : "text", `#${h.id}`))} ${theme.fg("muted", `@${h.role}`)}`;
  const preview = formatSubagentSummaryPreview(h.summary || h.prompt, 44, undefined, h.artifacts);
  const left = `${head}  ${theme.fg(focused ? "text" : "muted", preview)}`;
  return clamp(alignRow(left, theme.fg("dim", rightParts.join(" · ")), width), width);
}

function renderRunsTab(
  state: SubagentDashboardState,
  width: number,
  theme: FooterThemeAdapter,
  nowMs: number,
  terminalRows?: number,
  baseRow = 3,
  runRowMap?: Map<number, number>,
  effectsMode: EffectsDisplayMode = "power",
): string[] {
  const snap = state.snapshot;
  const rows = snap.runRows;
  if (rows.length === 0) {
    return [
      clamp(`  ${theme.fg("muted", "No subagent runs in this session yet.")}`, width),
      clamp(`  ${theme.fg("dim", "Use /agents @<role> <prompt> or press Tab to switch to Agents.")}`, width),
    ];
  }
  const maxListRows = resolveAdaptivePanelViewport({
    terminalRows,
    chromeRows: 6,
    ratio: 0.5,
    minRows: 4,
    maxRows: 18,
    defaultRows: MAX_LIST_ROWS,
  });
  state.setListViewportRows(maxListRows);
  const win = computeBoundedListWindow(rows.length, snap.runIndex, maxListRows, state.getRunWindowStart());
  state.setRunWindowStart(win.start);
  const visibleRows = rows.slice(win.start, win.end);
  const showRail = width >= FLOW_RAIL_MIN_PANEL_WIDTH && visibleRows.length > 0;
  const railLines = showRail
    ? renderSubagentFlowRail({
        rows: visibleRows,
        focusedIndex: snap.runIndex - win.start,
        nowMs,
        theme,
        effectsMode,
        cols: FLOW_RAIL_COLS,
      })
    : [];
  const railPrefixWidth = showRail ? FLOW_RAIL_COLS + 1 : 0;
  const rowWidth = showRail ? Math.max(1, width - railPrefixWidth) : width;
  const overflowIndent = showRail ? " ".repeat(railPrefixWidth + 2) : "  ";

  const out: string[] = [];
  if (win.start > 0) out.push(clamp(`${overflowIndent}${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    runRowMap?.set(baseRow + out.length, i);
    const renderedRow = renderRunRow(rows[i]!, i === snap.runIndex, rowWidth, theme, nowMs);
    if (showRail) {
      const rail = railLines[i - win.start] ?? " ".repeat(FLOW_RAIL_COLS);
      out.push(clamp(` ${rail}${renderedRow}`, width));
    } else {
      out.push(renderedRow);
    }
  }
  if (win.end < rows.length) out.push(clamp(`${overflowIndent}${theme.fg("dim", `… ${rows.length - win.end} below`)}`, width));
  return out;
}

function renderAgentRow(agent: DashboardAgentItem, focused: boolean, width: number, theme: FooterThemeAdapter): string[] {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const name = agent.isDefault ? "(default)" : `@${agent.name}`;
  const styledName = focused ? theme.bold(theme.fg("accent", name)) : theme.fg("text", name);
  const meta = `${theme.fg("dim", `[${agent.capability}]`)}  ${theme.fg("muted", agent.modelLabel)}  ${theme.fg("dim", `effort:${agent.effortLabel}`)}`;
  const lines = [clamp(` ${cursor} ${styledName}  ${meta}`, width)];
  if (agent.description) {
    lines.push(clamp(`     ${theme.fg("dim", clipRedactedPreview(agent.description, Math.max(12, width - 6)))}`, width));
  }
  return lines;
}

function computeStickyItemWindow(total: number, focusedIndex: number, visibleCount: number, prevStart?: number): { start: number; end: number } {
  const count = Math.max(1, Math.min(total, visibleCount));
  const maxStart = Math.max(0, total - count);
  let start = prevStart !== undefined && Number.isFinite(prevStart)
    ? Math.max(0, Math.min(Math.floor(prevStart), maxStart))
    : Math.max(0, Math.min(focusedIndex - Math.floor(count / 2), maxStart));
  if (focusedIndex < start) start = focusedIndex;
  else if (focusedIndex >= start + count) start = Math.min(maxStart, focusedIndex - count + 1);
  return { start, end: Math.min(total, start + count) };
}

function renderAgentsTab(
  state: SubagentDashboardState,
  width: number,
  theme: FooterThemeAdapter,
  terminalRows?: number,
  baseRow = 3,
  agentRowMap?: Map<number, number>,
): string[] {
  const { agents } = state.snapshot.data;
  if (agents.length === 0) return [clamp(`  ${theme.fg("muted", "No agent roles available.")}`, width)];
  const hasTerminalRows = resolvePositiveTerminalRows(terminalRows) !== undefined;
  let win: { start: number; end: number };
  if (hasTerminalRows) {
    const lineBudget = resolveAdaptivePanelViewport({
      terminalRows,
      chromeRows: 6,
      ratio: 0.5,
      minRows: 2,
      maxRows: 18,
      defaultRows: MAX_LIST_ROWS,
    });
    const slots = agents.length * 2 <= lineBudget ? agents.length : Math.max(1, Math.floor(Math.max(2, lineBudget - 2) / 2));
    state.setListViewportRows(slots * 2);
    win = computeStickyItemWindow(agents.length, state.snapshot.agentIndex, slots, state.getAgentWindowStart());
  } else {
    state.setListViewportRows(10);
    win = computeBoundedListWindow(agents.length, state.snapshot.agentIndex, 5, state.getAgentWindowStart());
  }
  state.setAgentWindowStart(win.start);
  const out: string[] = [];
  if (win.start > 0) out.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    const agentLines = renderAgentRow(agents[i]!, i === state.snapshot.agentIndex, width, theme);
    for (let r = 0; r < agentLines.length; r += 1) agentRowMap?.set(baseRow + out.length + r, i);
    out.push(...agentLines);
  }
  if (win.end < agents.length) out.push(clamp(`  ${theme.fg("dim", `… ${agents.length - win.end} below`)}`, width));
  return out;
}

function formatDefaultTimeoutLabel(sec: number): string {
  if (sec >= 3600) return `${Math.round(sec / 3600)}h`;
  if (sec >= 60) return `${Math.round(sec / 60)}m`;
  return `${sec}s`;
}

function renderSettingsTab(state: SubagentDashboardState, width: number, theme: FooterThemeAdapter): string[] {
  const s = state.snapshot.data.settings;
  const timeoutLabel = formatDefaultTimeoutLabel(s.defaultTimeoutSec);
  const turnsLabel = s.defaultMaxTurns !== undefined ? `${s.defaultMaxTurns} turns` : "unlimited turns";
  return [
    clamp(`  ${theme.fg("muted", "Default model:")}   ${theme.fg("text", s.defaultModelLabel)}`, width),
    clamp(`  ${theme.fg("muted", "Default effort:")}  ${theme.fg("text", s.defaultEffortLabel)}`, width),
    clamp(`  ${theme.fg("muted", "Default budget:")}  ${theme.fg("text", `${turnsLabel} · ${timeoutLabel} timeout`)}`, width),
    clamp(
      `  ${theme.fg("muted", "Session overrides:")} ${theme.fg(s.sessionOverrideCount > 0 ? "accent" : "dim", String(s.sessionOverrideCount))}`,
      width,
    ),
  ];
}

function sanitizeDetailLine(raw: string): string {
  return sanitizeRedactedMultilineText(raw).replace(/\n+/g, " ").trim();
}

function formatDashboardStepLine(
  step: { toolName: string; detail?: string; status: string; durationMs?: number },
  bodyWidth: number,
  theme: FooterThemeAdapter,
): string {
  const tag =
    step.status === "done"
      ? theme.fg("success", "✓")
      : step.status === "running"
        ? theme.fg("warning", "●")
        : theme.fg("error", "✗");
  const dur = step.durationMs !== undefined ? theme.fg("dim", ` (${formatSubagentDuration(step.durationMs)})`) : "";
  const detail = step.detail ? ` ${clipRedactedPreview(step.detail, 120)}` : "";
  return truncateAnsiToWidth(`  ${tag} ${sanitizeSubagentDisplayText(step.toolName)}${detail}${dur}`, bodyWidth);
}

function buildPinnedDetailHeader(
  row: SubagentDashboardRunRow,
  width: number,
  theme: FooterThemeAdapter,
  nowMs: number,
): string[] {
  const promptArtifacts = row.kind === "history" ? row.item.artifacts : undefined;
  const promptText = formatSubagentSummaryPreview(row.item.prompt, Math.max(20, width - 12), undefined, promptArtifacts) || "(empty)";
  if (row.kind === "running") {
    const r = row.item;
    const elapsed = formatSubagentDuration(Math.max(0, nowMs - r.startedAt));
    const turnTag = r.maxTurns !== undefined ? `turn ${r.turn}/${r.maxTurns}` : `turn ${r.turn}`;
    const tok = sumSubagentUsageTokens(r.usage);
    const meta = [turnTag, `${r.toolCalls} tools`, tok > 0 ? `${formatCompactTokens(tok)} tok` : undefined, elapsed]
      .filter(Boolean)
      .join(" · ");
    const safeRole = sanitizeSubagentDisplayText(r.role) || "subagent";
    const roleTag = `@${safeRole} [${r.capability}]${r.model ? ` · ${sanitizeSubagentDisplayText(r.model)}` : ""}${r.effort ? ` · ${sanitizeSubagentDisplayText(r.effort)}` : ""}`;
    return [
      clamp(`  ${formatStatusInline("running", theme)} ${theme.fg("dim", "·")} ${theme.fg("muted", meta)}  ${theme.fg("dim", roleTag)}`, width),
      clamp(`  ${theme.fg("dim", `Prompt: ${promptText}`)}`, width),
    ];
  }
  const h = row.item;
  const tok = sumSubagentUsageTokens(h.usage);
  const meta = `${h.turnsUsed} turns · ${h.toolCalls} tools · ${formatCompactTokens(tok)} tok · ${formatSubagentDuration(h.durationMs)}`;
  const safeRole = sanitizeSubagentDisplayText(h.role) || "subagent";
  const roleTag = `@${safeRole} [${h.capability}]${h.model ? ` · ${sanitizeSubagentDisplayText(h.model)}` : ""}${h.effort ? ` · ${sanitizeSubagentDisplayText(h.effort)}` : ""}`;
  return [
    clamp(`  ${formatStatusInline(h.status, theme)} ${theme.fg("dim", `· ${meta}  ${roleTag}`)}`, width),
    clamp(`  ${theme.fg("dim", `Prompt: ${promptText}`)}`, width),
  ];
}

function buildRunningDetailLines(
  r: Extract<SubagentDashboardRunRow, { kind: "running" }>["item"],
  bodyWidth: number,
  theme: FooterThemeAdapter,
): string[] {
  const out: string[] = [];
  const steps = r.steps ?? [];
  if (steps.length > 0) {
    const totalStepCount = Math.max(r.toolCalls, steps.length);
    const omittedCount = Math.max(0, totalStepCount - steps.length);
    out.push(theme.bold(theme.fg("text", `Steps (${totalStepCount}):`)));
    if (omittedCount > 0) {
      out.push(theme.fg("dim", `  … ${omittedCount} earlier step(s) omitted`));
    }
    for (const step of steps) out.push(formatDashboardStepLine(step, bodyWidth, theme));
  }
  const streamLines = r.streamLines ?? [];
  if (streamLines.length > 0) {
    if (out.length > 0) out.push("");
    out.push(theme.bold(theme.fg("text", "Live output:")));
    for (const clean of sanitizeRedactedMultilineText(streamLines.join("\n")).split("\n")) {
      const trimmed = clean.trimEnd();
      out.push(...(trimmed ? wrapTextWithAnsi(theme.fg("text", trimmed), bodyWidth) : [""]));
    }
  } else {
    const cleanPreview = r.preview ? sanitizeDetailLine(r.preview) : "";
    if (cleanPreview) {
      if (out.length > 0) out.push("");
      out.push(theme.bold(theme.fg("text", "Live preview:")));
      out.push(...wrapTextWithAnsi(theme.fg("text", cleanPreview), bodyWidth));
    } else if (steps.length === 0) {
      out.push(theme.bold(theme.fg("text", "Live activity:")));
      out.push(...wrapTextWithAnsi(theme.fg("text", clipRedactedPreview(r.detail || "running...", 240)), bodyWidth));
    }
  }
  return out;
}

function buildDetailBodyLines(row: SubagentDashboardRunRow, bodyWidth: number, theme: FooterThemeAdapter): string[] {
  if (row.kind === "running") return buildRunningDetailLines(row.item, bodyWidth, theme);

  const out: string[] = [];
  const h = row.item;
  if (h.steps.length > 0) {
    out.push(theme.bold(theme.fg("text", `Steps (${h.steps.length}):`)));
    for (const step of h.steps) out.push(formatDashboardStepLine(step, bodyWidth, theme));
    out.push("");
  }
  out.push(theme.bold(theme.fg("text", "Summary:")));
  const resolvedSummary = rewriteExpiredSpillPathsInText(h.summary || "(no summary returned)", undefined, h.artifacts);
  const sanitizedSummary = sanitizeRedactedMultilineText(resolvedSummary);
  for (const line of sanitizedSummary.split("\n")) {
    const trimmed = line.trimEnd();
    out.push(...(trimmed ? wrapTextWithAnsi(theme.fg("text", trimmed), bodyWidth) : [""]));
  }
  if (h.artifacts && h.artifacts.length > 0) {
    out.push("", theme.bold(theme.fg("text", "Artifacts:")));
    for (const art of h.artifacts) {
      out.push(...wrapTextWithAnsi(theme.fg("muted", `  - ${formatSubagentArtifactLine(art)}`), bodyWidth));
    }
  }
  return out;
}

function renderDetailView(
  state: SubagentDashboardState,
  width: number,
  theme: FooterThemeAdapter,
  nowMs: number,
  terminalRows?: number,
): string[] {
  const row = state.snapshot.selectedRun;
  if (!row) return renderRunsTab(state, width, theme, nowMs, terminalRows);
  const bodyWidth = Math.max(12, width - 4);
  const pinnedHeader = buildPinnedDetailHeader(row, width, theme, nowMs);
  const viewportRows = resolveAdaptivePanelViewport({
    terminalRows,
    chromeRows: pinnedHeader.length + 5,
    ratio: 0.72,
    minRows: 4,
    maxRows: 48,
    defaultRows: MAX_DETAIL_VIEWPORT_ROWS,
  });
  const allLines = state.getDetailBodyLines(row, bodyWidth, theme, () => buildDetailBodyLines(row, bodyWidth, theme));
  const maxScroll = Math.max(0, allLines.length - viewportRows);
  state.setDetailMaxScroll(maxScroll, viewportRows);
  const start = state.snapshot.detailScroll;
  const visible = allLines.slice(start, start + viewportRows);

  const rangeTag =
    allLines.length > viewportRows
      ? ` (${start + 1}-${Math.min(allLines.length, start + viewportRows)}/${allLines.length})`
      : "";
  const liveTag = row.kind === "running" && state.snapshot.followTail ? " · LIVE" : "";
  const lines: string[] = [
    renderPanelDivider(`Subagent #${row.item.id} · @${row.item.role}${rangeTag}${liveTag}`, width, theme),
    ...pinnedHeader,
    "",
  ];
  for (const line of visible) lines.push(clamp(`  ${line}`, width));

  const hints: ActionHintItem[] = [
    { key: "↑↓/PgUp/PgDn", compactKey: "↑↓", label: "scroll", priority: "optional" },
    { key: "g/End", label: "top/tail", priority: "optional" },
    ...(row.kind === "history" && row.item.messages.length > 0 ? [{ key: "r", label: "resume", priority: "primary" as const }] : []),
    ...(row.kind === "running" && row.item.steerable ? [{ key: "s", label: "steer", priority: "primary" as const }] : []),
    ...(row.kind === "running" && row.item.stoppable !== false ? [{ key: "x", label: "stop", priority: "primary" as const }] : []),
    { key: "Esc", label: "back", priority: "primary" },
  ];
  lines.push("", renderFittedActionHints(hints, width, theme), renderPanelBottomRule(width, theme));
  return lines;
}

function buildListFooterHints(state: SubagentDashboardState): ActionHintItem[] {
  const snap = state.snapshot;
  if (snap.tab === "runs") {
    const sel = snap.selectedRun;
    return [
      { key: "↑↓", label: "move", priority: "optional" },
      ...(sel ? [{ key: "Enter", label: "inspect", priority: "primary" as const }] : []),
      ...(sel?.kind === "history" && sel.item.messages.length > 0 ? [{ key: "r", label: "resume", priority: "secondary" as const }] : []),
      ...(sel?.kind === "running" && sel.item.steerable ? [{ key: "s", label: "steer", priority: "secondary" as const }] : []),
      ...(sel?.kind === "running" && sel.item.stoppable !== false ? [{ key: "x", label: "stop", priority: "primary" as const }] : []),
      { key: "Tab", label: "switch", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
  }
  if (snap.tab === "agents") {
    return [
      { key: "↑↓", label: "move", priority: "optional" },
      { key: "Enter", label: "launch", priority: "primary" },
      { key: "e", label: "effort", priority: "secondary" },
      { key: "m", label: "model", priority: "secondary" },
      { key: "Tab", label: "switch", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
  }
  return [
    { key: "e", label: "effort", priority: "secondary" },
    { key: "m", label: "model", priority: "secondary" },
    ...(snap.data.settings.sessionOverrideCount > 0 ? [{ key: "c", label: "clear overrides", priority: "secondary" as const }] : []),
    { key: "Tab", label: "switch", priority: "secondary" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
}

export function renderSubagentDashboard(
  state: SubagentDashboardState,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number = () => Date.now(),
  options?: SubagentDashboardRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const nowMs = now();
  const snap = state.snapshot;
  if (snap.view === "detail") {
    options?.onHitMap?.({ tabHits: [], runRowMap: new Map(), agentRowMap: new Map() });
    return renderDetailView(state, safeWidth, theme, nowMs, options?.terminalRows);
  }

  const tabs = renderTabBar(
    snap.tab,
    state.getHoveredTab(),
    snap.data.running.length,
    snap.data.history.length,
    snap.data.agents.length,
    safeWidth,
    theme,
    1,
  );
  const runRowMap = new Map<number, number>();
  const agentRowMap = new Map<number, number>();
  const body =
    snap.tab === "runs"
      ? renderRunsTab(state, safeWidth, theme, nowMs, options?.terminalRows, 3, runRowMap, options?.effectsMode ?? "power")
      : snap.tab === "agents"
        ? renderAgentsTab(state, safeWidth, theme, options?.terminalRows, 3, agentRowMap)
        : renderSettingsTab(state, safeWidth, theme);
  options?.onHitMap?.({ tabHits: tabs.tabHits, runRowMap, agentRowMap });

  return [
    renderPanelDivider("Subagents", safeWidth, theme),
    tabs.line,
    "",
    ...body,
    "",
    renderFittedActionHints(buildListFooterHints(state), safeWidth, theme),
    renderPanelBottomRule(safeWidth, theme),
  ];
}
