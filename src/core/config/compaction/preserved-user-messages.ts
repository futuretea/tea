/**
 * Head-Tail verbatim preservation of real compacted user messages anchored as a
 * deterministic `<preserved_user_messages>` block inside compaction summaries.
 * Recomputed from append-only `branchEntries` on every compaction boundary and
 * stripped before feeding `<previous-summary>` into the next compaction LLM.
 */

import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { stripSkillBlocksAndNoise } from "../routing/engine.js";
import { estimateSummaryTokens } from "./budget-trim.js";

export const PRESERVED_USER_MESSAGES_TAG = "preserved_user_messages";
export const MAX_PRESERVED_USER_TOKENS = 2_500;
export const MIN_PRESERVED_USER_TOKENS = 600;
export const PRESERVED_USER_HEAD_TOKENS = 600;
export const MAX_SINGLE_PRESERVED_USER_CHARS = 1_200;
const SINGLE_SHORT_REQUEST_THRESHOLD_CHARS = 300;
const CONTEXT_WINDOW_PRESERVED_USER_RATIO = 0.06;
const MIN_EXPLICIT_USER_BUDGET_TOKENS = 32;

export interface PreservedUserSelection {
  readonly head: readonly string[];
  readonly tail: readonly string[];
  readonly omittedCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function neutralizePreservedTag(text: string): string {
  return text.replace(/<\/?preserved_user_messages\b[^>]*>/gi, "[preserved_user_messages]");
}

function clipSingleUserMessage(raw: string, maxChars = MAX_SINGLE_PRESERVED_USER_CHARS): string {
  const stripped = stripSkillBlocksAndNoise(raw);
  if (!stripped) return "";
  // Always redact full multi-line secrets BEFORE slicing or collapsing (REVIEW.md #10).
  const redacted = redactHighConfidenceSecrets(stripped).text;
  const sanitized = neutralizePreservedTag(sanitizeTerminalInlineText(redacted))
    .replace(/\s+/gu, " ")
    .trim();
  if (!sanitized) return "";
  const cps = Array.from(sanitized);
  if (cps.length <= maxChars) return sanitized;
  const marker = " …[trimmed]… ";
  if (maxChars <= marker.length + 12) {
    return `${cps.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
  }
  const avail = maxChars - marker.length;
  const headLen = Math.max(6, Math.floor(avail * 0.6));
  const tailLen = Math.max(4, avail - headLen);
  return `${cps.slice(0, headLen).join("").trimEnd()}${marker}${cps.slice(cps.length - tailLen).join("").trimStart()}`;
}

function extractEntryUserText(entry: unknown): string {
  if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return "";
  const msg = entry.message;
  if (msg.role !== "user" || typeof msg.customType === "string") return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/**
 * Extracts real user messages from `branchEntries` strictly preceding `firstKeptEntryId`.
 * Strips `<skill>`/`<system-reminder>` noise, redacts high-confidence secrets BEFORE
 * clipping each oversized message, and sanitizes terminal control escapes.
 */
export function extractCompactedRealUserMessages(
  branchEntries: readonly unknown[],
  firstKeptEntryId?: string,
): string[] {
  const out: string[] = [];
  for (const entry of branchEntries) {
    if (firstKeptEntryId && isRecord(entry) && entry.id === firstKeptEntryId) break;
    const raw = extractEntryUserText(entry);
    if (!raw) continue;
    const clipped = clipSingleUserMessage(raw);
    if (clipped) out.push(clipped);
  }
  return out;
}

/**
 * Computes the token budget for `<preserved_user_messages>`, scaling down gracefully
 * on smaller context windows while honoring explicit overrides for tests.
 */
export function computePreservedUserTokenBudget(options?: {
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}): number {
  if (typeof options?.maxTokens === "number" && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
    return Math.max(MIN_EXPLICIT_USER_BUDGET_TOKENS, Math.floor(options.maxTokens));
  }
  if (
    typeof options?.contextWindow === "number" &&
    Number.isFinite(options.contextWindow) &&
    options.contextWindow > 0
  ) {
    const scaled = Math.floor(options.contextWindow * CONTEXT_WINDOW_PRESERVED_USER_RATIO);
    return Math.min(MAX_PRESERVED_USER_TOKENS, Math.max(MIN_PRESERVED_USER_TOKENS, scaled));
  }
  return MAX_PRESERVED_USER_TOKENS;
}

function fitFirstMessageToBudget(msg: string, budgetTokens: number): string {
  const usableBudget = Math.max(12, budgetTokens - 4);
  if (estimateSummaryTokens(msg) <= usableBudget) return msg;
  const cps = Array.from(msg);
  const est = Math.max(1, estimateSummaryTokens(msg));
  let targetChars = Math.max(12, Math.floor(cps.length * (usableBudget / est) * 0.9));

  for (let round = 0; round < 5; round += 1) {
    const candidate = clipSingleUserMessage(msg, targetChars);
    if (estimateSummaryTokens(candidate) <= usableBudget) return candidate;
    targetChars = Math.max(8, Math.floor(targetChars * 0.72));
  }
  return clipSingleUserMessage(msg, targetChars);
}

/**
 * Selects Head-Tail verbatim user messages within `budgetTokens`: pins the earliest
 * user request (fitted within `headBudget` when multiple messages exist so newer
 * tail turns are never starved) and fills remaining budget with the newest compacted
 * user turns in chronological order.
 */
export function selectHeadTailUserMessages(
  messages: readonly string[],
  options?: { readonly contextWindow?: number; readonly maxTokens?: number; readonly headTokens?: number },
): PreservedUserSelection {
  if (messages.length === 0) return { head: [], tail: [], omittedCount: 0 };
  const budget = computePreservedUserTokenBudget(options);
  const headBudget = Math.min(
    options?.headTokens ?? PRESERVED_USER_HEAD_TOKENS,
    Math.max(MIN_EXPLICIT_USER_BUDGET_TOKENS, Math.floor(budget * 0.35)),
  );

  // Check if all messages already fit cleanly without elision.
  const totalTokens = messages.reduce((sum, m) => sum + estimateSummaryTokens(m) + 4, 0);
  if (totalTokens <= budget) {
    return { head: [...messages], tail: [], omittedCount: 0 };
  }

  const head: string[] = [];
  let headUsed = 0;
  const firstBudget = messages.length > 1 ? headBudget : budget;
  const first = fitFirstMessageToBudget(messages[0]!, firstBudget);
  head.push(first);
  headUsed += estimateSummaryTokens(first) + 4;

  for (let i = 1; i < messages.length; i += 1) {
    const tokens = estimateSummaryTokens(messages[i]!) + 4;
    if (headUsed + tokens > headBudget) break;
    head.push(messages[i]!);
    headUsed += tokens;
  }

  const remainingBudget = Math.max(0, budget - headUsed - 16);
  const tailReversed: string[] = [];
  let tailUsed = 0;
  for (let i = messages.length - 1; i >= head.length; i -= 1) {
    const tokens = estimateSummaryTokens(messages[i]!) + 4;
    if (tailUsed + tokens > remainingBudget) break;
    tailReversed.push(messages[i]!);
    tailUsed += tokens;
  }
  const tail = tailReversed.reverse();
  const omittedCount = Math.max(0, messages.length - head.length - tail.length);
  return { head, tail, omittedCount };
}

/**
 * Renders the bounded `<preserved_user_messages>` block. Returns empty string when
 * there are no messages, or when only 1 short message (<= 300 chars) already appears
 * verbatim as `Original request` in `## Active Work`.
 */
export function renderPreservedUserMessagesBlock(
  selection: PreservedUserSelection,
  options?: { readonly skipSingleShortMessage?: boolean },
): string {
  const totalKept = selection.head.length + selection.tail.length;
  if (totalKept === 0) return "";
  if (
    options?.skipSingleShortMessage !== false &&
    selection.omittedCount === 0 &&
    totalKept === 1 &&
    Array.from(selection.head[0] ?? selection.tail[0] ?? "").length <= SINGLE_SHORT_REQUEST_THRESHOLD_CHARS
  ) {
    return "";
  }

  const lines: string[] = [
    `<${PRESERVED_USER_MESSAGES_TAG}>`,
    "Verbatim user requests from compacted turns (earlier context summarized below):",
  ];
  let idx = 1;
  for (const msg of selection.head) {
    lines.push(`${idx}. ${msg}`);
    idx += 1;
  }
  if (selection.omittedCount > 0) {
    lines.push(
      `... (${selection.omittedCount} earlier user ${selection.omittedCount === 1 ? "message" : "messages"} omitted; see summary and compaction archives) ...`,
    );
  }
  for (const msg of selection.tail) {
    lines.push(`${idx}. ${msg}`);
    idx += 1;
  }
  lines.push(`</${PRESERVED_USER_MESSAGES_TAG}>`);
  return lines.join("\n");
}

/**
 * Fence-aware removal of closed `<preserved_user_messages>...</preserved_user_messages>` blocks.
 */
export function stripPreservedUserMessagesBlocks(text: string): string {
  if (!text) return "";
  const out: string[] = [];
  let activeFence: string | null = null;
  let inBlock = false;
  let buffered: string[] = [];

  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!inBlock) {
      if (!activeFence && trimmed.toLowerCase() === `<${PRESERVED_USER_MESSAGES_TAG}>`) {
        inBlock = true;
        buffered = [line];
        continue;
      }
      activeFence = nextFenceState(trimmed, activeFence);
      out.push(line);
      continue;
    }
    buffered.push(line);
    if (trimmed.toLowerCase() === `</${PRESERVED_USER_MESSAGES_TAG}>`) {
      inBlock = false;
      buffered = [];
    }
  }
  if (inBlock && buffered.length > 0) out.push(...buffered);
  return out.join("\n").trim();
}
