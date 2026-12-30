import { CACHE_MISS_NOISE_FLOOR_TOKENS } from "../context/usage-analytics.js";
import type { PrefixDriftKind } from "../prefix-fingerprint.js";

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
}

function addUsageRecord(totals: FooterUsageTotals, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const u = usage as {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    cost?: { total?: unknown } | unknown;
  };
  if (typeof u.input === "number") totals.input += u.input;
  if (typeof u.output === "number") totals.output += u.output;
  if (typeof u.cacheRead === "number") totals.cacheRead += u.cacheRead;
  if (typeof u.cacheWrite === "number") totals.cacheWrite += u.cacheWrite;
  const costObj = u.cost as { total?: unknown } | undefined;
  if (typeof costObj?.total === "number") totals.cost += costObj.total;
}

function numPositive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function readPromptSplit(usage: Record<string, unknown>): {
  readonly promptTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
} {
  const input = numPositive(usage.input);
  const cacheRead = numPositive(usage.cacheRead);
  const cacheWrite = numPositive(usage.cacheWrite);
  return { promptTokens: input + cacheRead + cacheWrite, cacheRead, cacheWrite };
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

function isAvoidableStepMiss(
  prevPrompt: number | undefined,
  prevModelKey: string | undefined,
  modelKey: string,
  modelsReportingCache: Set<string>,
  promptTokens: number,
  cacheRead: number,
): boolean {
  if (prevPrompt === undefined) return false;
  const modelChanged = prevModelKey !== undefined && prevModelKey !== modelKey;
  const curReports = modelsReportingCache.has(modelKey);
  const prevReports = prevModelKey !== undefined && modelsReportingCache.has(prevModelKey);
  if (!(modelChanged ? curReports || prevReports : curReports)) return false;
  return Math.min(prevPrompt, promptTokens) - cacheRead > CACHE_MISS_NOISE_FLOOR_TOKENS;
}

function applyMainCacheStep(
  totals: FooterUsageTotals,
  modelKey: string,
  promptTokens: number,
  cacheRead: number,
  cacheWrite: number,
): void {
  const models = totals._cacheReportingModels ?? (totals._cacheReportingModels = new Set<string>());
  if (cacheRead > 0 || cacheWrite > 0) models.add(modelKey);

  const nextPrompt = (totals.mainPromptTokens ?? 0) + promptTokens;
  const nextRead = (totals.mainCacheRead ?? 0) + cacheRead;
  const nextWrite = (totals.mainCacheWrite ?? 0) + cacheWrite;
  totals.mainPromptTokens = nextPrompt;
  totals.mainCacheRead = nextRead;
  totals.mainCacheWrite = nextWrite;
  totals.mainRequestCount = (totals.mainRequestCount ?? 0) + 1;

  const modelReportsCache = models.has(modelKey);
  const prevPrompt = totals._prevMainPromptTokens;
  totals.latestCacheHitRate = modelReportsCache ? (cacheRead / promptTokens) * 100 : undefined;
  totals.mainCacheHitRate = nextRead > 0 || nextWrite > 0 ? (nextRead / nextPrompt) * 100 : undefined;
  totals.latestStepCold = prevPrompt === undefined && cacheRead === 0 && cacheWrite > 0;
  totals.latestStepAvoidableMiss = isAvoidableStepMiss(
    prevPrompt,
    totals._prevMainModelKey,
    modelKey,
    models,
    promptTokens,
    cacheRead,
  );
  totals.latestPrefixDrift = undefined;
  totals._prevMainPromptTokens = promptTokens;
  totals._prevMainModelKey = modelKey;
}

function updateMainCacheTotals(totals: FooterUsageTotals, message: Record<string, unknown>): void {
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  const usage = message.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return;
  const { promptTokens, cacheRead, cacheWrite } = readPromptSplit(usage);
  if (promptTokens > 0) applyMainCacheStep(totals, readMessageModelKey(message), promptTokens, cacheRead, cacheWrite);
}

function applyUsageEntry(totals: FooterUsageTotals, entry: Record<string, unknown>): void {
  addUsageRecord(totals, entry.usage);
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
    addUsageRecord(totals, rec.usage);
    updateMainCacheTotals(totals, rec);
  } else if (rec.role === "toolResult") {
    addUsageRecord(totals, rec.usage);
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
      addUsageRecord(totals, entry.usage);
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
