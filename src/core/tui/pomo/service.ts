import {
  type PomoStoreMutationResult,
  applyFocusCompletionToStats,
  computeActiveStreakDays,
  createEmptyPomoStats,
  normalizePomoSettings,
  readPomoStoreState,
  recordPomoFocusCompletion,
  resetPomoStatsInStore,
  sanitizePomoLabel,
  savePomoSettings,
} from "./store.js";
import {
  BUILTIN_POMO_PRESETS,
  POMO_LIMITS,
  type PomoCompletionEvent,
  type PomoPhase,
  type PomoPreset,
  type PomoSettings,
  type PomoSnapshot,
  type PomoStatus,
  type PomoStoreState,
  formatLocalDateKey,
  getPhaseDurationMinutes,
} from "./types.js";

const SHARED_SERVICE_SYMBOL = Symbol.for("tea.pomodoroService.v1");
const EXIT_HOOK_SYMBOL = Symbol.for("tea.pomodoroExitHook.v1");
const MIN_TICK_DELAY_MS = 50;

export type PomoSnapshotListener = (snapshot: PomoSnapshot) => void;
export type PomoCompletionListener = (event: PomoCompletionEvent) => void;

export interface PomodoroServiceDeps {
  readonly now?: () => number;
}

function clampPhaseMinutes(phase: PomoPhase, rawMinutes: number): number {
  const rounded = Math.round(rawMinutes);
  if (phase === "focus") {
    return Math.max(POMO_LIMITS.minFocusMinutes, Math.min(POMO_LIMITS.maxFocusMinutes, rounded));
  }
  if (phase === "short_break") {
    return Math.max(POMO_LIMITS.minShortBreakMinutes, Math.min(POMO_LIMITS.maxShortBreakMinutes, rounded));
  }
  return Math.max(POMO_LIMITS.minLongBreakMinutes, Math.min(POMO_LIMITS.maxLongBreakMinutes, rounded));
}

export class PomodoroService {
  private teaHome: string;
  private readonly now: () => number;
  private readonly snapshotListeners = new Set<PomoSnapshotListener>();
  private readonly completionListeners = new Set<PomoCompletionListener>();
  private storeState: PomoStoreState;

  private status: PomoStatus = "idle";
  private phase: PomoPhase = "focus";
  private nextPhase: PomoPhase = "focus";
  private totalDurationMs: number;
  private remainingMs: number;
  private endsAtMs: number | null = null;
  private completedInCycle = 0;
  private label: string | null = null;
  private lastCompletedPhase: PomoPhase | null = null;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private persistQueue: Promise<unknown> = Promise.resolve();
  private persistSeq = 0;

  constructor(teaHome: string, deps: PomodoroServiceDeps = {}) {
    this.teaHome = teaHome;
    this.now = deps.now ?? Date.now;
    this.storeState = readPomoStoreState(teaHome);
    const defaultMs = this.storeState.settings.focusMinutes * 60_000;
    this.totalDurationMs = defaultMs;
    this.remainingMs = defaultMs;
  }

  configureHome(teaHome: string): void {
    if (this.teaHome === teaHome) return;
    this.teaHome = teaHome;
    this.storeState = readPomoStoreState(teaHome);
    if (this.status === "idle") {
      const defaultMs = this.storeState.settings.focusMinutes * 60_000;
      this.totalDurationMs = defaultMs;
      this.remainingMs = defaultMs;
    }
    this.emitSnapshot();
  }

  getSnapshot(): PomoSnapshot {
    const nowMs = this.now();
    const todayDate = formatLocalDateKey(nowMs);
    const liveRemaining =
      this.status === "running" && this.endsAtMs !== null
        ? Math.max(0, this.endsAtMs - nowMs)
        : this.remainingMs;
    return {
      status: this.status,
      phase: this.phase,
      nextPhase: this.nextPhase,
      remainingMs: liveRemaining,
      totalDurationMs: this.totalDurationMs,
      completedInCycle: this.completedInCycle,
      label: this.label,
      settings: this.storeState.settings,
      stats: this.storeState.stats,
      todayDate,
      todayCompleted: this.storeState.stats.dailyCounts[todayDate] ?? 0,
      activeStreakDays: computeActiveStreakDays(this.storeState.stats, todayDate),
      lastCompletedPhase: this.lastCompletedPhase,
    };
  }

  subscribe(listener: PomoSnapshotListener): () => void {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  subscribeCompletion(listener: PomoCompletionListener): () => void {
    this.completionListeners.add(listener);
    return () => {
      this.completionListeners.delete(listener);
    };
  }

  flushPersist(): Promise<void> {
    return this.persistQueue.then(() => undefined);
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const fn of this.snapshotListeners) {
      try {
        fn(snap);
      } catch {
        this.snapshotListeners.delete(fn);
      }
    }
  }

  private emitCompletion(event: PomoCompletionEvent): void {
    for (const fn of this.completionListeners) {
      try {
        fn(event);
      } catch {
        this.completionListeners.delete(fn);
      }
    }
  }

  private enqueuePersist(task: (targetTeaHome: string) => Promise<PomoStoreMutationResult>): void {
    const targetHome = this.teaHome;
    const seq = ++this.persistSeq;
    this.persistQueue = this.persistQueue
      .then(async () => {
        const res = await task(targetHome);
        if (!res.ok || targetHome !== this.teaHome || seq !== this.persistSeq) return;
        this.storeState = res.state;
        if (this.status === "idle") {
          const defaultMs = res.state.settings.focusMinutes * 60_000;
          this.totalDurationMs = defaultMs;
          this.remainingMs = defaultMs;
        }
        this.emitSnapshot();
      })
      .catch(() => {});
  }

  private clearTimer(): void {
    if (this.tickTimer !== null) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private scheduleNextTick(): void {
    this.clearTimer();
    if (this.status !== "running" || this.endsAtMs === null) return;
    const rem = Math.max(0, this.endsAtMs - this.now());
    if (rem === 0) {
      this.completeRunningPhase();
      return;
    }
    const subSecond = rem % 1000;
    const delay = Math.max(MIN_TICK_DELAY_MS, subSecond === 0 ? 1000 : subSecond);
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      this.syncClock();
    }, delay);
    this.tickTimer.unref?.();
  }

  syncClock(): void {
    if (this.status !== "running" || this.endsAtMs === null) return;
    const rem = Math.max(0, this.endsAtMs - this.now());
    if (rem === 0) {
      this.completeRunningPhase();
      return;
    }
    this.remainingMs = rem;
    this.emitSnapshot();
    this.scheduleNextTick();
  }

  private startPhase(phase: PomoPhase, overrideMinutes?: number): PomoSnapshot {
    this.clearTimer();
    const baseMinutes = getPhaseDurationMinutes(phase, this.storeState.settings);
    const minutes =
      typeof overrideMinutes === "number" && Number.isFinite(overrideMinutes) && overrideMinutes > 0
        ? clampPhaseMinutes(phase, overrideMinutes)
        : baseMinutes;
    const durationMs = minutes * 60_000;
    this.phase = phase;
    this.nextPhase = this.resolveSubsequentPhase(phase, this.completedInCycle);
    this.totalDurationMs = durationMs;
    this.remainingMs = durationMs;
    this.endsAtMs = this.now() + durationMs;
    this.status = "running";
    this.lastCompletedPhase = null;
    this.emitSnapshot();
    this.scheduleNextTick();
    return this.getSnapshot();
  }

  private resolveSubsequentPhase(phase: PomoPhase, completedInCycle: number): PomoPhase {
    if (phase === "focus") {
      return completedInCycle >= this.storeState.settings.longBreakInterval ? "long_break" : "short_break";
    }
    return "focus";
  }

  private completeRunningPhase(): void {
    this.clearTimer();
    const nowMs = this.now();
    const completedPhase = this.phase;
    const completedDurationMinutes = Math.max(1, Math.round(this.totalDurationMs / 60_000));
    const dateKey = formatLocalDateKey(nowMs);

    if (completedPhase === "focus") {
      this.completedInCycle += 1;
      const entry = {
        completedAt: nowMs,
        durationMinutes: completedDurationMinutes,
        label: this.label ?? undefined,
        dateKey,
      };
      this.storeState = {
        ...this.storeState,
        stats: applyFocusCompletionToStats(this.storeState.stats, entry),
      };
      this.enqueuePersist((home) => recordPomoFocusCompletion(home, entry));
    } else if (completedPhase === "long_break") {
      this.completedInCycle = 0;
    }

    const nextPhase = this.resolveSubsequentPhase(completedPhase, this.completedInCycle);
    this.status = "awaiting_next";
    this.remainingMs = 0;
    this.endsAtMs = null;
    this.nextPhase = nextPhase;
    this.lastCompletedPhase = completedPhase;

    const todayCompleted = this.storeState.stats.dailyCounts[dateKey] ?? 0;
    const completionEvent: PomoCompletionEvent = {
      completedPhase,
      completedDurationMinutes,
      nextPhase,
      nextDurationMinutes: getPhaseDurationMinutes(nextPhase, this.storeState.settings),
      label: this.label,
      todayCompleted,
      totalCompleted: this.storeState.stats.totalCompleted,
      completedInCycle: this.completedInCycle,
      longBreakInterval: this.storeState.settings.longBreakInterval,
      bellEnabled: this.storeState.settings.bellEnabled,
    };

    this.emitSnapshot();
    this.emitCompletion(completionEvent);
  }

  startFocus(options?: { readonly minutes?: number; readonly label?: string | null }): PomoSnapshot {
    if (options?.label !== undefined) {
      this.label = options.label === null ? null : sanitizePomoLabel(options.label) ?? null;
    }
    if (this.completedInCycle >= this.storeState.settings.longBreakInterval) {
      this.completedInCycle = 0;
    }
    return this.startPhase("focus", options?.minutes);
  }

  startBreak(kind: "auto" | "short" | "long" = "auto", overrideMinutes?: number): PomoSnapshot {
    const targetPhase: PomoPhase =
      kind === "long"
        ? "long_break"
        : kind === "short"
          ? "short_break"
          : this.completedInCycle >= this.storeState.settings.longBreakInterval
            ? "long_break"
            : "short_break";
    return this.startPhase(targetPhase, overrideMinutes);
  }

  startNext(): PomoSnapshot {
    if (this.status === "idle") return this.startFocus();
    if (this.status === "paused") {
      this.resume();
      return this.getSnapshot();
    }
    const target = this.status === "awaiting_next"
      ? this.nextPhase
      : this.resolveSubsequentPhase(this.phase, this.completedInCycle);
    if (target === "focus") return this.startFocus();
    return this.startPhase(target);
  }

  pause(): boolean {
    if (this.status !== "running" || this.endsAtMs === null) return false;
    this.clearTimer();
    const rem = Math.max(0, this.endsAtMs - this.now());
    this.endsAtMs = null;
    if (rem === 0) {
      this.completeRunningPhase();
      return false;
    }
    this.remainingMs = rem;
    this.status = "paused";
    this.emitSnapshot();
    return true;
  }

  resume(): boolean {
    if (this.status !== "paused") return false;
    if (this.remainingMs <= 0) {
      this.startNext();
      return true;
    }
    this.endsAtMs = this.now() + this.remainingMs;
    this.status = "running";
    this.emitSnapshot();
    this.scheduleNextTick();
    return true;
  }

  togglePauseOrStart(): PomoSnapshot {
    if (this.status === "running") {
      this.pause();
      return this.getSnapshot();
    }
    if (this.status === "paused") {
      this.resume();
      return this.getSnapshot();
    }
    if (this.status === "awaiting_next") {
      return this.startNext();
    }
    return this.startFocus();
  }

  skip(): PomoSnapshot {
    this.clearTimer();
    this.endsAtMs = null;
    if (this.status === "idle") {
      return this.startFocus();
    }
    if (this.status === "awaiting_next") {
      if (this.nextPhase === "long_break") {
        this.completedInCycle = 0;
        this.nextPhase = "focus";
      } else if (this.nextPhase === "short_break") {
        this.nextPhase = "focus";
      } else {
        this.nextPhase = this.completedInCycle >= this.storeState.settings.longBreakInterval ? "long_break" : "short_break";
      }
      this.emitSnapshot();
      return this.getSnapshot();
    }
    // Skipping an active/paused phase does NOT credit a completed focus block.
    if (this.phase === "long_break") {
      this.completedInCycle = 0;
    }
    this.nextPhase = this.resolveSubsequentPhase(this.phase, this.completedInCycle);
    this.status = "awaiting_next";
    this.remainingMs = 0;
    this.lastCompletedPhase = null;
    this.emitSnapshot();
    return this.getSnapshot();
  }

  private resetToIdleFocusState(): void {
    this.clearTimer();
    this.endsAtMs = null;
    this.status = "idle";
    this.phase = "focus";
    this.nextPhase = "focus";
    this.lastCompletedPhase = null;
    const defaultMs = this.storeState.settings.focusMinutes * 60_000;
    this.totalDurationMs = defaultMs;
    this.remainingMs = defaultMs;
  }

  reset(): PomoSnapshot {
    this.clearTimer();
    this.endsAtMs = null;
    if (this.status === "idle" || this.status === "awaiting_next") {
      this.resetToIdleFocusState();
      this.emitSnapshot();
      return this.getSnapshot();
    }
    const durationMs =
      this.totalDurationMs > 0
        ? this.totalDurationMs
        : getPhaseDurationMinutes(this.phase, this.storeState.settings) * 60_000;
    this.totalDurationMs = durationMs;
    this.remainingMs = durationMs;
    this.status = "paused";
    this.emitSnapshot();
    return this.getSnapshot();
  }

  stop(): PomoSnapshot {
    this.resetToIdleFocusState();
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setLabel(rawLabel: string | null): string | null {
    const clean = rawLabel === null ? null : sanitizePomoLabel(rawLabel) ?? null;
    this.label = clean;
    this.emitSnapshot();
    return clean;
  }

  updateSettings(patch: Partial<PomoSettings>): PomoSettings {
    const nextSettings = normalizePomoSettings(patch, this.storeState.settings);
    this.storeState = { ...this.storeState, settings: nextSettings };
    if (this.status === "idle") {
      const defaultMs = nextSettings.focusMinutes * 60_000;
      this.totalDurationMs = defaultMs;
      this.remainingMs = defaultMs;
    }
    this.enqueuePersist((home) => savePomoSettings(home, patch));
    this.emitSnapshot();
    return nextSettings;
  }

  findPreset(query: string): PomoPreset | null {
    const lower = query.trim().toLowerCase();
    if (!lower) return null;
    return (
      BUILTIN_POMO_PRESETS.find((p) => p.id === lower || p.name.toLowerCase() === lower) ??
      BUILTIN_POMO_PRESETS.find((p) => p.id.startsWith(lower) || p.name.toLowerCase().includes(lower)) ??
      null
    );
  }

  applyPreset(presetIdOrQuery: string): PomoPreset | null {
    const preset = this.findPreset(presetIdOrQuery);
    if (!preset) return null;
    this.updateSettings({
      focusMinutes: preset.focusMinutes,
      shortBreakMinutes: preset.shortBreakMinutes,
      longBreakMinutes: preset.longBreakMinutes,
      longBreakInterval: preset.longBreakInterval,
    });
    return preset;
  }

  toggleBell(): boolean {
    const next = !this.storeState.settings.bellEnabled;
    this.updateSettings({ bellEnabled: next });
    return next;
  }

  setBell(enabled: boolean): boolean {
    this.updateSettings({ bellEnabled: enabled });
    return enabled;
  }

  resetStats(): void {
    this.storeState = { ...this.storeState, stats: createEmptyPomoStats() };
    this.completedInCycle = 0;
    this.enqueuePersist((home) => resetPomoStatsInStore(home));
    this.emitSnapshot();
  }

  dispose(): void {
    this.resetToIdleFocusState();
    this.emitSnapshot();
  }

  forceDisposeSync(): void {
    this.resetToIdleFocusState();
  }
}

export function peekSharedPomodoroService(): PomodoroService | undefined {
  const g = globalThis as Record<symbol, unknown>;
  return g[SHARED_SERVICE_SYMBOL] as PomodoroService | undefined;
}

export function getSharedPomodoroService(teaHome: string): PomodoroService {
  const g = globalThis as Record<symbol, unknown>;
  let service = g[SHARED_SERVICE_SYMBOL] as PomodoroService | undefined;
  if (!service) {
    service = new PomodoroService(teaHome);
    g[SHARED_SERVICE_SYMBOL] = service;
  } else {
    service.configureHome(teaHome);
  }
  if (!g[EXIT_HOOK_SYMBOL]) {
    g[EXIT_HOOK_SYMBOL] = true;
    process.once("exit", () => {
      const current = g[SHARED_SERVICE_SYMBOL] as PomodoroService | undefined;
      current?.forceDisposeSync();
    });
  }
  return service;
}
