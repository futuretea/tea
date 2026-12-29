import type { AgentSession, AgentSessionEvent, UsageRecord } from "@earendil-works/pi-coding-agent";
import { toPiUsageRecord } from "../guard/session/usage-bridge.js";
import type { TurnUsageBreakdown } from "../tui/turn-telemetry.js";
import { TurnTelemetryTracker, hasAssistantDeltaContent } from "../tui/turn-telemetry-tracker.js";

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

export interface BtwRunState {
  busy: boolean;
  disposed: boolean;
  suppressEvents: boolean;
  syncMainOnTurn: boolean;
  readonly telemetry: TurnTelemetryTracker;
  currentAnswer: string;
  outcome: NonNullable<BtwStreamEvent["outcome"]>;
}

const BTW_SUMMARIZE_PROMPT =
  "Summarize our side conversation concisely. Preserve key decisions, findings, risks, and concrete next steps. Output only the summary.";

export function createInitialBtwRunState(): BtwRunState {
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

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: unknown } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"))
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("");
}

function extractDiffFromResult(result: unknown): string | undefined {
  const diff = (result as { details?: { diff?: unknown } } | undefined)?.details?.diff;
  return typeof diff === "string" && diff.length > 0 ? diff : undefined;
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

export function buildBtwSessionHandle(
  session: AgentSession,
  mode: BtwThreadMode,
  run: BtwRunState,
  onEvent?: (event: BtwStreamEvent) => void,
  onUsage?: (record: UsageRecord) => void,
  ownsModelRuntime = false,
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
      if (ownsModelRuntime && typeof session.modelRuntime?.dispose === "function") {
        void session.modelRuntime.dispose().catch(() => undefined);
      }
    },
  };
}
