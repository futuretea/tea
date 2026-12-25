import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../guard/terminal-sanitize.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "./tui-primitives.js";
import { wrapPlainLineToWidth } from "./turn-telemetry.js";

const CODEMODE_SCRIPT_HEADER_RE = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
const COLLAPSED_CALL_PREVIEW_COUNT = 6;
const COLLAPSED_CALL_ARGS_CHARS = 72;
const MAX_EXPANDED_CALL_ARGS_LINES = 4;
const MAX_EXPANDED_CALL_ERROR_LINES = 6;
const MAX_COMPACT_TOOL_BUCKETS = 3;

export interface CodemodeThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface CodemodeNestedCall {
  readonly id?: string;
  readonly name: string;
  readonly args?: string;
  readonly status: "running" | "ok" | "error" | "cancelled";
  readonly durationMs?: number;
  readonly error?: string;
  readonly cost?: number;
}

function isValidCallStatus(raw: unknown): raw is CodemodeNestedCall["status"] {
  return raw === "running" || raw === "ok" || raw === "error" || raw === "cancelled";
}

function readPositiveFinite(raw: unknown, allowZero = false): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  return allowZero ? (raw >= 0 ? raw : undefined) : (raw > 0 ? raw : undefined);
}

function readNonEmptyString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function parseSingleCodemodeCall(item: unknown): CodemodeNestedCall | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const rec = item as Record<string, unknown>;
  if (typeof rec.name !== "string" || !rec.name.trim()) return undefined;
  const args = readNonEmptyString(rec.args);
  const error = readNonEmptyString(rec.error);
  const durationMs = readPositiveFinite(rec.durationMs, true);
  const cost = readPositiveFinite(rec.cost, false);
  return {
    ...(typeof rec.id === "string" ? { id: rec.id } : {}),
    name: rec.name,
    ...(args ? { args } : {}),
    status: isValidCallStatus(rec.status) ? rec.status : "ok",
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(error ? { error } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

export function extractCodemodeCalls(details: unknown): CodemodeNestedCall[] {
  if (!details || typeof details !== "object" || Array.isArray(details)) return [];
  const rawCalls = (details as { calls?: unknown }).calls;
  if (!Array.isArray(rawCalls)) return [];
  const out: CodemodeNestedCall[] = [];
  for (const item of rawCalls) {
    const parsed = parseSingleCodemodeCall(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function getCodemodeCallsCacheKey(details: unknown): string {
  const calls = extractCodemodeCalls(details);
  if (calls.length === 0) return "";
  return calls
    .map((c) => `${c.name}:${c.status}:${c.durationMs !== undefined ? Math.round(c.durationMs) : ""}:${c.cost ?? ""}:${c.error ? c.error.length : 0}`)
    .join("|");
}

export function stripCodemodeHeaderParts<T extends { readonly type: string; readonly text?: string }>(
  content: readonly T[],
): readonly T[] {
  const first = content[0];
  if (first?.type === "text" && typeof first.text === "string" && CODEMODE_SCRIPT_HEADER_RE.test(first.text)) {
    return content.slice(1);
  }
  return content;
}

function formatShortNestedName(rawName: string): string {
  const clean = sanitizeTerminalInlineText(rawName, { trim: true });
  const mcp = /^mcp__(.+?)__(.+)$/.exec(clean);
  return mcp ? `${mcp[1]}/${mcp[2]}` : clean;
}

function formatDurationCompact(ms?: number): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatCostShort(cost: number): string {
  return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

function formatStatusGlyph(status: CodemodeNestedCall["status"], theme: CodemodeThemeLike): string {
  if (status === "running") return theme.fg("warning", "…");
  if (status === "ok") return theme.fg("success", "✓");
  if (status === "error") return theme.fg("error", "✗");
  return theme.fg("muted", "⊘");
}

function wrapIndentedLines(text: string, innerWidth: number, maxLines: number, color: string, theme: CodemodeThemeLike): string[] {
  const lineWidth = Math.max(4, innerWidth - 4);
  const wrapped: string[] = [];
  for (const line of text.split("\n")) {
    for (const segment of wrapPlainLineToWidth(line, lineWidth)) {
      wrapped.push(segment);
      if (wrapped.length >= maxLines) break;
    }
    if (wrapped.length >= maxLines) break;
  }
  return wrapped.map((line) => `    ${theme.fg(color, line)}`);
}

const STATUS_GLYPHS: Readonly<Record<CodemodeNestedCall["status"], string>> = {
  running: "…",
  ok: "✓",
  error: "✗",
  cancelled: "⊘",
};

function formatCallMeta(call: CodemodeNestedCall, theme: CodemodeThemeLike): { plain: string; styled: string } {
  const parts: string[] = [];
  const dur = formatDurationCompact(call.durationMs);
  if (dur) parts.push(dur);
  if (call.cost !== undefined) parts.push(formatCostShort(call.cost));
  return { plain: parts.join(" "), styled: parts.map((m) => theme.fg("dim", m)).join(" ") };
}

function joinWithOptionalMeta(head: string, metaStyled: string, middle?: string): string {
  return [head, middle, metaStyled].filter(Boolean).join(" ");
}

function formatCallHeaderAndArgs(
  headStyled: string,
  metaStyled: string,
  cleanArgs: string,
  availableArgsW: number,
  expanded: boolean,
  innerWidth: number,
  theme: CodemodeThemeLike,
): string[] {
  if (!cleanArgs) return [joinWithOptionalMeta(headStyled, metaStyled)];
  const fitsInline = measureVisibleWidth(cleanArgs) <= availableArgsW && (expanded || cleanArgs.length <= COLLAPSED_CALL_ARGS_CHARS);
  if (fitsInline) return [joinWithOptionalMeta(headStyled, metaStyled, theme.fg("muted", cleanArgs))];
  if (expanded) {
    return [
      joinWithOptionalMeta(headStyled, metaStyled),
      ...wrapIndentedLines(cleanArgs, innerWidth, MAX_EXPANDED_CALL_ARGS_LINES, "muted", theme),
    ];
  }
  if (availableArgsW < 6) return [joinWithOptionalMeta(headStyled, metaStyled)];
  const clipped = truncateAnsiToWidth(cleanArgs, Math.min(availableArgsW, COLLAPSED_CALL_ARGS_CHARS), "…");
  return [joinWithOptionalMeta(headStyled, metaStyled, theme.fg("muted", clipped))];
}

function formatSingleNestedCallRows(
  call: CodemodeNestedCall,
  expanded: boolean,
  innerWidth: number,
  theme: CodemodeThemeLike,
): string[] {
  const shortName = formatShortNestedName(call.name);
  const headPlain = `${STATUS_GLYPHS[call.status]} ${shortName}`;
  const headStyled = `${formatStatusGlyph(call.status, theme)} ${theme.fg("syntaxFunction", shortName)}`;
  const meta = formatCallMeta(call, theme);
  const cleanArgs = call.args ? sanitizeTerminalInlineText(call.args, { tabReplacement: " ", trim: true }) : "";
  const availableArgsW = Math.max(0, innerWidth - measureVisibleWidth(headPlain) - (meta.plain ? measureVisibleWidth(meta.plain) + 1 : 0) - 1);

  const rows = formatCallHeaderAndArgs(headStyled, meta.styled, cleanArgs, availableArgsW, expanded, innerWidth, theme);
  if (expanded && call.error) {
    const cleanErr = sanitizeTerminalMultilineText(call.error, { tabReplacement: "  " }).trim();
    if (cleanErr) rows.push(...wrapIndentedLines(cleanErr, innerWidth, MAX_EXPANDED_CALL_ERROR_LINES, "error", theme));
  }
  return rows;
}

export function buildCodemodeCallsSection(
  calls: readonly CodemodeNestedCall[],
  options: { readonly expanded: boolean; readonly canExpandMore: boolean; readonly innerWidth: number; readonly expandHint?: string },
  theme: CodemodeThemeLike,
): { readonly dividerLabel: string; readonly rows: string[] } {
  const runningCount = calls.filter((c) => c.status === "running").length;
  const errCount = calls.filter((c) => c.status === "error").length;
  const doneCount = calls.length - runningCount;
  const countMeta = runningCount > 0 ? `${doneCount}/${calls.length}` : `${calls.length}`;
  const errMeta = errCount > 0 ? ` · ${theme.fg("error", `${errCount} err`)}` : "";
  const dividerLabel = `${theme.fg("muted", "calls")}${theme.fg("dim", ` · ${countMeta}`)}${errMeta}`;

  const shown = options.expanded ? calls : calls.slice(-COLLAPSED_CALL_PREVIEW_COUNT);
  const rows: string[] = [];
  if (shown.length < calls.length) {
    const hidden = calls.length - shown.length;
    const hint = options.canExpandMore && options.expandHint ? ` (${options.expandHint})` : "";
    rows.push(theme.fg("dim", `… ${hidden} earlier ${hidden === 1 ? "call" : "calls"}${hint}`));
  }
  for (const call of shown) {
    rows.push(...formatSingleNestedCallRows(call, options.expanded, options.innerWidth, theme));
  }
  const priced = calls.filter((c) => c.cost !== undefined);
  if (priced.length > 1) {
    const total = priced.reduce((sum, c) => sum + (c.cost ?? 0), 0);
    rows.push(theme.fg("dim", `Model calls: ${formatCostShort(total)}`));
  }
  return { dividerLabel, rows };
}

export function renderCodemodeCallsSectionLines(
  details: unknown,
  options: { readonly expanded: boolean; readonly canExpandMore: boolean; readonly innerWidth: number; readonly expandHint?: string },
  theme: CodemodeThemeLike,
  renderDivider: (label: string) => string,
  renderRow: (row: string) => string,
): string[] {
  const calls = extractCodemodeCalls(details);
  if (calls.length === 0) return [];
  const section = buildCodemodeCallsSection(calls, options, theme);
  return [renderDivider(section.dividerLabel), ...section.rows.map(renderRow)];
}

export function formatCodemodeCompactCallsLabel(details: unknown): string | undefined {
  const calls = extractCodemodeCalls(details);
  if (calls.length === 0) return undefined;

  const running = calls.filter((c) => c.status === "running");
  if (running.length > 0) {
    const done = calls.length - running.length;
    const names = [...new Set(running.map((c) => formatShortNestedName(c.name)))];
    const shown = names.slice(0, 2).join(", ");
    const extra = names.length > 2 ? `, +${names.length - 2}` : "";
    return calls.length === 1 ? `${shown}…` : `${done}/${calls.length}: ${shown}${extra}…`;
  }

  const counts = new Map<string, number>();
  let errCount = 0;
  for (const call of calls) {
    const name = formatShortNestedName(call.name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (call.status === "error") errCount += 1;
  }
  const entries = Array.from(counts.entries());
  const head = entries
    .slice(0, MAX_COMPACT_TOOL_BUCKETS)
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(", ");
  const overflow = entries.length > MAX_COMPACT_TOOL_BUCKETS ? `, +${entries.length - MAX_COMPACT_TOOL_BUCKETS}` : "";
  const errSuffix = errCount > 0 ? `, ${errCount} err` : "";
  const noun = calls.length === 1 ? "call" : "calls";
  return `${calls.length} ${noun}: ${head}${overflow}${errSuffix}`;
}
