/**
 * Last-line outbound message sanitizer for Pi `context` hooks.
 *
 * Prevents two permanent HTTP-400 thread-wedging failure modes without altering valid turns:
 * 1. Corrupted inline base64 image payloads (from redaction, truncation, MCP/browser tools,
 *    or damaged session history) degrade to an explanatory text block.
 * 2. Historical assistant `toolCall` blocks whose `arguments` are missing or not a plain
 *    JSON object (e.g. from interrupted streams or malformed entries) are repaired to `{}`
 *    (or parsed when `arguments` is a JSON-encoded object string).
 *
 * Strictly copy-on-write: clean threads return the exact original `messages` array reference.
 */

export const CORRUPTED_IMAGE_PLACEHOLDER =
  "[attachment unavailable: the stored image payload is not valid base64 and was dropped so the request could be sent; re-run the tool to view it]";

export interface OutboundSanitizeResult<T> {
  readonly messages: T[];
  readonly droppedImages: number;
  readonly repairedToolCalls: number;
  readonly droppedOrphanToolResults: number;
  readonly droppedDuplicateToolResults: number;
  readonly droppedVacuousMessages: number;
  readonly coordinates: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const BASE64_CHAR_TABLE = (() => {
  // 0 = invalid, 1 = base64 data char, 2 = line-break whitespace (\r, \n), 3 = padding '='
  const table = new Uint8Array(128);
  for (let c = 65; c <= 90; c += 1) table[c] = 1; // A-Z
  for (let c = 97; c <= 122; c += 1) table[c] = 1; // a-z
  for (let c = 48; c <= 57; c += 1) table[c] = 1; // 0-9
  table[43] = 1; // '+'
  table[47] = 1; // '/'
  table[10] = 2; // '\n'
  table[13] = 2; // '\r'
  table[61] = 3; // '='
  return table;
})();

/**
 * Single-pass, zero-allocation base64 validator allowing RFC 2045 `\r`/`\n` line wrapping.
 * Rejects empty/whitespace-only payloads, spaces/tabs (which would pass plain-English error
 * strings like "not found"), non-base64 characters (redaction markers, raw bytes, `data:` URI
 * prefixes), misplaced `=` padding, and non-4-byte-aligned / truncated payloads.
 */
export function isCleanBase64(value: string): boolean {
  let dataChars = 0;
  let padChars = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const kind = code < 128 ? BASE64_CHAR_TABLE[code] : 0;
    if (kind === 2) continue;
    if (kind === 1) {
      if (padChars > 0) return false;
      dataChars += 1;
      continue;
    }
    if (kind === 3) {
      padChars += 1;
      if (padChars > 2) return false;
      continue;
    }
    return false;
  }
  const totalNonWs = dataChars + padChars;
  return dataChars > 0 && totalNonWs % 4 === 0;
}

/**
 * Return a repaired plain object when a toolCall's `arguments` is invalid, or `null` when
 * the existing value is already a plain object and needs no change.
 */
export function repairToolCallArguments(raw: unknown): Record<string, unknown> | null {
  if (isPlainObject(raw)) return null;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

interface MessageLike {
  role?: unknown;
  content?: unknown;
  toolCallId?: unknown;
}

interface ContentBlockLike {
  type?: unknown;
  id?: unknown;
  text?: unknown;
  data?: unknown;
  arguments?: unknown;
}

function collectAssistantToolCallIds(content: readonly unknown[], target: Set<string>): void {
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== "object") continue;
    const block = rawBlock as ContentBlockLike;
    if (block.type === "toolCall" && typeof block.id === "string" && block.id.length > 0) {
      target.add(block.id);
    }
  }
}

function isVacuousConversationMessage(role: unknown, content: unknown): boolean {
  if (role !== "user" && role !== "assistant") return false;
  if (typeof content === "string") return content.trim().length === 0;
  if (!Array.isArray(content)) return false;
  if (content.length === 0) return true;
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== "object") continue;
    const block = rawBlock as ContentBlockLike;
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.trim().length > 0) return false;
      continue;
    }
    // Preserve thinking/redacted_thinking/toolCall/image/other structured blocks.
    return false;
  }
  return true;
}

function sanitizeMessageContent(
  role: unknown,
  content: readonly unknown[],
  msgIndex: number,
  coordinates: string[],
): { content: unknown[]; droppedImages: number; repairedToolCalls: number } | null {
  let nextContent: unknown[] | null = null;
  let droppedImages = 0;
  let repairedToolCalls = 0;

  for (let blockIdx = 0; blockIdx < content.length; blockIdx += 1) {
    const rawBlock = content[blockIdx];
    if (!rawBlock || typeof rawBlock !== "object") continue;
    const block = rawBlock as ContentBlockLike;

    if (role === "assistant" && block.type === "toolCall") {
      const repaired = repairToolCallArguments(block.arguments);
      if (repaired === null) continue;
      if (!nextContent) nextContent = content.slice();
      nextContent[blockIdx] = { ...(rawBlock as Record<string, unknown>), arguments: repaired };
      repairedToolCalls += 1;
      coordinates.push(`messages.${msgIndex}.content.${blockIdx}.toolCall.arguments`);
      continue;
    }

    if (role !== "assistant" && block.type === "image") {
      if (typeof block.data === "string" && isCleanBase64(block.data)) continue;
      if (!nextContent) nextContent = content.slice();
      nextContent[blockIdx] = { type: "text", text: CORRUPTED_IMAGE_PLACEHOLDER };
      droppedImages += 1;
      coordinates.push(`messages.${msgIndex}.content.${blockIdx}.image.data`);
    }
  }

  return nextContent ? { content: nextContent, droppedImages, repairedToolCalls } : null;
}

interface SanitizeCounters {
  droppedImages: number;
  repairedToolCalls: number;
  droppedOrphanToolResults: number;
  droppedDuplicateToolResults: number;
  droppedVacuousMessages: number;
}

const EXCHANGE_BOUNDARY_ROLES = new Set(["user", "assistant", "compactionSummary", "branchSummary"]);

interface OutboundSanitizeState {
  sawExchangeBoundary: boolean;
  readonly pendingToolCallIds: Set<string>;
  readonly answeredInRound: Set<string>;
  readonly counters: SanitizeCounters;
  readonly coordinates: string[];
}

function shouldDropToolResultMessage(msg: MessageLike, idx: number, state: OutboundSanitizeState): boolean {
  const id = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
  if (!id) return false;
  if (state.answeredInRound.has(id)) {
    state.counters.droppedDuplicateToolResults += 1;
    state.coordinates.push(`messages.${idx}.toolResult.duplicate`);
    return true;
  }
  if (state.sawExchangeBoundary && !state.pendingToolCallIds.has(id)) {
    state.counters.droppedOrphanToolResults += 1;
    state.coordinates.push(`messages.${idx}.toolResult.orphan`);
    return true;
  }
  state.pendingToolCallIds.delete(id);
  state.answeredInRound.add(id);
  return false;
}

function shouldDropOutboundMessage(msg: MessageLike, idx: number, state: OutboundSanitizeState): boolean {
  if (msg.role === "toolResult") return shouldDropToolResultMessage(msg, idx, state);
  if (typeof msg.role !== "string" || !EXCHANGE_BOUNDARY_ROLES.has(msg.role)) return false;
  if ((msg.role === "user" || msg.role === "assistant") && isVacuousConversationMessage(msg.role, msg.content)) {
    state.counters.droppedVacuousMessages += 1;
    state.coordinates.push(`messages.${idx}.${msg.role}.vacuous`);
    return true;
  }
  state.sawExchangeBoundary = true;
  state.pendingToolCallIds.clear();
  state.answeredInRound.clear();
  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    collectAssistantToolCallIds(msg.content, state.pendingToolCallIds);
  }
  return false;
}

export function sanitizeOutboundContextMessages<T>(messages: readonly T[]): OutboundSanitizeResult<T> {
  const copyHolder: { nextMessages: T[] | null } = { nextMessages: null };
  const counters: SanitizeCounters = {
    droppedImages: 0,
    repairedToolCalls: 0,
    droppedOrphanToolResults: 0,
    droppedDuplicateToolResults: 0,
    droppedVacuousMessages: 0,
  };
  const coordinates: string[] = [];
  const track = {
    sawExchangeBoundary: false,
    pendingToolCallIds: new Set<string>(),
    answeredInRound: new Set<string>(),
    counters,
    coordinates,
  };
  const ensureCopyUpTo = (index: number): T[] => {
    if (!copyHolder.nextMessages) copyHolder.nextMessages = messages.slice(0, index);
    return copyHolder.nextMessages;
  };

  for (let i = 0; i < messages.length; i += 1) {
    const rawMsg = messages[i];
    if (!rawMsg || typeof rawMsg !== "object") {
      if (copyHolder.nextMessages) copyHolder.nextMessages.push(rawMsg as T);
      continue;
    }
    const msg = rawMsg as MessageLike;
    if (shouldDropOutboundMessage(msg, i, track)) {
      ensureCopyUpTo(i);
      continue;
    }
    if (Array.isArray(msg.content)) {
      const updated = sanitizeMessageContent(msg.role, msg.content, i, coordinates);
      if (updated) {
        ensureCopyUpTo(i).push({ ...(rawMsg as Record<string, unknown>), content: updated.content } as T);
        counters.droppedImages += updated.droppedImages;
        counters.repairedToolCalls += updated.repairedToolCalls;
        continue;
      }
    }
    if (copyHolder.nextMessages) copyHolder.nextMessages.push(rawMsg as T);
  }

  return {
    messages: copyHolder.nextMessages ?? (messages as T[]),
    ...counters,
    coordinates,
  };
}

export function sanitizeOutboundContextEvent<T>(event: { messages: readonly T[] }): { messages: T[] } | undefined {
  const sanitized = sanitizeOutboundContextMessages(event.messages);
  const changed =
    sanitized.droppedImages > 0 ||
    sanitized.repairedToolCalls > 0 ||
    sanitized.droppedOrphanToolResults > 0 ||
    sanitized.droppedDuplicateToolResults > 0 ||
    sanitized.droppedVacuousMessages > 0;
  return changed ? { messages: sanitized.messages } : undefined;
}
