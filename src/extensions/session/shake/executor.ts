import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { evaluateShakeCacheImpact, planProgressiveShakeFromScan } from "../../../core/guard/shake/planner.js";
import {
  buildShakeDeltaFromPlan,
  buildShakeUndoDelta,
  readActiveShakeDeltas,
} from "../../../core/guard/shake/project.js";
import { type ScanBranchResult, scanShakeRegions } from "../../../core/guard/shake/scan.js";
import {
  estimateTextTokens,
  formatCollapsedExchangeNote,
  formatShakeElidePlaceholder,
} from "../../../core/guard/shake/text-compact.js";
import {
  COLLAPSED_CALL_STUB_TOKENS,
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
import {
  planNeedsRecoveryArchive,
  planShakeRecoveryArchiveTarget,
  writeShakeRecoveryArchive,
} from "./archive.js";
import {
  collectShakeCacheContext,
  collectShakeWorkingSet,
  projectActiveSessionMessages,
} from "./context-collector.js";

export interface SessionShakeSnapshot {
  readonly teaHome: string;
  readonly archiveTranscript: boolean;
  readonly branchEntries: readonly unknown[];
  readonly effectiveMessages: readonly unknown[];
  readonly activeDeltas: readonly ShakeApplyDeltaData[];
  readonly workingSet: ShakeWorkingSet;
  readonly cacheContext: ShakeCacheContext;
}

export interface SessionShakeOptions {
  readonly mode?: ShakeMode;
  readonly config?: ShakePresetConfig;
  readonly reason?: ShakeTriggerReason;
  readonly selectedRegionIds?: ReadonlySet<string>;
  readonly externalScores?: ReadonlyMap<string, number>;
  readonly nowMs?: number;
  readonly nearThreshold?: boolean;
  readonly branchEntries?: readonly unknown[];
  readonly cacheContext?: ShakeCacheContext;
  readonly snapshot?: SessionShakeSnapshot;
}

export interface SessionShakePreview {
  readonly plan: ShakePlan;
  readonly cacheImpact: ShakeCacheImpact;
  readonly effectiveMessages: readonly unknown[];
  readonly activeDeltas: readonly ShakeApplyDeltaData[];
  readonly workingSet: ShakeWorkingSet;
  readonly cacheContext: ShakeCacheContext;
}

export interface CommitSessionShakeOptions {
  readonly reason?: ShakeTriggerReason;
  readonly nowMs?: number;
  readonly teaHome?: string;
  readonly archiveTranscript?: boolean;
  /**
   * Re-checks the finalized (post-archive-stamped) plan before writing any archive file or
   * committing a `tea-shake-delta` entry. Returning false aborts with zero side effects.
   */
  readonly validateFinalPlan?: (finalPlan: ShakePlan) => boolean;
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
    item.level === "collapse"
      ? Math.max(COLLAPSED_EXCHANGE_STUB_TOKENS, COLLAPSED_CALL_STUB_TOKENS + estimateTextTokens(replacement))
      : estimateTextTokens(replacement);
  const savedTokens = Math.max(0, item.region.tokens - replacementTokens);
  return { ...item, replacement, replacementTokens, savedTokens };
}

function stampArchivePathOnPlan(plan: ShakePlan, archivePath: string): ShakePlan {
  const items = plan.items.map((item) => stampArchivePathOnItem(item, archivePath));
  const netDelta = items.reduce((sum, item) => sum + (item.region.tokens - item.replacementTokens), 0);
  const tokensFreed = Math.max(0, netDelta);
  return {
    ...plan,
    items,
    tokensFreed,
    tokensAfter: Math.max(0, plan.tokensBefore - netDelta),
  };
}

function readEffectiveConfigSafe(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
  const teaHome = resolveTeaHome(env);
  const cwd = typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
  return { teaHome, effectiveCfg: resolveEffectiveConfigCached(teaHome, cwd, env).effective };
}

/** Collects one branch projection, working set, and cache telemetry snapshot for reuse across planning and commit. */
export function collectSessionShakeSnapshot(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv = process.env,
  options: Pick<SessionShakeOptions, "branchEntries" | "cacheContext" | "nowMs" | "nearThreshold"> = {},
): SessionShakeSnapshot {
  const { teaHome, effectiveCfg } = readEffectiveConfigSafe(ctx, env);
  const projected = projectActiveSessionMessages(ctx, {
    toolOutputClearing: effectiveCfg.compactionCache.toolOutputClearing,
    branchEntries: options.branchEntries,
  });
  const workingSet = collectShakeWorkingSet(projected.branchEntries, projected.effectiveMessages, teaHome);
  const cacheContext =
    options.cacheContext ??
    collectShakeCacheContext(ctx, projected.branchEntries, {
      nowMs: options.nowMs,
      nearThreshold: options.nearThreshold,
    });
  return {
    teaHome,
    archiveTranscript: effectiveCfg.compactionCache.archiveTranscript,
    branchEntries: projected.branchEntries,
    effectiveMessages: projected.effectiveMessages,
    activeDeltas: projected.activeDeltas,
    workingSet,
    cacheContext,
  };
}

/** Builds a dry-run preview from an already-computed context snapshot and branch scan without rescanning. */
export function buildSessionShakePreviewFromScan(
  snapshot: SessionShakeSnapshot,
  scan: ScanBranchResult,
  config: ShakePresetConfig,
  options: Pick<SessionShakeOptions, "mode" | "externalScores" | "selectedRegionIds"> = {},
): SessionShakePreview {
  const mode = options.mode ?? "auto";
  const plan = planProgressiveShakeFromScan(scan, config, {
    mode,
    workingSet: snapshot.workingSet,
    externalScores: options.externalScores,
    selectedRegionIds: options.selectedRegionIds,
  });
  const cacheImpact = evaluateShakeCacheImpact(plan, snapshot.effectiveMessages, snapshot.cacheContext);
  return {
    plan,
    cacheImpact,
    effectiveMessages: snapshot.effectiveMessages,
    activeDeltas: snapshot.activeDeltas,
    workingSet: snapshot.workingSet,
    cacheContext: snapshot.cacheContext,
  };
}

/** Pure dry-run preview of a shake plan and its prompt-cache break-even economics. */
export function previewSessionShake(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv = process.env,
  options: SessionShakeOptions = {},
): SessionShakePreview {
  const snapshot = options.snapshot ?? collectSessionShakeSnapshot(ctx, env, options);
  const mode = options.mode ?? "auto";
  const reason = options.reason ?? "manual";
  const config = options.config ?? resolveShakePresetForMode(mode, reason);
  const scan = scanShakeRegions(snapshot.effectiveMessages, config, snapshot.workingSet);
  return buildSessionShakePreviewFromScan(snapshot, scan, config, options);
}

interface FinalizedShakeCommit {
  readonly plan: ShakePlan;
  readonly delta?: ShakeApplyDeltaData;
  readonly archivePath?: string;
}

function finalizeShakePlanAndArchive(args: {
  readonly ctx: ExtensionContext;
  readonly teaHome: string;
  readonly archiveTranscript: boolean;
  readonly previewPlan: ShakePlan;
  readonly reason: ShakeTriggerReason;
  readonly nowMs: number;
  readonly validateFinalPlan?: (finalPlan: ShakePlan) => boolean;
}): FinalizedShakeCommit {
  const { ctx, teaHome, archiveTranscript, previewPlan, reason, nowMs, validateFinalPlan } = args;
  if (archiveTranscript && planNeedsRecoveryArchive(previewPlan)) {
    const sessionId = resolveSessionId(ctx);
    const target = planShakeRecoveryArchiveTarget(teaHome, sessionId, new Date(nowMs));
    const candidatePlan = stampArchivePathOnPlan(previewPlan, target.path);
    if (validateFinalPlan && !validateFinalPlan(candidatePlan)) {
      return { plan: candidatePlan };
    }
    const candidateDelta = buildShakeDeltaFromPlan(candidatePlan, reason, target.path, nowMs);
    if (!candidateDelta) {
      return { plan: candidatePlan };
    }
    const archived = writeShakeRecoveryArchive({
      teaHome,
      sessionId,
      plan: candidatePlan,
      fileName: target.fileName,
      createdAt: target.createdAt,
    });
    if (archived) {
      return { plan: candidatePlan, delta: candidateDelta, archivePath: archived.path };
    }
  }

  if (validateFinalPlan && !validateFinalPlan(previewPlan)) {
    return { plan: previewPlan };
  }
  const delta = buildShakeDeltaFromPlan(previewPlan, reason, undefined, nowMs);
  return delta ? { plan: previewPlan, delta } : { plan: previewPlan };
}

/**
 * Commits an already-planned shake preview: stamps recovery archive references, runs optional
 * post-archive budget validation BEFORE writing the archive or appending `tea-shake-delta`,
 * and emits `TEA_SHAKE_CHANGED_EVENT` only when committed.
 */
export function commitSessionShakePreview(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  preview: SessionShakePreview,
  options: CommitSessionShakeOptions = {},
): SessionShakeApplyResult {
  if (preview.plan.items.length === 0) {
    return { ...preview, applied: false };
  }

  const resolved =
    options.teaHome !== undefined && options.archiveTranscript !== undefined
      ? { teaHome: options.teaHome, archiveTranscript: options.archiveTranscript }
      : (() => {
          const cfg = readEffectiveConfigSafe(ctx, env);
          return { teaHome: cfg.teaHome, archiveTranscript: cfg.effectiveCfg.compactionCache.archiveTranscript };
        })();

  const reason = options.reason ?? "manual";
  const nowMs = options.nowMs ?? Date.now();
  const finalized = finalizeShakePlanAndArchive({
    ctx,
    teaHome: resolved.teaHome,
    archiveTranscript: resolved.archiveTranscript,
    previewPlan: preview.plan,
    reason,
    nowMs,
    validateFinalPlan: options.validateFinalPlan,
  });

  if (!finalized.delta) {
    return { ...preview, plan: finalized.plan, applied: false, archivePath: finalized.archivePath };
  }

  pi.appendEntry(TEA_SHAKE_DELTA_ENTRY_TYPE, finalized.delta);
  pi.events?.emit?.(TEA_SHAKE_CHANGED_EVENT, {
    kind: "apply",
    deltaId: finalized.delta.deltaId,
    reason,
    tokensFreed: finalized.delta.tokensFreed,
  });

  const finalImpact = evaluateShakeCacheImpact(finalized.plan, preview.effectiveMessages, preview.cacheContext);
  return {
    ...preview,
    plan: finalized.plan,
    cacheImpact: finalImpact,
    activeDeltas: [...preview.activeDeltas, finalized.delta],
    applied: true,
    delta: finalized.delta,
    archivePath: finalized.archivePath,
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
  const snapshot = options.snapshot ?? collectSessionShakeSnapshot(ctx, env, options);
  const preview = previewSessionShake(ctx, env, { ...options, snapshot });
  return commitSessionShakePreview(pi, ctx, env, preview, {
    reason: options.reason,
    nowMs: options.nowMs,
    teaHome: snapshot.teaHome,
    archiveTranscript: snapshot.archiveTranscript,
  });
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
