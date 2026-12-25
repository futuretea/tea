import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

export const COMPACTION_CACHE_WATERMARK_ENTRY_TYPE = "tea-compaction-cache-watermark";

/** Tool outputs shorter than this stay verbatim; a placeholder would save negligible tokens. */
export const TOOL_CLEAR_MIN_CHARS = 600;
/** Always keep the newest N tool results intact regardless of size. */
export const TOOL_CLEAR_KEEP_LAST_RESULTS = 3;
/** Minimum estimated token savings required before advancing the watermark (protects prompt cache). */
export const TOOL_CLEAR_MIN_SAVED_TOKENS = 8_000;
/** Upper bound on newest tool-result tokens kept verbatim. */
export const TOOL_CLEAR_MAX_PROTECT_TOKENS = 40_000;

const CLEARED_NOTE_PREFIX = "[Output cleared at compaction to save context:";
const PLACEHOLDER_OVERHEAD_TOKENS = 60;
const IMAGE_FALLBACK_TOKENS = 1_200;

export interface CompactionCacheWatermarkData {
  readonly watermarkToolCallId: string;
  readonly compactionEntryId?: string;
  readonly clearedCount: number;
  readonly savedTokens: number;
}

export interface ToolOutputClearingPlan {
  readonly watermarkToolCallId: string;
  readonly clearedCount: number;
  readonly savedTokens: number;
}

export interface ClearableToolResultInfo {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly chars: number;
  readonly tokens: number;
}

interface ToolResultScanEntry {
  readonly toolCallId: string;
  readonly tokens: number;
  /** Non-null only when this toolResult is eligible to be replaced by a placeholder. */
  readonly clearable: ClearableToolResultInfo | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Computes how many tokens of the newest tool outputs stay verbatim after compaction.
 * Returns Infinity when contextWindow is unknown/invalid so clearing never runs blindly.
 */
export function computeToolOutputProtectTokens(contextWindow: number | undefined): number {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(1, Math.min(TOOL_CLEAR_MAX_PROTECT_TOKENS, Math.floor(contextWindow * 0.25)));
}

export function formatClearedToolOutputNote(chars: number, toolName: string, toolCallId: string): string {
  const safeName = sanitizeTerminalInlineText(toolName || "tool") || "tool";
  const safeId = sanitizeTerminalInlineText(toolCallId) || "unknown";
  return `${CLEARED_NOTE_PREFIX} ${chars} chars from ${safeName} (${safeId}). Original output remains in session history; re-run the tool if you need the full output again.]`;
}

function inspectToolResultContent(content: unknown): {
  textOnly: boolean;
  textChars: number;
  alreadyCleared: boolean;
  estimatedTokens: number;
} {
  if (typeof content === "string") {
    return {
      textOnly: true,
      textChars: content.length,
      alreadyCleared: content.trimStart().startsWith(CLEARED_NOTE_PREFIX),
      estimatedTokens: Math.ceil(content.length / 4),
    };
  }
  if (!Array.isArray(content)) {
    return { textOnly: false, textChars: 0, alreadyCleared: false, estimatedTokens: 0 };
  }
  let textOnly = content.length > 0;
  let textChars = 0;
  let mediaTokens = 0;
  let firstText: string | undefined;
  for (const part of content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") {
      textOnly = false;
      mediaTokens += IMAGE_FALLBACK_TOKENS;
      continue;
    }
    if (firstText === undefined) firstText = part.text;
    textChars += part.text.length;
  }
  const alreadyCleared =
    textOnly && content.length === 1 && typeof firstText === "string" && firstText.trimStart().startsWith(CLEARED_NOTE_PREFIX);
  return {
    textOnly,
    textChars,
    alreadyCleared,
    estimatedTokens: Math.ceil(textChars / 4) + mediaTokens,
  };
}

/**
 * Inspects a single message and returns its clearable metadata when it is a text-only
 * `toolResult` large enough to clear (>= 600 chars) and not already cleared.
 */
export function isClearableToolResultMessage(message: unknown): ClearableToolResultInfo | null {
  if (!isRecord(message) || message.role !== "toolResult") return null;
  const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId.trim() : "";
  if (!toolCallId) return null;
  const inspected = inspectToolResultContent(message.content);
  if (!inspected.textOnly || inspected.alreadyCleared || inspected.textChars < TOOL_CLEAR_MIN_CHARS) {
    return null;
  }
  const toolName = typeof message.toolName === "string" && message.toolName.trim() ? message.toolName.trim() : "tool";
  return {
    toolCallId,
    toolName,
    chars: inspected.textChars,
    tokens: inspected.estimatedTokens,
  };
}

function scanToolResultEntries(messages: readonly unknown[]): ToolResultScanEntry[] {
  const entries: ToolResultScanEntry[] = [];
  for (const msg of messages) {
    if (!isRecord(msg) || msg.role !== "toolResult") continue;
    const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
    if (!toolCallId) continue;
    const inspected = inspectToolResultContent(msg.content);
    const clearable =
      inspected.textOnly && !inspected.alreadyCleared && inspected.textChars >= TOOL_CLEAR_MIN_CHARS
        ? {
            toolCallId,
            toolName: typeof msg.toolName === "string" && msg.toolName.trim() ? msg.toolName.trim() : "tool",
            chars: inspected.textChars,
            tokens: inspected.estimatedTokens,
          }
        : null;
    entries.push({ toolCallId, tokens: inspected.estimatedTokens, clearable });
  }
  return entries;
}

/**
 * Plans a monotonic tool-output clearing watermark over the post-compaction kept tail.
 * Returns null when clearing would save fewer than TOOL_CLEAR_MIN_SAVED_TOKENS tokens.
 */
export function planMonotonicToolOutputClearing(
  keptMessages: readonly unknown[],
  contextWindow: number | undefined,
): ToolOutputClearingPlan | null {
  const protectTokens = computeToolOutputProtectTokens(contextWindow);
  if (!Number.isFinite(protectTokens)) return null;

  const entries = scanToolResultEntries(keptMessages);
  if (entries.length <= TOOL_CLEAR_KEEP_LAST_RESULTS) return null;

  let keptCount = 0;
  let keptTokens = 0;
  let boundary = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (keptCount < TOOL_CLEAR_KEEP_LAST_RESULTS || keptTokens + entry.tokens <= protectTokens) {
      keptCount += 1;
      keptTokens += entry.tokens;
      continue;
    }
    boundary = i;
    break;
  }
  if (boundary < 0) return null;

  let watermarkToolCallId: string | undefined;
  let clearedCount = 0;
  let savedTokens = 0;
  for (let i = boundary; i >= 0; i -= 1) {
    const clearable = entries[i]!.clearable;
    if (!clearable) continue;
    watermarkToolCallId ??= clearable.toolCallId;
    clearedCount += 1;
    savedTokens += Math.max(0, clearable.tokens - PLACEHOLDER_OVERHEAD_TOKENS);
  }

  if (!watermarkToolCallId || savedTokens < TOOL_CLEAR_MIN_SAVED_TOKENS) {
    return null;
  }
  return { watermarkToolCallId, clearedCount, savedTokens };
}

function hasToolResultWithId(messages: readonly unknown[], toolCallId: string): boolean {
  for (const msg of messages) {
    if (isRecord(msg) && msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId.trim() === toolCallId) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministically replaces every clearable text-only `toolResult` up through
 * `watermarkToolCallId` (inclusive) with a fixed one-line placeholder.
 * No-ops without copying when the watermark is absent from `messages`.
 */
export function applyMonotonicToolOutputClearing<T>(
  messages: readonly T[],
  watermarkToolCallId: string | undefined,
): { readonly messages: T[]; readonly clearedCount: number } {
  const targetId = watermarkToolCallId?.trim();
  if (!targetId || messages.length === 0 || !hasToolResultWithId(messages, targetId)) {
    return { messages: messages as T[], clearedCount: 0 };
  }

  let reachedWatermark = false;
  let clearedCount = 0;
  const next = messages.map((msg) => {
    if (reachedWatermark) return msg;
    if (!isRecord(msg) || msg.role !== "toolResult") return msg;
    const rawId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
    if (rawId === targetId) reachedWatermark = true;
    const clearable = isClearableToolResultMessage(msg);
    if (!clearable) return msg;
    clearedCount += 1;
    const note = formatClearedToolOutputNote(clearable.chars, clearable.toolName, clearable.toolCallId);
    const replacementContent = typeof msg.content === "string" ? note : [{ type: "text", text: note }];
    return { ...msg, content: replacementContent } as T;
  });

  return clearedCount > 0
    ? { messages: next, clearedCount }
    : { messages: messages as T[], clearedCount: 0 };
}

function extractWatermarkFromEntry(raw: unknown): string | undefined {
  if (!isRecord(raw) || raw.type !== "custom" || raw.customType !== COMPACTION_CACHE_WATERMARK_ENTRY_TYPE) {
    return undefined;
  }
  const data = raw.data;
  if (!isRecord(data) || typeof data.watermarkToolCallId !== "string") return undefined;
  const trimmed = data.watermarkToolCallId.trim();
  return trimmed || undefined;
}

/**
 * Reads the newest valid `tea-compaction-cache-watermark` entry along an already-sliced branch array.
 */
export function readLatestCompactionWatermark(entries: readonly unknown[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const found = extractWatermarkFromEntry(entries[i]);
    if (found) return found;
  }
  return undefined;
}

/**
 * Reads the newest valid `tea-compaction-cache-watermark` along the active branch ending at `leafId`
 * from a full session entry tree (preventing inactive sibling branches from leaking or shadowing watermarks).
 */
export function readLatestCompactionWatermarkForBranch(
  entries: readonly unknown[],
  leafId: string | null | undefined,
): string | undefined {
  if (leafId === undefined) return readLatestCompactionWatermark(entries);
  if (leafId === null || !leafId.trim()) return undefined;

  const byId = new Map<string, Record<string, unknown>>();
  for (const raw of entries) {
    if (isRecord(raw) && typeof raw.id === "string" && raw.id.length > 0) {
      byId.set(raw.id, raw);
    }
  }

  let cursor: string | null = leafId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) break;
    const found = extractWatermarkFromEntry(entry);
    if (found) return found;
    cursor = typeof entry.parentId === "string" && entry.parentId.length > 0 ? entry.parentId : null;
  }
  return undefined;
}
