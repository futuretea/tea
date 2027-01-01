import { createHash } from "node:crypto";
import { isVirtualModelLike } from "../config/routing/config.js";
import type { SubagentCapability } from "../config-schema.js";
import { abortableDelay } from "./parallel/rate-limiter.js";
import { type SubagentRequest, buildAppendSections } from "./policy-hooks.js";
import { resolveSubagentTools } from "./subagent-isolation.js";

export {
  DEFAULT_PARALLEL_MAX_RATE_LIMIT_RETRIES,
  DEFAULT_PARALLEL_RETRY_BASE_DELAY_MS,
  DEFAULT_PARALLEL_RETRY_MAX_DELAY_MS,
  DEFAULT_RATE_LIMIT_SCOPE,
  ParallelRateLimitController,
  abortableDelay,
  isRateLimitErrorMessage,
  parseRetryAfterMs,
  resolveParallelRateLimitScopeKey,
} from "./parallel/rate-limiter.js";

/**
 * Scheduling primitives for `runParallelReadonlySubagents`:
 * 1. Per-group prompt-cache warmup gate (grouped by actual model, endpoint, stable
 *    prompt prefix, and effective toolset) with leader failover on pre-output errors,
 *    bounded warmup timeout, abort hygiene, and immediate pass-through when cache
 *    sharing cannot be confirmed.
 * 2. Per-scope AIMD 429 rate-limit concurrency throttling + exponential cooldown +
 *    in-place task requeue (in `./parallel/rate-limiter.ts`).
 */

export const DEFAULT_PARALLEL_WARMUP_TIMEOUT_MS = 6_000;
export const DEFAULT_PARALLEL_STAGGER_MS = 400;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function isExcludedCustomToolName(name: string, excludedSet: ReadonlySet<string>): boolean {
  return excludedSet.has(name) || (excludedSet.has("mcp__*") && name.startsWith("mcp__"));
}

function collectEffectiveParallelTools(
  request: SubagentRequest,
  capability: SubagentCapability,
): {
  readonly toolNames: readonly string[];
  readonly customToolSchemas: ReadonlyArray<readonly [string, string, unknown]>;
} {
  const base = resolveSubagentTools(capability);
  const excludedSet = new Set<string>(base.excludedTools);
  const seen = new Set<string>();
  const customTools = (request.extraReadonlyTools ?? []).filter((tool) => {
    if (isExcludedCustomToolName(tool.name, excludedSet) || seen.has(tool.name)) return false;
    seen.add(tool.name);
    return true;
  });
  const extraNames = customTools.map((t) => t.name).filter((name) => !base.tools.includes(name));
  const toolNames = extraNames.length > 0 ? [...base.tools, ...extraNames] : base.tools;
  const customToolSchemas = customTools.map(
    (t) => [t.name, typeof t.description === "string" ? t.description : "", t.parameters ?? null] as const,
  );
  return { toolNames, customToolSchemas };
}

function extractNormalizedModelHeaders(raw: unknown): Array<readonly [string, string]> {
  if (!isPlainRecord(raw)) return [];
  return Object.entries(raw)
    .filter(([, v]) => typeof v === "string")
    .map(([k, v]) => [k.toLowerCase(), v as string] as const)
    .sort(([a], [b]) => a.localeCompare(b));
}

function extractCacheableModelEndpoint(request: SubagentRequest) {
  if (request.virtualModelTarget || isVirtualModelLike(request.model)) return undefined;
  const model = isPlainRecord(request.model) ? request.model : undefined;
  const provider = typeof model?.provider === "string" ? model.provider.trim() : "";
  const id = typeof model?.id === "string" ? model.id.trim() : "";
  if (!provider || !id) return undefined;
  if (isPlainRecord(model?.compat) && model.compat.promptCacheKeyMode === "disabled") return undefined;
  return {
    provider,
    id,
    api: typeof model?.api === "string" ? model.api.trim() : "",
    baseUrl: typeof model?.baseUrl === "string" ? model.baseUrl.trim().replace(/\/+$/, "") : "",
    headers: extractNormalizedModelHeaders(model?.headers),
  };
}

/**
 * Computes a deterministic cache-sharing group key for a parallel readonly subagent task.
 * Returns `undefined` whenever prompt-cache sharing cannot be confirmed (missing/incomplete
 * model identity, virtual smart routes, disabled caching, custom extensions, or resumed history),
 * signaling immediate pass-through without warmup gating.
 */
export function computeParallelCacheGroupKey(
  request: SubagentRequest,
  capability: SubagentCapability,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env.PI_CACHE_RETENTION?.trim().toLowerCase() === "none") return undefined;
  if (request.extraExtensionFactories?.length || request.resumeMessages?.length) return undefined;
  const endpoint = extractCacheableModelEndpoint(request);
  if (!endpoint) return undefined;

  const { toolNames, customToolSchemas } = collectEffectiveParallelTools(request, capability);
  const appendSections = buildAppendSections(request, capability, toolNames);
  const catalogSkills = (request.catalogSkills ?? [])
    .filter((s) => !s.disableModelInvocation)
    .map((s) => [s.name, s.description, s.filePath] as const);

  const payload = stableJson([
    endpoint.provider,
    endpoint.id,
    endpoint.api,
    endpoint.baseUrl,
    endpoint.headers,
    request.cwd,
    request.agentDir,
    request.thinkingLevel ?? "",
    toolNames,
    customToolSchemas,
    appendSections,
    catalogSkills,
  ]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

export function hasSharedParallelCacheGroup(
  groupKeys: ReadonlyArray<string | undefined>,
): boolean {
  const seen = new Set<string>();
  for (const key of groupKeys) {
    if (!key) continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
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

export type ParallelWarmupClaim =
  | { readonly kind: "pass" }
  | { readonly kind: "lead"; readonly groupKey: string; readonly token: number }
  | { readonly kind: "follow"; readonly followerIndex: number; readonly staggerUntilMs?: number };

type GroupWarmupStatus = "idle" | "warming" | "warmed" | "timed_out";

interface GroupWarmupEntry {
  status: GroupWarmupStatus;
  leaderToken: number;
  followerCount: number;
  deadlineAtMs?: number;
  releasedAtMs?: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Coordinates per-group cache priming: distinct groups run immediately in parallel,
 * while tasks within the same confirmed cache group wait for their leader's first
 * output and automatically hand leadership to the next sibling on pre-output failure.
 */
export class ParallelWarmupGate {
  private readonly enabled: boolean;
  private readonly warmupTimeoutMs: number;
  private readonly staggerMs: number;
  private readonly maxStaggerSlots: number;
  private readonly now: () => number;
  private readonly groups = new Map<string, GroupWarmupEntry>();
  private onStateChange?: () => void;

  constructor(options: {
    readonly enabled: boolean;
    readonly groupKeys: ReadonlyArray<string | undefined>;
    readonly maxConcurrency?: number;
    readonly warmupTimeoutMs?: number;
    readonly staggerMs?: number;
    readonly now?: () => number;
    readonly onStateChange?: () => void;
  }) {
    this.enabled = options.enabled;
    this.warmupTimeoutMs = Math.max(0, options.warmupTimeoutMs ?? DEFAULT_PARALLEL_WARMUP_TIMEOUT_MS);
    this.staggerMs = Math.max(0, options.staggerMs ?? DEFAULT_PARALLEL_STAGGER_MS);
    this.maxStaggerSlots = Math.max(0, Math.floor((options.maxConcurrency ?? 6) - 1));
    this.now = options.now ?? Date.now;
    this.onStateChange = options.onStateChange;

    if (this.enabled) {
      const counts = new Map<string, number>();
      for (const key of options.groupKeys) {
        if (!key) continue;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      for (const [key, count] of counts) {
        if (count >= 2) {
          this.groups.set(key, { status: "idle", leaderToken: 0, followerCount: 0 });
        }
      }
    }
  }

  setOnStateChange(listener: (() => void) | undefined): void {
    this.onStateChange = listener;
  }

  /**
   * Atomically checks whether a task in `groupKey` may dispatch now and claims its role.
   * Returns `undefined` when another sibling in the same group is currently warming.
   */
  tryClaim(groupKey: string | undefined, isRetry = false): ParallelWarmupClaim | undefined {
    if (!this.enabled || !groupKey) return { kind: "pass" };
    const entry = this.groups.get(groupKey);
    if (!entry) return { kind: "pass" };
    if (entry.status === "warming") return undefined;
    if (entry.status === "idle") {
      if (this.warmupTimeoutMs === 0) {
        entry.status = "timed_out";
        entry.releasedAtMs = this.now();
        return { kind: "pass" };
      }
      entry.status = "warming";
      entry.leaderToken += 1;
      return { kind: "lead", groupKey, token: entry.leaderToken };
    }
    if (isRetry || this.staggerMs <= 0 || entry.followerCount >= this.maxStaggerSlots) {
      return { kind: "follow", followerIndex: entry.followerCount + 1 };
    }
    entry.followerCount += 1;
    const slot = entry.followerCount;
    const staggerUntilMs =
      slot > 1 && entry.releasedAtMs !== undefined ? entry.releasedAtMs + (slot - 1) * this.staggerMs : undefined;
    return {
      kind: "follow",
      followerIndex: slot,
      ...(staggerUntilMs !== undefined ? { staggerUntilMs } : {}),
    };
  }

  startLeaderTimer(groupKey: string, token: number): void {
    const entry = this.groups.get(groupKey);
    if (!entry || entry.status !== "warming" || entry.leaderToken !== token) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const nowMs = this.now();
    entry.deadlineAtMs ??= nowMs + this.warmupTimeoutMs;
    const remaining = entry.deadlineAtMs - nowMs;
    if (remaining <= 0) {
      entry.status = "timed_out";
      entry.releasedAtMs = nowMs;
      this.onStateChange?.();
      return;
    }
    entry.timer = setTimeout(() => {
      if (entry.status !== "warming" || entry.leaderToken !== token) return;
      entry.timer = undefined;
      entry.status = "timed_out";
      entry.releasedAtMs = this.now();
      this.onStateChange?.();
    }, remaining);
    entry.timer.unref?.();
  }

  settleLeader(groupKey: string, token: number, warmed: boolean): void {
    const entry = this.groups.get(groupKey);
    if (!entry || entry.status !== "warming" || entry.leaderToken !== token) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const nowMs = this.now();
    if (warmed) {
      entry.status = "warmed";
      entry.releasedAtMs = nowMs;
    } else if (entry.deadlineAtMs !== undefined && nowMs >= entry.deadlineAtMs) {
      entry.status = "timed_out";
      entry.releasedAtMs = nowMs;
    } else {
      entry.status = "idle";
    }
    this.onStateChange?.();
  }

  async waitForStagger(claim: ParallelWarmupClaim, signal?: AbortSignal, doneSignal?: Promise<void>): Promise<void> {
    if (claim.kind !== "follow" || claim.staggerUntilMs === undefined || signal?.aborted) return;
    const remaining = claim.staggerUntilMs - this.now();
    if (remaining <= 0) return;
    await raceWithCleanDelay(remaining, signal, doneSignal ? [doneSignal] : []);
  }

  dispose(): void {
    for (const entry of this.groups.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    }
  }
}

export class ParallelTaskQueue {
  private readonly pending: number[];
  private unfinished: number;
  private readonly now?: () => number;
  private readonly waiters: Array<() => void> = [];
  private resolveDone: (() => void) | null = null;
  readonly donePromise: Promise<void>;

  constructor(count: number, now?: () => number) {
    this.pending = Array.from({ length: count }, (_, idx) => idx);
    this.unfinished = count;
    this.now = now;
    this.donePromise = new Promise<void>((resolve) => {
      if (count <= 0) resolve();
      else this.resolveDone = resolve;
    });
  }

  wake(): void {
    while (this.waiters.length > 0) this.waiters.shift()?.();
  }

  requeue(idx: number): void {
    this.pending.push(idx);
    this.wake();
  }

  completeOne(): void {
    this.unfinished = Math.max(0, this.unfinished - 1);
    if (this.unfinished === 0) {
      this.resolveDone?.();
      this.resolveDone = null;
      this.wake();
    }
  }

  drainRemaining(): number[] {
    const rest = this.pending.splice(0);
    this.unfinished = Math.max(0, this.unfinished - rest.length);
    if (this.unfinished === 0) {
      this.resolveDone?.();
      this.resolveDone = null;
    }
    this.wake();
    return rest;
  }

  private resolveWakeDelayMs(
    scanNowMs: number | undefined,
    getNextWakeDelayMs?: (pendingIndices: readonly number[], nowMs?: number) => number | undefined,
  ): number | undefined {
    const raw = getNextWakeDelayMs?.(this.pending, scanNowMs);
    if (raw === undefined || raw <= 0 || scanNowMs === undefined || !this.now) return raw;
    const remainingNow = scanNowMs + raw - this.now();
    return remainingNow <= 0 ? 0 : Math.min(raw, remainingNow);
  }

  private waitForWakeOrTimer(signal: AbortSignal | undefined, wakeDelayMs: number | undefined): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onWake = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        const pos = this.waiters.indexOf(onWake);
        if (pos >= 0) this.waiters.splice(pos, 1);
        cleanup();
        resolve();
      };
      this.waiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (wakeDelayMs !== undefined && wakeDelayMs > 0) {
        timer = setTimeout(() => {
          const pos = this.waiters.indexOf(onWake);
          if (pos >= 0) this.waiters.splice(pos, 1);
          onWake();
        }, wakeDelayMs);
        timer.unref?.();
      }
    });
  }

  async next<TClaim>(
    signal: AbortSignal | undefined,
    tryClaim: (idx: number, nowMs?: number) => TClaim | undefined,
    getNextWakeDelayMs?: (pendingIndices: readonly number[], nowMs?: number) => number | undefined,
  ): Promise<{ readonly idx: number; readonly claim: TClaim } | undefined> {
    let immediateRescans = 0;
    while (this.unfinished > 0) {
      if (signal?.aborted) return undefined;
      const scanNowMs = this.now?.();
      for (let i = 0; i < this.pending.length; i += 1) {
        const idx = this.pending[i]!;
        const claim = tryClaim(idx, scanNowMs);
        if (claim !== undefined) {
          this.pending.splice(i, 1);
          return { idx, claim };
        }
      }
      let wakeDelayMs = this.resolveWakeDelayMs(scanNowMs, getNextWakeDelayMs);
      if (wakeDelayMs !== undefined && wakeDelayMs <= 0) {
        if (immediateRescans === 0) {
          immediateRescans += 1;
          continue;
        }
        wakeDelayMs = 1;
      }
      immediateRescans = 0;
      await this.waitForWakeOrTimer(signal, wakeDelayMs);
    }
    return undefined;
  }
}
