import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { PrefixDriftKind } from "./prefix-fingerprint.js";

export type { PrefixDriftKind };
export type TurnTimingOutcome = "completed" | "aborted" | "error";

export interface TurnUsageBreakdown {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost?: number;
}

export interface TeaTurnTimingData {
  readonly durationMs: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly outcome: TurnTimingOutcome;
  readonly ttftMs?: number;
  readonly finishedAt?: number;
  readonly tokensPerSec?: number;
  readonly usage?: TurnUsageBreakdown;
  readonly prefixDrift?: PrefixDriftKind;
}

export interface TurnTelemetryTheme {
  fg(color: "accent" | "warning" | "error" | "muted" | "dim" | "borderMuted", text: string): string;
}

export interface FormatTurnTimingOptions {
  readonly compact?: boolean;
}

const MIN_RULE_INSET_WIDTH = 6;
const MIN_RULE_CLOCK_WIDTH = 20;
const MIN_FULL_CLOCK_WIDTH = 56;
const MIN_ROW1_CLOCK_WIDTH = 28;
const MIN_COMPACT_CLOCK_WIDTH = 30;
const MAX_JS_DATE_MS = 8.64e15;

export function isValidClockTimestamp(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 && Math.abs(val) <= MAX_JS_DATE_MS;
}

function clipAnsi(text: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  if (visibleWidth(ellipsis) > maxWidth) return "";
  const clipped = truncateToWidth(text, maxWidth, ellipsis);
  return text.includes("\x1b") || ellipsis.includes("\x1b") ? clipped : stripTerminalSequences(clipped);
}

export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1000) return Math.round(count).toString();
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function formatTurnDuration(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  if (safeMs < 1000) return `${Math.round(safeMs)}ms`;
  const totalSec = safeMs / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const wholeSec = Math.floor(totalSec);
  const hours = Math.floor(wholeSec / 3600);
  const mins = Math.floor((wholeSec % 3600) / 60);
  const secs = wholeSec % 60;
  if (hours > 0) {
    return `${hours}h ${mins.toString().padStart(2, "0")}m ${secs.toString().padStart(2, "0")}s`;
  }
  return `${mins}m ${secs.toString().padStart(2, "0")}s`;
}

export function formatClockTime(timestampMs: number, includeSeconds = true): string {
  const d = new Date(timestampMs);
  const hh = d.getHours().toString().padStart(2, "0");
  const mm = d.getMinutes().toString().padStart(2, "0");
  if (!includeSeconds) return `${hh}:${mm}`;
  const ss = d.getSeconds().toString().padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatTurnCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.000";
  if (cost < 0.0005) return "<$0.001";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(3)}`;
}

export function formatTurnRate(tokensPerSec: number): string {
  const numeric = tokensPerSec >= 99.95 ? Math.round(tokensPerSec).toString() : tokensPerSec.toFixed(1);
  return `${numeric} tok/s`;
}

export function computeTurnCacheHitRate(usage: TurnUsageBreakdown): number | undefined {
  const denom = usage.input + usage.cacheRead + usage.cacheWrite;
  return denom > 0 ? (usage.cacheRead / denom) * 100 : undefined;
}

function readFiniteNonNeg(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : undefined;
}

function readPositiveFinite(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : undefined;
}

function readUsageCostTotal(costField: unknown): number {
  if (!costField || typeof costField !== "object") return 0;
  return readPositiveFinite((costField as { total?: unknown }).total) ?? 0;
}

export class TurnUsageAccumulator {
  private input = 0;
  private output = 0;
  private reasoning = 0;
  private hasReasoning = false;
  private cacheRead = 0;
  private cacheWrite = 0;
  private cost = 0;
  private hasAny = false;

  add(usage: unknown): void {
    if (!usage || typeof usage !== "object") return;
    const u = usage as Record<string, unknown>;
    const input = readFiniteNonNeg(u.input) ?? 0;
    const output = readFiniteNonNeg(u.output) ?? 0;
    const cacheRead = readFiniteNonNeg(u.cacheRead) ?? 0;
    const cacheWrite = readFiniteNonNeg(u.cacheWrite) ?? 0;
    const reasoning = readFiniteNonNeg(u.reasoning);
    const cost = readUsageCostTotal(u.cost);

    if (input + output + cacheRead + cacheWrite + cost <= 0) return;
    this.hasAny = true;
    this.input += input;
    this.output += output;
    this.cacheRead += cacheRead;
    this.cacheWrite += cacheWrite;
    this.cost += cost;
    if (reasoning !== undefined) {
      this.hasReasoning = true;
      this.reasoning += reasoning;
    }
  }

  getTotalOutput(): number {
    return this.output;
  }

  snapshot(): TurnUsageBreakdown | undefined {
    if (!this.hasAny) return undefined;
    return {
      input: this.input,
      output: this.output,
      ...(this.hasReasoning && this.reasoning > 0 ? { reasoning: this.reasoning } : {}),
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      ...(this.cost > 0 ? { cost: this.cost } : {}),
    };
  }
}

export function aggregateTurnUsage(messages: unknown): TurnUsageBreakdown | undefined {
  if (!Array.isArray(messages)) return undefined;
  const acc = new TurnUsageAccumulator();
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as { role?: unknown; usage?: unknown };
    if (msg.role === "assistant") acc.add(msg.usage);
  }
  return acc.snapshot();
}

function parseTurnUsageBreakdown(raw: unknown): TurnUsageBreakdown | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const input = readFiniteNonNeg(rec.input);
  const output = readFiniteNonNeg(rec.output);
  const cacheRead = readFiniteNonNeg(rec.cacheRead) ?? 0;
  const cacheWrite = readFiniteNonNeg(rec.cacheWrite) ?? 0;
  const reasoning = readPositiveFinite(rec.reasoning);
  const cost = readPositiveFinite(rec.cost);
  if (input === undefined && output === undefined && cacheRead === 0 && cacheWrite === 0 && cost === undefined) {
    return undefined;
  }
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(reasoning !== undefined ? { reasoning } : {}),
    cacheRead,
    cacheWrite,
    ...(cost !== undefined ? { cost } : {}),
  };
}

function parsePrefixDrift(val: unknown): PrefixDriftKind | undefined {
  return val === "system" || val === "tools" || val === "system+tools" ? val : undefined;
}

export function parseTurnTimingData(raw: unknown): TeaTurnTimingData | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const durationMs = readFiniteNonNeg(rec.durationMs);
  if (durationMs === undefined) return undefined;
  const steps = Math.floor(readFiniteNonNeg(rec.steps) ?? 0);
  const toolCalls = Math.floor(readFiniteNonNeg(rec.toolCalls) ?? 0);
  const outcome: TurnTimingOutcome =
    rec.outcome === "aborted" || rec.outcome === "error" ? rec.outcome : "completed";
  const ttftMs = readFiniteNonNeg(rec.ttftMs);
  const finishedAt = isValidClockTimestamp(rec.finishedAt) ? rec.finishedAt : undefined;
  const tokensPerSec = readPositiveFinite(rec.tokensPerSec);
  const usage = parseTurnUsageBreakdown(rec.usage);
  const prefixDrift = parsePrefixDrift(rec.prefixDrift);
  return {
    durationMs,
    steps,
    toolCalls,
    outcome,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
    ...(usage ? { usage } : {}),
    ...(prefixDrift ? { prefixDrift } : {}),
  };
}

export function formatTurnHeaderRule(width: number, theme: TurnTelemetryTheme, startedAt?: number): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const inset = safeWidth >= MIN_RULE_INSET_WIDTH ? 1 : 0;
  const ruleWidth = Math.max(1, safeWidth - inset * 2);
  const pad = inset > 0 ? " " : "";
  if (!isValidClockTimestamp(startedAt) || ruleWidth < MIN_RULE_CLOCK_WIDTH) {
    return `${pad}${theme.fg("borderMuted", "╌".repeat(ruleWidth))}${pad}`;
  }
  const clock = formatClockTime(startedAt, ruleWidth >= 24);
  const rightTail = 2;
  const labelWidth = clock.length + 2; // " " + clock + " "
  const leftDashes = ruleWidth - labelWidth - rightTail;
  if (leftDashes < 3) {
    return `${pad}${theme.fg("borderMuted", "╌".repeat(ruleWidth))}${pad}`;
  }
  return `${pad}${theme.fg("borderMuted", "╌".repeat(leftDashes))}${theme.fg("dim", ` ${clock} `)}${theme.fg("borderMuted", "╌".repeat(rightTail))}${pad}`;
}

function alignWithRightClock(left: string, clockText: string, width: number, rightPad: number): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const padStr = rightPad > 0 ? " ".repeat(rightPad) : "";
  if (!clockText) return clipAnsi(left, safeWidth);
  const clockW = visibleWidth(clockText) + rightPad;
  const leftW = visibleWidth(left);
  if (leftW + 2 + clockW <= safeWidth) {
    return `${left}${" ".repeat(safeWidth - leftW - clockW)}${clockText}${padStr}`;
  }
  const leftBudget = safeWidth - clockW - 2;
  if (leftBudget >= 10) {
    const clipped = clipAnsi(left, leftBudget);
    const gap = Math.max(2, safeWidth - visibleWidth(clipped) - clockW);
    return `${clipped}${" ".repeat(gap)}${clockText}${padStr}`;
  }
  return clipAnsi(left, safeWidth);
}

function joinFittedSegments(prefix: string, segments: readonly string[], sep: string, maxWidth: number): string {
  let out = prefix;
  let used = visibleWidth(prefix);
  const sepW = visibleWidth(sep);
  for (const seg of segments) {
    if (!seg) continue;
    const segW = visibleWidth(seg);
    const nextW = used === 0 ? segW : used + sepW + segW;
    if (nextW > maxWidth) continue;
    out = used === 0 ? seg : `${out}${sep}${seg}`;
    used = nextW;
  }
  return clipAnsi(out, maxWidth);
}

function formatOutcomeLead(data: TeaTurnTimingData, theme: TurnTelemetryTheme): string {
  const glyphColor = data.outcome === "error" ? "error" : data.outcome === "aborted" ? "warning" : "accent";
  const dur = theme.fg("muted", formatTurnDuration(data.durationMs));
  if (data.outcome === "error") {
    return ` ${theme.fg(glyphColor, "✦")} ${theme.fg("error", "Failed")} ${dur}`;
  }
  if (data.outcome === "aborted") {
    return ` ${theme.fg(glyphColor, "✦")} ${theme.fg("warning", "Interrupted")} ${dur}`;
  }
  return ` ${theme.fg(glyphColor, "✦")} ${dur}`;
}

function formatCacheFullSegment(usage: TurnUsageBreakdown, theme: TurnTelemetryTheme): string | undefined {
  if (usage.cacheRead <= 0 && usage.cacheWrite <= 0) return undefined;
  const rate = computeTurnCacheHitRate(usage);
  const pct = rate !== undefined ? ` (${Math.round(rate)}%)` : "";
  const parts: string[] = [];
  if (usage.cacheRead > 0) parts.push(`${theme.fg("dim", "R ")}${theme.fg("muted", formatCompactTokens(usage.cacheRead))}`);
  if (usage.cacheWrite > 0) parts.push(`${theme.fg("dim", "W ")}${theme.fg("muted", formatCompactTokens(usage.cacheWrite))}`);
  return `${theme.fg("dim", "cache ")}${parts.join(theme.fg("dim", " / "))}${theme.fg("dim", pct)}`;
}

function formatCacheShortSegment(usage: TurnUsageBreakdown, theme: TurnTelemetryTheme): string | undefined {
  if (usage.cacheRead <= 0 && usage.cacheWrite <= 0) return undefined;
  const rate = computeTurnCacheHitRate(usage);
  if (rate === undefined) return undefined;
  return `${theme.fg("dim", "cache ")}${theme.fg("muted", `${Math.round(rate)}%`)}`;
}

function buildDetailLine(data: TeaTurnTimingData, width: number, theme: TurnTelemetryTheme): string | undefined {
  const usage = data.usage;
  const rateSeg =
    data.tokensPerSec !== undefined && data.tokensPerSec > 0
      ? theme.fg("muted", formatTurnRate(data.tokensPerSec))
      : undefined;
  const driftSeg = data.prefixDrift ? theme.fg("warning", `prefix changed (${data.prefixDrift})`) : undefined;
  if (!usage && !rateSeg && !driftSeg) return undefined;

  const sep = theme.fg("dim", " · ");
  const indent = "   ";
  const maxWidth = Math.max(1, Math.floor(width));

  if (!usage) {
    const bare = [rateSeg, driftSeg].filter((s): s is string => Boolean(s));
    return joinFittedSegments(indent, bare, sep, maxWidth);
  }

  const inSeg = `${theme.fg("dim", "in ")}${theme.fg("muted", formatCompactTokens(usage.input))}`;
  const outBase = `${theme.fg("dim", "out ")}${theme.fg("muted", formatCompactTokens(usage.output))}`;
  const outWithThink =
    usage.reasoning !== undefined && usage.reasoning > 0
      ? `${outBase} ${theme.fg("dim", `(think ${formatCompactTokens(usage.reasoning)})`)}`
      : outBase;
  const cacheFull = formatCacheFullSegment(usage, theme);
  const cacheShort = formatCacheShortSegment(usage, theme);
  const costSeg = usage.cost !== undefined && usage.cost > 0 ? theme.fg("muted", formatTurnCost(usage.cost)) : undefined;

  // Pick the richest variant whose core segments fit cleanly within width.
  const variants = [
    [inSeg, outWithThink, cacheFull, rateSeg, costSeg, driftSeg],
    [inSeg, outWithThink, cacheFull, costSeg, driftSeg],
    [inSeg, outBase, cacheFull, costSeg, driftSeg],
  ];
  for (const variant of variants) {
    const line = `${indent}${variant.filter((s): s is string => Boolean(s)).join(sep)}`;
    if (visibleWidth(line) <= maxWidth) return line;
  }

  const compactSegments = [outBase, cacheShort, costSeg, driftSeg, rateSeg].filter((s): s is string => Boolean(s));
  return joinFittedSegments(`${indent}${inSeg}`, compactSegments, sep, maxWidth);
}

function buildCompactSingleLine(data: TeaTurnTimingData, width: number, theme: TurnTelemetryTheme): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const rightPad = safeWidth >= MIN_RULE_INSET_WIDTH ? 1 : 0;
  const clockStr =
    data.finishedAt !== undefined && safeWidth >= MIN_COMPACT_CLOCK_WIDTH
      ? theme.fg("dim", formatClockTime(data.finishedAt, safeWidth >= MIN_FULL_CLOCK_WIDTH))
      : "";
  const leftBudget = clockStr ? Math.max(10, safeWidth - visibleWidth(clockStr) - rightPad - 2) : safeWidth;
  const sep = theme.fg("dim", " · ");
  const lead = formatOutcomeLead(data, theme);

  const segments: string[] = [];
  if (data.ttftMs !== undefined) {
    segments.push(`${theme.fg("dim", "TTFT ")}${theme.fg("muted", formatTurnDuration(data.ttftMs))}`);
  }
  if (data.usage) {
    segments.push(`${theme.fg("dim", "in ")}${theme.fg("muted", formatCompactTokens(data.usage.input))}`);
    segments.push(`${theme.fg("dim", "out ")}${theme.fg("muted", formatCompactTokens(data.usage.output))}`);
    const cacheShort = formatCacheShortSegment(data.usage, theme);
    if (cacheShort) segments.push(cacheShort);
    if (data.usage.cost !== undefined && data.usage.cost > 0) {
      segments.push(theme.fg("muted", formatTurnCost(data.usage.cost)));
    }
  }
  if (data.steps > 1) segments.push(theme.fg("dim", `${data.steps} steps`));
  if (data.toolCalls > 0) segments.push(theme.fg("dim", `${data.toolCalls} ${data.toolCalls === 1 ? "tool" : "tools"}`));

  const left = joinFittedSegments(lead, segments, sep, leftBudget);
  return alignWithRightClock(left, clockStr, safeWidth, rightPad);
}

export function formatTurnTimingLines(
  data: TeaTurnTimingData,
  width: number,
  theme: TurnTelemetryTheme,
  options?: FormatTurnTimingOptions,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  if (options?.compact) {
    return [buildCompactSingleLine(data, safeWidth, theme)];
  }

  const rightPad = safeWidth >= MIN_RULE_INSET_WIDTH ? 1 : 0;
  const clockStr =
    data.finishedAt !== undefined && safeWidth >= MIN_ROW1_CLOCK_WIDTH
      ? theme.fg("dim", formatClockTime(data.finishedAt, safeWidth >= MIN_FULL_CLOCK_WIDTH))
      : "";
  const leftBudget = clockStr ? Math.max(10, safeWidth - visibleWidth(clockStr) - rightPad - 2) : safeWidth;
  const sep = theme.fg("dim", " · ");
  const lead = formatOutcomeLead(data, theme);

  const row1Segments: string[] = [];
  if (data.ttftMs !== undefined) {
    row1Segments.push(`${theme.fg("dim", "TTFT ")}${theme.fg("muted", formatTurnDuration(data.ttftMs))}`);
  }
  if (data.steps > 1) row1Segments.push(theme.fg("dim", `${data.steps} steps`));
  if (data.toolCalls > 0) {
    row1Segments.push(theme.fg("dim", `${data.toolCalls} ${data.toolCalls === 1 ? "tool" : "tools"}`));
  }

  const row1Left = joinFittedSegments(lead, row1Segments, sep, leftBudget);
  const row1 = alignWithRightClock(row1Left, clockStr, safeWidth, rightPad);
  const row2 = buildDetailLine(data, safeWidth, theme);
  return row2 ? [row1, row2] : [row1];
}

export function wrapPlainLineToWidth(line: string, maxWidth: number, preserveSpaces = false): string[] {
  if (maxWidth <= 1 || visibleWidth(line) <= maxWidth) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest) {
    let width = 0;
    let fit = 0;
    let lastSpace = 0;
    for (const ch of rest) {
      width += visibleWidth(ch);
      if (width > maxWidth) break;
      fit += ch.length;
      if (ch === " " || ch === "\t") lastSpace = fit;
    }
    if (fit === rest.length) {
      out.push(rest);
      break;
    }
    const split = preserveSpaces ? fit : lastSpace || fit;
    const part = rest.slice(0, split);
    out.push(preserveSpaces ? part : part.trimEnd());
    rest = rest.slice(split);
    if (!preserveSpaces) rest = rest.replace(/^[ \t]+/, "");
  }
  return out;
}

export function formatTurnTimingLine(data: TeaTurnTimingData, width: number, theme: TurnTelemetryTheme): string {
  return formatTurnTimingLines(data, width, theme, { compact: true })[0] ?? "";
}
