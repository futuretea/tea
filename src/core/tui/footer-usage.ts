import { type VirtualRouteFooterInfo, isTeaVirtualRouteModel } from "../config/routing/config.js";
import { type RouteBranchEntryLike, readLatestRouteBranchState } from "../config/routing/engine.js";

export interface FooterUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  latestCacheHitRate?: number;
}

export interface FooterContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface TokenRateSnapshot {
  active: boolean;
  tokensPerSec: number | null;
  estimated: boolean;
  ttftMs: number | null;
}

const MIN_ELAPSED_MS = 100;
export const CHARS_PER_TOKEN_ESTIMATE = 4;

export class TokenRateTracker {
  private readonly now: () => number;
  private isStreaming = false;
  private requestStartMs: number | null = null;
  private firstTokenMs: number | null = null;
  private streamingChars = 0;
  private streamingUsageOutput = 0;
  private lastRate: number | null = null;
  private lastEstimated = false;
  private lastTtftMs: number | null = null;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  onStreamStart(): void {
    this.isStreaming = true;
    this.requestStartMs = this.now();
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
  }

  onStreamDelta(deltaText: string, partialOutputTokens?: number): void {
    const t = this.now();
    if (!this.isStreaming) {
      this.isStreaming = true;
      this.requestStartMs = t;
    }
    const hasOutput = deltaText.length > 0 || (typeof partialOutputTokens === "number" && partialOutputTokens > 0);
    if (hasOutput && this.firstTokenMs === null) {
      this.firstTokenMs = t;
      this.lastTtftMs = this.requestStartMs !== null ? Math.max(0, t - this.requestStartMs) : null;
    }
    if (deltaText.length > 0) {
      this.streamingChars += deltaText.length;
    }
    if (typeof partialOutputTokens === "number" && Number.isFinite(partialOutputTokens) && partialOutputTokens > this.streamingUsageOutput) {
      this.streamingUsageOutput = partialOutputTokens;
    }
  }

  onStreamEnd(finalOutputTokens?: number): void {
    if (!this.isStreaming && this.requestStartMs === null) return;
    const t = this.now();
    const startMs = this.firstTokenMs ?? this.requestStartMs ?? t;
    const elapsedSec = Math.max(MIN_ELAPSED_MS, t - startMs) / 1000;

    if (typeof finalOutputTokens === "number" && Number.isFinite(finalOutputTokens) && finalOutputTokens > 0) {
      this.lastRate = finalOutputTokens / elapsedSec;
      this.lastEstimated = false;
    } else if (this.streamingUsageOutput > 0) {
      this.lastRate = this.streamingUsageOutput / elapsedSec;
      this.lastEstimated = false;
    } else if (this.streamingChars > 0) {
      this.lastRate = this.streamingChars / CHARS_PER_TOKEN_ESTIMATE / elapsedSec;
      this.lastEstimated = true;
    }

    this.isStreaming = false;
    this.requestStartMs = null;
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
  }

  reset(): void {
    this.isStreaming = false;
    this.requestStartMs = null;
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
    this.lastRate = null;
    this.lastEstimated = false;
    this.lastTtftMs = null;
  }

  getSnapshot(): TokenRateSnapshot {
    if (!this.isStreaming) {
      return {
        active: false,
        tokensPerSec: this.lastRate,
        estimated: this.lastEstimated,
        ttftMs: this.lastTtftMs,
      };
    }
    if (this.firstTokenMs === null) {
      return {
        active: true,
        tokensPerSec: null,
        estimated: false,
        ttftMs: this.lastTtftMs,
      };
    }
    const elapsedSec = Math.max(MIN_ELAPSED_MS, this.now() - this.firstTokenMs) / 1000;
    if (this.streamingUsageOutput > 0) {
      return {
        active: true,
        tokensPerSec: this.streamingUsageOutput / elapsedSec,
        estimated: false,
        ttftMs: this.lastTtftMs,
      };
    }
    if (this.streamingChars > 0) {
      return {
        active: true,
        tokensPerSec: this.streamingChars / CHARS_PER_TOKEN_ESTIMATE / elapsedSec,
        estimated: true,
        ttftMs: this.lastTtftMs,
      };
    }
    return {
      active: true,
      tokensPerSec: null,
      estimated: false,
      ttftMs: this.lastTtftMs,
    };
  }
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

function computeCacheHitRate(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown };
  const input = typeof u.input === "number" ? u.input : 0;
  const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
  const cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
  const denom = input + cacheRead + cacheWrite;
  return denom > 0 ? (cacheRead / denom) * 100 : undefined;
}

export function accumulateSessionUsageEntries(
  totals: FooterUsageTotals,
  entries: ReadonlyArray<unknown>,
  startIndex = 0,
): FooterUsageTotals {
  for (let i = Math.max(0, startIndex); i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; usage?: unknown; message?: { role?: unknown; usage?: unknown } };
    if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") {
      addUsageRecord(totals, entry.usage);
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      addUsageRecord(totals, entry.message.usage);
      const hitRate = computeCacheHitRate(entry.message.usage);
      if (hitRate !== undefined) totals.latestCacheHitRate = hitRate;
    } else if (entry.type === "message" && entry.message?.role === "toolResult") {
      addUsageRecord(totals, entry.message.usage);
    }
  }
  return totals;
}

export function extractSessionUsageTotals(entries: ReadonlyArray<unknown>): FooterUsageTotals {
  return accumulateSessionUsageEntries({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, entries, 0);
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
}

export function resolveVirtualRouteFooterInfo(
  model: unknown,
  sessionManager: FooterSessionManagerProbe | undefined,
): VirtualRouteFooterInfo | undefined {
  if (!isTeaVirtualRouteModel(model)) return undefined;
  const typedModel = model as { provider: string; id: string };
  const routeId = typedModel.id.trim();
  const branchEntries = typeof sessionManager?.getBranch === "function" ? sessionManager.getBranch() : [];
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
    const nextTotals: FooterUsageTotals = { ...prev.totals };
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
  return {
    sm: usage.sm,
    sessionId: usage.sessionId,
    leafId: usage.leafId,
    smCount: usage.smCount,
    entryCount: usage.entryCount,
    lastEntry: usage.lastEntry,
    provider: model?.provider,
    modelId: model?.id,
    virtualRoute: resolveVirtualRouteFooterInfo(model, sm),
  };
}

function serializeExtensionStatuses(statuses: ReadonlyMap<string, string>): string {
  if (statuses.size === 0) return "";
  let out = "";
  for (const [k, v] of statuses) out += `${k}=${v}\0`;
  return out;
}

export function buildFooterRenderKey(input: FooterRenderKeyInput): string {
  const u = input.usageTotals;
  const c = input.contextUsage;
  const r = input.tokenRate;
  const vr = input.virtualRoute;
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
    c?.tokens,
    c?.contextWindow,
    c?.percent,
    r.active,
    rateRounded,
    r.estimated,
    r.ttftMs,
    input.layout,
    serializeExtensionStatuses(input.extensionStatuses),
  ]);
}
