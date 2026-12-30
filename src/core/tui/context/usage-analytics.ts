import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { PrefixDriftKind } from "../prefix-fingerprint.js";

/** Prompt-cache TTL threshold aligned with Anthropic default 5m cache TTL. */
export const CACHE_IDLE_TTL_MS = 5 * 60 * 1000;
/** Per-step misses at or below this floor are treated as cache breakpoint granularity noise. */
export const CACHE_MISS_NOISE_FLOOR_TOKENS = 1024;
const MAX_RECENT_CACHE_STEPS = 16;

export interface SessionTokenTotals {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly promptTokens: number;
  readonly uncachedInput: number;
  readonly output: number;
  readonly totalTokens: number;
  readonly cost: number;
}

export interface SessionCacheWasteSummary {
  readonly missedTokens: number;
  readonly missedCost: number;
  readonly missCount: number;
  readonly latestMissTokens?: number;
  readonly latestMissReason?: string;
}

export interface SessionCacheStepSample {
  readonly index: number;
  readonly modelKey: string;
  readonly promptTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly outputTokens: number;
  readonly hitRate: number | undefined;
  readonly cold: boolean;
  readonly avoidableMiss: boolean;
  readonly missedTokens: number;
  readonly missReason?: string;
  readonly prefixDrift?: PrefixDriftKind;
}

export interface SessionUsageSourceDetail {
  readonly label: string;
  readonly promptTokens: number;
  readonly cacheRead: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
}

export interface SessionUsageSourceGroup {
  readonly id: string;
  readonly category: "main" | "sidecar";
  readonly label: string;
  readonly requests: number;
  readonly promptTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly uncachedInput: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
  readonly hitRate: number | undefined;
  readonly details: readonly SessionUsageSourceDetail[];
}

export interface SessionUsageAnalytics {
  readonly totals: SessionTokenTotals;
  readonly mainTotals: SessionTokenTotals;
  /** Valid (non-error/non-aborted) main-conversation totals matching cumulativeCacheHitRate. */
  readonly mainCacheTotals: SessionTokenTotals;
  readonly sidecarTotals: SessionTokenTotals;
  readonly mainRequests: number;
  readonly sidecarRequests: number;
  readonly hasCacheActivity: boolean;
  readonly cumulativeCacheHitRate: number | undefined;
  readonly steadyCacheHitRate: number | undefined;
  readonly steadyRequests: number;
  readonly latestCacheHitRate: number | undefined;
  readonly latestIsCold: boolean;
  readonly latestAvoidableMiss: boolean;
  readonly latestPrefixDrift?: PrefixDriftKind;
  readonly cacheWaste: SessionCacheWasteSummary;
  readonly recentSteps: readonly SessionCacheStepSample[];
  readonly sources: readonly SessionUsageSourceGroup[];
}

interface ParsedUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly costTotal: number;
  readonly costInput: number;
  readonly costCacheRead: number;
  readonly costCacheWrite: number;
}

interface MutableBucket {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number;
}

interface MutableSource {
  readonly id: string;
  readonly category: "main" | "sidecar";
  readonly label: string;
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number;
  readonly detailMap: Map<string, { promptTokens: number; cacheRead: number; outputTokens: number; totalTokens: number; cost: number }>;
}

interface PrevMainRequest {
  readonly promptTokens: number;
  readonly modelKey: string;
  readonly timestampMs: number;
}

interface AnalysisAccumulator {
  readonly allTotals: MutableBucket;
  readonly mainTotals: MutableBucket;
  readonly validMainTotals: MutableBucket;
  readonly sidecarTotals: MutableBucket;
  readonly sources: Map<string, MutableSource>;
  readonly knownReadRateByModel: Map<string, number>;
  readonly modelsReportingCache: Set<string>;
  readonly steps: SessionCacheStepSample[];
  mainRequests: number;
  sidecarRequests: number;
  steadyPromptTokens: number;
  steadyCacheRead: number;
  steadyRequests: number;
  latestCacheHitRate: number | undefined;
  latestIsCold: boolean;
  latestAvoidableMiss: boolean;
  latestPrefixDrift: PrefixDriftKind | undefined;
  hasCacheActivity: boolean;
  missedTokensTotal: number;
  missedCostTotal: number;
  missCount: number;
  latestMissTokens: number | undefined;
  latestMissReason: string | undefined;
  latestMissStepIndex: number;
  prev: PrevMainRequest | undefined;
  turnStartStepIndex: number;
}

const SIDECAR_LABELS: Readonly<Record<string, string>> = {
  subagent: "Subagents",
  advisor: "Advisor",
  "advisor-summary": "Advisor summary",
  compaction: "Compaction",
  branch_summary: "Branch summary",
  btw: "/btw side session",
  "prompt-suggestion": "Prompt suggestions",
  polish: "Prompt polish",
  "voice-polish": "Prompt polish",
  cache_warm: "Cache warming",
  tool_result: "Tool calls",
};

function num(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

function parseUsage(raw: unknown): ParsedUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const input = num(u.input);
  const output = num(u.output);
  const cacheRead = num(u.cacheRead);
  const cacheWrite = num(u.cacheWrite);
  let costTotal = 0;
  let costInput = 0;
  let costCacheRead = 0;
  let costCacheWrite = 0;
  if (typeof u.cost === "number") {
    costTotal = num(u.cost);
  } else if (u.cost && typeof u.cost === "object") {
    const c = u.cost as Record<string, unknown>;
    costInput = num(c.input);
    costCacheRead = num(c.cacheRead);
    costCacheWrite = num(c.cacheWrite);
    costTotal = num(c.total);
  }
  if (input + output + cacheRead + cacheWrite + costTotal <= 0) return null;
  return { input, output, cacheRead, cacheWrite, costTotal, costInput, costCacheRead, costCacheWrite };
}

function makeBucket(): MutableBucket {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 };
}

function addToBucket(bucket: MutableBucket, u: ParsedUsage): void {
  bucket.input += u.input;
  bucket.cacheRead += u.cacheRead;
  bucket.cacheWrite += u.cacheWrite;
  bucket.output += u.output;
  bucket.cost += u.costTotal;
}

function freezeBucket(b: MutableBucket): SessionTokenTotals {
  const promptTokens = b.input + b.cacheRead + b.cacheWrite;
  return {
    input: b.input,
    cacheRead: b.cacheRead,
    cacheWrite: b.cacheWrite,
    promptTokens,
    uncachedInput: b.input + b.cacheWrite,
    output: b.output,
    totalTokens: promptTokens + b.output,
    cost: b.cost,
  };
}

function readTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function formatModelKey(providerRaw: unknown, modelRaw: unknown, responseModelRaw?: unknown): string {
  const provider = typeof providerRaw === "string" ? sanitizeTerminalInlineText(providerRaw) : "";
  const model =
    (typeof responseModelRaw === "string" && sanitizeTerminalInlineText(responseModelRaw))
    || (typeof modelRaw === "string" && sanitizeTerminalInlineText(modelRaw))
    || "";
  if (provider && model) return `${provider}/${model}`;
  return model || provider || "unknown";
}

function formatSidecarKindLabel(rawKind: string): string {
  const clean = sanitizeTerminalInlineText(rawKind);
  return SIDECAR_LABELS[clean.toLowerCase()] ?? (clean || "Sidecar");
}

function parseDrift(raw: unknown): PrefixDriftKind | undefined {
  return raw === "system" || raw === "tools" || raw === "system+tools" ? raw : undefined;
}

function recordSourceUsage(
  sources: Map<string, MutableSource>,
  id: string,
  category: "main" | "sidecar",
  label: string,
  detailLabel: string,
  u: ParsedUsage,
): void {
  let src = sources.get(id);
  if (!src) {
    src = { id, category, label, requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, detailMap: new Map() };
    sources.set(id, src);
  }
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;
  const totalTokens = promptTokens + u.output;
  src.requests += 1;
  src.input += u.input;
  src.cacheRead += u.cacheRead;
  src.cacheWrite += u.cacheWrite;
  src.output += u.output;
  src.cost += u.costTotal;

  const existing = src.detailMap.get(detailLabel);
  if (existing) {
    existing.promptTokens += promptTokens;
    existing.cacheRead += u.cacheRead;
    existing.outputTokens += u.output;
    existing.totalTokens += totalTokens;
    existing.cost += u.costTotal;
  } else {
    src.detailMap.set(detailLabel, { promptTokens, cacheRead: u.cacheRead, outputTokens: u.output, totalTokens, cost: u.costTotal });
  }
}

function estimateMissedCost(u: ParsedUsage, missedTokens: number, fallbackReadRate: number): number {
  const paidTokens = u.input + u.cacheWrite;
  if (paidTokens <= 0) return 0;
  const paidRate = (u.costInput + u.costCacheWrite) / paidTokens;
  const readRate = u.cacheRead > 0 ? u.costCacheRead / u.cacheRead : fallbackReadRate;
  return missedTokens * Math.max(0, paidRate - readRate);
}

function classifyMissReason(modelChanged: boolean, idleMs: number): string {
  if (modelChanged) return "model switch";
  if (idleMs >= CACHE_IDLE_TTL_MS) return `idle ${Math.max(5, Math.round(idleMs / 60_000))}m (TTL)`;
  return "prefix miss";
}

function processCompactionEntry(acc: AnalysisAccumulator, entry: Record<string, unknown>): void {
  acc.prev = undefined;
  const u = parseUsage(entry.usage);
  if (!u) return;
  addToBucket(acc.allTotals, u);
  addToBucket(acc.sidecarTotals, u);
  acc.sidecarRequests += 1;
  const kind = entry.type === "compaction" ? "compaction" : "branch_summary";
  const label = formatSidecarKindLabel(kind);
  recordSourceUsage(acc.sources, `sidecar:${kind}`, "sidecar", label, label, u);
}

function findTurnDriftTargetIndex(steps: readonly SessionCacheStepSample[], startIdx: number): number {
  for (let i = startIdx; i < steps.length; i += 1) {
    if (steps[i]!.avoidableMiss) return i;
  }
  return startIdx;
}

function processTurnTimingEntry(acc: AnalysisAccumulator, entry: Record<string, unknown>): void {
  if (entry.customType !== "tea-turn-timing") return;
  const startIdx = acc.turnStartStepIndex;
  const endIdx = acc.steps.length;
  acc.turnStartStepIndex = endIdx;

  const drift = parseDrift((entry.data as Record<string, unknown> | undefined)?.prefixDrift);
  if (!drift || startIdx >= endIdx) return;

  acc.latestPrefixDrift = drift;
  const targetIdx = findTurnDriftTargetIndex(acc.steps, startIdx);
  const targetStep = acc.steps[targetIdx]!;
  const updatedReason = targetStep.avoidableMiss ? `prefix changed (${drift})` : targetStep.missReason;
  acc.steps[targetIdx] = { ...targetStep, prefixDrift: drift, ...(updatedReason ? { missReason: updatedReason } : {}) };
  if (targetStep.avoidableMiss && acc.latestMissStepIndex === targetIdx) {
    acc.latestMissReason = `prefix changed (${drift})`;
  }
}

function processSidecarUsageEntry(acc: AnalysisAccumulator, entry: Record<string, unknown>): void {
  const u = parseUsage(entry.usage);
  if (!u) return;
  addToBucket(acc.allTotals, u);
  addToBucket(acc.sidecarTotals, u);
  acc.sidecarRequests += 1;
  const kind = typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : "sidecar";
  const modelKey = formatModelKey(entry.provider, entry.model);
  const note = typeof entry.note === "string" ? sanitizeTerminalInlineText(entry.note) : "";
  recordSourceUsage(acc.sources, `sidecar:${kind.toLowerCase()}`, "sidecar", formatSidecarKindLabel(kind), note ? `${modelKey} (${note})` : modelKey, u);
  if (kind === "cache_warm") {
    const warmPrompt = u.input + u.cacheRead + u.cacheWrite;
    if (warmPrompt > 0) {
      acc.modelsReportingCache.add(modelKey);
      acc.prev = { promptTokens: warmPrompt, modelKey, timestampMs: readTimestampMs(entry.timestamp) };
    }
  }
}

function processToolResultEntry(acc: AnalysisAccumulator, message: Record<string, unknown>): void {
  const u = parseUsage(message.usage);
  if (!u) return;
  addToBucket(acc.allTotals, u);
  addToBucket(acc.sidecarTotals, u);
  acc.sidecarRequests += 1;
  const toolName = typeof message.toolName === "string" ? sanitizeTerminalInlineText(message.toolName) : "tool";
  recordSourceUsage(acc.sources, "sidecar:tool_result", "sidecar", formatSidecarKindLabel("tool_result"), toolName, u);
}

function detectStepMiss(
  acc: AnalysisAccumulator,
  u: ParsedUsage,
  promptTokens: number,
  modelKey: string,
  timestampMs: number,
  modelReportsCache: boolean,
): { readonly avoidableMiss: boolean; readonly missedTokens: number; readonly missReason?: string } {
  const prev = acc.prev;
  if (!prev) return { avoidableMiss: false, missedTokens: 0 };
  const modelChanged = prev.modelKey !== modelKey;
  const prevModelReportsCache = acc.modelsReportingCache.has(prev.modelKey);
  const eligible = modelChanged ? modelReportsCache || prevModelReportsCache : modelReportsCache;
  if (!eligible) return { avoidableMiss: false, missedTokens: 0 };

  const missed = Math.min(prev.promptTokens, promptTokens) - u.cacheRead;
  if (missed <= CACHE_MISS_NOISE_FLOOR_TOKENS) return { avoidableMiss: false, missedTokens: 0 };

  const idleMs = timestampMs > 0 && prev.timestampMs > 0 ? Math.max(0, timestampMs - prev.timestampMs) : 0;
  const missReason = classifyMissReason(modelChanged, idleMs);
  acc.missedTokensTotal += missed;
  acc.missedCostTotal += estimateMissedCost(u, missed, acc.knownReadRateByModel.get(modelKey) ?? 0);
  acc.missCount += 1;
  acc.latestMissTokens = missed;
  acc.latestMissReason = missReason;
  acc.latestMissStepIndex = acc.steps.length;
  return { avoidableMiss: true, missedTokens: missed, missReason };
}

function recordAssistantCacheStep(
  acc: AnalysisAccumulator,
  u: ParsedUsage,
  modelKey: string,
  timestampMs: number,
): void {
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;
  if (promptTokens <= 0) return;

  addToBucket(acc.validMainTotals, u);
  const stepReported = u.cacheRead > 0 || u.cacheWrite > 0;
  if (stepReported) {
    acc.hasCacheActivity = true;
    acc.modelsReportingCache.add(modelKey);
  }
  if (u.cacheRead > 0 && u.costCacheRead > 0) acc.knownReadRateByModel.set(modelKey, u.costCacheRead / u.cacheRead);

  const modelReportsCache = acc.modelsReportingCache.has(modelKey);
  const prev = acc.prev;
  const hitRate = modelReportsCache ? (u.cacheRead / promptTokens) * 100 : undefined;
  const isCold = prev === undefined && u.cacheRead === 0 && u.cacheWrite > 0;
  if (!isCold && prev && prev.modelKey === modelKey && modelReportsCache) {
    acc.steadyPromptTokens += promptTokens;
    acc.steadyCacheRead += u.cacheRead;
    acc.steadyRequests += 1;
  }

  const miss = detectStepMiss(acc, u, promptTokens, modelKey, timestampMs, modelReportsCache);
  acc.latestCacheHitRate = hitRate;
  acc.latestIsCold = isCold;
  acc.latestAvoidableMiss = miss.avoidableMiss;
  acc.latestPrefixDrift = undefined;
  acc.steps.push({
    index: acc.steps.length + 1,
    modelKey,
    promptTokens,
    cacheRead: u.cacheRead,
    cacheWrite: u.cacheWrite,
    outputTokens: u.output,
    hitRate,
    cold: isCold,
    avoidableMiss: miss.avoidableMiss,
    missedTokens: miss.missedTokens,
    ...(miss.missReason ? { missReason: miss.missReason } : {}),
  });
  acc.prev = { promptTokens, modelKey, timestampMs };
}

function processAssistantMessage(acc: AnalysisAccumulator, message: Record<string, unknown>, entryTimestamp: unknown): void {
  const u = parseUsage(message.usage);
  if (!u) return;
  addToBucket(acc.allTotals, u);
  addToBucket(acc.mainTotals, u);
  acc.mainRequests += 1;

  const modelKey = formatModelKey(message.provider, message.model, message.responseModel);
  recordSourceUsage(acc.sources, `main:${modelKey}`, "main", modelKey, modelKey, u);
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  recordAssistantCacheStep(acc, u, modelKey, readTimestampMs(message.timestamp ?? entryTimestamp));
}

function finalizeSources(sources: Map<string, MutableSource>): SessionUsageSourceGroup[] {
  const list: SessionUsageSourceGroup[] = [];
  for (const src of sources.values()) {
    const promptTokens = src.input + src.cacheRead + src.cacheWrite;
    const totalTokens = promptTokens + src.output;
    const hasCache = src.cacheRead > 0 || src.cacheWrite > 0;
    const details = [...src.detailMap.entries()]
      .map(([label, d]) => ({ label, ...d }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.cost - a.cost);
    list.push({
      id: src.id,
      category: src.category,
      label: src.label,
      requests: src.requests,
      promptTokens,
      cacheRead: src.cacheRead,
      cacheWrite: src.cacheWrite,
      uncachedInput: src.input + src.cacheWrite,
      outputTokens: src.output,
      totalTokens,
      cost: src.cost,
      hitRate: promptTokens > 0 && hasCache ? (src.cacheRead / promptTokens) * 100 : undefined,
      details,
    });
  }
  return list.sort((a, b) => (a.category !== b.category ? (a.category === "main" ? -1 : 1) : b.totalTokens - a.totalTokens || b.cost - a.cost));
}

function createAccumulator(): AnalysisAccumulator {
  return {
    allTotals: makeBucket(),
    mainTotals: makeBucket(),
    validMainTotals: makeBucket(),
    sidecarTotals: makeBucket(),
    sources: new Map(),
    knownReadRateByModel: new Map(),
    modelsReportingCache: new Set(),
    steps: [],
    mainRequests: 0,
    sidecarRequests: 0,
    steadyPromptTokens: 0,
    steadyCacheRead: 0,
    steadyRequests: 0,
    latestCacheHitRate: undefined,
    latestIsCold: false,
    latestAvoidableMiss: false,
    latestPrefixDrift: undefined,
    hasCacheActivity: false,
    missedTokensTotal: 0,
    missedCostTotal: 0,
    missCount: 0,
    latestMissTokens: undefined,
    latestMissReason: undefined,
    latestMissStepIndex: -1,
    prev: undefined,
    turnStartStepIndex: 0,
  };
}

function dispatchSessionEntry(acc: AnalysisAccumulator, entry: Record<string, unknown>): void {
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    processCompactionEntry(acc, entry);
  } else if (entry.type === "custom") {
    processTurnTimingEntry(acc, entry);
  } else if (entry.type === "usage") {
    processSidecarUsageEntry(acc, entry);
  } else if (entry.type === "message" && entry.message && typeof entry.message === "object") {
    const msg = entry.message as Record<string, unknown>;
    if (msg.role === "assistant") processAssistantMessage(acc, msg, entry.timestamp);
    else if (msg.role === "toolResult") processToolResultEntry(acc, msg);
  }
}

function finalizeAnalytics(acc: AnalysisAccumulator): SessionUsageAnalytics {
  const validMain = freezeBucket(acc.validMainTotals);
  const cumulativeCacheHitRate =
    acc.hasCacheActivity && validMain.promptTokens > 0
      ? (validMain.cacheRead / validMain.promptTokens) * 100
      : undefined;
  const steadyCacheHitRate =
    acc.hasCacheActivity && acc.steadyPromptTokens > 0
      ? (acc.steadyCacheRead / acc.steadyPromptTokens) * 100
      : undefined;
  return {
    totals: freezeBucket(acc.allTotals),
    mainTotals: freezeBucket(acc.mainTotals),
    mainCacheTotals: validMain,
    sidecarTotals: freezeBucket(acc.sidecarTotals),
    mainRequests: acc.mainRequests,
    sidecarRequests: acc.sidecarRequests,
    hasCacheActivity: acc.hasCacheActivity,
    cumulativeCacheHitRate,
    steadyCacheHitRate,
    steadyRequests: acc.steadyRequests,
    latestCacheHitRate: acc.latestCacheHitRate,
    latestIsCold: acc.latestIsCold,
    latestAvoidableMiss: acc.latestAvoidableMiss,
    ...(acc.latestPrefixDrift ? { latestPrefixDrift: acc.latestPrefixDrift } : {}),
    cacheWaste: {
      missedTokens: acc.missedTokensTotal,
      missedCost: acc.missedCostTotal,
      missCount: acc.missCount,
      ...(acc.latestMissTokens !== undefined ? { latestMissTokens: acc.latestMissTokens } : {}),
      ...(acc.latestMissReason ? { latestMissReason: acc.latestMissReason } : {}),
    },
    recentSteps: acc.steps.slice(-MAX_RECENT_CACHE_STEPS),
    sources: finalizeSources(acc.sources),
  };
}

export function analyzeSessionUsage(entries: ReadonlyArray<unknown>): SessionUsageAnalytics {
  const acc = createAccumulator();
  for (const raw of entries) {
    if (raw && typeof raw === "object") dispatchSessionEntry(acc, raw as Record<string, unknown>);
  }
  return finalizeAnalytics(acc);
}
