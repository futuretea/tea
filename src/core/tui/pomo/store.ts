import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { updateJsonObjectFileLocked, validateRegularFileNoSymlink } from "../../fs-atomic.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  DEFAULT_POMO_SETTINGS,
  POMO_LIMITS,
  type PomoHistoryEntry,
  type PomoSettings,
  type PomoStats,
  type PomoStoreState,
  addDaysToDateKey,
  formatLocalDateKey,
} from "./types.js";

const POMO_STATE_FILENAME = "pomo-state.json";
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function resolvePomoStatePath(teaHome: string): string {
  return join(teaHome, POMO_STATE_FILENAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function clampNonNegInt(raw: unknown, fallback = 0): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallback;
  return Math.floor(raw);
}

export function sanitizePomoLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeTerminalInlineText(raw);
  if (!cleaned) return undefined;
  return cleaned.length > POMO_LIMITS.maxLabelChars ? cleaned.slice(0, POMO_LIMITS.maxLabelChars) : cleaned;
}

export function normalizePomoSettings(raw: unknown, base: PomoSettings = DEFAULT_POMO_SETTINGS): PomoSettings {
  if (!isRecord(raw)) return { ...base };
  return {
    focusMinutes: clampInt(raw.focusMinutes, POMO_LIMITS.minFocusMinutes, POMO_LIMITS.maxFocusMinutes, base.focusMinutes),
    shortBreakMinutes: clampInt(
      raw.shortBreakMinutes,
      POMO_LIMITS.minShortBreakMinutes,
      POMO_LIMITS.maxShortBreakMinutes,
      base.shortBreakMinutes,
    ),
    longBreakMinutes: clampInt(
      raw.longBreakMinutes,
      POMO_LIMITS.minLongBreakMinutes,
      POMO_LIMITS.maxLongBreakMinutes,
      base.longBreakMinutes,
    ),
    longBreakInterval: clampInt(
      raw.longBreakInterval,
      POMO_LIMITS.minLongBreakInterval,
      POMO_LIMITS.maxLongBreakInterval,
      base.longBreakInterval,
    ),
    bellEnabled: typeof raw.bellEnabled === "boolean" ? raw.bellEnabled : base.bellEnabled,
  };
}

export function createEmptyPomoStats(): PomoStats {
  return {
    totalCompleted: 0,
    totalFocusMinutes: 0,
    currentStreakDays: 0,
    bestStreakDays: 0,
    lastCompletedDate: null,
    dailyCounts: {},
    recent: [],
  };
}

export function createDefaultPomoStoreState(): PomoStoreState {
  return {
    settings: { ...DEFAULT_POMO_SETTINGS },
    stats: createEmptyPomoStats(),
  };
}

function pruneDailyCounts(raw: Record<string, number>): Record<string, number> {
  const keys = Object.keys(raw)
    .filter((k) => DATE_KEY_RE.test(k) && raw[k]! > 0)
    .sort();
  const kept = keys.length > POMO_LIMITS.maxDailyCountDays ? keys.slice(-POMO_LIMITS.maxDailyCountDays) : keys;
  const out: Record<string, number> = {};
  for (const key of kept) out[key] = raw[key]!;
  return out;
}

function extractDailyCounts(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!DATE_KEY_RE.test(key)) continue;
    const count = clampNonNegInt(value, 0);
    if (count > 0) out[key] = count;
  }
  return pruneDailyCounts(out);
}

function extractRecentHistory(raw: unknown): PomoHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PomoHistoryEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const completedAt = typeof item.completedAt === "number" && Number.isFinite(item.completedAt) && item.completedAt > 0
      ? Math.floor(item.completedAt)
      : null;
    if (completedAt === null) continue;
    const durationMinutes = clampInt(
      item.durationMinutes,
      POMO_LIMITS.minFocusMinutes,
      POMO_LIMITS.maxFocusMinutes,
      DEFAULT_POMO_SETTINGS.focusMinutes,
    );
    const label = sanitizePomoLabel(item.label);
    out.push(label ? { completedAt, durationMinutes, label } : { completedAt, durationMinutes });
    if (out.length >= POMO_LIMITS.maxRecentEntries) break;
  }
  return out;
}

function extractStats(raw: unknown): PomoStats {
  if (!isRecord(raw)) return createEmptyPomoStats();
  const lastCompletedDate =
    typeof raw.lastCompletedDate === "string" && DATE_KEY_RE.test(raw.lastCompletedDate)
      ? raw.lastCompletedDate
      : null;
  const currentStreakDays = clampNonNegInt(raw.currentStreakDays, 0);
  const bestStreakDays = Math.max(currentStreakDays, clampNonNegInt(raw.bestStreakDays, 0));
  return {
    totalCompleted: clampNonNegInt(raw.totalCompleted, 0),
    totalFocusMinutes: clampNonNegInt(raw.totalFocusMinutes, 0),
    currentStreakDays,
    bestStreakDays,
    lastCompletedDate,
    dailyCounts: extractDailyCounts(raw.dailyCounts),
    recent: extractRecentHistory(raw.recent),
  };
}

function extractStoreState(data: Record<string, unknown>): PomoStoreState {
  return {
    settings: normalizePomoSettings(data.settings),
    stats: extractStats(data.stats),
  };
}

export function computeActiveStreakDays(stats: PomoStats, todayDate: string): number {
  if (!stats.lastCompletedDate || stats.currentStreakDays <= 0) return 0;
  if (stats.lastCompletedDate === todayDate) return stats.currentStreakDays;
  const yesterday = addDaysToDateKey(todayDate, -1);
  if (stats.lastCompletedDate === yesterday) return stats.currentStreakDays;
  return 0;
}

export function applyFocusCompletionToStats(
  prev: PomoStats,
  entry: { readonly completedAt: number; readonly durationMinutes: number; readonly label?: string; readonly dateKey?: string },
): PomoStats {
  const dateKey = entry.dateKey && DATE_KEY_RE.test(entry.dateKey) ? entry.dateKey : formatLocalDateKey(entry.completedAt);
  const durationMinutes = clampInt(
    entry.durationMinutes,
    POMO_LIMITS.minFocusMinutes,
    POMO_LIMITS.maxFocusMinutes,
    DEFAULT_POMO_SETTINGS.focusMinutes,
  );
  const label = sanitizePomoLabel(entry.label);

  let currentStreakDays: number;
  if (prev.lastCompletedDate === dateKey) {
    currentStreakDays = Math.max(1, prev.currentStreakDays);
  } else if (prev.lastCompletedDate === addDaysToDateKey(dateKey, -1)) {
    currentStreakDays = Math.max(1, prev.currentStreakDays) + 1;
  } else if (prev.lastCompletedDate && prev.lastCompletedDate > dateKey) {
    // Clock jumped backward; preserve streak without decrementing.
    currentStreakDays = Math.max(1, prev.currentStreakDays);
  } else {
    currentStreakDays = 1;
  }

  const lastCompletedDate =
    prev.lastCompletedDate && prev.lastCompletedDate > dateKey ? prev.lastCompletedDate : dateKey;
  const bestStreakDays = Math.max(prev.bestStreakDays, currentStreakDays);

  const nextDaily = { ...prev.dailyCounts };
  nextDaily[dateKey] = (nextDaily[dateKey] ?? 0) + 1;

  const newRecord: PomoHistoryEntry = label
    ? { completedAt: Math.floor(entry.completedAt), durationMinutes, label }
    : { completedAt: Math.floor(entry.completedAt), durationMinutes };

  return {
    totalCompleted: prev.totalCompleted + 1,
    totalFocusMinutes: prev.totalFocusMinutes + durationMinutes,
    currentStreakDays,
    bestStreakDays,
    lastCompletedDate,
    dailyCounts: pruneDailyCounts(nextDaily),
    recent: [newRecord, ...prev.recent].slice(0, POMO_LIMITS.maxRecentEntries),
  };
}

export function readPomoStoreState(teaHome: string): PomoStoreState {
  const filePath = resolvePomoStatePath(teaHome);
  if (!existsSync(filePath) || !validateRegularFileNoSymlink(filePath).ok) {
    return createDefaultPomoStoreState();
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isRecord(parsed)) return createDefaultPomoStoreState();
    return extractStoreState(parsed);
  } catch {
    return createDefaultPomoStoreState();
  }
}

export type PomoStoreMutationResult =
  | { readonly ok: true; readonly state: PomoStoreState }
  | { readonly ok: false; readonly error: string };

async function mutatePomoStore(
  teaHome: string,
  updater: (state: PomoStoreState) => PomoStoreState,
): Promise<PomoStoreMutationResult> {
  const filePath = resolvePomoStatePath(teaHome);
  const res = await updateJsonObjectFileLocked<PomoStoreState>({
    filePath,
    mutate(current) {
      const prev = extractStoreState(current);
      const next = updater(prev);
      return {
        next: {
          ...current,
          settings: next.settings,
          stats: next.stats,
        },
        result: next,
      };
    },
  });
  return res.ok ? { ok: true, state: res.result } : { ok: false, error: res.error };
}

export function savePomoSettings(teaHome: string, patch: Partial<PomoSettings>): Promise<PomoStoreMutationResult> {
  return mutatePomoStore(teaHome, (state) => ({
    ...state,
    settings: normalizePomoSettings(patch, state.settings),
  }));
}

export function recordPomoFocusCompletion(
  teaHome: string,
  entry: { readonly completedAt: number; readonly durationMinutes: number; readonly label?: string; readonly dateKey?: string },
): Promise<PomoStoreMutationResult> {
  return mutatePomoStore(teaHome, (state) => ({
    ...state,
    stats: applyFocusCompletionToStats(state.stats, entry),
  }));
}

export function resetPomoStatsInStore(teaHome: string): Promise<PomoStoreMutationResult> {
  return mutatePomoStore(teaHome, (state) => ({
    ...state,
    stats: createEmptyPomoStats(),
  }));
}
