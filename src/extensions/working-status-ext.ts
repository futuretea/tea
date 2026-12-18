import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clipRedactedPreview } from "../core/subagent-activity.js";
import { makeCachedLinesComponent } from "../core/subagent-render.js";
import { truncateAnsiToWidth } from "../core/tui-footer.js";

export const TURN_TIMING_ENTRY_TYPE = "tea-turn-timing";
const TICK_INTERVAL_MS = 1000;
const ELAPSED_REVEAL_MS = 1500;
const STARTING_VERBS = ["Brewing", "Steeping", "Warming up", "Infusing"] as const;
const THINKING_VERBS = ["Thinking", "Steeping", "Reasoning", "Distilling"] as const;
const PATH_TOOL_VERBS: Readonly<Record<string, readonly [string, string]>> = {
  read: ["Reading", "Reading file"],
  edit: ["Editing", "Editing file"],
  write: ["Writing", "Writing file"],
  ls: ["Listing", "Listing directory"],
};

export type WorkingPhase = "idle" | "starting" | "thinking" | "tool" | "analyzing" | "responding";
export type TurnTimingOutcome = "completed" | "aborted" | "error";

export interface TeaTurnTimingData {
  readonly durationMs: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly outcome: TurnTimingOutcome;
}

export interface TurnTimingTheme {
  fg(color: "accent" | "warning" | "error" | "muted" | "dim", text: string): string;
}

export interface WorkingStatusSnapshot {
  readonly phase: WorkingPhase;
  readonly activeToolLabels: readonly string[];
  readonly elapsedMs: number;
  readonly includeInterruptHint?: boolean;
}

interface WorkingControllerState {
  phase: WorkingPhase;
  startedAt: number | null;
  completedSteps: number;
  toolCallCount: number;
  activeTools: Map<string, string>;
  activeCtx: ExtensionContext | null;
  tickTimer: ReturnType<typeof setInterval> | null;
  lastRendered: string | undefined;
}

function shortTarget(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const trimmed = raw.trim();
  return clipRedactedPreview(basename(trimmed) || trimmed, 36);
}

function clippedArg(raw: unknown, maxLen: number): string {
  return typeof raw === "string" && raw.trim() ? clipRedactedPreview(raw.trim(), maxLen) : "";
}

function formatWholeElapsed(elapsedSec: number): string {
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  return `${mins}m${secs.toString().padStart(2, "0")}s`;
}

export function formatTurnDuration(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  if (safeMs < 1000) return `${Math.round(safeMs)}ms`;
  const totalSec = safeMs / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const wholeSec = Math.floor(totalSec);
  const hours = Math.floor(wholeSec / 3600);
  const mins = Math.floor((wholeSec % 3600) / 60);
  const secs = wholeSec % 60;
  if (hours > 0) {
    return `${hours}h ${mins.toString().padStart(2, "0")}m ${secs.toString().padStart(2, "0")}s`;
  }
  return `${mins}m ${secs.toString().padStart(2, "0")}s`;
}

function parseTurnTimingData(raw: unknown): TeaTurnTimingData | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.durationMs !== "number" || !Number.isFinite(rec.durationMs) || rec.durationMs < 0) return undefined;
  const steps = typeof rec.steps === "number" && Number.isFinite(rec.steps) && rec.steps >= 0 ? Math.floor(rec.steps) : 0;
  const toolCalls =
    typeof rec.toolCalls === "number" && Number.isFinite(rec.toolCalls) && rec.toolCalls >= 0
      ? Math.floor(rec.toolCalls)
      : 0;
  const outcome: TurnTimingOutcome =
    rec.outcome === "aborted" || rec.outcome === "error" ? rec.outcome : "completed";
  return { durationMs: rec.durationMs, steps, toolCalls, outcome };
}

export function formatTurnTimingLine(data: TeaTurnTimingData, width: number, theme: TurnTimingTheme): string {
  const glyphColor = data.outcome === "error" ? "error" : data.outcome === "aborted" ? "warning" : "accent";
  const verb = data.outcome === "error" ? "Failed after" : data.outcome === "aborted" ? "Interrupted after" : "Brewed for";
  const extras: string[] = [];
  if (data.steps > 1) extras.push(`${data.steps} steps`);
  if (data.toolCalls > 0) extras.push(`${data.toolCalls} ${data.toolCalls === 1 ? "tool" : "tools"}`);
  const suffix = extras.length > 0 ? theme.fg("dim", ` · ${extras.join(" · ")}`) : "";
  const line = ` ${theme.fg(glyphColor, "✦")} ${theme.fg("dim", verb)} ${theme.fg("muted", formatTurnDuration(data.durationMs))}${suffix}`;
  return truncateAnsiToWidth(line, Math.max(1, Math.floor(width)));
}

function detectTurnOutcome(messages: unknown): TurnTimingOutcome {
  if (!Array.isArray(messages)) return "completed";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: unknown; stopReason?: unknown } | undefined;
    if (msg?.role !== "assistant") continue;
    if (msg.stopReason === "aborted") return "aborted";
    if (msg.stopReason === "error") return "error";
    return "completed";
  }
  return "completed";
}

const TOOL_LABEL_FORMATTERS: Readonly<Record<string, (rec: Record<string, unknown>, toolName: string) => string>> = {
  find: (rec) => {
    const pattern = clippedArg(rec.pattern, 28);
    return pattern ? `Finding ${pattern}` : "Finding files";
  },
  grep: (rec) => {
    const pattern = clippedArg(rec.pattern, 28);
    return pattern ? `Searching /${pattern}/` : "Searching code";
  },
  bash: (rec, name) => {
    const cmd = clippedArg(rec.command, 38);
    return cmd ? `Running ${cmd}` : `Running ${name}`;
  },
  powershell: (rec, name) => {
    const cmd = clippedArg(rec.command, 38);
    return cmd ? `Running ${cmd}` : `Running ${name}`;
  },
  subagent: (rec) => {
    const agent = clippedArg(rec.agent, 24);
    return agent ? `Agent @${agent}` : "Agent subagent";
  },
  parallel_readonly_subagents: (rec) => {
    const count = Array.isArray(rec.tasks) ? rec.tasks.length : 0;
    return count > 0 ? `Running ${count} subagents` : "Running parallel subagents";
  },
};

export function formatToolWorkingLabel(toolName: string, args: unknown): string {
  const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const pathVerb = PATH_TOOL_VERBS[toolName];
  if (pathVerb) {
    const target = shortTarget(rec.file_path ?? rec.path);
    return target ? `${pathVerb[0]} ${target}` : pathVerb[1];
  }
  const formatter = TOOL_LABEL_FORMATTERS[toolName];
  return formatter ? formatter(rec, toolName) : `Running ${toolName}`;
}

export function formatWorkingStatusMessage(snapshot: WorkingStatusSnapshot): string | undefined {
  if (snapshot.phase === "idle") return undefined;
  const elapsedSec = Math.max(0, Math.floor(snapshot.elapsedMs / 1000));
  const showElapsed = snapshot.elapsedMs >= ELAPSED_REVEAL_MS;
  const elapsedSuffix = showElapsed ? ` · ${formatWholeElapsed(elapsedSec)}` : "";
  const stopCue = showElapsed && snapshot.includeInterruptHint ? " · Esc stop" : "";

  if (snapshot.activeToolLabels.length > 0) {
    const latest = snapshot.activeToolLabels[snapshot.activeToolLabels.length - 1] ?? "Running tool";
    const extra = snapshot.activeToolLabels.length > 1 ? ` (+${snapshot.activeToolLabels.length - 1})` : "";
    return `${latest}${extra}${elapsedSuffix}${stopCue}`;
  }
  if (snapshot.phase === "thinking") {
    const verb = THINKING_VERBS[Math.floor(elapsedSec / 5) % THINKING_VERBS.length] ?? "Thinking";
    return `${verb}${elapsedSuffix}${stopCue}`;
  }
  if (snapshot.phase === "analyzing") {
    return `Analyzing results${elapsedSuffix}${stopCue}`;
  }
  if (snapshot.phase === "responding") {
    return `Drafting response${elapsedSuffix}${stopCue}`;
  }
  const verb = STARTING_VERBS[Math.floor(elapsedSec / 4) % STARTING_VERBS.length] ?? "Brewing";
  return `${verb}${elapsedSuffix}${stopCue}`;
}

function applyWorkingMessage(state: WorkingControllerState, ctx: ExtensionContext | null, now: () => number): void {
  if (!ctx?.hasUI || typeof ctx.ui.setWorkingMessage !== "function") return;
  const elapsedMs = state.startedAt !== null ? Math.max(0, now() - state.startedAt) : 0;
  const nextMessage = formatWorkingStatusMessage({
    phase: state.phase,
    activeToolLabels: Array.from(state.activeTools.values()),
    elapsedMs,
    includeInterruptHint: true,
  });
  if (nextMessage === state.lastRendered) return;
  state.lastRendered = nextMessage;
  ctx.ui.setWorkingMessage(nextMessage);
}

function stopWorkingTicker(state: WorkingControllerState): void {
  if (state.tickTimer !== null) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

function resetWorkingState(state: WorkingControllerState, ctx: ExtensionContext | null, now: () => number): void {
  stopWorkingTicker(state);
  state.phase = "idle";
  state.startedAt = null;
  state.completedSteps = 0;
  state.toolCallCount = 0;
  state.activeTools.clear();
  applyWorkingMessage(state, ctx, now);
  state.activeCtx = null;
}

function ensureWorkingTicker(state: WorkingControllerState, now: () => number): void {
  if (state.tickTimer !== null) return;
  state.tickTimer = setInterval(() => {
    if (state.phase === "idle") {
      stopWorkingTicker(state);
      return;
    }
    applyWorkingMessage(state, state.activeCtx, now);
  }, TICK_INTERVAL_MS);
  state.tickTimer.unref?.();
}

function registerTurnTimingRenderer(pi: ExtensionAPI): void {
  if (typeof pi.registerEntryRenderer !== "function") return;
  pi.registerEntryRenderer<TeaTurnTimingData>(TURN_TIMING_ENTRY_TYPE, (entry, _options, theme) => {
    const parsed = parseTurnTimingData(entry.data);
    if (!parsed) return undefined;
    return makeCachedLinesComponent((width: number) => [formatTurnTimingLine(parsed, width, theme)]);
  });
}

function recordTurnTiming(
  pi: ExtensionAPI,
  state: WorkingControllerState,
  event: unknown,
  ctx: ExtensionContext,
  now: () => number,
): void {
  if (state.startedAt === null || !ctx.hasUI) return;
  const timingData: TeaTurnTimingData = {
    durationMs: Math.max(0, now() - state.startedAt),
    steps: state.completedSteps,
    toolCalls: state.toolCallCount,
    outcome: detectTurnOutcome((event as { messages?: unknown } | undefined)?.messages),
  };
  pi.appendEntry(TURN_TIMING_ENTRY_TYPE, timingData);
}

export function registerWorkingStatusExtension(pi: ExtensionAPI, now: () => number = () => Date.now()): void {
  const state: WorkingControllerState = {
    phase: "idle",
    startedAt: null,
    completedSteps: 0,
    toolCallCount: 0,
    activeTools: new Map<string, string>(),
    activeCtx: null,
    tickTimer: null,
    lastRendered: undefined,
  };

  registerTurnTimingRenderer(pi);

  pi.on("session_start", (_event, ctx) => resetWorkingState(state, ctx, now));
  pi.on("session_shutdown", (_event, ctx) => resetWorkingState(state, ctx, now));

  pi.on("agent_start", (_event, ctx) => {
    state.activeCtx = ctx;
    state.phase = "starting";
    state.startedAt = now();
    state.completedSteps = 0;
    state.toolCallCount = 0;
    state.activeTools.clear();
    applyWorkingMessage(state, ctx, now);
    ensureWorkingTicker(state, now);
  });

  pi.on("turn_end", () => {
    if (state.startedAt !== null) state.completedSteps += 1;
  });

  pi.on("message_update", (event, ctx) => {
    if (state.phase === "idle" || state.activeTools.size > 0) return;
    state.activeCtx = ctx;
    const evType = (event.assistantMessageEvent as { type?: unknown } | undefined)?.type;
    if (evType === "thinking_delta" && state.phase !== "thinking") {
      state.phase = "thinking";
      applyWorkingMessage(state, ctx, now);
    } else if (evType === "text_delta" && state.phase !== "responding") {
      state.phase = "responding";
      applyWorkingMessage(state, ctx, now);
    }
  });

  pi.on("tool_execution_start", (event, ctx) => {
    state.activeCtx = ctx;
    if (state.startedAt === null) state.startedAt = now();
    state.phase = "tool";
    state.toolCallCount += 1;
    state.activeTools.set(event.toolCallId, formatToolWorkingLabel(event.toolName, event.args));
    applyWorkingMessage(state, ctx, now);
    ensureWorkingTicker(state, now);
  });

  pi.on("tool_execution_end", (event, ctx) => {
    state.activeCtx = ctx;
    state.activeTools.delete(event.toolCallId);
    if (state.phase !== "idle") {
      state.phase = state.activeTools.size > 0 ? "tool" : "analyzing";
      applyWorkingMessage(state, ctx, now);
    }
  });

  pi.on("agent_end", (event, ctx) => {
    recordTurnTiming(pi, state, event, ctx, now);
    resetWorkingState(state, ctx, now);
  });
}
