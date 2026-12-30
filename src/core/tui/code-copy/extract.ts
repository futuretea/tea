import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type ImageBarMeta, normalizeSupportedImageMime, sanitizeImageLabel } from "./image-io.js";

export const CODEBLOCK_COPY_ENTRY_TYPE = "tea-codeblock-copy";

export interface ExtractedCodeBlock {
  readonly index: number;
  readonly lang: string;
  readonly code: string;
  readonly lineCount: number;
  readonly previewLine: string;
}

export interface SessionCodeBlockItem extends ExtractedCodeBlock {
  readonly messageIndex: number;
  readonly messageId?: string;
  readonly timestamp?: number;
}

export interface CodeBlockCopyEntryData {
  readonly count: number;
  readonly langs: readonly string[];
  readonly lineCounts: readonly number[];
  readonly imageCount?: number;
  readonly imageLabels?: readonly string[];
  readonly imageMimes?: readonly string[];
  readonly messageId?: string;
  readonly longReply?: boolean;
  readonly replyLines?: number;
  readonly copyReply?: boolean;
}

const MAX_LANG_LEN = 16;
const MAX_PREVIEW_LEN = 80;
const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

function normalizeLangTag(info: string): string {
  const cleanAll = sanitizeTerminalInlineText(info);
  const firstToken = cleanAll.split(/\s+/)[0] ?? "";
  if (!firstToken) return "";
  return firstToken.length > MAX_LANG_LEN ? firstToken.slice(0, MAX_LANG_LEN) : firstToken;
}

function buildPreviewLine(code: string): string {
  for (const line of code.split("\n")) {
    const clean = sanitizeTerminalInlineText(line);
    if (clean) {
      return clean.length > MAX_PREVIEW_LEN ? `${clean.slice(0, MAX_PREVIEW_LEN - 1)}…` : clean;
    }
  }
  return "";
}

function isClosingFence(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const trimmedStart = line.replace(/^ {0,3}/, "");
  if (!trimmedStart.startsWith(fenceChar)) return false;
  let count = 0;
  while (count < trimmedStart.length && trimmedStart[count] === fenceChar) count += 1;
  if (count < fenceLen) return false;
  return trimmedStart.slice(count).trim().length === 0;
}

function pushBlock(out: ExtractedCodeBlock[], lang: string, bodyLines: readonly string[]): void {
  const code = bodyLines.join("\n").replace(/\n$/, "");
  if (!code.trim()) return;
  const lineCount = code.split("\n").length;
  out.push({
    index: out.length,
    lang,
    code,
    lineCount,
    previewLine: buildPreviewLine(code),
  });
}

/**
 * Extracts non-empty CommonMark fenced code blocks (backtick or tilde, respecting
 * nested fences of greater length) from assistant Markdown text.
 */
export function extractFencedCodeBlocks(markdown: string): ExtractedCodeBlock[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ExtractedCodeBlock[] = [];
  let inFence = false;
  let fenceChar: "`" | "~" = "`";
  let fenceLen = 3;
  let fenceIndent = 0;
  let lang = "";
  let body: string[] = [];

  for (const line of lines) {
    if (!inFence) {
      const open = FENCE_OPEN_RE.exec(line);
      if (!open) continue;
      const indent = open[1] ?? "";
      const marker = open[2]!;
      const info = open[3] ?? "";
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (marker[0] === "`" && info.includes("`")) continue;
      inFence = true;
      fenceChar = marker[0] as "`" | "~";
      fenceLen = marker.length;
      fenceIndent = indent.length;
      lang = normalizeLangTag(info);
      body = [];
      continue;
    }
    if (isClosingFence(line, fenceChar, fenceLen)) {
      pushBlock(blocks, lang, body);
      inFence = false;
      body = [];
      continue;
    }
    let strip = 0;
    while (strip < fenceIndent && strip < line.length && line[strip] === " ") strip += 1;
    body.push(strip > 0 ? line.slice(strip) : line);
  }
  if (inFence) pushBlock(blocks, lang, body);
  return blocks;
}

/**
 * Extracts only visible assistant `text` blocks (excluding `thinking` and tool calls).
 */
export function extractAssistantMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; text?: unknown };
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text);
    }
  }
  return parts.join("\n\n");
}

export function hasAssistantToolCalls(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "toolCall");
}

function parsePositiveInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

function parseNonEmptyTrimmed(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export function buildCodeBlockCopyEntryData(
  blocks: readonly ExtractedCodeBlock[],
  messageId?: string,
  options?: {
    readonly longReply?: boolean;
    readonly replyLines?: number;
    readonly copyReply?: boolean;
    readonly images?: readonly ImageBarMeta[];
  },
): CodeBlockCopyEntryData {
  const longReply = options?.longReply === true;
  const copyReply = options?.copyReply === true;
  const replyLines = parsePositiveInt(options?.replyLines);
  const images = options?.images ?? [];
  return {
    count: blocks.length,
    langs: blocks.map((b) => b.lang),
    lineCounts: blocks.map((b) => b.lineCount),
    ...(images.length > 0
      ? {
          imageCount: images.length,
          imageLabels: images.map((img) => sanitizeImageLabel(img.label)),
          imageMimes: images.map((img) => normalizeSupportedImageMime(img.mimeType) ?? "image/png"),
        }
      : {}),
    ...(messageId ? { messageId } : {}),
    ...(longReply ? { longReply: true } : {}),
    ...(longReply && replyLines !== undefined ? { replyLines } : {}),
    ...(copyReply ? { copyReply: true } : {}),
  };
}

function parseLangList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map((item) => (typeof item === "string" ? normalizeLangTag(item) : "")) : [];
}

function parseLineCounts(raw: unknown): number[] {
  return Array.isArray(raw) ? raw.map((item) => parsePositiveInt(item) ?? 1) : [];
}

function parseImageLabels(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map((item) => (typeof item === "string" ? sanitizeImageLabel(item) : "img")) : [];
}

function parseImageMimes(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map((item) => normalizeSupportedImageMime(item) ?? "image/png") : [];
}

function parseImageMetaFields(rec: { imageCount?: unknown; imageLabels?: unknown; imageMimes?: unknown }): {
  readonly imageCount?: number;
  readonly imageLabels?: readonly string[];
  readonly imageMimes?: readonly string[];
} {
  const imageCount =
    typeof rec.imageCount === "number" && Number.isInteger(rec.imageCount) && rec.imageCount > 0 ? rec.imageCount : 0;
  if (imageCount === 0) return {};
  return {
    imageCount,
    imageLabels: parseImageLabels(rec.imageLabels),
    imageMimes: parseImageMimes(rec.imageMimes),
  };
}

function parseReplyMetaFields(rec: { messageId?: unknown; longReply?: unknown; replyLines?: unknown; copyReply?: unknown }) {
  const longReply = rec.longReply === true;
  const copyReply = rec.copyReply === true;
  const messageId = parseNonEmptyTrimmed(rec.messageId);
  const replyLines = longReply ? parsePositiveInt(rec.replyLines) : undefined;
  return {
    ...(messageId ? { messageId } : {}),
    ...(longReply ? { longReply: true } : {}),
    ...(replyLines !== undefined ? { replyLines } : {}),
    ...(copyReply ? { copyReply: true } : {}),
  };
}

export function parseCodeBlockCopyEntryData(raw: unknown): CodeBlockCopyEntryData | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as {
    count?: unknown;
    langs?: unknown;
    lineCounts?: unknown;
    imageCount?: unknown;
    imageLabels?: unknown;
    imageMimes?: unknown;
    messageId?: unknown;
    longReply?: unknown;
    replyLines?: unknown;
    copyReply?: unknown;
  };
  if (typeof rec.count !== "number" || !Number.isInteger(rec.count) || rec.count < 0) return undefined;
  const imageFields = parseImageMetaFields(rec);
  const replyFields = parseReplyMetaFields(rec);
  if (rec.count === 0 && !imageFields.imageCount && !replyFields.longReply && !replyFields.copyReply) return undefined;
  return {
    count: rec.count,
    langs: parseLangList(rec.langs),
    lineCounts: parseLineCounts(rec.lineCounts),
    ...imageFields,
    ...replyFields,
  };
}

interface BranchEntryLike {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly timestamp?: unknown;
  readonly message?: { readonly role?: unknown; readonly content?: unknown };
}

function readTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Resolves the owning assistant message text for a `tea-codeblock-copy` entry—preferring
 * exact `messageId` lookup, falling back to walking backwards from `entryId`.
 */
export function extractAssistantTextForCopyEntry(
  branchEntries: ReadonlyArray<unknown>,
  entryId: string | undefined,
  messageId?: string,
): string {
  if (branchEntries.length === 0) return "";
  if (messageId) {
    for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
      const item = branchEntries[i] as BranchEntryLike | undefined;
      if (item?.id === messageId && item.type === "message" && item.message?.role === "assistant") {
        return extractAssistantMessageText(item.message.content);
      }
    }
  }
  if (!entryId) return "";
  let entryIdx = -1;
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const item = branchEntries[i] as BranchEntryLike | undefined;
    if (item?.id === entryId) {
      entryIdx = i;
      break;
    }
  }
  if (entryIdx <= 0) return "";
  for (let i = entryIdx - 1; i >= 0; i -= 1) {
    const item = branchEntries[i] as BranchEntryLike | undefined;
    if (item?.type !== "message") continue;
    if (item.message?.role === "assistant") {
      return extractAssistantMessageText(item.message.content);
    }
    if (item.message?.role === "user") break;
  }
  return "";
}

/**
 * Resolves the owning assistant message for a `tea-codeblock-copy` entry—preferring
 * exact `messageId` lookup, falling back to walking backwards from `entryId`—and
 * extracts its fenced code blocks.
 */
export function extractBlocksForCopyEntry(
  branchEntries: ReadonlyArray<unknown>,
  entryId: string | undefined,
  messageId?: string,
): ExtractedCodeBlock[] {
  const text = extractAssistantTextForCopyEntry(branchEntries, entryId, messageId);
  return text ? extractFencedCodeBlocks(text) : [];
}

/**
 * Collects fenced code blocks from recent assistant messages on the current branch,
 * ordered newest-assistant-message first (and block #1..#N within each message).
 */
export function collectSessionCodeBlocks(
  branchEntries: ReadonlyArray<unknown>,
  maxAssistantMessages = 20,
): SessionCodeBlockItem[] {
  const out: SessionCodeBlockItem[] = [];
  let messageCount = 0;
  for (let i = branchEntries.length - 1; i >= 0 && messageCount < maxAssistantMessages; i -= 1) {
    const item = branchEntries[i] as BranchEntryLike | undefined;
    if (item?.type !== "message" || item.message?.role !== "assistant") continue;
    const text = extractAssistantMessageText(item.message.content);
    const blocks = extractFencedCodeBlocks(text);
    if (blocks.length === 0) continue;
    const messageIndex = messageCount;
    const messageId = typeof item.id === "string" ? item.id : undefined;
    const timestamp = readTimestamp(item.timestamp);
    for (const block of blocks) {
      out.push({
        ...block,
        messageIndex,
        ...(messageId ? { messageId } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
      });
    }
    messageCount += 1;
  }
  return out;
}
