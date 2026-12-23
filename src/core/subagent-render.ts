import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatExpandCue } from "./tui/action-hint.js";
import {
  type SubagentLiveProgress,
  clipRedactedPreview,
  clipRedactedTailPreview,
  sanitizeSubagentDisplayText,
  sumSubagentUsageTokens,
} from "./subagent-activity.js";
import type {
  ParallelReadonlySubagentsResult,
  ParallelSubagentsProgress,
  ParallelTaskProgressItem,
} from "./subagent-parallel.js";
import type { SubagentResult } from "./subagent-policy.js";
import {
  alignRow,
  alignRowWithDroppableHint,
  formatExpandedBodyLines,
  formatMetricsSummary,
  formatRelativeAge,
  formatRoleMeta,
  formatStepLine,
  formatSubagentDuration,
  formatSubagentStatusMeta,
} from "./subagent/subagent-render-helpers.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "./tui-footer.js";

export {
  alignRowWithDroppableHint,
  formatRelativeAge,
  formatSubagentDuration,
  formatSubagentStatusMeta,
};

export interface SubagentRenderOptions {
  expanded: boolean;
  isPartial: boolean;
  now?: () => number;
  padX?: number;
  runningFilled?: boolean;
  expandHint?: string;
}

export interface ActiveSubagentWidgetEntry {
  id: string;
  role: string;
  model?: string;
  detail?: string;
  startedAt: number;
}

export interface ToolResultLike {
  content: ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
  isError?: boolean;
}

const STREAM_VISIBLE_STEPS = 3;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isSubagentLiveProgress = (v: unknown): v is SubagentLiveProgress => isRecord(v) && v.kind === "subagent_progress";
const isSubagentResult = (v: unknown): v is SubagentResult => isRecord(v) && typeof v.status === "string" && typeof v.durationMs === "number";
const isParallelProgress = (v: unknown): v is ParallelSubagentsProgress => isRecord(v) && Array.isArray(v.tasks) && typeof v.total === "number";
const isParallelResult = (v: unknown): v is ParallelReadonlySubagentsResult => isRecord(v) && Array.isArray(v.results) && typeof v.total === "number";
const isBackgroundLaunchDetails = (v: unknown): v is { status: "running_background"; bgId: string; role: string; capability: string; model?: string; effort?: string } =>
  isRecord(v) && v.status === "running_background" && typeof v.bgId === "string" && typeof v.role === "string";

function firstTextContent(result: ToolResultLike): string {
  const hit = result.content.find((p) => p.type === "text" && typeof p.text === "string" && p.text.trim());
  return hit?.text?.trim() ?? "";
}

function formatBulletDot(state: "running" | "success" | "error", theme: FooterThemeAdapter, runningFilled = false): string {
  if (state === "error") return theme.fg("error", "●");
  if (state === "success") return theme.fg("success", "●");
  return runningFilled ? theme.fg("warning", "●") : theme.fg("dim", "○");
}

function formatParensSegment(raw: string, budget: number, theme: FooterThemeAdapter): string {
  if (budget < 4 || !raw) return "";
  const clipped = measureVisibleWidth(raw) <= budget ? raw : truncateAnsiToWidth(raw, budget, "...");
  return ` ${theme.fg("dim", `(${clipped})`)}`;
}

function renderFallbackBullet(result: ToolResultLike, width: number, padX: number, theme: FooterThemeAdapter): string[] {
  const pad = " ".repeat(Math.max(0, padX));
  const fallback = firstTextContent(result) || "(empty result)";
  const dot = formatBulletDot(result.isError ? "error" : "success", theme);
  const color: FooterThemeColor = result.isError ? "error" : "muted";
  return [truncateAnsiToWidth(`${pad}${dot} ${theme.fg(color, clipRedactedPreview(fallback, 160))}`, width)];
}

function sanitizeRoleLabel(raw: string | undefined, fallback = "subagent"): string {
  return sanitizeSubagentDisplayText(raw ?? "") || fallback;
}

function formatParallelTaskDetail(item: ParallelTaskProgressItem): string | undefined {
  const raw = item.state === "running" ? item.lastActivity : item.summaryPreview;
  return raw ? clipRedactedPreview(raw, 140) : undefined;
}

export function renderSubagentCallLines(
  args: { agent?: string; prompt?: string; resume?: string } | undefined,
  width: number,
  theme: FooterThemeAdapter,
  options: { padX?: number; runningFilled?: boolean } = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, options.padX ?? 1));
  const role = sanitizeSubagentDisplayText(args?.agent ?? "") || "subagent";
  const resumeId = sanitizeSubagentDisplayText((args?.resume ?? "").trim().replace(/^#/, ""));
  const head = `${pad}${formatBulletDot("running", theme, options.runningFilled)} ${theme.fg("text", `Running @${role}`)}`;
  const rawDetail = [resumeId ? `resume #${resumeId}` : undefined, args?.prompt ? clipRedactedPreview(args.prompt, 70) : undefined].filter(Boolean).join(" · ");
  return [truncateAnsiToWidth(`${head}${formatParensSegment(rawDetail, safeWidth - measureVisibleWidth(head) - 3, theme)}`, safeWidth)];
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
  const wrapped = text ? wrapTextWithAnsi(text, bodyWidth) : [""];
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
  padX: number,
  runningFilled: boolean,
): string[] {
  const pad = " ".repeat(Math.max(0, padX));
  const stepIndent = `${pad}  `;
  const elapsed = Math.max(0, now() - progress.startedAt);
  const dot = formatBulletDot("running", theme, runningFilled);
  const role = sanitizeSubagentDisplayText(progress.role) || "subagent";
  const head = `${pad}${dot} ${theme.fg("text", `Running @${role}`)}`;
  const metrics = formatMetricsSummary(progress.toolCalls, progress.usage, elapsed, width < 84);
  const roleMeta = sanitizeSubagentDisplayText(formatRoleMeta(progress.capability, progress.model, progress.effort));
  const rawDetail = `${metrics} · ${roleMeta}`;
  const budget = width - measureVisibleWidth(head) - 3;
  const lines = [truncateAnsiToWidth(`${head}${formatParensSegment(rawDetail, budget, theme)}`, width)];

  const hiddenCount = Math.max(0, progress.totalSteps - STREAM_VISIBLE_STEPS);
  if (hiddenCount > 0) {
    lines.push(truncateAnsiToWidth(`${stepIndent}${theme.fg("dim", `⎿ +${hiddenCount} earlier tool uses`)}`, width));
  }

  const visibleSteps = progress.steps.slice(-STREAM_VISIBLE_STEPS);
  if (visibleSteps.length === 0 && !progress.preview) {
    const turnLabel = progress.maxTurns !== undefined ? `turn ${progress.turn}/${progress.maxTurns}` : `turn ${progress.turn}`;
    lines.push(truncateAnsiToWidth(`${stepIndent}${theme.fg("dim", `⎿ ${turnLabel} thinking...`)}`, width));
  } else {
    for (const step of visibleSteps) {
      lines.push(formatStepLine(step, width, theme, stepIndent));
    }
  }
  if (progress.preview) {
    lines.push(...formatWrappedLeafLines(clipRedactedTailPreview(progress.preview, 160), width, "muted", theme, 2, stepIndent));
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
  const safeRunId = res.runId ? sanitizeSubagentDisplayText(res.runId) : "";
  const idTag = safeRunId ? ` ${theme.fg("dim", `#${safeRunId}`)}` : "";
  const mutatedTag = res.mutated ? ` ${theme.fg("warning", "[mutated]")}` : "";
  const resumedTag = res.resumedFrom ? ` ${theme.fg("accent", "[resumed]")}` : "";
  return { idTag, flags: `${mutatedTag}${resumedTag}` };
}

function renderAbnormalCollapsedLines(res: SubagentResult, width: number, theme: FooterThemeAdapter, pad: string): string[] {
  const indent = `${pad}  `;
  const meta = formatSubagentStatusMeta(res.status);
  const lines: string[] = [];
  const steps = res.steps ?? [];
  const focusStep = [...steps].reverse().find((s) => s.status !== "done") ?? steps[steps.length - 1];
  if (focusStep) lines.push(formatStepLine(focusStep, width, theme, indent));
  const errText = res.error?.trim();
  const sumText = res.summary.trim();
  if (errText) lines.push(...formatWrappedLeafLines(`Error: ${clipRedactedPreview(errText, 240)}`, width, meta.color, theme, 3, indent));
  if (sumText) {
    const label = errText ? `Partial: ${clipRedactedPreview(sumText, 200)}` : clipRedactedPreview(sumText, 200);
    lines.push(...formatWrappedLeafLines(label, width, "muted", theme, 2, indent));
  } else if (!errText) {
    lines.push(truncateAnsiToWidth(`${indent}${theme.fg("dim", "⎿")} ${theme.fg("muted", "(no summary returned)")}`, width));
  }
  const safeRunId = res.runId ? sanitizeSubagentDisplayText(res.runId) : "";
  if (safeRunId) {
    lines.push(truncateAnsiToWidth(`${indent}${theme.fg("dim", `⎿ Next: /agents resume #${safeRunId} <follow-up>`)}`, width));
  }
  return lines;
}

function renderSettledSubagentLines(
  res: SubagentResult,
  rawText: string,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
  padX: number,
  expandHint = "ctrl+o to expand",
): string[] {
  const pad = " ".repeat(Math.max(0, padX));
  const role = sanitizeRoleLabel(res.agent);
  const meta = formatSubagentStatusMeta(res.status);
  const abnormal = isAbnormalSubagentStatus(res.status);
  const toolCalls = res.toolCalls ?? res.steps?.length ?? 0;
  const metrics = formatMetricsSummary(toolCalls, res.usage, res.durationMs, width < 84);
  const { idTag, flags } = buildSettledBadges(res, theme);
  const dot = formatBulletDot(abnormal ? "error" : "success", theme);
  const head = `${pad}${dot} ${theme.fg("text", `Ran @${role}`)}${flags}`;

  if (!expanded) {
    const cue = formatExpandCue(expandHint, theme);
    if (abnormal) {
      const tail = cue ? ` ${theme.fg(meta.color, meta.label)} ${cue}` : ` ${theme.fg(meta.color, meta.label)}`;
      const budget = width - measureVisibleWidth(head) - measureVisibleWidth(tail) - 3;
      const header = truncateAnsiToWidth(`${head}${formatParensSegment(metrics, budget, theme)}${tail}`, width);
      return [header, ...renderAbnormalCollapsedLines(res, width, theme, pad)];
    }
    const tail = cue ? ` ${cue}` : "";
    const headerHead = `${head}${idTag}`;
    const budget = width - measureVisibleWidth(headerHead) - measureVisibleWidth(tail) - 3;
    const header = truncateAnsiToWidth(`${headerHead}${formatParensSegment(metrics, budget, theme)}${tail}`, width);
    const preview = clipRedactedPreview(res.summary || "(no summary returned)", 260);
    return [header, ...formatWrappedLeafLines(preview, width, "muted", theme, 3, `${pad}  `)];
  }

  const roleInfo = theme.fg("dim", sanitizeSubagentDisplayText(formatRoleMeta(res.capability, res.model, res.effort)));
  const lines = [alignRow(`${head}${idTag}  ${theme.fg(meta.color, meta.label)}  ${roleInfo}`, theme.fg("muted", metrics), width)];
  const steps = res.steps ?? [];
  const stepIndent = `${pad}  `;
  for (const step of steps) lines.push(formatStepLine(step, width, theme, stepIndent));
  const body = combineSummaryAndError(res.summary, res.error) || rawText || "(no summary returned)";
  if (steps.length > 0) lines.push("");
  lines.push(...formatExpandedBodyLines(body, width, theme, stepIndent));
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
  const padX = options.padX ?? 1;
  if (options.isPartial && isSubagentLiveProgress(result.details)) {
    return renderStreamingSubagentLines(result.details, safeWidth, theme, now, padX, Boolean(options.runningFilled));
  }
  if (isBackgroundLaunchDetails(result.details)) {
    const d = result.details;
    const pad = " ".repeat(Math.max(0, padX));
    const safeRole = sanitizeSubagentDisplayText(d.role) || "subagent";
    const safeBgId = sanitizeSubagentDisplayText(d.bgId) || "bg";
    const head = `${pad}${theme.fg("accent", "○")} ${theme.fg("text", `Started @${safeRole}`)} ${theme.fg("dim", `[${safeBgId}]`)}`;
    const meta = sanitizeSubagentDisplayText([d.capability, d.model, d.effort, "running in background"].filter(Boolean).join(" · "));
    return [truncateAnsiToWidth(`${head}${formatParensSegment(meta, safeWidth - measureVisibleWidth(head) - 3, theme)}`, safeWidth)];
  }
  if (isSubagentResult(result.details)) {
    return renderSettledSubagentLines(result.details, firstTextContent(result), options.expanded, safeWidth, theme, padX, options.expandHint);
  }
  return renderFallbackBullet(result, safeWidth, padX, theme);
}

export function renderParallelCallLines(
  args: { tasks?: ReadonlyArray<{ id?: string; agent?: string }> } | undefined,
  width: number,
  theme: FooterThemeAdapter,
  options: { padX?: number; runningFilled?: boolean } = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, options.padX ?? 1));
  const tasks = args?.tasks ?? [];
  const noun = tasks.length === 1 ? "agent" : "agents";
  const names = tasks
    .map((t, idx) => sanitizeSubagentDisplayText(t.id || t.agent || "") || `task-${idx + 1}`)
    .join(", ");
  const dot = formatBulletDot("running", theme, options.runningFilled);
  const head = `${pad}${dot} ${theme.fg("text", `Running ${tasks.length} ${noun}`)}`;
  const budget = safeWidth - measureVisibleWidth(head) - 3;
  return [truncateAnsiToWidth(`${head}${formatParensSegment(names, budget, theme)}`, safeWidth)];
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

export interface PlainRenderComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose?(): void;
}

export function makeLinesComponent(renderFn: (width: number) => string[]): PlainRenderComponent {
  return {
    invalidate() {},
    render(width: number): string[] {
      return renderFn(width);
    },
  };
}

export function makeCachedLinesComponent(
  renderFn: (width: number) => string[],
  getKey?: () => string | number,
  onInvalidate?: () => void,
): PlainRenderComponent {
  let cachedWidth = -1;
  let cachedKey: string | number | undefined;
  let cachedLines: string[] | null = null;
  return {
    invalidate() {
      cachedLines = null;
      onInvalidate?.();
    },
    render(width: number): string[] {
      const key = getKey ? getKey() : undefined;
      if (cachedLines !== null && cachedWidth === width && cachedKey === key) {
        return cachedLines;
      }
      cachedWidth = width;
      cachedKey = key;
      cachedLines = renderFn(width);
      return cachedLines;
    },
  };
}

const MAX_ACTIVE_WIDGET_ROWS = 3;

function formatShortModelTag(model: string | undefined): string {
  if (!model) return "";
  const trimmed = model.trim();
  if (!trimmed) return "";
  const slash = trimmed.indexOf("/");
  const raw = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return clipRedactedPreview(raw, 40);
}

function renderBelowEditorHairline(width: number, theme: FooterThemeAdapter): string {
  const safeWidth = Math.max(1, Math.floor(width));
  if (safeWidth < 6) return theme.fg("borderMuted", "─".repeat(safeWidth));
  return ` ${theme.fg("borderMuted", `╶${"─".repeat(safeWidth - 4)}╴`)} `;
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
    const head = `  ${theme.fg("accent", "●")} ${theme.fg("text", `Agent(${roleLabel})`)}${modelPart}`;
    const hint = idx === 0 ? theme.fg("dim", "/agents ") : "";
    const rawDetail = entry.detail ? clipRedactedPreview(entry.detail, 64) : "";
    const detailBudget = safeWidth - measureVisibleWidth(head) - measureVisibleWidth(elapsedPart) - 2;
    const detailPart = rawDetail && detailBudget >= 6 ? `  ${theme.fg("muted", truncateAnsiToWidth(rawDetail, detailBudget, "…"))}` : "";
    return alignRowWithDroppableHint(`${head}${detailPart}${elapsedPart}`, hint, safeWidth);
  });
  if (overflow > 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… +${overflow} more active`)}`, safeWidth));
  }
  lines.push(renderBelowEditorHairline(safeWidth, theme));
  return lines;
}
