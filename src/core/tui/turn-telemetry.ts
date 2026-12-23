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
  readonly minimal?: boolean;
  readonly outputPad?: number;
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

export function truncateAnsiToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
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
  const rightDashes = ruleWidth - 1 - (clock.length + 2); // leading "╌" + " " + clock + " "
  if (rightDashes < 3) {
    return `${pad}${theme.fg("borderMuted", "╌".repeat(ruleWidth))}${pad}`;
  }
  return `${pad}${theme.fg("borderMuted", "╌")}${theme.fg("dim", ` ${clock} `)}${theme.fg("borderMuted", "╌".repeat(rightDashes))}${pad}`;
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
  return truncateAnsiToWidth(out, maxWidth);
}

function formatOutcomeLead(
  data: TeaTurnTimingData,
  width: number,
  theme: TurnTelemetryTheme,
  minClockWidth: number,
  padX = 1,
): string {
  const pad = " ".repeat(Math.max(0, padX));
  const glyphColor = data.outcome === "error" ? "error" : data.outcome === "aborted" ? "warning" : "borderMuted";
  const glyph = `${pad}${theme.fg(glyphColor, "╌")} `;
  const dur = theme.fg("muted", formatTurnDuration(data.durationMs));
  const outcomePart =
    data.outcome === "error"
      ? `${theme.fg("error", "Failed")} ${dur}`
      : data.outcome === "aborted"
        ? `${theme.fg("warning", "Interrupted")} ${dur}`
        : dur;
  if (isValidClockTimestamp(data.finishedAt) && width >= minClockWidth) {
    const clock = theme.fg("dim", formatClockTime(data.finishedAt, width >= MIN_FULL_CLOCK_WIDTH));
    return `${glyph}${clock}${theme.fg("dim", " · ")}${outcomePart}`;
  }
  return `${glyph}${outcomePart}`;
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

function buildDetailLine(data: TeaTurnTimingData, width: number, theme: TurnTelemetryTheme, padX = 1): string | undefined {
  const usage = data.usage;
  const rateSeg =
    data.tokensPerSec !== undefined && data.tokensPerSec > 0
      ? theme.fg("muted", formatTurnRate(data.tokensPerSec))
      : undefined;
  const driftSeg = data.prefixDrift ? theme.fg("warning", `prefix changed (${data.prefixDrift})`) : undefined;
  if (!usage && !rateSeg && !driftSeg) return undefined;

  const sep = theme.fg("dim", " · ");
  const indent = `${" ".repeat(Math.max(0, padX))}  `;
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

function buildCompactSingleLine(data: TeaTurnTimingData, width: number, theme: TurnTelemetryTheme, padX = 1): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const sep = theme.fg("dim", " · ");
  const lead = formatOutcomeLead(data, safeWidth, theme, MIN_COMPACT_CLOCK_WIDTH, padX);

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

  return joinFittedSegments(lead, segments, sep, safeWidth);
}

function buildMinimalSingleLine(data: TeaTurnTimingData, width: number, theme: TurnTelemetryTheme, padX = 1): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const sep = theme.fg("dim", " · ");
  const duration = formatTurnDuration(data.durationMs);
  const lead =
    data.outcome === "aborted"
      ? `${pad}${theme.fg("warning", "✗")} ${theme.fg("warning", `aborted · ${duration}`)}`
      : data.outcome === "error"
        ? `${pad}${theme.fg("error", "✗")} ${theme.fg("error", `error · ${duration}`)}`
        : `${pad}${theme.fg("dim", duration)}`;
  const segments: string[] = [];
  if (data.steps > 1) segments.push(theme.fg("dim", `${data.steps} steps`));
  if (data.toolCalls > 0) segments.push(theme.fg("dim", `${data.toolCalls} ${data.toolCalls === 1 ? "tool" : "tools"}`));
  return joinFittedSegments(lead, segments, sep, safeWidth);
}

export function formatTurnTimingLines(
  data: TeaTurnTimingData,
  width: number,
  theme: TurnTelemetryTheme,
  options?: FormatTurnTimingOptions,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const padX = options?.outputPad !== undefined && Number.isFinite(options.outputPad)
    ? Math.max(0, Math.floor(options.outputPad))
    : 1;
  if (options?.minimal) {
    return [buildMinimalSingleLine(data, safeWidth, theme, padX)];
  }
  if (options?.compact) {
    return [buildCompactSingleLine(data, safeWidth, theme, padX)];
  }

  const sep = theme.fg("dim", " · ");
  const lead = formatOutcomeLead(data, safeWidth, theme, MIN_ROW1_CLOCK_WIDTH, padX);

  const row1Segments: string[] = [];
  if (data.ttftMs !== undefined) {
    row1Segments.push(`${theme.fg("dim", "TTFT ")}${theme.fg("muted", formatTurnDuration(data.ttftMs))}`);
  }
  if (data.steps > 1) row1Segments.push(theme.fg("dim", `${data.steps} steps`));
  if (data.toolCalls > 0) {
    row1Segments.push(theme.fg("dim", `${data.toolCalls} ${data.toolCalls === 1 ? "tool" : "tools"}`));
  }

  const row1 = joinFittedSegments(lead, row1Segments, sep, safeWidth);
  const row2 = buildDetailLine(data, safeWidth, theme, padX);
  return row2 ? [row1, row2] : [row1];
}

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;

function wrapAsciiLineLinear(line: string, maxWidth: number, preserveSpaces: boolean): string[] {
  if (line.length <= maxWidth) return [line];
  const out: string[] = [];
  let pos = 0;
  const len = line.length;
  while (pos < len) {
    if (len - pos <= maxWidth) {
      out.push(line.slice(pos));
      break;
    }
    let split = pos + maxWidth;
    if (!preserveSpaces) {
      let lastSpace = -1;
      for (let i = split - 1; i >= pos; i -= 1) {
        if (line.charCodeAt(i) === 32) { lastSpace = i + 1; break; }
      }
      if (lastSpace > pos) split = lastSpace;
    }
    const part = line.slice(pos, split);
    out.push(preserveSpaces ? part : part.trimEnd());
    pos = split;
    if (!preserveSpaces) {
      while (pos < len && line.charCodeAt(pos) === 32) pos += 1;
    }
  }
  return out;
}

function findUnicodeWrapBreak(line: string, pos: number, maxWidth: number): { fit: number; lastSpace: number } {
  const len = line.length;
  let width = 0;
  let fit = pos;
  let lastSpace = pos;
  while (fit < len) {
    const cp = line.codePointAt(fit)!;
    const chLen = cp > 0xffff ? 2 : 1;
    const cw = cp >= 0x20 && cp <= 0x7e ? 1 : visibleWidth(line.slice(fit, fit + chLen));
    if (width + cw > maxWidth) {
      if (fit === pos) fit += chLen;
      break;
    }
    width += cw;
    fit += chLen;
    if (cp === 32 || cp === 9) lastSpace = fit;
  }
  return { fit, lastSpace };
}

export function wrapPlainLineToWidth(line: string, maxWidth: number, preserveSpaces = false): string[] {
  const limit = Math.floor(maxWidth);
  if (!Number.isFinite(limit) || limit <= 1) return [line];
  if (PRINTABLE_ASCII_RE.test(line)) return wrapAsciiLineLinear(line, limit, preserveSpaces);
  if (visibleWidth(line) <= limit) return [line];
  const out: string[] = [];
  let pos = 0;
  const len = line.length;
  while (pos < len) {
    const { fit, lastSpace } = findUnicodeWrapBreak(line, pos, limit);
    if (fit === len) {
      out.push(line.slice(pos));
      break;
    }
    const split = !preserveSpaces && lastSpace > pos ? lastSpace : fit;
    const part = line.slice(pos, split);
    out.push(preserveSpaces ? part : part.trimEnd());
    pos = split;
    if (!preserveSpaces) {
      while (pos < len && (line.charCodeAt(pos) === 32 || line.charCodeAt(pos) === 9)) pos += 1;
    }
  }
  return out;
}

export interface UserBannerTheme {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
}

const BANNER_ESC_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][\s\S]*?\x1b\\|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const BANNER_CTRL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function sanitizeBannerText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(BANNER_ESC_RE, "").replace(BANNER_CTRL_RE, "").replace(/\t/g, "  ");
}

function paintBannerRow(
  contentAnsi: string,
  pad: string,
  innerWidth: number,
  safeWidth: number,
  theme: UserBannerTheme,
): string {
  const clipped = truncateAnsiToWidth(contentAnsi, innerWidth);
  const fill = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
  const surface = ` ${clipped}${fill} `;
  const painted = theme.bg ? theme.bg("userMessageBg", surface) : surface;
  return truncateAnsiToWidth(`${pad}${theme.fg("accent", "┃")}${painted}`, safeWidth);
}

export function renderUserBannerLines(
  text: string,
  width: number,
  theme: UserBannerTheme,
  startedAt?: number,
  options?: { readonly showLeadSpacer?: boolean; readonly outputPad?: number },
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const rawPad =
    typeof options?.outputPad === "number" && Number.isFinite(options.outputPad) ? Math.floor(options.outputPad) : 1;
  const padSize = safeWidth >= 16 ? Math.min(2, Math.max(0, rawPad)) : 0;
  const pad = " ".repeat(padSize);
  const innerWidth = Math.max(1, safeWidth - pad.length * 2 - 3);
  const clock = isValidClockTimestamp(startedAt)
    ? innerWidth >= 14
      ? formatClockTime(startedAt, true)
      : innerWidth >= 11
        ? formatClockTime(startedAt, false)
        : undefined
    : undefined;
  const headerAnsi = clock
    ? `${theme.bold(theme.fg("accent", "You"))} ${theme.fg("dim", `· ${clock}`)}`
    : theme.bold(theme.fg("accent", "You"));

  const lines: string[] = [];
  if (options?.showLeadSpacer !== false) lines.push("");
  lines.push(paintBannerRow(headerAnsi, pad, innerWidth, safeWidth, theme));

  for (const raw of sanitizeBannerText(text).split("\n")) {
    for (const part of wrapPlainLineToWidth(raw, innerWidth)) {
      lines.push(paintBannerRow(theme.fg("userMessageText", part), pad, innerWidth, safeWidth, theme));
    }
  }
  return lines;
}

export function formatTurnTimingLine(data: TeaTurnTimingData, width: number, theme: TurnTelemetryTheme): string {
  return formatTurnTimingLines(data, width, theme, { compact: true })[0] ?? "";
}
