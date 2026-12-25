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
const CHARS_PER_TOKEN_ESTIMATE = 4;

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
