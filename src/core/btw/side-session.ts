import {
  type AgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ModelRuntime,
  SessionManager,
  buildSessionContext,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import type { GuardrailsConfig } from "../config-schema.js";
import { detectGitWriteSubcommand, evaluateToolCallGuardrail } from "../guardrails.js";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  READONLY_SUBAGENT_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  WRITE_SUBAGENT_TOOLS,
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
    | "turn_end"
    | "agent_end"
    | "error";
  readonly text?: string;
  readonly tool?: BtwToolEvent;
  readonly durationMs?: number;
  readonly steps?: number;
  readonly toolCalls?: number;
  readonly outcome?: "completed" | "aborted" | "error";
}

export interface BtwExchange {
  readonly user: string;
  readonly assistant: string;
}

export interface BtwGuardPolicy {
  readonly guardrails: GuardrailsConfig;
  readonly readonlyModeEnabled: boolean;
}

export interface CreateBtwSideSessionOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly mode: BtwThreadMode;
  readonly guardrails: GuardrailsConfig;
  readonly readonlyModeEnabled: boolean;
  readonly resolvePolicy?: () => BtwGuardPolicy;
  readonly model?: unknown;
  readonly modelRuntime?: ModelRuntime;
  readonly streamFn?: (...args: unknown[]) => unknown;
  readonly thinkingLevel?: string;
  readonly mainEntries?: ReadonlyArray<unknown>;
  readonly mainLeafId?: string | null;
  readonly onEvent?: (event: BtwStreamEvent) => void;
}

export interface BtwSideSession {
  readonly mode: BtwThreadMode;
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
    { readonlyModeEnabled: effectiveReadonly, gitWriteAuthorizedOnce: false },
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

function createBtwGuardExtension(options: {
  cwd: string;
  mode: BtwThreadMode;
  allowedTools: ReadonlySet<string>;
  getPolicy: () => BtwGuardPolicy;
}): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI) => {
    pi.on("tool_call", (event) => {
      const reason = evaluateBtwToolBlock({
        toolName: event.toolName,
        input: (event.input ?? {}) as Record<string, unknown>,
        cwd: options.cwd,
        mode: options.mode,
        allowedTools: options.allowedTools,
        policy: options.getPolicy(),
      });
      return reason ? { block: true, reason } : undefined;
    });
  };
}

function buildSeededBtwSessionManager(
  cwd: string,
  mode: BtwThreadMode,
  mainEntries?: ReadonlyArray<unknown>,
  mainLeafId?: string | null,
): SessionManager {
  const sm = SessionManager.inMemory(cwd);
  if (mode === "tangent" || !mainEntries || mainEntries.length === 0) return sm;
  try {
    const built = buildSessionContext(mainEntries as never, mainLeafId ?? null);
    for (const msg of built.messages) {
      sm.appendMessage(msg as never);
    }
    return sm;
  } catch {
    return sm;
  }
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
  turnStartedAt: number;
  turnSteps: number;
  turnToolCalls: number;
  currentAnswer: string;
}

function readLastAssistantOutcome(
  session: AgentSession,
  startIndex: number,
  fallbackAnswer: string,
): { text: string; outcome: "completed" | "aborted" | "error" } {
  for (let i = session.messages.length - 1; i >= startIndex; i -= 1) {
    const m = session.messages[i] as { role?: unknown; content?: unknown; stopReason?: unknown; errorMessage?: unknown };
    if (m?.role !== "assistant") continue;
    const text = extractTextBlocks(m.content).trim() || fallbackAnswer.trim();
    if (m.stopReason === "aborted") return { text, outcome: "aborted" };
    if (m.stopReason === "error") return { text: text || String(m.errorMessage ?? "Error"), outcome: "error" };
    return { text, outcome: "completed" };
  }
  return { text: fallbackAnswer.trim(), outcome: "completed" };
}

function subscribeBtwSessionEvents(
  session: AgentSession,
  run: BtwRunState,
  onEvent?: (event: BtwStreamEvent) => void,
): () => void {
  return session.subscribe((ev) => {
    if (run.disposed) return;
    if (ev.type === "message_update") {
      const ae = (ev as { assistantMessageEvent?: { type?: unknown; delta?: unknown } }).assistantMessageEvent;
      if (ae?.type === "text_delta" && typeof ae.delta === "string") {
        run.currentAnswer += ae.delta;
        if (!run.suppressEvents) onEvent?.({ kind: "text_delta", text: ae.delta });
      } else if (ae?.type === "thinking_delta" && typeof ae.delta === "string" && !run.suppressEvents) {
        onEvent?.({ kind: "thinking_delta", text: ae.delta });
      }
      return;
    }
    if (run.suppressEvents) return;
    if (ev.type === "tool_execution_start") {
      run.turnToolCalls += 1;
      onEvent?.({ kind: "tool", tool: { kind: "tool_start", toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args } });
    } else if (ev.type === "tool_execution_end") {
      onEvent?.({
        kind: "tool",
        tool: { kind: "tool_end", toolCallId: ev.toolCallId, toolName: ev.toolName, isError: ev.isError, diff: extractDiffFromResult(ev.result) },
      });
    } else if (ev.type === "turn_end") {
      run.turnSteps += 1;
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
  const turnStartMsgCount = session.messages.length;
  run.busy = true;
  run.suppressEvents = false;
  run.turnStartedAt = Date.now();
  run.turnSteps = 0;
  run.turnToolCalls = 0;
  run.currentAnswer = "";
  onEvent?.({ kind: "user", text: trimmed });
  try {
    await session.prompt(trimmed, { expandPromptTemplates: false });
    const { text, outcome } = readLastAssistantOutcome(session, turnStartMsgCount, run.currentAnswer);
    if (outcome === "completed" && text) exchanges.push({ user: trimmed, assistant: text });
    onEvent?.({
      kind: "agent_end",
      durationMs: Math.max(0, Date.now() - run.turnStartedAt),
      steps: Math.max(1, run.turnSteps),
      toolCalls: run.turnToolCalls,
      outcome,
    });
    return text;
  } catch (err) {
    onEvent?.({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    onEvent?.({
      kind: "agent_end",
      durationMs: Math.max(0, Date.now() - run.turnStartedAt),
      steps: Math.max(1, run.turnSteps),
      toolCalls: run.turnToolCalls,
      outcome: "error",
    });
    return "";
  } finally {
    run.busy = false;
  }
}

function buildBtwSessionHandle(
  session: AgentSession,
  mode: BtwThreadMode,
  onEvent?: (event: BtwStreamEvent) => void,
): BtwSideSession {
  const exchanges: BtwExchange[] = [];
  const run: BtwRunState = {
    busy: false,
    disposed: false,
    suppressEvents: false,
    turnStartedAt: 0,
    turnSteps: 0,
    turnToolCalls: 0,
    currentAnswer: "",
  };
  const unsub = subscribeBtwSessionEvents(session, run, onEvent);

  return {
    mode,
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
      const startIndex = session.messages.length;
      run.busy = true;
      run.suppressEvents = true;
      run.currentAnswer = "";
      try {
        await session.prompt(BTW_SUMMARIZE_PROMPT, { expandPromptTemplates: false });
        return readLastAssistantOutcome(session, startIndex, run.currentAnswer).text;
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

export async function createBtwSideSession(options: CreateBtwSideSessionOptions): Promise<BtwSideSession> {
  const settingsManager = createSubagentIsolationSettings();
  const { tools, excludeTools } = resolveBtwToolLists(options.mode);
  const allowedTools = new Set<string>(tools);
  const getPolicy = (): BtwGuardPolicy =>
    options.resolvePolicy
      ? options.resolvePolicy()
      : { guardrails: options.guardrails, readonlyModeEnabled: options.readonlyModeEnabled };
  const modeNote =
    options.mode === "readonly"
      ? "Mode: read-only (/btw:ask). Only read/grep/find/ls tools are available."
      : options.mode === "tangent"
        ? "Mode: contextless tangent (/btw:tangent)."
        : "Mode: contextual side conversation (/btw).";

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
    appendSystemPromptOverride: () => [`${BTW_SYSTEM_PROMPT}\n${modeNote}`],
    extensionFactories: [createBtwGuardExtension({ cwd: options.cwd, mode: options.mode, allowedTools, getPolicy })],
  });
  await loader.reload();

  const sessionManager = buildSeededBtwSessionManager(options.cwd, options.mode, options.mainEntries, options.mainLeafId);
  const created = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    modelRuntime: options.modelRuntime,
    model: options.model as never,
    thinkingLevel: options.thinkingLevel as never,
    tools,
    excludeTools,
    resourceLoader: loader,
    sessionManager,
    settingsManager,
  });
  if (options.streamFn) {
    (created.session.agent as unknown as { streamFunction: (...a: unknown[]) => unknown }).streamFunction = options.streamFn;
  }

  return buildBtwSessionHandle(created.session, options.mode, options.onEvent);
}

export function formatBtwHandoffThread(exchanges: ReadonlyArray<BtwExchange>): string {
  return exchanges.map((ex) => `User: ${ex.user}\nAssistant: ${ex.assistant}`).join("\n\n---\n\n");
}
