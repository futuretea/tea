import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { normalizeFooterDisplayMode } from "../core/config/display-config.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { clipRedactedPreview } from "../core/guard/redacted-preview.js";
import { LiveReasoningHeadingTracker } from "../core/guard/stream/reasoning-heading.js";
import { makeToggleableLinesComponent } from "../core/tui/action-hint.js";
import { PrefixStabilityMonitor } from "../core/tui/prefix-fingerprint.js";
import {
  type TeaTurnTimingData,
  type TurnTelemetryTheme,
  type TurnTimingOutcome,
  type TurnUsageBreakdown,
  formatTurnDuration,
  formatTurnTimingLine,
  formatTurnTimingLines,
  parseTurnTimingData,
} from "../core/tui/turn-telemetry.js";
import { TurnTelemetryTracker, hasAssistantDeltaContent, resolveVisibleWorkingLabels } from "../core/tui/turn-telemetry-tracker.js";
import { findLatestBranchCustomEntryData, isInteractiveTuiMode } from "./session/branch-state.js";

export {
  type TeaTurnTimingData,
  type TurnTimingOutcome,
  type TurnUsageBreakdown,
  formatTurnDuration,
  formatTurnTimingLine,
  formatTurnTimingLines,
};
export type TurnTimingTheme = TurnTelemetryTheme;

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

export interface WorkingStatusSnapshot {
  readonly phase: WorkingPhase;
  readonly activeToolLabels: readonly string[];
  readonly elapsedMs: number;
  readonly includeInterruptHint?: boolean;
  readonly reasoningHeading?: string;
}

interface WorkingControllerState {
  phase: WorkingPhase;
  readonly telemetry: TurnTelemetryTracker;
  readonly prefixMonitor: PrefixStabilityMonitor;
  readonly reasoningHeading: LiveReasoningHeadingTracker;
  activeTools: Map<string, { readonly label: string; readonly parentId?: string }>;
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

const BG_TASK_ACTION_LABELS: ReadonlyMap<string, string> = new Map([
  ["start", "Starting background task"],
  ["stop", "Stopping background task"],
  ["logs", "Reading task logs"],
  ["list", "Listing background tasks"],
]);

const WORKFLOW_STEP_ACTION_LABELS: ReadonlyMap<string, string> = new Map([
  ["start", "Starting workflow"],
  ["status", "Checking workflow status"],
  ["begin", "Starting workflow step"],
  ["dispatch_delegated", "Waiting on workflow agent"],
  ["complete", "Completing workflow step"],
  ["finish", "Finishing workflow"],
]);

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
  subagent: () => "Waiting on subagent",
  parallel_readonly_subagents: (rec) => {
    const count = Array.isArray(rec.tasks) ? rec.tasks.length : 0;
    if (count === 1) return "Waiting on subagent";
    return count > 1 ? `Waiting on ${count} subagents` : "Waiting on subagents";
  },
  web_search: (rec) => {
    const query = clippedArg(rec.query, 32);
    return query ? `Searching web: ${query}` : "Searching web";
  },
  web_fetch: (rec) => {
    const url = clippedArg(rec.url, 36);
    return url ? `Fetching ${url}` : "Fetching web page";
  },
  todo_write: () => "Updating todo",
  ask_user: () => "Waiting for input",
  html_view: () => "Waiting on HTML view",
  advisor: () => "Consulting advisor",
  background_task: (rec) =>
    (typeof rec.action === "string" ? BG_TASK_ACTION_LABELS.get(rec.action) : undefined) ?? "Managing background task",
  plan_submit: () => "Submitting plan",
  workflow_draft: (rec) => (rec.action === "save" ? "Saving workflow" : "Validating workflow"),
  workflow_step: (rec) =>
    (typeof rec.action === "string" ? WORKFLOW_STEP_ACTION_LABELS.get(rec.action) : undefined) ?? "Running workflow step",
  read_referenced_session: () => "Reading referenced session",
};

export function formatToolWorkingLabel(toolName: string, args: unknown): string {
  const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const pathVerb = PATH_TOOL_VERBS[toolName];
  if (pathVerb) {
    const target = shortTarget(rec.file_path ?? rec.path);
    return target ? `${pathVerb[0]} ${target}` : pathVerb[1];
  }
  const formatter = TOOL_LABEL_FORMATTERS[toolName];
  if (formatter) return formatter(rec, toolName);
  const cleanName = sanitizeTerminalInlineText(toolName);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(cleanName);
  return `Running ${mcp ? `${mcp[1]}/${mcp[2]}` : cleanName}`;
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
    const heading = snapshot.reasoningHeading?.trim();
    if (heading) return `${heading}${elapsedSuffix}${stopCue}`;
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
  if (!ctx || !isInteractiveTuiMode(ctx) || typeof ctx.ui.setWorkingMessage !== "function") return;
  const startedAt = state.telemetry.getStartedAt();
  const elapsedMs = startedAt !== null ? Math.max(0, now() - startedAt) : 0;
  const nextMessage = formatWorkingStatusMessage({
    phase: state.phase,
    activeToolLabels: resolveVisibleWorkingLabels(state.activeTools),
    elapsedMs,
    includeInterruptHint: true,
    ...(state.phase === "thinking" ? { reasoningHeading: state.reasoningHeading.getHeading() } : {}),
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
  state.telemetry.reset();
  state.reasoningHeading.reset();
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

interface DetailedModeCache {
  sm: unknown;
  sessionId: string;
  leafId: string | null;
  entryCount: number;
  detailed: boolean;
}

interface SessionManagerCacheProbe {
  getSessionId?: () => string;
  getLeafId?: () => string | null;
  getEntryCount?: () => number;
  getEntries?: () => ReadonlyArray<unknown>;
}

function probeDetailedModeCacheKey(
  sm: SessionManagerCacheProbe | undefined,
): { sm: unknown; sessionId: string; leafId: string | null; entryCount: number } | null {
  if (!sm || typeof sm.getLeafId !== "function") return null;
  const entryCount =
    typeof sm.getEntryCount === "function"
      ? sm.getEntryCount()
      : typeof sm.getEntries === "function"
        ? sm.getEntries().length
        : -1;
  if (entryCount < 0) return null;
  const sessionId = typeof sm.getSessionId === "function" ? sm.getSessionId() : "";
  return { sm, sessionId, leafId: sm.getLeafId(), entryCount };
}

function resolveEffectiveDetailedTelemetryMode(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  const branch = findLatestBranchCustomEntryData<{ layout?: unknown }>(ctx, ["tea-footer-mode"]);
  const branchLayout = normalizeFooterDisplayMode(branch?.layout);
  if (branchLayout) return branchLayout === "detailed";
  try {
    const display = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display;
    return normalizeFooterDisplayMode(display.footer) === "detailed";
  } catch {
    return false;
  }
}

function createCachedDetailedModeReader(
  getCtx: () => ExtensionContext | null,
  env: NodeJS.ProcessEnv,
): {
  read: () => boolean;
  clear: () => void;
} {
  let cache: DetailedModeCache | null = null;
  return {
    clear: () => { cache = null; },
    read: () => {
      const activeCtx = getCtx();
      if (!activeCtx?.sessionManager) return false;
      const key = probeDetailedModeCacheKey(activeCtx.sessionManager as SessionManagerCacheProbe);
      if (!key) return resolveEffectiveDetailedTelemetryMode(activeCtx, env);
      if (
        cache &&
        cache.sm === key.sm &&
        cache.sessionId === key.sessionId &&
        cache.leafId === key.leafId &&
        cache.entryCount === key.entryCount
      ) {
        return cache.detailed;
      }
      const detailed = resolveEffectiveDetailedTelemetryMode(activeCtx, env);
      cache = { ...key, detailed };
      return detailed;
    },
  };
}

function registerTurnTimingRenderer(
  pi: ExtensionAPI,
  getCtx: () => ExtensionContext | null,
  env: NodeJS.ProcessEnv,
): () => void {
  const detailedMode = createCachedDetailedModeReader(getCtx, env);
  if (typeof pi.registerEntryRenderer !== "function") return detailedMode.clear;
  pi.registerEntryRenderer<TeaTurnTimingData>(TURN_TIMING_ENTRY_TYPE, (entry, options, theme) => {
    const parsed = parseTurnTimingData(entry.data);
    if (!parsed) return undefined;
    const isGlobalDetailed = () => Boolean(options?.expanded) || detailedMode.read();
    const rawPad = (options as { outputPad?: unknown } | undefined)?.outputPad;
    const outputPad = typeof rawPad === "number" && Number.isFinite(rawPad) ? Math.max(0, Math.floor(rawPad)) : undefined;
    return makeToggleableLinesComponent(
      false,
      (width: number, toggled: boolean) => {
        const showDetailed = toggled !== isGlobalDetailed();
        return formatTurnTimingLines(parsed, width, theme, {
          minimal: !showDetailed,
          ...(outputPad !== undefined ? { outputPad } : {}),
        });
      },
      {
        getCacheKey: (toggled) => (toggled !== isGlobalDetailed() ? 1 : 0),
      },
    );
  });
  return detailedMode.clear;
}

function recordTurnTiming(
  pi: ExtensionAPI,
  state: WorkingControllerState,
  event: unknown,
  ctx: ExtensionContext,
  now: () => number,
): void {
  const messages = (event as { messages?: unknown } | undefined)?.messages;
  const outcome = detectTurnOutcome(messages);
  const prefixDrift = state.prefixMonitor.commitTurnEnd(outcome === "completed");
  if (!state.telemetry.isActive() || !isInteractiveTuiMode(ctx)) return;
  const timingData = state.telemetry.finish(now(), outcome, messages);
  if (!timingData) return;
  pi.appendEntry(TURN_TIMING_ENTRY_TYPE, prefixDrift ? { ...timingData, prefixDrift } : timingData);
}

function handleWorkingMessageUpdate(
  state: WorkingControllerState,
  assistantMessageEvent: unknown,
  ctx: ExtensionContext,
  now: () => number,
): void {
  if (state.telemetry.isActive() && hasAssistantDeltaContent(assistantMessageEvent)) {
    state.telemetry.onAssistantDelta(now());
  }
  if (state.phase === "idle" || state.activeTools.size > 0) return;
  state.activeCtx = ctx;
  const ev = assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
  const evType = ev?.type;
  if (evType === "thinking_start") {
    state.reasoningHeading.startBlock();
  } else if (evType === "thinking_delta") {
    const prevHeading = state.reasoningHeading.getHeading();
    const nextHeading = typeof ev?.delta === "string" && ev.delta.length > 0
      ? state.reasoningHeading.pushDelta(ev.delta)
      : prevHeading;
    if (state.phase !== "thinking" || nextHeading !== prevHeading) {
      state.phase = "thinking";
      applyWorkingMessage(state, ctx, now);
    }
  } else if (evType === "text_delta") {
    state.reasoningHeading.reset();
    if (state.phase !== "responding") {
      state.phase = "responding";
      applyWorkingMessage(state, ctx, now);
    }
  }
}

function resetSessionWorkingState(state: WorkingControllerState, ctx: ExtensionContext | null, now: () => number): void {
  state.prefixMonitor.reset();
  resetWorkingState(state, ctx, now);
}

function readParentToolCallId(event: unknown): string | undefined {
  const raw = (event as { parentToolCallId?: unknown } | undefined)?.parentToolCallId;
  return typeof raw === "string" && raw.trim() ? raw : undefined;
}

function bindWorkingToolAndEndHooks(
  pi: ExtensionAPI,
  state: WorkingControllerState,
  now: () => number,
): void {
  pi.on("tool_execution_start", (event, ctx) => {
    state.activeCtx = ctx;
    state.reasoningHeading.reset();
    const parentId = readParentToolCallId(event);
    if (!parentId) state.telemetry.onToolStart(now());
    state.phase = "tool";
    state.activeTools.set(event.toolCallId, {
      label: formatToolWorkingLabel(event.toolName, event.args),
      ...(parentId ? { parentId } : {}),
    });
    if (isInteractiveTuiMode(ctx)) {
      applyWorkingMessage(state, ctx, now);
      ensureWorkingTicker(state, now);
    }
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
    state.activeCtx = ctx;
  });
}

export function registerWorkingStatusExtension(
  pi: ExtensionAPI,
  now: () => number = () => Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  const state: WorkingControllerState = {
    phase: "idle",
    telemetry: new TurnTelemetryTracker(),
    prefixMonitor: new PrefixStabilityMonitor(),
    reasoningHeading: new LiveReasoningHeadingTracker(),
    activeTools: new Map(),
    activeCtx: null,
    tickTimer: null,
    lastRendered: undefined,
  };

  const clearDetailedModeCache = registerTurnTimingRenderer(pi, () => state.activeCtx, env);
  pi.on("session_start", (_event, ctx) => { clearDetailedModeCache(); resetSessionWorkingState(state, ctx, now); state.activeCtx = ctx; });
  pi.on("session_tree", (_event, ctx) => { clearDetailedModeCache(); state.prefixMonitor.reset(); state.activeCtx = ctx; });
  pi.on("session_compact", () => state.prefixMonitor.reset());
  pi.on("session_shutdown", (_event, ctx) => { clearDetailedModeCache(); resetSessionWorkingState(state, ctx, now); });

  pi.on("before_agent_start", (event, ctx) => {
    const model = ctx.model as { provider?: unknown; id?: unknown } | undefined;
    const modelKey =
      typeof model?.provider === "string" && typeof model?.id === "string" ? `${model.provider}/${model.id}` : undefined;
    state.prefixMonitor.observeBeforeTurn({ modelKey, systemPromptOptions: event.systemPromptOptions });
    return undefined;
  });

  pi.on("agent_start", (_event, ctx) => {
    state.activeCtx = ctx;
    state.phase = "starting";
    state.telemetry.startTurn(now());
    state.reasoningHeading.reset();
    state.activeTools.clear();
    if (isInteractiveTuiMode(ctx)) {
      applyWorkingMessage(state, ctx, now);
      ensureWorkingTicker(state, now);
    }
  });

  pi.on("turn_end", () => state.telemetry.onStepEnd());

  pi.on("message_start", (event) => {
    const msg = event.message as { role?: unknown } | undefined;
    if (msg?.role === "assistant") {
      state.reasoningHeading.reset();
      if (state.telemetry.isActive()) state.telemetry.onAssistantStart(now());
    }
  });

  pi.on("message_update", (event, ctx) => handleWorkingMessageUpdate(state, event.assistantMessageEvent, ctx, now));

  pi.on("message_end", (event) => {
    const msg = event.message as { role?: unknown; usage?: unknown } | undefined;
    if (msg?.role === "assistant" && state.telemetry.isActive()) state.telemetry.onAssistantEnd(now(), msg.usage);
  });

  bindWorkingToolAndEndHooks(pi, state, now);
}
