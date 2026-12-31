import { readActiveShakeDeltas } from "./project.js";
import { TEA_SHAKE_DELTA_ENTRY_TYPE, type ShakeApplyDeltaData } from "./types.js";

export interface ContextUsageLike {
  readonly tokens: number | null;
  readonly contextWindow: number;
  readonly percent: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function calculateUsageTokens(usage: unknown): number {
  if (!isRecord(usage)) return 0;
  const total = numNonNegative(usage.totalTokens);
  if (total > 0) return total;
  return (
    numNonNegative(usage.input) +
    numNonNegative(usage.output) +
    numNonNegative(usage.cacheRead) +
    numNonNegative(usage.cacheWrite)
  );
}

function hasValidAssistantUsage(entry: unknown): boolean {
  if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return false;
  const msg = entry.message;
  if (msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") return false;
  return calculateUsageTokens(msg.usage) > 0;
}

function isShakeDeltaEntry(entry: unknown): boolean {
  return isRecord(entry) && entry.type === "custom" && entry.customType === TEA_SHAKE_DELTA_ENTRY_TYPE;
}

function findLatestCompactionIndex(branchEntries: readonly unknown[]): number {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (isRecord(entry) && entry.type === "compaction") return i;
  }
  return -1;
}

/**
 * Mirrors Pi's `estimateProjectedContextTokens` anchor selection inside the
 * post-compaction slice: returns the newest answered assistant with positive
 * usage that sits strictly after the latest `context_edit` (or `-1` when Pi
 * falls back to raw unshaken message estimation).
 */
function findLatestUsageAnchorIndex(postCompaction: readonly unknown[]): number {
  let latestContextEditIdx = -1;
  for (let i = postCompaction.length - 1; i >= 0; i -= 1) {
    const entry = postCompaction[i];
    if (isRecord(entry) && entry.type === "context_edit") {
      latestContextEditIdx = i;
      break;
    }
  }
  for (let i = postCompaction.length - 1; i > latestContextEditIdx; i -= 1) {
    if (hasValidAssistantUsage(postCompaction[i])) return i;
  }
  return -1;
}

function sumTokensFreed(deltas: readonly ShakeApplyDeltaData[]): number {
  let total = 0;
  for (const delta of deltas) {
    if (Number.isFinite(delta.tokensFreed) && delta.tokensFreed > 0) {
      total += delta.tokensFreed;
    }
  }
  return total;
}

/**
 * Computes the net estimated tokens freed (positive) or restored via `/shake undo`
 * (negative) by active `tea-shake-delta` entries relative to Pi's current
 * `getContextUsage()` anchor along the active branch.
 *
 * Returns `0` once a new answered assistant turn reports fresh post-shake provider
 * usage, or when no shake deltas exist after the latest compaction boundary.
 */
export function computePostAnchorShakeNetFreedTokens(branchEntries: readonly unknown[]): number {
  if (branchEntries.length === 0) return 0;
  const compactionIdx = findLatestCompactionIndex(branchEntries);
  const postCompaction = compactionIdx >= 0 ? branchEntries.slice(compactionIdx + 1) : branchEntries;
  if (!postCompaction.some(isShakeDeltaEntry)) return 0;

  const anchorIdx = findLatestUsageAnchorIndex(postCompaction);
  const nowFreed = sumTokensFreed(readActiveShakeDeltas(postCompaction));
  if (anchorIdx < 0) return nowFreed;
  const atAnchorFreed = sumTokensFreed(readActiveShakeDeltas(postCompaction.slice(0, anchorIdx + 1)));
  return nowFreed - atAnchorFreed;
}

/**
 * Applies a precomputed post-anchor shake token credit to Pi's raw `ContextUsage`.
 * Leaves `undefined` and post-compaction `tokens: null` readings untouched.
 */
export function applyShakeTokenAdjustment<T extends ContextUsageLike>(
  usage: T | undefined,
  netFreedTokens: number,
): T | undefined {
  if (!usage) return undefined;
  if (usage.tokens === null || !Number.isFinite(usage.tokens)) return usage;
  if (!Number.isFinite(netFreedTokens) || netFreedTokens === 0) return usage;
  const adjustedTokens = Math.max(0, Math.round(usage.tokens - netFreedTokens));
  const percent =
    usage.contextWindow > 0 ? (adjustedTokens / usage.contextWindow) * 100 : usage.percent;
  return {
    ...usage,
    tokens: adjustedTokens,
    percent,
  };
}

/**
 * Adjusts Pi's raw `ctx.getContextUsage()` for active branch-scoped `tea-shake-delta`
 * reductions/undos that Pi's unpatched session projection does not observe until the
 * next answered assistant turn reports fresh provider usage.
 */
export function adjustContextUsageForShake<T extends ContextUsageLike>(
  usage: T | undefined,
  branchEntries: readonly unknown[],
): T | undefined {
  if (!usage || usage.tokens === null || !Number.isFinite(usage.tokens)) return usage;
  return applyShakeTokenAdjustment(usage, computePostAnchorShakeNetFreedTokens(branchEntries));
}
