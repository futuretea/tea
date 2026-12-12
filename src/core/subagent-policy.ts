import {
  type AgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { type GrantedSkillContent, formatModelRef } from "./agent-cards.js";
import type { GuardrailsConfig, SubagentCapability, SubagentEffort } from "./config-schema.js";
import { detectGitWriteSubcommand, evaluateToolCallGuardrail, isShellMutatingCommand } from "./guardrails.js";
import {
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentLiveProgress,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  createEmptySubagentUsage,
  formatSubagentActivity,
  resolveSubagentSegmentOutcome,
  summarizeSubagentToolInput,
} from "./subagent-activity.js";

export {
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentLiveProgress,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  formatSubagentActivity,
  summarizeSubagentToolInput,
};

export const READONLY_SUBAGENT_TOOLS = ["read", "grep", "find", "ls"] as const;
export const SHELL_SUBAGENT_TOOLS = ["read", "grep", "find", "ls", "bash"] as const;
export const WRITE_SUBAGENT_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash"] as const;

export const SUBAGENT_ALWAYS_EXCLUDED_TOOLS = [
  "powershell",
  "codemode",
  "tool_search",
  "mcp__*",
  "subagent",
  "parallel_readonly_subagents",
] as const;

export const READONLY_SUBAGENT_EXCLUDED_TOOLS = [
  "bash",
  "powershell",
  "edit",
  "write",
  "codemode",
  "tool_search",
  "mcp__*",
  "subagent",
  "parallel_readonly_subagents",
] as const;

const READONLY_TOOL_SET = new Set<string>(READONLY_SUBAGENT_TOOLS);

export const DEFAULT_SUBAGENT_MAX_TURNS = 8;
export const HARD_MAX_SUBAGENT_TURNS = 20;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 120_000;
export const HARD_MAX_SUBAGENT_TIMEOUT_MS = 300_000;
const MIN_SUBAGENT_TIMEOUT_MS = 50;

export type SubagentEffortPolicy =
  | "session_override"
  | "profile_override"
  | "config_default"
  | "inherit_parent"
  | "default";

export interface SubagentBudget {
  maxTurns: number;
  timeoutMs: number;
}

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
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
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
}

export interface SubagentResult {
  status: SubagentRunStatus;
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

export function resolveSubagentBudget(input?: { maxTurns?: number; timeoutMs?: number }): SubagentBudget {
  const rawTurns = input?.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS;
  const maxTurns = Number.isFinite(rawTurns)
    ? Math.max(1, Math.min(HARD_MAX_SUBAGENT_TURNS, Math.floor(rawTurns)))
    : DEFAULT_SUBAGENT_MAX_TURNS;

  const rawTimeout = input?.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(MIN_SUBAGENT_TIMEOUT_MS, Math.min(HARD_MAX_SUBAGENT_TIMEOUT_MS, Math.floor(rawTimeout)))
    : DEFAULT_SUBAGENT_TIMEOUT_MS;

  return { maxTurns, timeoutMs };
}

export function isReadonlyToolAllowed(toolName: string): boolean {
  return READONLY_TOOL_SET.has(toolName);
}

export function resolveSubagentTools(capability: SubagentCapability): {
  tools: readonly string[];
  excludedTools: readonly string[];
} {
  if (capability === "write") {
    return {
      tools: WRITE_SUBAGENT_TOOLS,
      excludedTools: SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
    };
  }
  if (capability === "shell" || capability === "readonly-shell") {
    return {
      tools: SHELL_SUBAGENT_TOOLS,
      excludedTools: ["edit", "write", ...SUBAGENT_ALWAYS_EXCLUDED_TOOLS],
    };
  }
  return {
    tools: READONLY_SUBAGENT_TOOLS,
    excludedTools: READONLY_SUBAGENT_EXCLUDED_TOOLS,
  };
}

export function createSubagentIsolationSettings(): SettingsManager {
  return SettingsManager.inMemory(
    {
      packages: [],
      extensions: [],
      skills: [],
      prompts: [],
      themes: [],
    },
    { projectTrusted: false },
  );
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
  const effectiveReadonly = capability === "readonly-shell" || (request.readonlyModeEnabled ?? false);
  const decision = evaluateToolCallGuardrail(
    { toolName, input, cwd: request.cwd },
    effectiveGuardrails,
    { readonlyModeEnabled: effectiveReadonly, gitWriteAuthorizedOnce: false },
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

function createSubagentPolicyExtension(
  request: SubagentRequest,
  capability: SubagentCapability,
  allowedToolSet: ReadonlySet<string>,
  effectiveGuardrails: GuardrailsConfig,
  maxTurns: number,
  tracker: SubagentRunTracker,
  triggerAbort: () => void,
): (pi: ExtensionAPI) => void {
  const blockedToolCallIds = new Set<string>();
  const currentTurn = () => Math.min(maxTurns, tracker.turnsUsed + 1);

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
      return undefined;
    });

    pi.on("message_end", (event) => {
      if (tracker.activityLog.addMessageUsage(event.message)) {
        emitActivitySafe(request, { kind: "usage_update", turn: currentTurn(), maxTurns, usage: tracker.activityLog.getUsage() });
      }
    });

    pi.on("turn_start", () => {
      if (tracker.turnsUsed >= maxTurns) {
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
      if (tracker.turnsUsed >= maxTurns && hasToolFollowup) {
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
    return baseStreamFn(modelArg, contextArg, optionsArg);
  };
}

function resolveRunStatus(tracker: SubagentRunTracker, fallback: "completed" | "error"): SubagentRunStatus {
  if (tracker.turnBudgetExceeded) return "turn_budget_exceeded";
  if (tracker.timedOut) return "timeout";
  if (tracker.abortedByParent) return "aborted";
  return fallback;
}

function createSeededSessionManager(cwd: string, resumeMessages: ReadonlyArray<unknown> | undefined): SessionManager {
  const sessionManager = SessionManager.inMemory(cwd);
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

  const sessionManager = createSeededSessionManager(request.cwd, request.resumeMessages);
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
    gitWriteAuth: true,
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
