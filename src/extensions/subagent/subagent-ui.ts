import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentCapability } from "../../core/config-schema.js";
import { createEmptySubagentUsage, sanitizeSubagentDisplayText } from "../../core/subagent/activity-log.js";
import type { SubagentArtifactRef, SubagentRunHistoryEntry, SubagentRunHistoryStore } from "../../core/subagent/run-history.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentLiveProgress,
  type SubagentResult,
  formatSubagentActivity,
} from "../../core/subagent-policy.js";
import {
  type ActiveSubagentWidgetEntry,
  renderActiveSubagentsWidgetLines,
  renderParallelCallLinesInternal,
  renderParallelResultLines,
} from "../../core/subagent/parallel-render.js";
import { type SubagentRenderOptions, type ToolResultLike, renderSubagentCallLinesInternal } from "../../core/subagent/subagent-render-helpers.js";
import { renderSubagentResultLines } from "../../core/subagent-render.js";
import {
  type PlainRenderComponent,
  type TuiMouseEventLike,
  isLeftClick,
  makeCachedLinesComponent,
  makeLinesComponent,
} from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import { formatHistoryEntryDetail, formatHistorySummaryLine, formatSubagentOutput, handleSubagentSlashCommand } from "./subagent-slash.js";

export { formatHistoryEntryDetail, formatHistorySummaryLine, formatSubagentOutput, handleSubagentSlashCommand };

const ACTIVE_WIDGET_KEY = "tea-subagents";
const ACTIVE_STATUS_KEY = "tea-subagents-active";
const WIDGET_TICK_MS = 1000;

interface MountedActiveSubagentsWidget {
  entries: ActiveSubagentWidgetEntry[];
  tui?: { requestRender?: () => void };
}

const mountedSubagentWidgets = new WeakMap<object, MountedActiveSubagentsWidget>();

function canonicalizeCwd(cwd: string): string {
  const abs = resolve(cwd);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function readParentSessionId(ctx: ExtensionContext): string | undefined {
  const sm = ctx.sessionManager as { getSessionId?: () => string | undefined } | undefined;
  const raw = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function tryRecoverPersistedTarget(
  rawId: string, requestedAgent: string | undefined, cwd: string,
  historyStore: SubagentRunHistoryStore, allowWriteRecovery: boolean | undefined,
): { ok: true; entry: SubagentRunHistoryEntry; recoveredFromDisk: true } | { ok: false; error: string } | null {
  const recovered = historyStore.recoverPersisted(rawId, { cwd, requestedAgent, allowWriteRecovery });
  if (recovered.ok) return { ok: true, entry: recovered.entry, recoveredFromDisk: true };
  return recovered.code === "not_found" ? null : { ok: false, error: recovered.error };
}

export function resolveResumeTarget(
  rawResumeId: string, requestedAgent: string | undefined, cwd: string,
  historyStore: SubagentRunHistoryStore, options?: { readonly allowWriteRecovery?: boolean },
): { ok: true; entry: SubagentRunHistoryEntry; recoveredFromDisk?: boolean } | { ok: false; error: string } {
  const entry = historyStore.get(rawResumeId);
  if (!entry) {
    if (historyStore.wasExpired(rawResumeId)) {
      return { ok: false, error: `Subagent run "${rawResumeId}" has expired and is no longer resumable.` };
    }
    const persisted = tryRecoverPersistedTarget(rawResumeId, requestedAgent, cwd, historyStore, options?.allowWriteRecovery);
    if (persisted) return persisted;
    const recent = historyStore.list().map((e) => e.id).join(", ") || "none";
    return { ok: false, error: `Unknown subagent run "${rawResumeId}". Recent session runs: ${recent}.` };
  }
  if (canonicalizeCwd(entry.cwd) !== canonicalizeCwd(cwd)) {
    return { ok: false, error: `Cannot resume run "${entry.id}" from a different working directory.` };
  }
  const normalizedRequested = requestedAgent?.trim();
  if (normalizedRequested && normalizedRequested !== (entry.agent ?? "")) {
    return { ok: false, error: `Cannot resume run "${entry.id}" (agent=${entry.agent ?? "default"}) with different agent "${normalizedRequested}".` };
  }
  if (entry.messages.length === 0) {
    if (historyStore.wasExpired(entry.id)) {
      return { ok: false, error: `Run "${entry.id}" has expired and is no longer resumable.` };
    }
    const persisted = tryRecoverPersistedTarget(entry.id, requestedAgent, cwd, historyStore, options?.allowWriteRecovery);
    if (persisted && (persisted.ok || !persisted.error.includes("no recoverable checkpoint"))) return persisted;
    return { ok: false, error: `Run "${entry.id}" has no resumable conversation history.` };
  }
  return { ok: true, entry };
}

const subagentDockOpeners = new WeakMap<object, (ctx: ExtensionContext, runId?: string) => void>();

export function registerSubagentWidgetOpener(
  ctx: ExtensionContext,
  opener: (ctx: ExtensionContext, runId?: string) => void,
): void {
  if (ctx.ui) subagentDockOpeners.set(ctx.ui as object, opener);
}

function handleActiveSubagentsDockMouse(
  event: TuiMouseEventLike,
  ui: object,
  ctx: ExtensionContext,
  entries: readonly ActiveSubagentWidgetEntry[],
): { handled: boolean } | undefined {
  if (!isLeftClick(event) || typeof event.y !== "number") return undefined;
  const opener = subagentDockOpeners.get(ui);
  if (!opener) return undefined;
  const visibleCount = Math.min(entries.length, 3);
  if (event.y >= 0 && event.y < visibleCount) {
    opener(ctx, entries[event.y]?.dashboardRunId);
    return { handled: true };
  }
  if (entries.length > 3 && event.y === visibleCount) {
    opener(ctx, undefined);
    return { handled: true };
  }
  return undefined;
}

export function syncActiveSubagentsWidget(
  ctx: ExtensionContext,
  activeRuns: ReadonlyMap<string, ActiveSubagentWidgetEntry>,
): void {
  const ui = ctx.ui as {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (
      key: string,
      content: ((tui: { requestRender?: () => void }, theme: FooterThemeAdapter) => PlainRenderComponent) | undefined,
      options?: { placement?: "aboveEditor" | "belowEditor" },
    ) => void;
  } | undefined;
  const count = activeRuns.size;
  const canMountWidget = isInteractiveTuiMode(ctx) && typeof ui?.setWidget === "function";
  ui?.setStatus?.(
    ACTIVE_STATUS_KEY,
    !canMountWidget && count > 0 ? `${count} ${count === 1 ? "subagent" : "subagents"} · /agents` : undefined,
  );
  if (!isInteractiveTuiMode(ctx) || typeof ui?.setWidget !== "function") return;
  if (count === 0) {
    mountedSubagentWidgets.delete(ui);
    ui.setWidget(ACTIVE_WIDGET_KEY, undefined);
    return;
  }
  const snapshot = [...activeRuns.values()];
  const existing = mountedSubagentWidgets.get(ui);
  if (existing) {
    existing.entries = snapshot;
    existing.tui?.requestRender?.();
    return;
  }
  const handle: MountedActiveSubagentsWidget = { entries: snapshot };
  mountedSubagentWidgets.set(ui, handle);
  ui.setWidget(
    ACTIVE_WIDGET_KEY,
    (tui, theme) => {
      handle.tui = tui;
      let disposed = false;
      const timer = setInterval(() => {
        if (!disposed) tui?.requestRender?.();
      }, WIDGET_TICK_MS);
      timer.unref?.();
      return {
        render: (w: number) => renderActiveSubagentsWidgetLines(handle.entries, w, theme),
        handleMouse: (event: TuiMouseEventLike) => handleActiveSubagentsDockMouse(event, ui, ctx, handle.entries),
        invalidate() {},
        dispose() {
          disposed = true;
          clearInterval(timer);
          if (mountedSubagentWidgets.get(ui) === handle) {
            mountedSubagentWidgets.delete(ui);
          }
        },
      };
    },
    { placement: "belowEditor" },
  );
}

export function createInitialSubagentProgress(args: {
  role: string;
  capability: SubagentCapability;
  model?: string;
  effort?: string;
  maxTurns?: number;
  startedAt: number;
}): SubagentLiveProgress {
  return {
    kind: "subagent_progress",
    role: args.role,
    capability: args.capability,
    model: args.model,
    effort: args.effort,
    turn: 1,
    maxTurns: args.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
    startedAt: args.startedAt,
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    steps: [],
    totalSteps: 0,
  };
}

function applyActivityEventToLog(
  log: SubagentActivityLog,
  event: SubagentActivityEvent,
  currentPreview: string | undefined,
): string | undefined {
  if (event.kind === "tool_call") {
    log.recordToolCall(event.toolName ?? "tool", event.detail, event.toolCallId);
    return undefined;
  }
  if (event.kind === "tool_blocked") {
    log.recordToolBlocked(event.toolName ?? "tool", event.detail ?? "blocked", event.toolCallId);
    return currentPreview;
  }
  if (event.kind === "tool_result") {
    log.recordToolResult(event.toolName ?? "tool", Boolean(event.isError), event.toolCallId);
    return currentPreview;
  }
  if (event.kind === "steer") {
    log.recordSteer(event.detail ?? "");
    return currentPreview;
  }
  if (event.kind === "turn_start") return undefined;
  if (event.kind === "text_delta" && event.preview) return event.preview;
  return currentPreview;
}

function formatLiveDetailLabel(event: SubagentActivityEvent, preview: string | undefined): string {
  if (event.kind === "text_delta" && preview) return preview;
  if (event.kind === "steer") return event.detail ? `steered: ${event.detail}` : "steered";
  if (!event.toolName) return "thinking";
  return event.detail ? `${event.toolName} ${event.detail}` : event.toolName;
}

export function createSingleActivityUpdater(args: {
  toolLabel: string;
  role: string;
  capability: SubagentCapability;
  model?: string;
  effort?: string;
  maxTurns?: number;
  startedAt: number;
  onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void) | undefined;
  onDetailChange?: (detail: string) => void;
}): (event: SubagentActivityEvent) => void {
  const log = new SubagentActivityLog();
  let currentTurn = 1;
  let latestUsage = createEmptySubagentUsage();
  let latestPreview: string | undefined;
  let latestStreamLines: readonly string[] | undefined;
  return (event) => {
    currentTurn = event.turn;
    latestPreview = applyActivityEventToLog(log, event, latestPreview);
    if (event.kind === "text_delta" && event.streamLines) latestStreamLines = event.streamLines;
    else if (event.kind === "turn_start") latestStreamLines = undefined;
    if (event.usage) latestUsage = { ...event.usage };

    const activityLine = formatSubagentActivity(event);
    if (event.kind !== "usage_update") {
      args.onDetailChange?.(formatLiveDetailLabel(event, latestPreview));
    }

    const progress: SubagentLiveProgress = {
      kind: "subagent_progress",
      role: args.role,
      capability: args.capability,
      model: args.model,
      effort: args.effort,
      turn: currentTurn,
      maxTurns: event.maxTurns ?? args.maxTurns,
      startedAt: args.startedAt,
      toolCalls: log.getTotalSteps(),
      usage: { ...latestUsage },
      steps: log.getSteps(),
      totalSteps: log.getTotalSteps(),
      ...(latestPreview ? { preview: latestPreview } : {}),
      ...(latestStreamLines ? { streamLines: latestStreamLines } : {}),
    };
    args.onUpdate?.({
      content: [{ type: "text", text: `[${args.toolLabel}] Running @${args.role} [${args.capability}] (${activityLine})` }],
      details: progress,
    });
  };
}

export function clampOptionalCeiling(requested: number | undefined, ceiling: number | undefined): number | undefined {
  const validRequested =
    requested !== undefined && Number.isFinite(requested) && Math.floor(requested) >= 1
      ? Math.floor(requested)
      : undefined;
  const validCeiling =
    ceiling !== undefined && Number.isFinite(ceiling) && Math.floor(ceiling) >= 1
      ? Math.floor(ceiling)
      : undefined;
  if (validRequested !== undefined && validCeiling !== undefined) return Math.min(validRequested, validCeiling);
  return validRequested ?? validCeiling;
}

const CAPABILITY_RANK: Record<SubagentCapability, number> = {
  readonly: 0,
  "readonly-shell": 1,
  shell: 2,
  write: 3,
};

export function clampCapabilityCeiling(
  current: SubagentCapability,
  ceiling: SubagentCapability | undefined,
): SubagentCapability {
  if (!ceiling) return current;
  return CAPABILITY_RANK[current] <= CAPABILITY_RANK[ceiling] ? current : ceiling;
}

export function normalizeTaskId(rawId: string | undefined, agent: string | undefined, index: number, used: Set<string>): string {
  const cleanId = rawId ? sanitizeSubagentDisplayText(rawId) : "";
  const cleanAgent = agent ? sanitizeSubagentDisplayText(agent) : "";
  const base = cleanId || (cleanAgent ? `${cleanAgent}-${index + 1}` : `task-${index + 1}`);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}#${suffix}`)) suffix += 1;
  const unique = `${base}#${suffix}`;
  used.add(unique);
  return unique;
}

function formatRunHistorySummary(result: SubagentResult): string {
  if (!result.error) return result.summary;
  return result.summary ? `${result.summary}\n\nError: ${result.error}` : `Error: ${result.error}`;
}

function buildPersistenceMeta(meta: {
  batchId?: string; parentSessionId?: string; parentRunId?: string;
  parentToolCallId?: string; artifacts?: readonly SubagentArtifactRef[];
}) {
  return {
    ...(meta.batchId ? { batchId: meta.batchId } : {}),
    ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    ...(meta.parentRunId ? { parentRunId: meta.parentRunId } : {}),
    ...(meta.parentToolCallId ? { parentToolCallId: meta.parentToolCallId } : {}),
    ...(meta.artifacts?.length ? { artifacts: meta.artifacts } : {}),
  };
}

export function persistRunHistory(
  historyStore: SubagentRunHistoryStore,
  result: SubagentResult,
  meta: {
    prompt: string; cwd: string; resumedId?: string; batchId?: string; runId?: string;
    parentSessionId?: string; parentRunId?: string; parentToolCallId?: string; artifacts?: readonly SubagentArtifactRef[];
  },
): SubagentResult {
  const role = result.agent ?? "subagent";
  const recordPayload = {
    capability: result.capability, model: result.model, effort: result.effort, prompt: meta.prompt,
    status: result.status, summary: formatRunHistorySummary(result), turnsUsed: result.turnsUsed,
    durationMs: result.durationMs, toolCalls: result.toolCalls ?? result.steps?.length ?? 0,
    usage: result.usage ?? createEmptySubagentUsage(), steps: result.steps ?? [], mutated: result.mutated,
    completedAt: Date.now(), messages: [...(result.messages ?? [])],
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    ...(result.globalRules ? { globalRules: result.globalRules.map((r) => ({ ...r })) } : {}),
    ...(result.disclosedContextPaths !== undefined ? { disclosedContextPaths: [...result.disclosedContextPaths] } : {}),
  };
  const persistenceMeta = buildPersistenceMeta(meta);
  const { messages: _omitted, sessionId: _omittedSessionId, globalRules: _omittedGlobalRules, disclosedContextPaths: _omittedDisclosed, ...publicResult } = result;
  if (meta.resumedId) {
    const updated = historyStore.updateResumed(meta.resumedId, recordPayload, persistenceMeta);
    return { ...publicResult, ...(updated ? { runId: updated.id } : {}), resumedFrom: meta.resumedId };
  }
  const saved = historyStore.record(
    { ...recordPayload, role, agent: result.agent, cwd: meta.cwd },
    { ...persistenceMeta, ...(meta.runId ? { runId: meta.runId } : {}) },
  );
  return { ...publicResult, runId: saved.id };
}

interface SubagentRenderContextLike {
  state?: Record<string, unknown>;
  outputPad?: number;
  invalidate?: () => void;
  executionStarted?: boolean;
}

export interface SubagentBlinkController {
  isFilled(): boolean;
  track(key: object | undefined, active: boolean, invalidate?: () => void): void;
  stop(): void;
  activeCount(): number;
}

export function createSubagentBlinkController(): SubagentBlinkController {
  let filled = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const activeInvalidators = new Map<object, () => void>();

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    activeInvalidators.clear();
    filled = false;
  };

  const track = (key: object | undefined, active: boolean, invalidate?: () => void): void => {
    if (key) {
      if (active && invalidate) activeInvalidators.set(key, invalidate);
      else activeInvalidators.delete(key);
    }
    if (activeInvalidators.size === 0) {
      stop();
      return;
    }
    if (timer !== null) return;
    timer = setInterval(() => {
      if (activeInvalidators.size === 0) {
        stop();
        return;
      }
      filled = !filled;
      for (const cb of activeInvalidators.values()) cb();
    }, 500);
    timer.unref?.();
  };

  return {
    isFilled: () => filled,
    track,
    stop,
    activeCount: () => activeInvalidators.size,
  };
}

export function renderSubagentCallComponent(
  args: { agent?: string; prompt?: string; resume?: string } | undefined,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike;
  const state = ctx.state;
  const queued = ctx.executionStarted === false;
  if (blink && !state?.__teaHasSubagentResult) {
    blink.track(state, !queued, ctx.invalidate);
  }
  return makeLinesComponent((w) => {
    if (state?.__teaHasSubagentResult) return [];
    return renderSubagentCallLinesInternal(args, w, theme as FooterThemeAdapter, {
      padX: ctx.outputPad ?? 1,
      runningFilled: queued ? false : (blink?.isFilled() ?? false),
      queued,
    });
  });
}

export function renderSubagentResultComponent(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike & { keyHint?: (binding: string, desc: string) => string };
  if (ctx.state) ctx.state.__teaHasSubagentResult = true;
  blink?.track(ctx.state, options.isPartial, ctx.invalidate);
  const expandHint = typeof ctx.keyHint === "function" ? ctx.keyHint("app.tools.expand", "to expand") : undefined;
  return makeCachedLinesComponent(
    (w) =>
      renderSubagentResultLines(
        result,
        {
          ...options,
          padX: ctx.outputPad ?? 1,
          runningFilled: blink?.isFilled() ?? false,
          ...(expandHint ? { expandHint } : {}),
        },
        w,
        theme as FooterThemeAdapter,
      ),
    () => (options.isPartial ? (blink?.isFilled() ? 1 : 0) : 2),
  );
}

export function renderParallelCallComponent(
  args: { tasks?: ReadonlyArray<{ id?: string; agent?: string }> } | undefined,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike;
  const state = ctx.state;
  const queued = ctx.executionStarted === false;
  if (blink && !state?.__teaHasSubagentResult) {
    blink.track(state, !queued, ctx.invalidate);
  }
  return makeLinesComponent((w) => {
    if (state?.__teaHasSubagentResult) return [];
    return renderParallelCallLinesInternal(args, w, theme as FooterThemeAdapter, {
      padX: ctx.outputPad ?? 1,
      runningFilled: queued ? false : (blink?.isFilled() ?? false),
      queued,
    });
  });
}

export function renderParallelResultComponent(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  theme: unknown,
  context?: unknown,
  blink?: SubagentBlinkController,
): PlainRenderComponent {
  const ctx = (context ?? {}) as SubagentRenderContextLike & { keyHint?: (binding: string, desc: string) => string };
  if (ctx.state) ctx.state.__teaHasSubagentResult = true;
  blink?.track(ctx.state, options.isPartial, ctx.invalidate);
  const expandHint = typeof ctx.keyHint === "function" ? ctx.keyHint("app.tools.expand", "to expand") : undefined;
  return makeCachedLinesComponent(
    (w) =>
      renderParallelResultLines(
        result,
        {
          ...options,
          padX: ctx.outputPad ?? 1,
          runningFilled: blink?.isFilled() ?? false,
          ...(expandHint ? { expandHint } : {}),
        },
        w,
        theme as FooterThemeAdapter,
      ),
    () => (options.isPartial ? (blink?.isFilled() ? 1 : 0) : 2),
  );
}
