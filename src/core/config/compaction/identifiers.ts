import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { stripSkillBlocksAndNoise } from "../routing/engine.js";
import { stripArchiveBlocks } from "./archive.js";
import { stripPreservedUserMessagesBlocks } from "./preserved-user-messages.js";

export const MAX_EXTRACTED_IDENTIFIERS = 50;
export const MAX_IDENTIFIER_LINE_CHARS = 160;
export const MAX_IDENTIFIER_SPAN_CHARS = 200;
export const MAX_IDENTIFIER_CHECKLIST_CHARS = 3_500;

const CODE_SPAN_RE = /`([^`\n]+)`/g;
const URL_RE = /https?:\/\/[^ \t\r\n\f\v`'"<>)\]）」]+/g;
const URL_TAIL_RE = /[.,;:。，；：]+$/;
const ASCII_SPACE_RE = /[ \t\r\n\f\v]/;
const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/;
const JOINED_HANDLE_RE = /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$/;
const REDACTED_MARKER_RE = /\[REDACTED/i;

export interface ExtractedIdentifier {
  readonly value: string;
  readonly line: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateCodePoints(text: string, max: number): string {
  const cps = Array.from(text);
  return cps.length > max ? `${cps.slice(0, max - 1).join("")}…` : text;
}

/**
 * Returns true when a code span or URL looks like a technical handle
 * (commit hash, path/URI, numeric ID, or joined identifier) rather than prose.
 */
export function looksLikeHandle(value: string): boolean {
  const len = Array.from(value).length;
  if (len < 2 || len > MAX_IDENTIFIER_SPAN_CHARS || ASCII_SPACE_RE.test(value)) return false;
  if (REDACTED_MARKER_RE.test(value)) return false;
  if (COMMIT_HASH_RE.test(value) && /[0-9]/.test(value)) return true;
  return /[/:]/.test(value) || /[0-9]{3,}/.test(value) || JOINED_HANDLE_RE.test(value);
}

function extractLineCandidates(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(CODE_SPAN_RE)) {
    const val = (m[1] ?? "").trim();
    if (val) out.push(val);
  }
  for (const m of line.matchAll(URL_RE)) {
    const val = m[0].replace(URL_TAIL_RE, "").trim();
    if (val) out.push(val);
  }
  return out;
}

function stripPriorFactPrefix(line: string): string {
  return line.replace(/^-\s+`[^`\n]+`\s+—\s+/, "");
}

function nextFenceState(trimmedLine: string, activeFence: string | null): string | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmedLine);
  if (!match?.[1]) return activeFence;
  const marker = match[1];
  const rest = match[2] ?? "";
  if (!activeFence) return marker;
  if (marker[0] === activeFence[0] && marker.length >= activeFence.length && rest.trim() === "") {
    return null;
  }
  return activeFence;
}

function isActiveWorkStopLine(trimmed: string, sawBlankLine: boolean): boolean {
  if (
    /^#{1,2}\s+/.test(trimmed) ||
    /^---\s*$/.test(trimmed) ||
    /^<(?:read-files|modified-files|compaction_archives|preserved_user_messages)\b/i.test(trimmed)
  ) {
    return true;
  }
  if (!sawBlankLine) return false;
  return !trimmed.startsWith("- ") && !/^\*\*[A-Za-z][^*]*:\*\*/.test(trimmed);
}

const FILE_OP_TAGS = new Set(["read-files", "modified-files"]);

/**
 * Fence-aware removal of closed `<read-files>` and `<modified-files>` XML blocks
 * so mechanical file lists never re-enter identifier checklists or prompt inputs.
 */
export function stripFileOpTagBlocks(text: string): string {
  if (!text) return "";
  const out: string[] = [];
  let activeFence: string | null = null;
  let openTag: string | null = null;
  let buffered: string[] = [];

  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!openTag) {
      if (!activeFence) {
        const openMatch = /^<([a-z-]+)\b[^>]*>$/i.exec(trimmed);
        const tagName = openMatch?.[1]?.toLowerCase();
        if (tagName && FILE_OP_TAGS.has(tagName)) {
          openTag = tagName;
          buffered = [line];
          continue;
        }
      }
      activeFence = nextFenceState(trimmed, activeFence);
      out.push(line);
      continue;
    }
    buffered.push(line);
    if (trimmed.toLowerCase() === `</${openTag}>`) {
      openTag = null;
      buffered = [];
    }
  }
  if (openTag && buffered.length > 0) out.push(...buffered);
  return out.join("\n");
}

/**
 * Strips any top-level `## Active Work` section (outside fenced code blocks) so repeated
 * compactions never stack duplicate headers or wipe trailing `<read-files>` / prose blocks.
 */
export function stripActiveWorkSection(summary: string): string {
  const lines = summary.split(/\r?\n/u);
  const out: string[] = [];
  let activeFence: string | null = null;
  let skipping = false;
  let sawBlankLine = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!skipping) {
      if (!activeFence && /^##\s+active\s+work\s*$/i.test(trimmed)) {
        skipping = true;
        sawBlankLine = false;
        continue;
      }
      activeFence = nextFenceState(trimmed, activeFence);
      out.push(line);
      continue;
    }
    if (!trimmed) {
      sawBlankLine = true;
      continue;
    }
    if (isActiveWorkStopLine(trimmed, sawBlankLine)) {
      skipping = false;
      sawBlankLine = false;
      activeFence = nextFenceState(trimmed, activeFence);
      out.push(line);
    }
  }
  return out.join("\n").trim();
}

/**
 * Extracts handle-like code spans and URLs from text (redacting high-confidence
 * secrets across the full multi-line string BEFORE splitting or truncation),
 * deduplicated keeping each handle's latest mention.
 */
export function extractIdentifiersFromText(
  text: string,
  max = MAX_EXTRACTED_IDENTIFIERS,
): ExtractedIdentifier[] {
  if (!text || max <= 0) return [];
  const redactedText = redactHighConfidenceSecrets(text).text;
  const seen = new Map<string, ExtractedIdentifier>();
  for (const rawLine of redactedText.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const sanitized = sanitizeTerminalInlineText(trimmed);
    const normalizedLine = stripPriorFactPrefix(sanitized);
    const boundedLine = truncateCodePoints(normalizedLine, MAX_IDENTIFIER_LINE_CHARS);
    for (const value of extractLineCandidates(sanitized)) {
      if (!looksLikeHandle(value)) continue;
      seen.delete(value);
      seen.set(value, { value, line: boundedLine });
    }
  }
  const all = Array.from(seen.values());
  return all.slice(Math.max(0, all.length - max));
}

/**
 * Removes `### Done` subsections (outside fenced code blocks) from a prior summary
 * so handles belonging solely to completed work are not carried forward forever.
 */
export function stripDoneSubsections(summary: string): string {
  const lines = summary.split(/\r?\n/u);
  const kept: string[] = [];
  let activeFence: string | null = null;
  let skippingDone = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!activeFence && /^###\s+(?:(?:done|completed|finished)\b|已完成)/iu.test(trimmed)) {
      skippingDone = true;
      continue;
    }
    if (skippingDone && !activeFence && (/^#{1,3}\s+/.test(trimmed) || /^---\s*$/.test(trimmed) || /^<(?:read-files|modified-files|compaction_archives|preserved_user_messages)\b/i.test(trimmed))) {
      skippingDone = false;
    }
    activeFence = nextFenceState(trimmed, activeFence);
    if (!skippingDone) kept.push(line);
  }
  return kept.join("\n");
}

function extractMessageVisibleText(message: unknown): string {
  if (!isRecord(message)) return "";
  if (message.role !== "user" && message.role !== "assistant") return "";
  if (typeof message.customType === "string") return "";
  const content = message.content;
  let raw = "";
  if (typeof content === "string") {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    raw = parts.join("\n");
  }
  return raw ? stripSkillBlocksAndNoise(raw) : "";
}

/**
 * Extracts handle-like identifiers from Pi's compaction input (active prior summary
 * excluding `## Active Work` and `### Done`, optional prior carried-over hard facts,
 * messagesToSummarize, and turnPrefixMessages), oldest-first with latest mentions winning.
 */
export function extractIdentifiersFromCompactionInput(input: {
  readonly messagesToSummarize: readonly unknown[];
  readonly turnPrefixMessages: readonly unknown[];
  readonly previousSummary?: string;
  readonly priorHardFacts?: readonly string[];
}): ExtractedIdentifier[] {
  const chunks: string[] = [];
  if (input.priorHardFacts && input.priorHardFacts.length > 0) {
    chunks.push(input.priorHardFacts.join("\n"));
  }
  if (typeof input.previousSummary === "string" && input.previousSummary.trim()) {
    // Strip `## Active Work` BEFORE `<preserved_user_messages>` so `<preserved_user_messages>`
    // terminates `## Active Work` cleanly even if the summary body starts with bullets.
    const withoutArchives = stripArchiveBlocks(input.previousSummary);
    const bodyWithoutActiveWork = stripActiveWorkSection(withoutArchives);
    const withoutPreserved = stripPreservedUserMessagesBlocks(bodyWithoutActiveWork);
    const withoutFileTags = stripFileOpTagBlocks(withoutPreserved);
    chunks.push(stripDoneSubsections(withoutFileTags));
  }
  for (const msg of input.messagesToSummarize) {
    const txt = extractMessageVisibleText(msg);
    if (txt) chunks.push(txt);
  }
  for (const msg of input.turnPrefixMessages) {
    const txt = extractMessageVisibleText(msg);
    if (txt) chunks.push(txt);
  }
  return extractIdentifiersFromText(chunks.join("\n"));
}

function neutralizeChecklistTag(text: string): string {
  return text.replace(/<\/?identifiers\b[^>]*>/gi, "[identifiers]");
}

/**
 * Builds a bounded `<identifiers>` checklist prompt block appended to compaction
 * customInstructions so the summarizer retains active handles verbatim.
 */
export function buildIdentifierChecklistPrompt(identifiers: readonly ExtractedIdentifier[]): string {
  if (identifiers.length === 0) return "";
  const header =
    "Preserve verbatim every identifier below that still belongs to open, in-progress, or pending work (exact paths, branches, hashes, IDs, URLs):\n<identifiers>\n";
  const footer = "\n</identifiers>";
  const budget = Math.max(0, MAX_IDENTIFIER_CHECKLIST_CHARS - header.length - footer.length);

  // Fit newest identifiers first when truncating to budget, then restore chronological order.
  const selectedReversed: string[] = [];
  let used = 0;
  for (let i = identifiers.length - 1; i >= 0; i -= 1) {
    const item = identifiers[i]!;
    const safeLine = neutralizeChecklistTag(item.line);
    const entry = `- \`${item.value}\` — ${safeLine}`;
    const addLen = entry.length + (selectedReversed.length > 0 ? 1 : 0);
    if (used + addLen > budget) break;
    selectedReversed.push(entry);
    used += addLen;
  }
  if (selectedReversed.length === 0) return "";
  return `${header}${selectedReversed.reverse().join("\n")}${footer}`;
}
