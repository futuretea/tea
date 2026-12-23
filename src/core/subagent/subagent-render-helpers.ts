import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  type SubagentStepRecord,
  type SubagentUsageTotals,
  clipRedactedPreview,
  sanitizeRedactedMultilineText,
  sanitizeSubagentDisplayText,
  sumSubagentUsageTokens,
} from "../subagent-activity.js";
import { alignRow, alignRowWithDroppableHint, formatDurationMs as formatSubagentDuration } from "../tui/row-layout.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-footer.js";

export { alignRow, alignRowWithDroppableHint, formatSubagentDuration };

const EXPANDED_MAX_BODY_LINES = 80;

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
