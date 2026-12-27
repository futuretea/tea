import type { FooterThemeAdapter } from "../tui-primitives.js";
import {
  type TodoBranchState,
  type TodoDerivedReadiness,
  analyzeTodoGraph,
} from "./graph.js";

export const TODO_ITEM_EFFECT_DURATION_MS = 1200;
export const TODO_PANEL_FLASH_DURATION_MS = 720;
export const TODO_ALL_DONE_EFFECT_DURATION_MS = 1800;
export const TODO_EFFECT_FRAME_MS = 120;
const TODO_MIN_FRAME_DELAY_MS = 16;
const TODO_SPARK_STAGE1_MS = 120;
const TODO_SPARK_STAGE2_MS = 360;
const TODO_BURST_BRIGHT_MS = 600;
const TODO_ALL_DONE_WAVE_SLOTS = 8;

export interface TodoCompletionEffect {
  readonly kind: "item_done" | "all_done";
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly completedIds: ReadonlySet<string>;
  readonly headlineTitle: string;
  readonly completedCount: number;
  readonly snapshotState: TodoBranchState;
}

export interface TodoEffectFrame {
  readonly kind: "item_done" | "all_done";
  readonly frameIndex: number;
  readonly elapsedMs: number;
  readonly completedIds: ReadonlySet<string>;
  readonly headlineTitle: string;
  readonly completedCount: number;
  readonly sparkGlyph: "✧" | "✦" | "✓";
  readonly isBurstBright: boolean;
  readonly sweepIndex: number;
}

/**
 * Detects whether a `todo_write` transition genuinely completed one or more tasks.
 * Returns `null` on list clear, skipped-only transitions, or unchanged done sets.
 */
export function detectTodoCompletionEffect(
  prev: TodoBranchState,
  next: TodoBranchState,
  nowMs: number,
): TodoCompletionEffect | null {
  if (next.tasks.length === 0) return null;
  const prevStatusById = new Map(prev.tasks.map((task) => [task.id, task.status]));
  const newlyDone = next.tasks.filter(
    (task) => task.status === "done" && prevStatusById.get(task.id) !== "done",
  );
  if (newlyDone.length === 0) return null;

  const { stats } = analyzeTodoGraph(next.tasks);
  const primary = newlyDone[newlyDone.length - 1]!;
  const completedIds = new Set(newlyDone.map((task) => task.id));

  if (stats.remaining === 0 && stats.done > 0) {
    return {
      kind: "all_done",
      startedAtMs: nowMs,
      durationMs: TODO_ALL_DONE_EFFECT_DURATION_MS,
      completedIds,
      headlineTitle: primary.title,
      completedCount: newlyDone.length,
      snapshotState: next,
    };
  }

  return {
    kind: "item_done",
    startedAtMs: nowMs,
    durationMs: TODO_ITEM_EFFECT_DURATION_MS,
    completedIds,
    headlineTitle: primary.title,
    completedCount: newlyDone.length,
    snapshotState: next,
  };
}

export function evaluateTodoEffectFrame(
  effect: TodoCompletionEffect | null,
  nowMs: number,
): TodoEffectFrame | null {
  if (!effect) return null;
  const elapsedMs = nowMs - effect.startedAtMs;
  if (elapsedMs < 0 || elapsedMs >= effect.durationMs) return null;
  const frameIndex = Math.floor(elapsedMs / TODO_EFFECT_FRAME_MS);
  const sparkGlyph: "✧" | "✦" | "✓" =
    elapsedMs < TODO_SPARK_STAGE1_MS
      ? "✧"
      : elapsedMs < TODO_SPARK_STAGE2_MS
        ? "✦"
        : "✓";
  return {
    kind: effect.kind,
    frameIndex,
    elapsedMs,
    completedIds: effect.completedIds,
    headlineTitle: effect.headlineTitle,
    completedCount: effect.completedCount,
    sparkGlyph,
    isBurstBright: elapsedMs < TODO_BURST_BRIGHT_MS,
    sweepIndex: frameIndex,
  };
}

export function getTodoEffectNextDelayMs(
  effect: TodoCompletionEffect | null,
  nowMs: number,
  maxDurationMs?: number,
): number | null {
  if (!effect) return null;
  const effectiveDuration =
    maxDurationMs !== undefined ? Math.min(effect.durationMs, maxDurationMs) : effect.durationMs;
  const remainingMs = effect.startedAtMs + effectiveDuration - nowMs;
  if (remainingMs <= 0) return null;
  return Math.min(TODO_EFFECT_FRAME_MS, Math.max(TODO_MIN_FRAME_DELAY_MS, remainingMs));
}

export function formatTodoEffectCacheKey(
  effect: TodoCompletionEffect | null,
  nowMs: number,
): string {
  const frame = evaluateTodoEffectFrame(effect, nowMs);
  return frame ? `fx:${frame.kind}:${frame.frameIndex}:${frame.sparkGlyph}:${frame.isBurstBright ? 1 : 0}` : "bar";
}

export function formatAnimatedTodoBurstGlyph(
  frame: TodoEffectFrame,
  theme: FooterThemeAdapter,
): string {
  if (frame.sparkGlyph === "✧") return theme.bold(theme.fg("accent", "✧"));
  if (frame.sparkGlyph === "✦") return theme.bold(theme.fg("success", "✦"));
  return frame.isBurstBright ? theme.bold(theme.fg("success", "✓")) : theme.fg("success", "✓");
}

export function isTodoRailItemWaveHighlighted(
  readiness: TodoDerivedReadiness,
  railIndex: number,
  frame: TodoEffectFrame,
): "peak" | "near" | null {
  if (frame.kind !== "all_done" || readiness !== "done") return null;
  const wavePos = frame.sweepIndex % TODO_ALL_DONE_WAVE_SLOTS;
  if (railIndex === wavePos) return "peak";
  if (Math.abs(railIndex - wavePos) === 1) return "near";
  return null;
}
