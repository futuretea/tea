/**
 * Progressive compaction-budget halving on prompt-too-long errors, single-retry
 * recovery on output-length cutoffs / malformed summaries, and bounded single
 * mid-stream transient retry so summarization reliably converges without retry storms.
 */

import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";

export const MAX_COMPACTION_SHRINK_ROUNDS = 3;
const MIN_MESSAGES_BUDGET_CHARS = 8_000;
const MIN_PREVIOUS_SUMMARY_CHARS = 1_500;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 1_000;
const MAX_TRANSIENT_RETRY_DELAY_MS = 5_000;

const PROMPT_TOO_LONG_RE =
  /context[_\s-]?length[_\s-]?exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|too\s+many\s+(?:input\s+)?tokens|exceeds?\s+the\s+(?:maximum|context|token)|request\s+(?:body\s+)?too\s+large|max_tokens.*exceed/i;

const LENGTH_CUTOFF_RE =
  /generation\s+hit\s+the\s+token\s+cap|summary\s+is\s+incomplete|finish[_\s-]?reason.*length|output\s+truncated|max_tokens\s+reached/i;

const MALFORMED_SUMMARY_RE =
  /empty\s+summary|malformed\s+<summary>|attempted\s+to\s+call\s+a\s+tool/i;

// Strictly mid-stream / transport drops (HTTP 429/5xx are already retried by pi-ai SDK maxRetries).
const TRANSIENT_STREAM_ERROR_RE =
  /\b(?:terminated|econnreset|etimedout|epipe|econnrefused|fetch\s+failed|socket\s+hang\s+up|network\s+error|stream\s+(?:closed|interrupted|aborted|reset))\b/i;

const NON_RETRYABLE_CLIENT_ERROR_RE =
  /\b(?:400|401|403|404|422|invalid[_\s-]?api[_\s-]?key|unauthorized|authentication|permission\s+denied|forbidden|billing|quota\s+exceeded)\b/i;

export function isPromptTooLongCompactionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return PROMPT_TOO_LONG_RE.test(msg);
}

export function isOutputLengthCutoffError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return LENGTH_CUTOFF_RE.test(msg);
}

export function isMalformedSummaryCompactionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return MALFORMED_SUMMARY_RE.test(msg);
}

export function isTransientCompactionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (!msg || isPromptTooLongCompactionError(err) || isOutputLengthCutoffError(err) || isMalformedSummaryCompactionError(err)) {
    return false;
  }
  if (NON_RETRYABLE_CLIENT_ERROR_RE.test(msg)) return false;
  return TRANSIENT_STREAM_ERROR_RE.test(msg);
}

function estimateMessageChars(msg: unknown): number {
  if (typeof msg === "string") return msg.length;
  if (!msg || typeof msg !== "object") return 32;
  try {
    return JSON.stringify(msg).length;
  } catch {
    return 256;
  }
}

function trimTextHeadTail(text: string, maxChars: number): string {
  // Redact high-confidence secrets BEFORE slicing (REVIEW.md #10).
  const redacted = redactHighConfidenceSecrets(text).text;
  if (redacted.length <= maxChars) return redacted;
  const half = Math.max(400, Math.floor((maxChars - 32) / 2));
  return `${redacted.slice(0, half)}\n...[trimmed]...\n${redacted.slice(redacted.length - half)}`;
}

export interface ShrinkableCompactionPrep {
  readonly messagesToSummarize?: readonly unknown[];
  readonly turnPrefixMessages?: readonly unknown[];
  readonly previousSummary?: string;
}

function trimOversizedToolArgValue(value: unknown, perFieldCap: number, depth: number): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    if (value.length <= perFieldCap) return { value, changed: false };
    return { value: trimTextHeadTail(value, perFieldCap), changed: true };
  }
  if (depth >= 4 || !value || typeof value !== "object") return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = trimOversizedToolArgValue(item, perFieldCap, depth + 1);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const res = trimOversizedToolArgValue(val, perFieldCap, depth + 1);
    if (res.changed) changed = true;
    next[key] = res.value;
  }
  return changed ? { value: next, changed: true } : { value, changed: false };
}

function trimOversizedToolCallArgs(args: Record<string, unknown>, perFieldCap: number): Record<string, unknown> | undefined {
  const res = trimOversizedToolArgValue(args, perFieldCap, 0);
  return res.changed ? (res.value as Record<string, unknown>) : undefined;
}

function trimOversizedContentBlock(block: unknown, perBlockCap: number): { block: unknown; changed: boolean } {
  if (!block || typeof block !== "object") return { block, changed: false };
  const rec = block as Record<string, unknown>;
  if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > perBlockCap) {
    return { block: { ...rec, text: trimTextHeadTail(rec.text, perBlockCap) }, changed: true };
  }
  if (rec.type === "toolCall" && rec.arguments && typeof rec.arguments === "object" && !Array.isArray(rec.arguments)) {
    const trimmedArgs = trimOversizedToolCallArgs(rec.arguments as Record<string, unknown>, perBlockCap);
    if (trimmedArgs) return { block: { ...rec, arguments: trimmedArgs }, changed: true };
  }
  return { block, changed: false };
}

function trimSingleOversizedMessage(msg: unknown, targetChars: number): unknown | undefined {
  if (typeof msg === "string") {
    return msg.length > targetChars ? trimTextHeadTail(msg, targetChars) : undefined;
  }
  if (!msg || typeof msg !== "object") return undefined;
  const rec = msg as Record<string, unknown>;
  if (typeof rec.content === "string" && rec.content.length > targetChars) {
    return { ...rec, content: trimTextHeadTail(rec.content, targetChars) };
  }
  if (Array.isArray(rec.content)) {
    let changed = false;
    const perBlock = Math.max(1_000, Math.floor(targetChars / Math.max(1, rec.content.length)));
    const nextContent = rec.content.map((b: unknown) => {
      const res = trimOversizedContentBlock(b, perBlock);
      if (res.changed) changed = true;
      return res.block;
    });
    if (changed) return { ...rec, content: nextContent };
  }
  return undefined;
}

function shrinkMessageList(msgs: readonly unknown[]): unknown[] | undefined {
  const totalMsgChars = msgs.reduce<number>((sum, m) => sum + estimateMessageChars(m), 0);
  if (totalMsgChars <= MIN_MESSAGES_BUDGET_CHARS) return undefined;
  const targetChars = Math.max(MIN_MESSAGES_BUDGET_CHARS, Math.floor(totalMsgChars / 2));

  if (msgs.length > 1) {
    const kept: unknown[] = [];
    let acc = 0;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i]!;
      const sz = estimateMessageChars(m);
      if (kept.length > 0 && acc + sz > targetChars) break;
      kept.push(m);
      acc += sz;
    }
    kept.reverse();
    if (kept.length < msgs.length) return kept;
  }

  if (msgs.length >= 1) {
    const trimmed = trimSingleOversizedMessage(msgs[0], targetChars);
    if (trimmed !== undefined) return [trimmed, ...msgs.slice(1)];
  }
  return undefined;
}

/**
 * Shrinks a compaction preparation by halving `messagesToSummarize` (or trimming a single
 * oversized text/toolCall message), then `turnPrefixMessages`, then `previousSummary`
 * (down to 1.5k chars). Returns `undefined` when nothing further can be shrunk.
 */
export function shrinkCompactionPreparation<TPrep extends ShrinkableCompactionPrep>(
  prep: TPrep,
): TPrep | undefined {
  if (Array.isArray(prep.messagesToSummarize) && prep.messagesToSummarize.length > 0) {
    const shrunkMsgs = shrinkMessageList(prep.messagesToSummarize);
    if (shrunkMsgs) return { ...prep, messagesToSummarize: shrunkMsgs };
  }

  if (Array.isArray(prep.turnPrefixMessages) && prep.turnPrefixMessages.length > 0) {
    const shrunkPrefix = shrinkMessageList(prep.turnPrefixMessages);
    if (shrunkPrefix) return { ...prep, turnPrefixMessages: shrunkPrefix };
  }

  if (typeof prep.previousSummary === "string" && prep.previousSummary.length > MIN_PREVIOUS_SUMMARY_CHARS) {
    const nextSummaryChars = Math.max(MIN_PREVIOUS_SUMMARY_CHARS, Math.floor(prep.previousSummary.length / 2));
    return {
      ...prep,
      previousSummary: trimTextHeadTail(prep.previousSummary, nextSummaryChars),
    };
  }

  return undefined;
}

const CONCISE_LENGTH_RETRY_INSTRUCTION =
  "Be strictly concise (under 600 words). Omit verbose reasoning and preserve only active goals, key decisions, constraints, and exact file/symbol identifiers.";

const MALFORMED_SUMMARY_RETRY_INSTRUCTION =
  "Your previous response was empty, attempted a tool call, or had an unclosed <summary> tag. Do NOT call any tools and do NOT answer the conversation; output ONLY the complete rolling state-snapshot wrapped inside <summary>...</summary> tags.";

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Compaction aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Compaction aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function appendRetryInstruction(base: string | undefined, extra: string): string {
  return base ? `${base}\n\n${extra}` : extra;
}

interface ProgressiveRetryState<TPrep extends ShrinkableCompactionPrep> {
  prep: TPrep;
  instructions: string | undefined;
  shrinkRounds: number;
  lengthRetried: boolean;
  malformedRetried: boolean;
  transientRetried: boolean;
}

type RetryTransition = "continue" | "sleep_transient" | "rethrow";

function evaluateCompactionRetryTransition<TPrep extends ShrinkableCompactionPrep>(
  err: unknown,
  state: ProgressiveRetryState<TPrep>,
  allowTransientRetry: boolean,
): RetryTransition {
  if (isPromptTooLongCompactionError(err) && state.shrinkRounds < MAX_COMPACTION_SHRINK_ROUNDS) {
    const shrunk = shrinkCompactionPreparation(state.prep);
    if (shrunk) {
      state.prep = shrunk;
      state.shrinkRounds += 1;
      return "continue";
    }
  }
  if (isOutputLengthCutoffError(err) && !state.lengthRetried) {
    state.lengthRetried = true;
    state.instructions = appendRetryInstruction(state.instructions, CONCISE_LENGTH_RETRY_INSTRUCTION);
    return "continue";
  }
  if (isMalformedSummaryCompactionError(err) && !state.malformedRetried) {
    state.malformedRetried = true;
    state.instructions = appendRetryInstruction(state.instructions, MALFORMED_SUMMARY_RETRY_INSTRUCTION);
    return "continue";
  }
  if (allowTransientRetry && isTransientCompactionError(err) && !state.transientRetried) {
    state.transientRetried = true;
    return "sleep_transient";
  }
  return "rethrow";
}

export async function runCompactionWithProgressiveRetry<
  TPrep extends ShrinkableCompactionPrep,
  TResult extends { summary: string },
>(args: {
  readonly prep: TPrep;
  readonly customInstructions: string | undefined;
  readonly signal?: AbortSignal;
  readonly allowTransientRetry?: boolean;
  readonly transientRetryDelayMs?: number;
  readonly invoke: (prep: TPrep, instructions: string | undefined, attempt: number) => Promise<TResult>;
}): Promise<TResult> {
  const state: ProgressiveRetryState<TPrep> = {
    prep: args.prep,
    instructions: args.customInstructions,
    shrinkRounds: 0,
    lengthRetried: false,
    malformedRetried: false,
    transientRetried: false,
  };
  let attempt = 0;

  for (;;) {
    if (args.signal?.aborted) throw new Error("Compaction aborted");
    attempt += 1;
    try {
      return await args.invoke(state.prep, state.instructions, attempt);
    } catch (err) {
      if (args.signal?.aborted) throw err;
      const action = evaluateCompactionRetryTransition(err, state, Boolean(args.allowTransientRetry));
      if (action === "continue") continue;
      if (action === "sleep_transient") {
        const rawDelay = args.transientRetryDelayMs;
        const finiteDelay = typeof rawDelay === "number" && Number.isFinite(rawDelay)
          ? rawDelay
          : DEFAULT_TRANSIENT_RETRY_DELAY_MS;
        const delayMs = Math.max(0, Math.min(MAX_TRANSIENT_RETRY_DELAY_MS, Math.floor(finiteDelay)));
        await sleepWithAbort(delayMs, args.signal);
        continue;
      }
      throw err;
    }
  }
}
