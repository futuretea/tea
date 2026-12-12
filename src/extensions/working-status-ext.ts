import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clipRedactedPreview } from "../core/subagent-activity.js";

const TICK_INTERVAL_MS = 1000;
const STARTING_VERBS = ["Brewing", "Steeping", "Warming up", "Infusing"] as const;
const THINKING_VERBS = ["Thinking", "Steeping", "Reasoning", "Distilling"] as const;
const PATH_TOOL_VERBS: Readonly<Record<string, readonly [string, string]>> = {
  read: ["Reading", "Reading file"],
  edit: ["Editing", "Editing file"],
  write: ["Writing", "Writing file"],
  ls: ["Listing", "Listing directory"],
};

export type WorkingPhase = "idle" | "starting" | "thinking" | "tool" | "analyzing" | "responding";

export interface WorkingStatusSnapshot {
  readonly phase: WorkingPhase;
  readonly activeToolLabels: readonly string[];
  readonly elapsedMs: number;
}

interface WorkingControllerState {
  phase: WorkingPhase;
  startedAt: number | null;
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
  const elapsedSuffix = elapsedSec >= 1 ? ` · ${formatWholeElapsed(elapsedSec)}` : "";

  if (snapshot.activeToolLabels.length > 0) {
    const latest = snapshot.activeToolLabels[snapshot.activeToolLabels.length - 1] ?? "Running tool";
    const extra = snapshot.activeToolLabels.length > 1 ? ` (+${snapshot.activeToolLabels.length - 1})` : "";
    return `${latest}${extra}${elapsedSuffix}`;
  }
  if (snapshot.phase === "thinking") {
    const verb = THINKING_VERBS[Math.floor(elapsedSec / 5) % THINKING_VERBS.length] ?? "Thinking";
    return `${verb}${elapsedSuffix}`;
  }
  if (snapshot.phase === "analyzing") {
    return `Analyzing results${elapsedSuffix}`;
  }
  if (snapshot.phase === "responding") {
    return `Drafting response${elapsedSuffix}`;
  }
  const verb = STARTING_VERBS[Math.floor(elapsedSec / 4) % STARTING_VERBS.length] ?? "Brewing";
  return `${verb}${elapsedSuffix}`;
}

function applyWorkingMessage(state: WorkingControllerState, ctx: ExtensionContext | null, now: () => number): void {
  if (!ctx?.hasUI || typeof ctx.ui.setWorkingMessage !== "function") return;
  const elapsedMs = state.startedAt !== null ? Math.max(0, now() - state.startedAt) : 0;
  const nextMessage = formatWorkingStatusMessage({
    phase: state.phase,
    activeToolLabels: Array.from(state.activeTools.values()),
    elapsedMs,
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

export function registerWorkingStatusExtension(pi: ExtensionAPI, now: () => number = () => Date.now()): void {
  const state: WorkingControllerState = {
    phase: "idle",
    startedAt: null,
    activeTools: new Map<string, string>(),
    activeCtx: null,
    tickTimer: null,
    lastRendered: undefined,
  };

  pi.on("session_start", (_event, ctx) => {
    resetWorkingState(state, ctx, now);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    resetWorkingState(state, ctx, now);
  });

  pi.on("agent_start", (_event, ctx) => {
    state.activeCtx = ctx;
    state.phase = "starting";
    state.startedAt = now();
    state.activeTools.clear();
    applyWorkingMessage(state, ctx, now);
    ensureWorkingTicker(state, now);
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

  pi.on("agent_end", (_event, ctx) => {
    resetWorkingState(state, ctx, now);
  });
}
