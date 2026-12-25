import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type BgDeliveryChannel = "steer" | "followUp" | "nextTurn";
export type BgTurnOutcome = "completed" | "error" | "aborted";

export const BG_DELIVERY_BATCH_ID_KEY = "deliveryBatchId";
export const DEFAULT_BG_NOTIFY_BATCH_MAX_CHARS = 16 * 1024;
export const DEFAULT_BG_NOTIFY_BATCH_MAX_ITEMS = 32;
export const DEFAULT_BG_NOTIFY_MAX_RETAINED = 128;

export interface BgNotificationItem<TPayload> {
  readonly id: string;
  readonly payload: TPayload;
  readonly endedAt: number;
}

interface InternalNotificationEntry<TPayload> {
  readonly id: string;
  payload: TPayload;
  endedAt: number;
  deliveredAt?: number;
  consumedAt?: number;
  inFlight?: {
    readonly batchId: string;
    readonly channel: BgDeliveryChannel;
  };
}

export interface BgNotificationProjectionOptions {
  readonly maxRetained?: number;
}

export interface BgBatchLimits {
  readonly maxChars?: number;
  readonly maxItems?: number;
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * Pure state-projection queue for background completion notifications.
 *
 * Notifications are projected dynamically from entry state
 * (`deliveredAt === undefined && consumedAt === undefined && inFlight === undefined`)
 * rather than fire-and-forget one-shot callbacks. Pending undelivered entries are
 * never evicted when retention limits are exceeded.
 */
export class BgNotificationProjection<TPayload> {
  private readonly entries = new Map<string, InternalNotificationEntry<TPayload>>();
  private readonly consumedTombstones = new Map<string, number>();
  private readonly maxRetained: number;

  constructor(options?: BgNotificationProjectionOptions) {
    this.maxRetained = clampPositiveInt(options?.maxRetained, DEFAULT_BG_NOTIFY_MAX_RETAINED);
  }

  enqueue(id: string, payload: TPayload, endedAt = Date.now()): boolean {
    if (!id || this.consumedTombstones.has(id)) return false;
    const existing = this.entries.get(id);
    if (existing) {
      if (existing.deliveredAt !== undefined || existing.consumedAt !== undefined) return false;
      existing.payload = payload;
      existing.endedAt = endedAt;
      return true;
    }
    this.entries.set(id, { id, payload, endedAt });
    this.evictSettled();
    return true;
  }

  markConsumed(id: string, now = Date.now()): boolean {
    if (!id) return false;
    const existing = this.entries.get(id);
    if (existing) {
      if (existing.consumedAt === undefined) existing.consumedAt = now;
      existing.inFlight = undefined;
      this.evictSettled();
      return true;
    }
    this.consumedTombstones.set(id, now);
    if (this.consumedTombstones.size > this.maxRetained) {
      const oldest = this.consumedTombstones.keys().next().value;
      if (oldest !== undefined) this.consumedTombstones.delete(oldest);
    }
    return false;
  }

  selectBatch(
    measureChars: (item: BgNotificationItem<TPayload>) => number,
    limits?: BgBatchLimits,
  ): BgNotificationItem<TPayload>[] {
    const maxChars = clampPositiveInt(limits?.maxChars, DEFAULT_BG_NOTIFY_BATCH_MAX_CHARS);
    const maxItems = clampPositiveInt(limits?.maxItems, DEFAULT_BG_NOTIFY_BATCH_MAX_ITEMS);
    const candidates: BgNotificationItem<TPayload>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.deliveredAt !== undefined || entry.consumedAt !== undefined || entry.inFlight !== undefined) {
        continue;
      }
      candidates.push({ id: entry.id, payload: entry.payload, endedAt: entry.endedAt });
    }
    if (candidates.length === 0) return [];
    candidates.sort((a, b) => a.endedAt - b.endedAt);

    const selected: BgNotificationItem<TPayload>[] = [];
    let totalChars = 0;
    for (const candidate of candidates) {
      if (selected.length >= maxItems) break;
      const itemChars = Math.max(0, measureChars(candidate));
      // Always include the first item unconditionally so a single large payload can never livelock the queue.
      if (selected.length > 0 && totalChars + itemChars > maxChars) break;
      selected.push(candidate);
      totalChars += itemChars;
    }
    return selected;
  }

  markInFlight(batchId: string, ids: readonly string[], channel: BgDeliveryChannel): void {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry || entry.deliveredAt !== undefined || entry.consumedAt !== undefined) continue;
      entry.inFlight = { batchId, channel };
    }
  }

  ackBatch(batchId: string, now = Date.now()): number {
    if (!batchId) return 0;
    let acked = 0;
    for (const entry of this.entries.values()) {
      if (entry.inFlight?.batchId !== batchId) continue;
      entry.deliveredAt = now;
      entry.inFlight = undefined;
      acked += 1;
    }
    if (acked > 0) this.evictSettled();
    return acked;
  }

  releaseBatch(batchId: string): number {
    if (!batchId) return 0;
    let released = 0;
    for (const entry of this.entries.values()) {
      if (entry.inFlight?.batchId !== batchId) continue;
      entry.inFlight = undefined;
      released += 1;
    }
    return released;
  }

  releaseInFlightChannels(channels: readonly BgDeliveryChannel[]): number {
    if (channels.length === 0) return 0;
    const target = new Set<BgDeliveryChannel>(channels);
    let released = 0;
    for (const entry of this.entries.values()) {
      if (!entry.inFlight || !target.has(entry.inFlight.channel)) continue;
      entry.inFlight = undefined;
      released += 1;
    }
    return released;
  }

  pendingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.deliveredAt === undefined && entry.consumedAt === undefined) count += 1;
    }
    return count;
  }

  readyCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.deliveredAt === undefined && entry.consumedAt === undefined && entry.inFlight === undefined) {
        count += 1;
      }
    }
    return count;
  }

  size(): number {
    return this.entries.size;
  }

  reset(): void {
    this.entries.clear();
    this.consumedTombstones.clear();
  }

  private evictSettled(): void {
    if (this.entries.size <= this.maxRetained) return;
    const settled: InternalNotificationEntry<TPayload>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.deliveredAt !== undefined || entry.consumedAt !== undefined) {
        settled.push(entry);
      }
    }
    settled.sort((a, b) => a.endedAt - b.endedAt);
    let excess = this.entries.size - this.maxRetained;
    for (const entry of settled) {
      if (excess <= 0) break;
      this.entries.delete(entry.id);
      excess -= 1;
    }
  }
}

export interface BgNotificationHostOptions<TPayload> {
  readonly pi: ExtensionAPI;
  readonly customType: string;
  readonly measureItemChars: (item: BgNotificationItem<TPayload>) => number;
  readonly buildMessage: (
    items: ReadonlyArray<BgNotificationItem<TPayload>>,
    batchId: string,
  ) => { readonly content: string; readonly details: Record<string, unknown> };
  readonly onDeliveryError?: (
    items: ReadonlyArray<BgNotificationItem<TPayload>>,
    error: unknown,
    ctx: ExtensionContext | null,
  ) => void;
  readonly manageSessionLifecycle?: boolean;
  readonly maxBatchChars?: number;
  readonly maxBatchItems?: number;
  readonly maxRetained?: number;
}

export interface BgNotificationHost<TPayload> {
  notifyReady(id: string, payload: TPayload, ctx: ExtensionContext | null, endedAt?: number): void;
  markConsumed(id: string): void;
  activate(): void;
  reset(): void;
  dispose(): void;
  getPendingCount(): number;
}

function isContextIdle(ctx: ExtensionContext | null): boolean {
  if (!ctx || typeof ctx.isIdle !== "function") return true;
  try {
    return ctx.isIdle();
  } catch {
    // An invalidated runner throws from ctx.isIdle() via assertActive(); fail closed as non-idle.
    return false;
  }
}

function inferTurnOutcome(event: unknown): BgTurnOutcome {
  const rec = event as { outcome?: unknown; message?: { stopReason?: unknown } } | undefined;
  if (rec?.outcome === "aborted" || rec?.outcome === "error" || rec?.outcome === "completed") {
    return rec.outcome;
  }
  const stopReason = rec?.message?.stopReason;
  if (stopReason === "aborted") return "aborted";
  if (stopReason === "error") return "error";
  return "completed";
}

function extractAckBatchId(event: unknown, expectedCustomType: string): string | undefined {
  const msg = (event as { message?: { role?: unknown; customType?: unknown; details?: unknown } } | undefined)?.message;
  if (!msg || msg.role !== "custom" || msg.customType !== expectedCustomType) return undefined;
  const details = msg.details;
  if (!details || typeof details !== "object") return undefined;
  const raw = (details as Record<string, unknown>)[BG_DELIVERY_BATCH_ID_KEY];
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

interface BgNotificationHostState<TPayload> {
  readonly options: BgNotificationHostOptions<TPayload>;
  readonly projection: BgNotificationProjection<TPayload>;
  readonly limits: BgBatchLimits;
  batchSeq: number;
  epoch: number;
  disposed: boolean;
  lastTurnOutcome: BgTurnOutcome;
}

function deliverNotificationBatch<TPayload>(
  state: BgNotificationHostState<TPayload>,
  channel: BgDeliveryChannel,
  triggerTurn: boolean,
  ctx: ExtensionContext | null,
): boolean {
  const { pi, customType } = state.options;
  if (state.disposed || typeof pi.sendMessage !== "function") return false;
  const batch = state.projection.selectBatch(state.options.measureItemChars, state.limits);
  if (batch.length === 0) return false;
  const batchId = `${customType}:${++state.batchSeq}`;
  state.projection.markInFlight(batchId, batch.map((item) => item.id), channel);
  const built = state.options.buildMessage(batch, batchId);
  const details: Record<string, unknown> = { ...built.details, [BG_DELIVERY_BATCH_ID_KEY]: batchId };
  try {
    pi.sendMessage(
      { customType, content: built.content, display: true, details },
      { triggerTurn, deliverAs: channel },
    );
    return true;
  } catch (err) {
    state.projection.releaseBatch(batchId);
    try {
      state.options.onDeliveryError?.(batch, err, ctx);
    } catch {
      return false;
    }
    return false;
  }
}

function flushAfterManualCompaction<TPayload>(
  state: BgNotificationHostState<TPayload>,
  event: unknown,
  ctx: ExtensionContext,
  quietPark: boolean,
): void {
  const rec = event as { reason?: unknown; willRetry?: unknown } | undefined;
  if (state.disposed || rec?.reason !== "manual" || rec.willRetry === true) return;
  if (quietPark) {
    deliverNotificationBatch(state, "nextTurn", false, ctx);
    return;
  }
  if (isContextIdle(ctx)) {
    deliverNotificationBatch(state, "followUp", true, ctx);
    return;
  }
  // Pi emits session_compact right before _clearManualCompactionState(); a 0ms macrotask
  // guarantees emit() has resolved and isCompacting has cleared before checking isContextIdle().
  const flushEpoch = state.epoch;
  const timer = setTimeout(() => {
    if (state.disposed || state.epoch !== flushEpoch) return;
    if (isContextIdle(ctx)) deliverNotificationBatch(state, "followUp", true, ctx);
  }, 0);
  timer.unref?.();
}

function bindBgNotificationLifecycleHooks<TPayload>(state: BgNotificationHostState<TPayload>): void {
  const { pi, customType } = state.options;
  if (typeof pi.on !== "function") return;

  pi.on("before_agent_start", () => {
    if (!state.disposed) state.lastTurnOutcome = "completed";
  });
  pi.on("turn_end", (event, ctx) => {
    if (state.disposed) return;
    state.lastTurnOutcome = inferTurnOutcome(event);
    if (state.lastTurnOutcome === "completed") deliverNotificationBatch(state, "steer", true, ctx);
  });
  pi.on("agent_settled", (event, ctx) => {
    if (state.disposed) return;
    // Only release "steer": followUp is never queued into agent.followUpQueue during a run
    // (it runs directly or via _deferredSettledActions), so releasing followUp here would
    // duplicate a deferred batch if an earlier agent_settled listener runs a nested turn.
    state.projection.releaseInFlightChannels(["steer"]);
    const aborted = Boolean((event as { aborted?: unknown } | undefined)?.aborted);
    const quietPark = aborted || state.lastTurnOutcome !== "completed";
    state.lastTurnOutcome = "completed";
    deliverNotificationBatch(state, quietPark ? "nextTurn" : "followUp", !quietPark, ctx);
  });
  pi.on("session_compact", (event, ctx) => flushAfterManualCompaction(state, event, ctx, false));
  pi.on("session_compact_failed", (event, ctx) => flushAfterManualCompaction(state, event, ctx, true));
  pi.on("message_end", (event) => {
    if (state.disposed) return;
    const batchId = extractAckBatchId(event, customType);
    if (batchId) state.projection.ackBatch(batchId);
  });

  if (state.options.manageSessionLifecycle === false) return;
  pi.on("session_start", () => {
    state.epoch += 1;
    state.disposed = false;
    state.lastTurnOutcome = "completed";
    state.projection.reset();
  });
  pi.on("session_tree", () => {
    state.epoch += 1;
    state.lastTurnOutcome = "completed";
    state.projection.reset();
  });
  pi.on("session_shutdown", () => {
    state.epoch += 1;
    state.disposed = true;
    state.lastTurnOutcome = "completed";
    state.projection.reset();
  });
}

export function createBgNotificationHost<TPayload>(
  options: BgNotificationHostOptions<TPayload>,
): BgNotificationHost<TPayload> {
  const state: BgNotificationHostState<TPayload> = {
    options,
    projection: new BgNotificationProjection<TPayload>({ maxRetained: options.maxRetained }),
    limits: { maxChars: options.maxBatchChars, maxItems: options.maxBatchItems },
    batchSeq: 0,
    epoch: 0,
    disposed: false,
    lastTurnOutcome: "completed",
  };
  bindBgNotificationLifecycleHooks(state);

  return {
    notifyReady(id: string, payload: TPayload, ctx: ExtensionContext | null, endedAt?: number): void {
      if (state.disposed) return;
      if (!state.projection.enqueue(id, payload, endedAt)) return;
      if (isContextIdle(ctx)) deliverNotificationBatch(state, "followUp", true, ctx);
    },
    markConsumed(id: string): void {
      state.projection.markConsumed(id);
    },
    activate(): void {
      state.disposed = false;
    },
    reset(): void {
      state.epoch += 1;
      state.lastTurnOutcome = "completed";
      state.projection.reset();
    },
    dispose(): void {
      state.epoch += 1;
      state.disposed = true;
      state.lastTurnOutcome = "completed";
      state.projection.reset();
    },
    getPendingCount(): number {
      return state.projection.pendingCount();
    },
  };
}
