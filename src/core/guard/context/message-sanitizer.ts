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
}

interface ContentBlockLike {
  type?: unknown;
  data?: unknown;
  arguments?: unknown;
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

export function sanitizeOutboundContextMessages<T>(messages: readonly T[]): OutboundSanitizeResult<T> {
  let nextMessages: T[] | null = null;
  let droppedImages = 0;
  let repairedToolCalls = 0;
  const coordinates: string[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const rawMsg = messages[i];
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const msg = rawMsg as MessageLike;
    if (!Array.isArray(msg.content)) continue;

    const updated = sanitizeMessageContent(msg.role, msg.content, i, coordinates);
    if (!updated) continue;

    if (!nextMessages) nextMessages = messages.slice();
    nextMessages[i] = { ...(rawMsg as Record<string, unknown>), content: updated.content } as T;
    droppedImages += updated.droppedImages;
    repairedToolCalls += updated.repairedToolCalls;
  }

  if (!nextMessages) {
    return {
      messages: messages as T[],
      droppedImages: 0,
      repairedToolCalls: 0,
      coordinates,
    };
  }
  return { messages: nextMessages, droppedImages, repairedToolCalls, coordinates };
}

export function sanitizeOutboundContextEvent<T>(event: { messages: readonly T[] }): { messages: T[] } | undefined {
  const sanitized = sanitizeOutboundContextMessages(event.messages);
  return sanitized.droppedImages > 0 || sanitized.repairedToolCalls > 0 ? { messages: sanitized.messages } : undefined;
}
