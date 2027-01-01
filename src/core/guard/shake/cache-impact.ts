import { estimateMessageTokens } from "./scan-helpers.js";
import {
  DEFAULT_WARM_CACHE_TTL_MS,
  type ShakeCacheContext,
  type ShakeCacheImpact,
  type ShakePlan,
} from "./types.js";

const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

export interface ShakePrefixWarmth {
  readonly prefixWarm: boolean;
  readonly warmReason: string;
  readonly idleMs?: number;
}

/** Classifies whether the current prompt-cache prefix is warm without scanning messages. */
export function classifyShakePrefixWarmth(cacheCtx: ShakeCacheContext): ShakePrefixWarmth {
  const nowMs = cacheCtx.nowMs ?? Date.now();
  const warmTtlMs = cacheCtx.warmTtlMs ?? DEFAULT_WARM_CACHE_TTL_MS;
  const idleMs = cacheCtx.lastTurnAtMs !== undefined ? Math.max(0, nowMs - cacheCtx.lastTurnAtMs) : undefined;
  if (cacheCtx.modelChanged) return { prefixWarm: false, warmReason: "cold prefix (model switched)", idleMs };
  if (cacheCtx.justCompacted) return { prefixWarm: false, warmReason: "cold prefix (post-compaction)", idleMs };
  if (cacheCtx.hasCacheActivity === false) return { prefixWarm: false, warmReason: "no prompt cache active", idleMs };
  if (idleMs === undefined) return { prefixWarm: false, warmReason: "cold prefix (no prior turn)" };
  if (idleMs >= warmTtlMs) {
    return {
      prefixWarm: false,
      warmReason: `cold prefix (idle ${Math.round(idleMs / 60_000)}m >= ${Math.round(warmTtlMs / 60_000)}m TTL)`,
      idleMs,
    };
  }
  return { prefixWarm: true, warmReason: "warm cache within TTL", idleMs };
}

/**
 * Evaluates prompt-cache break-even economics for a planned shake.
 * Cold prefixes shake for free; warm prefixes compute the surviving suffix rewrite penalty
 * (1.25x cache write vs 0.10x cache read) and break-even turn count.
 */
export function evaluateShakeCacheImpact(
  plan: ShakePlan,
  messages: readonly unknown[],
  cacheCtx: ShakeCacheContext = {},
): ShakeCacheImpact {
  if (plan.items.length === 0 || plan.tokensFreed <= 0 || plan.earliestAffectedMsgIndex < 0) {
    return {
      prefixWarm: false,
      warmReason: "nothing to shake",
      estimatedFreedTokens: 0,
      invalidatedPrefixTokens: 0,
      breakEvenTurns: 0,
      recommendation: "noop",
    };
  }

  const warmth = classifyShakePrefixWarmth(cacheCtx);
  let invalidatedPrefixTokens = 0;
  for (let i = plan.earliestAffectedMsgIndex; i < messages.length; i += 1) {
    invalidatedPrefixTokens += estimateMessageTokens(messages[i]);
  }

  if (!warmth.prefixWarm) {
    return {
      prefixWarm: false,
      warmReason: warmth.warmReason,
      ...(warmth.idleMs !== undefined ? { idleMs: warmth.idleMs } : {}),
      estimatedFreedTokens: plan.tokensFreed,
      invalidatedPrefixTokens,
      breakEvenTurns: 0,
      recommendation: "free-cold",
    };
  }

  const survivingSuffix = Math.max(0, invalidatedPrefixTokens - plan.tokensFreed);
  const turn1ExtraUnits = survivingSuffix * CACHE_WRITE_MULTIPLIER - invalidatedPrefixTokens * CACHE_READ_MULTIPLIER;
  const perTurnSavedUnits = plan.tokensFreed * CACHE_READ_MULTIPLIER;
  const breakEvenTurns =
    turn1ExtraUnits <= 0 ? 1 : 1 + Math.ceil(turn1ExtraUnits / Math.max(1e-6, perTurnSavedUnits));
  const worthwhile =
    Boolean(cacheCtx.nearThreshold) || breakEvenTurns <= 5 || plan.tokensFreed >= invalidatedPrefixTokens * 0.5;
  return {
    prefixWarm: true,
    warmReason: warmth.warmReason,
    ...(warmth.idleMs !== undefined ? { idleMs: warmth.idleMs } : {}),
    estimatedFreedTokens: plan.tokensFreed,
    invalidatedPrefixTokens,
    breakEvenTurns,
    recommendation: worthwhile ? "worthwhile" : "cache-expensive",
  };
}
