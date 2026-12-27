import { clipRedactedPreview } from "../guard/redacted-preview.js";
import type {
  ParallelReadonlySubagentsResult,
  ParallelSubagentsProgress,
  ParallelTaskProgressItem,
} from "../subagent-parallel.js";
import { formatExpandCue, renderDockHairline } from "../tui/action-hint.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui/tui-primitives.js";
import { sanitizeSubagentDisplayText, sumSubagentUsageTokens } from "./activity-log.js";
import {
  type SubagentRenderOptions,
  type ToolResultLike,
  alignRow,
  alignRowWithDroppableHint,
  combineSummaryAndError,
  formatBulletDot,
  formatExpandedBodyLines,
  formatParensSegment,
  formatStepLine,
  formatSubagentDuration,
  formatSubagentStatusMeta,
  formatWrappedLeafLines,
  isAbnormalSubagentStatus,
  isRecord,
  renderFallbackBullet,
} from "./subagent-render-helpers.js";

export interface ActiveSubagentWidgetEntry {
  id: string;
  dashboardRunId?: string;
  role: string;
  model?: string;
  detail?: string;
  startedAt: number;
}

const MAX_ACTIVE_WIDGET_ROWS = 3;

const isParallelProgress = (v: unknown): v is ParallelSubagentsProgress => isRecord(v) && Array.isArray(v.tasks) && typeof v.total === "number";
const isParallelResult = (v: unknown): v is ParallelReadonlySubagentsResult => isRecord(v) && Array.isArray(v.results) && typeof v.total === "number";

function formatParallelTaskDetail(item: ParallelTaskProgressItem): string | undefined {
  const raw = item.state === "running" ? item.lastActivity : item.summaryPreview;
  return raw ? clipRedactedPreview(raw, 140) : undefined;
}

export function renderParallelCallLinesInternal(
  args: { tasks?: ReadonlyArray<{ id?: string; agent?: string }> } | undefined,
  width: number,
  theme: FooterThemeAdapter,
  options: { padX?: number; runningFilled?: boolean; queued?: boolean } = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, options.padX ?? 1));
  const tasks = args?.tasks ?? [];
  const noun = tasks.length === 1 ? "agent" : "agents";
  const names = tasks
    .map((t, idx) => sanitizeSubagentDisplayText(t.id || t.agent || "") || `task-${idx + 1}`)
    .join(", ");
  const queued = Boolean(options.queued);
  const dot = formatBulletDot("running", theme, queued ? false : options.runningFilled);
  const label = queued ? theme.fg("muted", `Queued ${tasks.length} ${noun}`) : theme.fg("text", `Running ${tasks.length} ${noun}`);
  const head = `${pad}${dot} ${label}`;
  const budget = safeWidth - measureVisibleWidth(head) - 3;
  return [truncateAnsiToWidth(`${head}${formatParensSegment(names, budget, theme)}`, safeWidth)];
}

export function renderParallelCallLines(
  args: { tasks?: ReadonlyArray<{ id?: string; agent?: string }> } | undefined,
  width: number,
  theme: FooterThemeAdapter,
  options: { padX?: number; runningFilled?: boolean } = {},
): string[] {
  return renderParallelCallLinesInternal(args, width, theme, options);
}

function computeParallelLabel(item: ParallelTaskProgressItem): string {
  const safeId = sanitizeSubagentDisplayText(item.id) || "task";
  const safeAgent = item.agent ? sanitizeSubagentDisplayText(item.agent) : "";
  return safeAgent && safeAgent !== safeId ? `${safeId} (${safeAgent})` : safeId;
}

function renderParallelTaskRows(
  items: ReadonlyArray<ParallelTaskProgressItem>,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number,
  padX = 1,
): string[] {
  const indent = `${" ".repeat(Math.max(0, padX))}  `;
  const labels = items.map(computeParallelLabel);
  const labelWidth = Math.min(18, labels.reduce((m, label) => Math.max(m, measureVisibleWidth(label)), 0));
  const statusWidth = items.reduce((m, item) => Math.max(m, formatSubagentStatusMeta(item.state).label.length), 4);
  return items.map((item, idx) => {
    const connector = idx === items.length - 1 ? "└─" : "├─";
    const meta = formatSubagentStatusMeta(item.state);
    const clippedLabel = truncateAnsiToWidth(labels[idx]!, Math.max(1, labelWidth));
    const labelPadded = `${clippedLabel}${" ".repeat(Math.max(0, labelWidth - measureVisibleWidth(clippedLabel)))}`;
    const elapsedMs = item.durationMs ?? (item.startedAt !== undefined ? Math.max(0, now() - item.startedAt) : 0);
    const statsParts = [
      (item.toolCalls ?? 0) > 0 ? `${item.toolCalls}t` : undefined,
      (item.totalTokens ?? 0) > 0 ? formatCompactTokens(item.totalTokens ?? 0) : undefined,
      elapsedMs > 0 ? formatSubagentDuration(elapsedMs) : undefined,
    ].filter(Boolean);
    const detail = formatParallelTaskDetail(item);
    const detailColor: FooterThemeColor =
      item.state === "error" ? "error" : isAbnormalSubagentStatus(item.state) ? "warning" : "muted";
    const left = `${indent}${theme.fg("dim", connector)} ${theme.fg("text", labelPadded)}  ${theme.fg(meta.color, meta.label.padEnd(statusWidth, " "))}${detail ? `  ${theme.fg(detailColor, detail)}` : ""}`;
    return alignRow(left, statsParts.length > 0 ? theme.fg("dim", statsParts.join(" ")) : "", width);
  });
}

function renderExpandedParallelSections(
  results: ParallelReadonlySubagentsResult["results"],
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const lines: string[] = [];
  for (const { id, result } of results) {
    lines.push("");
    const safeId = sanitizeSubagentDisplayText(id) || "task";
    const safeAgent = result.agent ? sanitizeSubagentDisplayText(result.agent) : "";
    const safeRunId = result.runId ? sanitizeSubagentDisplayText(result.runId) : "";
    const rolePart = safeAgent && safeAgent !== safeId ? ` @${safeAgent}` : "";
    const runTag = safeRunId ? ` ${theme.fg("dim", `#${safeRunId}`)}` : "";
    const meta = formatSubagentStatusMeta(result.status);
    lines.push(truncateAnsiToWidth(`  ${theme.bold(theme.fg("accent", `[${safeId}]${rolePart}`))}${runTag}  ${theme.fg(meta.color, meta.label)}`, width));
    for (const step of result.steps ?? []) {
      lines.push(formatStepLine(step, width, theme, "    "));
    }
    lines.push(...formatExpandedBodyLines(combineSummaryAndError(result.summary, result.error) || "(no summary)", width, theme, "    "));
  }
  return lines;
}

function renderInlineParallelFailures(
  results: ParallelReadonlySubagentsResult["results"],
  width: number,
  theme: FooterThemeAdapter,
  expandHint = "ctrl+o to expand",
): string[] {
  const failed = results.filter((entry) => isAbnormalSubagentStatus(entry.result.status));
  if (failed.length === 0) return [];
  const lines: string[] = [];
  for (const { id, result } of failed.slice(0, 3)) {
    const safeId = sanitizeSubagentDisplayText(id) || "task";
    const meta = formatSubagentStatusMeta(result.status);
    const errText = result.error?.trim();
    const sumText = result.summary.trim();
    const headline = errText
      ? `[${safeId}] Error: ${clipRedactedPreview(errText, 180)}`
      : `[${safeId}] ${clipRedactedPreview(sumText || "(no summary)", 180)}`;
    lines.push(...formatWrappedLeafLines(headline, width, meta.color, theme, 2, "    "));
    if (errText && sumText) {
      lines.push(truncateAnsiToWidth(`      ${theme.fg("muted", `Partial: ${clipRedactedPreview(sumText, 140)}`)}`, width));
    }
  }
  if (failed.length > 3) {
    lines.push(truncateAnsiToWidth(`    ${theme.fg("dim", `⎿ +${failed.length - 3} more failed tasks (${expandHint})`)}`, width));
  }
  return lines;
}

function buildParallelResultHeader(
  res: ParallelReadonlySubagentsResult,
  head: string,
  statsParts: string,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
  expandHint = "ctrl+o to expand",
): string {
  if (!expanded && res.failed > 0) {
    const detail = `${res.completed}/${res.total} done, ${res.failed} failed${statsParts ? ` · ${statsParts}` : ""}`;
    const cue = formatExpandCue(expandHint, theme);
    const tail = cue ? ` ${cue}` : "";
    return truncateAnsiToWidth(`${head}${formatParensSegment(detail, width - measureVisibleWidth(head) - measureVisibleWidth(tail) - 3, theme)}${tail}`, width);
  }
  const failedPart = res.failed > 0 ? `, ${theme.fg("warning", `${res.failed} failed`)}` : "";
  const summaryMeta = `${theme.fg("muted", `${res.completed}/${res.total} done`)}${failedPart}  ${theme.fg("dim", statsParts)}`;
  return alignRowWithDroppableHint(`${head}  ${summaryMeta}`, theme.fg("dim", `concurrency ${res.maxConcurrency}`), width);
}

function renderParallelResultCard(
  res: ParallelReadonlySubagentsResult,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number,
  padX: number,
  expandHint = "ctrl+o to expand",
): string[] {
  const pad = " ".repeat(Math.max(0, padX));
  const tok = sumSubagentUsageTokens(res.usage);
  const head = `${pad}${formatBulletDot(res.failed > 0 ? "error" : "success", theme)} ${theme.fg("text", `Ran ${res.total} ${res.total === 1 ? "agent" : "agents"}`)}`;
  const statsParts = [tok > 0 ? `${formatCompactTokens(tok)} tok` : undefined, formatSubagentDuration(res.durationMs)].filter(Boolean).join(" · ");

  if (!expanded && res.failed === 0) {
    const cue = formatExpandCue(expandHint, theme);
    const tail = cue ? ` ${cue}` : "";
    const detail = [res.results.map(({ id }) => sanitizeSubagentDisplayText(id) || "task").join(", "), statsParts].filter(Boolean).join(" · ");
    return [truncateAnsiToWidth(`${head}${formatParensSegment(detail, width - measureVisibleWidth(head) - measureVisibleWidth(tail) - 3, theme)}${tail}`, width)];
  }

  const lines = [buildParallelResultHeader(res, head, statsParts, expanded, width, theme, expandHint)];
  const items: ParallelTaskProgressItem[] = res.results.map(({ id, result }) => ({
    id,
    agent: result.agent,
    capability: result.capability === "readonly-shell" ? "readonly-shell" : "readonly",
    state: result.status,
    toolCalls: result.toolCalls ?? result.steps?.length ?? 0,
    totalTokens: sumSubagentUsageTokens(result.usage),
    durationMs: result.durationMs,
    summaryPreview: clipRedactedPreview(result.error ? `Error: ${result.error}` : result.summary || "(no summary)", 100),
  }));
  lines.push(...renderParallelTaskRows(items, width, theme, now, padX));
  if (expanded) lines.push(...renderExpandedParallelSections(res.results, width, theme));
  else if (res.failed > 0) lines.push(...renderInlineParallelFailures(res.results, width, theme, expandHint));
  return lines;
}

export function renderParallelResultLines(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const now = options.now ?? (() => Date.now());
  const padX = options.padX ?? 1;

  if (options.isPartial && isParallelProgress(result.details)) {
    const p = result.details;
    const pad = " ".repeat(Math.max(0, padX));
    const noun = p.total === 1 ? "agent" : "agents";
    const dot = formatBulletDot("running", theme, Boolean(options.runningFilled));
    const head = `${pad}${dot} ${theme.fg("text", `Running ${p.total} ${noun}`)}`;
    const elapsed = p.startedAt !== undefined ? formatSubagentDuration(Math.max(0, now() - p.startedAt)) : undefined;
    const detail = [`${p.completed}/${p.total} done`, elapsed, p.running > 0 ? `${p.running} running` : undefined].filter(Boolean).join(" · ");
    const budget = safeWidth - measureVisibleWidth(head) - 3;
    const lines = [truncateAnsiToWidth(`${head}${formatParensSegment(detail, budget, theme)}`, safeWidth)];
    lines.push(...renderParallelTaskRows(p.tasks, safeWidth, theme, now, padX));
    return lines;
  }

  if (isParallelResult(result.details)) {
    return renderParallelResultCard(result.details, options.expanded, safeWidth, theme, now, padX, options.expandHint);
  }
  return renderFallbackBullet(result, safeWidth, padX, theme);
}

function formatShortModelTag(model: string | undefined): string {
  if (!model) return "";
  const trimmed = model.trim();
  if (!trimmed) return "";
  const slash = trimmed.indexOf("/");
  const raw = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return clipRedactedPreview(raw, 40);
}

export function renderActiveSubagentsWidgetLines(
  entries: ReadonlyArray<ActiveSubagentWidgetEntry>,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number = () => Date.now(),
): string[] {
  if (entries.length === 0) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const nowMs = now();
  const visible = entries.slice(0, MAX_ACTIVE_WIDGET_ROWS);
  const overflow = entries.length - visible.length;
  const lines = visible.map((entry, idx) => {
    const roleLabel = clipRedactedPreview(entry.role.replace(/^@/, ""), 36) || "subagent";
    const modelShort = formatShortModelTag(entry.model);
    const modelPart = modelShort ? ` ${theme.fg("dim", "·")} ${theme.fg("muted", modelShort)}` : "";
    const elapsedPart = ` ${theme.fg("dim", `· ${formatSubagentDuration(Math.max(0, nowMs - entry.startedAt))}`)}`;
    const head = ` ${theme.fg("accent", "●")} ${theme.fg("text", `Agent(${roleLabel})`)}${modelPart}`;
    const hint = idx === 0 ? theme.fg("dim", "/agents ") : "";
    const rawDetail = entry.detail ? clipRedactedPreview(entry.detail, 64) : "";
    const detailBudget = safeWidth - measureVisibleWidth(head) - measureVisibleWidth(elapsedPart) - 2;
    const detailPart = rawDetail && detailBudget >= 6 ? `  ${theme.fg("muted", truncateAnsiToWidth(rawDetail, detailBudget, "…"))}` : "";
    return alignRowWithDroppableHint(`${head}${detailPart}${elapsedPart}`, hint, safeWidth);
  });
  if (overflow > 0) {
    lines.push(truncateAnsiToWidth(` ${theme.fg("dim", `… +${overflow} more active`)}`, safeWidth));
  }
  lines.push(renderDockHairline(safeWidth, theme));
  return lines;
}
