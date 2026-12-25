/**
 * Two-tier stream inactivity watchdog with local event-loop stall detection
 * and pause/resume guards for tool execution and blocking UI prompts.
 */

import type { StreamInactivityWatchdogConfig } from "../../config-schema.js";

export const DEFAULT_STREAM_IDLE_MS = 120_000;
export const DEFAULT_REASONING_STREAM_IDLE_MS = 480_000;
export const DEFAULT_KEEPALIVE_DEAD_MS = 60_000;
export const MAX_LOCAL_STALL_REARMS = 3;

const STREAM_ACTIVITY_DELTA_TYPES = new Set([
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);

export function isStreamActivityDeltaEvent(delta: unknown): boolean {
  if (!delta || typeof delta !== "object") return false;
  const type = (delta as { type?: unknown }).type;
  return typeof type === "string" && STREAM_ACTIVITY_DELTA_TYPES.has(type);
}

export interface ResolvedStreamWatchdogPolicy {
  readonly enabled: boolean;
  readonly idleMs: number;
  readonly reasoningIdleMs: number;
  readonly keepaliveDeadMs: number;
}

export function resolveStreamWatchdogPolicy(
  raw: boolean | StreamInactivityWatchdogConfig | undefined,
): ResolvedStreamWatchdogPolicy {
  if (raw === false) {
    return {
      enabled: false,
      idleMs: DEFAULT_STREAM_IDLE_MS,
      reasoningIdleMs: DEFAULT_REASONING_STREAM_IDLE_MS,
      keepaliveDeadMs: DEFAULT_KEEPALIVE_DEAD_MS,
    };
  }
  if (raw === undefined || raw === true) {
    return {
      enabled: true,
      idleMs: DEFAULT_STREAM_IDLE_MS,
      reasoningIdleMs: DEFAULT_REASONING_STREAM_IDLE_MS,
      keepaliveDeadMs: DEFAULT_KEEPALIVE_DEAD_MS,
    };
  }
  return {
    enabled: raw.enabled !== false,
    idleMs: raw.idleMs ?? DEFAULT_STREAM_IDLE_MS,
    reasoningIdleMs: raw.reasoningIdleMs ?? DEFAULT_REASONING_STREAM_IDLE_MS,
    keepaliveDeadMs: raw.keepaliveDeadMs ?? DEFAULT_KEEPALIVE_DEAD_MS,
  };
}

export interface StreamInactivityTimeoutInfo {
  readonly tier: "delta_idle" | "keepalive_dead_socket";
  readonly elapsedMs: number;
  readonly localStall: boolean;
}

export class EventLoopLagMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = 0;
  private recentMaxLagMs = 0;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(options?: { intervalMs?: number; now?: () => number }) {
    this.intervalMs = options?.intervalMs ?? 2_000;
    this.now = options?.now ?? (() => Date.now());
  }

  start(): void {
    if (this.timer) return;
    this.lastTickAt = this.now();
    this.recentMaxLagMs = 0;
    this.timer = setInterval(() => {
      const current = this.now();
      const lag = Math.max(0, current - this.lastTickAt - this.intervalMs);
      if (lag > this.recentMaxLagMs) this.recentMaxLagMs = lag;
      this.lastTickAt = current;
    }, this.intervalMs);
    this.timer.unref?.();
  }

  consumeRecentMaxLagMs(): number {
    const current = this.now();
    const pendingLag = this.lastTickAt > 0 ? Math.max(0, current - this.lastTickAt - this.intervalMs) : 0;
    const maxLag = Math.max(this.recentMaxLagMs, pendingLag);
    this.recentMaxLagMs = 0;
    this.lastTickAt = current;
    return maxLag;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.lastTickAt = 0;
    this.recentMaxLagMs = 0;
  }
}

export function isProviderKeepaliveEvent(data: unknown): boolean {
  if (typeof data === "string") {
    const lower = data.trim().toLowerCase();
    return lower === "" || lower === "ping" || lower.startsWith(": ping") || lower.includes("keepalive");
  }
  if (!data || typeof data !== "object") return false;
  const rec = data as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
  return (
    type === "ping" ||
    type === "keepalive" ||
    type === "keep_alive" ||
    type === "response.in_progress" ||
    type === "response.queued"
  );
}

export interface StreamWatchdogArmOptions {
  readonly idleMs: number;
  readonly keepaliveDeadMs: number;
  readonly onTimeout: (info: StreamInactivityTimeoutInfo) => void;
}

export class StreamInactivityWatchdog {
  private readonly lagMonitor: EventLoopLagMonitor;
  private readonly now: () => number;
  private armed: StreamWatchdogArmOptions | null = null;
  private armedAt = 0;
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveObserved = false;
  private toolPauseCount = 0;
  private uiPauseCount = 0;
  private localStallRearms = 0;
  private tripped = false;

  constructor(options?: { lagMonitor?: EventLoopLagMonitor; now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
    this.lagMonitor = options?.lagMonitor ?? new EventLoopLagMonitor({ now: this.now });
  }

  private isPaused(): boolean {
    return this.toolPauseCount > 0 || this.uiPauseCount > 0;
  }

  private clearTimers(): void {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    if (this.keepaliveTimer) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private scheduleDeltaTimer(): void {
    if (!this.armed || this.tripped || this.isPaused()) return;
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    const { idleMs } = this.armed;
    this.deltaTimer = setTimeout(() => this.handleTimerExpired("delta_idle", idleMs), idleMs);
    this.deltaTimer.unref?.();
  }

  private scheduleKeepaliveTimer(): void {
    if (!this.armed || this.tripped || this.isPaused() || !this.keepaliveObserved) return;
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer);
    const { keepaliveDeadMs } = this.armed;
    this.keepaliveTimer = setTimeout(
      () => this.handleTimerExpired("keepalive_dead_socket", keepaliveDeadMs),
      keepaliveDeadMs,
    );
    this.keepaliveTimer.unref?.();
  }

  private handleTimerExpired(tier: "delta_idle" | "keepalive_dead_socket", timerMs: number): void {
    if (!this.armed || this.tripped || this.isPaused()) return;
    const maxLag = this.lagMonitor.consumeRecentMaxLagMs();
    const localStall = maxLag >= Math.floor(timerMs / 2);
    if (localStall && this.localStallRearms < MAX_LOCAL_STALL_REARMS) {
      this.localStallRearms += 1;
      // Re-arm BOTH tiers together because consumeRecentMaxLagMs() cleared the stall window.
      this.scheduleDeltaTimer();
      this.scheduleKeepaliveTimer();
      return;
    }
    this.tripped = true;
    const cb = this.armed.onTimeout;
    const elapsedMs = Math.max(0, this.now() - this.armedAt);
    this.clearTimers();
    this.lagMonitor.stop();
    cb({ tier, elapsedMs, localStall });
  }

  arm(options: StreamWatchdogArmOptions): void {
    this.disarm();
    this.armed = options;
    this.armedAt = this.now();
    this.keepaliveObserved = false;
    this.localStallRearms = 0;
    this.tripped = false;
    this.lagMonitor.start();
    if (!this.isPaused()) {
      this.scheduleDeltaTimer();
    }
  }

  onModelDelta(): void {
    if (!this.armed || this.tripped) return;
    this.armedAt = this.now();
    this.localStallRearms = 0;
    this.scheduleDeltaTimer();
    if (this.keepaliveObserved) this.scheduleKeepaliveTimer();
  }

  onProviderStreamEvent(data: unknown): void {
    if (!this.armed || this.tripped) return;
    if (isProviderKeepaliveEvent(data)) {
      this.keepaliveObserved = true;
    }
    if (this.keepaliveObserved) {
      this.scheduleKeepaliveTimer();
    }
  }

  pauseToolExecution(): void {
    this.toolPauseCount += 1;
    if (this.isPaused()) this.clearTimers();
  }

  resumeToolExecution(): void {
    if (this.toolPauseCount > 0) this.toolPauseCount -= 1;
    if (!this.isPaused() && this.armed && !this.tripped) {
      this.armedAt = this.now();
      this.scheduleDeltaTimer();
      this.scheduleKeepaliveTimer();
    }
  }

  pauseUiPrompt(): void {
    this.uiPauseCount += 1;
    if (this.isPaused()) this.clearTimers();
  }

  resumeUiPrompt(): void {
    if (this.uiPauseCount > 0) this.uiPauseCount -= 1;
    if (!this.isPaused() && this.armed && !this.tripped) {
      this.armedAt = this.now();
      this.scheduleDeltaTimer();
      this.scheduleKeepaliveTimer();
    }
  }

  disarm(): void {
    this.clearTimers();
    this.lagMonitor.stop();
    this.armed = null;
    this.keepaliveObserved = false;
    this.localStallRearms = 0;
    this.tripped = false;
  }

  dispose(): void {
    this.disarm();
    this.toolPauseCount = 0;
    this.uiPauseCount = 0;
  }
}
