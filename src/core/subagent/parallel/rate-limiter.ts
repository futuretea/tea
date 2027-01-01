import { isVirtualModelLike } from "../../config/routing/config.js";
import type { SubagentRequest } from "../policy-hooks.js";

export const DEFAULT_PARALLEL_RETRY_BASE_DELAY_MS = 2_000;
export const DEFAULT_PARALLEL_RETRY_MAX_DELAY_MS = 15_000;
export const DEFAULT_PARALLEL_MAX_RATE_LIMIT_RETRIES = 2;
export const DEFAULT_RATE_LIMIT_SCOPE = "default";
const CLEAN_COMPLETIONS_FOR_RECOVERY = 3;

const RATE_LIMIT_ERROR_RE =
  /(?:\b429\b|rate[\s_-]*limit|too many requests|overloaded|capacity exhausted|requests per minute|tokens per minute)/iu;

const RETRY_AFTER_RE = /retry[\s_-]*after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/iu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeScopeBaseUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Resolves the quota-sharing rate-limit scope key for a parallel subagent task.
 * Tasks targeting distinct providers or distinct provider endpoints are isolated so
 * a 429 cooldown on Provider A does not throttle independent Provider B tasks.
 */
export function resolveParallelRateLimitScopeKey(request: SubagentRequest): string {
  if (request.virtualModelTarget) {
    const displayRef = request.virtualModelTarget.displayRef?.trim().toLowerCase();
    if (displayRef) return `route:${displayRef}`;
    const vp = request.virtualModelTarget.provider?.trim().toLowerCase();
    const vi = request.virtualModelTarget.id?.trim().toLowerCase();
    if (vp && vi) return `route:${vp}/${vi}`;
  }
  const model = isPlainRecord(request.model) ? request.model : undefined;
  const provider = typeof model?.provider === "string" ? model.provider.trim().toLowerCase() : "";
  if (!model || !provider) return DEFAULT_RATE_LIMIT_SCOPE;
  if (isVirtualModelLike(model)) {
    const id = typeof model.id === "string" ? model.id.trim().toLowerCase() : "";
    return id ? `route:${provider}/${id}` : `route:${provider}`;
  }
  const baseUrl = normalizeScopeBaseUrl(model?.baseUrl);
  return baseUrl ? `provider:${provider}|${baseUrl}` : `provider:${provider}`;
}

export function isRateLimitErrorMessage(error: string | undefined): boolean {
  if (!error) return false;
  return RATE_LIMIT_ERROR_RE.test(error);
}

export function parseRetryAfterMs(error: string | undefined, maxMs = DEFAULT_PARALLEL_RETRY_MAX_DELAY_MS): number | undefined {
  if (!error) return undefined;
  const match = RETRY_AFTER_RE.exec(error);
  if (!match?.[1]) return undefined;
  const raw = Number(match[1]);
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  const unit = match[2]?.toLowerCase();
  const ms = unit === "ms" ? raw : raw * 1_000;
  return Math.max(250, Math.min(maxMs, Math.ceil(ms)));
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface ScopeRateLimitState {
  effectiveConcurrency: number;
  activeWorkers: number;
  consecutive429s: number;
  cleanCompletions: number;
  cooldownUntilMs: number;
}

/**
 * AIMD rate-limit concurrency controller for parallel subagent worker pools.
 * Preserves the global `maxConcurrency` ceiling while isolating 429 cooldowns
 * and AIMD concurrency throttling per quota scope (provider / endpoint / route).
 */
export class ParallelRateLimitController {
  private readonly maxConcurrency: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly now: () => number;
  private readonly onStateChange?: () => void;
  private activeWorkers = 0;
  private readonly scopes = new Map<string, ScopeRateLimitState>();
  private readonly blockedCooldownScopes = new Set<string>();
  private readonly waiters: Array<{ readonly scopeKey: string; readonly wake: () => void }> = [];

  constructor(options: {
    readonly maxConcurrency: number;
    readonly retryBaseDelayMs?: number;
    readonly retryMaxDelayMs?: number;
    readonly now?: () => number;
    readonly onStateChange?: () => void;
  }) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency));
    this.retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_PARALLEL_RETRY_BASE_DELAY_MS);
    this.retryMaxDelayMs = Math.max(this.retryBaseDelayMs, options.retryMaxDelayMs ?? DEFAULT_PARALLEL_RETRY_MAX_DELAY_MS);
    this.now = options.now ?? Date.now;
    this.onStateChange = options.onStateChange;
  }

  private getOrCreateScope(scopeKey: string): ScopeRateLimitState {
    let scope = this.scopes.get(scopeKey);
    if (!scope) {
      scope = {
        effectiveConcurrency: this.maxConcurrency,
        activeWorkers: 0,
        consecutive429s: 0,
        cleanCompletions: 0,
        cooldownUntilMs: 0,
      };
      this.scopes.set(scopeKey, scope);
    }
    return scope;
  }

  get currentConcurrencyLimit(): number {
    return this.getConcurrencyLimit(DEFAULT_RATE_LIMIT_SCOPE);
  }

  getConcurrencyLimit(scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE): number {
    return this.scopes.get(scopeKey)?.effectiveConcurrency ?? this.maxConcurrency;
  }

  getRemainingCooldownMs(scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE): number {
    const until = this.scopes.get(scopeKey)?.cooldownUntilMs ?? 0;
    return Math.max(0, until - this.now());
  }

  getNextCooldownDelayMs(scopeKeys: Iterable<string>, nowMs: number = this.now()): number | undefined {
    let minDelay: number | undefined;
    let sawJustExpired = false;
    for (const key of scopeKeys) {
      const remaining = (this.scopes.get(key)?.cooldownUntilMs ?? 0) - nowMs;
      if (remaining > 0) {
        if (minDelay === undefined || remaining < minDelay) minDelay = remaining;
      } else if (this.blockedCooldownScopes.has(key)) {
        this.blockedCooldownScopes.delete(key);
        sawJustExpired = true;
      }
    }
    return sawJustExpired ? 0 : minDelay;
  }

  canAcquireNow(scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE, nowMs: number = this.now()): boolean {
    if (this.activeWorkers >= this.maxConcurrency) return false;
    const scope = this.scopes.get(scopeKey);
    if (!scope) return true;
    if (scope.cooldownUntilMs > nowMs) {
      this.blockedCooldownScopes.add(scopeKey);
      return false;
    }
    this.blockedCooldownScopes.delete(scopeKey);
    return scope.activeWorkers < scope.effectiveConcurrency;
  }

  tryAcquire(scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE, nowMs: number = this.now()): boolean {
    if (!this.canAcquireNow(scopeKey, nowMs)) return false;
    const scope = this.getOrCreateScope(scopeKey);
    this.activeWorkers += 1;
    scope.activeWorkers += 1;
    return true;
  }

  private wakeWaiters(): void {
    if (this.waiters.length === 0) return;
    let globalFree = Math.max(0, this.maxConcurrency - this.activeWorkers);
    const nowMs = this.now();
    const pending: Array<{ readonly scopeKey: string; readonly wake: () => void }> = [];
    const wokenByScope = new Map<string, number>();
    for (const waiter of this.waiters) {
      const scope = this.scopes.get(waiter.scopeKey);
      // Wake waiters whose scope just entered cooldown without consuming global slots
      // so acquire() transitions immediately into its abortableDelay(cooldownRemaining) loop.
      if (scope && scope.cooldownUntilMs > nowMs) {
        waiter.wake();
        continue;
      }
      const alreadyWoken = wokenByScope.get(waiter.scopeKey) ?? 0;
      const scopeFree = (scope?.effectiveConcurrency ?? this.maxConcurrency) - (scope?.activeWorkers ?? 0) - alreadyWoken;
      if (globalFree > 0 && scopeFree > 0) {
        globalFree -= 1;
        wokenByScope.set(waiter.scopeKey, alreadyWoken + 1);
        waiter.wake();
      } else {
        pending.push(waiter);
      }
    }
    this.waiters.length = 0;
    this.waiters.push(...pending);
  }

  async acquire(signal?: AbortSignal, scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE): Promise<boolean> {
    while (!signal?.aborted) {
      const scope = this.getOrCreateScope(scopeKey);
      const cooldownRemaining = scope.cooldownUntilMs - this.now();
      if (cooldownRemaining > 0) {
        await abortableDelay(cooldownRemaining, signal);
        continue;
      }
      if (this.activeWorkers < this.maxConcurrency && scope.activeWorkers < scope.effectiveConcurrency) {
        this.activeWorkers += 1;
        scope.activeWorkers += 1;
        return true;
      }
      await new Promise<void>((resolve) => {
        const entry = {
          scopeKey,
          wake: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve();
        };
        this.waiters.push(entry);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    // If aborted between wakeWaiters() and resumption, pass the freed slot to another waiter.
    this.wakeWaiters();
    return false;
  }

  release(scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE): void {
    this.activeWorkers = Math.max(0, this.activeWorkers - 1);
    const scope = this.scopes.get(scopeKey);
    if (scope) scope.activeWorkers = Math.max(0, scope.activeWorkers - 1);
    this.wakeWaiters();
    this.onStateChange?.();
  }

  recordRateLimit(errorMessage?: string, scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE): number {
    const scope = this.getOrCreateScope(scopeKey);
    scope.consecutive429s += 1;
    scope.cleanCompletions = 0;
    const activeAfterRelease = Math.max(1, scope.activeWorkers - 1);
    scope.effectiveConcurrency = Math.max(1, Math.min(scope.effectiveConcurrency - 1, activeAfterRelease));
    const parsedRetryAfter = parseRetryAfterMs(errorMessage, this.retryMaxDelayMs);
    const backoff = Math.min(
      this.retryMaxDelayMs,
      this.retryBaseDelayMs * Math.pow(2, Math.min(4, scope.consecutive429s - 1)),
    );
    const delayMs = parsedRetryAfter ?? backoff;
    scope.cooldownUntilMs = Math.max(scope.cooldownUntilMs, this.now() + delayMs);
    this.wakeWaiters();
    return delayMs;
  }

  recordCleanCompletion(scopeKey: string = DEFAULT_RATE_LIMIT_SCOPE): void {
    const scope = this.getOrCreateScope(scopeKey);
    scope.consecutive429s = 0;
    scope.cleanCompletions += 1;
    if (scope.cleanCompletions >= CLEAN_COMPLETIONS_FOR_RECOVERY && scope.effectiveConcurrency < this.maxConcurrency) {
      scope.effectiveConcurrency += 1;
      scope.cleanCompletions = 0;
      this.wakeWaiters();
      this.onStateChange?.();
    }
  }
}
