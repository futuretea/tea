import { formatModelRef } from "../../core/agent-cards.js";
import type { SubagentCapability } from "../../core/config-schema.js";
import {
  type SubagentLiveProgress,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  createEmptySubagentUsage,
} from "../../core/subagent/activity-log.js";
import type { ParallelSubagentsProgress, ParallelSubagentTaskSpec } from "../../core/subagent-parallel.js";
import type {
  SubagentActivityEvent,
  SubagentLiveController,
  SubagentRequest,
  SubagentSteerResult,
} from "../../core/subagent-policy.js";
import type { DashboardRunningItem } from "../../core/subagent/panel-state.js";
import { createSingleActivityUpdater } from "./subagent-ui.js";

export interface ForegroundRunStartSpec {
  readonly role: string;
  readonly capability: SubagentCapability;
  readonly prompt: string;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt?: number;
  readonly maxTurns?: number;
  readonly detail?: string;
  readonly onStop?: () => void;
  readonly onPromote?: () => boolean;
}

export interface ForegroundRunSnapshot {
  readonly turn: number;
  readonly maxTurns?: number;
  readonly toolCalls: number;
  readonly detail: string;
  readonly usage: SubagentUsageTotals;
  readonly steps: SubagentStepRecord[];
  readonly preview?: string;
  readonly streamLines?: string[];
  readonly lastActivityAt?: number;
  readonly liveController?: SubagentLiveController | null;
}

export interface ForegroundRunHandle {
  readonly id: string;
  updateFromProgress(progress: Partial<SubagentLiveProgress> | undefined): void;
  updateDetail(detail: string): void;
  attachSteer(controller: SubagentLiveController | null): void;
  getSnapshot(): ForegroundRunSnapshot;
  finish(completedHistoryId?: string): void;
}

interface ActiveForegroundRun {
  id: string;
  role: string;
  capability: SubagentCapability;
  prompt: string;
  model?: string;
  effort?: string;
  startedAt: number;
  lastActivityAt: number;
  turn: number;
  maxTurns?: number;
  toolCalls: number;
  detail: string;
  usage: SubagentUsageTotals;
  steps: SubagentStepRecord[];
  preview?: string;
  streamLines?: string[];
  onStop?: () => void;
  onPromote?: () => boolean;
  liveController?: SubagentLiveController | null;
}

function applyProgressToEntry(entry: ActiveForegroundRun, progress: Partial<SubagentLiveProgress>): void {
  entry.turn = progress.turn ?? entry.turn;
  entry.maxTurns = progress.maxTurns ?? entry.maxTurns;
  entry.toolCalls = progress.toolCalls ?? entry.toolCalls;
  if (progress.usage) entry.usage = { ...progress.usage };
  if (Array.isArray(progress.steps)) entry.steps = progress.steps.map((s) => ({ ...s }));
  entry.preview = progress.preview;
  entry.streamLines = Array.isArray(progress.streamLines) ? [...progress.streamLines] : undefined;
}

export interface ScopedRunAbortHandle {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  abort(): void;
  isCurrent(): boolean;
  detachParentAbort(): void;
  dispose(): void;
}

export class ForegroundSubagentTracker {
  private readonly running = new Map<string, ActiveForegroundRun>();
  private readonly completedHistoryIds = new Map<string, string>();
  private readonly activeAbortControllers = new Set<AbortController>();
  private nextSeq = 0;
  private sessionEpoch = 0;
  private onChange?: () => void;

  getSessionEpoch(): number {
    return this.sessionEpoch;
  }

  setOnChange(listener: (() => void) | undefined): void {
    this.onChange = listener;
  }

  createScopedSignal(parentSignal?: AbortSignal): ScopedRunAbortHandle {
    const startEpoch = this.sessionEpoch;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (parentSignal?.aborted) {
      controller.abort();
    } else if (parentSignal) {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    this.activeAbortControllers.add(controller);
    return {
      controller,
      signal: controller.signal,
      abort: () => controller.abort(),
      isCurrent: () => this.sessionEpoch === startEpoch,
      detachParentAbort: () => {
        this.activeAbortControllers.delete(controller);
        parentSignal?.removeEventListener("abort", onParentAbort);
      },
      dispose: () => {
        this.activeAbortControllers.delete(controller);
        parentSignal?.removeEventListener("abort", onParentAbort);
      },
    };
  }

  resetSession(): void {
    this.sessionEpoch += 1;
    const controllers = [...this.activeAbortControllers];
    this.activeAbortControllers.clear();
    for (const c of controllers) {
      try {
        c.abort();
      } catch (err) {
        void err;
      }
    }
    this.running.clear();
    this.completedHistoryIds.clear();
    this.onChange?.();
  }

  private storeCompletedHistoryId(fgId: string, runId: string | undefined): void {
    if (!runId) return;
    this.completedHistoryIds.set(fgId, runId);
    if (this.completedHistoryIds.size > 32) {
      const oldest = this.completedHistoryIds.keys().next().value;
      if (oldest !== undefined) this.completedHistoryIds.delete(oldest);
    }
  }

  recordCompletedHistoryId(fgId: string, runId: string | undefined, expectedEpoch?: number): void {
    if (expectedEpoch !== undefined && this.sessionEpoch !== expectedEpoch) return;
    if (!runId) return;
    this.storeCompletedHistoryId(fgId, runId);
    this.onChange?.();
  }

  finishMany(items: ReadonlyArray<{ readonly id: string; readonly completedHistoryId?: string }>, expectedEpoch?: number): void {
    if (expectedEpoch !== undefined && this.sessionEpoch !== expectedEpoch) return;
    let changed = false;
    for (const item of items) {
      if (this.running.delete(item.id)) changed = true;
      if (item.completedHistoryId) {
        this.storeCompletedHistoryId(item.id, item.completedHistoryId);
        changed = true;
      }
    }
    if (changed) this.onChange?.();
  }

  getCompletedHistoryIdMap(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.completedHistoryIds);
  }

  listRunning(): DashboardRunningItem[] {
    return [...this.running.values()].map((r) => ({
      id: r.id,
      role: r.role,
      capability: r.capability,
      prompt: r.prompt,
      model: r.model,
      effort: r.effort,
      startedAt: r.startedAt,
      lastActivityAt: r.lastActivityAt,
      turn: r.turn,
      maxTurns: r.maxTurns,
      toolCalls: r.toolCalls,
      detail: r.detail,
      usage: { ...r.usage },
      steps: r.steps.map((s) => ({ ...s })),
      ...(r.preview ? { preview: r.preview } : {}),
      ...(r.streamLines ? { streamLines: [...r.streamLines] } : {}),
      stoppable: Boolean(r.onStop),
      steerable: Boolean(r.liveController),
    }));
  }

  hasRunning(id: string): boolean {
    return this.running.has(id.trim().replace(/^#/, ""));
  }

  hasPromotableRuns(): boolean {
    for (const entry of this.running.values()) {
      if (typeof entry.onPromote === "function") return true;
    }
    return false;
  }

  promoteRun(id: string): boolean {
    const entry = this.running.get(id);
    if (!entry || typeof entry.onPromote !== "function") return false;
    let ok = false;
    try {
      ok = entry.onPromote();
    } catch (err) {
      void err;
    }
    if (!ok) return false;
    entry.liveController = null;
    this.running.delete(id);
    this.onChange?.();
    return true;
  }

  promoteAllPromotable(): number {
    let promoted = 0;
    for (const id of [...this.running.keys()]) {
      if (this.promoteRun(id)) promoted += 1;
    }
    return promoted;
  }

  async steer(id: string, text: string): Promise<SubagentSteerResult> {
    const normalized = id.trim().replace(/^#/, "");
    const entry = this.running.get(normalized);
    if (!entry) return { ok: false, error: `Subagent #${normalized} is not running.` };
    if (entry.liveController === null) {
      return { ok: false, error: `Subagent #${normalized} is no longer accepting steering.` };
    }
    if (!entry.liveController) {
      return { ok: false, error: `Subagent #${normalized} is still initializing; retry in a moment.` };
    }
    return entry.liveController.steer(text);
  }

  stop(id: string): boolean {
    const normalized = id.trim().replace(/^#/, "");
    const entry = this.running.get(normalized);
    if (!entry?.onStop) return false;
    entry.detail = "stopping...";
    this.onChange?.();
    try {
      entry.onStop();
    } catch (err) {
      void err;
    }
    return true;
  }

  private isActiveRun(id: string, startEpoch: number, finished: boolean): boolean {
    return !finished && this.sessionEpoch === startEpoch && this.running.has(id);
  }

  start(spec: ForegroundRunStartSpec): ForegroundRunHandle {
    const id = `fg-${++this.nextSeq}`;
    const startEpoch = this.sessionEpoch;
    const entry: ActiveForegroundRun = {
      id,
      role: spec.role,
      capability: spec.capability,
      prompt: spec.prompt,
      model: spec.model,
      effort: spec.effort,
      startedAt: spec.startedAt ?? Date.now(),
      lastActivityAt: spec.startedAt ?? Date.now(),
      turn: 1,
      maxTurns: spec.maxTurns,
      toolCalls: 0,
      detail: spec.detail ?? "starting",
      usage: createEmptySubagentUsage(),
      steps: [],
      onStop: spec.onStop,
      onPromote: spec.onPromote,
    };
    this.running.set(id, entry);
    this.onChange?.();
    let finished = false;
    return {
      id,
      updateFromProgress: (progress) => {
        if (!this.isActiveRun(id, startEpoch, finished) || progress?.kind !== "subagent_progress") return;
        applyProgressToEntry(entry, progress);
        entry.lastActivityAt = Date.now();
        this.onChange?.();
      },
      updateDetail: (detail) => {
        if (!this.isActiveRun(id, startEpoch, finished)) return;
        entry.detail = detail;
        entry.lastActivityAt = Date.now();
        this.onChange?.();
      },
      attachSteer: (controller) => {
        if (!this.isActiveRun(id, startEpoch, finished)) return;
        entry.liveController = controller;
        this.onChange?.();
      },
      getSnapshot: () => ({
        turn: entry.turn,
        maxTurns: entry.maxTurns,
        toolCalls: entry.toolCalls,
        detail: entry.detail,
        usage: { ...entry.usage },
        steps: entry.steps.map((s) => ({ ...s })),
        ...(entry.preview ? { preview: entry.preview } : {}),
        ...(entry.streamLines ? { streamLines: [...entry.streamLines] } : {}),
        lastActivityAt: entry.lastActivityAt,
        liveController: entry.liveController,
      }),
      finish: (completedHistoryId) => {
        if (finished) return;
        finished = true;
        entry.liveController = null;
        if (this.sessionEpoch !== startEpoch) return;
        const removed = this.running.delete(id);
        if (completedHistoryId) this.storeCompletedHistoryId(id, completedHistoryId);
        if (removed || completedHistoryId) this.onChange?.();
      },
    };
  }
}

export function trackSingleSubagentActivity(
  tracker: ForegroundSubagentTracker,
  request: SubagentRequest,
  detail = "starting",
): { readonly handle: ForegroundRunHandle; readonly onActivity: (event: SubagentActivityEvent) => void } {
  const role = request.agentName ?? "subagent";
  const capability = request.capability ?? "readonly";
  const model = formatModelRef(request.model);
  const startedAt = Date.now();
  const handle = tracker.start({
    role,
    capability,
    prompt: request.prompt,
    model,
    effort: request.thinkingLevel,
    startedAt,
    maxTurns: request.maxTurns,
    detail,
  });
  const updater = createSingleActivityUpdater({
    toolLabel: "subagent",
    role,
    capability,
    model,
    effort: request.thinkingLevel,
    maxTurns: request.maxTurns,
    startedAt,
    onUpdate: (partial) => handle.updateFromProgress(partial.details as Partial<SubagentLiveProgress> | undefined),
    onDetailChange: (nextDetail) => handle.updateDetail(nextDetail),
  });
  return { handle, onActivity: updater };
}

function wrapParallelTaskSpec(
  spec: ParallelSubagentTaskSpec,
  idx: number,
  isStale: () => boolean,
  ensureStarted: (i: number) => ForegroundRunHandle | undefined,
  updaters: Array<((event: SubagentActivityEvent) => void) | undefined>,
): ParallelSubagentTaskSpec {
  const prevOnActivity = spec.request.onActivity;
  const prevOnLiveController = spec.request.onLiveController;
  return {
    ...spec,
    request: {
      ...spec.request,
      onActivity: (event) => {
        if (!isStale()) {
          ensureStarted(idx);
          updaters[idx]?.(event);
        }
        prevOnActivity?.(event);
      },
      onLiveController: (ctrl) => {
        if (!isStale()) ensureStarted(idx)?.attachSteer(ctrl);
        prevOnLiveController?.(ctrl);
      },
    },
  };
}

export function instrumentParallelSpecsForTracker(
  tracker: ForegroundSubagentTracker,
  specs: readonly ParallelSubagentTaskSpec[],
): {
  readonly specs: ParallelSubagentTaskSpec[];
  readonly syncProgress: (progress: ParallelSubagentsProgress) => void;
  readonly finishAll: (savedRunIds?: readonly (string | undefined)[]) => void;
} {
  const startEpoch = tracker.getSessionEpoch();
  const handles: Array<ForegroundRunHandle | undefined> = new Array(specs.length);
  const updaters: Array<((event: SubagentActivityEvent) => void) | undefined> = new Array(specs.length);
  let batchFinished = false;

  const isStale = () => batchFinished || tracker.getSessionEpoch() !== startEpoch;

  const ensureStarted = (idx: number): ForegroundRunHandle | undefined => {
    if (isStale()) return undefined;
    const existing = handles[idx];
    if (existing) return existing;
    const spec = specs[idx];
    if (!spec) return undefined;
    const tracked = trackSingleSubagentActivity(tracker, spec.request, `parallel:${spec.id}`);
    handles[idx] = tracked.handle;
    updaters[idx] = tracked.onActivity;
    return tracked.handle;
  };

  const wrappedSpecs = specs.map((spec, idx) => wrapParallelTaskSpec(spec, idx, isStale, ensureStarted, updaters));

  return {
    specs: wrappedSpecs,
    syncProgress: (progress) => {
      if (isStale()) return;
      for (let i = 0; i < progress.tasks.length; i += 1) {
        const item = progress.tasks[i];
        if (!item) continue;
        if (item.state === "running") ensureStarted(i);
        else if (item.state !== "queued") handles[i]?.updateDetail(item.state);
      }
    },
    finishAll: (savedRunIds) => {
      if (batchFinished) return;
      batchFinished = true;
      if (tracker.getSessionEpoch() !== startEpoch) return;
      const items: Array<{ id: string; completedHistoryId?: string }> = [];
      for (let i = 0; i < handles.length; i += 1) {
        const h = handles[i];
        if (h) items.push({ id: h.id, completedHistoryId: savedRunIds?.[i] });
      }
      tracker.finishMany(items, startEpoch);
    },
  };
}
