import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SubagentEffort } from "../../config-schema.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import { formatExpandCue } from "../../tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../tui/tui-primitives.js";
import type { AdvisorContextTelemetry } from "./engine.js";

export interface AdvisorCardDetails {
  readonly modelRef?: string;
  readonly effort?: SubagentEffort;
  readonly question?: string;
  readonly situation?: string;
  readonly durationMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
  readonly contextStats?: AdvisorContextTelemetry;
  readonly phase?: "summarizing" | "consulting";
  readonly phaseModelRef?: string;
  readonly manual?: boolean;
  readonly isError?: boolean;
}

export interface AdvisorStatusSnapshot {
  readonly enabled: boolean;
  readonly active?: boolean;
  readonly standbyReason?: "same-as-current" | "disabled" | "unset" | "unresolved";
  readonly modelRef?: string;
  readonly effort?: SubagentEffort;
  readonly teamFastModelRef?: string;
  readonly maxContextChars: number;
  readonly maxCallsPerTurn: number;
  readonly source: "session-override" | "team" | "inherited-leader";
  readonly sessionCalls: number;
  readonly manualCalls: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostUsd: number;
}

function clampLine(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "…");
}

function formatDuration(durationMs: number | undefined): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

function formatTokenCount(count: number): string {
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${Math.round(count)}`;
}

function formatCharCount(count: number): string {
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${Math.round(count)}`;
}

function formatCost(costUsd: number | undefined): string {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) return "";
  return costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(2)}`;
}

function formatModelBadge(modelRef: string | undefined, effort: SubagentEffort | undefined): string {
  const safeModel = modelRef ? sanitizeTerminalInlineText(modelRef) : "advisor";
  const safeEffort = effort ? sanitizeTerminalInlineText(effort) : "";
  return safeEffort ? `${safeModel} · ${safeEffort}` : safeModel;
}

function extractFirstTakeawayLine(text: string): string {
  const clean = sanitizeTerminalMultilineText(text, { tabReplacement: "  " });
  for (const rawLine of clean.split(/\r?\n/)) {
    const trimmed = rawLine.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim();
    if (trimmed) return sanitizeTerminalInlineText(trimmed);
  }
  return "";
}

function formatSummaryTelemetry(stats: AdvisorContextTelemetry): string {
  const base = `context ${formatCharCount(stats.packedChars)}/${formatCharCount(stats.budgetChars)} chars · ${stats.recentTurns} recent`;
  if (stats.earlierTurns <= 0) return base;
  if (stats.summaryMode === "llm" || stats.summaryMode === "llm-cached") {
    const via = stats.summaryModelRef ? ` via ${sanitizeTerminalInlineText(stats.summaryModelRef)}` : "";
    const tag = stats.summaryMode === "llm-cached" ? "cached summary" : "summarized";
    return `${base} + ${stats.earlierTurns} earlier (${tag}${via})`;
  }
  if (stats.summaryMode === "deterministic-fallback") {
    return `${base} + ${stats.earlierTurns} earlier (digest fallback)`;
  }
  return `${base} + ${stats.earlierTurns} earlier (digest)`;
}

export function renderAdvisorCallLines(
  args: Record<string, unknown> | undefined,
  details: AdvisorCardDetails | undefined,
  width: number,
  theme: FooterThemeAdapter,
  outputPad = 1,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, Math.floor(outputPad)));
  const badge = formatModelBadge(details?.modelRef, details?.effort);
  const phaseLabel =
    details?.phase === "summarizing"
      ? `summarizing earlier context${details.phaseModelRef ? ` (${sanitizeTerminalInlineText(details.phaseModelRef)})` : ""}…`
      : "consulting…";
  const elapsed = formatDuration(details?.durationMs);
  const questionRaw = typeof args?.question === "string" ? args.question : details?.question ?? "";
  const question = sanitizeTerminalInlineText(questionRaw);

  const header = `${pad}${theme.fg("accent", "◆ Advisor")} ${theme.fg("muted", `(${badge})`)} ${theme.fg("dim", `· ${phaseLabel}${elapsed ? ` ${elapsed}` : ""}`)}`;
  const lines = [clampLine(header, safeWidth)];
  if (question) {
    lines.push(clampLine(`${pad}  ${theme.fg("dim", question)}`, safeWidth));
  }
  return lines;
}

function formatResultMetaSuffix(details: AdvisorCardDetails | undefined, theme: FooterThemeAdapter): string {
  const parts: string[] = [];
  const dur = formatDuration(details?.durationMs);
  if (dur) parts.push(dur);
  const inTok = details?.inputTokens ?? 0;
  const outTok = details?.outputTokens ?? 0;
  if (inTok > 0 || outTok > 0) parts.push(`${formatTokenCount(inTok)} in / ${formatTokenCount(outTok)} out`);
  const cost = formatCost(details?.costUsd);
  if (cost) parts.push(cost);
  return parts.length > 0 ? ` ${theme.fg("dim", `· ${parts.join(" · ")}`)}` : "";
}

function appendExpandedResultBody(
  lines: string[],
  details: AdvisorCardDetails | undefined,
  fallbackText: string,
  bodyIndent: string,
  safeWidth: number,
  theme: FooterThemeAdapter,
): void {
  const isError = Boolean(details?.isError);
  const bodyWidth = Math.max(1, safeWidth - measureVisibleWidth(bodyIndent));
  if (details?.question) {
    const sit = details.situation ? ` [${sanitizeTerminalInlineText(details.situation)}]` : "";
    const qLine = `${theme.fg("muted", `Q${sit}:`)} ${theme.fg("text", sanitizeTerminalInlineText(details.question))}`;
    for (const wLine of wrapTextWithAnsi(qLine, bodyWidth)) lines.push(clampLine(`${bodyIndent}${wLine}`, safeWidth));
  }
  if (details?.contextStats) {
    const statsLine = theme.fg("dim", formatSummaryTelemetry(details.contextStats));
    for (const wLine of wrapTextWithAnsi(statsLine, bodyWidth)) lines.push(clampLine(`${bodyIndent}${wLine}`, safeWidth));
  }
  const cleanBody = sanitizeTerminalMultilineText(fallbackText, { tabReplacement: "  " }).trim();
  if (!cleanBody) return;
  lines.push("");
  for (const rawLine of cleanBody.split(/\r?\n/)) {
    for (const wLine of wrapTextWithAnsi(rawLine, bodyWidth)) {
      lines.push(clampLine(`${bodyIndent}${theme.fg(isError ? "error" : "text", wLine)}`, safeWidth));
    }
  }
}

export function renderAdvisorResultLines(
  details: AdvisorCardDetails | undefined,
  fallbackText: string,
  expanded: boolean,
  width: number,
  theme: FooterThemeAdapter,
  outputPad = 1,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, Math.floor(outputPad)));
  const badge = formatModelBadge(details?.modelRef, details?.effort);
  const label = details?.manual ? "◆ Advisor (manual)" : "◆ Advisor";
  const isError = Boolean(details?.isError);
  const headerBase = `${pad}${theme.fg(isError ? "error" : "accent", label)} ${theme.fg("muted", `(${badge})`)}${formatResultMetaSuffix(details, theme)}`;

  if (!expanded) {
    const takeaway = extractFirstTakeawayLine(fallbackText);
    const cue = formatExpandCue("ctrl+o to expand", theme);
    const indent = `${pad}  `;
    const cueW = measureVisibleWidth(cue);
    const indentW = measureVisibleWidth(indent);
    if (!takeaway) {
      return [clampLine(headerBase, safeWidth), clampLine(`${indent}${cue}`, safeWidth)];
    }
    const maxPreviewW = Math.max(8, safeWidth - indentW - cueW - 1);
    const clippedTakeaway = truncateAnsiToWidth(theme.fg(isError ? "error" : "text", takeaway), maxPreviewW, "…");
    return [clampLine(headerBase, safeWidth), clampLine(`${indent}${clippedTakeaway} ${cue}`, safeWidth)];
  }

  const lines: string[] = [clampLine(headerBase, safeWidth)];
  appendExpandedResultBody(lines, details, fallbackText, `${pad}  `, safeWidth, theme);
  return lines;
}

export function formatAdvisorStatusText(snapshot: AdvisorStatusSnapshot): string {
  const statusLabel = !snapshot.enabled
    ? "disabled"
    : snapshot.standbyReason === "same-as-current"
      ? "standby (current model matches advisor)"
      : snapshot.standbyReason === "unresolved"
        ? "unavailable (unresolved model/auth)"
        : snapshot.standbyReason === "unset"
          ? "standby (no model)"
          : "active";
  const lines = [
    `Advisor: ${statusLabel} (${snapshot.source})`,
    `  model: ${snapshot.modelRef ? sanitizeTerminalInlineText(snapshot.modelRef) : "(not configured)"}`,
    `  effort: ${snapshot.effort ?? "(model default)"}`,
    `  summaryModel: ${snapshot.teamFastModelRef ? `${sanitizeTerminalInlineText(snapshot.teamFastModelRef)} (team.fast)` : "(auto: route economy / session model)"}`,
    `  budget: maxContextChars=${snapshot.maxContextChars}, maxCallsPerTurn=${snapshot.maxCallsPerTurn}`,
    `  session usage: ${snapshot.sessionCalls} auto + ${snapshot.manualCalls} manual calls` +
      (snapshot.totalInputTokens > 0 || snapshot.totalOutputTokens > 0
        ? ` (${formatTokenCount(snapshot.totalInputTokens)} in / ${formatTokenCount(snapshot.totalOutputTokens)} out${snapshot.totalCostUsd > 0 ? `, ${formatCost(snapshot.totalCostUsd)}` : ""})`
        : ""),
  ];
  return lines.join("\n");
}
