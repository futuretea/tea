import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { classifyAssistantMessageText } from "../../core/guard/stream/message-phase.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";

export const TEA_TURN_ORIGIN_EVENT = "tea:turn-origin";
export const TEA_TURN_SETTLED_EVENT = "tea:turn-settled";

const MAX_ORIGIN_FIELD_CHARS = 256;
const MAX_PENDING_ORIGINS = 32;
const PENDING_ORIGIN_TTL_MS = 30_000;

export interface TeaTurnOrigin {
  readonly channel: string;
  readonly account: string;
  readonly chatId: string;
  readonly senderId?: string;
  readonly threadId?: string;
  readonly messageId?: string;
  readonly requestId?: string;
}

export interface TeaTurnOriginEnqueuePayload {
  readonly action?: "enqueue" | "clear";
  readonly origin?: unknown;
  /** Exact text passed to `pi.sendUserMessage(text, ...)`, preventing internal sends from stealing orphaned origins. */
  readonly text?: unknown;
}

export interface TeaTurnSettledPayload {
  readonly origin?: TeaTurnOrigin;
  readonly aborted: boolean;
  readonly text: string;
  readonly hasAssistantReply: boolean;
  readonly error?: string;
}

export interface TeaTurnOriginTracker {
  getActiveOrigin(): TeaTurnOrigin | undefined;
  enqueueOrigin(origin: TeaTurnOrigin, text: string): void;
  dispose(): void;
}

interface PendingOriginEntry {
  readonly origin: TeaTurnOrigin;
  readonly text: string;
  readonly enqueuedAt: number;
}

interface TurnOriginRuntimeState {
  pendingOrigins: PendingOriginEntry[];
  pendingStartOrigin: TeaTurnOrigin | undefined;
  queuedSteerOrigins: Array<TeaTurnOrigin | undefined>;
  queuedFollowUpOrigins: Array<TeaTurnOrigin | undefined>;
  awaitingInitialMessageStart: boolean;
  turnBoundaryPassed: boolean;
  activeOrigin: TeaTurnOrigin | undefined;
  lastFinalAnswerText: string;
  lastCommentaryText: string;
  hasAssistantReply: boolean;
  lastAssistantError: string | undefined;
  unsubOriginBus: (() => void) | null;
}

function readOriginField(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = sanitizeTerminalInlineText(raw).trim();
  if (!clean || clean.length > MAX_ORIGIN_FIELD_CHARS) return undefined;
  return clean;
}

export function normalizeTeaTurnOrigin(raw: unknown): TeaTurnOrigin | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const channel = readOriginField(rec.channel);
  const account = readOriginField(rec.account);
  const chatId = readOriginField(rec.chatId);
  if (!channel || !account || !chatId) return undefined;
  const senderId = readOriginField(rec.senderId);
  const threadId = readOriginField(rec.threadId);
  const messageId = readOriginField(rec.messageId);
  const requestId = readOriginField(rec.requestId);
  return {
    channel,
    account,
    chatId,
    ...(senderId ? { senderId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

function extractCustomMessageOrigin(message: unknown): TeaTurnOrigin | undefined {
  if (!message || typeof message !== "object") return undefined;
  const details = (message as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  return normalizeTeaTurnOrigin((details as Record<string, unknown>).teaOrigin);
}

function extractAssistantError(rec: { stopReason?: unknown; errorMessage?: unknown }): string | undefined {
  if (rec.stopReason !== "error") return undefined;
  const rawErr =
    typeof rec.errorMessage === "string" && rec.errorMessage.trim()
      ? rec.errorMessage
      : "Turn failed";
  // Redact BEFORE flattening newlines so truncated multi-line PEM keys are fully scrubbed.
  const redacted = redactHighConfidenceSecrets(rawErr).text;
  return sanitizeTerminalInlineText(redacted).trim() || "Turn failed";
}

function extractAssistantSummary(message: unknown): {
  readonly finalText?: string;
  readonly commentaryText?: string;
  readonly error?: string;
} | null {
  if (!message || typeof message !== "object") return null;
  const rec = message as {
    role?: unknown;
    content?: unknown;
    stopReason?: unknown;
    errorMessage?: unknown;
  };
  if (rec.role !== "assistant") return null;
  const classified = classifyAssistantMessageText(rec);
  const rawFinal = classified.finalAnswerText ?? (!classified.hasToolCalls ? classified.unphasedText : undefined);
  const rawCommentary =
    classified.commentaryText ?? (classified.hasToolCalls ? classified.unphasedText : undefined);
  const finalText = rawFinal ? redactHighConfidenceSecrets(rawFinal).text : undefined;
  const commentaryText = rawCommentary ? redactHighConfidenceSecrets(rawCommentary).text : undefined;
  const error = extractAssistantError(rec);
  return {
    ...(finalText ? { finalText } : {}),
    ...(commentaryText ? { commentaryText } : {}),
    ...(error ? { error } : {}),
  };
}

function pruneExpiredPending(state: TurnOriginRuntimeState, now: () => number): void {
  if (state.pendingOrigins.length === 0) return;
  const cutoff = now() - PENDING_ORIGIN_TTL_MS;
  state.pendingOrigins = state.pendingOrigins.filter((entry) => entry.enqueuedAt >= cutoff);
}

function enqueueMatchedOrigin(
  state: TurnOriginRuntimeState,
  now: () => number,
  origin: TeaTurnOrigin,
  text: string,
): void {
  pruneExpiredPending(state, now);
  if (state.pendingOrigins.length >= MAX_PENDING_ORIGINS) state.pendingOrigins.shift();
  state.pendingOrigins.push({ origin, text, enqueuedAt: now() });
}

function consumeMatchingPendingOrigin(
  state: TurnOriginRuntimeState,
  now: () => number,
  text: string,
): TeaTurnOrigin | undefined {
  pruneExpiredPending(state, now);
  const idx = state.pendingOrigins.findIndex((entry) => entry.text === text);
  if (idx < 0) return undefined;
  const [matched] = state.pendingOrigins.splice(idx, 1);
  return matched?.origin;
}

function resetRunAccumulators(state: TurnOriginRuntimeState): void {
  state.lastFinalAnswerText = "";
  state.lastCommentaryText = "";
  state.hasAssistantReply = false;
  state.lastAssistantError = undefined;
  state.turnBoundaryPassed = false;
}

function resetAllOriginState(state: TurnOriginRuntimeState): void {
  state.pendingOrigins = [];
  state.pendingStartOrigin = undefined;
  state.queuedSteerOrigins = [];
  state.queuedFollowUpOrigins = [];
  state.awaitingInitialMessageStart = false;
  state.activeOrigin = undefined;
  resetRunAccumulators(state);
}

function handleOriginBusPayload(
  state: TurnOriginRuntimeState,
  now: () => number,
  raw: unknown,
): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const payload = raw as TeaTurnOriginEnqueuePayload;
  if (payload.action === "clear") {
    state.pendingOrigins = [];
    state.pendingStartOrigin = undefined;
    return;
  }
  if (payload.action !== undefined && payload.action !== "enqueue") return;
  if (typeof payload.text !== "string") return;
  const origin = normalizeTeaTurnOrigin(payload.origin);
  if (!origin) return;
  enqueueMatchedOrigin(state, now, origin, payload.text);
}

function handleOriginInput(
  state: TurnOriginRuntimeState,
  now: () => number,
  event: { readonly source: string; readonly text: string; readonly streamingBehavior?: "steer" | "followUp" },
): void {
  const origin =
    event.source === "extension" ? consumeMatchingPendingOrigin(state, now, event.text) : undefined;
  if (!event.streamingBehavior) {
    state.pendingStartOrigin = origin;
  } else if (event.streamingBehavior === "steer") {
    state.queuedSteerOrigins.push(origin);
  } else {
    state.queuedFollowUpOrigins.push(origin);
  }
}

const TURN_RESET_CUSTOM_TYPES = new Set([
  "tea-gate-remediation",
  "tea-announced-next-step-nudge",
]);

function handleOriginMessageStart(state: TurnOriginRuntimeState, message: unknown): void {
  const rec = message as { role?: unknown; customType?: unknown } | undefined;
  const role = rec?.role;
  if (state.awaitingInitialMessageStart && (role === "user" || role === "custom")) {
    state.awaitingInitialMessageStart = false;
    return;
  }
  if (role === "user") {
    state.turnBoundaryPassed = true;
    if (state.queuedSteerOrigins.length > 0) {
      state.activeOrigin = state.queuedSteerOrigins.shift();
    } else if (state.queuedFollowUpOrigins.length > 0) {
      state.activeOrigin = state.queuedFollowUpOrigins.shift();
    } else {
      state.activeOrigin = undefined;
    }
    return;
  }
  if (role === "custom") {
    const customOrigin = extractCustomMessageOrigin(message);
    if (customOrigin) {
      state.activeOrigin = customOrigin;
      state.turnBoundaryPassed = true;
    } else if (typeof rec?.customType === "string" && TURN_RESET_CUSTOM_TYPES.has(rec.customType)) {
      state.turnBoundaryPassed = true;
    }
  }
}

function handleOriginMessageEnd(state: TurnOriginRuntimeState, message: unknown): void {
  const summary = extractAssistantSummary(message);
  if (!summary) return;
  if (state.turnBoundaryPassed) {
    resetRunAccumulators(state);
  }
  if (summary.finalText !== undefined) {
    state.lastFinalAnswerText = summary.finalText;
    state.lastCommentaryText = "";
    state.hasAssistantReply = true;
  } else if (summary.commentaryText !== undefined) {
    state.lastCommentaryText = summary.commentaryText;
    state.hasAssistantReply = true;
  }
  // Always overwrite so a successful retry clears a prior transient error.
  state.lastAssistantError = summary.error;
}

function handleOriginAgentSettled(
  pi: ExtensionAPI,
  state: TurnOriginRuntimeState,
  aborted: boolean,
): void {
  if (aborted && state.turnBoundaryPassed) {
    resetRunAccumulators(state);
  }
  const payload: TeaTurnSettledPayload = {
    ...(state.activeOrigin ? { origin: state.activeOrigin } : {}),
    aborted,
    text: state.lastFinalAnswerText || state.lastCommentaryText,
    hasAssistantReply: state.hasAssistantReply,
    ...(state.lastAssistantError ? { error: state.lastAssistantError } : {}),
  };
  state.activeOrigin = undefined;
  state.queuedSteerOrigins = [];
  state.queuedFollowUpOrigins = [];
  state.awaitingInitialMessageStart = false;
  resetRunAccumulators(state);
  try {
    pi.events?.emit(TEA_TURN_SETTLED_EVENT, payload);
  } catch (err) {
    void err;
  }
}

function bindOriginRunHooks(
  pi: ExtensionAPI,
  state: TurnOriginRuntimeState,
  now: () => number,
): void {
  pi.on("input", (event) => {
    handleOriginInput(state, now, event);
    return undefined;
  });

  pi.on("before_agent_start", (event) => {
    resetRunAccumulators(state);
    state.queuedSteerOrigins = [];
    state.queuedFollowUpOrigins = [];
    state.awaitingInitialMessageStart = true;
    if (event.messageType === "custom") {
      state.activeOrigin = extractCustomMessageOrigin(event.message);
      return undefined;
    }
    state.activeOrigin = state.pendingStartOrigin;
    state.pendingStartOrigin = undefined;
    return undefined;
  });

  pi.on("message_start", (event) => handleOriginMessageStart(state, event.message));
  pi.on("message_end", (event) => handleOriginMessageEnd(state, event.message));
  pi.on("agent_settled", (event) => handleOriginAgentSettled(pi, state, Boolean(event.aborted)));
}

export function registerTurnOriginTracker(
  pi: ExtensionAPI,
  options?: { readonly now?: () => number },
): TeaTurnOriginTracker {
  const now = options?.now ?? Date.now;
  const state: TurnOriginRuntimeState = {
    pendingOrigins: [],
    pendingStartOrigin: undefined,
    queuedSteerOrigins: [],
    queuedFollowUpOrigins: [],
    awaitingInitialMessageStart: false,
    turnBoundaryPassed: false,
    activeOrigin: undefined,
    lastFinalAnswerText: "",
    lastCommentaryText: "",
    hasAssistantReply: false,
    lastAssistantError: undefined,
    unsubOriginBus: null,
  };

  const ensureBusSubscribed = () => {
    if (state.unsubOriginBus || typeof pi.events?.on !== "function") return;
    state.unsubOriginBus = pi.events.on(TEA_TURN_ORIGIN_EVENT, (raw) =>
      handleOriginBusPayload(state, now, raw),
    );
  };

  const unsubscribeBus = () => {
    const unsub = state.unsubOriginBus;
    state.unsubOriginBus = null;
    try {
      unsub?.();
    } catch (err) {
      void err;
    }
  };

  ensureBusSubscribed();
  pi.on("session_start", () => {
    resetAllOriginState(state);
    ensureBusSubscribed();
  });
  pi.on("session_tree", () => resetAllOriginState(state));
  pi.on("session_shutdown", () => {
    resetAllOriginState(state);
    unsubscribeBus();
  });
  bindOriginRunHooks(pi, state, now);

  return {
    getActiveOrigin: () => state.activeOrigin,
    enqueueOrigin: (origin, text) => {
      const normalized = normalizeTeaTurnOrigin(origin);
      if (normalized) enqueueMatchedOrigin(state, now, normalized, text);
    },
    dispose: () => {
      resetAllOriginState(state);
      unsubscribeBus();
    },
  };
}
