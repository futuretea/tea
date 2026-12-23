import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  clipRedactedPreview,
  clipRedactedTailPreview,
  sanitizeRedactedMultilineText,
  sanitizeSubagentDisplayText,
  sumSubagentUsageTokens,
} from "../subagent-activity.js";
import { type ActionHintItem, formatActionHintItems } from "../tui/action-hint.js";
import {
  type FooterThemeAdapter,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-footer.js";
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

function renderDivider(title: string, width: number, theme: FooterThemeAdapter): string {
  const left = ` ${theme.fg("dim", "╌")} ${theme.bold(theme.fg("accent", title))} `;
  const fill = Math.max(0, width - measureVisibleWidth(left));
  return clamp(`${left}${theme.fg("borderMuted", "─".repeat(fill))}`, width);
}

function renderBottomRule(width: number, theme: FooterThemeAdapter): string {
  return clamp(` ${theme.fg("borderMuted", "╌".repeat(Math.max(0, width - 2)))}`, width);
}

function renderTabBar(active: SubagentDashboardTab, runningCount: number, historyCount: number, agentCount: number, width: number, theme: FooterThemeAdapter): string {
  const totalRuns = runningCount + historyCount;
  const tabs: Array<{ id: SubagentDashboardTab; label: string }> = [
    { id: "runs", label: `Runs (${runningCount > 0 ? `${runningCount} running/` : ""}${totalRuns})` },
    { id: "agents", label: `Agents (${agentCount})` },
    { id: "settings", label: "Settings" },
  ];
  const rendered = tabs.map((t) =>
    t.id === active ? theme.bold(theme.fg("accent", `[${t.label}]`)) : theme.fg("dim", t.label),
  );
  return clamp(`  ${rendered.join("  ")}`, width);
}

function computeWindow(total: number, cursor: number, maxVisible: number): { start: number; end: number } {
  if (total <= maxVisible) return { start: 0, end: total };
  const start = Math.max(0, Math.min(cursor - Math.floor(maxVisible / 2), total - maxVisible));
  return { start, end: Math.min(total, start + maxVisible) };
}

function renderRunRow(row: SubagentDashboardRunRow, focused: boolean, width: number, theme: FooterThemeAdapter, nowMs: number): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  if (row.kind === "running") {
    const r = row.item;
    const elapsed = formatSubagentDuration(Math.max(0, nowMs - r.startedAt));
    const head = ` ${cursor} ${formatStatusInline("running", theme, STATUS_BADGE_WIDTH)} ${theme.bold(theme.fg(focused ? "accent" : "text", `#${r.id}`))} ${theme.fg("muted", `@${r.role}`)}`;
    const turnTag = r.maxTurns !== undefined ? `t${r.turn}/${r.maxTurns}` : `t${r.turn}`;
    const tok = sumSubagentUsageTokens(r.usage);
    const rightParts = [turnTag, `${r.toolCalls}t`, tok > 0 ? formatCompactTokens(tok) : undefined, elapsed].filter(Boolean);
    const right = theme.fg("dim", rightParts.join(" · "));
    const clippedDetail = r.detail
      ? r.preview && r.detail === r.preview
        ? clipRedactedTailPreview(r.preview, 42)
        : clipRedactedPreview(r.detail, 42)
      : "";
    const detail = clippedDetail ? `  ${theme.fg("muted", clippedDetail)}` : "";
    return clamp(alignRow(`${head}${detail}`, right, width), width);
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
  const preview = clipRedactedPreview(h.summary || h.prompt, 44);
  const left = `${head}  ${theme.fg(focused ? "text" : "muted", preview)}`;
  return clamp(alignRow(left, theme.fg("dim", rightParts.join(" · ")), width), width);
}

function renderRunsTab(state: SubagentDashboardState, width: number, theme: FooterThemeAdapter, nowMs: number): string[] {
  const snap = state.snapshot;
  const rows = snap.runRows;
  if (rows.length === 0) {
    return [
      clamp(`  ${theme.fg("muted", "No subagent runs in this session yet.")}`, width),
      clamp(`  ${theme.fg("dim", "Use /agents @<role> <prompt> or press Tab to switch to Agents.")}`, width),
    ];
  }
  const win = computeWindow(rows.length, snap.runIndex, MAX_LIST_ROWS);
  const out: string[] = [];
  if (win.start > 0) out.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    out.push(renderRunRow(rows[i]!, i === snap.runIndex, width, theme, nowMs));
  }
  if (win.end < rows.length) out.push(clamp(`  ${theme.fg("dim", `… ${rows.length - win.end} below`)}`, width));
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

function renderAgentsTab(state: SubagentDashboardState, width: number, theme: FooterThemeAdapter): string[] {
  const { agents } = state.snapshot.data;
  if (agents.length === 0) return [clamp(`  ${theme.fg("muted", "No agent roles available.")}`, width)];
  const win = computeWindow(agents.length, state.snapshot.agentIndex, 5);
  const out: string[] = [];
  if (win.start > 0) out.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, width));
  for (let i = win.start; i < win.end; i += 1) {
    out.push(...renderAgentRow(agents[i]!, i === state.snapshot.agentIndex, width, theme));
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
  const promptText = clipRedactedPreview(row.item.prompt, Math.max(20, width - 12)) || "(empty)";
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
  const sanitizedSummary = sanitizeRedactedMultilineText(h.summary || "(no summary returned)");
  for (const line of sanitizedSummary.split("\n")) {
    const trimmed = line.trimEnd();
    out.push(...(trimmed ? wrapTextWithAnsi(theme.fg("text", trimmed), bodyWidth) : [""]));
  }
  return out;
}

function renderDetailView(state: SubagentDashboardState, width: number, theme: FooterThemeAdapter, nowMs: number): string[] {
  const row = state.snapshot.selectedRun;
  if (!row) return renderRunsTab(state, width, theme, nowMs);
  const bodyWidth = Math.max(12, width - 4);
  const allLines = state.getDetailBodyLines(row, bodyWidth, theme, () => buildDetailBodyLines(row, bodyWidth, theme));
  const maxScroll = Math.max(0, allLines.length - MAX_DETAIL_VIEWPORT_ROWS);
  state.setDetailMaxScroll(maxScroll);
  const start = state.snapshot.detailScroll;
  const visible = allLines.slice(start, start + MAX_DETAIL_VIEWPORT_ROWS);

  const rangeTag =
    allLines.length > MAX_DETAIL_VIEWPORT_ROWS
      ? ` (${start + 1}-${Math.min(allLines.length, start + MAX_DETAIL_VIEWPORT_ROWS)}/${allLines.length})`
      : "";
  const liveTag = row.kind === "running" && state.snapshot.followTail ? " · LIVE" : "";
  const lines: string[] = [
    renderDivider(`Subagent #${row.item.id} · @${row.item.role}${rangeTag}${liveTag}`, width, theme),
    ...buildPinnedDetailHeader(row, width, theme, nowMs),
    "",
  ];
  for (const line of visible) lines.push(clamp(`  ${line}`, width));

  const hints: ActionHintItem[] = [
    { key: "↑↓/PgUp/PgDn", label: "scroll" },
    { key: "g/End", label: "top/tail" },
    ...(row.kind === "history" && row.item.messages.length > 0 ? [{ key: "r", label: "resume" }] : []),
    ...(row.kind === "running" && row.item.stoppable !== false ? [{ key: "x", label: "stop" }] : []),
    { key: "Esc", label: "back" },
  ];
  lines.push("", clamp(`  ${formatActionHintItems(hints, theme)}`, width), renderBottomRule(width, theme));
  return lines;
}

function buildListFooterHints(state: SubagentDashboardState): ActionHintItem[] {
  const snap = state.snapshot;
  if (snap.tab === "runs") {
    const sel = snap.selectedRun;
    return [
      { key: "↑↓", label: "move" },
      ...(sel ? [{ key: "Enter", label: "inspect" }] : []),
      ...(sel?.kind === "history" && sel.item.messages.length > 0 ? [{ key: "r", label: "resume" }] : []),
      ...(sel?.kind === "running" && sel.item.stoppable !== false ? [{ key: "x", label: "stop" }] : []),
      { key: "Tab", label: "switch" },
      { key: "Esc", label: "close" },
    ];
  }
  if (snap.tab === "agents") {
    return [
      { key: "↑↓", label: "move" },
      { key: "Enter", label: "launch" },
      { key: "e", label: "effort" },
      { key: "m", label: "model" },
      { key: "Tab", label: "switch" },
      { key: "Esc", label: "close" },
    ];
  }
  return [
    { key: "e", label: "effort" },
    { key: "m", label: "model" },
    ...(snap.data.settings.sessionOverrideCount > 0 ? [{ key: "c", label: "clear overrides" }] : []),
    { key: "Tab", label: "switch" },
    { key: "Esc", label: "close" },
  ];
}

export function renderSubagentDashboard(
  state: SubagentDashboardState,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number = () => Date.now(),
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const nowMs = now();
  const snap = state.snapshot;
  if (snap.view === "detail") return renderDetailView(state, safeWidth, theme, nowMs);

  const body =
    snap.tab === "runs"
      ? renderRunsTab(state, safeWidth, theme, nowMs)
      : snap.tab === "agents"
        ? renderAgentsTab(state, safeWidth, theme)
        : renderSettingsTab(state, safeWidth, theme);

  return [
    renderDivider("Subagents", safeWidth, theme),
    renderTabBar(snap.tab, snap.data.running.length, snap.data.history.length, snap.data.agents.length, safeWidth, theme),
    "",
    ...body,
    "",
    clamp(`  ${formatActionHintItems(buildListFooterHints(state), theme)}`, safeWidth),
    renderBottomRule(safeWidth, theme),
  ];
}
