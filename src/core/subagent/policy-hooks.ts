import { randomUUID } from "node:crypto";
import type {
  AgentSession,
  ExtensionAPI,
  ModelRuntime,
  Skill,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type GrantedSkillContent, formatModelRef } from "../agent-cards.js";
import type { GuardrailsConfig, SubagentCapability, SubagentEffort } from "../config-schema.js";
import { sanitizeOutboundContextEvent } from "../guard/context/message-sanitizer.js";
import type { PlanModeGuardState } from "../guard/plan-guard.js";
import {
  type AssistantDeltaEventLike,
  RepeatedIdenticalToolCallGuard,
  StreamDegenerateLoopGuard,
  isWatchdogDeltaEvent,
} from "../guard/stream-loop-guard.js";
import { applyDefaultBashTimeout } from "../guardrails.js";
import {
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  createEmptySubagentUsage,
  extractSanitizedStreamTail,
  summarizeSubagentToolInput,
} from "./activity-log.js";
import { extractPartialAssistantText, resolveSubagentSegmentOutcome } from "./run-history.js";
import { registerSubagentCompactionGuard } from "./subagent-compaction.js";
import {
  type SubagentGlobalRule,
  createSubagentLazyContextHook,
  formatSubagentGlobalRulesSection,
} from "./subagent-context.js";
import {
  type SubagentLiveController,
  type SubagentLivePolicy,
  clearCommittedPartialText,
  createSubagentBudgetNoticeHook,
  evaluateSubagentToolBlock,
  handleSubagentTurnEnd,
  isTurnBudgetReached,
  recordSubagentMutation,
} from "./subagent-isolation.js";

export type SubagentEffortPolicy =
  | "session_override"
  | "profile_override"
  | "config_default"
  | "inherit_parent"
  | "default";

export type SubagentRunStatus = "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error";

export interface SubagentSessionInspection {
  activeTools: string[];
  loadedSkills: number;
  loadedContextFiles: number;
  appendSystemPromptCount: number;
  model?: string;
  thinkingLevel?: string;
}

export interface SubagentRequest {
  prompt: string;
  cwd: string;
  agentDir: string;
  capability?: SubagentCapability;
  agentName?: string;
  rolePrompt?: string;
  grantedSkills?: ReadonlyArray<GrantedSkillContent>;
  /** Lightweight always-tier skill catalog surfaced to the subagent via DefaultResourceLoader skillsOverride. */
  catalogSkills?: ReadonlyArray<Skill>;
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
  planMode?: PlanModeGuardState;
  activeWorkflowRunPaths?: readonly string[];
  /** Optional dynamic policy callback re-evaluated on every tool call (used by long-lived background subagents). */
  resolvePolicy?: () => SubagentLivePolicy;
  maxTurns?: number;
  timeoutMs?: number;
  /** Optional soft-deadline ratio in (0, 1) to steer wrap-up before hard timeout (default 0.6; 0 disables). */
  softTimeoutRatio?: number;
  signal?: AbortSignal;
  model?: unknown;
  /** Optional policy-scoped virtual route target registered via extraExtensionFactories inside the child session. */
  virtualModelTarget?: { readonly provider: string; readonly id: string; readonly displayRef?: string };
  /** Optional extra child-session extension factories (e.g. Tea smart-route registration from router/index.ts). */
  extraExtensionFactories?: ReadonlyArray<(pi: ExtensionAPI) => void>;
  thinkingLevel?: SubagentEffort;
  effortPolicy?: SubagentEffortPolicy;
  modelRuntime?: ModelRuntime;
  /** Optional extra read-only tools (such as web_search/web_fetch/read-only lens) injected when active in parent. */
  extraReadonlyTools?: ReadonlyArray<ToolDefinition<any, any, any>>;
  /** Optional capability-scoped extra tools (such as write-capable lens) injected when active in parent. */
  extraTools?: ReadonlyArray<ToolDefinition<any, any, any>>;
  /** Optional async post-edit diagnostics hook (e.g. silent tea-lens delta check for write subagents). */
  onPostEditToolResult?: (args: {
    readonly toolName: "edit" | "write";
    readonly input: unknown;
    readonly cwd: string;
    readonly sessionId: string;
    readonly signal?: AbortSignal;
  }) => Promise<string | null>;
  /** Optional deterministic stream function override for offline tests. */
  streamFn?: (...args: any[]) => unknown;
  onSessionCreated?: (info: SubagentSessionInspection) => void;
  onLiveController?: (controller: SubagentLiveController | null) => void;
  onActivity?: (event: SubagentActivityEvent) => void;
  onDispose?: () => void;
  /** Trusted Layer 2-3 user global rules injected first in appendSections for cross-subagent prompt-cache reuse. */
  globalRules?: ReadonlyArray<SubagentGlobalRule>;
  /** Canonical paths of workspace AGENTS/REVIEW/CONTRACT files already disclosed in prior resumed segments. */
  initialDisclosedContextPaths?: readonly string[];
  /** Prior conversation messages seeded into a fresh in-memory session for same-session resume. */
  resumeMessages?: ReadonlyArray<unknown>;
  /** Prior subagent sessionId reused on resume to preserve provider prompt-cache routing affinity. */
  resumeSessionId?: string;
}

export interface SubagentResult {
  status: SubagentRunStatus;
  /** Internal child sessionId captured in memory for resume affinity (stripped from persisted tool details). */
  sessionId?: string;
  summary: string;
  turnsUsed: number;
  durationMs: number;
  toolsAllowed: readonly string[];
  capability: SubagentCapability;
  agent?: string;
  model?: string;
  effort?: string;
  effortPolicy?: SubagentEffortPolicy;
  loadedSkills: Array<{ name: string; filePath: string }>;
  mutated: boolean;
  lastStopReason?: string;
  toolCalls?: number;
  usage?: SubagentUsageTotals;
  steps?: SubagentStepRecord[];
  runId?: string;
  resumedFrom?: string;
  /** Internal in-memory resume snapshots (stripped from persisted tool details alongside messages/sessionId). */
  globalRules?: ReadonlyArray<SubagentGlobalRule>;
  disclosedContextPaths?: string[];
  messages?: ReadonlyArray<unknown>;
  error?: string;
}

export interface SubagentRunTracker {
  turnsUsed: number;
  turnBudgetExceeded: boolean;
  timedOut: boolean;
  abortedByParent: boolean;
  mutated: boolean;
  softDeadlineReached: boolean;
  softDeadlineSteerEmitted: boolean;
  hardDeadlineAtMs: number;
  loopTripError?: string;
  lastPartialAssistantText?: string;
  lastAssistantStopReason?: string;
  getDisclosedContextPaths?: (survivingMessages?: ReadonlyArray<unknown>) => string[];
  activityLog: SubagentActivityLog;
}

export function createInitialSubagentTracker(hardDeadlineAtMs: number): SubagentRunTracker {
  return {
    turnsUsed: 0,
    turnBudgetExceeded: false,
    timedOut: false,
    abortedByParent: false,
    mutated: false,
    softDeadlineReached: false,
    softDeadlineSteerEmitted: false,
    hardDeadlineAtMs,
    activityLog: new SubagentActivityLog(),
  };
}

function buildRuntimePolicyHeader(
  request: SubagentRequest,
  capability: SubagentCapability,
  tools: readonly string[],
): string | null {
  const hasSkills = (request.grantedSkills?.length ?? 0) > 0;
  if (!request.agentName && !request.rolePrompt && !hasSkills && capability === "readonly" && !request.thinkingLevel) {
    return null;
  }
  const modelLabel = formatModelRef(request.model);
  const fields = [
    `Role: ${request.agentName ?? "default"}`,
    `Capability: ${capability}`,
    modelLabel ? `Model: ${modelLabel}` : undefined,
    request.thinkingLevel ? `Effort: ${request.thinkingLevel} (${request.effortPolicy ?? "default"})` : undefined,
    `Allowed tools: ${tools.join(", ")}`,
    "Non-nested.",
  ].filter(Boolean);
  return `# Subagent Runtime Policy\n${fields.join(" | ")}`;
}

export function buildAppendSections(
  request: SubagentRequest,
  capability: SubagentCapability,
  tools: readonly string[],
): string[] {
  const sections: string[] = [];
  const globalRulesSection = formatSubagentGlobalRulesSection(request.globalRules);
  if (globalRulesSection) sections.push(globalRulesSection);
  const header = buildRuntimePolicyHeader(request, capability, tools);
  if (header) sections.push(header);
  const roleBody = request.rolePrompt?.trim();
  if (roleBody) {
    sections.push(`# Subagent Role Instructions (${request.agentName ?? "custom"})\n\n${roleBody}`);
  }
  for (const skill of request.grantedSkills ?? []) {
    sections.push(`# Granted Skill: ${skill.name} (${skill.filePath})\n\n${skill.content}`);
  }
  return sections;
}

export function emitActivitySafe(request: SubagentRequest, event: SubagentActivityEvent): void {
  if (!request.onActivity) return;
  try {
    request.onActivity(event);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[tea] subagent activity observer error: ${msg}\n`);
  }
}

const STREAM_PREVIEW_THROTTLE_MS = 150;

function createThrottledPreviewEmitter(
  request: SubagentRequest,
  currentTurn: () => number,
  maxTurns: number | undefined,
  tracker: SubagentRunTracker,
): (event: unknown) => void {
  let lastPreviewAt = 0;
  let lastKey = "";
  return (event) => {
    const partial = extractPartialAssistantText((event as { message?: unknown }).message);
    if (partial) tracker.lastPartialAssistantText = partial;
    const now = Date.now();
    if (now - lastPreviewAt < STREAM_PREVIEW_THROTTLE_MS) return;
    const { preview, streamLines } = extractSanitizedStreamTail((event as { message?: unknown }).message);
    if (!preview && (!streamLines || streamLines.length === 0)) return;
    const key = `${preview ?? ""}\0${streamLines?.length ?? 0}\0${streamLines?.at(-1) ?? ""}`;
    if (key === lastKey) return;
    lastPreviewAt = now;
    lastKey = key;
    emitActivitySafe(request, { kind: "text_delta", turn: currentTurn(), maxTurns, preview, streamLines });
  };
}

function createSubagentLoopHooks(
  request: SubagentRequest,
  effectiveGuardrails: GuardrailsConfig,
  tracker: SubagentRunTracker,
  triggerAbort: () => void,
) {
  const streamLoopGuard = new StreamDegenerateLoopGuard();
  const repeatedCallGuard = new RepeatedIdenticalToolCallGuard();
  const resolveGuardrails = () => request.resolvePolicy?.().guardrails ?? effectiveGuardrails;
  let streamEnabled = resolveGuardrails().streamLoopGuard !== false;
  return {
    resetMessage: () => {
      streamLoopGuard.resetMessage();
      streamEnabled = resolveGuardrails().streamLoopGuard !== false;
    },
    onUpdate: (event: unknown): boolean => {
      const deltaEvent = (event as { assistantMessageEvent?: AssistantDeltaEventLike }).assistantMessageEvent;
      if (!streamEnabled || !isWatchdogDeltaEvent(deltaEvent)) return false;
      const trip = streamLoopGuard.observeDelta(deltaEvent);
      if (!trip) return false;
      tracker.loopTripError = trip.message;
      triggerAbort();
      return true;
    },
    onToolResult: (event: { toolName: string; input?: unknown; isError?: boolean; content?: unknown; parentToolCallId?: unknown }): { readonly aborted: boolean; readonly nudgeText?: string } => {
      if (resolveGuardrails().streamLoopGuard === false || event.parentToolCallId) return { aborted: false };
      const verdict = repeatedCallGuard.observeProgressive({
        toolName: event.toolName,
        input: event.input,
        isError: Boolean(event.isError),
        output: event.content,
      });
      if (verdict.kind === "abort") {
        tracker.loopTripError = verdict.message;
        triggerAbort();
        return { aborted: true };
      }
      if (verdict.kind === "nudge") return { aborted: false, nudgeText: verdict.text };
      return { aborted: false };
    },
  };
}

function registerSubagentMessageHooks(
  pi: ExtensionAPI,
  request: SubagentRequest,
  tracker: SubagentRunTracker,
  maxTurns: number | undefined,
  currentTurn: () => number,
  loopHooks: ReturnType<typeof createSubagentLoopHooks>,
  onMessageUpdate: (event: unknown) => void,
): void {
  pi.on("message_start", (event) => {
    loopHooks.resetMessage();
    if ((event.message as { role?: unknown } | undefined)?.role === "assistant") tracker.lastPartialAssistantText = undefined;
  });
  pi.on("message_update", (event) => {
    if (!loopHooks.onUpdate(event)) onMessageUpdate(event);
  });
  pi.on("message_end", (event) => {
    const msg = event.message as { role?: unknown; stopReason?: unknown } | undefined;
    if (msg?.role === "assistant" && typeof msg.stopReason === "string" && msg.stopReason.trim()) {
      tracker.lastAssistantStopReason = msg.stopReason.trim();
    }
    clearCommittedPartialText(tracker, event.message);
    if (tracker.activityLog.addMessageUsage(event.message)) {
      emitActivitySafe(request, { kind: "usage_update", turn: currentTurn(), maxTurns, usage: tracker.activityLog.getUsage() });
    }
  });
}

function combineChildAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  return a.aborted ? a : b;
}

function resolveChildSessionId(ctx: unknown, fallback: string): string {
  const sm = (ctx as { sessionManager?: { getSessionId?: () => string | undefined } } | undefined)?.sessionManager;
  const raw = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  return raw && raw.trim() ? raw.trim() : fallback;
}

function applySubagentToolResultPostProcessing(
  event: { toolName: string; input?: unknown; isError?: boolean; content: unknown; structuredContent?: unknown; parentToolCallId?: unknown },
  loopHooks: ReturnType<typeof createSubagentLoopHooks>,
  budgetNotice: ReturnType<typeof createSubagentBudgetNoticeHook>,
  turnsUsed: number,
  postEditNotice?: string | null,
  lazyContextNotice?: string | null,
) {
  const extraParts: Array<{ type: "text"; text: string }> = [];
  if (lazyContextNotice) extraParts.push({ type: "text", text: lazyContextNotice });
  if (postEditNotice) extraParts.push({ type: "text", text: postEditNotice });
  const baseWithPostEdit =
    extraParts.length > 0 ? [...(Array.isArray(event.content) ? event.content : []), ...extraParts] : event.content;
  const loopVerdict = loopHooks.onToolResult({ ...event, content: baseWithPostEdit });
  if (loopVerdict.aborted) return undefined;
  const baseContent = loopVerdict.nudgeText
    ? [...(Array.isArray(baseWithPostEdit) ? baseWithPostEdit : []), { type: "text" as const, text: loopVerdict.nudgeText }]
    : baseWithPostEdit;
  const budgeted = budgetNotice.maybeAppendNotice(baseContent, turnsUsed);
  const structured = event.structuredContent;
  if (budgeted) {
    return structured !== undefined
      ? ({ ...budgeted, structuredContent: structured } as ReturnType<typeof budgetNotice.maybeAppendNotice>)
      : budgeted;
  }
  if (!loopVerdict.nudgeText && extraParts.length === 0) return undefined;
  return structured !== undefined
    ? ({ content: baseContent, structuredContent: structured } as ReturnType<typeof budgetNotice.maybeAppendNotice>)
    : ({ content: baseContent } as ReturnType<typeof budgetNotice.maybeAppendNotice>);
}

function runSubagentToolResultPostHooks(
  event: { toolName: string; input?: unknown; isError?: boolean; content: unknown; structuredContent?: unknown; parentToolCallId?: unknown },
  ctx: { signal?: AbortSignal; sessionManager?: { getSessionId?: () => string | undefined } } | undefined,
  request: SubagentRequest,
  capability: SubagentCapability,
  fallbackSessionId: string,
  loopHooks: ReturnType<typeof createSubagentLoopHooks>,
  budgetNotice: ReturnType<typeof createSubagentBudgetNoticeHook>,
  turnsUsed: number,
  lazyContextNotice: string | null,
) {
  const isError = Boolean(event.isError);
  const postEditHook = capability === "write" ? request.onPostEditToolResult : undefined;
  const signal = combineChildAbortSignals(request.signal, ctx?.signal);
  if (isError || (event.toolName !== "edit" && event.toolName !== "write") || !postEditHook || signal?.aborted) {
    return applySubagentToolResultPostProcessing(event, loopHooks, budgetNotice, turnsUsed, undefined, lazyContextNotice);
  }
  const sessionId = resolveChildSessionId(ctx, fallbackSessionId);
  const toolName = event.toolName;
  return Promise.resolve()
    .then(() => postEditHook({ toolName, input: event.input, cwd: request.cwd, sessionId, signal }))
    .catch(() => null)
    .then((postEditNotice) =>
      applySubagentToolResultPostProcessing(event, loopHooks, budgetNotice, turnsUsed, postEditNotice, lazyContextNotice),
    );
}

export function createSubagentPolicyExtension(
  request: SubagentRequest,
  capability: SubagentCapability,
  allowedToolSet: ReadonlySet<string>,
  effectiveGuardrails: GuardrailsConfig,
  maxTurns: number | undefined,
  tracker: SubagentRunTracker,
  triggerAbort: () => void,
): (pi: ExtensionAPI) => void {
  const blockedToolCallIds = new Set<string>();
  const fallbackSessionId = request.resumeSessionId ?? `tea-sub-${randomUUID().slice(0, 12)}`;
  const currentTurn = () => (maxTurns !== undefined ? Math.min(maxTurns, tracker.turnsUsed + 1) : tracker.turnsUsed + 1);
  const budgetNotice = createSubagentBudgetNoticeHook(maxTurns);
  const onMessageUpdate = createThrottledPreviewEmitter(request, currentTurn, maxTurns, tracker);
  const loopHooks = createSubagentLoopHooks(request, effectiveGuardrails, tracker, triggerAbort);
  const lazyContext = createSubagentLazyContextHook(request.cwd, request.initialDisclosedContextPaths);
  tracker.getDisclosedContextPaths = (survivingMessages) => lazyContext.getDisclosedPaths(survivingMessages);

  return (pi: ExtensionAPI) => {
    pi.on("context", (event) => sanitizeOutboundContextEvent(event));
    registerSubagentCompactionGuard(pi, request.model);
    pi.on("session_compact", () => lazyContext.reset());

    pi.on("tool_call", (event) => {
      const reason = evaluateSubagentToolBlock(event.toolName, event.input, request, capability, allowedToolSet, effectiveGuardrails);
      if (reason) {
        blockedToolCallIds.add(event.toolCallId);
        tracker.activityLog.recordToolBlocked(event.toolName, reason, event.toolCallId);
        emitActivitySafe(request, { kind: "tool_blocked", turn: currentTurn(), maxTurns, toolCallId: event.toolCallId, toolName: event.toolName, detail: reason });
        return { block: true, reason };
      }
      applyDefaultBashTimeout(event.toolName, event.input as Record<string, unknown> | undefined);
      const detail = summarizeSubagentToolInput(event.toolName, event.input);
      tracker.activityLog.recordToolCall(event.toolName, detail, event.toolCallId);
      emitActivitySafe(request, { kind: "tool_call", turn: currentTurn(), maxTurns, toolCallId: event.toolCallId, toolName: event.toolName, detail });
      return undefined;
    });

    pi.on("tool_result", (event, ctx) => {
      if (blockedToolCallIds.delete(event.toolCallId)) {
        return budgetNotice.maybeAppendNotice(event.content, tracker.turnsUsed);
      }
      const isError = Boolean(event.isError);
      recordSubagentMutation(event.toolName, event.input as Record<string, unknown> | undefined, isError, request.cwd, request.agentDir, tracker, event.details);
      tracker.activityLog.recordToolResult(event.toolName, isError, event.toolCallId);
      emitActivitySafe(request, { kind: "tool_result", turn: currentTurn(), maxTurns, toolCallId: event.toolCallId, toolName: event.toolName, isError });
      const lazyContextNotice = lazyContext.onToolResult(event.toolName, event.input, isError, event.toolCallId);
      return runSubagentToolResultPostHooks(
        event, ctx, request, capability, fallbackSessionId, loopHooks, budgetNotice, tracker.turnsUsed, lazyContextNotice,
      );
    });

    registerSubagentMessageHooks(pi, request, tracker, maxTurns, currentTurn, loopHooks, onMessageUpdate);

    pi.on("turn_start", () => {
      tracker.lastPartialAssistantText = undefined;
      if (isTurnBudgetReached(tracker.turnsUsed, maxTurns)) {
        tracker.turnBudgetExceeded = true;
        triggerAbort();
        return;
      }
      emitActivitySafe(request, { kind: "turn_start", turn: currentTurn(), maxTurns });
    });
    pi.on("turn_end", (event) => {
      handleSubagentTurnEnd({
        pi,
        event,
        tracker,
        maxTurns,
        finalTurnHintEmitted: budgetNotice.wasFinalHintEmitted(),
        consumeMissedBudgetNotice: budgetNotice.consumeMissedNotice,
        currentTurn,
        triggerAbort,
        onSteerEvent: (turn, detail) => emitActivitySafe(request, { kind: "steer", turn, maxTurns, detail }),
      });
    });
  };
}

export function resolveRunStatus(tracker: SubagentRunTracker, fallback: "completed" | "error"): SubagentRunStatus {
  if (tracker.loopTripError) return "error";
  if (tracker.turnBudgetExceeded) return "turn_budget_exceeded";
  if (tracker.timedOut) return "timeout";
  if (tracker.abortedByParent) return "aborted";
  return fallback;
}

function buildResumeSnapshotFields(
  request: SubagentRequest,
  session: AgentSession | undefined,
  tracker: SubagentRunTracker | undefined,
  survivingMessages: ReadonlyArray<unknown> | undefined,
): Pick<SubagentResult, "sessionId" | "globalRules" | "disclosedContextPaths"> {
  const disclosedContextPaths =
    survivingMessages && survivingMessages.length > 0 ? (tracker?.getDisclosedContextPaths?.(survivingMessages) ?? []) : undefined;
  return {
    ...(session ? { sessionId: session.sessionManager.getSessionId() } : {}),
    ...(request.globalRules?.length ? { globalRules: request.globalRules } : {}),
    ...(disclosedContextPaths !== undefined ? { disclosedContextPaths } : {}),
  };
}

function resolveReportedSubagentModel(
  request: SubagentRequest,
  session: AgentSession | undefined,
  seededMessageCount: number,
  requestedModelRef: string | undefined,
): string | undefined {
  if (!request.virtualModelTarget) {
    return formatModelRef(session?.model) ?? requestedModelRef;
  }
  const msgs = session?.messages ?? [];
  for (let i = msgs.length - 1; i >= seededMessageCount; i -= 1) {
    const msg = msgs[i] as { role?: unknown; provider?: unknown; model?: unknown } | undefined;
    if (msg?.role !== "assistant") continue;
    const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
    const model = typeof msg.model === "string" ? msg.model.trim() : "";
    if (provider && model) return `${provider}/${model}`;
  }
  return request.virtualModelTarget.displayRef ?? requestedModelRef;
}

export function buildSubagentResult(args: {
  status: SubagentRunStatus;
  start: number;
  tools: readonly string[];
  capability: SubagentCapability;
  request: SubagentRequest;
  loadedSkills: Array<{ name: string; filePath: string }>;
  requestedModelRef: string | undefined;
  tracker?: SubagentRunTracker;
  session?: AgentSession;
  seededMessageCount?: number;
  err?: unknown;
}): SubagentResult {
  const { status: rawStatus, start, tools, capability, request, loadedSkills, requestedModelRef, tracker, session, seededMessageCount = 0, err } = args;
  const effectiveErr = err ?? (tracker?.loopTripError ? new Error(tracker.loopTripError) : undefined);
  const outcome = resolveSubagentSegmentOutcome({
    rawStatus,
    sessionMessages: session?.messages,
    seededMessageCount,
    partialAssistantText: tracker?.lastPartialAssistantText,
    err: effectiveErr,
  });
  const lastStopReason = tracker?.lastAssistantStopReason ?? outcome.lastStopReason;
  return {
    status: outcome.status,
    summary: outcome.summary,
    turnsUsed: tracker?.turnsUsed ?? 0,
    durationMs: Date.now() - start,
    toolsAllowed: tools,
    capability,
    agent: request.agentName,
    model: resolveReportedSubagentModel(request, session, seededMessageCount, requestedModelRef),
    effort: session?.thinkingLevel ?? request.thinkingLevel,
    effortPolicy: request.effortPolicy,
    loadedSkills,
    mutated: tracker?.mutated ?? false,
    ...(lastStopReason ? { lastStopReason } : {}),
    toolCalls: tracker?.activityLog.getTotalSteps() ?? 0,
    usage: tracker?.activityLog.getUsage() ?? createEmptySubagentUsage(),
    steps: tracker?.activityLog.getSteps() ?? [],
    ...buildResumeSnapshotFields(request, session, tracker, outcome.messages),
    ...(outcome.messages !== undefined ? { messages: outcome.messages } : {}),
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
  };
}
