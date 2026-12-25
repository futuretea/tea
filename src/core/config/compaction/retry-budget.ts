/**
 * Progressive compaction-budget halving on prompt-too-long errors and single-retry
 * recovery on output-length cutoffs so summarization reliably converges even on
 * smaller economy models.
 */

export const MAX_COMPACTION_SHRINK_ROUNDS = 3;
const MIN_MESSAGES_BUDGET_CHARS = 8_000;
const MIN_PREVIOUS_SUMMARY_CHARS = 1_500;

const PROMPT_TOO_LONG_RE =
  /context[_\s-]?length[_\s-]?exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|too\s+many\s+(?:input\s+)?tokens|exceeds?\s+the\s+(?:maximum|context|token)|request\s+(?:body\s+)?too\s+large|max_tokens.*exceed/i;

const LENGTH_CUTOFF_RE =
  /generation\s+hit\s+the\s+token\s+cap|summary\s+is\s+incomplete|finish[_\s-]?reason.*length|output\s+truncated|max_tokens\s+reached/i;

export function isPromptTooLongCompactionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return PROMPT_TOO_LONG_RE.test(msg);
}

export function isOutputLengthCutoffError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return LENGTH_CUTOFF_RE.test(msg);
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
  if (text.length <= maxChars) return text;
  const half = Math.max(400, Math.floor((maxChars - 32) / 2));
  return `${text.slice(0, half)}\n...[trimmed]...\n${text.slice(text.length - half)}`;
}

export interface ShrinkableCompactionPrep {
  readonly messagesToSummarize?: readonly unknown[];
  readonly turnPrefixMessages?: readonly unknown[];
  readonly previousSummary?: string;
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
      if (b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string") {
        const text = (b as { text: string }).text;
        if (text.length > perBlock) {
          changed = true;
          return { ...(b as Record<string, unknown>), text: trimTextHeadTail(text, perBlock) };
        }
      }
      return b;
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
 * oversized message), then `turnPrefixMessages`, then `previousSummary` (down to 1.5k chars).
 * Returns `undefined` when nothing further can be shrunk.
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

export async function runCompactionWithProgressiveRetry<
  TPrep extends ShrinkableCompactionPrep,
  TResult extends { summary: string },
>(args: {
  readonly prep: TPrep;
  readonly customInstructions: string | undefined;
  readonly signal?: AbortSignal;
  readonly invoke: (prep: TPrep, instructions: string | undefined) => Promise<TResult>;
}): Promise<TResult> {
  let currentPrep = args.prep;
  let currentInstructions = args.customInstructions;
  let shrinkRounds = 0;
  let lengthRetried = false;

  for (;;) {
    if (args.signal?.aborted) {
      throw new Error("Compaction aborted");
    }
    try {
      return await args.invoke(currentPrep, currentInstructions);
    } catch (err) {
      if (args.signal?.aborted) throw err;

      if (isPromptTooLongCompactionError(err) && shrinkRounds < MAX_COMPACTION_SHRINK_ROUNDS) {
        const shrunk = shrinkCompactionPreparation(currentPrep);
        if (shrunk) {
          currentPrep = shrunk;
          shrinkRounds += 1;
          continue;
        }
      }

      if (isOutputLengthCutoffError(err) && !lengthRetried) {
        lengthRetried = true;
        currentInstructions = currentInstructions
          ? `${currentInstructions}\n\n${CONCISE_LENGTH_RETRY_INSTRUCTION}`
          : CONCISE_LENGTH_RETRY_INSTRUCTION;
        continue;
      }

      throw err;
    }
  }
}
