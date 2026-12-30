import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCustomConfigInput } from "../../src/core/tui/pomo/panel-state.js";
import { PomodoroService } from "../../src/core/tui/pomo/service.js";
import {
  applyFocusCompletionToStats,
  computeActiveStreakDays,
  createEmptyPomoStats,
  readPomoStoreState,
  recordPomoFocusCompletion,
  resetPomoStatsInStore,
  resolvePomoStatePath,
  savePomoSettings,
} from "../../src/core/tui/pomo/store.js";
import {
  DEFAULT_POMO_SETTINGS,
  type PomoCompletionEvent,
  addDaysToDateKey,
  formatFocusMinutesTotal,
  formatPomoClock,
} from "../../src/core/tui/pomo/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pomodoro formatting & input parsing", () => {
  it("formats countdown clocks, totals, and date shifts accurately", () => {
    expect(formatPomoClock(0)).toBe("00:00");
    expect(formatPomoClock(1)).toBe("00:01");
    expect(formatPomoClock(60_000)).toBe("01:00");
    expect(formatPomoClock(25 * 60_000)).toBe("25:00");
    expect(formatPomoClock(-500)).toBe("00:00");

    expect(formatFocusMinutesTotal(0)).toBe("0m");
    expect(formatFocusMinutesTotal(45)).toBe("45m");
    expect(formatFocusMinutesTotal(60)).toBe("1h");
    expect(formatFocusMinutesTotal(135)).toBe("2h 15m");

    expect(addDaysToDateKey("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDaysToDateKey("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("parses and validates custom duration strings", () => {
    expect(parseCustomConfigInput("50/10/20/3")).toEqual({
      ok: true,
      patch: { focusMinutes: 50, shortBreakMinutes: 10, longBreakMinutes: 20, longBreakInterval: 3 },
    });
    expect(parseCustomConfigInput("30m 5m 15m")).toEqual({
      ok: true,
      patch: { focusMinutes: 30, shortBreakMinutes: 5, longBreakMinutes: 15 },
    });
    expect(parseCustomConfigInput("25 5").ok).toBe(false);
    expect(parseCustomConfigInput("500 5 15").ok).toBe(false);
    expect(parseCustomConfigInput("25 5 15 1").ok).toBe(false);
    expect(parseCustomConfigInput("abc 5 15").ok).toBe(false);
  });
});

describe("Pomodoro store persistence & security boundaries", () => {
  it("returns defaults when missing and persists clamped settings and stats atomically", async () => {
    const teaHome = makeTempDir("tea-pomo-store-");
    const initial = readPomoStoreState(teaHome);
    expect(initial.settings).toEqual(DEFAULT_POMO_SETTINGS);
    expect(initial.stats.totalCompleted).toBe(0);

    await savePomoSettings(teaHome, {
      focusMinutes: 999,
      shortBreakMinutes: 0,
      longBreakMinutes: 20,
      longBreakInterval: 3,
      bellEnabled: false,
    });
    const afterSettings = readPomoStoreState(teaHome);
    expect(afterSettings.settings).toEqual({
      focusMinutes: 180,
      shortBreakMinutes: 1,
      longBreakMinutes: 20,
      longBreakInterval: 3,
      bellEnabled: false,
    });

    await recordPomoFocusCompletion(teaHome, {
      completedAt: Date.UTC(2026, 11, 28, 10, 0, 0),
      durationMinutes: 25,
      label: "\x1b[31mShip \u202efeature\x07\nnow",
      dateKey: "2026-12-28",
    });
    await recordPomoFocusCompletion(teaHome, {
      completedAt: Date.UTC(2026, 11, 29, 11, 0, 0),
      durationMinutes: 45,
      label: "Write tests",
      dateKey: "2026-12-29",
    });

    const afterStats = readPomoStoreState(teaHome);
    expect(afterStats.stats.totalCompleted).toBe(2);
    expect(afterStats.stats.totalFocusMinutes).toBe(70);
    expect(afterStats.stats.currentStreakDays).toBe(2);
    expect(afterStats.stats.bestStreakDays).toBe(2);
    expect(afterStats.stats.dailyCounts).toEqual({ "2026-12-28": 1, "2026-12-29": 1 });
    expect(afterStats.stats.recent[0]?.label).toBe("Write tests");
    expect(afterStats.stats.recent[1]?.label).toBe("Ship feature now");

    await resetPomoStatsInStore(teaHome);
    const reset = readPomoStoreState(teaHome);
    expect(reset.stats.totalCompleted).toBe(0);
    expect(reset.settings.bellEnabled).toBe(false);
  });

  it("refuses symlink targets and preserves corrupt JSON without wiping", async () => {
    const teaHome = makeTempDir("tea-pomo-sym-");
    const outsideFile = join(teaHome, "outside.json");
    writeFileSync(outsideFile, JSON.stringify({ sentinel: true }), "utf8");
    const statePath = resolvePomoStatePath(teaHome);
    symlinkSync(outsideFile, statePath);

    await savePomoSettings(teaHome, { focusMinutes: 40 });
    expect(JSON.parse(readFileSync(outsideFile, "utf8"))).toEqual({ sentinel: true });

    const corruptHome = makeTempDir("tea-pomo-corrupt-");
    const corruptPath = resolvePomoStatePath(corruptHome);
    writeFileSync(corruptPath, "{not valid json", "utf8");
    expect(readPomoStoreState(corruptHome).settings).toEqual(DEFAULT_POMO_SETTINGS);
    await savePomoSettings(corruptHome, { focusMinutes: 40 });
    expect(readFileSync(corruptPath, "utf8")).toBe("{not valid json");
  });

  it("computes consecutive streaks, gap resets, and bounds dailyCounts/recent", () => {
    let stats = createEmptyPomoStats();
    stats = applyFocusCompletionToStats(stats, {
      completedAt: 1_700_000_000_000,
      durationMinutes: 25,
      dateKey: "2026-12-20",
    });
    stats = applyFocusCompletionToStats(stats, {
      completedAt: 1_700_000_100_000,
      durationMinutes: 25,
      dateKey: "2026-12-20",
    });
    expect(stats.currentStreakDays).toBe(1);
    expect(stats.dailyCounts["2026-12-20"]).toBe(2);

    stats = applyFocusCompletionToStats(stats, {
      completedAt: 1_700_086_400_000,
      durationMinutes: 25,
      dateKey: "2026-12-21",
    });
    expect(stats.currentStreakDays).toBe(2);
    expect(stats.bestStreakDays).toBe(2);
    expect(computeActiveStreakDays(stats, "2026-12-21")).toBe(2);
    expect(computeActiveStreakDays(stats, "2026-12-22")).toBe(2);
    expect(computeActiveStreakDays(stats, "2026-12-23")).toBe(0);

    // Gap resets current streak while preserving bestStreakDays.
    stats = applyFocusCompletionToStats(stats, {
      completedAt: 1_700_300_000_000,
      durationMinutes: 25,
      dateKey: "2026-12-25",
    });
    expect(stats.currentStreakDays).toBe(1);
    expect(stats.bestStreakDays).toBe(2);

    // Recent list is capped at 50 and dailyCounts capped at 90 days.
    for (let i = 0; i < 110; i += 1) {
      stats = applyFocusCompletionToStats(stats, {
        completedAt: 1_700_400_000_000 + i * 86_400_000,
        durationMinutes: 20,
        dateKey: addDaysToDateKey("2026-01-01", i),
      });
    }
    expect(stats.recent.length).toBe(50);
    expect(Object.keys(stats.dailyCounts).length).toBe(90);
  });
});

describe("PomodoroService state machine & timer lifecycle", () => {
  it("runs focus -> short break -> long break cycles, records completions, and waits on completion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T10:00:00Z"));

    const teaHome = makeTempDir("tea-pomo-svc-");
    const service = new PomodoroService(teaHome);
    service.updateSettings({
      focusMinutes: 1,
      shortBreakMinutes: 1,
      longBreakMinutes: 2,
      longBreakInterval: 2,
      bellEnabled: true,
    });
    await service.flushPersist();

    const completions: PomoCompletionEvent[] = [];
    service.subscribeCompletion((ev) => completions.push(ev));

    // Focus #1 with pause/resume mid-way
    service.startFocus({ label: "Refactor parser" });
    expect(service.getSnapshot().status).toBe("running");
    vi.advanceTimersByTime(25_000);
    expect(service.pause()).toBe(true);
    expect(service.getSnapshot().status).toBe("paused");
    expect(service.getSnapshot().remainingMs).toBe(35_000);

    // Advancing while paused must not consume time
    vi.advanceTimersByTime(60_000);
    expect(service.getSnapshot().remainingMs).toBe(35_000);

    expect(service.resume()).toBe(true);
    vi.advanceTimersByTime(35_000);

    const afterFocus1 = service.getSnapshot();
    expect(afterFocus1.status).toBe("awaiting_next");
    expect(afterFocus1.nextPhase).toBe("short_break");
    expect(afterFocus1.completedInCycle).toBe(1);
    expect(afterFocus1.todayCompleted).toBe(1);
    expect(completions).toHaveLength(1);
    expect(completions[0]?.completedPhase).toBe("focus");
    expect(completions[0]?.nextPhase).toBe("short_break");

    // Start short break via startNext()
    service.startNext();
    expect(service.getSnapshot().phase).toBe("short_break");
    vi.advanceTimersByTime(60_000);
    expect(service.getSnapshot().status).toBe("awaiting_next");
    expect(service.getSnapshot().nextPhase).toBe("focus");
    expect(completions).toHaveLength(2);
    expect(completions[1]?.completedPhase).toBe("short_break");

    // Focus #2 completes cycle -> queues long break
    service.startNext();
    vi.advanceTimersByTime(60_000);
    expect(service.getSnapshot().status).toBe("awaiting_next");
    expect(service.getSnapshot().completedInCycle).toBe(2);
    expect(service.getSnapshot().nextPhase).toBe("long_break");
    expect(service.getSnapshot().todayCompleted).toBe(2);

    // Completing long break resets cycle to 0
    service.startNext();
    expect(service.getSnapshot().phase).toBe("long_break");
    vi.advanceTimersByTime(120_000);
    expect(service.getSnapshot().status).toBe("awaiting_next");
    expect(service.getSnapshot().completedInCycle).toBe(0);
    expect(service.getSnapshot().nextPhase).toBe("focus");

    await service.flushPersist();
    const persisted = readPomoStoreState(teaHome);
    expect(persisted.stats.totalCompleted).toBe(2);
    expect(persisted.stats.totalFocusMinutes).toBe(2);
    service.dispose();
  });

  it("does not credit stats when skipping active focus and cancels timers on stop/dispose", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T12:00:00Z"));

    const teaHome = makeTempDir("tea-pomo-skip-");
    const service = new PomodoroService(teaHome);
    const completions: PomoCompletionEvent[] = [];
    service.subscribeCompletion((ev) => completions.push(ev));

    service.startFocus({ minutes: 1 });
    vi.advanceTimersByTime(15_000);
    const skipped = service.skip();
    expect(skipped.status).toBe("awaiting_next");
    expect(skipped.nextPhase).toBe("short_break");
    expect(skipped.todayCompleted).toBe(0);
    expect(completions).toHaveLength(0);

    // Skipping pending break flips directly back to focus
    const skippedBreak = service.skip();
    expect(skippedBreak.status).toBe("awaiting_next");
    expect(skippedBreak.nextPhase).toBe("focus");

    // Reset during running pauses at full duration
    service.startFocus({ minutes: 2 });
    vi.advanceTimersByTime(30_000);
    const resetSnap = service.reset();
    expect(resetSnap.status).toBe("paused");
    expect(resetSnap.remainingMs).toBe(120_000);

    // Dispose cancels timers without firing completions
    service.startFocus({ minutes: 1 });
    service.dispose();
    vi.advanceTimersByTime(120_000);
    expect(service.getSnapshot().status).toBe("idle");
    expect(completions).toHaveLength(0);
  });

  it("preserves final settings across rapid back-to-back mutations without stale overwrite", async () => {
    const teaHome = makeTempDir("tea-pomo-race-");
    const service = new PomodoroService(teaHome);
    service.updateSettings({ bellEnabled: false });
    service.updateSettings({ focusMinutes: 50 });
    service.applyPreset("sprint");
    await service.flushPersist();

    expect(service.getSnapshot().settings).toEqual({
      focusMinutes: 15,
      shortBreakMinutes: 3,
      longBreakMinutes: 10,
      longBreakInterval: 4,
      bellEnabled: false,
    });
    expect(readPomoStoreState(teaHome).settings).toEqual(service.getSnapshot().settings);
    service.dispose();
  });

  it("keeps in-memory settings and stats when disk persistence fails and merges concurrent edits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T18:00:00Z"));

    // Corrupt JSON on disk: writes fail without reverting in-memory state
    const corruptHome = makeTempDir("tea-pomo-corrupt-svc-");
    writeFileSync(resolvePomoStatePath(corruptHome), "{corrupt", "utf8");
    const svc = new PomodoroService(corruptHome);
    svc.updateSettings({ focusMinutes: 1, bellEnabled: false });
    svc.startFocus({ label: "Keep in memory" });
    vi.advanceTimersByTime(60_000);
    await svc.flushPersist();

    const snap = svc.getSnapshot();
    expect(snap.settings.bellEnabled).toBe(false);
    expect(snap.settings.focusMinutes).toBe(1);
    expect(snap.todayCompleted).toBe(1);
    expect(snap.stats.totalCompleted).toBe(1);
    expect(readFileSync(resolvePomoStatePath(corruptHome), "utf8")).toBe("{corrupt");

    // Resetting from awaiting_next restores clean idle focus invariant
    const idleAfterReset = svc.reset();
    expect(idleAfterReset.status).toBe("idle");
    expect(idleAfterReset.phase).toBe("focus");
    expect(idleAfterReset.nextPhase).toBe("focus");
    expect(idleAfterReset.remainingMs).toBe(60_000);
    svc.dispose();

    // Concurrent multi-process patch merge: toggling bell preserves external focusMinutes update
    const sharedHome = makeTempDir("tea-pomo-merge-");
    const svcA = new PomodoroService(sharedHome);
    await savePomoSettings(sharedHome, { focusMinutes: 40, shortBreakMinutes: 8 });
    svcA.toggleBell();
    await svcA.flushPersist();
    expect(svcA.getSnapshot().settings.focusMinutes).toBe(40);
    expect(svcA.getSnapshot().settings.shortBreakMinutes).toBe(8);
    expect(svcA.getSnapshot().settings.bellEnabled).toBe(false);
    expect(svcA.getSnapshot().remainingMs).toBe(40 * 60_000);
    svcA.dispose();
  });
});
