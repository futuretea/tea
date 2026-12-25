import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../guard/terminal-sanitize.js";
import { measureVisibleWidth, stripAnsi, truncateAnsiToWidth } from "./tui-primitives.js";
import { renderCodemodeCallsSectionLines, stripCodemodeHeaderParts } from "./tool-codeblock-codemode.js";
import { renderUserBannerLines, wrapPlainLineToWidth } from "./turn-telemetry.js";

export { renderUserBannerLines };

export const DEFAULT_EXPANDED_PREVIEW_LINES = 8;
export const DEFAULT_FULL_EXPAND_MAX_LINES = 40;
export const DEFAULT_INPUT_PREVIEW_LINES = 5;
export const DEFAULT_INPUT_FULL_MAX_LINES = 20;
const MIN_COPY_BADGE_CARD_WIDTH = 28;
const PATH_HEADER_TOOLS = new Set(["read", "edit", "write", "ls"]);
const HEADER_ONLY_INPUT_TOOLS = new Set(["read", "grep", "find", "ls"]);

export interface CodeBlockTheme {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
}
export interface CopyHitRange { readonly row: number; readonly startX: number; readonly endX: number; }
export interface RenderedCodeBlockPart { readonly lines: string[]; readonly copyHitRange?: CopyHitRange; readonly copyPayload?: string; }
interface FrameMetrics { readonly safeWidth: number; readonly pad: string; readonly cardWidth: number; readonly innerWidth: number; }
interface InputRowsResult { readonly rows: string[]; readonly copyPayload?: string; readonly tintBg?: string; }
interface BuiltResultLines { readonly sectionTitle: string; readonly rawText: string; readonly styleLine: (index: number) => string; readonly styleRow?: (index: number) => (row: string) => string; readonly plainLines: string[]; readonly headTail: boolean; }

export interface ToolCardCallInput {
  readonly toolName: string;
  readonly args: unknown;
  readonly cwd?: string;
  readonly isPartial: boolean;
  readonly isError: boolean;
  readonly expanded: boolean;
  readonly durationMs?: number;
  readonly hasResult: boolean;
  readonly copied: boolean;
  readonly diffStats?: { readonly added: number; readonly removed: number };
}

export interface ToolCardResultInput {
  readonly toolName: string;
  readonly args: unknown;
  readonly result: { readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>; readonly details?: unknown };
  readonly cwd?: string;
  readonly isPartial: boolean;
  readonly isError: boolean;
  readonly expanded: boolean;
  readonly canExpandMore?: boolean;
  readonly maxPreviewLines?: number;
  readonly copied: boolean;
  readonly expandHint?: string;
}

export function sanitizeCopyText(raw: string): string {
  return sanitizeTerminalMultilineText(raw);
}

export function sanitizeCardText(raw: string): string {
  return sanitizeTerminalMultilineText(raw, { tabReplacement: "  " });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readStr(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val;
  }
  return undefined;
}

function shortenDisplayPath(rawPath: string, cwd?: string): string {
  const cleaned = sanitizeTerminalInlineText(rawPath);
  if (!cwd) return cleaned;
  const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`;
  return cleaned.startsWith(prefix) ? cleaned.slice(prefix.length) : cleaned;
}

function formatDurationShort(durationMs?: number): string | undefined {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.floor(durationMs / 60_000)}m${Math.round((durationMs % 60_000) / 1000)}s`;
}

export function formatCodeBlockToolLabel(toolName: string): string {
  const clean = sanitizeTerminalInlineText(toolName);
  if (!clean.startsWith("mcp__")) return clean;
  const rest = clean.slice(5);
  const sep = rest.indexOf("__");
  return sep > 0 ? `mcp · ${rest.slice(0, sep)}/${rest.slice(sep + 2)}` : `mcp · ${rest}`;
}

function isShellTool(toolName: string): boolean {
  return toolName === "bash" || toolName === "powershell";
}

function resolveToolAccent(toolName: string): string {
  if (isShellTool(toolName)) return "bashMode";
  if (toolName === "edit" || toolName === "write") return "accent";
  if (toolName === "read" || toolName === "grep" || toolName === "find" || toolName === "ls") return "syntaxType";
  return "syntaxFunction";
}

function resolveFrameColor(isPartial: boolean, isError: boolean): string {
  return isError ? "error" : isPartial ? "warning" : "borderMuted";
}

function computeFrameMetrics(width: number, outputPad: number): FrameMetrics {
  const safeWidth = Math.max(1, Math.floor(width));
  const validPad = typeof outputPad === "number" && Number.isFinite(outputPad) ? Math.floor(outputPad) : 1;
  const padSize = safeWidth >= 24 ? Math.min(2, Math.max(0, validPad)) : 0;
  const cardWidth = Math.max(1, safeWidth - padSize * 2);
  return { safeWidth, pad: " ".repeat(padSize), cardWidth, innerWidth: Math.max(1, cardWidth - 4) };
}

function renderRuleRow(
  corners: readonly [string, string],
  labelAnsi: string,
  badge: { text: string; color: string } | undefined,
  frameColor: string,
  m: FrameMetrics,
  theme: CodeBlockTheme,
): { line: string; copyHitRange?: CopyHitRange } {
  const showBadge = Boolean(badge) && m.cardWidth >= MIN_COPY_BADGE_CARD_WIDTH;
  const badgeW = showBadge && badge ? measureVisibleWidth(badge.text) : 0;
  const rightW = showBadge ? badgeW + 3 : 1;
  const maxLabelW = Math.max(0, m.cardWidth - 3 - rightW - 2);
  const clippedLabel = maxLabelW > 0 ? truncateAnsiToWidth(labelAnsi, maxLabelW) : "";
  const labelW = measureVisibleWidth(clippedLabel);
  const labelSeg = labelW > 0 ? `${clippedLabel} ` : "";
  const labelSegW = labelW > 0 ? labelW + 1 : 0;
  const dashCount = Math.max(1, m.cardWidth - 3 - labelSegW - rightW);
  const left = theme.fg(frameColor, `${corners[0]}─ `);
  const dashes = theme.fg(frameColor, "─".repeat(dashCount));
  const right = theme.fg(frameColor, corners[1]);

  if (showBadge && badge) {
    const startX = m.pad.length + 3 + labelSegW + dashCount + 1;
    const badgeStyled = theme.fg(badge.color, badge.text);
    const line = truncateAnsiToWidth(`${m.pad}${left}${labelSeg}${dashes} ${badgeStyled} ${right}`, m.safeWidth);
    return { line, copyHitRange: { row: 0, startX, endX: startX + badgeW } };
  }
  return { line: truncateAnsiToWidth(`${m.pad}${left}${labelSeg}${dashes}${right}`, m.safeWidth) };
}

function renderBottomBorder(m: FrameMetrics, frameColor: string, theme: CodeBlockTheme): string {
  return truncateAnsiToWidth(`${m.pad}${theme.fg(frameColor, `╰${"─".repeat(Math.max(1, m.cardWidth - 2))}╯`)}`, m.safeWidth);
}

function renderBoxRow(
  contentAnsi: string,
  m: FrameMetrics,
  frameColor: string,
  theme: CodeBlockTheme,
  tintBg?: string,
): string {
  const clipped = truncateAnsiToWidth(contentAnsi, m.innerWidth);
  const fill = " ".repeat(Math.max(0, m.innerWidth - measureVisibleWidth(clipped)));
  const cell = ` ${clipped}${fill} `;
  const painted = tintBg && theme.bg ? theme.bg(tintBg, cell) : cell;
  const border = theme.fg(frameColor, "│");
  return truncateAnsiToWidth(`${m.pad}${border}${painted}${border}`, m.safeWidth);
}

function safeHighlightLines(code: string, lang?: string): string[] {
  const clean = sanitizeCardText(code);
  if (!lang) return clean.split("\n");
  try {
    const highlighted = highlightCode(clean, lang);
    if (Array.isArray(highlighted) && highlighted.length > 0) return highlighted;
  } catch {
    return clean.split("\n");
  }
  return clean.split("\n");
}

function wrapStyledLineBounded(lineAnsi: string, maxWidth: number, fallbackPlain: string | undefined, maxRows: number, fromEnd = false, restyleRow?: (plainRow: string) => string): { rows: string[]; truncated: boolean } {
  if (maxWidth <= 0) return { rows: [""], truncated: false };
  if (measureVisibleWidth(lineAnsi) <= maxWidth) return { rows: [lineAnsi], truncated: false };
  const plain = fallbackPlain ?? stripAnsi(lineAnsi);
  const charBudget = Math.max(32, (maxRows + 1) * maxWidth * 2);
  const clipped = plain.length > charBudget;
  const slice = clipped ? (fromEnd ? plain.slice(plain.length - charBudget) : plain.slice(0, charBudget)) : plain;
  const rawWrapped = wrapPlainLineToWidth(slice, maxWidth);
  const wrapped = restyleRow ? rawWrapped.map(restyleRow) : rawWrapped;
  if (wrapped.length > maxRows) return { rows: fromEnd ? wrapped.slice(wrapped.length - maxRows) : wrapped.slice(0, maxRows), truncated: true };
  return { rows: wrapped, truncated: clipped };
}

function formatHeaderTarget(input: ToolCardCallInput, rec: Record<string, unknown>, theme: CodeBlockTheme): string[] {
  const parts: string[] = [];
  const rawPath = readStr(rec, "file_path", "path");
  if (rawPath && PATH_HEADER_TOOLS.has(input.toolName)) {
    let label = shortenDisplayPath(rawPath, input.cwd);
    if (input.toolName === "read" && typeof rec.offset === "number") {
      label += typeof rec.limit === "number" ? `:${rec.offset}-${rec.offset + rec.limit - 1}` : `:${rec.offset}+`;
    }
    parts.push(theme.fg("text", label));
    if (input.toolName === "read" || input.toolName === "write") {
      const lang = getLanguageFromPath(rawPath);
      if (lang) parts.push(theme.fg("dim", lang));
    }
  } else if (input.toolName === "grep" || input.toolName === "find") {
    const pattern = readStr(rec, "pattern");
    const targetPath = readStr(rec, "path");
    if (pattern) parts.push(theme.fg("text", sanitizeTerminalInlineText(pattern)));
    if (targetPath) parts.push(theme.fg("dim", shortenDisplayPath(targetPath, input.cwd)));
  }
  return parts;
}

function buildCallHeaderMeta(input: ToolCardCallInput, theme: CodeBlockTheme): string {
  const rec = asRecord(input.args);
  const parts = formatHeaderTarget(input, rec, theme);
  if (input.diffStats && (input.diffStats.added > 0 || input.diffStats.removed > 0)) {
    const bits = [
      input.diffStats.added > 0 ? theme.fg("toolDiffAdded", `+${input.diffStats.added}`) : "",
      input.diffStats.removed > 0 ? theme.fg("toolDiffRemoved", `-${input.diffStats.removed}`) : "",
    ].filter(Boolean);
    parts.push(bits.join(" "));
  }
  if (input.isPartial) parts.push(theme.fg("warning", "running…"));
  else if (input.isError) parts.push(theme.fg("error", "error"));
  else if (input.hasResult) parts.push(theme.fg("success", "ok"));
  const dur = formatDurationShort(input.durationMs);
  if (dur) parts.push(theme.fg("dim", dur));
  if (isShellTool(input.toolName) && typeof rec.timeout === "number") {
    parts.push(theme.fg("dim", `timeout ${rec.timeout}s`));
  }
  return parts.join(theme.fg("dim", " · "));
}

function formatShellInputRows(input: ToolCardCallInput, rec: Record<string, unknown>, innerWidth: number, theme: CodeBlockTheme): InputRowsResult {
  const cmd = readStr(rec, "command");
  if (!cmd) return { rows: [theme.fg("dim", "...")], tintBg: "userMessageBg" };
  const copyCmd = sanitizeCopyText(cmd);
  const cleanCmd = copyCmd.replace(/\t/g, "  ");
  const glyph = input.toolName === "powershell" ? "PS>" : "$";
  const promptStyled = theme.bold(theme.fg("bashMode", glyph));
  const promptW = glyph.length + 1;
  const codeW = Math.max(4, innerWidth - promptW);
  const cap = input.expanded ? DEFAULT_INPUT_FULL_MAX_LINES : DEFAULT_INPUT_PREVIEW_LINES;
  const allPlain = cleanCmd.split("\n");
  const samplePlain = allPlain.slice(0, cap).map((l) => l.slice(0, (cap + 1) * codeW * 2));
  const highlighted = safeHighlightLines(samplePlain.join("\n"), input.toolName === "powershell" ? "powershell" : "bash");
  const rows: string[] = [];
  let clipped = allPlain.length > cap;
  for (let i = 0; i < samplePlain.length; i += 1) {
    const remaining = cap - rows.length;
    if (remaining <= 0) {
      clipped = true;
      break;
    }
    const { rows: wrapped, truncated } = wrapStyledLineBounded(highlighted[i] ?? samplePlain[i]!, codeW, allPlain[i], remaining);
    for (let j = 0; j < wrapped.length; j += 1) {
      rows.push(`${i === 0 && j === 0 ? `${promptStyled} ` : " ".repeat(promptW)}${wrapped[j]}`);
    }
    if (truncated) {
      clipped = true;
      break;
    }
  }
  if (clipped) rows.push(theme.fg("dim", "… command clipped (click [copy] for full)"));
  return { rows, copyPayload: copyCmd, tintBg: "userMessageBg" };
}

function formatCodePreviewRows(code: string, lang: string | undefined, expanded: boolean, innerWidth: number, theme: CodeBlockTheme): InputRowsResult {
  const copyCode = sanitizeCopyText(code);
  const clean = copyCode.replace(/\t/g, "  ");
  const cap = expanded ? DEFAULT_INPUT_FULL_MAX_LINES : DEFAULT_INPUT_PREVIEW_LINES;
  const allPlain = clean.split("\n");
  const samplePlain = allPlain.slice(0, cap).map((l) => l.slice(0, (cap + 1) * Math.max(4, innerWidth) * 2));
  const highlighted = safeHighlightLines(samplePlain.join("\n"), lang);
  const styled = highlighted.map((line) => (lang ? line : theme.fg("mdCodeBlock", line)));
  const { rows, clipped, hiddenLogical } = clipVisualHead((i) => styled[i] ?? allPlain[i]!, allPlain, cap, innerWidth);
  if (clipped) {
    const detail = hiddenLogical > 0 ? `${hiddenLogical} more lines` : "input clipped";
    rows.push(theme.fg("dim", `… ${detail} (click [copy] for full)`));
  }
  return { rows, copyPayload: copyCode, tintBg: "userMessageBg" };
}

export function extractToolCopyableInput(toolName: string, args: unknown): string | undefined {
  const rec = asRecord(args);
  if (isShellTool(toolName)) {
    const cmd = readStr(rec, "command");
    return cmd ? sanitizeCopyText(cmd) : undefined;
  }
  if (toolName === "write") {
    return typeof rec.content === "string" && rec.content.length > 0 ? sanitizeCopyText(rec.content) : undefined;
  }
  if (toolName === "codemode") {
    const code = readStr(rec, "code", "script");
    return code ? sanitizeCopyText(code) : undefined;
  }
  if (HEADER_ONLY_INPUT_TOOLS.has(toolName) || toolName === "edit" || Object.keys(rec).length === 0) return undefined;
  return sanitizeCopyText(JSON.stringify(rec, null, 2));
}

function extractCommandInputLines(input: ToolCardCallInput, innerWidth: number, theme: CodeBlockTheme): InputRowsResult {
  const rec = asRecord(input.args);
  if (isShellTool(input.toolName)) return formatShellInputRows(input, rec, innerWidth, theme);
  if (HEADER_ONLY_INPUT_TOOLS.has(input.toolName)) return { rows: [] };
  if (input.toolName === "edit") {
    if (input.hasResult) return { rows: [] };
    const count = Array.isArray(rec.edits) ? rec.edits.length : 1;
    return { rows: [theme.fg("muted", `Applying ${count} ${count === 1 ? "edit" : "edits"}…`)], tintBg: "userMessageBg" };
  }
  const copyable = extractToolCopyableInput(input.toolName, rec);
  if (!copyable) return { rows: [] };
  if (input.toolName === "write") {
    const rawPath = readStr(rec, "file_path", "path");
    return formatCodePreviewRows(copyable, rawPath ? getLanguageFromPath(rawPath) : undefined, input.expanded, innerWidth, theme);
  }
  const lang = input.toolName === "codemode" ? "typescript" : "json";
  return formatCodePreviewRows(copyable, lang, input.expanded, innerWidth, theme);
}

function extractJoinedToolText(
  content: ToolCardResultInput["result"]["content"],
  details: Record<string, unknown>,
  toolName: string,
  isPartial: boolean,
): string {
  const effectiveContent = toolName === "codemode" ? stripCodemodeHeaderParts(content) : content;
  const raw = effectiveContent
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n");
  const clean = sanitizeCopyText(raw);
  return isShellTool(toolName) ? stripBashTruncationFooter(clean, details, isPartial) : clean;
}

export function extractRawToolResultText(
  result: ToolCardResultInput["result"],
  toolName = "",
  isPartial = false,
): string {
  const details = asRecord(result.details);
  if (typeof details.diff === "string" && details.diff.length > 0) return sanitizeCopyText(details.diff);
  return extractJoinedToolText(result.content, details, toolName, isPartial);
}

function stripBashTruncationFooter(output: string, details: Record<string, unknown>, isPartial: boolean): string {
  const truncation = asRecord(details.truncation);
  const marker =
    typeof details.fullOutputPath === "string"
      ? details.fullOutputPath
      : typeof details.fullOutputError === "string"
        ? details.fullOutputError
        : undefined;
  if (!isPartial && truncation.truncated === true && marker && output.endsWith("]")) {
    const idx = output.lastIndexOf("\n\n[");
    if (idx !== -1 && output.slice(idx).includes(marker)) return output.slice(0, idx).trimEnd();
  }
  return output;
}

function trimTrailingBlankLines(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end -= 1;
  return lines.slice(0, end);
}

function resolveDiffLineColor(rawLine: string): string {
  if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) return "toolDiffAdded";
  if (rawLine.startsWith("-") && !rawLine.startsWith("---")) return "toolDiffRemoved";
  if (rawLine.startsWith("@@") || rawLine.startsWith("---") || rawLine.startsWith("+++")) return "accent";
  return "toolDiffContext";
}

function styleDiffLine(rawLine: string, theme: CodeBlockTheme): string {
  return theme.fg(resolveDiffLineColor(rawLine), rawLine);
}

function looksLikeJsonPayload(text: string): boolean {
  const trimmed = text.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

function resolveResultSectionTitle(toolName: string): string {
  if (toolName === "grep") return "matches";
  if (toolName === "find" || toolName === "ls") return "files";
  return isShellTool(toolName) ? "output" : "result";
}

function styleSampleLines(plainLines: readonly string[], lang: string | undefined, cap: number, innerWidth: number, fallbackColor: string, theme: CodeBlockTheme): string[] {
  const charLimit = Math.max(32, (cap + 1) * Math.max(4, innerWidth) * 2);
  const sample = plainLines.slice(0, cap).map((l) => l.slice(0, charLimit));
  if (!lang) return sample.map((l) => theme.fg(fallbackColor, l));
  return safeHighlightLines(sample.join("\n"), lang);
}

function buildResultLines(input: ToolCardResultInput, cap: number, innerWidth: number, theme: CodeBlockTheme): BuiltResultLines {
  const details = asRecord(input.result.details);
  if (input.toolName === "edit" && !input.isError && typeof details.diff === "string" && details.diff.length > 0) {
    const copyDiff = sanitizeCopyText(details.diff);
    const plainLines = trimTrailingBlankLines(copyDiff.replace(/\t/g, "  ").split("\n"));
    return { sectionTitle: "diff", rawText: copyDiff, styleLine: (i) => styleDiffLine(plainLines[i]!, theme), styleRow: (i) => { const c = resolveDiffLineColor(plainLines[i]!); return (row) => theme.fg(c, row); }, plainLines, headTail: false };
  }

  const rawText = extractJoinedToolText(input.result.content, details, input.toolName, input.isPartial);
  const plainLines = trimTrailingBlankLines(rawText.replace(/\t/g, "  ").split("\n"));
  if (plainLines.length === 0) {
    return { sectionTitle: input.isError ? "error" : "output", rawText: "", styleLine: () => "", plainLines: [], headTail: false };
  }
  if (input.isError) {
    const restyleError = (row: string) => theme.fg("error", row);
    return { sectionTitle: "error", rawText, styleLine: (i) => restyleError(plainLines[i]!), styleRow: () => restyleError, plainLines, headTail: isShellTool(input.toolName) };
  }
  if (input.toolName === "read") {
    const rawPath = readStr(asRecord(input.args), "file_path", "path");
    const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
    const styled = styleSampleLines(plainLines, lang, cap, innerWidth, "mdCodeBlock", theme);
    return { sectionTitle: "content", rawText, styleLine: (i) => styled[i] ?? plainLines[i]!, plainLines, headTail: false };
  }
  const sectionTitle = resolveResultSectionTitle(input.toolName);
  if (looksLikeJsonPayload(rawText)) {
    const styled = styleSampleLines(plainLines, "json", cap, innerWidth, "toolOutput", theme);
    return { sectionTitle, rawText, styleLine: (i) => styled[i] ?? plainLines[i]!, plainLines, headTail: false };
  }
  const restyleOutput = (row: string) => theme.fg("toolOutput", row);
  return { sectionTitle, rawText, styleLine: (i) => restyleOutput(plainLines[i]!), styleRow: () => restyleOutput, plainLines, headTail: isShellTool(input.toolName) };
}

function collectTruncationWarnings(details: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  if (typeof details.fullOutputPath === "string") warnings.push(`Full output: ${sanitizeTerminalInlineText(details.fullOutputPath)}`);
  else if (typeof details.fullOutputError === "string") warnings.push(`Could not save full output: ${sanitizeTerminalInlineText(details.fullOutputError)}`);
  const truncation = asRecord(details.truncation);
  if (truncation.truncated === true) {
    const shown = typeof truncation.outputLines === "number" ? truncation.outputLines : undefined;
    const total = typeof truncation.totalLines === "number" ? truncation.totalLines : undefined;
    if (truncation.truncatedBy === "lines" && shown !== undefined && total !== undefined) {
      warnings.push(`Truncated: showing ${shown} of ${total} lines`);
    } else {
      warnings.push(shown !== undefined ? `Truncated: ${shown} lines shown` : "Output truncated by tool limit");
    }
  }
  return warnings;
}

function clipVisualHead(
  styleLine: (index: number) => string,
  plainLines: readonly string[],
  cap: number,
  innerWidth: number,
  styleRow?: (index: number) => (row: string) => string,
): { rows: string[]; clipped: boolean; hiddenLogical: number } {
  const rows: string[] = [];
  const total = plainLines.length;
  for (let i = 0; i < total; i += 1) {
    const remaining = cap - rows.length;
    if (remaining <= 0) return { rows, clipped: true, hiddenLogical: total - i };
    const { rows: wrapped, truncated } = wrapStyledLineBounded(styleLine(i), innerWidth, plainLines[i], remaining, false, styleRow?.(i));
    rows.push(...wrapped);
    if (truncated) return { rows, clipped: true, hiddenLogical: total - i - 1 };
  }
  return { rows, clipped: false, hiddenLogical: 0 };
}

function clipVisualTail(
  styleLine: (index: number) => string,
  plainLines: readonly string[],
  cap: number,
  innerWidth: number,
  styleRow?: (index: number) => (row: string) => string,
): { rows: string[]; usedLogical: number } {
  const reversed: string[] = [];
  let usedLogical = 0;
  for (let i = plainLines.length - 1; i >= 0 && reversed.length < cap; i -= 1) {
    const remaining = cap - reversed.length;
    const { rows: wrapped } = wrapStyledLineBounded(styleLine(i), innerWidth, plainLines[i], remaining, true, styleRow?.(i));
    usedLogical += 1;
    for (let j = wrapped.length - 1; j >= 0 && reversed.length < cap; j -= 1) reversed.push(wrapped[j]!);
  }
  reversed.reverse();
  return { rows: reversed, usedLogical };
}

function resolveResultVisualCap(expanded: boolean, maxPreviewLines?: number): number {
  const baseCap =
    typeof maxPreviewLines === "number" && Number.isFinite(maxPreviewLines)
      ? Math.max(3, Math.floor(maxPreviewLines))
      : DEFAULT_EXPANDED_PREVIEW_LINES;
  return expanded ? Math.max(DEFAULT_FULL_EXPAND_MAX_LINES, baseCap * 5) : baseCap;
}

function applyGradedPreview(
  built: BuiltResultLines,
  options: { cap: number; canExpandMore: boolean; innerWidth: number; expandHint?: string; theme: CodeBlockTheme },
): string[] {
  const { cap, canExpandMore, innerWidth, expandHint, theme } = options;
  const full = clipVisualHead(built.styleLine, built.plainLines, cap, innerWidth, built.styleRow);
  if (!full.clipped) return full.rows;

  const cue = !canExpandMore
    ? " (click [copy] for full)"
    : expandHint
      ? ` (${expandHint}, [copy] for full)`
      : " (click or ctrl+o for more, [copy] for full)";
  if (built.headTail && cap >= 4) {
    const headCap = Math.max(1, Math.floor((cap * 3) / 8));
    const tailCap = Math.max(1, cap - headCap);
    const head = clipVisualHead(built.styleLine, built.plainLines, headCap, innerWidth, built.styleRow);
    const tail = clipVisualTail(built.styleLine, built.plainLines, tailCap, innerWidth, built.styleRow);
    const omitted = Math.max(0, head.hiddenLogical - tail.usedLogical);
    const label = omitted > 0 ? `${omitted} lines hidden` : "output clipped";
    return [...head.rows, theme.fg("dim", `… ${label}${cue} …`), ...tail.rows];
  }
  const label = full.hiddenLogical > 0 ? `${full.hiddenLogical} more lines` : "output clipped";
  return [...full.rows, theme.fg("dim", `… ${label}${cue}`)];
}

export function renderToolCodeBlockCall(input: ToolCardCallInput, width: number, outputPad: number, theme: CodeBlockTheme): RenderedCodeBlockPart {
  const m = computeFrameMetrics(width, outputPad);
  const frameColor = resolveFrameColor(input.isPartial, input.isError);
  const toolLabel = theme.bold(theme.fg(resolveToolAccent(input.toolName), formatCodeBlockToolLabel(input.toolName)));
  const meta = buildCallHeaderMeta(input, theme);
  const headerLabel = meta ? `${toolLabel} ${theme.fg("dim", "·")} ${meta}` : toolLabel;

  const { rows, copyPayload, tintBg } = extractCommandInputLines(input, m.innerWidth, theme);
  const badge = copyPayload ? { text: input.copied ? "[copied ✓]" : "[copy]", color: input.copied ? "success" : "muted" } : undefined;
  const header = renderRuleRow(["╭", "╮"], headerLabel, badge, frameColor, m, theme);

  const lines = [header.line, ...rows.map((row) => renderBoxRow(row, m, frameColor, theme, tintBg))];
  if (!input.hasResult) lines.push(renderBottomBorder(m, frameColor, theme));
  return { lines, ...(header.copyHitRange ? { copyHitRange: header.copyHitRange } : {}), ...(copyPayload ? { copyPayload } : {}) };
}

function formatResultDividerHeader(built: BuiltResultLines, isError: boolean, copied: boolean, theme: CodeBlockTheme) {
  const count = built.plainLines.length;
  const titleStyled = isError ? theme.bold(theme.fg("error", built.sectionTitle)) : theme.fg("muted", built.sectionTitle);
  const label = count > 0 ? `${titleStyled}${theme.fg("dim", ` · ${count} ${count === 1 ? "line" : "lines"}`)}` : theme.fg("dim", "(no output)");
  const copyPayload = built.rawText.trim().length > 0 ? built.rawText : undefined;
  const badge = copyPayload ? { text: copied ? "[copied ✓]" : "[copy]", color: copied ? "success" : "muted" } : undefined;
  return { label, copyPayload, badge };
}

export function renderToolCodeBlockResult(input: ToolCardResultInput, width: number, outputPad: number, theme: CodeBlockTheme): RenderedCodeBlockPart {
  const m = computeFrameMetrics(width, outputPad);
  const frameColor = resolveFrameColor(input.isPartial, input.isError);
  const cap = resolveResultVisualCap(input.expanded, input.maxPreviewLines);
  const built = buildResultLines(input, cap, m.innerWidth, theme);
  const warnings = collectTruncationWarnings(asRecord(input.result.details));
  const canExpandMore = input.canExpandMore ?? !input.expanded;
  const lines = input.toolName === "codemode"
    ? renderCodemodeCallsSectionLines(
      input.result.details,
      { expanded: input.expanded, canExpandMore, innerWidth: m.innerWidth, expandHint: input.expandHint },
      theme,
      (label) => renderRuleRow(["├", "┤"], label, undefined, frameColor, m, theme).line,
      (row) => renderBoxRow(row, m, frameColor, theme),
    )
    : [];
  if (lines.length > 0 && built.plainLines.length === 0 && warnings.length === 0) {
    return { lines: [...lines, renderBottomBorder(m, frameColor, theme)] };
  }

  const { label: dividerLabel, copyPayload, badge } = formatResultDividerHeader(built, input.isError, input.copied, theme);
  const dividerRowOffset = lines.length;
  const divider = renderRuleRow(["├", "┤"], dividerLabel, badge, frameColor, m, theme);
  const copyHitRange = divider.copyHitRange ? { ...divider.copyHitRange, row: divider.copyHitRange.row + dividerRowOffset } : undefined;
  const bodyRows = applyGradedPreview(built, { cap, canExpandMore, innerWidth: m.innerWidth, expandHint: input.expandHint, theme });
  lines.push(divider.line, ...bodyRows.map((row) => renderBoxRow(row, m, frameColor, theme)));
  for (const warning of warnings) {
    for (const wrapped of wrapPlainLineToWidth(`[${warning}]`, m.innerWidth)) lines.push(renderBoxRow(theme.fg("warning", wrapped), m, frameColor, theme));
  }
  lines.push(renderBottomBorder(m, frameColor, theme));
  return { lines, ...(copyHitRange ? { copyHitRange } : {}), ...(copyPayload ? { copyPayload } : {}) };
}

export function renderSkillCardLines(names: readonly string[], body: string, width: number, theme: CodeBlockTheme, outputPad = 1): string[] {
  const m = computeFrameMetrics(width, outputPad);
  const title = names.length > 1 ? "skills" : "skill";
  const nameLabel = sanitizeCardText(names.join(", ") || "skill").replace(/\n/g, " ");
  const headerLabel = `${theme.bold(theme.fg("accent", title))} ${theme.fg("dim", "·")} ${theme.fg("text", nameLabel)}`;
  const header = renderRuleRow(["╭", "╮"], headerLabel, undefined, "borderMuted", m, theme);
  const bodyRows = sanitizeCardText(body)
    .split("\n")
    .flatMap((line) => (line ? wrapPlainLineToWidth(line, m.innerWidth) : [""]))
    .map((part) => renderBoxRow(theme.fg("muted", part), m, "borderMuted", theme));
  return [header.line, ...bodyRows, renderBottomBorder(m, "borderMuted", theme)];
}
