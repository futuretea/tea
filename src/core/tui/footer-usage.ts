import type { EffectsPreset } from "../config-schema.js";
import { type VirtualRouteFooterInfo, isTeaVirtualRouteModel } from "../config/routing/config.js";
import { type RouteBranchEntryLike, readLatestRouteBranchState } from "../config/routing/engine.js";
import {
  applyShakeTokenAdjustment,
  computePostAnchorShakeNetFreedTokens,
} from "../guard/shake/context-usage.js";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  type FooterLiveTelemetry,
  type FooterStreamPhase,
  type TokenRateSnapshot,
  TokenRateTracker,
  extractPhaseFromAssistantEvent,
} from "./footer/rate-tracker.js";
import {
  type FooterCacheStepSample,
  type FooterUsageTotals,
  accumulateSessionUsageEntries,
  extractSessionUsageTotals,
} from "./footer/usage-accumulator.js";

export {
  CHARS_PER_TOKEN_ESTIMATE,
  type FooterCacheStepSample,
  type FooterLiveTelemetry,
  type FooterStreamPhase,
  type FooterUsageTotals,
  type TokenRateSnapshot,
  TokenRateTracker,
  accumulateSessionUsageEntries,
  extractPhaseFromAssistantEvent,
  extractSessionUsageTotals,
};

export interface FooterContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface FooterSessionManagerProbe {
  getSessionId(): string;
  getEntries(): ReadonlyArray<unknown>;
  getLeafId?: () => string | null;
  getEntryCount?: () => number;
  getBranch?: () => readonly unknown[];
}

export interface CachedFooterUsage {
  sm: unknown;
  sessionId: string;
  leafId: string | null;
  smCount: number | undefined;
  entryCount: number;
  lastEntry: unknown;
  totals: FooterUsageTotals;
}

export interface CachedFooterContextSnapshot {
  sm: unknown;
  sessionId: string;
  leafId: string | null;
  smCount: number | undefined;
  entryCount: number;
  lastEntry: unknown;
  provider: string | undefined;
  modelId: string | undefined;
  virtualRoute: VirtualRouteFooterInfo | undefined;
  shakeNetFreedTokens: number;
}

export const NO_MODEL_HINTS = {
  login: "No model · /login",
  select: "No model · /model",
} as const;

export interface FooterRenderKeyInput {
  readonly cwd: string;
  readonly gitBranch: string | null;
  readonly sessionName?: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly modelSupportsReasoning?: boolean;
  readonly thinkingLevel?: string;
  readonly virtualRoute?: VirtualRouteFooterInfo;
  readonly availableProviderCount: number;
  readonly usageTotals: FooterUsageTotals;
  readonly contextUsage?: FooterContextUsage;
  readonly tokenRate: TokenRateSnapshot;
  readonly extensionStatuses: ReadonlyMap<string, string>;
  readonly layout?: string;
  readonly effectsKey?: string;
  readonly effectsPreset?: EffectsPreset;
  readonly hoveredTarget?: string | null;
  readonly liveTelemetry?: FooterLiveTelemetry;
  readonly shortViewport?: boolean;
}

function resolveVirtualRouteFooterInfoFromBranch(
  model: unknown,
  branchEntries: readonly unknown[],
): VirtualRouteFooterInfo | undefined {
  if (!isTeaVirtualRouteModel(model)) return undefined;
  const typedModel = model as { provider: string; id: string };
  const routeId = typedModel.id.trim();
  const branchState = readLatestRouteBranchState(
    branchEntries as readonly RouteBranchEntryLike[],
    typedModel.provider,
    routeId,
  );
  if (!branchState) return { routeId };
  const slashIdx = branchState.modelRef.indexOf("/");
  const hasProvider = slashIdx > 0 && slashIdx < branchState.modelRef.length - 1;
  const physicalProvider = hasProvider ? branchState.modelRef.slice(0, slashIdx) : undefined;
  const physicalModelId = hasProvider ? branchState.modelRef.slice(slashIdx + 1) : branchState.modelRef;
  return {
    routeId,
    ...(physicalProvider ? { physicalProvider } : {}),
    physicalModelId,
    thinkingLevel: branchState.thinkingLevel,
    pin: branchState.pin,
  };
}

export function resolveVirtualRouteFooterInfo(
  model: unknown,
  sessionManager: FooterSessionManagerProbe | undefined,
): VirtualRouteFooterInfo | undefined {
  if (!isTeaVirtualRouteModel(model)) return undefined;
  const branchEntries = typeof sessionManager?.getBranch === "function" ? sessionManager.getBranch() : [];
  return resolveVirtualRouteFooterInfoFromBranch(model, branchEntries);
}

export function readAssistantOutputTokens(message: unknown): number | undefined {
  if (!message || typeof message !== "object") return undefined;
  const m = message as { role?: unknown; usage?: { output?: unknown } };
  if (m.role !== "assistant") return undefined;
  return typeof m.usage?.output === "number" ? m.usage.output : undefined;
}

export function extractDeltaFromAssistantEvent(ev: unknown): { delta: string; partialOutput?: number } {
  if (!ev || typeof ev !== "object") return { delta: "" };
  const e = ev as { type?: unknown; delta?: unknown; partial?: unknown };
  const partialOutput = readAssistantOutputTokens(e.partial);
  if (e.type === "text_delta" || e.type === "thinking_delta" || e.type === "toolcall_delta") {
    return { delta: typeof e.delta === "string" ? e.delta : "", partialOutput };
  }
  return { delta: "", partialOutput };
}

function isFastUsageCacheHit(
  prev: CachedFooterUsage,
  sm: unknown,
  sessionId: string,
  hasLeafId: boolean,
  leafId: string | null,
  smCount: number | undefined,
): boolean {
  return (
    hasLeafId &&
    smCount !== undefined &&
    prev.sm === sm &&
    prev.sessionId === sessionId &&
    prev.leafId === leafId &&
    prev.smCount === smCount
  );
}

function isExactEntriesCacheHit(
  prev: CachedFooterUsage,
  sm: unknown,
  sessionId: string,
  leafId: string | null,
  entryCount: number,
  lastEntry: unknown,
): boolean {
  return (
    prev.sm === sm &&
    prev.sessionId === sessionId &&
    prev.leafId === leafId &&
    prev.entryCount === entryCount &&
    prev.lastEntry === lastEntry
  );
}

function canIncrementUsageCache(
  prev: CachedFooterUsage,
  sm: unknown,
  sessionId: string,
  entries: ReadonlyArray<unknown>,
): boolean {
  return (
    prev.sm === sm &&
    prev.sessionId === sessionId &&
    entries.length > prev.entryCount &&
    (prev.entryCount === 0 || entries[prev.entryCount - 1] === prev.lastEntry)
  );
}

export function readCachedUsageTotals(
  sm: FooterSessionManagerProbe,
  prev: CachedFooterUsage | null,
): CachedFooterUsage {
  const sessionId = sm.getSessionId();
  const hasLeafId = typeof sm.getLeafId === "function";
  const leafId = hasLeafId ? sm.getLeafId!() : null;
  const smCount = typeof sm.getEntryCount === "function" ? sm.getEntryCount() : undefined;
  if (prev && isFastUsageCacheHit(prev, sm, sessionId, hasLeafId, leafId, smCount)) return prev;

  const entries = sm.getEntries();
  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
  if (prev && isExactEntriesCacheHit(prev, sm, sessionId, leafId, entries.length, lastEntry)) return prev;
  if (prev && canIncrementUsageCache(prev, sm, sessionId, entries)) {
    const nextTotals: FooterUsageTotals = {
      ...prev.totals,
      ...(prev.totals.recentCacheSteps ? { recentCacheSteps: [...prev.totals.recentCacheSteps] } : {}),
      ...(prev.totals._cacheReportingModels ? { _cacheReportingModels: new Set(prev.totals._cacheReportingModels) } : {}),
      ...(prev.totals._knownInputRateByModel ? { _knownInputRateByModel: new Map(prev.totals._knownInputRateByModel) } : {}),
      ...(prev.totals._knownCacheReadRateByModel ? { _knownCacheReadRateByModel: new Map(prev.totals._knownCacheReadRateByModel) } : {}),
    };
    accumulateSessionUsageEntries(nextTotals, entries, prev.entryCount);
    return { sm, sessionId, leafId, smCount, entryCount: entries.length, lastEntry, totals: nextTotals };
  }
  return {
    sm,
    sessionId,
    leafId,
    smCount,
    entryCount: entries.length,
    lastEntry,
    totals: extractSessionUsageTotals(entries),
  };
}

function isContextCacheHit(
  prev: CachedFooterContextSnapshot,
  usage: CachedFooterUsage,
  provider: string | undefined,
  modelId: string | undefined,
): boolean {
  return (
    prev.sm === usage.sm &&
    prev.sessionId === usage.sessionId &&
    prev.leafId === usage.leafId &&
    prev.smCount === usage.smCount &&
    prev.entryCount === usage.entryCount &&
    prev.lastEntry === usage.lastEntry &&
    prev.provider === provider &&
    prev.modelId === modelId
  );
}

export function readCachedContextSnapshot(
  model: { id?: string; provider?: string } | undefined,
  sm: FooterSessionManagerProbe | undefined,
  usage: CachedFooterUsage,
  prev: CachedFooterContextSnapshot | null,
): CachedFooterContextSnapshot {
  if (prev && isContextCacheHit(prev, usage, model?.provider, model?.id)) return prev;
  const branchEntries = typeof sm?.getBranch === "function" ? sm.getBranch() : [];
  return {
    sm: usage.sm,
    sessionId: usage.sessionId,
    leafId: usage.leafId,
    smCount: usage.smCount,
    entryCount: usage.entryCount,
    lastEntry: usage.lastEntry,
    provider: model?.provider,
    modelId: model?.id,
    virtualRoute: resolveVirtualRouteFooterInfoFromBranch(model, branchEntries),
    shakeNetFreedTokens: computePostAnchorShakeNetFreedTokens(branchEntries),
  };
}

export function resolveAdjustedFooterContextUsage(
  rawUsage: FooterContextUsage | undefined,
  cachedContext: CachedFooterContextSnapshot | null,
): FooterContextUsage | undefined {
  return applyShakeTokenAdjustment(rawUsage, cachedContext?.shakeNetFreedTokens ?? 0);
}

function serializeExtensionStatuses(statuses: ReadonlyMap<string, string>): string {
  if (statuses.size === 0) return "";
  let out = "";
  for (const [k, v] of statuses) out += `${k}=${v}\0`;
  return out;
}

function serializeRecentCacheSteps(steps: readonly FooterCacheStepSample[] | undefined): string {
  if (!steps || steps.length === 0) return "";
  return steps
    .map((s) => `${s.cold ? "c" : ""}${s.avoidableMiss ? "m" : ""}${s.hitRate !== undefined ? Math.round(s.hitRate) : "-"}`)
    .join(",");
}

function serializeRateSamples(samples: readonly number[] | undefined): string {
  if (!samples || samples.length === 0) return "";
  return samples.map((v) => Math.round(v)).join(",");
}

export function buildFooterRenderKey(input: FooterRenderKeyInput): string {
  const u = input.usageTotals;
  const c = input.contextUsage;
  const r = input.tokenRate;
  const vr = input.virtualRoute;
  const lt = input.liveTelemetry;
  const rateRounded = r.tokensPerSec !== null ? Math.round(r.tokensPerSec * 10) : null;
  return JSON.stringify([
    input.cwd,
    input.gitBranch,
    input.sessionName,
    input.provider,
    input.modelId,
    input.modelSupportsReasoning,
    input.thinkingLevel,
    vr?.routeId,
    vr?.physicalProvider,
    vr?.physicalModelId,
    vr?.thinkingLevel,
    vr?.pin,
    input.availableProviderCount,
    u.input,
    u.output,
    u.cacheRead,
    u.cacheWrite,
    u.cost,
    u.latestCacheHitRate,
    u.mainPromptTokens,
    u.mainCacheRead,
    u.mainCacheWrite,
    u.mainCacheHitRate,
    u.mainRequestCount,
    u.sidecarTokens,
    u.sidecarCost,
    u.sidecarRequestCount,
    u.cacheSavedUsd !== undefined ? Math.round(u.cacheSavedUsd * 1000) : undefined,
    u.latestMissTokens,
    serializeRecentCacheSteps(u.recentCacheSteps),
    u.latestStepCold,
    u.latestStepAvoidableMiss,
    u.latestPrefixDrift,
    c?.tokens,
    c?.contextWindow,
    c?.percent,
    r.active,
    rateRounded,
    r.estimated,
    r.ttftMs,
    lt?.phase,
    lt?.activeTools,
    serializeRateSamples(lt?.rateSamples),
    input.layout,
    input.shortViewport,
    input.effectsKey,
    input.effectsPreset,
    input.hoveredTarget,
    serializeExtensionStatuses(input.extensionStatuses),
  ]);
}
