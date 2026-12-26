import { clipRedactedPreview } from "../redacted-preview.js";
import { redactHighConfidenceSecrets } from "../secret-redact.js";

const DEFAULT_MAX_HEADING_CHARS = 72;
const MAX_TRACKER_BUFFER_CHARS = 32_768;
const MIN_FALLBACK_LINE_CHARS = 12;

export interface ExtractReasoningHeadingOptions {
  readonly maxChars?: number;
  readonly allowFallback?: boolean;
}

export interface ExtractedReasoningHeading {
  readonly text: string;
  readonly explicit: boolean;
}

function isIgnoredLine(trimmed: string): boolean {
  if (!trimmed) return true;
  if (trimmed.startsWith("<!--") || trimmed === "<" || trimmed === "<!" || trimmed === "<!-") return true;
  if (/^(?:`{3,}|~{3,})/.test(trimmed)) return true;
  if (/^[#>*\-_~]+$/.test(trimmed)) return true;
  return false;
}

function cleanHeadingText(raw: string, maxChars: number): string | undefined {
  // Redact raw text BEFORE stripping markdown markers so secrets containing `_` or `*` never shorten below thresholds.
  const preRedacted = redactHighConfidenceSecrets(raw).text;
  const unwrapped = preRedacted
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!unwrapped) return undefined;
  const clipped = clipRedactedPreview(unwrapped, maxChars).trim();
  return clipped || undefined;
}

function parseExplicitHeadingLine(trimmed: string): string | undefined {
  const withoutQuote = trimmed.replace(/^>+\s*/, "").trim();
  if (!withoutQuote) return undefined;

  if (withoutQuote.startsWith("#")) {
    const atx = /^#{1,6}\s+(.+?)\s*#*$/.exec(withoutQuote);
    if (atx?.[1]) return atx[1].trim();
    return undefined;
  }

  if (withoutQuote.startsWith("**")) {
    const rest = withoutQuote.slice(2);
    const closeIdx = rest.indexOf("**");
    if (closeIdx <= 0) return undefined;
    const bold = rest.slice(0, closeIdx).trim();
    const trailing = rest.slice(closeIdx + 2).replace(/^[:：\-\s]+/, "").trim();
    if (!bold) return undefined;
    return trailing ? `${bold}: ${trailing}` : bold;
  }

  return undefined;
}

function parseFallbackLine(trimmed: string, isTrailingUnterminated: boolean): string | undefined {
  const withoutPrefix = trimmed
    .replace(/^>+\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .trim();
  if (!withoutPrefix || withoutPrefix.startsWith("**") || withoutPrefix.startsWith("#")) return undefined;
  if (isTrailingUnterminated && withoutPrefix.length < MIN_FALLBACK_LINE_CHARS) return undefined;
  return withoutPrefix;
}

function computeFencedLineMask(lines: readonly string[]): boolean[] {
  const inside = new Array<boolean>(lines.length).fill(false);
  let activeFence: { char: string; len: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    const opener = /^(`{3,}|~{3,})/.exec(trimmed);
    if (!activeFence) {
      if (opener?.[1]) {
        activeFence = { char: opener[1][0]!, len: opener[1].length };
        inside[i] = true;
      }
      continue;
    }
    inside[i] = true;
    const closer = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
    if (closer?.[1] && closer[1][0] === activeFence.char && closer[1].length >= activeFence.len) {
      activeFence = null;
    }
  }
  return inside;
}

function findLatestExplicitHeading(
  lines: readonly string[],
  fenced: readonly boolean[],
  maxChars: number,
): ExtractedReasoningHeading | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (fenced[i]) continue;
    const trimmed = (lines[i] ?? "").trim();
    if (isIgnoredLine(trimmed)) continue;
    const explicit = parseExplicitHeadingLine(trimmed);
    const cleaned = explicit ? cleanHeadingText(explicit, maxChars) : undefined;
    if (cleaned) return { text: cleaned, explicit: true };
  }
  return undefined;
}

function findLatestFallbackHeading(
  lines: readonly string[],
  fenced: readonly boolean[],
  hasTrailingNewline: boolean,
  maxChars: number,
): ExtractedReasoningHeading | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (fenced[i]) continue;
    const trimmed = (lines[i] ?? "").trim();
    if (isIgnoredLine(trimmed)) continue;
    const isTrailingUnterminated = i === lines.length - 1 && !hasTrailingNewline;
    const fallback = parseFallbackLine(trimmed, isTrailingUnterminated);
    const cleaned = fallback ? cleanHeadingText(fallback, maxChars) : undefined;
    if (cleaned) return { text: cleaned, explicit: false };
  }
  return undefined;
}

export function extractLatestReasoningHeadingWithKind(
  markdown: string,
  options?: ExtractReasoningHeadingOptions,
): ExtractedReasoningHeading | undefined {
  if (!markdown) return undefined;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_HEADING_CHARS;
  const allowFallback = options?.allowFallback ?? true;
  const lines = markdown.split(/\r?\n/);
  const fenced = computeFencedLineMask(lines);
  const explicit = findLatestExplicitHeading(lines, fenced, maxChars);
  if (explicit || !allowFallback) return explicit;
  return findLatestFallbackHeading(lines, fenced, /\r?\n$/.test(markdown), maxChars);
}

/**
 * Extracts the latest concise reasoning heading from a streamed reasoning summary.
 * Ignores fenced code blocks, prefers explicit bold (`**...**`) or ATX (`# ...`)
 * headings so trailing body prose never replaces the current section title, redacts
 * high-confidence secrets prior to markdown unwrapping, and sanitizes terminal escapes.
 */
export function extractLatestReasoningHeading(
  markdown: string,
  maxChars = DEFAULT_MAX_HEADING_CHARS,
): string | undefined {
  return extractLatestReasoningHeadingWithKind(markdown, { maxChars })?.text;
}

export class LiveReasoningHeadingTracker {
  private buffer = "";
  private heading: string | undefined = undefined;
  private hasExplicitHeading = false;
  private readonly maxChars: number;

  constructor(maxChars = DEFAULT_MAX_HEADING_CHARS) {
    this.maxChars = maxChars;
  }

  reset(): void {
    this.buffer = "";
    this.heading = undefined;
    this.hasExplicitHeading = false;
  }

  startBlock(): void {
    if (this.buffer.length > 0 && !this.buffer.endsWith("\n")) {
      this.buffer += "\n";
    }
  }

  pushDelta(delta: string): string | undefined {
    if (!delta) return this.heading;
    this.buffer += delta;
    if (this.buffer.length > MAX_TRACKER_BUFFER_CHARS) {
      const excess = this.buffer.length - MAX_TRACKER_BUFFER_CHARS;
      const cutAt = this.buffer.indexOf("\n", excess);
      this.buffer = cutAt >= 0 ? this.buffer.slice(cutAt + 1) : this.buffer.slice(excess);
    }
    const next = extractLatestReasoningHeadingWithKind(this.buffer, {
      maxChars: this.maxChars,
      allowFallback: !this.hasExplicitHeading,
    });
    if (next) {
      this.heading = next.text;
      if (next.explicit) this.hasExplicitHeading = true;
    }
    return this.heading;
  }

  getHeading(): string | undefined {
    return this.heading;
  }
}
