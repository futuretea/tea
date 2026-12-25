/**
 * Pure planner & corrective-retry message builder for dual-mode same-prefix
 * KV-cache-preserving compaction via Pi 1.9.1's `context_with_system` hook.
 */

import { enforceCompactionSummaryBudget, estimateSummaryTokens } from "./budget-trim.js";
import {
  type CompactionModelLike,
  SNAPSHOT_INSTRUCTIONS_SHARED,
  parseSnapshotSummaryText,
  resolveCompactionCallOptions,
  stripMechanicalCompactionBlocks,
} from "./snapshot-prompt.js";

export const SAME_PREFIX_CACHE_TTL_MS = 10 * 60 * 1000;
export const SAME_PREFIX_MAX_WINDOW_RATIO = 0.85;
export const COMPACTION_TOOL_RESULT_STUB = "[Tool result omitted for compaction]";

const SAME_PREFIX_TOOL_REJECTION_TEXT =
  "<system>ERROR: Tool execution is disabled during context compaction.</system>\n" +
  "Do NOT call any tools. Every message before the compaction instruction is historical conversation to summarize — do NOT answer or execute it. " +
  "Output ONLY the complete rolling state-snapshot wrapped in <summary>...</summary> tags.";

const SAME_PREFIX_MALFORMED_RETRY_TEXT =
  "Your previous reply did not contain a valid <summary>...</summary> block. " +
  "Every message before the compaction instruction is historical conversation to summarize — do NOT answer or execute it, and do NOT call any tools. " +
  "Output ONLY the complete rolling state-snapshot wrapped in <summary>...</summary> tags.";

export interface WireTranscriptSnapshot {
  readonly sessionId: string;
  readonly modelKey: string;
  readonly thinkingLevel: string;
  readonly capturedAtMs: number;
  readonly messages: readonly unknown[];
  turnEndMessages?: readonly unknown[];
}

export type SamePrefixPlanResult =
  | {
      readonly ok: true;
      readonly prefixMessages: readonly unknown[];
      readonly instructionText: string;
      readonly cutIndex: number;
      readonly estimatedTokens: number;
    }
  | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageVisibleSnippet(msg: Record<string, unknown>): string {
  const content = msg.content;
  if (typeof content === "string") return content.trim().slice(0, 80);
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      return part.text.trim().slice(0, 80);
    }
  }
  return "";
}

function firstToolCallId(msg: Record<string, unknown>): string | undefined {
  if (!Array.isArray(msg.content)) return undefined;
  for (const part of msg.content) {
    if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && part.id) {
      return part.id;
    }
  }
  return undefined;
}

function readOptionalTimestamp(msg: Record<string, unknown>): number | undefined {
  return typeof msg.timestamp === "number" ? msg.timestamp : undefined;
}

function matchToolResultCutPoint(
  candidate: Record<string, unknown>,
  target: Record<string, unknown>,
  sameTimestamp: boolean,
): boolean {
  const cId = typeof candidate.toolCallId === "string" ? candidate.toolCallId : undefined;
  const tId = typeof target.toolCallId === "string" ? target.toolCallId : undefined;
  if (cId || tId) return Boolean(cId && tId && cId === tId);
  return sameTimestamp;
}

function messagesMatchAtCutPoint(candidate: unknown, target: unknown): boolean {
  if (!isRecord(candidate) || !isRecord(target) || candidate.role !== target.role) return false;
  const candTs = readOptionalTimestamp(candidate);
  const targTs = readOptionalTimestamp(target);
  if ((candTs === undefined) !== (targTs === undefined)) return false;
  if (candTs !== undefined && candTs !== targTs) return false;
  const sameTs = candTs !== undefined && candTs === targTs;

  if (candidate.role === "toolResult") {
    return matchToolResultCutPoint(candidate, target, sameTs);
  }
  const cToolId = firstToolCallId(candidate);
  const tToolId = firstToolCallId(target);
  if (Boolean(cToolId) !== Boolean(tToolId)) return false;
  if (cToolId && tToolId) return cToolId === tToolId;

  const cText = messageVisibleSnippet(candidate);
  const tText = messageVisibleSnippet(target);
  if (Boolean(cText) !== Boolean(tText)) return false;
  return sameTs && cText === tText;
}

function findMatchingCutIndex(fullWire: readonly unknown[], target: unknown): number {
  for (let i = fullWire.length - 1; i >= 1; i -= 1) {
    if (messagesMatchAtCutPoint(fullWire[i], target)) return i;
  }
  return -1;
}

function extractOpenToolCalls(msg: unknown): Array<{ id: string; name: string }> {
  if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const calls: Array<{ id: string; name: string }> = [];
  for (const part of msg.content) {
    if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && part.id) {
      const name = typeof part.name === "string" && part.name ? part.name : "tool";
      calls.push({ id: part.id, name });
    }
  }
  return calls;
}

function closeOpenTrailingToolCalls(sliced: readonly unknown[], nowMs: number): unknown[] {
  const answeredIds = new Set<string>();
  let assistantIdx = -1;
  for (let i = sliced.length - 1; i >= 1; i -= 1) {
    const msg = sliced[i];
    if (!isRecord(msg)) break;
    if (msg.role === "toolResult") {
      if (typeof msg.toolCallId === "string") answeredIds.add(msg.toolCallId);
      continue;
    }
    if (msg.role === "assistant") assistantIdx = i;
    break;
  }
  if (assistantIdx < 0) return [...sliced];

  const openCalls = extractOpenToolCalls(sliced[assistantIdx]).filter((c) => !answeredIds.has(c.id));
  if (openCalls.length === 0) return [...sliced];

  const stubs = openCalls.map((call) => ({
    role: "toolResult" as const,
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text" as const, text: COMPACTION_TOOL_RESULT_STUB }],
    isError: false,
    timestamp: nowMs,
  }));
  return [...sliced, ...stubs];
}

function estimateSingleWireMessageTokens(msg: unknown): number {
  if (typeof msg === "string") return estimateSummaryTokens(msg);
  if (!isRecord(msg)) return 8;
  try {
    return estimateSummaryTokens(JSON.stringify(msg)) + 8;
  } catch {
    return 128;
  }
}

/**
 * Builds the compact user instruction appended to the exact cached main-conversation
 * prefix for same-prefix KV-cache-preserving compaction.
 */
export function buildSamePrefixCompactionInstruction(customInstructions?: string): string {
  const preamble =
    "--- This message is a direct context compaction task, not part of the conversation above ---\n\n" +
    "CRITICAL: Respond with TEXT ONLY wrapped in <summary>...</summary> tags. " +
    "Do NOT call any tools — tool execution is disabled during compaction and will be rejected. " +
    "Even if the last message above is an unanswered request or unfinished step, do NOT answer or execute it; " +
    "consolidate the conversation above into ONE refreshed rolling state-snapshot handoff summary.";

  const focus = customInstructions?.trim();
  return focus
    ? `${preamble}\n\n${SNAPSHOT_INSTRUCTIONS_SHARED}\n\nAdditional focus:\n${focus}`
    : `${preamble}\n\n${SNAPSHOT_INSTRUCTIONS_SHARED}`;
}

function validateWireSnapshotMeta(
  snap: WireTranscriptSnapshot | undefined,
  sessionId: string,
  modelKey: string,
  thinkingLevel: string,
  now: number,
): string | undefined {
  if (!snap) return "no_wire_snapshot";
  if (now - snap.capturedAtMs > SAME_PREFIX_CACHE_TTL_MS || now < snap.capturedAtMs - 60_000) {
    return "stale_wire_snapshot";
  }
  if (snap.sessionId !== sessionId) return "session_mismatch";
  if (snap.modelKey !== modelKey) return "model_mismatch";
  if (snap.thinkingLevel !== thinkingLevel) return "thinking_mismatch";
  return undefined;
}

function estimateTotalPrefixTokens(prefixMessages: readonly unknown[], instructionText: string): number {
  let total = estimateSummaryTokens(instructionText) + 16;
  for (const msg of prefixMessages) {
    total += estimateSingleWireMessageTokens(msg);
  }
  return total;
}

function combineFullWireMessages(snap: WireTranscriptSnapshot): unknown[] {
  return snap.turnEndMessages && snap.turnEndMessages.length > 0
    ? [...snap.messages, ...snap.turnEndMessages]
    : [...snap.messages];
}

function requiresClosedAssistantBeforeUser(modelApi: string | undefined): boolean {
  return modelApi === "bedrock-converse-stream" || (typeof modelApi === "string" && modelApi.startsWith("google-"));
}

function sliceValidWirePrefix(
  fullWire: readonly unknown[],
  lastTarget: unknown,
  modelApi: string | undefined,
): { ok: true; sliced: unknown[]; cutIndex: number } | { ok: false; reason: string } {
  if (fullWire.length < 2 || !isRecord(fullWire[0]) || fullWire[0].role !== "system") {
    return { ok: false, reason: "missing_leading_system_message" };
  }
  const cutIndex = findMatchingCutIndex(fullWire, lastTarget);
  if (cutIndex <= 0) return { ok: false, reason: "cut_point_unmatched" };

  const sliced = fullWire.slice(0, cutIndex + 1);
  const lastSliced = sliced[sliced.length - 1];
  const lastRole = isRecord(lastSliced) ? lastSliced.role : undefined;
  // Pi's convertToLlm maps user/custom/bashExecution/compactionSummary/branchSummary to role: "user".
  // Only append our compaction user instruction directly after assistant or toolResult for strict alternation.
  if (lastRole !== "assistant" && lastRole !== "toolResult") {
    return { ok: false, reason: "trailing_non_assistant_role" };
  }
  // Bedrock Converse and Google Gemini emit toolResult as a `user` turn without merging consecutive
  // `user` turns, so require a closed assistant turn with no open toolCalls on those APIs.
  if (requiresClosedAssistantBeforeUser(modelApi)) {
    if (lastRole !== "assistant" || extractOpenToolCalls(lastSliced).length > 0) {
      return { ok: false, reason: "strict_alternation_requires_closed_assistant" };
    }
  }
  return { ok: true, sliced, cutIndex };
}

function exceedsSamePrefixWindow(estimatedTokens: number, contextWindow: number | undefined): boolean {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return false;
  }
  return estimatedTokens > Math.floor(contextWindow * SAME_PREFIX_MAX_WINDOW_RATIO);
}

/**
 * Evaluates whether a direct physical-model compaction can safely execute via the
 * cached `context_with_system` prefix. Fails closed with an explicit reason so the
 * caller seamlessly falls back to standalone rolling snapshot compaction.
 */
export function resolveSamePrefixPlan(args: {
  readonly snapshot: WireTranscriptSnapshot | undefined;
  readonly sessionId: string;
  readonly modelKey: string;
  readonly modelApi?: string;
  readonly thinkingLevel: string;
  readonly contextWindow?: number;
  readonly messagesToSummarize: readonly unknown[];
  readonly turnPrefixMessages: readonly unknown[];
  readonly isSplitTurn?: boolean;
  readonly customInstructions?: string;
  readonly nowMs?: number;
}): SamePrefixPlanResult {
  const now = args.nowMs ?? Date.now();
  const metaError = validateWireSnapshotMeta(
    args.snapshot,
    args.sessionId,
    args.modelKey,
    args.thinkingLevel,
    now,
  );
  if (metaError || !args.snapshot) return { ok: false, reason: metaError ?? "no_wire_snapshot" };

  const targetList = args.isSplitTurn && args.turnPrefixMessages.length > 0
    ? args.turnPrefixMessages
    : args.messagesToSummarize;
  const lastTarget = targetList.at(-1);
  if (!lastTarget) return { ok: false, reason: "no_target_message" };

  const slicedRes = sliceValidWirePrefix(combineFullWireMessages(args.snapshot), lastTarget, args.modelApi);
  if (!slicedRes.ok) return slicedRes;

  const prefixMessages = closeOpenTrailingToolCalls(slicedRes.sliced, now);
  const instructionText = buildSamePrefixCompactionInstruction(args.customInstructions);
  const estimatedTokens = estimateTotalPrefixTokens(prefixMessages, instructionText);
  if (exceedsSamePrefixWindow(estimatedTokens, args.contextWindow)) {
    return { ok: false, reason: "exceeds_same_prefix_window_ratio" };
  }

  return { ok: true, prefixMessages, instructionText, cutIndex: slicedRes.cutIndex, estimatedTokens };
}

/**
 * Builds prefix-preserving follow-up messages for a single corrective retry during
 * same-prefix compaction (appending error `toolResult`s for rejected tool calls or a
 * corrective user prompt for malformed/empty summaries).
 */
export function buildSamePrefixCorrectionMessages(
  assistantMessage: unknown,
  reason: "tool_calls" | "malformed_summary",
  nowMs = Date.now(),
): unknown[] {
  if (reason === "tool_calls") {
    const calls = extractOpenToolCalls(assistantMessage);
    if (calls.length > 0) {
      return [
        assistantMessage,
        ...calls.map((call) => ({
          role: "toolResult" as const,
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text" as const, text: SAME_PREFIX_TOOL_REJECTION_TEXT }],
          isError: true,
          timestamp: nowMs,
        })),
      ];
    }
  }
  return [
    assistantMessage,
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: SAME_PREFIX_MALFORMED_RETRY_TEXT }],
      timestamp: nowMs,
    },
  ];
}

export interface SamePrefixRetrySettingsLike {
  readonly enabled?: boolean;
  readonly maxRetries?: number;
  readonly maxDelayMs?: number;
}

/**
 * Builds `streamSimple` options for same-prefix KV-cache-preserving compaction:
 * preserves the active session's `sessionId`, `thinkingLevel`, and default `cacheRetention`
 * (never forces `cacheRetention: "none"` or `maxTokens`), and sets `maxRetries: 0` on
 * the corrective retry attempt.
 */
export function buildSamePrefixStreamCallOptions(args: {
  readonly model: CompactionModelLike;
  readonly thinkingLevel: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly sessionId: string;
  readonly retryPolicy: SamePrefixRetrySettingsLike | undefined;
  readonly isCorrectiveRetry: boolean;
}): Record<string, unknown> {
  const opts: Record<string, unknown> = {
    signal: args.signal,
    disableContinuation: true,
    ...(args.sessionId !== "unknown" ? { sessionId: args.sessionId } : {}),
  };
  if (args.model.reasoning) {
    if (args.thinkingLevel && args.thinkingLevel !== "off") {
      opts.reasoning = args.thinkingLevel;
    } else {
      const safe = resolveCompactionCallOptions(args.model, "off");
      if (safe.reasoning) opts.reasoning = safe.reasoning;
    }
  }
  if (args.isCorrectiveRetry || args.retryPolicy?.enabled === false) {
    opts.maxRetries = 0;
  } else if (typeof args.retryPolicy?.maxRetries === "number" && Number.isFinite(args.retryPolicy.maxRetries)) {
    opts.maxRetries = Math.max(0, Math.min(3, Math.floor(args.retryPolicy.maxRetries)));
  }
  if (
    !args.isCorrectiveRetry &&
    typeof args.retryPolicy?.maxDelayMs === "number" &&
    Number.isFinite(args.retryPolicy.maxDelayMs) &&
    args.retryPolicy.maxDelayMs > 0
  ) {
    opts.maxRetryDelayMs = Math.floor(args.retryPolicy.maxDelayMs);
  }
  return opts;
}

export interface SamePrefixResponseLike {
  readonly stopReason?: string;
  readonly content?: readonly unknown[];
  readonly usage?: unknown;
}

export type SamePrefixOutcome =
  | { readonly kind: "ok"; readonly summary: string; readonly usage: unknown }
  | { readonly kind: "abort" }
  | { readonly kind: "correct"; readonly reason: "tool_calls" | "malformed_summary" }
  | { readonly kind: "fallback" };

/**
 * Classifies a same-prefix compaction stream response into accepted summary,
 * abort, prefix-preserving corrective retry, or fallback-to-standalone.
 * Strictly requires explicit `<summary>...</summary>` tags so untagged conversational
 * replies under the live coding-agent system prompt can never overwrite history.
 */
export function classifySamePrefixResponse(
  response: SamePrefixResponseLike,
  signal: AbortSignal | undefined,
  contextWindow: number | undefined,
): SamePrefixOutcome {
  if (signal?.aborted || response.stopReason === "aborted") return { kind: "abort" };
  if (response.stopReason === "error" || response.stopReason === "length") return { kind: "fallback" };
  if (
    Array.isArray(response.content) &&
    response.content.some((b) => isRecord(b) && b.type === "toolCall")
  ) {
    return { kind: "correct", reason: "tool_calls" };
  }
  const rawText = Array.isArray(response.content)
    ? response.content
        .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("")
    : "";
  // Empty / thinking-only responses fall back directly to Mode B instead of emitting
  // consecutive `role: "user"` messages on strict-alternation providers.
  if (!rawText.trim()) return { kind: "fallback" };

  const parsed = parseSnapshotSummaryText(rawText, { requireTags: true });
  if (!parsed.ok) return { kind: "correct", reason: "malformed_summary" };
  const cleaned = stripMechanicalCompactionBlocks(parsed.summary);
  if (!cleaned) return { kind: "correct", reason: "malformed_summary" };
  return {
    kind: "ok",
    summary: enforceCompactionSummaryBudget(cleaned, { contextWindow }),
    usage: response.usage,
  };
}
