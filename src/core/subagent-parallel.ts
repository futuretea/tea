import { formatModelRef } from "./agent-cards.js";
import type { SubagentCapability } from "./config-schema.js";
import { truncateHeadTail } from "./guard/output-truncation.js";
import { redactHighConfidenceSecrets } from "./guard/secret-redact.js";
import { clipRedactedPreview } from "./guard/redacted-preview.js";
import { mergeSubagentUsages, sumSubagentUsageTokens } from "./subagent/activity-log.js";
import {
  DEFAULT_PARALLEL_MAX_RATE_LIMIT_RETRIES,
  DEFAULT_RATE_LIMIT_SCOPE,
  ParallelRateLimitController,
  ParallelTaskQueue,
  type ParallelWarmupClaim,
  ParallelWarmupGate,
  computeParallelCacheGroupKey,
  hasSharedParallelCacheGroup,
  isRateLimitErrorMessage,
  resolveParallelRateLimitScopeKey,
} from "./subagent/parallel-scheduler.js";
import { type SubagentArtifactRef, formatSubagentPartialBody } from "./subagent/run-history.js";
import {
  type SubagentActivityEvent,
  type SubagentRequest,
  type SubagentResult,
  type SubagentRunStatus,
  type SubagentUsageTotals,
  formatSubagentActivity,
  runSubagent,
} from "./subagent-policy.js";

export const DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY = 6;
export const HARD_MAX_PARALLEL_SUBAGENT_CONCURRENCY: number | undefined = undefined;
export const HARD_MAX_PARALLEL_SUBAGENT_TASKS: number | undefined = undefined;

export type ParallelReadonlyCapability = "readonly" | "readonly-shell";

export interface ParallelSubagentTaskSpec {
  id: string;
  request: SubagentRequest;
  skippedSkills?: Array<{ name: string; reason: string }>;
}

export type ParallelTaskLiveState = "queued" | "running" | SubagentRunStatus;

export interface ParallelTaskProgressItem {
  id: string;
  agent?: string;
  capability: ParallelReadonlyCapability;
  model?: string;
  effort?: string;
  state: ParallelTaskLiveState;
  lastActivity?: string;
  startedAt?: number;
  turnsUsed?: number;
  toolCalls?: number;
  totalTokens?: number;
  durationMs?: number;
  summaryPreview?: string;
}

export interface ParallelSubagentsProgress {
  total: number;
  queued: number;
  running: number;
  completed: number;
  failed: number;
  startedAt?: number;
  tasks: ParallelTaskProgressItem[];
}

export interface ParallelSubagentTaskOutcome {
  id: string;
  result: SubagentResult;
  skippedSkills: Array<{ name: string; reason: string }>;
}

export interface ParallelReadonlySubagentsRequest {
  tasks: ReadonlyArray<ParallelSubagentTaskSpec>;
  maxConcurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: ParallelSubagentsProgress) => void;
  /** Optional runner override for deterministic unit testing. */
  runner?: (req: SubagentRequest) => Promise<SubagentResult>;
  /** Optional cache-warmup & AIMD rate-limit tuning (mainly for tests). */
  warmupTimeoutMs?: number;
  staggerMs?: number;
  retryBaseDelayMs?: number;
  maxRateLimitRetries?: number;
  now?: () => number;
}

export interface ParallelReadonlySubagentsResult {
  total: number;
  completed: number;
  failed: number;
  maxConcurrency: number;
  durationMs: number;
  mutated: boolean;
  usage?: SubagentUsageTotals;
  results: ParallelSubagentTaskOutcome[];
}

export function clampParallelReadonlyCapability(capability: SubagentCapability | undefined): ParallelReadonlyCapability {
  return capability === "readonly-shell" || capability === "shell" || capability === "write"
    ? "readonly-shell"
    : "readonly";
}

export function resolveParallelConcurrency(requested?: number): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return DEFAULT_PARALLEL_SUBAGENT_CONCURRENCY;
  }
  return Math.max(1, Math.floor(requested));
}

function makeAbortedResult(task: ParallelSubagentTaskSpec, capability: ParallelReadonlyCapability): SubagentResult {
  return {
    status: "aborted",
    summary: "",
    turnsUsed: 0,
    durationMs: 0,
    toolsAllowed: capability === "readonly-shell" ? ["read", "grep", "find", "ls", "bash"] : ["read", "grep", "find", "ls"],
    capability,
    agent: task.request.agentName,
    model: formatModelRef(task.request.model),
    effort: task.request.thinkingLevel,
    effortPolicy: task.request.effortPolicy,
    loadedSkills: (task.request.grantedSkills ?? []).map((s) => ({ name: s.name, filePath: s.filePath })),
    mutated: false,
  };
}

function buildProgressSnapshot(items: readonly ParallelTaskProgressItem[], startedAt: number): ParallelSubagentsProgress {
  let queued = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  for (const item of items) {
    if (item.state === "queued") queued += 1;
    else if (item.state === "running") running += 1;
    else if (item.state === "completed") completed += 1;
    else failed += 1;
  }
  return {
    total: items.length,
    queued,
    running,
    completed,
    failed,
    startedAt,
    tasks: items.map((item) => ({ ...item })),
  };
}

function applyParallelTaskActivity(liveItem: ParallelTaskProgressItem, event: SubagentActivityEvent): void {
  if (event.kind === "tool_call" || event.kind === "tool_blocked") {
    liveItem.toolCalls = (liveItem.toolCalls ?? 0) + 1;
  }
  if (event.usage) {
    liveItem.totalTokens = sumSubagentUsageTokens(event.usage);
  }
  if (event.kind !== "usage_update") {
    liveItem.lastActivity = formatSubagentActivity(event);
  }
}

function applyParallelTaskOutcome(liveItem: ParallelTaskProgressItem, result: SubagentResult): void {
  liveItem.state = result.status;
  liveItem.turnsUsed = result.turnsUsed;
  liveItem.toolCalls = result.toolCalls ?? liveItem.toolCalls ?? 0;
  liveItem.totalTokens = sumSubagentUsageTokens(result.usage) || liveItem.totalTokens || 0;
  liveItem.durationMs = result.durationMs;
  liveItem.summaryPreview = clipRedactedPreview(result.error ? `Error: ${result.error}` : result.summary || "", 120) || undefined;
}

function forwardTaskActivity(observer: ((event: SubagentActivityEvent) => void) | undefined, event: SubagentActivityEvent): void {
  if (!observer) return;
  try {
    observer(event);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[tea] parallel subagent activity observer error: ${msg}\n`);
  }
}

async function executeParallelTaskItem(args: {
  task: ParallelSubagentTaskSpec;
  capability: ParallelReadonlyCapability;
  liveItem: ParallelTaskProgressItem;
  signal: AbortSignal | undefined;
  executeSubagent: (req: SubagentRequest) => Promise<SubagentResult>;
  emitProgress: () => void;
  onWarmupActivity?: () => void;
}): Promise<ParallelSubagentTaskOutcome> {
  if (args.signal?.aborted) {
    const aborted = makeAbortedResult(args.task, args.capability);
    applyParallelTaskOutcome(args.liveItem, aborted);
    args.emitProgress();
    return { id: args.task.id, result: aborted, skippedSkills: args.task.skippedSkills ?? [] };
  }

  args.liveItem.state = "running";
  args.liveItem.startedAt = Date.now();
  args.liveItem.toolCalls = 0;
  args.liveItem.totalTokens = 0;
  args.emitProgress();

  let result: SubagentResult;
  try {
    result = await args.executeSubagent({
      ...args.task.request,
      capability: args.capability,
      readonlyModeEnabled: true,
      extraTools: undefined,
      onPostEditToolResult: undefined,
      signal: args.signal ?? args.task.request.signal,
      onActivity: (event: SubagentActivityEvent) => {
        if (
          args.onWarmupActivity &&
          (event.kind === "text_delta" ||
            event.kind === "tool_call" ||
            event.kind === "tool_blocked" ||
            event.kind === "usage_update")
        ) {
          args.onWarmupActivity();
        }
        applyParallelTaskActivity(args.liveItem, event);
        args.emitProgress();
        forwardTaskActivity(args.task.request.onActivity, event);
      },
    });
  } catch (err) {
    result = {
      ...makeAbortedResult(args.task, args.capability),
      status: "error",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return { id: args.task.id, result, skippedSkills: args.task.skippedSkills ?? [] };
}

interface ParallelWorkerContext {
  readonly input: ParallelReadonlySubagentsRequest;
  readonly clampedCapabilities: readonly ParallelReadonlyCapability[];
  readonly groupKeys: ReadonlyArray<string | undefined>;
  readonly scopeKeys: readonly string[];
  readonly now: () => number;
  readonly liveItems: readonly ParallelTaskProgressItem[];
  readonly orderedOutcomes: Array<ParallelSubagentTaskOutcome | undefined>;
  readonly executeSubagent: (req: SubagentRequest) => Promise<SubagentResult>;
  readonly emitProgress: () => void;
  readonly warmupGate: ParallelWarmupGate;
  readonly rateLimiter: ParallelRateLimitController;
  readonly queue: ParallelTaskQueue;
  readonly retryCounts: number[];
  readonly staggerCompleted: boolean[];
  readonly accumulatedUsage: Array<SubagentUsageTotals | undefined>;
  readonly accumulatedMutated: boolean[];
  readonly maxRateLimitRetries: number;
}

function recordAbortedSlot(wctx: ParallelWorkerContext, idx: number): void {
  const task = wctx.input.tasks[idx];
  const liveItem = wctx.liveItems[idx];
  if (!task || !liveItem || wctx.orderedOutcomes[idx]) return;
  const baseAborted = makeAbortedResult(task, wctx.clampedCapabilities[idx] ?? "readonly");
  const priorUsage = wctx.accumulatedUsage[idx];
  const aborted: SubagentResult = {
    ...baseAborted,
    mutated: Boolean(wctx.accumulatedMutated[idx] || baseAborted.mutated),
    ...(priorUsage ? { usage: priorUsage } : {}),
  };
  applyParallelTaskOutcome(liveItem, aborted);
  wctx.orderedOutcomes[idx] = { id: task.id, result: aborted, skippedSkills: task.skippedSkills ?? [] };
}

function settleParallelSlotOutcome(
  wctx: ParallelWorkerContext,
  idx: number,
  scopeKey: string,
  liveItem: ParallelTaskProgressItem,
  outcome: ParallelSubagentTaskOutcome,
): void {
  const mergedUsage = mergeSubagentUsages([wctx.accumulatedUsage[idx], outcome.result.usage]);
  const mergedMutated = Boolean(wctx.accumulatedMutated[idx] || outcome.result.mutated);
  wctx.accumulatedUsage[idx] = mergedUsage;
  wctx.accumulatedMutated[idx] = mergedMutated;

  const isRateLimited = outcome.result.status === "error" && isRateLimitErrorMessage(outcome.result.error);
  if (isRateLimited) wctx.rateLimiter.recordRateLimit(outcome.result.error, scopeKey);
  if (!wctx.input.signal?.aborted && isRateLimited && (wctx.retryCounts[idx] ?? 0) < wctx.maxRateLimitRetries) {
    wctx.retryCounts[idx] = (wctx.retryCounts[idx] ?? 0) + 1;
    liveItem.state = "queued";
    liveItem.lastActivity = "rate limited — retrying…";
    wctx.emitProgress();
    wctx.queue.requeue(idx);
    return;
  }
  const finalResult: SubagentResult = {
    ...outcome.result,
    mutated: mergedMutated,
    ...(mergedUsage ? { usage: mergedUsage } : {}),
  };
  applyParallelTaskOutcome(liveItem, finalResult);
  wctx.emitProgress();
  wctx.orderedOutcomes[idx] = { ...outcome, result: finalResult };
  if (finalResult.status === "completed") wctx.rateLimiter.recordCleanCompletion(scopeKey);
  wctx.queue.completeOne();
}

function abortScheduledSlot(wctx: ParallelWorkerContext, idx: number): void {
  recordAbortedSlot(wctx, idx);
  wctx.emitProgress();
  wctx.queue.completeOne();
}

async function processScheduledTaskSlot(
  wctx: ParallelWorkerContext,
  idx: number,
  claim: ParallelWarmupClaim,
  preAcquired: boolean,
): Promise<void> {
  const scopeKey = wctx.scopeKeys[idx] ?? DEFAULT_RATE_LIMIT_SCOPE;
  let slotAcquired = preAcquired;
  let leaderSettled = false;
  const settleLeader = (warmed: boolean): void => {
    if (leaderSettled || claim.kind !== "lead") return;
    leaderSettled = true;
    wctx.warmupGate.settleLeader(claim.groupKey, claim.token, warmed);
  };
  try {
    const task = wctx.input.tasks[idx];
    const liveItem = wctx.liveItems[idx];
    if (!task || !liveItem) { wctx.queue.completeOne(); return; }
    if (!slotAcquired) {
      await wctx.warmupGate.waitForStagger(claim, wctx.input.signal, wctx.queue.donePromise);
      wctx.staggerCompleted[idx] = true;
      if (wctx.input.signal?.aborted) { abortScheduledSlot(wctx, idx); return; }
      slotAcquired = wctx.rateLimiter.tryAcquire(scopeKey);
      if (!slotAcquired) { wctx.queue.requeue(idx); return; }
    }
    if (wctx.input.signal?.aborted) { abortScheduledSlot(wctx, idx); return; }
    if (claim.kind === "lead") wctx.warmupGate.startLeaderTimer(claim.groupKey, claim.token);
    const outcome = await executeParallelTaskItem({
      task, capability: wctx.clampedCapabilities[idx] ?? "readonly", liveItem,
      signal: wctx.input.signal, executeSubagent: wctx.executeSubagent, emitProgress: wctx.emitProgress,
      ...(claim.kind === "lead" ? { onWarmupActivity: () => settleLeader(true) } : {}),
    });
    settleParallelSlotOutcome(wctx, idx, scopeKey, liveItem, outcome);
    if (claim.kind === "lead") settleLeader(outcome.result.status === "completed");
  } finally {
    if (slotAcquired) wctx.rateLimiter.release(scopeKey);
    settleLeader(false);
  }
}

async function runScheduledParallelWorker(wctx: ParallelWorkerContext): Promise<void> {
  for (;;) {
    const picked = await wctx.queue.next(
      wctx.input.signal,
      (idx, scanNowMs) => {
        const nowMs = scanNowMs ?? wctx.now();
        const scopeKey = wctx.scopeKeys[idx] ?? DEFAULT_RATE_LIMIT_SCOPE;
        if (!wctx.rateLimiter.canAcquireNow(scopeKey, nowMs)) return undefined;
        const claim = wctx.warmupGate.tryClaim(
          wctx.groupKeys[idx],
          (wctx.retryCounts[idx] ?? 0) > 0 || Boolean(wctx.staggerCompleted[idx]),
        );
        if (!claim) return undefined;
        const needsStagger = claim.kind === "follow" && claim.staggerUntilMs !== undefined && claim.staggerUntilMs > nowMs;
        if (needsStagger) return { claim, preAcquired: false };
        if (!wctx.rateLimiter.tryAcquire(scopeKey, nowMs)) {
          if (claim.kind === "lead") wctx.warmupGate.settleLeader(claim.groupKey, claim.token, false);
          return undefined;
        }
        return { claim, preAcquired: true };
      },
      (pending, scanNowMs) =>
        wctx.rateLimiter.getNextCooldownDelayMs(pending.map((idx) => wctx.scopeKeys[idx] ?? DEFAULT_RATE_LIMIT_SCOPE), scanNowMs),
    );
    if (!picked) break;
    await processScheduledTaskSlot(wctx, picked.idx, picked.claim.claim, picked.claim.preAcquired);
  }
}

function createParallelWorkerContext(
  input: ParallelReadonlySubagentsRequest,
  maxConcurrency: number,
  start: number,
): ParallelWorkerContext {
  const now = input.now ?? Date.now;
  const clampedCapabilities = input.tasks.map((t) => clampParallelReadonlyCapability(t.request.capability));
  const groupKeys = input.tasks.map((t, idx) =>
    computeParallelCacheGroupKey(t.request, clampedCapabilities[idx] ?? "readonly"),
  );
  const scopeKeys = input.tasks.map((t) => resolveParallelRateLimitScopeKey(t.request));
  const liveItems: ParallelTaskProgressItem[] = input.tasks.map((task, idx) => ({
    id: task.id,
    agent: task.request.agentName,
    capability: clampedCapabilities[idx] ?? "readonly",
    model: formatModelRef(task.request.model),
    effort: task.request.thinkingLevel,
    state: "queued",
  }));
  const emitProgress = () => {
    if (!input.onProgress) return;
    try {
      input.onProgress(buildProgressSnapshot(liveItems, start));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[tea] parallel subagent progress observer error: ${msg}\n`);
    }
  };
  const queue = new ParallelTaskQueue(input.tasks.length, now);
  const warmupGate = new ParallelWarmupGate({
    enabled: maxConcurrency >= 2 && hasSharedParallelCacheGroup(groupKeys),
    groupKeys,
    maxConcurrency,
    warmupTimeoutMs: input.warmupTimeoutMs,
    staggerMs: input.staggerMs,
    now,
    onStateChange: () => queue.wake(),
  });
  return {
    input, clampedCapabilities, groupKeys, scopeKeys, now, liveItems,
    orderedOutcomes: new Array(input.tasks.length),
    executeSubagent: input.runner ?? runSubagent,
    emitProgress, warmupGate,
    rateLimiter: new ParallelRateLimitController({ maxConcurrency, retryBaseDelayMs: input.retryBaseDelayMs, now, onStateChange: () => queue.wake() }),
    queue,
    retryCounts: new Array<number>(input.tasks.length).fill(0),
    staggerCompleted: new Array<boolean>(input.tasks.length).fill(false),
    accumulatedUsage: new Array<SubagentUsageTotals | undefined>(input.tasks.length).fill(undefined),
    accumulatedMutated: new Array<boolean>(input.tasks.length).fill(false),
    maxRateLimitRetries: Math.max(0, Math.floor(input.maxRateLimitRetries ?? DEFAULT_PARALLEL_MAX_RATE_LIMIT_RETRIES)),
  };
}

export async function runParallelReadonlySubagents(
  input: ParallelReadonlySubagentsRequest,
): Promise<ParallelReadonlySubagentsResult> {
  const start = Date.now();
  if (input.tasks.length === 0) {
    throw new Error("parallel_readonly_subagents requires at least 1 task.");
  }

  const maxConcurrency = resolveParallelConcurrency(input.maxConcurrency);
  const wctx = createParallelWorkerContext(input, maxConcurrency, start);
  wctx.emitProgress();

  const workerCount = Math.min(maxConcurrency, input.tasks.length);
  try {
    await Promise.all(Array.from({ length: workerCount }, () => runScheduledParallelWorker(wctx)));
  } finally {
    wctx.warmupGate.dispose();
  }
  for (const idx of wctx.queue.drainRemaining()) recordAbortedSlot(wctx, idx);
  wctx.emitProgress();

  const results = wctx.orderedOutcomes.filter((item): item is ParallelSubagentTaskOutcome => item !== undefined);
  const completed = results.filter((item) => item.result.status === "completed").length;

  return {
    total: results.length,
    completed,
    failed: results.length - completed,
    maxConcurrency,
    durationMs: Date.now() - start,
    mutated: results.some((item) => item.result.mutated),
    usage: mergeSubagentUsages(results.map((item) => item.result.usage)),
    results,
  };
}

export function formatParallelSubagentProgress(progress: ParallelSubagentsProgress): string {
  const header = `[parallel_readonly_subagents] ${progress.completed}/${progress.total} completed (${progress.running} running, ${progress.queued} queued, ${progress.failed} failed)`;
  const lines = progress.tasks.map((task) => {
    const role = task.agent ? `@${task.agent}` : "default";
    if (task.state === "running" && task.lastActivity) {
      return `- [${task.id}] ${role} [${task.capability}]: running — ${task.lastActivity}`;
    }
    const meta = task.durationMs !== undefined ? ` (${task.turnsUsed ?? 0} turns, ${task.durationMs}ms)` : "";
    return `- [${task.id}] ${role} [${task.capability}]: ${task.state}${meta}`;
  });
  return `${header}\n${lines.join("\n")}`;
}

const MAX_PARALLEL_SUBAGENT_SUMMARY_CHARS = 6_000;

export function prepareParallelSubagentBody(result: SubagentResult): {
  readonly body: string;
  readonly spillArtifact?: SubagentArtifactRef;
} {
  const redactedSummary = result.summary ? redactHighConfidenceSecrets(result.summary).text : "";
  const redactedError = result.error ? redactHighConfidenceSecrets(result.error).text : undefined;
  const truncated = redactedSummary
    ? truncateHeadTail(redactedSummary, { maxChars: MAX_PARALLEL_SUBAGENT_SUMMARY_CHARS, spillPrefix: "tea-subagent" })
    : undefined;
  const body =
    formatSubagentPartialBody(result.status, truncated?.text ?? "", redactedError, {
      turnsUsed: result.turnsUsed,
      toolCalls: result.toolCalls,
      steps: result.steps,
      lastStopReason: result.lastStopReason,
      mutated: result.mutated,
    }) || "(no summary returned)";
  return {
    body,
    ...(truncated?.fullOutputPath ? { spillArtifact: { kind: "spill" as const, path: truncated.fullOutputPath, label: "spilled output" } } : {}),
  };
}

export function formatParallelSubagentOutput(
  res: ParallelReadonlySubagentsResult,
  preformattedBodies?: ReadonlyArray<string>,
): string {
  const header = `[parallel_readonly_subagents] total=${res.total} completed=${res.completed} failed=${res.failed} concurrency=${res.maxConcurrency} durationMs=${res.durationMs}`;
  const blocks = res.results.map(({ id, result, skippedSkills }, idx) => {
    const meta = [
      `## [${id}]`,
      result.runId ? `runId=${result.runId}` : undefined,
      result.agent ? `agent=${result.agent}` : undefined,
      `capability=${result.capability}`,
      result.model ? `model=${result.model}` : undefined,
      result.effort ? `effort=${result.effort}` : undefined,
      `status=${result.status}`,
      `turns=${result.turnsUsed}`,
      `durationMs=${result.durationMs}`,
      result.loadedSkills.length > 0 ? `skills=${result.loadedSkills.map((s) => s.name).join(",")}` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    const warnings =
      skippedSkills.length > 0
        ? `\nSkipped skills: ${skippedSkills.map((s) => `${s.name} (${s.reason})`).join(", ")}`
        : "";
    const body = preformattedBodies?.[idx] ?? prepareParallelSubagentBody(result).body;
    return `${meta}${warnings}\n\n${body}`;
  });
  return `${header}\n\n${blocks.join("\n\n---\n\n")}`;
}
