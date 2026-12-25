import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatModelRef } from "../../core/agent-cards.js";
import type { SubagentCapability } from "../../core/config-layers.js";
import {
  type ParallelReadonlySubagentsResult,
  formatParallelSubagentOutput,
  formatParallelSubagentProgress,
  runParallelReadonlySubagents,
} from "../../core/subagent-parallel.js";
import { type SubagentRequest, type SubagentResult, runSubagent } from "../../core/subagent-policy.js";
import type { ActiveSubagentWidgetEntry } from "../../core/subagent/parallel-render.js";
import type { SubagentRunHistoryStore } from "../../core/subagent/run-history.js";
import { type SessionModelRuntimeCache, recordSubagentUsage } from "../../core/subagent/usage-bridge.js";
import { BG_SUBAGENT_RESULT_MESSAGE_TYPE } from "./background-manager.js";
import { type ForegroundSubagentTracker, instrumentParallelSpecsForTracker } from "./foreground-tracker.js";
import { readSessionReadonlyMode } from "./subagent-overrides.js";
import {
  type CapabilityClampMode,
  type SingleTaskInput,
  buildParallelTaskSpecs,
  loadSubagentRuntimeContext,
  prepareSubagentRequest,
} from "./subagent-request.js";
import {
  clampCapabilityCeiling,
  createInitialSubagentProgress,
  createSingleActivityUpdater,
  formatSubagentOutput,
  persistRunHistory,
  resolveResumeTarget,
  syncActiveSubagentsWidget,
} from "./subagent-ui.js";

export function resolveConfiguredSubagentInput(args: {
  task: SingleTaskInput;
  mode: CapabilityClampMode;
  toolLabel: string;
  historyStore: SubagentRunHistoryStore;
  signal?: AbortSignal;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
}):
  | {
      ok: true;
      request: SubagentRequest;
      skipped: Array<{ name: string; reason: string }>;
      resumedId?: string;
      resumeMessages?: ReadonlyArray<unknown>;
      resumeSessionId?: string;
    }
  | { ok: false; errorText: string } {
  let effectiveTask = args.task;
  let resumeMessages: ReadonlyArray<unknown> | undefined;
  let resumeSessionId: string | undefined;
  let resumedId: string | undefined;
  let resumeCeiling: SubagentCapability | undefined;

  if (args.task.resume?.trim()) {
    const resolved = resolveResumeTarget(args.task.resume, args.task.agent, args.ctx.cwd, args.historyStore);
    if (!resolved.ok) return { ok: false, errorText: `[${args.toolLabel}] ${resolved.error}` };
    resumedId = resolved.entry.id;
    resumeMessages = resolved.entry.messages;
    resumeSessionId = resolved.entry.sessionId;
    resumeCeiling = resolved.entry.capability;
    effectiveTask = { ...args.task, agent: args.task.agent?.trim() || resolved.entry.agent };
  }

  const { teaHome, effective, configErrors, mounted } = loadSubagentRuntimeContext(args.ctx.cwd, args.env);
  const prepared = prepareSubagentRequest({
    task: effectiveTask,
    mode: args.mode,
    teaHome,
    effective,
    configErrors,
    mounted,
    readonlyModeEnabled: readSessionReadonlyMode(args.ctx),
    signal: args.signal,
    ctx: args.ctx,
    env: args.env,
  });
  if (!prepared.ok) return { ok: false, errorText: `[${args.toolLabel}] ${prepared.error}` };

  const capability = clampCapabilityCeiling(prepared.request.capability ?? "readonly", resumeCeiling);
  return {
    ok: true,
    request: { ...prepared.request, capability },
    skipped: prepared.skipped,
    resumedId,
    resumeMessages,
    resumeSessionId,
  };
}

export async function executeConfiguredSubagent(args: {
  task: SingleTaskInput; mode: CapabilityClampMode; toolLabel: string; runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>; foregroundTracker: ForegroundSubagentTracker;
  historyStore: SubagentRunHistoryStore; signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; pi: ExtensionAPI; runtimeCache: SessionModelRuntimeCache;
  stoppable?: boolean; onWorkspaceMutated?: () => void; onResumed?: (runId: string) => void;
}): Promise<{ text: string; result?: SubagentResult; isError?: boolean; stale?: boolean }> {
  const scope = args.foregroundTracker.createScopedSignal(args.signal);
  const resolved = resolveConfiguredSubagentInput({ ...args, signal: scope.signal });
  if (!resolved.ok) { scope.dispose(); return { text: resolved.errorText, isError: true }; }

  const { request, skipped, resumedId, resumeMessages, resumeSessionId } = resolved;
  if (resumedId) args.onResumed?.(resumedId);
  const role = request.agentName ?? "subagent";
  const capability = request.capability ?? "readonly";
  const model = formatModelRef(request.model);
  const startedAt = Date.now();
  const initialProgress = createInitialSubagentProgress({ role, capability, model, effort: request.thinkingLevel, maxTurns: request.maxTurns, startedAt });
  args.onUpdate?.({ content: [{ type: "text", text: `[${args.toolLabel}] Running @${role} [${capability}]...` }], details: initialProgress });

  const initialDetail = resumedId ? `resuming #${resumedId}` : "starting";
  const fgHandle = args.foregroundTracker.start({
    role, capability, prompt: request.prompt, model, effort: request.thinkingLevel,
    startedAt, maxTurns: initialProgress.maxTurns, detail: initialDetail,
    ...(args.stoppable ? { onStop: () => scope.abort() } : {}),
  });
  args.activeRuns.set(args.runKey, { id: args.runKey, dashboardRunId: fgHandle.id, role, model, detail: initialDetail, startedAt });
  syncActiveSubagentsWidget(args.ctx, args.activeRuns);

  const onActivity = createSingleActivityUpdater({
    toolLabel: args.toolLabel, role, capability, model, effort: request.thinkingLevel,
    maxTurns: initialProgress.maxTurns, startedAt,
    onUpdate: (partial) => {
      if (!scope.isCurrent()) return;
      fgHandle.updateFromProgress(partial.details as never);
      args.onUpdate?.(partial);
    },
    onDetailChange: (detail) => {
      if (!scope.isCurrent()) return;
      fgHandle.updateDetail(detail);
      args.activeRuns.set(args.runKey, { id: args.runKey, dashboardRunId: fgHandle.id, role, model, detail, startedAt });
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    },
  });

  let completedRunId: string | undefined;
  try {
    const modelRuntime = await args.runtimeCache.get(request.agentDir).catch(() => undefined);
    const onLiveController: SubagentRequest["onLiveController"] = (ctrl) => { if (scope.isCurrent()) fgHandle.attachSteer(ctrl); };
    const rawResult = await runSubagent({ ...request, signal: scope.signal, modelRuntime, resumeMessages, resumeSessionId, onActivity, onLiveController });
    if (!scope.isCurrent()) {
      const { messages: _m, sessionId: _s, ...staleResult } = rawResult;
      return { text: formatSubagentOutput(args.toolLabel, staleResult, skipped), result: staleResult, stale: true };
    }
    const publicResult = persistRunHistory(args.historyStore, rawResult, { prompt: request.prompt, cwd: args.ctx.cwd, resumedId });
    completedRunId = publicResult.runId;
    if (rawResult.mutated) args.onWorkspaceMutated?.();
    recordSubagentUsage(args.pi, publicResult, "subagent");
    return {
      text: formatSubagentOutput(args.toolLabel, publicResult, skipped),
      result: publicResult,
      ...(publicResult.status === "error" ? { isError: true } : {}),
    };
  } finally {
    scope.dispose();
    fgHandle.finish(completedRunId);
    if (scope.isCurrent()) {
      args.activeRuns.delete(args.runKey);
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    }
  }
}

export async function executeParallelReadonlySubagents(args: {
  tasks: ReadonlyArray<SingleTaskInput & { id?: string }>; maxConcurrency?: number; runKey: string;
  activeRuns: Map<string, ActiveSubagentWidgetEntry>; foregroundTracker: ForegroundSubagentTracker;
  historyStore: SubagentRunHistoryStore; signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; pi: ExtensionAPI; runtimeCache: SessionModelRuntimeCache;
}): Promise<{ text: string; result?: ParallelReadonlySubagentsResult; isError?: boolean }> {
  const scope = args.foregroundTracker.createScopedSignal(args.signal);
  const built = buildParallelTaskSpecs(args.tasks, args.ctx, args.env, scope.signal);
  if (!built.ok) { scope.dispose(); return { text: built.errorText, isError: true }; }
  const sharedRuntime = built.specs[0]
    ? await args.runtimeCache.get(built.specs[0].request.agentDir).catch(() => undefined)
    : undefined;
  const baseSpecs = sharedRuntime ? built.specs.map((s) => ({ ...s, request: { ...s.request, modelRuntime: sharedRuntime } })) : built.specs;
  const tracked = instrumentParallelSpecsForTracker(args.foregroundTracker, baseSpecs);
  const specs = tracked.specs;

  const startedAt = Date.now();
  if (scope.isCurrent()) {
    args.activeRuns.set(args.runKey, { id: args.runKey, role: `parallel(${specs.length})`, detail: `0/${specs.length} done`, startedAt });
    syncActiveSubagentsWidget(args.ctx, args.activeRuns);
  }

  let savedRunIds: Array<string | undefined> | undefined;
  try {
    const rawResult = await runParallelReadonlySubagents({
      tasks: specs, maxConcurrency: args.maxConcurrency, signal: scope.signal,
      onProgress: (progress) => {
        if (!scope.isCurrent()) return;
        tracked.syncProgress(progress);
        args.activeRuns.set(args.runKey, { id: args.runKey, role: `parallel(${progress.total})`, detail: `${progress.completed}/${progress.total} done, ${progress.running} running`, startedAt });
        syncActiveSubagentsWidget(args.ctx, args.activeRuns);
        args.onUpdate?.({ content: [{ type: "text", text: formatParallelSubagentProgress(progress) }], details: progress });
      },
    });
    const publicResults = rawResult.results.map((item, idx) => {
      if (!scope.isCurrent()) {
        const { messages: _m, sessionId: _s, ...staleItem } = item.result;
        return { ...item, result: staleItem };
      }
      const saved = persistRunHistory(args.historyStore, item.result, { prompt: specs[idx]?.request.prompt ?? "", cwd: args.ctx.cwd });
      recordSubagentUsage(args.pi, saved, "subagent");
      return { ...item, result: saved };
    });
    savedRunIds = scope.isCurrent() ? publicResults.map((item) => item.result.runId) : undefined;
    const publicSuite: ParallelReadonlySubagentsResult = { ...rawResult, results: publicResults };
    return {
      text: formatParallelSubagentOutput(publicSuite),
      result: publicSuite,
      ...(publicSuite.completed === 0 ? { isError: true } : {}),
    };
  } finally {
    scope.dispose();
    tracked.finishAll(savedRunIds);
    if (scope.isCurrent()) {
      args.activeRuns.delete(args.runKey);
      syncActiveSubagentsWidget(args.ctx, args.activeRuns);
    }
  }
}

export function publishManualResultCard(pi: ExtensionAPI, text: string, result: SubagentResult): boolean {
  if (typeof pi.sendMessage !== "function") return false;
  const { messages: _messages, sessionId: _sessionId, ...safeDetails } = result;
  try {
    pi.sendMessage({ customType: BG_SUBAGENT_RESULT_MESSAGE_TYPE, content: text, display: true, details: safeDetails }, { triggerTurn: false });
    return true;
  } catch {
    return false;
  }
}
