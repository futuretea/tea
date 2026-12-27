import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clipRedactedPreview, sanitizeRedactedMultilineText } from "../guard/redacted-preview.js";
import { alignRow, alignRowWithDroppableHint, formatDurationMs as formatSubagentDuration } from "../tui/row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui/tui-primitives.js";
import {
  type SubagentStepRecord,
  type SubagentUsageTotals,
  sanitizeSubagentDisplayText,
  sumSubagentUsageTokens,
} from "./activity-log.js";

export { alignRow, alignRowWithDroppableHint, formatSubagentDuration };

export interface SubagentRenderOptions {
  expanded: boolean;
  isPartial: boolean;
  now?: () => number;
  padX?: number;
  runningFilled?: boolean;
  expandHint?: string;
}

export interface ToolResultLike {
  content: ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
  isError?: boolean;
}

const EXPANDED_MAX_BODY_LINES = 80;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function firstTextContent(result: ToolResultLike): string {
  const hit = result.content.find((p) => p.type === "text" && typeof p.text === "string" && p.text.trim());
  return hit?.text?.trim() ?? "";
}

export function formatBulletDot(state: "running" | "success" | "error", theme: FooterThemeAdapter, runningFilled = false): string {
  if (state === "error") return theme.fg("error", "●");
  if (state === "success") return theme.fg("success", "●");
  return runningFilled ? theme.fg("warning", "●") : theme.fg("dim", "○");
}

export function formatParensSegment(raw: string, budget: number, theme: FooterThemeAdapter): string {
  if (budget < 4 || !raw) return "";
  const clipped = measureVisibleWidth(raw) <= budget ? raw : truncateAnsiToWidth(raw, budget, "...");
  return ` ${theme.fg("dim", `(${clipped})`)}`;
}

export function renderSubagentCallLinesInternal(
  args: { agent?: string; prompt?: string; resume?: string } | undefined,
  width: number,
  theme: FooterThemeAdapter,
  options: { padX?: number; runningFilled?: boolean; queued?: boolean } = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, options.padX ?? 1));
  const role = sanitizeSubagentDisplayText(args?.agent ?? "") || "subagent";
  const resumeId = sanitizeSubagentDisplayText((args?.resume ?? "").trim().replace(/^#/, ""));
  const queued = Boolean(options.queued);
  const dot = formatBulletDot("running", theme, queued ? false : options.runningFilled);
  const label = queued ? theme.fg("muted", `Queued @${role}`) : theme.fg("text", `Running @${role}`);
  const head = `${pad}${dot} ${label}`;
  const rawDetail = [resumeId ? `resume #${resumeId}` : undefined, args?.prompt ? clipRedactedPreview(args.prompt, 70) : undefined].filter(Boolean).join(" · ");
  return [truncateAnsiToWidth(`${head}${formatParensSegment(rawDetail, safeWidth - measureVisibleWidth(head) - 3, theme)}`, safeWidth)];
}

export function renderFallbackBullet(result: ToolResultLike, width: number, padX: number, theme: FooterThemeAdapter): string[] {
  const pad = " ".repeat(Math.max(0, padX));
  const fallback = firstTextContent(result) || "(empty result)";
  const dot = formatBulletDot(result.isError ? "error" : "success", theme);
  const color: FooterThemeColor = result.isError ? "error" : "muted";
  return [truncateAnsiToWidth(`${pad}${dot} ${theme.fg(color, clipRedactedPreview(fallback, 160))}`, width)];
}

export function isAbnormalSubagentStatus(status: string): boolean {
  return status !== "completed" && status !== "done" && status !== "running" && status !== "queued";
}

export function combineSummaryAndError(summary: string, error: string | undefined): string {
  if (summary && error) return `${summary}\n\nError: ${error}`;
  if (error) return `Error: ${error}`;
  return summary;
}

export function formatWrappedLeafLines(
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

export function formatMetricsSummary(
  toolCalls: number,
  usage: SubagentUsageTotals | undefined,
  durationMs: number,
  compact = false,
): string {
  const parts: string[] = [compact ? `${toolCalls}t` : `${toolCalls} ${toolCalls === 1 ? "tool" : "tools"}`];
  const tok = sumSubagentUsageTokens(usage);
  if (tok > 0) parts.push(compact ? formatCompactTokens(tok) : `${formatCompactTokens(tok)} tok`);
  parts.push(formatSubagentDuration(durationMs));
  return parts.join(" ");
}

export function formatRoleMeta(capability: string, model?: string, effort?: string): string {
  const parts = [capability];
  if (model) parts.push(model);
  if (effort) parts.push(effort);
  return parts.join("  ");
}

export function formatStepLine(
  step: SubagentStepRecord,
  width: number,
  theme: FooterThemeAdapter,
  indent = "  ",
): string {
  const meta = formatSubagentStatusMeta(step.status);
  const safeTool = sanitizeSubagentDisplayText(step.toolName) || "tool";
  const safeDetail = step.detail ? clipRedactedPreview(step.detail, 140) : "";
  const detailText = safeDetail ? ` ${theme.fg("muted", safeDetail)}` : "";
  const left = `${indent}${theme.fg("dim", "⎿")} ${theme.fg("text", safeTool)}${detailText}`;
  const dur =
    step.durationMs !== undefined && step.status !== "running"
      ? ` ${theme.fg("dim", formatSubagentDuration(step.durationMs))}`
      : "";
  return alignRow(left, `${theme.fg(meta.color, meta.label)}${dur}`, width);
}

export function formatExpandedBodyLines(
  text: string,
  width: number,
  theme: FooterThemeAdapter,
  indent = "  ",
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const contentWidth = Math.max(1, safeWidth - measureVisibleWidth(indent));
  const sanitized = sanitizeRedactedMultilineText(text);
  const wrappedLines = sanitized.split("\n").flatMap((raw) => (raw ? wrapTextWithAnsi(raw, contentWidth) : [""]));
  const out = wrappedLines
    .slice(0, EXPANDED_MAX_BODY_LINES)
    .map((l) => truncateAnsiToWidth(`${indent}${theme.fg("text", l)}`, safeWidth));
  if (wrappedLines.length > EXPANDED_MAX_BODY_LINES) {
    out.push(
      truncateAnsiToWidth(`${indent}${theme.fg("dim", `+${wrappedLines.length - EXPANDED_MAX_BODY_LINES} more lines`)}`, safeWidth),
    );
  }
  return out;
}
