import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { evaluateShakeCacheImpact, planProgressiveShake } from "../../../core/guard/shake/planner.js";
import {
  buildShakeDeltaFromPlan,
  buildShakeUndoDelta,
  readActiveShakeDeltas,
} from "../../../core/guard/shake/project.js";
import {
  estimateTextTokens,
  formatCollapsedExchangeNote,
  formatShakeElidePlaceholder,
} from "../../../core/guard/shake/text-compact.js";
import {
  COLLAPSED_EXCHANGE_STUB_TOKENS,
  DEAD_ONLY_SHAKE_CONFIG,
  DEFAULT_AUTO_SHAKE_CONFIG,
  MANUAL_SHAKE_CONFIG,
  TEA_SHAKE_CHANGED_EVENT,
  TEA_SHAKE_DELTA_ENTRY_TYPE,
  type ShakeApplyDeltaData,
  type ShakeCacheContext,
  type ShakeCacheImpact,
  type ShakeMode,
  type ShakePlan,
  type ShakePlannedItem,
  type ShakePresetConfig,
  type ShakeTriggerReason,
  type ShakeWorkingSet,
} from "../../../core/guard/shake/types.js";
import { getSessionBranchEntries } from "../branch-state.js";
import { planNeedsRecoveryArchive, writeShakeRecoveryArchive } from "./archive.js";
import {
  collectShakeCacheContext,
  collectShakeWorkingSet,
  projectActiveSessionMessages,
} from "./context-collector.js";

export interface SessionShakeOptions {
  readonly mode?: ShakeMode;
  readonly config?: ShakePresetConfig;
  readonly reason?: ShakeTriggerReason;
  readonly selectedRegionIds?: ReadonlySet<string>;
  readonly externalScores?: ReadonlyMap<string, number>;
  readonly nowMs?: number;
  readonly nearThreshold?: boolean;
  readonly branchEntries?: readonly unknown[];
}

export interface SessionShakePreview {
  readonly plan: ShakePlan;
  readonly cacheImpact: ShakeCacheImpact;
  readonly effectiveMessages: readonly unknown[];
  readonly activeDeltas: readonly ShakeApplyDeltaData[];
  readonly workingSet: ShakeWorkingSet;
  readonly cacheContext: ShakeCacheContext;
}

export interface SessionShakeApplyResult extends SessionShakePreview {
  readonly applied: boolean;
  readonly delta?: ShakeApplyDeltaData;
  readonly archivePath?: string;
}

export interface SessionShakeUndoResult {
  readonly undone: boolean;
  readonly target?: ShakeApplyDeltaData;
  readonly remainingCount: number;
}

export function resolveShakePresetForMode(mode: ShakeMode, reason: ShakeTriggerReason = "manual"): ShakePresetConfig {
  if (mode === "dead") return DEAD_ONLY_SHAKE_CONFIG;
  if (reason === "cold-resume" || reason === "threshold-tier1") return DEFAULT_AUTO_SHAKE_CONFIG;
  return MANUAL_SHAKE_CONFIG;
}

function resolveSessionId(ctx: ExtensionContext): string {
  try {
    const id = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : "";
    return typeof id === "string" && id.trim() ? id.trim() : "unknown";
  } catch {
    return "unknown";
  }
}

function stampArchivePathOnItem(item: ShakePlannedItem, archivePath: string): ShakePlannedItem {
  if (item.regionNumber <= 0) return item;
  let replacement = item.replacement;
  if (item.level === "elide") {
    replacement = formatShakeElidePlaceholder(item.region.tokens, item.region.label, item.regionNumber, archivePath);
  } else if (item.level === "collapse") {
    replacement = formatCollapsedExchangeNote(
      item.region.toolName ?? "tool",
      item.region.tokens,
      item.regionNumber,
      archivePath,
    );
  } else if (item.level === "compact") {
    const safePath = sanitizeTerminalInlineText(archivePath);
    const suffix = ` — recover via read: ${safePath} (region #${item.regionNumber})`;
    replacement = replacement.replace(/\]$/, `${suffix}]`);
  }
  const replacementTokens =
    item.level === "collapse" ? COLLAPSED_EXCHANGE_STUB_TOKENS : estimateTextTokens(replacement);
  const savedTokens = Math.max(0, item.region.tokens - replacementTokens);
  return { ...item, replacement, replacementTokens, savedTokens };
}

function stampArchivePathOnPlan(plan: ShakePlan, archivePath: string): ShakePlan {
  const items = plan.items.map((item) => stampArchivePathOnItem(item, archivePath));
  const tokensFreed = items.reduce((sum, item) => sum + item.savedTokens, 0);
  return {
    ...plan,
    items,
    tokensFreed,
    tokensAfter: Math.max(0, plan.tokensBefore - tokensFreed),
  };
}

function readEffectiveConfigSafe(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
  const teaHome = resolveTeaHome(env);
  const cwd = typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
  return { teaHome, effectiveCfg: resolveEffectiveConfigCached(teaHome, cwd, env).effective };
}

/** Pure dry-run preview of a shake plan and its prompt-cache break-even economics. */
export function previewSessionShake(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv = process.env,
  options: SessionShakeOptions = {},
): SessionShakePreview {
  const { teaHome, effectiveCfg } = readEffectiveConfigSafe(ctx, env);
  const mode = options.mode ?? "auto";
  const reason = options.reason ?? "manual";
  const config = options.config ?? resolveShakePresetForMode(mode, reason);
  const projected = projectActiveSessionMessages(ctx, {
    toolOutputClearing: effectiveCfg.compactionCache.toolOutputClearing,
    branchEntries: options.branchEntries,
  });
  const workingSet = collectShakeWorkingSet(projected.branchEntries, projected.effectiveMessages, teaHome);
  const cacheContext = collectShakeCacheContext(ctx, projected.branchEntries, {
    nowMs: options.nowMs,
    nearThreshold: options.nearThreshold,
  });
  const plan = planProgressiveShake(projected.effectiveMessages, config, {
    mode,
    workingSet,
    externalScores: options.externalScores,
    selectedRegionIds: options.selectedRegionIds,
  });
  const cacheImpact = evaluateShakeCacheImpact(plan, projected.effectiveMessages, cacheContext);
  return {
    plan,
    cacheImpact,
    effectiveMessages: projected.effectiveMessages,
    activeDeltas: projected.activeDeltas,
    workingSet,
    cacheContext,
  };
}

/**
 * Plans, archives redacted originals (when needed and enabled), appends a branch-scoped
 * `tea-shake-delta` entry, and notifies listeners via `TEA_SHAKE_CHANGED_EVENT`.
 */
export function executeSessionShake(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv = process.env,
  options: SessionShakeOptions = {},
): SessionShakeApplyResult {
  const preview = previewSessionShake(ctx, env, options);
  if (preview.plan.items.length === 0) {
    return { ...preview, applied: false };
  }

  const { teaHome, effectiveCfg } = readEffectiveConfigSafe(ctx, env);
  let archivePath: string | undefined;
  let finalPlan = preview.plan;

  if (effectiveCfg.compactionCache.archiveTranscript && planNeedsRecoveryArchive(preview.plan)) {
    const archived = writeShakeRecoveryArchive({
      teaHome,
      sessionId: resolveSessionId(ctx),
      plan: preview.plan,
    });
    if (archived) {
      archivePath = archived.path;
      finalPlan = stampArchivePathOnPlan(preview.plan, archived.path);
    }
  }

  const reason = options.reason ?? "manual";
  const delta = buildShakeDeltaFromPlan(finalPlan, reason, archivePath, options.nowMs ?? Date.now());
  if (!delta) return { ...preview, plan: finalPlan, applied: false, archivePath };

  pi.appendEntry(TEA_SHAKE_DELTA_ENTRY_TYPE, delta);
  pi.events?.emit?.(TEA_SHAKE_CHANGED_EVENT, {
    kind: "apply",
    deltaId: delta.deltaId,
    reason,
    tokensFreed: delta.tokensFreed,
  });

  const finalImpact = evaluateShakeCacheImpact(finalPlan, preview.effectiveMessages, preview.cacheContext);
  return {
    ...preview,
    plan: finalPlan,
    cacheImpact: finalImpact,
    activeDeltas: [...preview.activeDeltas, delta],
    applied: true,
    delta,
    archivePath,
  };
}

/** Losslessly undoes the most recent active shake delta along the current branch. */
export function executeSessionShakeUndo(pi: ExtensionAPI, ctx: ExtensionContext): SessionShakeUndoResult {
  const activeDeltas = readActiveShakeDeltas(getSessionBranchEntries(ctx));
  const target = activeDeltas.at(-1);
  if (!target) return { undone: false, remainingCount: 0 };
  pi.appendEntry(TEA_SHAKE_DELTA_ENTRY_TYPE, buildShakeUndoDelta(target.deltaId));
  pi.events?.emit?.(TEA_SHAKE_CHANGED_EVENT, {
    kind: "undo",
    targetDeltaId: target.deltaId,
  });
  return { undone: true, target, remainingCount: activeDeltas.length - 1 };
}
