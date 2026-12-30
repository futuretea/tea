export type PomoPhase = "focus" | "short_break" | "long_break";

export type PomoStatus = "idle" | "running" | "paused" | "awaiting_next";

export type PomoPanelTab = "timer" | "presets" | "stats";

export interface PomoSettings {
  readonly focusMinutes: number;
  readonly shortBreakMinutes: number;
  readonly longBreakMinutes: number;
  readonly longBreakInterval: number;
  readonly bellEnabled: boolean;
}

export interface PomoPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly focusMinutes: number;
  readonly shortBreakMinutes: number;
  readonly longBreakMinutes: number;
  readonly longBreakInterval: number;
}

export interface PomoHistoryEntry {
  readonly completedAt: number;
  readonly durationMinutes: number;
  readonly label?: string;
}

export interface PomoStats {
  readonly totalCompleted: number;
  readonly totalFocusMinutes: number;
  readonly currentStreakDays: number;
  readonly bestStreakDays: number;
  readonly lastCompletedDate: string | null;
  readonly dailyCounts: Readonly<Record<string, number>>;
  readonly recent: readonly PomoHistoryEntry[];
}

export interface PomoStoreState {
  readonly settings: PomoSettings;
  readonly stats: PomoStats;
}

export interface PomoCompletionEvent {
  readonly completedPhase: PomoPhase;
  readonly completedDurationMinutes: number;
  readonly nextPhase: PomoPhase;
  readonly nextDurationMinutes: number;
  readonly label: string | null;
  readonly todayCompleted: number;
  readonly totalCompleted: number;
  readonly completedInCycle: number;
  readonly longBreakInterval: number;
  readonly bellEnabled: boolean;
}

export interface PomoSnapshot {
  readonly status: PomoStatus;
  readonly phase: PomoPhase;
  readonly nextPhase: PomoPhase;
  readonly remainingMs: number;
  readonly totalDurationMs: number;
  readonly completedInCycle: number;
  readonly label: string | null;
  readonly settings: PomoSettings;
  readonly stats: PomoStats;
  readonly todayDate: string;
  readonly todayCompleted: number;
  readonly activeStreakDays: number;
  readonly lastCompletedPhase: PomoPhase | null;
}

export const POMO_LIMITS = {
  minFocusMinutes: 1,
  maxFocusMinutes: 180,
  minShortBreakMinutes: 1,
  maxShortBreakMinutes: 60,
  minLongBreakMinutes: 1,
  maxLongBreakMinutes: 90,
  minLongBreakInterval: 2,
  maxLongBreakInterval: 8,
  maxLabelChars: 80,
  maxRecentEntries: 50,
  maxDailyCountDays: 90,
} as const;

export const DEFAULT_POMO_SETTINGS: PomoSettings = {
  focusMinutes: 25,
  shortBreakMinutes: 5,
  longBreakMinutes: 15,
  longBreakInterval: 4,
  bellEnabled: true,
};

export const BUILTIN_POMO_PRESETS: readonly PomoPreset[] = [
  {
    id: "classic",
    name: "Classic 25/5",
    description: "Standard 25m focus, 5m short break, 15m long break",
    focusMinutes: 25,
    shortBreakMinutes: 5,
    longBreakMinutes: 15,
    longBreakInterval: 4,
  },
  {
    id: "deep",
    name: "Deep Work 50/10",
    description: "Extended 50m flow blocks with 10m recovery breaks",
    focusMinutes: 50,
    shortBreakMinutes: 10,
    longBreakMinutes: 20,
    longBreakInterval: 3,
  },
  {
    id: "long",
    name: "Long Focus 45/10",
    description: "Balanced 45m coding cadence with 10m breaks",
    focusMinutes: 45,
    shortBreakMinutes: 10,
    longBreakMinutes: 20,
    longBreakInterval: 4,
  },
  {
    id: "sprint",
    name: "Sprint 15/3",
    description: "Short 15m bursts for quick tasks or getting unstuck",
    focusMinutes: 15,
    shortBreakMinutes: 3,
    longBreakMinutes: 10,
    longBreakInterval: 4,
  },
];

export function formatLocalDateKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return dateKey;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const shifted = new Date(Date.UTC(year, month, day + deltaDays));
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatPomoClock(remainingMs: number): string {
  const safeMs = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : 0;
  const totalSeconds = Math.ceil(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatPomoPhaseLabel(phase: PomoPhase, compact = false): string {
  if (phase === "focus") return "Focus";
  if (phase === "short_break") return compact ? "Break" : "Short Break";
  return compact ? "Long Brk" : "Long Break";
}

export function getPhaseDurationMinutes(phase: PomoPhase, settings: PomoSettings): number {
  if (phase === "focus") return settings.focusMinutes;
  if (phase === "short_break") return settings.shortBreakMinutes;
  return settings.longBreakMinutes;
}

export function formatFocusMinutesTotal(minutes: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(minutes) ? minutes : 0));
  if (safe < 60) return `${safe}m`;
  const hours = Math.floor(safe / 60);
  const rem = safe % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}
