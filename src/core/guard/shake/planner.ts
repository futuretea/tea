import { evaluateShakeCacheImpact } from "./cache-impact.js";
import { type ScanBranchResult, scanShakeRegions } from "./scan.js";
import {
  SHAKE_IMAGE_PLACEHOLDER,
  compactToolOutputSemantic,
  estimateTextTokens,
  formatCollapsedExchangeNote,
  formatShakeCompactFooter,
  formatShakeElidePlaceholder,
} from "./text-compact.js";
import {
  COLLAPSED_CALL_STUB_TOKENS,
  COLLAPSED_EXCHANGE_STUB_TOKENS,
  type ShakeActionLevel,
  type ShakeMode,
  type ShakePlan,
  type ShakePlannedItem,
  type ShakePresetConfig,
  type ShakeRegion,
  type ShakeWorkingSet,
} from "./types.js";

export { evaluateShakeCacheImpact };

const HIGH_RELEVANCE_THRESHOLD = 0.55;
const MIN_COMPACT_SAVINGS_RATIO = 0.35;
const MIN_COMPACT_SAVINGS_TOKENS = 48;
const UNBUDGETED_COMPACT_TOP_FRACTION = 0.3;

type ScoredRegion = ShakeRegion & { readonly score: number };

export interface PlanShakeOptions {
  readonly mode?: ShakeMode;
  readonly workingSet?: ShakeWorkingSet;
  readonly archivePath?: string;
  /** Optional external relevance scores in [0, 1] keyed by region.id (plugin hook for future semantic rankers). */
  readonly externalScores?: ReadonlyMap<string, number>;
  /** When set, restricts execution strictly to these region IDs (used by /context X-Ray manual picks). */
  readonly selectedRegionIds?: ReadonlySet<string>;
}

export function scoreShakeRegion(
  region: ShakeRegion,
  totalMessages: number,
  externalScores?: ReadonlyMap<string, number>,
): number {
  if (region.deadWeightReason === "superseded-read") return 0.04;
  if (region.deadWeightReason === "resolved-error") return 0.02;
  if (region.deadWeightReason === "redundant-listing") return 0.01;

  const ext = externalScores?.get(region.id);
  if (ext !== undefined && Number.isFinite(ext)) return Math.min(1, Math.max(0, ext));

  const denom = Math.max(1, totalMessages - 1);
  const recency = Math.min(1, Math.max(0, region.msgIndex / denom));
  let bonus = 0;
  if (region.kind === "toolResult" || region.kind === "toolExchange") {
    if (region.isError) bonus += 0.28;
    else if (region.toolName === "edit" || region.toolName === "write") bonus += 0.14;
  } else if (region.kind === "block" || region.kind === "prose") {
    bonus += region.role === "user" ? 0.16 : 0.06;
  }
  if (region.workingSetHit) bonus += 0.24;
  return Math.min(1, Math.max(0.06, 0.1 + 0.55 * recency + bonus));
}

function isRegionAllowedByMode(region: ShakeRegion, mode: ShakeMode): boolean {
  if (region.protectedReason) return false;
  switch (mode) {
    case "dead":
      return Boolean(region.deadWeightReason) && region.kind === "toolResult";
    case "tools":
      return region.kind === "toolResult" || region.kind === "toolExchange";
    case "thinking":
      return region.kind === "thinking";
    case "images":
      return region.kind === "image";
    case "auto":
      return true;
  }
}

interface MutableDecision {
  readonly region: ShakeRegion;
  readonly level: ShakeActionLevel;
  readonly replacement: string;
  readonly replacementTokens: number;
  readonly savedTokens: number;
  readonly score: number;
  readonly stage: 1 | 2 | 3 | 4;
}

class ShakePlannerState {
  readonly decisions = new Map<string, MutableDecision>();
  readonly collapsedToolCallIds = new Set<string>();
  currentTokens: number;
  stageReached: 0 | 1 | 2 | 3 | 4 = 0;

  constructor(
    readonly initialTokens: number,
    readonly allowCompact: boolean,
    readonly archivePath: string | undefined,
  ) {
    this.currentTokens = initialTokens;
  }

  private bumpStage(stage: 1 | 2 | 3 | 4): void {
    if (stage > this.stageReached) this.stageReached = stage;
  }

  tryCompact(region: ShakeRegion, score: number, stage: 2 | 4): boolean {
    if (!this.allowCompact || this.decisions.has(region.id)) return false;
    if (region.kind === "thinking" || region.kind === "image" || region.kind === "toolExchange") return false;
    if (region.toolCallId && this.collapsedToolCallIds.has(region.toolCallId)) return false;
    const compacted = compactToolOutputSemantic(region.toolName, region.originalText, {
      footer: (omitted) => formatShakeCompactFooter(omitted, region.tokens, 1, this.archivePath),
    });
    if (!compacted) return false;
    const replTokens = estimateTextTokens(compacted);
    const saved = region.tokens - replTokens;
    if (saved < MIN_COMPACT_SAVINGS_TOKENS || saved / Math.max(1, region.tokens) < MIN_COMPACT_SAVINGS_RATIO) {
      return false;
    }
    this.decisions.set(region.id, {
      region,
      level: "compact",
      replacement: compacted,
      replacementTokens: replTokens,
      savedTokens: saved,
      score,
      stage,
    });
    this.currentTokens = Math.max(0, this.currentTokens - saved);
    this.bumpStage(stage);
    return true;
  }

  tryElide(region: ShakeRegion, score: number, stage: 1 | 3 | 4): boolean {
    if (region.kind === "toolExchange") return false;
    if (region.toolCallId && this.collapsedToolCallIds.has(region.toolCallId)) return false;
    const prev = this.decisions.get(region.id);
    if (prev?.level === "elide") return false;

    const replacement =
      region.kind === "thinking"
        ? ""
        : region.kind === "image"
          ? SHAKE_IMAGE_PLACEHOLDER
          : formatShakeElidePlaceholder(region.tokens, region.label, 1, this.archivePath);
    const replTokens = replacement ? estimateTextTokens(replacement) : 0;
    const saved = Math.max(0, region.tokens - replTokens);
    const prevSaved = prev?.savedTokens ?? 0;
    if (saved <= prevSaved && region.kind !== "thinking") return false;

    this.decisions.set(region.id, {
      region,
      level: "elide",
      replacement,
      replacementTokens: replTokens,
      savedTokens: saved,
      score,
      stage,
    });
    this.currentTokens = Math.max(0, this.currentTokens - (saved - prevSaved));
    this.bumpStage(stage);
    return true;
  }

  tryCollapseExchange(region: ShakeRegion, score: number, stage: 3 | 4): boolean {
    if (region.kind !== "toolExchange" || !region.toolCallId) return false;
    if (this.collapsedToolCallIds.has(region.toolCallId)) return false;
    const trKey = `toolResult:${region.toolCallId}`;
    const prevTr = this.decisions.get(trKey);
    const prevSaved = prevTr?.savedTokens ?? 0;
    const note = formatCollapsedExchangeNote(region.toolName ?? "tool", region.tokens, 1, this.archivePath);
    const replacementTokens = Math.max(
      COLLAPSED_EXCHANGE_STUB_TOKENS,
      COLLAPSED_CALL_STUB_TOKENS + estimateTextTokens(note),
    );
    const totalSaved = Math.max(0, region.tokens - replacementTokens);
    if (totalSaved <= prevSaved) return false;
    if (prevTr) {
      this.currentTokens += prevTr.savedTokens;
      this.decisions.delete(trKey);
    }
    this.collapsedToolCallIds.add(region.toolCallId);
    this.decisions.set(region.id, {
      region,
      level: "collapse",
      replacement: note,
      replacementTokens,
      savedTokens: totalSaved,
      score,
      stage,
    });
    this.currentTokens = Math.max(0, this.currentTokens - totalSaved);
    this.bumpStage(stage);
    return true;
  }
}

function compareByShed(a: ScoredRegion, b: ScoredRegion): number {
  return Math.abs(a.score - b.score) > 1e-6 ? a.score - b.score : b.tokens - a.tokens;
}

function compareByDensity(a: ScoredRegion, b: ScoredRegion): number {
  const da = a.score / Math.max(1, Math.log2(Math.max(256, a.tokens) / 128));
  const db = b.score / Math.max(1, Math.log2(Math.max(256, b.tokens) / 128));
  return Math.abs(da - db) > 1e-6 ? da - db : compareByShed(a, b);
}

function runRelevanceBand(
  planner: ShakePlannerState,
  regular: readonly ScoredRegion[],
  exchanges: readonly ScoredRegion[],
  targetTokens: number,
): boolean {
  for (const r of regular) {
    if (planner.currentTokens <= targetTokens) return true;
    planner.tryCompact(r, r.score, 2);
  }
  for (const r of regular) {
    if (planner.currentTokens <= targetTokens) return true;
    planner.tryElide(r, r.score, 3);
  }
  for (const ex of exchanges) {
    if (planner.currentTokens <= targetTokens) return true;
    planner.tryCollapseExchange(ex, ex.score, 3);
  }
  return planner.currentTokens <= targetTokens;
}

function shedTailRegions(planner: ShakePlannerState, tail: readonly ScoredRegion[], targetTokens: number): void {
  for (const r of tail) {
    if (planner.currentTokens <= targetTokens) return;
    if (r.kind === "thinking") planner.tryElide(r, r.score, 4);
  }
  for (const r of tail) {
    if (planner.currentTokens <= targetTokens) return;
    if (r.kind === "toolExchange") planner.tryCollapseExchange(r, r.score, 4);
    else if (!planner.tryCompact(r, r.score, 4)) planner.tryElide(r, r.score, 4);
  }
}

function runStage4Escalation(
  planner: ShakePlannerState,
  scored: readonly ScoredRegion[],
  targetTokens: number,
  lastUserIdx: number,
  lastAssistantIdx: number,
  allowTailRelaxation: boolean,
): void {
  const safe = scored.filter((r) => r.msgIndex !== lastUserIdx && r.msgIndex !== lastAssistantIdx);
  const prose = safe.filter((r) => r.kind === "prose" && !r.inProtectTail).sort(compareByShed);
  for (const r of prose) {
    if (planner.currentTokens <= targetTokens) return;
    if (!planner.tryCompact(r, r.score, 4)) planner.tryElide(r, r.score, 4);
  }
  if (!allowTailRelaxation) return;
  const tail = safe.filter((r) => r.inProtectTail && r.kind !== "prose").sort(compareByShed);
  shedTailRegions(planner, tail, targetTokens);
}

function runBudgetedStages(
  planner: ShakePlannerState,
  scored: readonly ScoredRegion[],
  targetTokens: number,
  lastUserIdx: number,
  lastAssistantIdx: number,
  allowTailRelaxation: boolean,
): void {
  const outside = scored.filter((r) => !r.inProtectTail && r.kind !== "prose");
  const dead = outside.filter((r) => Boolean(r.deadWeightReason) && r.kind !== "toolExchange").sort(compareByShed);
  const thinking = outside.filter((r) => r.kind === "thinking" && r.tokens > 0).sort(compareByShed);
  const regular = outside.filter((r) => !r.deadWeightReason && r.kind !== "thinking" && r.kind !== "toolExchange").sort(compareByShed);
  const exchanges = outside.filter((r) => r.kind === "toolExchange").sort(compareByShed);

  for (const r of dead) planner.tryElide(r, r.score, 1);
  for (const r of thinking) {
    if (planner.currentTokens <= targetTokens) return;
    planner.tryElide(r, r.score, 1);
  }
  const lowRegular = regular.filter((r) => r.score < HIGH_RELEVANCE_THRESHOLD);
  const lowEx = exchanges.filter((r) => r.score < HIGH_RELEVANCE_THRESHOLD);
  if (runRelevanceBand(planner, lowRegular, lowEx, targetTokens)) return;

  const highRegular = regular.filter((r) => r.score >= HIGH_RELEVANCE_THRESHOLD).sort(compareByDensity);
  const highEx = exchanges.filter((r) => r.score >= HIGH_RELEVANCE_THRESHOLD).sort(compareByDensity);
  if (runRelevanceBand(planner, highRegular, highEx, targetTokens)) return;

  runStage4Escalation(planner, scored, targetTokens, lastUserIdx, lastAssistantIdx, allowTailRelaxation);
}

function shedUnbudgetedRegular(
  planner: ShakePlannerState,
  outside: readonly ScoredRegion[],
  allowCompact: boolean,
): void {
  const regular = outside
    .filter((r) => !r.deadWeightReason && r.kind !== "thinking" && r.kind !== "toolExchange")
    .sort((a, b) => a.score - b.score || b.tokens - a.tokens);
  const keepCompactCount = allowCompact ? Math.max(0, Math.round(regular.length * UNBUDGETED_COMPACT_TOP_FRACTION)) : 0;
  const elideCutoff = Math.max(0, regular.length - keepCompactCount);

  for (let i = 0; i < regular.length; i += 1) {
    const r = regular[i]!;
    if (i < elideCutoff) planner.tryElide(r, r.score, 3);
    else if (!planner.tryCompact(r, r.score, 2)) planner.tryElide(r, r.score, 3);
  }
  for (const ex of outside) {
    if (ex.kind === "toolExchange" && (ex.score < HIGH_RELEVANCE_THRESHOLD || ex.deadWeightReason)) {
      planner.tryCollapseExchange(ex, ex.score, 3);
    }
  }
}

function runUnbudgetedMode(
  planner: ShakePlannerState,
  scored: readonly ScoredRegion[],
  mode: ShakeMode,
  allowCompact: boolean,
): void {
  if (mode === "dead") {
    for (const r of scored) {
      if (r.deadWeightReason && r.kind === "toolResult") planner.tryElide(r, r.score, 1);
    }
    return;
  }
  const outside = scored.filter((r) => !r.inProtectTail && r.kind !== "prose");
  if (mode === "thinking" || mode === "images") {
    for (const r of outside) planner.tryElide(r, r.score, 1);
    return;
  }
  for (const r of outside) {
    if ((r.deadWeightReason && r.kind !== "toolExchange") || (r.kind === "thinking" && r.tokens > 0)) {
      planner.tryElide(r, r.score, 1);
    }
  }
  shedUnbudgetedRegular(planner, outside, allowCompact);
}

function attachCompanionSignedThinkingStrips(planner: ShakePlannerState, allRegions: readonly ShakeRegion[]): void {
  const touchedAssistants = new Set<number>();
  for (const d of planner.decisions.values()) {
    if ((d.region.kind === "block" || d.region.kind === "prose") && d.region.role === "assistant" && d.region.hasThinking) {
      touchedAssistants.add(d.region.msgIndex);
    } else if (d.region.kind === "toolExchange" && d.region.assistantMsgIndex !== undefined && d.region.hasThinking) {
      touchedAssistants.add(d.region.assistantMsgIndex);
    }
  }
  if (touchedAssistants.size === 0) return;
  for (const r of allRegions) {
    if (r.kind === "thinking" && !r.protectedReason && touchedAssistants.has(r.msgIndex) && !planner.decisions.has(r.id)) {
      planner.tryElide(r, 0, 1);
    }
  }
}

function renumberFinalItems(decisions: Iterable<MutableDecision>, archivePath: string | undefined): ShakePlannedItem[] {
  const sorted = [...decisions].sort((a, b) => a.region.msgIndex - b.region.msgIndex || a.region.id.localeCompare(b.region.id));
  let regionNumber = 0;
  return sorted.map((d) => {
    const needsRecovery = d.region.kind !== "thinking" && d.region.kind !== "image";
    const num = needsRecovery ? (regionNumber += 1) : 0;
    let replacement = d.replacement;
    if (needsRecovery && num > 1) {
      if (d.level === "elide") replacement = formatShakeElidePlaceholder(d.region.tokens, d.region.label, num, archivePath);
      else if (d.level === "collapse") replacement = formatCollapsedExchangeNote(d.region.toolName ?? "tool", d.region.tokens, num, archivePath);
      else if (d.level === "compact") replacement = replacement.replace(/\(region #1\)\]$/, `(region #${num})]`);
    }
    return {
      region: d.region,
      level: d.level,
      replacement,
      replacementTokens: d.replacementTokens,
      savedTokens: d.savedTokens,
      score: d.score,
      stage: d.stage,
      regionNumber: num,
    };
  });
}

function tallyPlannedItems(items: readonly ShakePlannedItem[]) {
  const counts = {
    tokensFreed: 0,
    deadWeightDropped: 0,
    toolResultsCompacted: 0,
    toolResultsElided: 0,
    exchangesCollapsed: 0,
    blocksCompacted: 0,
    blocksElided: 0,
    proseCompacted: 0,
    proseElided: 0,
    thinkingTurnsDropped: 0,
    imagesDropped: 0,
    earliest: Number.POSITIVE_INFINITY,
  };
  for (const item of items) {
    counts.tokensFreed += item.savedTokens;
    const idx = item.region.assistantMsgIndex !== undefined
      ? Math.min(item.region.assistantMsgIndex, item.region.msgIndex)
      : item.region.msgIndex;
    if (idx < counts.earliest) counts.earliest = idx;
    if (item.region.deadWeightReason) counts.deadWeightDropped += 1;
    if (item.region.kind === "toolResult") {
      if (item.level === "compact") counts.toolResultsCompacted += 1;
      else counts.toolResultsElided += 1;
    } else if (item.region.kind === "toolExchange") counts.exchangesCollapsed += 1;
    else if (item.region.kind === "block") {
      if (item.level === "compact") counts.blocksCompacted += 1;
      else counts.blocksElided += 1;
    } else if (item.region.kind === "prose") {
      if (item.level === "compact") counts.proseCompacted += 1;
      else counts.proseElided += 1;
    } else if (item.region.kind === "thinking") counts.thinkingTurnsDropped += 1;
    else if (item.region.kind === "image") counts.imagesDropped += item.region.blockCount ?? 1;
  }
  return counts;
}

function buildPlanSummary(
  mode: ShakeMode,
  tokensBefore: number,
  stageReached: 0 | 1 | 2 | 3 | 4,
  items: readonly ShakePlannedItem[],
  candidates: readonly ScoredRegion[],
  protectedCount: number,
): ShakePlan {
  const c = tallyPlannedItems(items);
  return {
    mode,
    items,
    candidates,
    protectedCount,
    tokensBefore,
    tokensAfter: Math.max(0, tokensBefore - c.tokensFreed),
    tokensFreed: c.tokensFreed,
    stageReached: items.length > 0 ? stageReached : 0,
    deadWeightDropped: c.deadWeightDropped,
    toolResultsCompacted: c.toolResultsCompacted,
    toolResultsElided: c.toolResultsElided,
    exchangesCollapsed: c.exchangesCollapsed,
    blocksCompacted: c.blocksCompacted,
    blocksElided: c.blocksElided,
    proseCompacted: c.proseCompacted,
    proseElided: c.proseElided,
    thinkingTurnsDropped: c.thinkingTurnsDropped,
    imagesDropped: c.imagesDropped,
    earliestAffectedMsgIndex: Number.isFinite(c.earliest) ? c.earliest : -1,
  };
}

/** Plans a progressive shake directly from a precomputed branch scan to avoid redundant scans. */
export function planProgressiveShakeFromScan(
  scan: ScanBranchResult,
  config: ShakePresetConfig,
  options: PlanShakeOptions = {},
): ShakePlan {
  const mode = options.mode ?? "auto";
  const scoredAll = scan.regions
    .filter((r) => isRegionAllowedByMode(r, mode))
    .map((r) => ({ ...r, score: scoreShakeRegion(r, scan.messageTokens.length, options.externalScores) }));

  const planner = new ShakePlannerState(scan.totalTokens, config.compactStage !== false, options.archivePath);

  if (options.selectedRegionIds) {
    for (const r of scoredAll) {
      if (!options.selectedRegionIds.has(r.id)) continue;
      if (r.kind === "toolExchange") planner.tryCollapseExchange(r, r.score, 3);
      else if (r.deadWeightReason || r.kind === "thinking" || r.kind === "image") planner.tryElide(r, r.score, 1);
      else if (!planner.tryCompact(r, r.score, 2)) planner.tryElide(r, r.score, 3);
    }
  } else if (typeof config.targetTokens === "number" && Number.isFinite(config.targetTokens)) {
    runBudgetedStages(
      planner,
      scoredAll,
      Math.max(0, config.targetTokens),
      scan.lastUserMsgIndex,
      scan.lastAssistantMsgIndex,
      Boolean(config.allowTailRelaxation),
    );
  } else {
    runUnbudgetedMode(planner, scoredAll, mode, config.compactStage !== false);
  }

  attachCompanionSignedThinkingStrips(planner, scan.regions);
  const items = renumberFinalItems(planner.decisions.values(), options.archivePath);
  const rawPlan = buildPlanSummary(mode, scan.totalTokens, planner.stageReached, items, scoredAll, scan.protectedCount);
  if (!options.selectedRegionIds && rawPlan.tokensFreed < config.minSavings) {
    return buildPlanSummary(mode, scan.totalTokens, 0, [], scoredAll, scan.protectedCount);
  }
  return rawPlan;
}

export function planProgressiveShake(
  messages: readonly unknown[],
  config: ShakePresetConfig,
  options: PlanShakeOptions = {},
): ShakePlan {
  const scan = scanShakeRegions(messages, config, options.workingSet);
  return planProgressiveShakeFromScan(scan, config, options);
}
