import {
  type SubagentLiveProgress,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  clipRedactedPreview,
  sumSubagentUsageTokens,
} from "./subagent-activity.js";
import type {
  ParallelReadonlySubagentsResult,
  ParallelSubagentsProgress,
  ParallelTaskProgressItem,
} from "./subagent-parallel.js";
import type { SubagentResult } from "./subagent-policy.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "./tui-footer.js";

export interface SubagentRenderOptions {
  expanded: boolean;
  isPartial: boolean;
  now?: () => number;
}

export interface ActiveSubagentWidgetEntry {
  id: string;
  role: string;
  detail?: string;
  startedAt: number;
}

export interface ToolResultLike {
  content: ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
  isError?: boolean;
}

const STREAM_VISIBLE_STEPS = 3;
const EXPANDED_MAX_BODY_LINES = 80;

export function formatSubagentDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${secs.toString().padStart(2, "0")}s`;
}

export function formatRelativeAge(timestampMs: number, nowMs: number = Date.now()): string {
  const deltaSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (deltaSec < 5) return "just now";
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function alignRow(left: string, right: string, width: number, minGap = 2): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const leftW = measureVisibleWidth(left);
  const rightW = measureVisibleWidth(right);
  if (rightW === 0) return truncateAnsiToWidth(left, safeWidth);
  if (leftW === 0) {
    return rightW <= safeWidth ? `${" ".repeat(safeWidth - rightW)}${right}` : truncateAnsiToWidth(right, safeWidth);
  }
  if (leftW + minGap + rightW <= safeWidth) {
    return `${left}${" ".repeat(safeWidth - leftW - rightW)}${right}`;
  }
  if (rightW + minGap < safeWidth) {
    const clippedLeft = truncateAnsiToWidth(left, safeWidth - rightW - minGap);
    const pad = Math.max(minGap, safeWidth - measureVisibleWidth(clippedLeft) - rightW);
    return `${clippedLeft}${" ".repeat(pad)}${right}`;
  }
  return truncateAnsiToWidth(left, safeWidth);
}

export function alignRowWithDroppableHint(left: string, rightHint: string, width: number, minGap = 2): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const leftW = measureVisibleWidth(left);
  const rightW = measureVisibleWidth(rightHint);
  if (rightW > 0 && leftW + minGap + rightW <= safeWidth) {
    return `${left}${" ".repeat(safeWidth - leftW - rightW)}${rightHint}`;
  }
  return truncateAnsiToWidth(left, safeWidth);
}

export function formatSubagentStatusMeta(status: string): { label: string; color: FooterThemeColor } {
  if (status === "completed" || status === "done") return { label: "done", color: "success" };
  if (status === "running") return { label: "running", color: "accent" };
  if (status === "queued") return { label: "queued", color: "dim" };
  if (status === "timeout") return { label: "timeout", color: "warning" };
  if (status === "turn_budget_exceeded") return { label: "max-turns", color: "warning" };
  if (status === "aborted") return { label: "aborted", color: "warning" };
  if (status === "blocked") return { label: "blocked", color: "warning" };
  return { label: "error", color: "error" };
}

function formatMetricsSummary(toolCalls: number, usage: SubagentUsageTotals | undefined, durationMs: number, compact = false): string {
  const parts: string[] = [compact ? `${toolCalls}t` : `${toolCalls} ${toolCalls === 1 ? "tool" : "tools"}`];
  const tok = sumSubagentUsageTokens(usage);
  if (tok > 0) parts.push(compact ? formatCompactTokens(tok) : `${formatCompactTokens(tok)} tok`);
  parts.push(formatSubagentDuration(durationMs));
  return parts.join(" ");
}

function formatRoleMeta(capability: string, model?: string, effort?: string): string {
  const parts = [capability];
  if (model) parts.push(model);
  if (effort) parts.push(effort);
  return parts.join("  ");
}

function formatStepLine(step: SubagentStepRecord, width: number, theme: FooterThemeAdapter, indent = "  "): string {
  const meta = formatSubagentStatusMeta(step.status);
  const detailText = step.detail ? ` ${theme.fg("muted", step.detail)}` : "";
  const left = `${indent}${theme.fg("dim", "⎿")} ${theme.fg("text", step.toolName)}${detailText}`;
  const durPart = step.durationMs !== undefined && step.status !== "running" ? ` ${theme.fg("dim", formatSubagentDuration(step.durationMs))}` : "";
  const right = `${theme.fg(meta.color, meta.label)}${durPart}`;
  return alignRow(left, right, width);
}

function wrapLineToWidth(line: string, maxWidth: number): string[] {
  if (maxWidth <= 1 || !line) return [line];
  if (measureVisibleWidth(line) <= maxWidth) return [line];

  const wrapped: string[] = [];
  let remaining = line;
  while (remaining.length > 0 && measureVisibleWidth(remaining) > maxWidth) {
    let acc = 0;
    let fitIdx = 0;
    let lastBreakIdx = -1;
    for (let i = 0; i < remaining.length; ) {
      const cp = remaining.codePointAt(i);
      if (cp === undefined) break;
      const step = cp > 0xffff ? 2 : 1;
      const ch = remaining.slice(i, i + step);
      const w = measureVisibleWidth(ch);
      if (acc + w > maxWidth) break;
      acc += w;
      i += step;
      fitIdx = i;
      if (ch === " " || ch === "\t") lastBreakIdx = i;
    }
    const splitAt = lastBreakIdx > 0 ? lastBreakIdx : Math.max(1, fitIdx);
    wrapped.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).replace(/^[ \t]+/, "");
  }
  if (remaining.length > 0 || wrapped.length === 0) wrapped.push(remaining);
  return wrapped;
}

function formatExpandedBodyLines(text: string, width: number, theme: FooterThemeAdapter, indent = "  "): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const contentWidth = Math.max(1, safeWidth - measureVisibleWidth(indent));
  const wrappedLines: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    for (const part of wrapLineToWidth(rawLine, contentWidth)) {
      wrappedLines.push(part);
    }
  }
  const out: string[] = [];
  const limit = Math.min(wrappedLines.length, EXPANDED_MAX_BODY_LINES);
  for (let i = 0; i < limit; i += 1) {
    const line = wrappedLines[i] ?? "";
    out.push(truncateAnsiToWidth(`${indent}${theme.fg("text", line)}`, safeWidth));
  }
  if (wrappedLines.length > EXPANDED_MAX_BODY_LINES) {
    out.push(truncateAnsiToWidth(`${indent}${theme.fg("dim", `+${wrappedLines.length - EXPANDED_MAX_BODY_LINES} more lines`)}`, safeWidth));
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSubagentLiveProgress(value: unknown): value is SubagentLiveProgress {
  return isRecord(value) && value.kind === "subagent_progress";
}

function isSubagentResult(value: unknown): value is SubagentResult {
  return isRecord(value) && typeof value.status === "string" && typeof value.durationMs === "number";
}

function isParallelProgress(value: unknown): value is ParallelSubagentsProgress {
  return isRecord(value) && Array.isArray(value.tasks) && typeof value.total === "number";
}

function isParallelResult(value: unknown): value is ParallelReadonlySubagentsResult {
  return isRecord(value) && Array.isArray(value.results) && typeof value.total === "number";
}

function firstTextContent(result: ToolResultLike): string {
  for (const part of result.content) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) return part.text.trim();
  }
  return "";
}

export function renderSubagentCallLines(
  args: { agent?: string; prompt?: string; resume?: string } | undefined,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const role = args?.agent?.trim() || "subagent";
  const resumeId = args?.resume?.trim().replace(/^#/, "");
  const resumeTag = resumeId ? ` ${theme.fg("dim", `resume #${resumeId}`)}` : "";
  const promptPreview = args?.prompt ? clipRedactedPreview(args.prompt, 70) : "";
  const title = theme.bold(theme.fg("accent", `Agent(${role})`));
  const suffix = promptPreview ? `  ${theme.fg("muted", promptPreview)}` : "";
  return [truncateAnsiToWidth(`${title}${resumeTag}${suffix}`, safeWidth)];
}

function isAbnormalSubagentStatus(status: string): boolean {
  return status !== "completed" && status !== "done" && status !== "running" && status !== "queued";
}

function formatWrappedLeafLines(
  text: string,
  width: number,
  color: FooterThemeColor,
  theme: FooterThemeAdapter,
  maxLines: number,
  indent = "  ",
): string[] {
  const lead = `${indent}${theme.fg("dim", "⎿")} `;
  const cont = `${indent}  `;
  const bodyWidth = Math.max(8, width - indent.length - 2);
  const wrapped = wrapLineToWidth(text, bodyWidth);
  const shown = wrapped.slice(0, maxLines);
  if (wrapped.length > maxLines && shown.length > 0) {
    shown[shown.length - 1] = truncateAnsiToWidth(`${shown[shown.length - 1] ?? ""}...`, bodyWidth);
  }
  return shown.map((line, idx) => truncateAnsiToWidth(`${idx === 0 ? lead : cont}${theme.fg(color, line)}`, width));
}

function renderStreamingSubagentLines(
  progress: SubagentLiveProgress,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number,
): string[] {
  const elapsed = Math.max(0, now() - progress.startedAt);
  const title = theme.bold(theme.fg("accent", `Agent(${progress.role})`));
  const meta = theme.fg("dim", formatRoleMeta(progress.capability, progress.model, progress.effort));
  const metrics = theme.fg("muted", formatMetricsSummary(progress.toolCalls, progress.usage, elapsed));
  const lines = [alignRow(`${title}  ${theme.fg("accent", "running")}  ${meta}`, metrics, width)];

  const hiddenCount = Math.max(0, progress.totalSteps - STREAM_VISIBLE_STEPS);
  if (hiddenCount > 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `⎿ +${hiddenCount} earlier tool uses`)}`, width));
  }

  const visibleSteps = progress.steps.slice(-STREAM_VISIBLE_STEPS);
  if (visibleSteps.length === 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `⎿ turn ${progress.turn}/${progress.maxTurns} thinking...`)}`, width));
  } else {
    for (const step of visibleSteps) {
      lines.push(formatStepLine(step, width, theme));
    }
  }
  return lines;
}

function combineSummaryAndError(summary: string, error: string | undefined): string {
  if (summary && error) return `${summary}\n\nError: ${error}`;
  if (error) return `Error: ${error}`;
  return summary;
}

function buildSettledBadges(res: SubagentResult, theme: FooterThemeAdapter): {
  idTag: string;
  flags: string;
} {
  const idTag = res.runId ? ` ${theme.fg("dim", `#${res.runId}`)}` : "";
  const mutatedTag = res.mutated ? ` ${theme.fg("warning", "[mutated]")}` : "";
  const resumedTag = res.resumedFrom ? ` ${theme.fg("accent", "[resumed]")}` : "";
  return { idTag, flags: `${mutatedTag}${resumedTag}` };
}

function renderAbnormalCollapsedLines(res: SubagentResult, width: number, theme: FooterThemeAdapter): string[] {
  const meta = formatSubagentStatusMeta(res.status);
  const lines: string[] = [];
  const steps = res.steps ?? [];
  const focusStep = [...steps].reverse().find((s) => s.status !== "done") ?? steps[steps.length - 1];
  if (focusStep) lines.push(formatStepLine(focusStep, width, theme));
  const errText = res.error?.trim();
  const sumText = res.summary.trim();
  if (errText) lines.push(...formatWrappedLeafLines(`Error: ${clipRedactedPreview(errText, 240)}`, width, meta.color, theme, 3));
  if (sumText) {
    const label = errText ? `Partial: ${clipRedactedPreview(sumText, 200)}` : clipRedactedPreview(sumText, 200);
    lines.push(...formatWrappedLeafLines(label, width, "muted", theme, 2));
  } else if (!errText) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", "⎿")} ${theme.fg("muted", "(no summary returned)")}`, width));
  }
  if (res.runId) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `⎿ Next: /subagent resume #${res.runId} <follow-up>`)}`, width));
  }
  return lines;
}

function renderSettledSubagentLines(
  res: SubagentResult,
  rawText: string,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const role = res.agent || "subagent";
  const meta = formatSubagentStatusMeta(res.status);
  const toolCalls = res.toolCalls ?? res.steps?.length ?? 0;
  const metrics = formatMetricsSummary(toolCalls, res.usage, res.durationMs, width < 84);
  const { idTag, flags } = buildSettledBadges(res, theme);
  const title = theme.bold(theme.fg("text", `Agent(${role})`));

  if (!expanded) {
    // Priority order ensures role, status, and safety badges ([mutated]/[resumed]) survive narrow widths.
    const core = `${title}  ${theme.fg(meta.color, meta.label)}${flags}`;
    const fullLeft = `${core}  ${theme.fg("dim", metrics)}${idTag}`;
    const compactLeft = `${core}  ${theme.fg("dim", metrics)}`;
    const left = measureVisibleWidth(fullLeft) <= width ? fullLeft : compactLeft;
    if (isAbnormalSubagentStatus(res.status)) {
      return [
        alignRowWithDroppableHint(left, theme.fg("dim", "Ctrl+O full trace"), width),
        ...renderAbnormalCollapsedLines(res, width, theme),
      ];
    }
    const previewSource = res.error ? `Error: ${res.error}` : res.summary || "(no summary returned)";
    const preview = clipRedactedPreview(previewSource, 140);
    return [
      alignRowWithDroppableHint(left, theme.fg("dim", "Ctrl+O expand"), width),
      truncateAnsiToWidth(`  ${theme.fg("dim", "⎿")} ${theme.fg(res.error ? "error" : "muted", preview)}`, width),
    ];
  }

  const roleInfo = theme.fg("dim", formatRoleMeta(res.capability, res.model, res.effort));
  const lines = [alignRow(`${title}${idTag}  ${theme.fg(meta.color, meta.label)}${flags}  ${roleInfo}`, theme.fg("muted", metrics), width)];
  const steps = res.steps ?? [];
  for (const step of steps) lines.push(formatStepLine(step, width, theme));
  const body = combineSummaryAndError(res.summary, res.error) || rawText || "(no summary returned)";
  if (steps.length > 0) lines.push("");
  lines.push(...formatExpandedBodyLines(body, width, theme));
  return lines;
}

export function renderSubagentResultLines(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const now = options.now ?? (() => Date.now());

  if (options.isPartial && isSubagentLiveProgress(result.details)) {
    return renderStreamingSubagentLines(result.details, safeWidth, theme, now);
  }
  if (isSubagentResult(result.details)) {
    return renderSettledSubagentLines(result.details, firstTextContent(result), options.expanded, safeWidth, theme);
  }
  const fallback = firstTextContent(result) || "(empty result)";
  const color: FooterThemeColor = result.isError ? "error" : "muted";
  return [truncateAnsiToWidth(theme.fg(color, clipRedactedPreview(fallback, 160)), safeWidth)];
}

export function renderParallelCallLines(
  args: { tasks?: ReadonlyArray<{ id?: string; agent?: string }> } | undefined,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const tasks = args?.tasks ?? [];
  const names = tasks.map((t, idx) => t.id || t.agent || `task-${idx + 1}`).join(", ");
  const title = theme.bold(theme.fg("accent", `Parallel Agents (${tasks.length})`));
  const suffix = names ? `  ${theme.fg("muted", names)}` : "";
  return [truncateAnsiToWidth(`${title}${suffix}`, safeWidth)];
}

function computeParallelLabel(item: ParallelTaskProgressItem): string {
  return item.agent && item.agent !== item.id ? `${item.id} (${item.agent})` : item.id;
}

function computeParallelLabelWidth(items: ReadonlyArray<ParallelTaskProgressItem>): number {
  return Math.min(18, items.reduce((m, item) => Math.max(m, measureVisibleWidth(computeParallelLabel(item))), 0));
}

function computeParallelStatusWidth(items: ReadonlyArray<ParallelTaskProgressItem>): number {
  return items.reduce((m, item) => Math.max(m, formatSubagentStatusMeta(item.state).label.length), 4);
}

function renderParallelTaskRow(
  item: ParallelTaskProgressItem,
  isLast: boolean,
  labelWidth: number,
  statusWidth: number,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number,
): string {
  const connector = isLast ? "└─" : "├─";
  const meta = formatSubagentStatusMeta(item.state);
  const rawLabel = computeParallelLabel(item);
  const clippedLabel = truncateAnsiToWidth(rawLabel, Math.max(1, labelWidth));
  const labelPadded = `${clippedLabel}${" ".repeat(Math.max(0, labelWidth - measureVisibleWidth(clippedLabel)))}`;
  const elapsedMs = item.durationMs ?? (item.startedAt !== undefined ? Math.max(0, now() - item.startedAt) : 0);
  const statusPadded = meta.label.padEnd(statusWidth, " ");
  const statsParts: string[] = [];
  if ((item.toolCalls ?? 0) > 0) statsParts.push(`${item.toolCalls}t`);
  if ((item.totalTokens ?? 0) > 0) statsParts.push(formatCompactTokens(item.totalTokens ?? 0));
  if (elapsedMs > 0) statsParts.push(formatSubagentDuration(elapsedMs));

  const detail = item.state === "running" ? item.lastActivity : item.summaryPreview;
  const detailColor: FooterThemeColor =
    item.state === "error" ? "error" : isAbnormalSubagentStatus(item.state) ? "warning" : "muted";
  const detailText = detail ? `  ${theme.fg(detailColor, detail)}` : "";
  const left = `  ${theme.fg("dim", connector)} ${theme.fg("text", labelPadded)}  ${theme.fg(meta.color, statusPadded)}${detailText}`;
  const right = statsParts.length > 0 ? theme.fg("dim", statsParts.join(" ")) : "";
  return alignRow(left, right, width);
}

function renderExpandedParallelSections(
  results: ParallelReadonlySubagentsResult["results"],
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const lines: string[] = [];
  for (const { id, result } of results) {
    lines.push("");
    const rolePart = result.agent && result.agent !== id ? ` @${result.agent}` : "";
    const runTag = result.runId ? ` ${theme.fg("dim", `#${result.runId}`)}` : "";
    const meta = formatSubagentStatusMeta(result.status);
    lines.push(truncateAnsiToWidth(`  ${theme.bold(theme.fg("accent", `[${id}]${rolePart}`))}${runTag}  ${theme.fg(meta.color, meta.label)}`, width));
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
): string[] {
  const failed = results.filter((entry) => isAbnormalSubagentStatus(entry.result.status));
  if (failed.length === 0) return [];
  const lines: string[] = [];
  for (const { id, result } of failed.slice(0, 3)) {
    const meta = formatSubagentStatusMeta(result.status);
    const errText = result.error?.trim();
    const sumText = result.summary.trim();
    const headline = errText
      ? `[${id}] Error: ${clipRedactedPreview(errText, 180)}`
      : `[${id}] ${clipRedactedPreview(sumText || "(no summary)", 180)}`;
    lines.push(...formatWrappedLeafLines(headline, width, meta.color, theme, 2, "    "));
    if (errText && sumText) {
      lines.push(truncateAnsiToWidth(`      ${theme.fg("muted", `Partial: ${clipRedactedPreview(sumText, 140)}`)}`, width));
    }
  }
  if (failed.length > 3) {
    lines.push(truncateAnsiToWidth(`    ${theme.fg("dim", `⎿ +${failed.length - 3} more failed tasks (Ctrl+O to inspect)`)}`, width));
  }
  return lines;
}

function renderParallelResultCard(
  res: ParallelReadonlySubagentsResult,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number,
): string[] {
  const tok = sumSubagentUsageTokens(res.usage);
  const failedPart = res.failed > 0 ? `, ${theme.fg("warning", `${res.failed} failed`)}` : "";
  const statsParts = [tok > 0 ? `${formatCompactTokens(tok)} tok` : undefined, formatSubagentDuration(res.durationMs)].filter(Boolean).join(" ");
  const summaryMeta = `${theme.fg("muted", `${res.completed}/${res.total} done`)}${failedPart}  ${theme.fg("dim", statsParts)}`;
  const title = theme.bold(theme.fg("text", "Parallel Agents"));
  const rightHint = expanded ? theme.fg("dim", `concurrency ${res.maxConcurrency}`) : theme.fg("dim", "Ctrl+O expand");
  const lines = [alignRowWithDroppableHint(`${title}  ${summaryMeta}`, rightHint, width)];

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
  const labelWidth = computeParallelLabelWidth(items);
  const statusWidth = computeParallelStatusWidth(items);
  items.forEach((item, idx) => {
    lines.push(renderParallelTaskRow(item, idx === items.length - 1, labelWidth, statusWidth, width, theme, now));
  });

  if (expanded) lines.push(...renderExpandedParallelSections(res.results, width, theme));
  else if (res.failed > 0) lines.push(...renderInlineParallelFailures(res.results, width, theme));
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

  if (options.isPartial && isParallelProgress(result.details)) {
    const p = result.details;
    const elapsed = p.startedAt !== undefined ? `  ${formatSubagentDuration(Math.max(0, now() - p.startedAt))}` : "";
    const headerLeft = `${theme.bold(theme.fg("accent", "Parallel Agents"))}  ${theme.fg("muted", `${p.completed}/${p.total} done`)}${theme.fg("dim", elapsed)}`;
    const headerRight = theme.fg("dim", `${p.running} running`);
    const lines = [alignRow(headerLeft, headerRight, safeWidth)];
    const labelWidth = computeParallelLabelWidth(p.tasks);
    const statusWidth = computeParallelStatusWidth(p.tasks);
    p.tasks.forEach((task, idx) => {
      lines.push(renderParallelTaskRow(task, idx === p.tasks.length - 1, labelWidth, statusWidth, safeWidth, theme, now));
    });
    return lines;
  }

  if (isParallelResult(result.details)) {
    return renderParallelResultCard(result.details, options.expanded, safeWidth, theme, now);
  }

  const fallback = firstTextContent(result) || "(empty result)";
  const color: FooterThemeColor = result.isError ? "error" : "muted";
  return [truncateAnsiToWidth(theme.fg(color, clipRedactedPreview(fallback, 160)), safeWidth)];
}

export interface PlainRenderComponent {
  render(width: number): string[];
  invalidate(): void;
}

export function makeLinesComponent(renderFn: (width: number) => string[]): PlainRenderComponent {
  return {
    invalidate() {},
    render(width: number): string[] {
      return renderFn(width);
    },
  };
}

const MAX_ACTIVE_WIDGET_ROWS = 3;

export function renderActiveSubagentsWidgetLines(
  entries: ReadonlyArray<ActiveSubagentWidgetEntry>,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number = () => Date.now(),
): string[] {
  if (entries.length === 0) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const nowMs = now();

  if (entries.length === 1 && entries[0]) {
    const entry = entries[0];
    const elapsed = theme.fg("dim", formatSubagentDuration(Math.max(0, nowMs - entry.startedAt)));
    const detail = entry.detail ? `  ${theme.fg("muted", clipRedactedPreview(entry.detail, 48))}` : "";
    const left = `${theme.bold(theme.fg("muted", "Subagents (1 active):"))}  ${theme.fg("accent", entry.role)}${detail}`;
    return [alignRow(left, elapsed, safeWidth)];
  }

  const lines = [truncateAnsiToWidth(theme.bold(theme.fg("muted", `Subagents (${entries.length} active)`)), safeWidth)];
  const visible = entries.slice(0, MAX_ACTIVE_WIDGET_ROWS);
  const overflow = entries.length - visible.length;
  visible.forEach((entry, idx) => {
    const isLast = idx === visible.length - 1 && overflow === 0;
    const connector = isLast ? "└─" : "├─";
    const elapsed = theme.fg("dim", formatSubagentDuration(Math.max(0, nowMs - entry.startedAt)));
    const detail = entry.detail ? `  ${theme.fg("muted", clipRedactedPreview(entry.detail, 48))}` : "";
    const left = `  ${theme.fg("dim", connector)} ${theme.fg("accent", entry.role)}${detail}`;
    lines.push(alignRow(left, elapsed, safeWidth));
  });
  if (overflow > 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `└─ +${overflow} more active`)}`, safeWidth));
  }
  return lines;
}
