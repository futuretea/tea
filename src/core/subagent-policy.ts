import {
  type AgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ModelRuntime,
  SessionManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { type GrantedSkillContent, formatModelRef } from "./agent-cards.js";
import type { GuardrailsConfig, SubagentCapability, SubagentEffort } from "./config-schema.js";
import type { PlanModeGuardState } from "./guard/plan-guard.js";
import { detectGitWriteSubcommand, evaluateToolCallGuardrail, isShellMutatingCommand } from "./guardrails.js";
import {
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentLiveProgress,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  createEmptySubagentUsage,
  extractSanitizedStreamTail,
  formatSubagentActivity,
  resolveSubagentSegmentOutcome,
  summarizeSubagentToolInput,
} from "./subagent-activity.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TURNS,
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  READONLY_SUBAGENT_TOOLS,
  SHELL_SUBAGENT_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  type SubagentBudget,
  WRITE_SUBAGENT_TOOLS,
  clampEphemeralCacheRetention,
  createSubagentIsolationSettings,
  isReadonlyToolAllowed,
  isTurnBudgetReached,
  resolveSubagentBudget,
  resolveSubagentTools,
  shouldEmitFinalTurnNotice,
} from "./subagent/subagent-isolation.js";

export {
  DEFAULT_SUBAGENT_MAX_TURNS, DEFAULT_SUBAGENT_TIMEOUT_MS, HARD_MAX_SUBAGENT_TIMEOUT_MS, HARD_MAX_SUBAGENT_TURNS,
  READONLY_SUBAGENT_EXCLUDED_TOOLS, READONLY_SUBAGENT_TOOLS, SHELL_SUBAGENT_TOOLS, SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  type SubagentActivityEvent, SubagentActivityLog, type SubagentBudget, type SubagentLiveProgress,
  type SubagentStepRecord, type SubagentUsageTotals, WRITE_SUBAGENT_TOOLS, clampEphemeralCacheRetention,
  createSubagentIsolationSettings, formatSubagentActivity, isReadonlyToolAllowed, isTurnBudgetReached,
  resolveSubagentBudget, resolveSubagentTools, shouldEmitFinalTurnNotice, summarizeSubagentToolInput,
};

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

export interface SubagentLivePolicy {
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
  planMode?: PlanModeGuardState;
  activeWorkflowRunPaths?: readonly string[];
}

export interface SubagentRequest {
  prompt: string;
  cwd: string;
  agentDir: string;
  capability?: SubagentCapability;
  agentName?: string;
  rolePrompt?: string;
  grantedSkills?: ReadonlyArray<GrantedSkillContent>;
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
  planMode?: PlanModeGuardState;
  activeWorkflowRunPaths?: readonly string[];
  /** Optional dynamic policy callback re-evaluated on every tool call (used by long-lived background subagents). */
  resolvePolicy?: () => SubagentLivePolicy;
  maxTurns?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  model?: unknown;
  thinkingLevel?: SubagentEffort;
  effortPolicy?: SubagentEffortPolicy;
  modelRuntime?: ModelRuntime;
  /** Optional deterministic stream function override for offline tests. */
  streamFn?: (...args: unknown[]) => unknown;
  onSessionCreated?: (info: SubagentSessionInspection) => void;
  onActivity?: (event: SubagentActivityEvent) => void;
  onDispose?: () => void;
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
  toolCalls?: number;
  usage?: SubagentUsageTotals;
  steps?: SubagentStepRecord[];
  runId?: string;
  resumedFrom?: string;
  messages?: ReadonlyArray<unknown>;
  error?: string;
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

function buildAppendSections(request: SubagentRequest, capability: SubagentCapability, tools: readonly string[]): string[] {
  const sections: string[] = [];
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

interface SubagentRunTracker {
  turnsUsed: number;
  turnBudgetExceeded: boolean;
  timedOut: boolean;
  abortedByParent: boolean;
  mutated: boolean;
  activityLog: SubagentActivityLog;
}

function resolveEffectiveSubagentPolicy(
  request: SubagentRequest,
  capability: SubagentCapability,
  fallbackGuardrails: GuardrailsConfig,
) {
  const live = request.resolvePolicy?.();
  return {
    guardrails: live?.guardrails ?? fallbackGuardrails,
    readonlyModeEnabled:
      capability === "readonly-shell" || (live?.readonlyModeEnabled ?? request.readonlyModeEnabled ?? false),
    activeWorkflowRunPaths: live?.activeWorkflowRunPaths ?? request.activeWorkflowRunPaths,
    planMode: live && "planMode" in live ? live.planMode : request.planMode,
  };
}

function evaluateSubagentToolBlock(
  toolName: string,
  rawInput: unknown,
  request: SubagentRequest,
  capability: SubagentCapability,
  allowedToolSet: ReadonlySet<string>,
  effectiveGuardrails: GuardrailsConfig,
): string | null {
  if (!allowedToolSet.has(toolName)) {
    return `Subagent policy (${capability}) blocked disallowed tool '${toolName}'.`;
  }
  if (capability === "readonly") return null;

  const input = (rawInput ?? {}) as Record<string, unknown>;
  const policy = resolveEffectiveSubagentPolicy(request, capability, effectiveGuardrails);
  const decision = evaluateToolCallGuardrail(
    { toolName, input, cwd: request.cwd },
    policy.guardrails,
    {
      readonlyModeEnabled: policy.readonlyModeEnabled,
      gitWriteAuthorizedOnce: false,
      activeWorkflowRunPaths: policy.activeWorkflowRunPaths,
      planMode: policy.planMode,
    },
  );
  if (decision.action === "block") return decision.reason;

  // Even if gitWriteAuth is disabled globally, subagents must never bypass parent pre_commit gates.
  if (toolName === "bash" || toolName === "powershell") {
    const cmd = typeof input.command === "string" ? input.command : "";
    if (cmd && detectGitWriteSubcommand(cmd).isGitCommit) {
      return '[guard-subagent-git] Blocked "git commit" inside isolated subagent (pre_commit gates require parent session).';
    }
  }
  return null;
}

function recordSubagentMutation(toolName: string, input: Record<string, unknown> | undefined, isError: boolean, tracker: SubagentRunTracker): void {
  if (toolName === "write" || toolName === "edit") {
    if (!isError) tracker.mutated = true;
    return;
  }
  if (toolName === "bash" || toolName === "powershell") {
    // Non-zero bash exit (e.g. `sed -i ... && failing-test`) can still have mutated workspace files.
    const cmd = typeof input?.command === "string" ? input.command : "";
    if (cmd && isShellMutatingCommand(cmd)) tracker.mutated = true;
  }
}

function emitActivitySafe(request: SubagentRequest, event: SubagentActivityEvent): void {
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
): (event: unknown) => void {
  let lastPreviewAt = 0;
  let lastKey = "";
  return (event) => {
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

function appendFinalTurnWrapUpNotice(
  content: unknown,
  maxTurns: number,
): { content: Array<{ type: "text"; text: string }> } {
  const base = Array.isArray(content) ? ([...content] as Array<{ type: "text"; text: string }>) : [];
  base.push({
    type: "text",
    text: `[tea-subagent] Final turn remaining (turn ${maxTurns}/${maxTurns}). Do not call more tools — synthesize your complete findings and answer now.`,
  });
  return { content: base };
}

function createSubagentPolicyExtension(
  request: SubagentRequest,
  capability: SubagentCapability,
  allowedToolSet: ReadonlySet<string>,
  effectiveGuardrails: GuardrailsConfig,
  maxTurns: number | undefined,
  tracker: SubagentRunTracker,
  triggerAbort: () => void,
): (pi: ExtensionAPI) => void {
  const blockedToolCallIds = new Set<string>();
  const currentTurn = () => (maxTurns !== undefined ? Math.min(maxTurns, tracker.turnsUsed + 1) : tracker.turnsUsed + 1);
  let finalTurnHintEmitted = false;
  const onMessageUpdate = createThrottledPreviewEmitter(request, currentTurn, maxTurns);

  return (pi: ExtensionAPI) => {
    pi.on("tool_call", (event) => {
      const reason = evaluateSubagentToolBlock(
        event.toolName,
        event.input,
        request,
        capability,
        allowedToolSet,
        effectiveGuardrails,
      );
      if (reason) {
        blockedToolCallIds.add(event.toolCallId);
        tracker.activityLog.recordToolBlocked(event.toolName, reason, event.toolCallId);
        emitActivitySafe(request, { kind: "tool_blocked", turn: currentTurn(), maxTurns, toolCallId: event.toolCallId, toolName: event.toolName, detail: reason });
        return { block: true, reason };
      }
      const detail = summarizeSubagentToolInput(event.toolName, event.input);
      tracker.activityLog.recordToolCall(event.toolName, detail, event.toolCallId);
      emitActivitySafe(request, { kind: "tool_call", turn: currentTurn(), maxTurns, toolCallId: event.toolCallId, toolName: event.toolName, detail });
      return undefined;
    });

    pi.on("tool_result", (event) => {
      if (blockedToolCallIds.delete(event.toolCallId)) return undefined;
      const isError = Boolean(event.isError);
      recordSubagentMutation(event.toolName, event.input as Record<string, unknown> | undefined, isError, tracker);
      tracker.activityLog.recordToolResult(event.toolName, isError, event.toolCallId);
      emitActivitySafe(request, { kind: "tool_result", turn: currentTurn(), maxTurns, toolCallId: event.toolCallId, toolName: event.toolName, isError });
      if (shouldEmitFinalTurnNotice(finalTurnHintEmitted, tracker.turnsUsed, maxTurns)) {
        finalTurnHintEmitted = true;
        return appendFinalTurnWrapUpNotice(event.content, maxTurns);
      }
      return undefined;
    });

    pi.on("message_update", onMessageUpdate);

    pi.on("message_end", (event) => {
      if (tracker.activityLog.addMessageUsage(event.message)) {
        emitActivitySafe(request, { kind: "usage_update", turn: currentTurn(), maxTurns, usage: tracker.activityLog.getUsage() });
      }
    });

    pi.on("turn_start", () => {
      if (isTurnBudgetReached(tracker.turnsUsed, maxTurns)) {
        tracker.turnBudgetExceeded = true;
        triggerAbort();
        return;
      }
      emitActivitySafe(request, { kind: "turn_start", turn: currentTurn(), maxTurns });
    });

    pi.on("turn_end", (event) => {
      if (tracker.turnBudgetExceeded || tracker.timedOut || tracker.abortedByParent) return;
      tracker.turnsUsed += 1;
      const hasToolFollowup = Array.isArray(event.toolResults) && event.toolResults.length > 0;
      if (hasToolFollowup && isTurnBudgetReached(tracker.turnsUsed, maxTurns)) {
        tracker.turnBudgetExceeded = true;
        triggerAbort();
      }
    });
  };
}

function wrapAbortAwareStreamFn(
  baseStreamFn: (...args: unknown[]) => unknown,
  tracker: SubagentRunTracker,
): (...args: unknown[]) => unknown {
  return (modelArg: unknown, contextArg: unknown, optionsArg?: unknown) => {
    const optSignal = (optionsArg as { signal?: AbortSignal } | undefined)?.signal;
    if (tracker.turnBudgetExceeded || tracker.timedOut || tracker.abortedByParent || optSignal?.aborted) {
      const mod = (modelArg ?? {}) as { api?: string; provider?: string; id?: string };
      const abortedMsg = {
        role: "assistant",
        content: [],
        api: mod.api ?? "unknown",
        provider: mod.provider ?? "unknown",
        model: mod.id ?? "unknown",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "aborted",
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "error", reason: "aborted", error: abortedMsg };
        },
        result: async () => abortedMsg,
      };
    }
    return baseStreamFn(modelArg, contextArg, clampEphemeralCacheRetention(optionsArg));
  };
}

function resolveRunStatus(tracker: SubagentRunTracker, fallback: "completed" | "error"): SubagentRunStatus {
  if (tracker.turnBudgetExceeded) return "turn_budget_exceeded";
  if (tracker.timedOut) return "timeout";
  if (tracker.abortedByParent) return "aborted";
  return fallback;
}

function createSeededSessionManager(
  cwd: string,
  resumeMessages: ReadonlyArray<unknown> | undefined,
  resumeSessionId: string | undefined,
): SessionManager {
  const sessionManager = SessionManager.inMemory(cwd, resumeSessionId ? { id: resumeSessionId } : undefined);
  if (resumeMessages) {
    for (const priorMsg of resumeMessages) {
      sessionManager.appendMessage(priorMsg as never);
    }
  }
  return sessionManager;
}

function buildSubagentResult(args: {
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
  const outcome = resolveSubagentSegmentOutcome({
    rawStatus,
    sessionMessages: session?.messages,
    seededMessageCount,
    err,
  });
  return {
    status: outcome.status,
    summary: outcome.summary,
    turnsUsed: tracker?.turnsUsed ?? 0,
    durationMs: Date.now() - start,
    toolsAllowed: tools,
    capability,
    agent: request.agentName,
    model: formatModelRef(session?.model) ?? requestedModelRef,
    effort: session?.thinkingLevel ?? request.thinkingLevel,
    effortPolicy: request.effortPolicy,
    loadedSkills,
    mutated: tracker?.mutated ?? false,
    toolCalls: tracker?.activityLog.getTotalSteps() ?? 0,
    usage: tracker?.activityLog.getUsage() ?? createEmptySubagentUsage(),
    steps: tracker?.activityLog.getSteps() ?? [],
    ...(session ? { sessionId: session.sessionManager.getSessionId() } : {}),
    ...(outcome.messages !== undefined ? { messages: outcome.messages } : {}),
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
  };
}

async function initializeSubagentSession(args: {
  request: SubagentRequest;
  capability: SubagentCapability;
  tools: readonly string[];
  excludedTools: readonly string[];
  policyExtension: (pi: ExtensionAPI) => void;
  tracker: SubagentRunTracker;
  requestedModelRef: string | undefined;
}): Promise<{ session: AgentSession; seededMessageCount: number }> {
  const { request, capability, tools, excludedTools, policyExtension, tracker, requestedModelRef } = args;
  const settingsManager = createSubagentIsolationSettings();
  const appendSections = buildAppendSections(request, capability, tools);
  const loader = new DefaultResourceLoader({
    cwd: request.cwd,
    agentDir: request.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    appendSystemPrompt: [],
    appendSystemPromptOverride: () => appendSections,
    extensionFactories: [policyExtension],
  });
  await loader.reload();

  const sessionManager = createSeededSessionManager(request.cwd, request.resumeMessages, request.resumeSessionId);
  const created = await createAgentSession({
    cwd: request.cwd,
    agentDir: request.agentDir,
    modelRuntime: request.modelRuntime,
    model: request.model as never,
    thinkingLevel: request.thinkingLevel as never,
    tools: [...tools],
    excludeTools: [...excludedTools],
    resourceLoader: loader,
    sessionManager,
    settingsManager,
  });
  const { session } = created;
  const seededMessageCount = session.messages.length;
  const agentWithStream = session.agent as unknown as { streamFunction: (...a: unknown[]) => unknown };
  agentWithStream.streamFunction = wrapAbortAwareStreamFn(request.streamFn ?? agentWithStream.streamFunction, tracker);

  request.onSessionCreated?.({
    activeTools: session.getActiveToolNames(),
    loadedSkills: loader.getSkills().skills.length,
    loadedContextFiles: loader.getAgentsFiles().agentsFiles.length,
    appendSystemPromptCount: loader.getAppendSystemPrompt().length,
    model: formatModelRef(session.model) ?? requestedModelRef,
    thinkingLevel: session.thinkingLevel,
  });
  return { session, seededMessageCount };
}

export async function runSubagent(request: SubagentRequest): Promise<SubagentResult> {
  const start = Date.now();
  const capability: SubagentCapability = request.capability ?? "readonly";
  const { tools, excludedTools } = resolveSubagentTools(capability);
  const budget = resolveSubagentBudget({ maxTurns: request.maxTurns, timeoutMs: request.timeoutMs });
  const loadedSkills = (request.grantedSkills ?? []).map((s) => ({ name: s.name, filePath: s.filePath }));
  const requestedModelRef = formatModelRef(request.model);

  if (request.signal?.aborted) {
    return buildSubagentResult({ status: "aborted", start, tools, capability, request, loadedSkills, requestedModelRef });
  }

  let session: AgentSession | undefined;
  let seededMessageCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tracker: SubagentRunTracker = {
    turnsUsed: 0,
    turnBudgetExceeded: false,
    timedOut: false,
    abortedByParent: false,
    mutated: false,
    activityLog: new SubagentActivityLog(),
  };
  const triggerAbort = () => { if (session) void session.abort(); };
  const onParentAbort = () => {
    tracker.abortedByParent = true;
    triggerAbort();
  };
  const effectiveGuardrails: GuardrailsConfig = request.guardrails ?? {
    readonly: false,
    gitWriteAuth: false,
    secretDrop: true,
    protectedPaths: [],
  };
  const policyExtension = createSubagentPolicyExtension(
    request, capability, new Set<string>(tools), effectiveGuardrails, budget.maxTurns, tracker, triggerAbort,
  );

  // Register parent abort listener BEFORE async init so cancellations during reload/createAgentSession are never lost.
  request.signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const initialized = await initializeSubagentSession({
      request, capability, tools, excludedTools, policyExtension, tracker, requestedModelRef,
    });
    session = initialized.session;
    seededMessageCount = initialized.seededMessageCount;

    if (request.signal?.aborted || tracker.abortedByParent) {
      tracker.abortedByParent = true;
      return buildSubagentResult({
        status: "aborted", start, tools, capability, request, loadedSkills, requestedModelRef, tracker, session, seededMessageCount,
      });
    }

    timer = setTimeout(() => { tracker.timedOut = true; triggerAbort(); }, budget.timeoutMs);
    timer.unref?.();
    await session.prompt(request.prompt, { expandPromptTemplates: false });
    return buildSubagentResult({
      status: resolveRunStatus(tracker, "completed"),
      start, tools, capability, request, loadedSkills, requestedModelRef, tracker, session, seededMessageCount,
    });
  } catch (err) {
    return buildSubagentResult({
      status: resolveRunStatus(tracker, "error"),
      start, tools, capability, request, loadedSkills, requestedModelRef, tracker, session, seededMessageCount, err,
    });
  } finally {
    if (timer) clearTimeout(timer);
    request.signal?.removeEventListener("abort", onParentAbort);
    if (session) {
      session.dispose();
      request.onDispose?.();
    }
  }
}
