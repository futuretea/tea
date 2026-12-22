import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  type SubagentStepRecord,
  type SubagentUsageTotals,
  clipRedactedPreview,
  sanitizeRedactedMultilineText,
  sanitizeSubagentDisplayText,
  sumSubagentUsageTokens,
} from "../subagent-activity.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  formatCompactTokens,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-footer.js";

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

export function alignRow(left: string, right: string, width: number, minGap = 2): string {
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
