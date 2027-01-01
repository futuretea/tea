import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifyShakePrefixWarmth } from "../../../core/guard/shake/cache-impact.js";
import {
  applyShakeDeltasToMessages,
  parseShakeDeltaEntry,
  readActiveShakeDeltas,
} from "../../../core/guard/shake/project.js";
import { scanShakeRegions } from "../../../core/guard/shake/scan.js";
import {
  DEFAULT_AUTO_SHAKE_CONFIG,
  DEFAULT_SHAKE_TARGET_RATIO,
  IDLE_COLD_SHAKE_MIN_CONTEXT_TOKENS,
  IDLE_COLD_SHAKE_MIN_SAVINGS_RATIO,
  type ShakeApplyDeltaData,
  type ShakePlan,
} from "../../../core/guard/shake/types.js";
import { getSessionBranchEntries } from "../branch-state.js";
import { collectShakeCacheContext } from "./context-collector.js";
import {
  type SessionShakeApplyResult,
  buildSessionShakePreviewFromScan,
  collectSessionShakeSnapshot,
  commitSessionShakePreview,
  previewSessionShake,
} from "./executor.js";

export interface BranchShakeCacheState {
  deltas: ShakeApplyDeltaData[];
  branchLen: number;
  leafId?: string;
}

export function createBranchShakeCacheState(): BranchShakeCacheState {
  return { deltas: [], branchLen: -1, leafId: undefined };
}

export function invalidateBranchShakeCache(cache: BranchShakeCacheState): void {
  cache.branchLen = -1;
  cache.leafId = undefined;
}

export function resetBranchShakeCache(cache: BranchShakeCacheState): void {
  cache.deltas = [];
  cache.branchLen = -1;
  cache.leafId = undefined;
}

export function projectBranchShakeMessages<T>(
  cache: BranchShakeCacheState,
  ctx: ExtensionContext,
  messages: readonly T[],
): { readonly messages: T[]; readonly appliedCount: number } {
  const branchEntries = getSessionBranchEntries(ctx);
  const tail = branchEntries.at(-1) as { id?: unknown } | undefined;
  const leafId = typeof tail?.id === "string" ? tail.id : undefined;
  if (branchEntries.length !== cache.branchLen || leafId !== cache.leafId) {
    cache.deltas = readActiveShakeDeltas(branchEntries);
    cache.branchLen = branchEntries.length;
    cache.leafId = leafId;
  }
  return cache.deltas.length > 0 ? applyShakeDeltasToMessages(messages, cache.deltas) : { messages: messages as T[], appliedCount: 0 };
}

const COLD_RESUME_CONTEXT_RATIO = 0.5;
const TIER1_SAFE_CEILING_RATIO = 0.9;

export type ThresholdTier1Outcome =
  | { readonly action: "applied"; readonly result: SessionShakeApplyResult }
  | { readonly action: "deferred" }
  | { readonly action: "fallthrough" };

function formatTok(tokens: number): string {
  return tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}k` : String(tokens);
}

/**
 * Returns true when an active (non-undone) `threshold-tier1` shake delta sits after the latest
 * answered assistant message, meaning Pi's `_prepareRun` threshold check is still looking at stale
 * pre-shake provider `usage` and should defer compaction until the post-shake turn runs once.
 */
function hasActiveUnansweredTier1Shake(branchEntries: readonly unknown[]): boolean {
  const activeIds = new Set(readActiveShakeDeltas(branchEntries).map((d) => d.deltaId));
  if (activeIds.size === 0) return false;
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (!entry || typeof entry !== "object") continue;
    const typed = entry as { type?: unknown; message?: { role?: unknown; stopReason?: unknown } };
    if (
      typed.type === "message" &&
      typed.message?.role === "assistant" &&
      typed.message.stopReason !== "aborted" &&
      typed.message.stopReason !== "error"
    ) {
      return false;
    }
    const parsed = parseShakeDeltaEntry(entry);
    if (parsed?.kind === "apply" && parsed.reason === "threshold-tier1" && activeIds.has(parsed.deltaId)) {
      return true;
    }
  }
  return false;
}

/**
 * Tier 1A: Cold-resume automatic shake on `before_agent_start`.
 * Strictly refuses to run while the prompt cache prefix is warm; activates only when
 * prefix is cold (TTL expired / model switch / post-compaction), context is large,
 * and savings clear both the 8k token floor and 20% ratio.
 */
export function maybeRunColdResumeAutoShake(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly enabled: boolean;
  readonly contextWindow?: number;
  readonly nowMs?: number;
}): SessionShakeApplyResult | undefined {
  if (!args.enabled) return undefined;
  const branchEntries = getSessionBranchEntries(args.ctx);
  if (branchEntries.length === 0) return undefined;

  // Low-cost warmth pre-check before projecting messages or scanning regions (0 scans on warm cache).
  const cacheContext = collectShakeCacheContext(args.ctx, branchEntries, { nowMs: args.nowMs });
  if (classifyShakePrefixWarmth(cacheContext).prefixWarm) return undefined;

  const snapshot = collectSessionShakeSnapshot(args.ctx, args.env, {
    branchEntries,
    cacheContext,
    nowMs: args.nowMs,
  });
  const preview = previewSessionShake(args.ctx, args.env, {
    mode: "auto",
    reason: "cold-resume",
    config: DEFAULT_AUTO_SHAKE_CONFIG,
    nowMs: args.nowMs,
    snapshot,
  });
  if (preview.plan.items.length === 0 || preview.plan.tokensFreed < DEFAULT_AUTO_SHAKE_CONFIG.minSavings) {
    return undefined;
  }

  const minContext =
    args.contextWindow && args.contextWindow > 0
      ? Math.min(IDLE_COLD_SHAKE_MIN_CONTEXT_TOKENS, Math.floor(args.contextWindow * COLD_RESUME_CONTEXT_RATIO))
      : IDLE_COLD_SHAKE_MIN_CONTEXT_TOKENS;
  if (preview.plan.tokensBefore < minContext) return undefined;

  const meetsColdBudget = (plan: ShakePlan): boolean =>
    plan.items.length > 0 &&
    plan.tokensFreed >= DEFAULT_AUTO_SHAKE_CONFIG.minSavings &&
    plan.tokensFreed / Math.max(1, plan.tokensBefore) >= IDLE_COLD_SHAKE_MIN_SAVINGS_RATIO;
  if (!meetsColdBudget(preview.plan)) return undefined;

  const applied = commitSessionShakePreview(args.pi, args.ctx, args.env, preview, {
    reason: "cold-resume",
    nowMs: args.nowMs,
    teaHome: snapshot.teaHome,
    archiveTranscript: snapshot.archiveTranscript,
    validateFinalPlan: meetsColdBudget,
  });
  if (!applied.applied) return undefined;

  args.ctx.ui.notify(
    `Shaken (cold cache): freed ~${formatTok(applied.plan.tokensFreed)} tok (~${formatTok(applied.plan.tokensBefore)} → ~${formatTok(applied.plan.tokensAfter)}) · /shake undo`,
    "info",
  );
  return applied;
}

/**
 * Tier 1B: Pre-`threshold` compaction mechanical shake intercept.
 * MUST ONLY be called for `reason === "threshold"` (NEVER `manual` or `overflow`).
 * Cancels LLM compaction when mechanical shaking reduces projected tokens safely below 90% of
 * threshold, and defers Pi's immediate `_prepareRun` re-check on Turn N+1 until one post-shake
 * assistant reply produces fresh provider `usage`; otherwise falls through to Tier 2.
 */
export function maybeRunThresholdTier1Shake(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly enabled: boolean;
  readonly reason: "manual" | "threshold" | "overflow" | undefined;
  readonly tokensBefore: number;
  readonly contextWindow?: number;
  readonly reserveTokens: number;
  readonly branchEntries: readonly unknown[];
  readonly nowMs?: number;
}): ThresholdTier1Outcome {
  if (!args.enabled || args.reason !== "threshold") return { action: "fallthrough" };
  if (!args.contextWindow || args.contextWindow <= args.reserveTokens) return { action: "fallthrough" };
  if (hasActiveUnansweredTier1Shake(args.branchEntries)) return { action: "deferred" };

  const thresholdTokens = args.contextWindow - args.reserveTokens;
  const safeCeiling = Math.floor(thresholdTokens * TIER1_SAFE_CEILING_RATIO);
  const desiredAfter = Math.floor(thresholdTokens * DEFAULT_SHAKE_TARGET_RATIO);

  // Collect one snapshot and run one budgeted-capable scan so baseline measurement,
  // budgeted planning, and post-archive budget validation all reuse the exact same snapshot.
  const snapshot = collectSessionShakeSnapshot(args.ctx, args.env, {
    branchEntries: args.branchEntries,
    nowMs: args.nowMs,
    nearThreshold: true,
  });
  const scan = scanShakeRegions(
    snapshot.effectiveMessages,
    { ...DEFAULT_AUTO_SHAKE_CONFIG, targetTokens: 0 },
    snapshot.workingSet,
  );
  const effectiveBefore = Math.max(scan.totalTokens, args.tokensBefore);
  const requiredReduction = Math.max(0, effectiveBefore - desiredAfter);
  if (requiredReduction < DEFAULT_AUTO_SHAKE_CONFIG.minSavings) return { action: "fallthrough" };
  const localTarget = Math.max(0, scan.totalTokens - requiredReduction);

  const budgetedConfig = { ...DEFAULT_AUTO_SHAKE_CONFIG, targetTokens: localTarget };
  const preview = buildSessionShakePreviewFromScan(snapshot, scan, budgetedConfig, { mode: "auto" });

  const meetsThresholdBudget = (plan: ShakePlan): boolean =>
    plan.items.length > 0 &&
    plan.tokensFreed >= DEFAULT_AUTO_SHAKE_CONFIG.minSavings &&
    Math.max(0, effectiveBefore - plan.tokensFreed) <= safeCeiling;
  if (!meetsThresholdBudget(preview.plan)) {
    // Mechanical shake alone cannot bring context safely under threshold; fall through to Tier 2 LLM compaction.
    return { action: "fallthrough" };
  }

  const applied = commitSessionShakePreview(args.pi, args.ctx, args.env, preview, {
    reason: "threshold-tier1",
    nowMs: args.nowMs,
    teaHome: snapshot.teaHome,
    archiveTranscript: snapshot.archiveTranscript,
    validateFinalPlan: meetsThresholdBudget,
  });
  if (!applied.applied) return { action: "fallthrough" };

  const afterEffective = Math.max(0, effectiveBefore - applied.plan.tokensFreed);
  args.ctx.ui.notify(
    `Shaken ~${formatTok(effectiveBefore)} → ~${formatTok(afterEffective)} tok (freed ~${formatTok(applied.plan.tokensFreed)}, skipped LLM compaction · /shake undo)`,
    "info",
  );
  return { action: "applied", result: applied };
}
