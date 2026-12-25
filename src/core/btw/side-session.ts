import {
  type AgentSession,
  type AgentSessionEvent,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ModelRuntime,
  type ToolDefinition,
  type UsageRecord,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import {
  BTW_MAIN_SYNC_MESSAGE_TYPE,
  type BtwMainSessionSnapshot,
  BtwMainSyncTracker,
} from "./main-sync.js";
import type { GuardrailsConfig } from "../config-schema.js";
import type { PlanModeGuardState } from "../guard/plan-guard.js";
import { sanitizeOutboundContextEvent } from "../guard/context/message-sanitizer.js";
import { applyDefaultBashTimeout, detectGitWriteSubcommand, evaluateToolCallGuardrail } from "../guardrails.js";
import { toPiUsageRecord } from "../subagent/usage-bridge.js";
import type { TurnUsageBreakdown } from "../tui/turn-telemetry.js";
import { TurnTelemetryTracker, hasAssistantDeltaContent } from "../tui/turn-telemetry-tracker.js";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  READONLY_SUBAGENT_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  WRITE_SUBAGENT_TOOLS,
  clampEphemeralCacheRetention,
  createSubagentIsolationSettings,
} from "../subagent-policy.js";

export type BtwThreadMode = "contextual" | "readonly" | "tangent";

export interface BtwToolEvent {
  readonly kind: "tool_start" | "tool_end";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args?: unknown;
  readonly isError?: boolean;
  readonly diff?: string;
}

export interface BtwStreamEvent {
  readonly kind:
    | "user"
    | "thinking_delta"
    | "text_delta"
    | "tool"
    | "retry"
    | "turn_end"
    | "agent_end"
    | "error";
  readonly text?: string;
  readonly startedAt?: number;
  readonly tool?: BtwToolEvent;
  readonly durationMs?: number;
  readonly steps?: number;
  readonly toolCalls?: number;
  readonly outcome?: "completed" | "aborted" | "error";
  readonly ttftMs?: number;
  readonly finishedAt?: number;
  readonly tokensPerSec?: number;
  readonly usage?: TurnUsageBreakdown;
}

export interface BtwExchange {
  readonly user: string;
  readonly assistant: string;
}

export interface BtwGuardPolicy {
  readonly guardrails: GuardrailsConfig;
  readonly readonlyModeEnabled: boolean;
  readonly planMode?: PlanModeGuardState;
  readonly activeWorkflowRunPaths?: readonly string[];
}

export interface CreateBtwSideSessionOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly mode: BtwThreadMode;
  readonly guardrails: GuardrailsConfig;
  readonly readonlyModeEnabled: boolean;
  readonly planMode?: PlanModeGuardState;
  readonly activeWorkflowRunPaths?: readonly string[];
  readonly resolvePolicy?: () => BtwGuardPolicy;
  readonly model?: unknown;
  readonly modelRuntime?: ModelRuntime;
  readonly streamFn?: (...args: unknown[]) => unknown;
  readonly thinkingLevel?: string;
  readonly extraReadonlyTools?: ReadonlyArray<ToolDefinition<any, any, any>>;
  readonly parentSessionId?: string;
  readonly toolOutputClearing?: boolean;
  readonly mainEntries?: ReadonlyArray<unknown>;
  readonly mainLeafId?: string | null;
  readonly readMainSession?: () => BtwMainSessionSnapshot;
  readonly onEvent?: (event: BtwStreamEvent) => void;
  readonly onUsage?: (record: UsageRecord) => void;
}

export interface BtwSideSession {
  readonly mode: BtwThreadMode;
  readonly modelId: string | undefined;
  readonly thinkingLevel: string;
  ask(question: string): Promise<string>;
  abort(): Promise<void>;
  summarize(): Promise<string>;
  getExchanges(): BtwExchange[];
  getActiveToolNames(): string[];
  isBusy(): boolean;
  dispose(): void;
}

const BTW_SYSTEM_PROMPT = [
  "You are having a focused side conversation (BTW) with the user alongside their main working session.",
  "If main-session messages precede this conversation, treat them as read-only background context only.",
  "Answer concisely and directly. Do not claim to have completed main-session work unless asked.",
].join(" ");

const BTW_SUMMARIZE_PROMPT =
  "Summarize our side conversation concisely. Preserve key decisions, findings, risks, and concrete next steps. Output only the summary.";

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: unknown } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"))
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("");
}

function evaluateBtwToolBlock(args: {
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  teaHome: string;
  mode: BtwThreadMode;
  allowedTools: ReadonlySet<string>;
  policy: BtwGuardPolicy;
}): string | null {
  if (!args.allowedTools.has(args.toolName)) {
    return `[guard-btw-tool] Tool "${args.toolName}" is not permitted in BTW ${args.mode} mode.`;
  }
  const effectiveReadonly = args.mode === "readonly" || args.policy.readonlyModeEnabled;
  const decision = evaluateToolCallGuardrail(
    { toolName: args.toolName, input: args.input, cwd: args.cwd },
    args.policy.guardrails,
    {
      readonlyModeEnabled: effectiveReadonly,
      gitWriteAuthorizedOnce: false,
      activeWorkflowRunPaths: args.policy.activeWorkflowRunPaths,
      planMode: args.policy.planMode,
      teaHome: args.teaHome,
      ...(args.mode === "readonly" ? { readonlySource: "btw-readonly" as const } : {}),
    },
  );
  if (decision.action === "block") return decision.reason;
  if (args.toolName === "bash" || args.toolName === "powershell") {
    const cmd = typeof args.input.command === "string" ? args.input.command : "";
    if (cmd && detectGitWriteSubcommand(cmd).isGitCommit) {
      return '[guard-btw-git] Blocked "git commit" inside BTW side session.';
    }
  }
  return null;
}

const BTW_BOUNDARY_MESSAGE_TYPE = "tea-btw-boundary";

function createBtwGuardExtension(options: {
  cwd: string;
  teaHome: string;
  mode: BtwThreadMode;
  modeNote: string;
  hasParentSystemPrefix: boolean;
  allowedTools: ReadonlySet<string>;
  getPolicy: () => BtwGuardPolicy;
  shouldSyncMainSession: () => boolean;
  consumeMainSessionDelta: () => string | null;
}): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI) => {
    pi.on("context", (event) => sanitizeOutboundContextEvent(event));
    let boundaryInjected = false;
    pi.on("before_agent_start", () => {
      const parts: string[] = [];
      let customType = BTW_MAIN_SYNC_MESSAGE_TYPE;
      if (options.hasParentSystemPrefix && !boundaryInjected) {
        boundaryInjected = true;
        customType = BTW_BOUNDARY_MESSAGE_TYPE;
        parts.push(`[tea-btw]\n${BTW_SYSTEM_PROMPT}\n${options.modeNote}`);
      }
      if (options.shouldSyncMainSession()) {
        const delta = options.consumeMainSessionDelta();
        if (delta) parts.push(delta);
      }
      if (parts.length === 0) return undefined;
      return {
        message: {
          customType,
          content: parts.join("\n\n"),
          display: false,
        },
      };
    });
    pi.on("tool_call", (event) => {
      const reason = evaluateBtwToolBlock({
        toolName: event.toolName,
        input: (event.input ?? {}) as Record<string, unknown>,
        cwd: options.cwd,
        teaHome: options.teaHome,
        mode: options.mode,
        allowedTools: options.allowedTools,
        policy: options.getPolicy(),
      });
      if (reason) return { block: true, reason };
      applyDefaultBashTimeout(event.toolName, event.input as Record<string, unknown> | undefined);
      return undefined;
    });
  };
}

function resolveParentCacheSessionId(
  mode: BtwThreadMode,
  hasParentSystemPrefix: boolean,
  parentSessionId?: string,
): string | undefined {
  if (mode === "tangent" || !hasParentSystemPrefix) return undefined;
  const trimmed = parentSessionId?.trim();
  return trimmed ? trimmed : undefined;
}

export function applyBtwStreamOptions(optionsArg: unknown, parentCacheSessionId?: string): unknown {
  const clamped = clampEphemeralCacheRetention(optionsArg) as Record<string, unknown>;
  if (!parentCacheSessionId || clamped.cacheRetention === "none") return clamped;
  return {
    ...clamped,
    sessionId: parentCacheSessionId,
    disableContinuation: true,
  };
}

function wrapBtwStreamFn(
  baseStreamFn: (...args: unknown[]) => unknown,
  parentSystemMessageCount: number,
  parentCacheSessionId?: string,
): (...args: unknown[]) => unknown {
  return (modelArg: unknown, contextArg: unknown, optionsArg?: unknown) => {
    const streamOptions = applyBtwStreamOptions(optionsArg, parentCacheSessionId);
    if (parentSystemMessageCount <= 0 || !contextArg || typeof contextArg !== "object") {
      return baseStreamFn(modelArg, contextArg, streamOptions);
    }
    const ctxObj = contextArg as { messages?: unknown };
    if (!Array.isArray(ctxObj.messages)) {
      return baseStreamFn(modelArg, contextArg, streamOptions);
    }
    // Preserve parent leading system message(s) (sections + tools) verbatim and drop child-synthesized
    // system diffs so providers hit the parent prompt cache instead of rewriting token 0.
    let seenSystem = 0;
    const preservedMessages = ctxObj.messages.filter((msg) => {
      if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "system") return true;
      seenSystem += 1;
      return seenSystem <= parentSystemMessageCount;
    });
    return baseStreamFn(modelArg, { ...ctxObj, messages: preservedMessages }, streamOptions);
  };
}

function resolveBtwToolLists(mode: BtwThreadMode): { tools: string[]; excludeTools: string[] } {
  if (mode === "readonly") {
    return {
      tools: [...READONLY_SUBAGENT_TOOLS],
      excludeTools: [...READONLY_SUBAGENT_EXCLUDED_TOOLS],
    };
  }
  return {
    tools: [...WRITE_SUBAGENT_TOOLS],
    excludeTools: [...SUBAGENT_ALWAYS_EXCLUDED_TOOLS],
  };
}

function extractDiffFromResult(result: unknown): string | undefined {
  const diff = (result as { details?: { diff?: unknown } } | undefined)?.details?.diff;
  return typeof diff === "string" && diff.length > 0 ? diff : undefined;
}

interface BtwRunState {
  busy: boolean;
  disposed: boolean;
  suppressEvents: boolean;
  syncMainOnTurn: boolean;
  readonly telemetry: TurnTelemetryTracker;
  currentAnswer: string;
  outcome: NonNullable<BtwStreamEvent["outcome"]>;
}

function resetAttempt(run: BtwRunState): void {
  run.currentAnswer = "";
  run.outcome = "aborted";
}

function handleBtwAssistantEnd(
  message: Extract<AgentSessionEvent, { type: "message_end" }>["message"] & { role: "assistant" },
  run: BtwRunState,
  mode: BtwThreadMode,
  onEvent?: (event: BtwStreamEvent) => void,
  onUsage?: (record: UsageRecord) => void,
): void {
  const { content, stopReason, errorMessage, usage, provider, model } = message;
  const text = extractTextBlocks(content);
  if (text.startsWith(run.currentAnswer) && text.length > run.currentAnswer.length) {
    onEvent?.({ kind: "text_delta", text: text.slice(run.currentAnswer.length) });
  }
  run.currentAnswer = text.trim() || run.currentAnswer.trim();
  if (stopReason === "error" || stopReason === "length") {
    run.currentAnswer = stopReason === "length" ? "Response truncated at the model's output limit." : errorMessage ?? "Error";
    run.outcome = "error";
  } else if (stopReason === "stop") {
    run.outcome = "completed";
  }
  const record = toPiUsageRecord({
    kind: "btw",
    provider,
    model,
    usage,
    note: run.suppressEvents ? `btw:${mode}:summarize` : `btw:${mode}`,
  });
  if (record && onUsage) {
    try {
      onUsage(record);
    } catch (err) {
      void err;
    }
  }
}

function handleBtwMessage(
  ev: Extract<AgentSessionEvent, { type: "message_start" | "message_update" | "message_end" }>,
  run: BtwRunState,
  mode: BtwThreadMode,
  onEvent?: (event: BtwStreamEvent) => void,
  onUsage?: (record: UsageRecord) => void,
): void {
  if (ev.message.role !== "assistant") return;
  if (ev.type === "message_start") {
    resetAttempt(run);
    if (!run.suppressEvents) run.telemetry.onAssistantStart(Date.now());
    return;
  }
  if (ev.type === "message_update") {
    const delta = ev.assistantMessageEvent;
    if (!run.suppressEvents && hasAssistantDeltaContent(delta)) {
      run.telemetry.onAssistantDelta(Date.now());
    }
    if (delta.type === "text_delta") run.currentAnswer += delta.delta;
    if (delta.type === "text_delta" || delta.type === "thinking_delta") {
      onEvent?.({ kind: delta.type, text: delta.delta });
    }
    return;
  }
  if (!run.suppressEvents) run.telemetry.onAssistantEnd(Date.now(), ev.message.usage);
  handleBtwAssistantEnd(ev.message, run, mode, onEvent, onUsage);
}

function subscribeBtwSessionEvents(
  session: AgentSession,
  run: BtwRunState,
  mode: BtwThreadMode,
  onEvent?: (event: BtwStreamEvent) => void,
  onUsage?: (record: UsageRecord) => void,
): () => void {
  return session.subscribe((ev) => {
    if (run.disposed) return;
    if (ev.type === "message_start" || ev.type === "message_update" || ev.type === "message_end") {
      handleBtwMessage(ev, run, mode, run.suppressEvents ? undefined : onEvent, onUsage);
      return;
    }
    if (ev.type === "auto_retry_start") {
      resetAttempt(run);
      if (!run.suppressEvents) onEvent?.({ kind: "retry" });
      return;
    }
    if (run.suppressEvents) return;
    if (ev.type === "tool_execution_start") {
      run.telemetry.onToolStart(Date.now());
      onEvent?.({ kind: "tool", tool: { kind: "tool_start", toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args } });
    } else if (ev.type === "tool_execution_end") {
      onEvent?.({
        kind: "tool",
        tool: { kind: "tool_end", toolCallId: ev.toolCallId, toolName: ev.toolName, isError: ev.isError, diff: extractDiffFromResult(ev.result) },
      });
    } else if (ev.type === "turn_end") {
      run.telemetry.onStepEnd();
      onEvent?.({ kind: "turn_end" });
    }
  });
}

async function runBtwAskTurn(
  session: AgentSession,
  run: BtwRunState,
  exchanges: BtwExchange[],
  trimmed: string,
  onEvent?: (event: BtwStreamEvent) => void,
): Promise<string> {
  run.busy = true;
  run.syncMainOnTurn = true;
  const startedAt = Date.now();
  run.telemetry.startTurn(startedAt);
  resetAttempt(run);
  onEvent?.({ kind: "user", text: trimmed, startedAt });
  try {
    await session.prompt(trimmed, { expandPromptTemplates: false });
    const { currentAnswer: text, outcome } = run;
    if (outcome === "completed" && text) exchanges.push({ user: trimmed, assistant: text });
    if (outcome === "error") onEvent?.({ kind: "error", text });
    return text;
  } catch (err) {
    run.outcome = "error";
    onEvent?.({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    return "";
  } finally {
    run.syncMainOnTurn = false;
    run.busy = false;
    const summary = run.telemetry.finish(Date.now(), run.outcome);
    onEvent?.({
      kind: "agent_end",
      durationMs: summary?.durationMs ?? 0,
      steps: Math.max(1, summary?.steps ?? 1),
      toolCalls: summary?.toolCalls ?? 0,
      outcome: run.outcome,
      ...(summary?.ttftMs !== undefined ? { ttftMs: summary.ttftMs } : {}),
      ...(summary?.finishedAt !== undefined ? { finishedAt: summary.finishedAt } : {}),
      ...(summary?.tokensPerSec !== undefined ? { tokensPerSec: summary.tokensPerSec } : {}),
      ...(summary?.usage ? { usage: summary.usage } : {}),
    });
  }
}

function buildBtwSessionHandle(
  session: AgentSession,
  mode: BtwThreadMode,
  run: BtwRunState,
  onEvent?: (event: BtwStreamEvent) => void,
  onUsage?: (record: UsageRecord) => void,
): BtwSideSession {
  const exchanges: BtwExchange[] = [];
  const unsub = subscribeBtwSessionEvents(session, run, mode, onEvent, onUsage);

  return {
    mode,
    get modelId() { return session.model?.id; },
    get thinkingLevel() { return session.thinkingLevel; },
    isBusy: () => run.busy,
    getExchanges: () => [...exchanges],
    getActiveToolNames: () => session.getActiveToolNames(),
    async ask(question: string): Promise<string> {
      const trimmed = question.trim();
      if (!trimmed || run.disposed) return "";
      if (run.busy) throw new Error("BTW side session is already processing a turn.");
      return runBtwAskTurn(session, run, exchanges, trimmed, onEvent);
    },
    async abort(): Promise<void> {
      if (run.busy && !run.disposed) await session.abort();
    },
    async summarize(): Promise<string> {
      if (exchanges.length === 0 || run.disposed) return "";
      if (run.busy) throw new Error("BTW side session is already processing a turn.");
      run.busy = true;
      run.suppressEvents = true;
      resetAttempt(run);
      try {
        await session.prompt(BTW_SUMMARIZE_PROMPT, { expandPromptTemplates: false });
        if (run.outcome === "error") throw new Error(`BTW summary failed: ${run.currentAnswer}`);
        if (run.outcome === "aborted") throw new Error("BTW summary cancelled.");
        return run.currentAnswer;
      } finally {
        run.suppressEvents = false;
        run.busy = false;
      }
    },
    dispose(): void {
      if (run.disposed) return;
      run.disposed = true;
      unsub();
      session.dispose();
    },
  };
}

function resolveBtwModeNote(mode: BtwThreadMode, tools: readonly string[]): string {
  if (mode === "readonly") return `Mode: read-only (/btw ask). Only ${tools.join("/")} tools are available.`;
  if (mode === "tangent") return "Mode: contextless tangent (/btw tangent).";
  return "Mode: contextual side conversation (/btw).";
}

function createInitialBtwRunState(): BtwRunState {
  return {
    busy: false,
    disposed: false,
    suppressEvents: false,
    syncMainOnTurn: false,
    telemetry: new TurnTelemetryTracker(),
    currentAnswer: "",
    outcome: "aborted",
  };
}

function createMainSnapshotReader(options: CreateBtwSideSessionOptions): () => BtwMainSessionSnapshot | undefined {
  return () => {
    if (options.readMainSession) return options.readMainSession();
    if (options.mainEntries !== undefined) {
      return { entries: options.mainEntries, leafId: options.mainLeafId ?? null };
    }
    return undefined;
  };
}

export async function createBtwSideSession(options: CreateBtwSideSessionOptions): Promise<BtwSideSession> {
  const settingsManager = createSubagentIsolationSettings();
  const { tools: baseTools, excludeTools } = resolveBtwToolLists(options.mode);
  const extraNames = (options.extraReadonlyTools ?? []).map((t) => t.name);
  const tools = extraNames.length > 0 ? [...baseTools, ...extraNames] : baseTools;
  const allowedTools = new Set<string>(tools);
  const getPolicy = (): BtwGuardPolicy =>
    options.resolvePolicy
      ? options.resolvePolicy()
      : {
          guardrails: options.guardrails,
          readonlyModeEnabled: options.readonlyModeEnabled,
          planMode: options.planMode,
          activeWorkflowRunPaths: options.activeWorkflowRunPaths,
        };
  const modeNote = resolveBtwModeNote(options.mode, tools);
  const readMainSnapshot = createMainSnapshotReader(options);
  const syncTracker = new BtwMainSyncTracker(options.mode !== "tangent", options.toolOutputClearing ?? true);
  const seeded = syncTracker.seedSession(options.cwd, readMainSnapshot());
  const hasParentSystemPrefix = seeded.parentSystemMessageCount > 0;
  const run = createInitialBtwRunState();

  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    appendSystemPrompt: [],
    appendSystemPromptOverride: () => (hasParentSystemPrefix ? [] : [`${BTW_SYSTEM_PROMPT}\n${modeNote}`]),
    extensionFactories: [
      createBtwGuardExtension({
        cwd: options.cwd,
        teaHome: options.agentDir,
        mode: options.mode,
        modeNote,
        hasParentSystemPrefix,
        allowedTools,
        getPolicy,
        shouldSyncMainSession: () => run.syncMainOnTurn,
        consumeMainSessionDelta: () => syncTracker.consumeDelta(readMainSnapshot()),
      }),
    ],
  });
  await loader.reload();

  const created = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    modelRuntime: options.modelRuntime,
    model: options.model as never,
    thinkingLevel: options.thinkingLevel as never,
    tools,
    excludeTools,
    ...(options.extraReadonlyTools?.length ? { customTools: [...options.extraReadonlyTools] } : {}),
    resourceLoader: loader,
    sessionManager: seeded.sessionManager,
    settingsManager,
  });
  const parentCacheSessionId = resolveParentCacheSessionId(
    options.mode,
    hasParentSystemPrefix,
    options.parentSessionId,
  );
  const agentWithStream = created.session.agent as unknown as { streamFunction: (...a: unknown[]) => unknown };
  agentWithStream.streamFunction = wrapBtwStreamFn(
    options.streamFn ?? agentWithStream.streamFunction,
    seeded.parentSystemMessageCount,
    parentCacheSessionId,
  );

  return buildBtwSessionHandle(created.session, options.mode, run, options.onEvent, options.onUsage);
}

export function formatBtwHandoffThread(exchanges: ReadonlyArray<BtwExchange>): string {
  return exchanges.map((ex) => `User: ${ex.user}\nAssistant: ${ex.assistant}`).join("\n\n---\n\n");
}
