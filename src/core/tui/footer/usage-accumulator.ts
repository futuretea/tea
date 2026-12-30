import { CACHE_MISS_NOISE_FLOOR_TOKENS } from "../context/usage-analytics.js";
import type { PrefixDriftKind } from "../prefix-fingerprint.js";

const MAX_FOOTER_CACHE_STEPS = 10;

export interface FooterCacheStepSample {
  readonly hitRate?: number;
  readonly cold?: boolean;
  readonly avoidableMiss?: boolean;
}

export interface FooterUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  latestCacheHitRate?: number;
  /** Cumulative prompt input tokens from valid main-conversation assistant steps only. */
  mainPromptTokens?: number;
  /** Cumulative cache-read tokens from valid main-conversation assistant steps only. */
  mainCacheRead?: number;
  /** Cumulative cache-write tokens from valid main-conversation assistant steps only. */
  mainCacheWrite?: number;
  /** Cumulative main-conversation cache hit rate (0..100) when cache activity exists. */
  mainCacheHitRate?: number;
  /** Number of valid main-conversation assistant steps counted. */
  mainRequestCount?: number;
  /** Cumulative tokens billed to sidecar activities (subagents, advisor, compaction, btw, tool results). */
  sidecarTokens?: number;
  /** Cumulative cost billed to sidecar activities. */
  sidecarCost?: number;
  /** Number of sidecar usage records counted. */
  sidecarRequestCount?: number;
  /** Conservative real USD saved by prompt cache reads, computed only from reported provider rates. */
  cacheSavedUsd?: number;
  /** Missed prompt tokens on the latest avoidable cache miss, if any. */
  latestMissTokens?: number;
  /** Bounded recent main-conversation cache step samples for footer trend sparklines. */
  recentCacheSteps?: FooterCacheStepSample[];
  /** True when the latest valid main assistant step is a cold start (first step / post-compaction). */
  latestStepCold?: boolean;
  /** True when the latest valid main assistant step suffered an avoidable cache miss (> noise floor). */
  latestStepAvoidableMiss?: boolean;
  /** Prefix drift recorded on the latest turn timing entry, if any. */
  latestPrefixDrift?: PrefixDriftKind;
  /** Internal incremental baseline for avoidable miss detection across appends. */
  _prevMainPromptTokens?: number;
  _prevMainModelKey?: string;
  _cacheReportingModels?: Set<string>;
  _knownInputRateByModel?: Map<string, number>;
  _knownCacheReadRateByModel?: Map<string, number>;
}

function numPositive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function numOrZero(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function recordSidecarTotals(
  totals: FooterUsageTotals,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  costTotal: number,
): void {
  const posTokens = numPositive(input) + numPositive(output) + numPositive(cacheRead) + numPositive(cacheWrite);
  const posCost = numPositive(costTotal);
  if (posTokens <= 0 && posCost <= 0) return;
  totals.sidecarTokens = (totals.sidecarTokens ?? 0) + posTokens;
  totals.sidecarCost = (totals.sidecarCost ?? 0) + posCost;
  totals.sidecarRequestCount = (totals.sidecarRequestCount ?? 0) + 1;
}

function addUsageRecord(totals: FooterUsageTotals, usage: unknown, isSidecar = false): void {
  if (!usage || typeof usage !== "object") return;
  const u = usage as {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    cost?: { total?: unknown } | unknown;
  };
  const input = numOrZero(u.input);
  const output = numOrZero(u.output);
  const cacheRead = numOrZero(u.cacheRead);
  const cacheWrite = numOrZero(u.cacheWrite);
  const costObj = u.cost as { total?: unknown } | undefined;
  const costTotal = numOrZero(costObj?.total);

  totals.input += input;
  totals.output += output;
  totals.cacheRead += cacheRead;
  totals.cacheWrite += cacheWrite;
  totals.cost += costTotal;
  if (isSidecar) recordSidecarTotals(totals, input, output, cacheRead, cacheWrite, costTotal);
}

interface ParsedPromptCostSplit {
  readonly input: number;
  readonly promptTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly costInput: number;
  readonly costCacheRead: number;
}

function readPromptSplit(usage: Record<string, unknown>): ParsedPromptCostSplit {
  const input = numPositive(usage.input);
  const cacheRead = numPositive(usage.cacheRead);
  const cacheWrite = numPositive(usage.cacheWrite);
  const costObj = usage.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>) : undefined;
  return {
    input,
    promptTokens: input + cacheRead + cacheWrite,
    cacheRead,
    cacheWrite,
    costInput: numPositive(costObj?.input),
    costCacheRead: numPositive(costObj?.cacheRead),
  };
}

function readMessageModelKey(rec: Record<string, unknown>): string {
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const model =
    (typeof rec.responseModel === "string" && rec.responseModel.trim())
    || (typeof rec.model === "string" && rec.model.trim())
    || "";
  if (provider && model) return `${provider}/${model}`;
  return model || provider || "default";
}

function computeAvoidableMissTokens(
  prevPrompt: number | undefined,
  prevModelKey: string | undefined,
  modelKey: string,
  modelsReportingCache: Set<string>,
  promptTokens: number,
  cacheRead: number,
): number {
  if (prevPrompt === undefined) return 0;
  const modelChanged = prevModelKey !== undefined && prevModelKey !== modelKey;
  const curReports = modelsReportingCache.has(modelKey);
  const prevReports = prevModelKey !== undefined && modelsReportingCache.has(prevModelKey);
  if (!(modelChanged ? curReports || prevReports : curReports)) return 0;
  const missed = Math.min(prevPrompt, promptTokens) - cacheRead;
  return missed > CACHE_MISS_NOISE_FLOOR_TOKENS ? missed : 0;
}

function resolveEffectiveInputRate(totals: FooterUsageTotals, modelKey: string, split: ParsedPromptCostSplit): number | undefined {
  if (split.input > 0 && split.costInput > 0) {
    const rate = split.costInput / split.input;
    (totals._knownInputRateByModel ?? (totals._knownInputRateByModel = new Map<string, number>())).set(modelKey, rate);
    return rate;
  }
  return totals._knownInputRateByModel?.get(modelKey);
}

function resolveEffectiveReadRate(totals: FooterUsageTotals, modelKey: string, split: ParsedPromptCostSplit): number | undefined {
  if (split.cacheRead > 0 && split.costCacheRead > 0) {
    const rate = split.costCacheRead / split.cacheRead;
    (totals._knownCacheReadRateByModel ?? (totals._knownCacheReadRateByModel = new Map<string, number>())).set(modelKey, rate);
    return rate;
  }
  return totals._knownCacheReadRateByModel?.get(modelKey);
}

function recordRealCacheSavings(totals: FooterUsageTotals, modelKey: string, split: ParsedPromptCostSplit): void {
  const inputRate = resolveEffectiveInputRate(totals, modelKey, split);
  const readRate = resolveEffectiveReadRate(totals, modelKey, split);
  if (split.cacheRead > 0 && inputRate !== undefined && readRate !== undefined && inputRate > readRate) {
    totals.cacheSavedUsd = (totals.cacheSavedUsd ?? 0) + split.cacheRead * (inputRate - readRate);
  }
}

function pushCacheStepSample(totals: FooterUsageTotals, hitRate: number | undefined, cold: boolean, avoidableMiss: boolean): void {
  const sample: FooterCacheStepSample = {
    ...(hitRate !== undefined ? { hitRate } : {}),
    ...(cold ? { cold: true } : {}),
    ...(avoidableMiss ? { avoidableMiss: true } : {}),
  };
  const steps = totals.recentCacheSteps ?? (totals.recentCacheSteps = []);
  steps.push(sample);
  if (steps.length > MAX_FOOTER_CACHE_STEPS) {
    steps.splice(0, steps.length - MAX_FOOTER_CACHE_STEPS);
  }
}

function applyMainCacheStep(
  totals: FooterUsageTotals,
  modelKey: string,
  split: ParsedPromptCostSplit,
): void {
  const { promptTokens, cacheRead, cacheWrite } = split;
  const models = totals._cacheReportingModels ?? (totals._cacheReportingModels = new Set<string>());
  if (cacheRead > 0 || cacheWrite > 0) models.add(modelKey);
  recordRealCacheSavings(totals, modelKey, split);

  const nextPrompt = (totals.mainPromptTokens ?? 0) + promptTokens;
  const nextRead = (totals.mainCacheRead ?? 0) + cacheRead;
  const nextWrite = (totals.mainCacheWrite ?? 0) + cacheWrite;
  totals.mainPromptTokens = nextPrompt;
  totals.mainCacheRead = nextRead;
  totals.mainCacheWrite = nextWrite;
  totals.mainRequestCount = (totals.mainRequestCount ?? 0) + 1;

  const prevPrompt = totals._prevMainPromptTokens;
  const hitRate = models.has(modelKey) ? (cacheRead / promptTokens) * 100 : undefined;
  const isCold = prevPrompt === undefined && cacheRead === 0 && cacheWrite > 0;
  const missedTokens = computeAvoidableMissTokens(
    prevPrompt, totals._prevMainModelKey, modelKey, models, promptTokens, cacheRead,
  );
  const avoidableMiss = missedTokens > 0;

  totals.latestCacheHitRate = hitRate;
  totals.mainCacheHitRate = nextRead > 0 || nextWrite > 0 ? (nextRead / nextPrompt) * 100 : undefined;
  totals.latestStepCold = isCold;
  totals.latestStepAvoidableMiss = avoidableMiss;
  totals.latestMissTokens = avoidableMiss ? missedTokens : undefined;
  totals.latestPrefixDrift = undefined;
  pushCacheStepSample(totals, hitRate, isCold, avoidableMiss);
  totals._prevMainPromptTokens = promptTokens;
  totals._prevMainModelKey = modelKey;
}

function updateMainCacheTotals(totals: FooterUsageTotals, message: Record<string, unknown>): void {
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  const usage = message.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return;
  const split = readPromptSplit(usage);
  if (split.promptTokens > 0) applyMainCacheStep(totals, readMessageModelKey(message), split);
}

function applyUsageEntry(totals: FooterUsageTotals, entry: Record<string, unknown>): void {
  addUsageRecord(totals, entry.usage, true);
  if (entry.kind !== "cache_warm" || !entry.usage || typeof entry.usage !== "object") return;
  const { promptTokens } = readPromptSplit(entry.usage as Record<string, unknown>);
  if (promptTokens <= 0) return;
  const modelKey = readMessageModelKey(entry);
  const models = totals._cacheReportingModels ?? (totals._cacheReportingModels = new Set<string>());
  models.add(modelKey);
  totals._prevMainPromptTokens = promptTokens;
  totals._prevMainModelKey = modelKey;
}

function applyCustomEntry(totals: FooterUsageTotals, entry: Record<string, unknown>): void {
  if (entry.customType !== "tea-turn-timing") return;
  const drift = (entry.data as { prefixDrift?: unknown } | undefined)?.prefixDrift;
  if (drift === "system" || drift === "tools" || drift === "system+tools") {
    totals.latestPrefixDrift = drift;
  }
}

function applyMessageEntry(totals: FooterUsageTotals, message: unknown): void {
  if (!message || typeof message !== "object") return;
  const rec = message as Record<string, unknown>;
  if (rec.role === "assistant") {
    addUsageRecord(totals, rec.usage, false);
    updateMainCacheTotals(totals, rec);
  } else if (rec.role === "toolResult") {
    addUsageRecord(totals, rec.usage, true);
  }
}

export function accumulateSessionUsageEntries(
  totals: FooterUsageTotals,
  entries: ReadonlyArray<unknown>,
  startIndex = 0,
): FooterUsageTotals {
  for (let i = Math.max(0, startIndex); i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.type === "branch_summary" || entry.type === "compaction") {
      addUsageRecord(totals, entry.usage, true);
      totals._prevMainPromptTokens = undefined;
    } else if (entry.type === "usage") {
      applyUsageEntry(totals, entry);
    } else if (entry.type === "custom") {
      applyCustomEntry(totals, entry);
    } else if (entry.type === "message") {
      applyMessageEntry(totals, entry.message);
    }
  }
  return totals;
}

export function extractSessionUsageTotals(entries: ReadonlyArray<unknown>): FooterUsageTotals {
  return accumulateSessionUsageEntries({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, entries, 0);
}
