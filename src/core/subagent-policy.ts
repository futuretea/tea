import {
  type AgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  SessionManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { formatModelRef } from "./agent-cards.js";
import type { GuardrailsConfig, SubagentCapability } from "./config-schema.js";
import {
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentLiveProgress,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  formatSubagentActivity,
  summarizeSubagentToolInput,
} from "./subagent/activity-log.js";
import {
  type SubagentEffortPolicy,
  type SubagentRequest,
  type SubagentResult,
  type SubagentRunStatus,
  type SubagentRunTracker,
  type SubagentSessionInspection,
  buildAppendSections,
  buildSubagentResult,
  createInitialSubagentTracker,
  createSubagentPolicyExtension,
  emitActivitySafe,
  resolveRunStatus,
} from "./subagent/policy-hooks.js";
import {
  type EmptySubagentDiagnosticContext,
  describeEmptySubagentResult,
  formatSubagentPartialBody,
} from "./subagent/run-history.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_SOFT_TIMEOUT_RATIO,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TURNS,
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  READONLY_SUBAGENT_TOOLS,
  SHELL_SUBAGENT_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  type SubagentBudget,
  type SubagentLiveController,
  type SubagentLivePolicy,
  type SubagentSteerResult,
  WRITE_SUBAGENT_TOOLS,
  applySubagentStreamOptions,
  attachSubagentLiveController,
  buildSoftDeadlineSteerMessage,
  buildStepBudgetRampNotice,
  clampEphemeralCacheRetention,
  createSubagentIsolationSettings,
  isFinalReportTurn,
  isReadonlyToolAllowed,
  isTurnBudgetReached,
  resolveSoftTimeoutDelayMs,
  resolveSubagentBudget,
  resolveSubagentTools,
  scheduleSubagentSoftDeadline,
  shouldEmitFinalTurnNotice,
  supportsFinalTurnToolChoiceNone,
  wrapSubagentAbortAwareStreamFn,
} from "./subagent/subagent-isolation.js";

export {
  DEFAULT_SUBAGENT_MAX_TURNS, DEFAULT_SUBAGENT_SOFT_TIMEOUT_RATIO, DEFAULT_SUBAGENT_TIMEOUT_MS, HARD_MAX_SUBAGENT_TIMEOUT_MS, HARD_MAX_SUBAGENT_TURNS,
  READONLY_SUBAGENT_EXCLUDED_TOOLS, READONLY_SUBAGENT_TOOLS, SHELL_SUBAGENT_TOOLS, SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  type EmptySubagentDiagnosticContext, type SubagentActivityEvent, SubagentActivityLog, type SubagentBudget, type SubagentEffortPolicy,
  type SubagentLiveController, type SubagentLivePolicy, type SubagentLiveProgress, type SubagentRequest, type SubagentResult,
  type SubagentRunStatus, type SubagentSessionInspection, type SubagentSteerResult, type SubagentStepRecord, type SubagentUsageTotals,
  WRITE_SUBAGENT_TOOLS, applySubagentStreamOptions, buildSoftDeadlineSteerMessage, buildStepBudgetRampNotice, clampEphemeralCacheRetention,
  createSubagentIsolationSettings, describeEmptySubagentResult, formatSubagentActivity, formatSubagentPartialBody, isFinalReportTurn,
  isReadonlyToolAllowed, isTurnBudgetReached, resolveSoftTimeoutDelayMs, resolveSubagentBudget, resolveSubagentTools,
  shouldEmitFinalTurnNotice, summarizeSubagentToolInput, supportsFinalTurnToolChoiceNone,
};

function createSeededSessionManager(
  cwd: string,
  resumeMessages: ReadonlyArray<unknown> | undefined,
  resumeSessionId: string | undefined,
): SessionManager {
  const sessionManager = SessionManager.inMemory(cwd, resumeSessionId ? { id: resumeSessionId } : undefined);
  if (resumeMessages) {
    for (const priorMsg of resumeMessages) {
      sessionManager.appendMessage(priorMsg as Parameters<SessionManager["appendMessage"]>[0]);
    }
  }
  return sessionManager;
}

function isExcludedCustomToolName(name: string, excludedSet: ReadonlySet<string>): boolean {
  if (excludedSet.has(name)) return true;
  return excludedSet.has("mcp__*") && name.startsWith("mcp__");
}

function unregisterChildVirtualRoute(
  session: AgentSession | undefined,
  target: SubagentRequest["virtualModelTarget"],
): void {
  if (!session || !target) return;
  const runtime = session.modelRuntime as { unregisterVirtualModel?: (providerId: string, id: string) => void } | undefined;
  if (typeof runtime?.unregisterVirtualModel === "function") {
    runtime.unregisterVirtualModel(target.provider, target.id);
  }
}

async function activateSubagentVirtualModel(
  session: AgentSession,
  target: NonNullable<SubagentRequest["virtualModelTarget"]>,
): Promise<void> {
  const virtualModel = session.modelRuntime.getModel(target.provider, target.id);
  if (!virtualModel) {
    unregisterChildVirtualRoute(session, target);
    session.dispose();
    throw new Error(
      `Failed to initialize virtual route "${target.displayRef ?? `${target.provider}/${target.id}`}" inside subagent session.`,
    );
  }
  try {
    await session.setModel(virtualModel);
  } catch (err) {
    unregisterChildVirtualRoute(session, target);
    session.dispose();
    throw err;
  }
}

function collectCustomTools(
  request: SubagentRequest,
  capability: SubagentCapability,
  excludedTools: readonly string[],
) {
  const combined =
    capability === "write"
      ? [...(request.extraReadonlyTools ?? []), ...(request.extraTools ?? [])]
      : [...(request.extraReadonlyTools ?? [])];
  if (combined.length === 0) return combined;
  const excludedSet = new Set<string>(excludedTools);
  const seen = new Set<string>();
  return combined.filter((t) => {
    if (isExcludedCustomToolName(t.name, excludedSet) || seen.has(t.name)) return false;
    seen.add(t.name);
    return true;
  });
}

async function initializeSubagentSession(args: {
  request: SubagentRequest;
  capability: SubagentCapability;
  tools: readonly string[];
  excludedTools: readonly string[];
  customTools: ReadonlyArray<NonNullable<SubagentRequest["extraReadonlyTools"]>[number]>;
  policyExtension: (pi: ExtensionAPI) => void;
  tracker: SubagentRunTracker;
  maxTurns: number | undefined;
  requestedModelRef: string | undefined;
}): Promise<{ session: AgentSession; seededMessageCount: number }> {
  const { request, capability, tools, excludedTools, customTools, policyExtension, tracker, maxTurns, requestedModelRef } = args;
  const settingsManager = createSubagentIsolationSettings();
  const appendSections = buildAppendSections(request, capability, tools);
  const catalogSkills = request.catalogSkills;
  const loader = new DefaultResourceLoader({
    cwd: request.cwd,
    agentDir: request.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    ...(catalogSkills && catalogSkills.length > 0
      ? { skillsOverride: () => ({ skills: [...catalogSkills], diagnostics: [] }) }
      : {}),
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    appendSystemPrompt: [],
    appendSystemPromptOverride: () => appendSections,
    extensionFactories: [policyExtension, ...(request.extraExtensionFactories ?? [])],
  });
  await loader.reload();

  const sessionManager = createSeededSessionManager(request.cwd, request.resumeMessages, request.resumeSessionId);
  type CreateSessionOpts = NonNullable<Parameters<typeof createAgentSession>[0]>;
  const created = await createAgentSession({
    cwd: request.cwd,
    agentDir: request.agentDir,
    modelRuntime: request.modelRuntime,
    model: request.model as CreateSessionOpts["model"],
    thinkingLevel: request.thinkingLevel as CreateSessionOpts["thinkingLevel"],
    tools: [...tools],
    excludeTools: [...excludedTools],
    ...(customTools.length > 0 ? { customTools: [...customTools] } : {}),
    resourceLoader: loader,
    sessionManager,
    settingsManager,
  });
  const { session } = created;
  if (request.virtualModelTarget) {
    await activateSubagentVirtualModel(session, request.virtualModelTarget);
  }
  const seededMessageCount = session.messages.length;
  session.agent.streamFunction = wrapSubagentAbortAwareStreamFn(
    request.streamFn ?? session.agent.streamFunction,
    tracker,
    maxTurns,
  );

  request.onSessionCreated?.({
    activeTools: session.getActiveToolNames(),
    loadedSkills: loader.getSkills().skills.length,
    loadedContextFiles: loader.getAgentsFiles().agentsFiles.length,
    appendSystemPromptCount: loader.getAppendSystemPrompt().length,
    model: request.virtualModelTarget?.displayRef ?? formatModelRef(session.model) ?? requestedModelRef,
    thinkingLevel: session.thinkingLevel,
  });
  return { session, seededMessageCount };
}

export async function runSubagent(request: SubagentRequest): Promise<SubagentResult> {
  const start = Date.now();
  const capability: SubagentCapability = request.capability ?? "readonly";
  const resolvedBase = resolveSubagentTools(capability);
  const excludedTools = resolvedBase.excludedTools;
  const customTools = collectCustomTools(request, capability, excludedTools);
  const extraToolNames = customTools.map((t) => t.name).filter((name) => !resolvedBase.tools.includes(name));
  const tools = extraToolNames.length > 0 ? [...resolvedBase.tools, ...extraToolNames] : resolvedBase.tools;
  const budget = resolveSubagentBudget({ maxTurns: request.maxTurns, timeoutMs: request.timeoutMs });
  const loadedSkills = (request.grantedSkills ?? []).map((s) => ({ name: s.name, filePath: s.filePath }));
  const requestedModelRef = request.virtualModelTarget?.displayRef ?? formatModelRef(request.model);

  if (request.signal?.aborted) {
    return buildSubagentResult({ status: "aborted", start, tools, capability, request, loadedSkills, requestedModelRef });
  }

  let session: AgentSession | undefined;
  let seededMessageCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelSoftDeadline: (() => void) | undefined;
  let detachLiveController: (() => void) | undefined;
  const tracker = createInitialSubagentTracker(start + budget.timeoutMs);
  const triggerAbort = () => { if (session) void session.abort(); };
  const onParentAbort = () => { tracker.abortedByParent = true; triggerAbort(); };
  const effectiveGuardrails: GuardrailsConfig = request.guardrails ?? {
    readonly: false, gitWriteAuth: false, secretDrop: true, streamLoopGuard: true, protectedPaths: [],
  };
  const policyExtension = createSubagentPolicyExtension(request, capability, new Set<string>(tools), effectiveGuardrails, budget.maxTurns, tracker, triggerAbort);

  // Register parent abort listener BEFORE async init so cancellations during reload/createAgentSession are never lost.
  request.signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const initialized = await initializeSubagentSession({ request, capability, tools, excludedTools, customTools, policyExtension, tracker, maxTurns: budget.maxTurns, requestedModelRef });
    session = initialized.session;
    seededMessageCount = initialized.seededMessageCount;
    if (request.signal?.aborted || tracker.abortedByParent) {
      tracker.abortedByParent = true;
      return buildSubagentResult({ status: "aborted", start, tools, capability, request, loadedSkills, requestedModelRef, tracker, session, seededMessageCount });
    }
    tracker.hardDeadlineAtMs = Date.now() + budget.timeoutMs;
    timer = setTimeout(() => { tracker.timedOut = true; triggerAbort(); }, budget.timeoutMs);
    timer.unref?.();
    cancelSoftDeadline = scheduleSubagentSoftDeadline({
      timeoutMs: budget.timeoutMs, softTimeoutRatio: request.softTimeoutRatio,
      onReached: () => { tracker.softDeadlineReached = true; },
    });
    detachLiveController = attachSubagentLiveController({
      session, signal: request.signal, tracker, maxTurns: budget.maxTurns,
      onLiveController: request.onLiveController,
      onSteerEvent: (turn, detail) => emitActivitySafe(request, { kind: "steer", turn, maxTurns: budget.maxTurns, detail }),
    });
    await session.prompt(request.prompt, { expandPromptTemplates: false });
    cancelSoftDeadline();
    detachLiveController();
    return buildSubagentResult({ status: resolveRunStatus(tracker, "completed"), start, tools, capability, request, loadedSkills, requestedModelRef, tracker, session, seededMessageCount });
  } catch (err) {
    return buildSubagentResult({ status: resolveRunStatus(tracker, "error"), start, tools, capability, request, loadedSkills, requestedModelRef, tracker, session, seededMessageCount, err });
  } finally {
    cancelSoftDeadline?.();
    detachLiveController?.();
    if (timer) clearTimeout(timer);
    request.signal?.removeEventListener("abort", onParentAbort);
    if (session) {
      unregisterChildVirtualRoute(session, request.virtualModelTarget);
      session.dispose();
      if (!request.modelRuntime && typeof session.modelRuntime?.dispose === "function") {
        void session.modelRuntime.dispose().catch(() => undefined);
      }
      request.onDispose?.();
    }
  }
}
