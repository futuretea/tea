/**
 * Scheduling primitives for `runParallelReadonlySubagents`:
 * 1. First-token prompt-cache warmup gate + stagger so worker #0 primes the
 *    shared provider prefix cache before workers #1..N launch.
 * 2. AIMD 429 rate-limit concurrency throttling + exponential cooldown +
 *    in-place task requeue so transient bursts recover without failing batches.
 */

export const DEFAULT_PARALLEL_WARMUP_TIMEOUT_MS = 6_000;
export const DEFAULT_PARALLEL_STAGGER_MS = 400;
export const DEFAULT_PARALLEL_RETRY_BASE_DELAY_MS = 2_000;
export const DEFAULT_PARALLEL_RETRY_MAX_DELAY_MS = 15_000;
export const DEFAULT_PARALLEL_MAX_RATE_LIMIT_RETRIES = 2;
const CLEAN_COMPLETIONS_FOR_RECOVERY = 3;

const RATE_LIMIT_ERROR_RE =
  /(?:\b429\b|rate[\s_-]*limit|too many requests|overloaded|capacity exhausted|requests per minute|tokens per minute)/iu;

const RETRY_AFTER_RE = /retry[\s_-]*after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/iu;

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

export function hasSharedParallelCacheGroup(
  tasks: ReadonlyArray<{ readonly modelKey?: string; readonly capability: string }>,
): boolean {
  if (tasks.length < 2) return false;
  const seen = new Set<string>();
  for (const task of tasks) {
    const key = `${task.modelKey ?? "default"}\0${task.capability}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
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

async function raceWithCleanDelay(
  ms: number,
  signal: AbortSignal | undefined,
  racers: readonly Promise<void>[],
): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  const localAbort = new AbortController();
  const forwardAbort = () => localAbort.abort();
  signal?.addEventListener("abort", forwardAbort, { once: true });
  try {
    await Promise.race([...racers, abortableDelay(ms, localAbort.signal)]);
  } finally {
    localAbort.abort();
    signal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Coordinates worker #0 cache priming before releasing workers #1..N with gentle stagger.
 */
export class ParallelWarmupGate {
  private readonly enabled: boolean;
  private readonly warmupTimeoutMs: number;
  private readonly staggerMs: number;
  private warmed = false;
  private resolveWarmup: (() => void) | null = null;
  private readonly warmupPromise: Promise<void>;

  constructor(options: {
    readonly enabled: boolean;
    readonly warmupTimeoutMs?: number;
    readonly staggerMs?: number;
  }) {
    this.enabled = options.enabled;
    this.warmupTimeoutMs = Math.max(0, options.warmupTimeoutMs ?? DEFAULT_PARALLEL_WARMUP_TIMEOUT_MS);
    this.staggerMs = Math.max(0, options.staggerMs ?? DEFAULT_PARALLEL_STAGGER_MS);
    this.warmupPromise = new Promise<void>((resolve) => {
      this.resolveWarmup = resolve;
    });
  }

  markWarmed(): void {
    if (this.warmed) return;
    this.warmed = true;
    this.resolveWarmup?.();
    this.resolveWarmup = null;
  }

  async waitForWorkerTurn(workerIndex: number, signal?: AbortSignal, doneSignal?: Promise<void>): Promise<void> {
    if (!this.enabled || workerIndex <= 0 || signal?.aborted) return;
    if (!this.warmed && this.warmupTimeoutMs > 0) {
      const racers = doneSignal ? [this.warmupPromise, doneSignal] : [this.warmupPromise];
      await raceWithCleanDelay(this.warmupTimeoutMs, signal, racers);
    }
    if (signal?.aborted) return;
    if (this.staggerMs > 0 && workerIndex > 1) {
      await raceWithCleanDelay((workerIndex - 1) * this.staggerMs, signal, doneSignal ? [doneSignal] : []);
    }
  }
}

export class ParallelTaskQueue {
  private readonly pending: number[];
  private unfinished: number;
  private readonly waiters: Array<() => void> = [];
  private resolveDone: (() => void) | null = null;
  readonly donePromise: Promise<void>;

  constructor(count: number) {
    this.pending = Array.from({ length: count }, (_, idx) => idx);
    this.unfinished = count;
    this.donePromise = new Promise<void>((resolve) => {
      if (count <= 0) resolve();
      else this.resolveDone = resolve;
    });
  }

  private wakeAll(): void {
    while (this.waiters.length > 0) this.waiters.shift()?.();
  }

  requeue(idx: number): void {
    this.pending.push(idx);
    this.wakeAll();
  }

  completeOne(): void {
    this.unfinished = Math.max(0, this.unfinished - 1);
    if (this.unfinished === 0) {
      this.resolveDone?.();
      this.resolveDone = null;
      this.wakeAll();
    }
  }

  drainRemaining(): number[] {
    const rest = this.pending.splice(0);
    this.unfinished = Math.max(0, this.unfinished - rest.length);
    if (this.unfinished === 0) {
      this.resolveDone?.();
      this.resolveDone = null;
    }
    this.wakeAll();
    return rest;
  }

  async next(signal?: AbortSignal): Promise<number | undefined> {
    while (this.unfinished > 0) {
      if (this.pending.length > 0) return this.pending.shift();
      if (signal?.aborted) return undefined;
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          const pos = this.waiters.indexOf(onWake);
          if (pos >= 0) this.waiters.splice(pos, 1);
          resolve();
        };
        const onWake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        this.waiters.push(onWake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return undefined;
  }
}

/**
 * AIMD rate-limit concurrency controller for parallel subagent worker pools.
 */
export class ParallelRateLimitController {
  private readonly maxConcurrency: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly now: () => number;
  private effectiveConcurrency: number;
  private activeWorkers = 0;
  private consecutive429s = 0;
  private cleanCompletions = 0;
  private cooldownUntilMs = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(options: {
    readonly maxConcurrency: number;
    readonly retryBaseDelayMs?: number;
    readonly retryMaxDelayMs?: number;
    readonly now?: () => number;
  }) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency));
    this.effectiveConcurrency = this.maxConcurrency;
    this.retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_PARALLEL_RETRY_BASE_DELAY_MS);
    this.retryMaxDelayMs = Math.max(this.retryBaseDelayMs, options.retryMaxDelayMs ?? DEFAULT_PARALLEL_RETRY_MAX_DELAY_MS);
    this.now = options.now ?? Date.now;
  }

  get currentConcurrencyLimit(): number {
    return this.effectiveConcurrency;
  }

  private wakeWaiters(): void {
    while (this.waiters.length > 0 && this.activeWorkers < this.effectiveConcurrency) {
      const next = this.waiters.shift();
      next?.();
    }
  }

  async acquire(signal?: AbortSignal): Promise<boolean> {
    while (!signal?.aborted) {
      const cooldownRemaining = this.cooldownUntilMs - this.now();
      if (cooldownRemaining > 0) {
        await abortableDelay(cooldownRemaining, signal);
        continue;
      }
      if (this.activeWorkers < this.effectiveConcurrency) {
        this.activeWorkers += 1;
        return true;
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(onWake);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve();
        };
        const onWake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        this.waiters.push(onWake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return false;
  }

  release(): void {
    this.activeWorkers = Math.max(0, this.activeWorkers - 1);
    this.wakeWaiters();
  }

  recordRateLimit(errorMessage?: string): number {
    this.consecutive429s += 1;
    this.cleanCompletions = 0;
    const activeAfterRelease = Math.max(1, this.activeWorkers - 1);
    this.effectiveConcurrency = Math.max(1, Math.min(this.effectiveConcurrency - 1, activeAfterRelease));
    const parsedRetryAfter = parseRetryAfterMs(errorMessage, this.retryMaxDelayMs);
    const backoff = Math.min(
      this.retryMaxDelayMs,
      this.retryBaseDelayMs * Math.pow(2, Math.min(4, this.consecutive429s - 1)),
    );
    const delayMs = parsedRetryAfter ?? backoff;
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, this.now() + delayMs);
    return delayMs;
  }

  recordCleanCompletion(): void {
    this.consecutive429s = 0;
    this.cleanCompletions += 1;
    if (this.cleanCompletions >= CLEAN_COMPLETIONS_FOR_RECOVERY && this.effectiveConcurrency < this.maxConcurrency) {
      this.effectiveConcurrency += 1;
      this.cleanCompletions = 0;
      this.wakeWaiters();
    }
  }
}
