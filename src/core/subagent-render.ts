import { clipRedactedPreview, clipRedactedTailPreview } from "./guard/redacted-preview.js";
import type { SubagentResult } from "./subagent-policy.js";
import { type SubagentLiveProgress, sanitizeSubagentDisplayText } from "./subagent/activity-log.js";
import {
  type ActiveSubagentWidgetEntry,
  renderActiveSubagentsWidgetLines,
  renderParallelCallLines,
  renderParallelResultLines,
} from "./subagent/parallel-render.js";
import {
  type SubagentRenderOptions,
  type ToolResultLike,
  alignRow,
  alignRowWithDroppableHint,
  combineSummaryAndError,
  firstTextContent,
  formatBulletDot,
  formatExpandedBodyLines,
  formatMetricsSummary,
  formatParensSegment,
  formatRelativeAge,
  formatRoleMeta,
  formatStepLine,
  formatSubagentDuration,
  formatSubagentStatusMeta,
  formatWrappedLeafLines,
  isAbnormalSubagentStatus,
  isRecord,
  renderFallbackBullet,
} from "./subagent/subagent-render-helpers.js";
import {
  type PlainRenderComponent,
  formatExpandCue,
  makeCachedLinesComponent,
  makeLinesComponent,
} from "./tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "./tui/tui-primitives.js";

// Compatibility facade re-exports preserving the public src/index.ts contract.
// Non-subagent internal modules must import shared primitives from core/tui/{action-hint,row-layout}.ts.
export {
  type ActiveSubagentWidgetEntry,
  type PlainRenderComponent,
  type SubagentRenderOptions,
  type ToolResultLike,
  alignRowWithDroppableHint,
  formatRelativeAge,
  formatSubagentDuration,
  formatSubagentStatusMeta,
  makeCachedLinesComponent,
  makeLinesComponent,
  renderActiveSubagentsWidgetLines,
  renderParallelCallLines,
  renderParallelResultLines,
};

const STREAM_VISIBLE_STEPS = 3;

const isSubagentLiveProgress = (v: unknown): v is SubagentLiveProgress => isRecord(v) && v.kind === "subagent_progress";
const isSubagentResult = (v: unknown): v is SubagentResult => isRecord(v) && typeof v.status === "string" && typeof v.durationMs === "number";
const isBackgroundLaunchDetails = (v: unknown): v is { status: "running_background"; bgId: string; role: string; capability: string; model?: string; effort?: string } =>
  isRecord(v) && v.status === "running_background" && typeof v.bgId === "string" && typeof v.role === "string";

function sanitizeRoleLabel(raw: string | undefined, fallback = "subagent"): string {
  return sanitizeSubagentDisplayText(raw ?? "") || fallback;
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
