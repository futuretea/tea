import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatModelRef } from "../../core/agent-cards.js";
import type { SubagentCapability } from "../../core/config-schema.js";
import {
  type ParallelReadonlySubagentsResult,
  formatParallelSubagentOutput,
  formatParallelSubagentProgress,
  runParallelReadonlySubagents,
} from "../../core/subagent-parallel.js";
import type { SubagentLiveProgress } from "../../core/subagent/activity-log.js";
import { type SubagentRequest, type SubagentResult, runSubagent } from "../../core/subagent-policy.js";
import type { ActiveSubagentWidgetEntry } from "../../core/subagent/parallel-render.js";
import type { SubagentRunHistoryStore } from "../../core/subagent/run-history.js";
import { type SessionModelRuntimeCache, recordSubagentUsage } from "../../core/guard/session/usage-bridge.js";
import type { TeaLensRuntimeHandle } from "../session/lens/index.js";
import {
  BG_SUBAGENT_RESULT_MESSAGE_TYPE,
  type BackgroundSubagentManager,
  type PromotedRunAdoptionResult,
  createBackgroundLivePolicyResolver,
} from "./background-manager.js";
import { type ForegroundSubagentTracker, instrumentParallelSpecsForTracker } from "./foreground-tracker.js";
import { readSessionReadonlyMode } from "./subagent-overrides.js";
import {
  type CapabilityClampMode,
  type SingleTaskInput,
  buildParallelTaskSpecs,
  isReadonlySubagentCapability,
  loadSubagentRuntimeContext,
  prepareSubagentRequest,
} from "./subagent-request.js";
import {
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
  lensHandle?: TeaLensRuntimeHandle;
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
  let resumeGlobalRules: SubagentRequest["globalRules"];
  let resumeDisclosedContextPaths: readonly string[] | undefined;

  if (args.task.resume?.trim()) {
    const resolved = resolveResumeTarget(args.task.resume, args.task.agent, args.ctx.cwd, args.historyStore);
    if (!resolved.ok) return { ok: false, errorText: `[${args.toolLabel}] ${resolved.error}` };
    resumedId = resolved.entry.id;
    resumeMessages = resolved.entry.messages;
    resumeSessionId = resolved.entry.sessionId;
    resumeCeiling = resolved.entry.capability;
    resumeGlobalRules = resolved.entry.globalRules ?? [];
    resumeDisclosedContextPaths = resolved.entry.disclosedContextPaths;
    effectiveTask = { ...args.task, agent: args.task.agent?.trim() || resolved.entry.agent };
  }

  const { teaHome, effective, configErrors, mounted } = loadSubagentRuntimeContext(args.ctx.cwd, args.env);
  const prepared = prepareSubagentRequest({
    task: effectiveTask,
    mode: args.mode,
    capabilityCeiling: resumeCeiling,
    teaHome,
    effective,
    configErrors,
    mounted,
    readonlyModeEnabled: readSessionReadonlyMode(args.ctx),
    signal: args.signal,
    ctx: args.ctx,
    env: args.env,
    lensHandle: args.lensHandle,
    ...(resumeGlobalRules !== undefined ? { overrideGlobalRules: resumeGlobalRules } : {}),
    ...(resumeDisclosedContextPaths ? { initialDisclosedContextPaths: resumeDisclosedContextPaths } : {}),
  });
  if (!prepared.ok) return { ok: false, errorText: `[${args.toolLabel}] ${prepared.error}` };

  return {
    ok: true,
    request: prepared.request,
    skipped: prepared.skipped,
    resumedId,
    resumeMessages,
    resumeSessionId,
  };
}

export interface PromotedForegroundInfo {
  readonly bgId: string;
  readonly role: string;
  readonly capability: "readonly" | "readonly-shell";
  readonly model?: string;
  readonly effort?: string;
}

function buildPromotedForegroundText(info: PromotedForegroundInfo): string {
  return (
    `[subagent] The user sent a steering message while @${info.role} [${info.capability}] was working, so it was moved to background run ${info.bgId}. ` +
    `It is still running and its result will arrive automatically when finished. Read and respond to the user's new message now.`
  );
}

function createForegroundPromotionBridge(params: {
  canPromote: boolean;
  bgManager?: BackgroundSubagentManager;
  scope: ReturnType<ForegroundSubagentTracker["createScopedSignal"]>;
  getRunPromise: () => Promise<SubagentResult>;
  getFgHandle: () => ReturnType<ForegroundSubagentTracker["start"]>;
  request: SubagentRequest;
  skipped: Array<{ name: string; reason: string }>;
  resumedId?: string;
  startedAt: number;
  runKey: string;
  dockRuns?: Map<string, ActiveSubagentWidgetEntry>;
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  historyStore: SubagentRunHistoryStore;
}) {
  let promotedTarget: PromotedRunAdoptionResult | null = null;
  let settled = false;
  let resolvePromoted!: (bgId: string) => void;
  const promotedPromise = new Promise<string>((resolve) => { resolvePromoted = resolve; });

  const onPromote = (): boolean => {
    if (settled || promotedTarget !== null || !params.scope.isCurrent() || params.scope.signal.aborted || !params.bgManager) {
      return false;
    }
    const prevWidgetEntry = params.dockRuns?.get(params.runKey);
    params.dockRuns?.delete(params.runKey);
    const adopted = params.bgManager.adoptPromoted({
      runPromise: params.getRunPromise(),
      controller: params.scope.controller,
      snapshot: params.getFgHandle().getSnapshot(),
      request: params.request,
      skipped: params.skipped,
      resumedId: params.resumedId,
      startedAt: params.startedAt,
      ctx: params.ctx,
      pi: params.pi,
      historyStore: params.historyStore,
    });
    if (!adopted.ok) {
      if (prevWidgetEntry) params.dockRuns?.set(params.runKey, prevWidgetEntry);
      return false;
    }
    params.scope.detachParentAbort();
    promotedTarget = adopted;
    resolvePromoted(adopted.bgId);
    return true;
  };

  return {
    promotedPromise,
    onPromote: params.canPromote ? onPromote : undefined,
    getTarget: () => promotedTarget,
    markSettled: () => { settled = true; },
  };
}

function stripInternalSubagentResult(result: SubagentResult): SubagentResult {
  const { messages: _m, sessionId: _s, globalRules: _g, disclosedContextPaths: _d, ...safe } = result;
  return safe;
}

function finalizeForegroundSubagentOutcome(params: {
  rawResult: SubagentResult;
  isCurrent: boolean;
  toolLabel: string;
  skipped: Array<{ name: string; reason: string }>;
  historyStore: SubagentRunHistoryStore;
  prompt: string;
  cwd: string;
  resumedId?: string;
  onWorkspaceMutated?: () => void;
  pi: ExtensionAPI;
}): { text: string; result: SubagentResult; completedRunId?: string; isError?: boolean; stale?: boolean } {
  if (!params.isCurrent) {
    const staleResult = stripInternalSubagentResult(params.rawResult);
    return { text: formatSubagentOutput(params.toolLabel, staleResult, params.skipped), result: staleResult, stale: true };
  }
  const publicResult = persistRunHistory(params.historyStore, params.rawResult, { prompt: params.prompt, cwd: params.cwd, resumedId: params.resumedId });
  if (params.rawResult.mutated) params.onWorkspaceMutated?.();
  recordSubagentUsage(params.pi, publicResult, "subagent");
  return {
    text: formatSubagentOutput(params.toolLabel, publicResult, params.skipped),
    result: publicResult,
    completedRunId: publicResult.runId,
    ...(publicResult.status === "error" ? { isError: true } : {}),
  };
}

function upsertDockRun(
  dockRuns: Map<string, ActiveSubagentWidgetEntry> | undefined,
  entry: ActiveSubagentWidgetEntry,
  ctx: ExtensionContext,
): void {
  if (!dockRuns) return;
  dockRuns.set(entry.id, entry);
  syncActiveSubagentsWidget(ctx, dockRuns);
}

function createForegroundCallbacks(params: {
  toolLabel: string; role: string; capability: SubagentCapability; model?: string; effort?: string;
  maxTurns?: number; startedAt: number; runKey: string;
  dockRuns?: Map<string, ActiveSubagentWidgetEntry>; ctx: ExtensionContext;
  scope: ReturnType<ForegroundSubagentTracker["createScopedSignal"]>;
  fgHandle: ReturnType<ForegroundSubagentTracker["start"]>;
  getPromotedTarget: () => PromotedRunAdoptionResult | null;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
}): { onActivity: NonNullable<SubagentRequest["onActivity"]>; onLiveController: NonNullable<SubagentRequest["onLiveController"]> } {
  const sharedActivityUpdater = createSingleActivityUpdater({
    toolLabel: params.toolLabel, role: params.role, capability: params.capability, model: params.model,
    effort: params.effort, maxTurns: params.maxTurns, startedAt: params.startedAt,
    onUpdate: (partial) => {
      const target = params.getPromotedTarget();
      if (target) { target.applyProgress(partial); return; }
      if (!params.scope.isCurrent()) return;
      params.fgHandle.updateFromProgress(partial.details as Partial<SubagentLiveProgress> | undefined);
      params.onUpdate?.(partial);
    },
    onDetailChange: (detail) => {
      const target = params.getPromotedTarget();
      if (target) { target.applyDetail(detail); return; }
      if (!params.scope.isCurrent()) return;
      params.fgHandle.updateDetail(detail);
      upsertDockRun(params.dockRuns, { id: params.runKey, dashboardRunId: params.fgHandle.id, role: params.role, model: params.model, detail, startedAt: params.startedAt }, params.ctx);
    },
  });
  return {
    onActivity: sharedActivityUpdater,
    onLiveController: (ctrl) => {
      const target = params.getPromotedTarget();
      if (target) target.onLiveController(ctrl);
      else if (params.scope.isCurrent()) params.fgHandle.attachSteer(ctrl);
    },
  };
}

async function awaitForegroundOrPromoted(params: {
  runPromise: Promise<SubagentResult>;
  canPromote: boolean;
  bridge: ReturnType<typeof createForegroundPromotionBridge>;
}): Promise<{ kind: "promoted"; bgId: string } | { kind: "finished"; rawResult: SubagentResult }> {
  const runOutcomePromise = params.runPromise.then(
    (rawResult) => {
      const promoted = params.bridge.getTarget();
      if (promoted) return { kind: "promoted" as const, bgId: promoted.bgId };
      params.bridge.markSettled();
      return { kind: "finished" as const, rawResult };
    },
    (err) => {
      const promoted = params.bridge.getTarget();
      if (promoted) return { kind: "promoted" as const, bgId: promoted.bgId };
      params.bridge.markSettled();
      throw err;
    },
  );
  if (!params.canPromote) return runOutcomePromise;
  const raceOutcome = await Promise.race([
    runOutcomePromise,
    params.bridge.promotedPromise.then((bgId) => ({ kind: "promoted" as const, bgId })),
  ]);
  const promoted = params.bridge.getTarget();
  if (raceOutcome.kind === "promoted" || promoted) {
    return { kind: "promoted", bgId: raceOutcome.kind === "promoted" ? raceOutcome.bgId : promoted!.bgId };
  }
  return raceOutcome;
}

function resolveEffectiveSubagentPolicy(
  canPromote: boolean,
  capability: SubagentCapability,
  request: SubagentRequest,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): SubagentRequest["resolvePolicy"] {
  if (request.resolvePolicy) return request.resolvePolicy;
  return canPromote && capability === "readonly-shell"
    ? createBackgroundLivePolicyResolver(request.agentDir, ctx, env)
    : undefined;
}

function cleanupUnpromotedForegroundRun(params: {
  scope: ReturnType<ForegroundSubagentTracker["createScopedSignal"]>;
  fgHandle: ReturnType<ForegroundSubagentTracker["start"]>;
  completedRunId?: string;
  dockRuns?: Map<string, ActiveSubagentWidgetEntry>;
  runKey: string;
  ctx: ExtensionContext;
}): void {
  params.scope.dispose();
  params.fgHandle.finish(params.completedRunId);
  if (!params.dockRuns || !params.scope.isCurrent()) return;
  params.dockRuns.delete(params.runKey);
  syncActiveSubagentsWidget(params.ctx, params.dockRuns);
}

function maybePromotePreQueuedSteer(
  canPromote: boolean,
  ctx: ExtensionContext,
  foregroundTracker: ForegroundSubagentTracker,
  fgId: string,
  consumePreQueuedSteer?: (ctx: ExtensionContext) => boolean,
): void {
  if (canPromote && consumePreQueuedSteer?.(ctx)) {
    foregroundTracker.promoteRun(fgId);
  }
}

export type ResolvedSubagentInput = Extract<ReturnType<typeof resolveConfiguredSubagentInput>, { ok: true }>;

export async function executeConfiguredSubagent(args: {
  task: SingleTaskInput; mode: CapabilityClampMode; toolLabel: string; runKey: string;
  dockRuns?: Map<string, ActiveSubagentWidgetEntry>;
  foregroundTracker: ForegroundSubagentTracker;
  historyStore: SubagentRunHistoryStore; signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; pi: ExtensionAPI; runtimeCache: SessionModelRuntimeCache;
  lensHandle?: TeaLensRuntimeHandle; bgManager?: BackgroundSubagentManager; runSubagentImpl?: typeof runSubagent;
  stoppable?: boolean; onWorkspaceMutated?: () => void; onResumed?: (runId: string) => void;
  consumePreQueuedSteer?: (ctx: ExtensionContext) => boolean;
  preResolved?: ResolvedSubagentInput;
}): Promise<{ text: string; result?: SubagentResult; promoted?: PromotedForegroundInfo; isError?: boolean; stale?: boolean }> {
  const scope = args.foregroundTracker.createScopedSignal(args.signal);
  const resolved = args.preResolved
    ? { ...args.preResolved, request: { ...args.preResolved.request, signal: scope.signal } }
    : resolveConfiguredSubagentInput({ ...args, signal: scope.signal });
  if (!resolved.ok) { scope.dispose(); return { text: resolved.errorText, isError: true }; }

  const { request, skipped, resumedId, resumeMessages, resumeSessionId } = resolved;
  if (resumedId) args.onResumed?.(resumedId);
  const role = request.agentName ?? "subagent";
  const capability = request.capability ?? "readonly";
  const model = formatModelRef(request.model);
  const startedAt = Date.now();
  const dockRuns = args.dockRuns;
  const initialProgress = createInitialSubagentProgress({ role, capability, model, effort: request.thinkingLevel, maxTurns: request.maxTurns, startedAt });
  args.onUpdate?.({ content: [{ type: "text", text: `[${args.toolLabel}] Running @${role} [${capability}]...` }], details: initialProgress });

  const canPromote = Boolean(args.bgManager && (capability === "readonly" || capability === "readonly-shell"));
  let runPromise!: Promise<SubagentResult>;
  let fgHandle!: ReturnType<ForegroundSubagentTracker["start"]>;
  const bridge = createForegroundPromotionBridge({
    canPromote, bgManager: args.bgManager, scope, getRunPromise: () => runPromise, getFgHandle: () => fgHandle,
    request, skipped, resumedId, startedAt, runKey: args.runKey, dockRuns, ctx: args.ctx, pi: args.pi, historyStore: args.historyStore,
  });

  const initialDetail = resumedId ? `resuming #${resumedId}` : "starting";
  fgHandle = args.foregroundTracker.start({
    role, capability, prompt: request.prompt, model, effort: request.thinkingLevel,
    startedAt, maxTurns: initialProgress.maxTurns, detail: initialDetail,
    ...(args.stoppable ? { onStop: () => scope.abort() } : {}),
    ...(bridge.onPromote ? { onPromote: bridge.onPromote } : {}),
  });
  upsertDockRun(dockRuns, { id: args.runKey, dashboardRunId: fgHandle.id, role, model, detail: initialDetail, startedAt }, args.ctx);

  const callbacks = createForegroundCallbacks({
    toolLabel: args.toolLabel, role, capability, model, effort: request.thinkingLevel, maxTurns: initialProgress.maxTurns,
    startedAt, runKey: args.runKey, dockRuns, ctx: args.ctx, scope, fgHandle, getPromotedTarget: bridge.getTarget, onUpdate: args.onUpdate,
  });
  const runImpl = args.runSubagentImpl ?? runSubagent;
  const resolvePolicy = resolveEffectiveSubagentPolicy(canPromote, capability, request, args.ctx, args.env);
  runPromise = args.runtimeCache
    .get(request.agentDir)
    .catch(() => undefined)
    .then((modelRuntime) => runImpl({ ...request, ...(resolvePolicy ? { resolvePolicy } : {}), signal: scope.signal, modelRuntime, resumeMessages, resumeSessionId, ...callbacks }));

  // Close pre-queued steer race: only promote on an actual `streamingBehavior === "steer"` input
  // (never queued followUp messages), removing fgHandle from ForegroundSubagentTracker cleanly.
  maybePromotePreQueuedSteer(canPromote, args.ctx, args.foregroundTracker, fgHandle.id, args.consumePreQueuedSteer);

  let completedRunId: string | undefined;
  try {
    const raceOutcome = await awaitForegroundOrPromoted({ runPromise, canPromote, bridge });
    if (raceOutcome.kind === "promoted") {
      const info: PromotedForegroundInfo = { bgId: raceOutcome.bgId, role, capability: capability as "readonly" | "readonly-shell", model, effort: request.thinkingLevel };
      return { text: buildPromotedForegroundText(info), promoted: info };
    }
    const finalized = finalizeForegroundSubagentOutcome({ rawResult: raceOutcome.rawResult, isCurrent: scope.isCurrent(), toolLabel: args.toolLabel, skipped, historyStore: args.historyStore, prompt: request.prompt, cwd: args.ctx.cwd, resumedId, onWorkspaceMutated: args.onWorkspaceMutated, pi: args.pi });
    completedRunId = finalized.completedRunId;
    return { text: finalized.text, result: finalized.result, isError: finalized.isError, stale: finalized.stale };
  } finally {
    bridge.markSettled();
    if (!bridge.getTarget()) {
      cleanupUnpromotedForegroundRun({ scope, fgHandle, completedRunId, dockRuns, runKey: args.runKey, ctx: args.ctx });
    }
  }
}

export async function executeParallelReadonlySubagents(args: {
  tasks: ReadonlyArray<SingleTaskInput & { id?: string }>; maxConcurrency?: number;
  foregroundTracker: ForegroundSubagentTracker;
  historyStore: SubagentRunHistoryStore; signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext; env: NodeJS.ProcessEnv; pi: ExtensionAPI; runtimeCache: SessionModelRuntimeCache;
  lensHandle?: TeaLensRuntimeHandle;
}): Promise<{ text: string; result?: ParallelReadonlySubagentsResult; isError?: boolean }> {
  const scope = args.foregroundTracker.createScopedSignal(args.signal);
  const built = buildParallelTaskSpecs(args.tasks, args.ctx, args.env, scope.signal, args.lensHandle);
  if (!built.ok) { scope.dispose(); return { text: built.errorText, isError: true }; }
  const sharedRuntime = built.specs[0]
    ? await args.runtimeCache.get(built.specs[0].request.agentDir).catch(() => undefined)
    : undefined;
  const baseSpecs = sharedRuntime ? built.specs.map((s) => ({ ...s, request: { ...s.request, modelRuntime: sharedRuntime } })) : built.specs;
  const tracked = instrumentParallelSpecsForTracker(args.foregroundTracker, baseSpecs);
  const specs = tracked.specs;

  let savedRunIds: Array<string | undefined> | undefined;
  try {
    const rawResult = await runParallelReadonlySubagents({
      tasks: specs, maxConcurrency: args.maxConcurrency, signal: scope.signal,
      onProgress: (progress) => {
        if (!scope.isCurrent()) return;
        tracked.syncProgress(progress);
        args.onUpdate?.({ content: [{ type: "text", text: formatParallelSubagentProgress(progress) }], details: progress });
      },
    });
    const batchId = scope.isCurrent() ? args.historyStore.beginBatch() : undefined;
    const publicResults = rawResult.results.map((item, idx) => {
      if (!scope.isCurrent()) return { ...item, result: stripInternalSubagentResult(item.result) };
      const saved = persistRunHistory(args.historyStore, item.result, { prompt: specs[idx]?.request.prompt ?? "", cwd: args.ctx.cwd, ...(batchId ? { batchId } : {}) });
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
  }
}

function buildBackgroundLaunchToolResult(
  resolved: ResolvedSubagentInput,
  args: {
    ctx: ExtensionContext;
    pi: ExtensionAPI;
    env: NodeJS.ProcessEnv;
    historyStore: SubagentRunHistoryStore;
    runtimeCache: SessionModelRuntimeCache;
    bgManager: BackgroundSubagentManager;
    autoBackgrounded?: boolean;
  },
): { content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean } {
  if (resolved.resumedId) args.bgManager.markConsumedByRunId(resolved.resumedId);
  const launched = args.bgManager.launch({ ...resolved, ctx: args.ctx, pi: args.pi, env: args.env, historyStore: args.historyStore, runtimeCache: args.runtimeCache });
  if (!launched.ok) return { content: [{ type: "text", text: launched.errorText }], details: undefined, isError: true };
  const text = args.autoBackgrounded
    ? `[subagent] Auto-moved @${launched.role} [${launched.capability}] to background run ${launched.bgId} so subsequent queued read-only subagent call(s) in this turn can run concurrently. Results will arrive automatically when complete.`
    : `[subagent] Started background run ${launched.bgId} (@${launched.role} [${launched.capability}]). Continue working; results will arrive automatically when complete.`;
  return {
    content: [{ type: "text", text }],
    details: { status: "running_background", ...(args.autoBackgrounded ? { autoBackgrounded: true } : {}), ...launched },
  };
}

export async function executeSubagentToolCall(args: {
  toolCallId: string;
  params: SingleTaskInput;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  pi: ExtensionAPI;
  foregroundTracker: ForegroundSubagentTracker;
  historyStore: SubagentRunHistoryStore;
  runtimeCache: SessionModelRuntimeCache;
  bgManager: BackgroundSubagentManager;
  lensHandle?: TeaLensRuntimeHandle;
  consumePreQueuedSteer: (ctx: ExtensionContext) => boolean;
  shouldAutoBackground?: (toolCallId: string, params: SingleTaskInput, cwd: string) => boolean;
  runSubagentImpl?: typeof runSubagent;
}): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean }> {
  let preResolved: ResolvedSubagentInput | undefined;
  if (args.params.background === true) {
    const resolved = resolveConfiguredSubagentInput({
      task: args.params, mode: "configured", toolLabel: "subagent", historyStore: args.historyStore, signal: args.signal, ctx: args.ctx, env: args.env, lensHandle: args.lensHandle,
    });
    if (!resolved.ok) return { content: [{ type: "text", text: resolved.errorText }], details: undefined, isError: true };
    return buildBackgroundLaunchToolResult(resolved, args);
  }

  if (!args.signal?.aborted && args.shouldAutoBackground?.(args.toolCallId, args.params, args.ctx.cwd)) {
    const resolved = resolveConfiguredSubagentInput({
      task: args.params, mode: "configured", toolLabel: "subagent", historyStore: args.historyStore, signal: args.signal, ctx: args.ctx, env: args.env, lensHandle: args.lensHandle,
    });
    if (!resolved.ok) return { content: [{ type: "text", text: resolved.errorText }], details: undefined, isError: true };
    if (isReadonlySubagentCapability(resolved.request.capability)) {
      return buildBackgroundLaunchToolResult(resolved, { ...args, autoBackgrounded: true });
    }
    preResolved = resolved;
  }

  const outcome = await executeConfiguredSubagent({
    task: args.params, mode: "configured", toolLabel: "subagent", runKey: `sub:${args.toolCallId}`,
    foregroundTracker: args.foregroundTracker, historyStore: args.historyStore, signal: args.signal,
    onUpdate: args.onUpdate, ctx: args.ctx, env: args.env, pi: args.pi, runtimeCache: args.runtimeCache,
    lensHandle: args.lensHandle, bgManager: args.bgManager, runSubagentImpl: args.runSubagentImpl,
    onResumed: (runId) => args.bgManager.markConsumedByRunId(runId),
    consumePreQueuedSteer: args.consumePreQueuedSteer,
    preResolved,
  });
  if (outcome.promoted) {
    return {
      content: [{ type: "text", text: outcome.text }],
      details: { status: "running_background", ok: true, promotedFromForeground: true, ...outcome.promoted },
    };
  }
  return { content: [{ type: "text", text: outcome.text }], details: outcome.result, ...(outcome.isError ? { isError: true } : {}) };
}

export function publishManualResultCard(pi: ExtensionAPI, text: string, result: SubagentResult): boolean {
  if (typeof pi.sendMessage !== "function") return false;
  const safeDetails = stripInternalSubagentResult(result);
  try {
    pi.sendMessage({ customType: BG_SUBAGENT_RESULT_MESSAGE_TYPE, content: text, display: true, details: safeDetails }, { triggerTurn: false });
    return true;
  } catch {
    return false;
  }
}
