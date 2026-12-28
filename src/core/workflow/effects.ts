import type { FooterThemeAdapter } from "../tui/tui-primitives.js";
import type { WorkflowRunSnapshot } from "./run-snapshot.js";

export const WORKFLOW_NODE_EFFECT_DURATION_MS = 1200;
export const WORKFLOW_PANEL_FLASH_DURATION_MS = 720;
export const WORKFLOW_COMPLETED_EFFECT_DURATION_MS = 1800;
export const WORKFLOW_EFFECT_FRAME_MS = 120;
const WORKFLOW_MIN_FRAME_DELAY_MS = 16;
const WORKFLOW_SPARK_STAGE1_MS = 120;
const WORKFLOW_SPARK_STAGE2_MS = 360;
const WORKFLOW_BURST_BRIGHT_MS = 600;
const WORKFLOW_RUN_DONE_WAVE_SLOTS = 8;

export interface WorkflowCompletionEffect {
  readonly kind: "node_done" | "run_done";
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly completedIds: ReadonlySet<string>;
  readonly headlineNodeId: string;
  readonly completedCount: number;
  readonly snapshot: WorkflowRunSnapshot;
}

export interface WorkflowEffectFrame {
  readonly kind: "node_done" | "run_done";
  readonly frameIndex: number;
  readonly elapsedMs: number;
  readonly completedIds: ReadonlySet<string>;
  readonly headlineNodeId: string;
  readonly completedCount: number;
  readonly sparkGlyph: "✧" | "✦" | "✓";
  readonly isBurstBright: boolean;
  readonly sweepIndex: number;
}

/**
 * Detects whether a workflow run snapshot transition genuinely completed one or
 * more nodes or finished the entire run on the same tracked `runPath`.
 * Returns `null` on initial discovery/attach, run switches, rewind/rollback,
 * detach, or `stopped`/`blocked` transitions.
 */
export function detectWorkflowCompletionEffect(
  prev: WorkflowRunSnapshot | null,
  next: WorkflowRunSnapshot | null,
  nowMs: number,
): WorkflowCompletionEffect | null {
  if (!prev || !next || prev.runPath !== next.runPath) return null;
  if (next.revision < prev.revision) return null;
  if (next.status === "stopped" || next.status === "blocked") return null;

  const prevById = new Map(prev.nodes.map((node) => [node.nodeId, node]));
  const newlyDone = next.nodes.filter((node) => {
    if (node.status !== "done") return false;
    const prevNode = prevById.get(node.nodeId);
    return !prevNode || prevNode.status !== "done" || node.visits > prevNode.visits;
  });
  const completedIds = new Set(newlyDone.map((node) => node.nodeId));

  if (prev.status !== "completed" && next.status === "completed") {
    const primaryNodeId = newlyDone.length > 0 ? newlyDone[newlyDone.length - 1]!.nodeId : next.workflowId;
    return {
      kind: "run_done",
      startedAtMs: nowMs,
      durationMs: WORKFLOW_COMPLETED_EFFECT_DURATION_MS,
      completedIds,
      headlineNodeId: primaryNodeId,
      completedCount: Math.max(1, newlyDone.length),
      snapshot: next,
    };
  }

  if (next.status === "active" && newlyDone.length > 0) {
    const primary = newlyDone[newlyDone.length - 1]!;
    return {
      kind: "node_done",
      startedAtMs: nowMs,
      durationMs: WORKFLOW_NODE_EFFECT_DURATION_MS,
      completedIds,
      headlineNodeId: primary.nodeId,
      completedCount: newlyDone.length,
      snapshot: next,
    };
  }

  return null;
}

export function shouldClearExistingWorkflowEffect(
  existing: WorkflowCompletionEffect,
  next: WorkflowRunSnapshot | null,
): boolean {
  if (!next || next.runPath !== existing.snapshot.runPath) return true;
  if (next.revision < existing.snapshot.revision) return true;
  if (next.status === "stopped" || next.status === "blocked") return true;
  if (existing.kind === "run_done" && next.status === "active") return true;
  return false;
}

export function evaluateWorkflowEffectFrame(
  effect: WorkflowCompletionEffect | null,
  nowMs: number,
  maxDurationMs?: number,
): WorkflowEffectFrame | null {
  if (!effect) return null;
  const elapsedMs = nowMs - effect.startedAtMs;
  const effectiveDuration =
    maxDurationMs !== undefined ? Math.min(effect.durationMs, maxDurationMs) : effect.durationMs;
  if (elapsedMs < 0 || elapsedMs >= effectiveDuration) return null;
  const frameIndex = Math.floor(elapsedMs / WORKFLOW_EFFECT_FRAME_MS);
  const sparkGlyph: "✧" | "✦" | "✓" =
    elapsedMs < WORKFLOW_SPARK_STAGE1_MS
      ? "✧"
      : elapsedMs < WORKFLOW_SPARK_STAGE2_MS
        ? "✦"
        : "✓";
  return {
    kind: effect.kind,
    frameIndex,
    elapsedMs,
    completedIds: effect.completedIds,
    headlineNodeId: effect.headlineNodeId,
    completedCount: effect.completedCount,
    sparkGlyph,
    isBurstBright: elapsedMs < WORKFLOW_BURST_BRIGHT_MS,
    sweepIndex: frameIndex,
  };
}

export function getWorkflowEffectNextDelayMs(
  effect: WorkflowCompletionEffect | null,
  nowMs: number,
  maxDurationMs?: number,
): number | null {
  if (!effect) return null;
  const effectiveDuration =
    maxDurationMs !== undefined ? Math.min(effect.durationMs, maxDurationMs) : effect.durationMs;
  const remainingMs = effect.startedAtMs + effectiveDuration - nowMs;
  if (remainingMs <= 0) return null;
  return Math.min(WORKFLOW_EFFECT_FRAME_MS, Math.max(WORKFLOW_MIN_FRAME_DELAY_MS, remainingMs));
}

export function formatWorkflowEffectCacheKey(
  effect: WorkflowCompletionEffect | null,
  nowMs: number,
  maxDurationMs?: number,
): string {
  const frame = evaluateWorkflowEffectFrame(effect, nowMs, maxDurationMs);
  return frame ? `fx:${frame.kind}:${frame.frameIndex}:${frame.sparkGlyph}:${frame.isBurstBright ? 1 : 0}` : "bar";
}

export function formatAnimatedWorkflowBurstGlyph(
  frame: WorkflowEffectFrame,
  theme: FooterThemeAdapter,
): string {
  if (frame.sparkGlyph === "✧") return theme.bold(theme.fg("accent", "✧"));
  if (frame.sparkGlyph === "✦") return theme.bold(theme.fg("success", "✦"));
  return frame.isBurstBright ? theme.bold(theme.fg("success", "✓")) : theme.fg("success", "✓");
}

export function isWorkflowRailNodeWaveHighlighted(
  status: string,
  railIndex: number,
  frame: WorkflowEffectFrame,
): "peak" | "near" | null {
  if (frame.kind !== "run_done" || status !== "done") return null;
  const wavePos = frame.sweepIndex % WORKFLOW_RUN_DONE_WAVE_SLOTS;
  if (railIndex === wavePos) return "peak";
  if (Math.abs(railIndex - wavePos) === 1) return "near";
  return null;
}
