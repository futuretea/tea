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
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m${secs}s`;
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

function statusMeta(status: string): { label: string; color: FooterThemeColor } {
  if (status === "completed" || status === "done") return { label: "done", color: "success" };
  if (status === "running") return { label: "running", color: "accent" };
  if (status === "queued") return { label: "queued", color: "dim" };
  if (status === "timeout") return { label: "timeout", color: "warning" };
  if (status === "turn_budget_exceeded") return { label: "max-turns", color: "warning" };
  if (status === "aborted") return { label: "aborted", color: "warning" };
  if (status === "blocked") return { label: "blocked", color: "warning" };
  return { label: "error", color: "error" };
}

function formatMetricsSummary(toolCalls: number, usage: SubagentUsageTotals | undefined, durationMs: number): string {
  const parts: string[] = [`${toolCalls} ${toolCalls === 1 ? "tool" : "tools"}`];
  const tok = sumSubagentUsageTokens(usage);
  if (tok > 0) parts.push(`${formatCompactTokens(tok)} tok`);
  parts.push(formatSubagentDuration(durationMs));
  return parts.join(" · ");
}

function formatRoleMeta(capability: string, model?: string, effort?: string): string {
  const parts = [capability];
  if (model) parts.push(model);
  if (effort) parts.push(effort);
  return parts.join(" · ");
}

function formatStepLine(step: SubagentStepRecord, width: number, theme: FooterThemeAdapter): string {
  const meta = statusMeta(step.status);
  const detailText = step.detail ? ` ${theme.fg("muted", step.detail)}` : "";
  const left = `  ${theme.fg("dim", "⎿")} ${theme.fg("text", step.toolName)}${detailText}`;
  const durPart = step.durationMs !== undefined && step.status !== "running" ? ` ${theme.fg("dim", formatSubagentDuration(step.durationMs))}` : "";
  const right = `${theme.fg(meta.color, meta.label)}${durPart}`;
  return alignRow(left, right, width);
}

function formatExpandedBodyLines(text: string, width: number, theme: FooterThemeAdapter): string[] {
  const rawLines = text.split(/\r?\n/);
  const out: string[] = [];
  const limit = Math.min(rawLines.length, EXPANDED_MAX_BODY_LINES);
  for (let i = 0; i < limit; i += 1) {
    const line = rawLines[i] ?? "";
    out.push(truncateAnsiToWidth(`  ${theme.fg("text", line)}`, width));
  }
  if (rawLines.length > EXPANDED_MAX_BODY_LINES) {
    out.push(truncateAnsiToWidth(`  ${theme.fg("dim", `+${rawLines.length - EXPANDED_MAX_BODY_LINES} more lines`)}`, width));
  }
  return out;
}

function isSubagentLiveProgress(value: unknown): value is SubagentLiveProgress {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "subagent_progress";
}

function isSubagentResult(value: unknown): value is SubagentResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { status?: unknown }).status === "string" &&
    typeof (value as { durationMs?: unknown }).durationMs === "number"
  );
}

function isParallelProgress(value: unknown): value is ParallelSubagentsProgress {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { tasks?: unknown }).tasks) &&
    typeof (value as { total?: unknown }).total === "number"
  );
}

function isParallelResult(value: unknown): value is ParallelReadonlySubagentsResult {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { results?: unknown }).results) &&
    typeof (value as { total?: unknown }).total === "number"
  );
}

function firstTextContent(result: ToolResultLike): string {
  for (const part of result.content) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      return part.text.trim();
    }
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
  const lines = [alignRow(`${title}  ${meta}`, metrics, width)];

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

function renderSettledSubagentLines(
  res: SubagentResult,
  rawText: string,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const role = res.agent || "subagent";
  const meta = statusMeta(res.status);
  const toolCalls = res.toolCalls ?? res.steps?.length ?? 0;
  const metrics = formatMetricsSummary(toolCalls, res.usage, res.durationMs);
  const idTag = res.runId ? ` ${theme.fg("dim", `#${res.runId}`)}` : "";
  const resumedTag = res.resumedFrom ? ` ${theme.fg("accent", "[resumed]")}` : "";
  const mutatedTag = res.mutated ? ` ${theme.fg("warning", "[mutated]")}` : "";
  const title = theme.bold(theme.fg("text", `Agent(${role})`));

  if (!expanded) {
    const left = `${title}${idTag}  ${theme.fg(meta.color, meta.label)} ${theme.fg("dim", metrics)}${resumedTag}${mutatedTag}`;
    const right = theme.fg("dim", "Ctrl+O expand");
    const previewSource = res.error ? `Error: ${res.error}` : res.summary || "(no summary returned)";
    const preview = clipRedactedPreview(previewSource, 140);
    return [
      alignRow(left, right, width),
      truncateAnsiToWidth(`  ${theme.fg("dim", "⎿")} ${theme.fg(res.error ? "error" : "muted", preview)}`, width),
    ];
  }

  const roleInfo = theme.fg("dim", formatRoleMeta(res.capability, res.model, res.effort));
  const lines = [alignRow(`${title}${idTag}  ${theme.fg(meta.color, meta.label)}  ${roleInfo}${resumedTag}${mutatedTag}`, theme.fg("muted", metrics), width)];
  for (const step of res.steps ?? []) {
    lines.push(formatStepLine(step, width, theme));
  }
  const body = combineSummaryAndError(res.summary, res.error) || rawText || "(no summary returned)";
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
  let maxLen = 0;
  for (const item of items) {
    maxLen = Math.max(maxLen, measureVisibleWidth(computeParallelLabel(item)));
  }
  return Math.min(18, maxLen);
}

function renderParallelTaskRow(
  item: ParallelTaskProgressItem,
  isLast: boolean,
  labelWidth: number,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number,
): string {
  const connector = isLast ? "└─" : "├─";
  const meta = statusMeta(item.state);
  const rawLabel = computeParallelLabel(item);
  const clippedLabel = truncateAnsiToWidth(rawLabel, Math.max(1, labelWidth));
  const labelPadded = `${clippedLabel}${" ".repeat(Math.max(0, labelWidth - measureVisibleWidth(clippedLabel)))}`;
  const elapsedMs = item.durationMs ?? (item.startedAt !== undefined ? Math.max(0, now() - item.startedAt) : 0);
  const statusPadded = meta.label.padEnd(7, " ");
  const statsParts: string[] = [];
  if ((item.toolCalls ?? 0) > 0) statsParts.push(`${item.toolCalls}t`);
  if ((item.totalTokens ?? 0) > 0) statsParts.push(formatCompactTokens(item.totalTokens ?? 0));
  if (elapsedMs > 0) statsParts.push(formatSubagentDuration(elapsedMs));

  const detail = item.state === "running" ? item.lastActivity : item.summaryPreview;
  const detailText = detail ? `  ${theme.fg("muted", detail)}` : "";
  const left = `  ${theme.fg("dim", connector)} ${theme.fg("text", labelPadded)}  ${theme.fg(meta.color, statusPadded)}${detailText}`;
  const right = statsParts.length > 0 ? theme.fg("dim", statsParts.join(" · ")) : "";
  return alignRow(left, right, width);
}

function renderParallelResultCard(
  res: ParallelReadonlySubagentsResult,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number,
): string[] {
  const tok = sumSubagentUsageTokens(res.usage);
  const tokPart = tok > 0 ? ` · ${formatCompactTokens(tok)} tok` : "";
  const summaryMeta = `${res.completed}/${res.total} done${tokPart} · ${formatSubagentDuration(res.durationMs)}`;
  const title = theme.bold(theme.fg("text", "Parallel Agents"));
  const right = expanded ? theme.fg("dim", `concurrency ${res.maxConcurrency}`) : theme.fg("dim", "Ctrl+O expand");
  const lines = [alignRow(`${title}  ${theme.fg("muted", summaryMeta)}`, right, width)];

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
  items.forEach((item, idx) => {
    lines.push(renderParallelTaskRow(item, idx === items.length - 1, labelWidth, width, theme, now));
  });

  if (expanded) {
    for (const { id, result } of res.results) {
      const role = result.agent ? `@${result.agent}` : "default";
      const runTag = result.runId ? ` ${theme.fg("dim", `#${result.runId}`)}` : "";
      lines.push(truncateAnsiToWidth(`  ${theme.bold(theme.fg("accent", `[${id}] ${role}`))}${runTag}`, width));
      for (const step of result.steps ?? []) {
        lines.push(formatStepLine(step, width, theme));
      }
      lines.push(...formatExpandedBodyLines(combineSummaryAndError(result.summary, result.error) || "(no summary)", width, theme));
    }
  }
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
    const elapsed = p.startedAt !== undefined ? ` · ${formatSubagentDuration(Math.max(0, now() - p.startedAt))}` : "";
    const headerLeft = `${theme.bold(theme.fg("accent", "Parallel Agents"))}  ${theme.fg("muted", `${p.completed}/${p.total} done${elapsed}`)}`;
    const headerRight = theme.fg("dim", `${p.running} running`);
    const lines = [alignRow(headerLeft, headerRight, safeWidth)];
    const labelWidth = computeParallelLabelWidth(p.tasks);
    p.tasks.forEach((task, idx) => {
      lines.push(renderParallelTaskRow(task, idx === p.tasks.length - 1, labelWidth, safeWidth, theme, now));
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

export function renderActiveSubagentsWidgetLines(
  entries: ReadonlyArray<ActiveSubagentWidgetEntry>,
  width: number,
  theme: FooterThemeAdapter,
  now: () => number = () => Date.now(),
): string[] {
  if (entries.length === 0) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const parts = entries.map((entry) => {
    const elapsed = formatSubagentDuration(Math.max(0, now() - entry.startedAt));
    const detail = entry.detail ? `${clipRedactedPreview(entry.detail, 32)} · ${elapsed}` : elapsed;
    return `${theme.fg("accent", entry.role)} ${theme.fg("dim", `[${detail}]`)}`;
  });
  const header = theme.bold(theme.fg("muted", `Subagents (${entries.length} active):`));
  return [truncateAnsiToWidth(`${header} ${parts.join(theme.fg("dim", ", "))}`, safeWidth)];
}
