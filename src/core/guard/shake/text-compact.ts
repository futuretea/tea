import { sanitizeTerminalInlineText } from "../terminal-sanitize.js";

const OPENING_XML_RE = /^<([a-z][a-z0-9_-]*)(?:\s+[^>]*)?>$/;
const CLOSING_XML_RE = /^<\/([a-z][a-z0-9_-]*)>$/;
const PROTECTED_XML_TAGS = new Set([
  "system-reminder",
  "tea-runaway-hint",
  "preserved_user_messages",
  "compaction_archives",
  "identifiers",
]);

const GENERIC_SIGNAL_RE =
  /(?:^|\s)(?:error|fail(?:ed|ure)?|panic|exception|traceback|assertion|fatal|warn(?:ing)?)\b|^(?:@@\s|---\s|\+\+\+\s|#{1,3}\s|(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s|(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s|(?:async\s+)?def\s)/i;

const CODE_DECLARATION_RE =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const)\s+[A-Za-z0-9_$]+|^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+[A-Za-z0-9_]+|^(?:func|type)\s+|^(?:async\s+)?(?:def|class)\s+[A-Za-z0-9_]+|^#{1,3}\s+/;

const SHELL_ERROR_RE =
  /(?:^|\s)(?:error|fail(?:ed|ure)?|FAIL|ERROR|panic|exception|traceback|AssertionError|TypeError|SyntaxError|ReferenceError|ENOENT|EACCES|exit code|exited with|PASS\b|Summary:)/i;

const DEFAULT_MAX_LINES = 20;
const DEFAULT_HEAD_LINES = 6;
const DEFAULT_TAIL_LINES = 4;
const DEFAULT_MAX_LINE_CHARS = 220;

export const SHAKE_PLACEHOLDER_PREFIX = "[shaken ";
export const SHAKE_COMPACT_FOOTER_PREFIX = "[… ";
export const SHAKE_COLLAPSED_PREFIX = "[collapsed 1 tool call (";
export const SHAKE_IMAGE_PLACEHOLDER = "[image shaken from context — original remains in session history]";

export interface TextBlockRange {
  readonly start: number;
  readonly end: number;
}

export interface CompactTextOptions {
  readonly footer: (omittedLines: number) => string;
  readonly maxLines?: number;
  readonly headLines?: number;
  readonly tailLines?: number;
  readonly maxLineChars?: number;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  // CJK-aware lightweight estimator: ASCII ~4 chars/tok, non-ASCII ~1.5 chars/tok.
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

export function isAlreadyShakenText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(SHAKE_PLACEHOLDER_PREFIX) ||
    trimmed.startsWith(SHAKE_COLLAPSED_PREFIX) ||
    trimmed.startsWith("[Output cleared at compaction") ||
    trimmed === SHAKE_IMAGE_PLACEHOLDER
  );
}

export function formatShakeElidePlaceholder(
  tokens: number,
  label: string,
  regionNumber: number,
  archivePath?: string,
): string {
  const safeLabel = sanitizeTerminalInlineText(label || "content").slice(0, 48) || "content";
  const recover = archivePath ? ` — recover via read: ${sanitizeTerminalInlineText(archivePath)} (region #${regionNumber})` : "";
  return `[shaken ~${tokens} tok from ${safeLabel}${recover}]`;
}

export function formatShakeCompactFooter(
  omittedLines: number,
  originalTokens: number,
  regionNumber: number,
  archivePath?: string,
): string {
  const unit = omittedLines === 1 ? "line" : "lines";
  const recover = archivePath ? ` — recover via read: ${sanitizeTerminalInlineText(archivePath)} (region #${regionNumber})` : "";
  return `[… ${omittedLines} ${unit} compacted (~${originalTokens} tok)${recover}]`;
}

export function formatCollapsedExchangeNote(
  toolName: string,
  tokens: number,
  regionNumber: number,
  archivePath?: string,
): string {
  const safeTool = sanitizeTerminalInlineText(toolName || "tool") || "tool";
  const recover = archivePath ? ` — recover via read: ${sanitizeTerminalInlineText(archivePath)} (region #${regionNumber})` : "";
  return `[collapsed 1 tool call (${safeTool}, ~${tokens} tok)${recover}]`;
}

function tryMatchXmlTagLine(
  line: string,
  trimmed: string,
  lineStart: number,
  lineEnd: number,
  tagStack: string[],
  xmlStartRef: { value: number },
  ranges: TextBlockRange[],
): void {
  const open = line.length === trimmed.length ? OPENING_XML_RE.exec(line) : null;
  if (open && !PROTECTED_XML_TAGS.has(open[1]!)) {
    if (tagStack.length === 0) xmlStartRef.value = lineStart;
    tagStack.push(open[1]!);
    return;
  }
  const close = CLOSING_XML_RE.exec(trimmed);
  if (close && tagStack.at(-1) === close[1]) {
    tagStack.pop();
    if (tagStack.length === 0) ranges.push({ start: xmlStartRef.value, end: lineEnd });
  }
}

function dedupeSortedRanges(ranges: TextBlockRange[]): TextBlockRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start);
  const deduped: TextBlockRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i]!.start >= deduped.at(-1)!.end) deduped.push(ranges[i]!);
  }
  return deduped;
}

function matchFenceLine(trimmed: string): { readonly ch: "`" | "~"; readonly len: number; readonly rest: string } | undefined {
  const m = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
  if (!m?.[1]) return undefined;
  return { ch: m[1][0] as "`" | "~", len: m[1].length, rest: (m[2] ?? "").trim() };
}

/**
 * Finds complete outermost fenced code blocks (``` / ~~~, fence-length aware) and column-0 XML blocks,
 * intentionally excluding protected system/control XML tags.
 */
export function shakeBlockRanges(text: string): TextBlockRange[] {
  const ranges: TextBlockRange[] = [];
  let fenceStart = -1;
  let fenceCh: "`" | "~" | null = null;
  let fenceLen = 0;
  const tagStack: string[] = [];
  const xmlStartRef = { value: -1 };
  let lineStart = 0;

  for (let i = 0; i <= text.length; i += 1) {
    if (i !== text.length && text[i] !== "\n") continue;
    const line = text.slice(lineStart, i);
    const trimmed = line.trimStart();
    const fence = matchFenceLine(trimmed);
    if (fence && fenceStart < 0) {
      fenceStart = lineStart;
      fenceCh = fence.ch;
      fenceLen = fence.len;
    } else if (fence && fenceStart >= 0 && fence.ch === fenceCh && fence.len >= fenceLen && fence.rest === "") {
      ranges.push({ start: fenceStart, end: i });
      fenceStart = -1;
      fenceCh = null;
      fenceLen = 0;
    } else if (fenceStart < 0) {
      tryMatchXmlTagLine(line, trimmed, lineStart, i, tagStack, xmlStartRef, ranges);
    }
    lineStart = i + 1;
  }

  return dedupeSortedRanges(ranges);
}

function clampLine(line: string, maxChars: number): string {
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1)}…`;
}

function selectCompactedLineIndices(
  lines: readonly string[],
  signalRe: RegExp,
  maxLines: number,
  headLines: number,
  tailLines: number,
): number[] | undefined {
  if (lines.length <= maxLines + 2) return undefined;
  const chosen = new Set<number>();
  const headEnd = Math.min(headLines, lines.length);
  const tailStart = Math.max(headEnd, lines.length - tailLines);
  for (let i = 0; i < headEnd; i += 1) chosen.add(i);
  for (let i = tailStart; i < lines.length; i += 1) chosen.add(i);

  const signalBudget = Math.max(0, maxLines - chosen.size);
  if (signalBudget > 0) {
    const signalHits: number[] = [];
    for (let i = headEnd; i < tailStart; i += 1) {
      if (signalRe.test(lines[i]!)) signalHits.push(i);
    }
    if (signalHits.length <= signalBudget) {
      for (const idx of signalHits) chosen.add(idx);
    } else {
      const step = signalHits.length / signalBudget;
      for (let k = 0; k < signalBudget; k += 1) {
        chosen.add(signalHits[Math.floor(k * step)]!);
      }
    }
  }
  return [...chosen].sort((a, b) => a - b);
}

function assembleCompactedLines(
  lines: readonly string[],
  indices: readonly number[],
  maxLineChars: number,
  footer: (omitted: number) => string,
): string {
  const out: string[] = [];
  let omitted = 0;
  let prev = -1;
  for (const idx of indices) {
    const gap = idx - prev - 1;
    if (gap > 0) {
      omitted += gap;
      if (gap >= 2) out.push(`… (${gap} lines omitted)`);
    }
    out.push(clampLine(lines[idx]!, maxLineChars));
    prev = idx;
  }
  const trailing = lines.length - 1 - prev;
  if (trailing > 0) omitted += trailing;
  out.push(footer(omitted));
  return out.join("\n");
}

function compactSearchOutput(lines: readonly string[], maxLines: number, maxLineChars: number, footer: (omitted: number) => string): string | undefined {
  if (lines.length <= maxLines + 2) return undefined;
  const fileCounts = new Map<string, number>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    const key = colon > 0 && colon < 160 ? line.slice(0, colon).trim() : line.trim();
    if (!key) continue;
    fileCounts.set(key, (fileCounts.get(key) ?? 0) + 1);
  }
  const topFiles = [...fileCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.min(10, Math.max(4, maxLines - 6)));
  if (topFiles.length === 0) return undefined;
  const out: string[] = [
    `[search digest: ${lines.length} lines across ${fileCounts.size} paths]`,
    ...topFiles.map(([file, count]) => `  ${clampLine(file, maxLineChars - 16)} (${count})`),
    ...lines.slice(0, 3).map((l) => clampLine(l, maxLineChars)),
    footer(Math.max(1, lines.length - topFiles.length - 3)),
  ];
  return out.join("\n");
}

/**
 * Tool-aware structural zero-LLM text compaction.
 * Preserves semantic anchors tailored to the producing tool (declarations for `read`/`lens`,
 * errors + summary tail for `bash`, path distribution for `grep`/`find`/`ls`).
 */
export function compactToolOutputSemantic(
  toolName: string | undefined,
  text: string,
  options: CompactTextOptions,
): string | undefined {
  const maxLines = Math.max(6, options.maxLines ?? DEFAULT_MAX_LINES);
  const headLines = options.headLines ?? DEFAULT_HEAD_LINES;
  const tailLines = options.tailLines ?? DEFAULT_TAIL_LINES;
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  const lines = text.split(/\r?\n/);
  const lowerTool = (toolName ?? "").trim().toLowerCase();

  if (lowerTool === "grep" || lowerTool === "find" || lowerTool === "ls") {
    return compactSearchOutput(lines, maxLines, maxLineChars, options.footer);
  }

  let signalRe = GENERIC_SIGNAL_RE;
  let effectiveHead = headLines;
  let effectiveTail = tailLines;
  if (lowerTool === "read" || lowerTool === "lens") {
    signalRe = CODE_DECLARATION_RE;
    effectiveHead = Math.min(8, maxLines - 4);
    effectiveTail = 3;
  } else if (lowerTool === "bash" || lowerTool === "powershell") {
    signalRe = SHELL_ERROR_RE;
    effectiveHead = 4;
    effectiveTail = Math.min(6, maxLines - 6);
  }

  const indices = selectCompactedLineIndices(lines, signalRe, maxLines, effectiveHead, effectiveTail);
  if (!indices) return undefined;
  return assembleCompactedLines(lines, indices, maxLineChars, options.footer);
}

/** Fast non-cryptographic content fingerprint for matching messages across projection replays. */
export function computeContentFingerprint(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function extractThinkingSnippet(part: Record<string, unknown>): string {
  const type = part.type;
  if (type !== "thinking" && type !== "redactedThinking" && type !== "redacted_thinking") return "";
  const body = typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "";
  return body.slice(0, 128);
}

function collectContentAnchorParts(content: readonly unknown[]): string[] {
  const callIds: string[] = [];
  let thinkSig = "";
  let imgCount = 0;
  for (const part of content) {
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const p = part as Record<string, unknown>;
    if (p.type === "toolCall" && typeof p.id === "string" && p.id.trim()) {
      callIds.push(p.id.trim());
    } else if (p.type === "image") {
      imgCount += 1;
    } else if (!thinkSig) {
      thinkSig = extractThinkingSnippet(p);
    }
  }
  const out: string[] = [];
  if (callIds.length > 0) out.push(`calls:${callIds.join(",")}`);
  if (thinkSig) out.push(`th:${thinkSig}`);
  if (imgCount > 0) out.push(`img:${imgCount}`);
  return out;
}

/**
 * Stable message fingerprint independent of array index, incorporating message timestamp
 * and toolCall IDs alongside text so distinct turns with identical text never collide.
 */
export function computeMessageAnchorFingerprint(
  msg: Record<string, unknown>,
  role: string,
  kindTag: string,
  visibleText: string,
): string {
  const parts: string[] = [role, kindTag];
  if (typeof msg.toolCallId === "string" && msg.toolCallId.trim()) {
    parts.push(`tc:${msg.toolCallId.trim()}`);
  }
  if (typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
    parts.push(`ts:${msg.timestamp}`);
  }
  if (Array.isArray(msg.content)) {
    parts.push(...collectContentAnchorParts(msg.content));
  }
  if (visibleText) parts.push(`txt:${computeContentFingerprint(visibleText)}`);
  return computeContentFingerprint(parts.join("|"));
}

/** Stable text-slot fingerprint anchored by message timestamp to avoid cross-turn splice collisions. */
export function computeSlotFingerprint(msg: Record<string, unknown>, slotText: string): string {
  const base = computeContentFingerprint(slotText);
  if (typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
    return `${base}@${msg.timestamp}`;
  }
  return base;
}
