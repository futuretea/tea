/**
 * Recursive secret redaction for `tool_result.structuredContent` plus optional
 * safety-net output capping for uncapped custom/codemode tools (with completeness
 * flag flipping so outer truncation never leaves stale `complete: true` receipts).
 */

import { isCleanBase64 } from "../context/message-sanitizer.js";
import { truncateHeadTail } from "../output-truncation.js";
import { redactHighConfidenceSecrets } from "../secret-redact.js";

const MAX_REDACT_DEPTH = 16;
const STRICT_BINARY_BLOB_KEYS = new Set(["base64", "image", "rawBytes"]);
const SELF_BOUNDED_TOOL_NAMES = new Set(["bash", "powershell", "read", "edit", "write"]);
const COMPLETENESS_TRUE_KEYS = new Set(["complete", "isComplete", "stdoutComplete", "stderrComplete", "fullOutput"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function looksLikeBase64Payload(key: string, value: string): boolean {
  if (value.length < 256 || !STRICT_BINARY_BLOB_KEYS.has(key)) return false;
  return isCleanBase64(value);
}

function isInlineImageObject(value: Record<string, unknown>): boolean {
  return (
    typeof value.mimeType === "string" &&
    value.mimeType.startsWith("image/") &&
    typeof value.data === "string" &&
    isCleanBase64(value.data)
  );
}

function redactObjectRecursive(value: Record<string, unknown>, depth: number): { changed: boolean; value: unknown } {
  if (isInlineImageObject(value)) return { changed: false, value };
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const res = redactRecursive(v, depth + 1, k);
    if (res.changed) changed = true;
    setOwnProperty(next, k, res.value);
  }
  return changed ? { changed: true, value: next } : { changed: false, value };
}

function redactRecursive(value: unknown, depth: number, keyHint?: string): { changed: boolean; value: unknown } {
  if (depth > MAX_REDACT_DEPTH || value === null || value === undefined) return { changed: false, value };
  if (typeof value === "string") {
    if (keyHint && looksLikeBase64Payload(keyHint, value)) return { changed: false, value };
    const redacted = redactHighConfidenceSecrets(value);
    return redacted.matchedRuleIds.length === 0 ? { changed: false, value } : { changed: true, value: redacted.text };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = redactRecursive(item, depth + 1);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { changed: true, value: next } : { changed: false, value };
  }
  return isPlainObject(value) ? redactObjectRecursive(value, depth) : { changed: false, value };
}

export function redactStructuredContent(value: unknown): { changed: boolean; value: unknown } {
  return redactRecursive(value, 0);
}

/**
 * Flips completeness boolean receipts (`truncated: false`, `complete: true`, etc.)
 * whenever an outer safety cap truncates a tool result, preventing false verbatim claims.
 */
export function flipCompletenessFlagsOnTruncation(value: unknown, depth = 0): { changed: boolean; value: unknown } {
  if (depth > 4 || !isPlainObject(value)) return { changed: false, value };
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "truncated" && v === false) {
      setOwnProperty(next, k, true);
      changed = true;
    } else if (COMPLETENESS_TRUE_KEYS.has(k) && v === true) {
      setOwnProperty(next, k, false);
      changed = true;
    } else if (isPlainObject(v)) {
      const nested = flipCompletenessFlagsOnTruncation(v, depth + 1);
      setOwnProperty(next, k, nested.value);
      if (nested.changed) changed = true;
    } else {
      setOwnProperty(next, k, v);
    }
  }
  return changed ? { changed: true, value: next } : { changed: false, value };
}

export interface TextPartLike {
  type: string;
  text?: string;
}

export function isEligibleForCustomToolOutputCap(toolName: string): boolean {
  if (!toolName || SELF_BOUNDED_TOOL_NAMES.has(toolName)) return false;
  if (toolName.startsWith("mcp__")) return false;
  return true;
}

function measureTextBytes(content: ReadonlyArray<TextPartLike>): { totalBytes: number; textPartsCount: number } {
  let totalBytes = 0;
  let textPartsCount = 0;
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") {
      totalBytes += Buffer.byteLength(part.text, "utf8");
      textPartsCount += 1;
    }
  }
  return { totalBytes, textPartsCount };
}

function capSingleTextPart(
  part: TextPartLike,
  toolName: string,
  perPartMaxBytes: number,
  capBytes: number,
): { changed: boolean; part: TextPartLike } {
  if (part.type !== "text" || typeof part.text !== "string") return { changed: false, part };
  const byteLen = Buffer.byteLength(part.text, "utf8");
  if (byteLen <= perPartMaxBytes) return { changed: false, part };
  // Convert UTF-8 byte ceiling to UTF-16 code-unit ceiling using observed density so CJK text caps cleanly.
  const bytesPerChar = Math.max(1, byteLen / Math.max(1, part.text.length));
  const maxChars = Math.max(80, Math.floor(perPartMaxBytes / bytesPerChar));
  const safePrefix = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "tool";
  const res = truncateHeadTail(part.text, { maxChars, spillPrefix: `tea-tool-${safePrefix}` });
  if (!res.truncated) return { changed: false, part };
  const notice = res.fullOutputPath
    ? `\n[INCOMPLETE MODEL-VISIBLE OUTPUT: capped at ${capBytes} bytes; inspect full output at ${res.fullOutputPath}]`
    : `\n[INCOMPLETE MODEL-VISIBLE OUTPUT: capped at ${capBytes} bytes]`;
  return { changed: true, part: { ...part, text: `${res.text}${notice}` } };
}

/**
 * Applies an optional safety-net byte ceiling to uncapped custom/codemode tool text blocks.
 * Guarantees the spilled full-output path is never truncated and flips completeness flags.
 */
export function applyCustomToolOutputCap(args: {
  readonly toolName: string;
  readonly content: ReadonlyArray<TextPartLike>;
  readonly structuredContent?: unknown;
  readonly capBytes: number;
}): { changed: boolean; content: ReadonlyArray<TextPartLike>; structuredContent?: unknown } {
  if (args.capBytes <= 0 || !isEligibleForCustomToolOutputCap(args.toolName)) {
    return { changed: false, content: args.content, structuredContent: args.structuredContent };
  }
  const { totalBytes, textPartsCount } = measureTextBytes(args.content);
  if (totalBytes <= args.capBytes) {
    return { changed: false, content: args.content, structuredContent: args.structuredContent };
  }

  let changed = false;
  const perPartMaxChars = Math.max(256, Math.floor(args.capBytes / Math.max(1, textPartsCount)));
  const nextContent = args.content.map((part) => {
    const capped = capSingleTextPart(part, args.toolName, perPartMaxChars, args.capBytes);
    if (capped.changed) changed = true;
    return capped.part;
  });
  if (!changed) {
    return { changed: false, content: args.content, structuredContent: args.structuredContent };
  }
  const flipped =
    args.structuredContent !== undefined ? flipCompletenessFlagsOnTruncation(args.structuredContent).value : undefined;
  return {
    changed: true,
    content: nextContent,
    ...(args.structuredContent !== undefined ? { structuredContent: flipped } : {}),
  };
}
