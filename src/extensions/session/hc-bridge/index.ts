import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isInteractiveTuiMode } from "../branch-state.js";
import {
  TEA_INTERACTION_CANCEL_EVENT,
  TEA_INTERACTION_REQUEST_EVENT,
  TEA_INTERACTION_RESPOND_EVENT,
  type TeaInteractionCancelPayload,
  type TeaInteractionRequest,
  type TeaInteractionRequestEnvelope,
} from "../interaction-validation.js";
import { TEA_TURN_SETTLED_EVENT, type TeaTurnSettledPayload } from "../turn-origin.js";
import { executeInboundCommand, sendCmdResult } from "./commands.js";
import {
  type SessionMetaOverrides,
  buildHelloMessage,
  buildSessionMetaMessage,
  parseInboundCommand,
  readLeafId,
  redactAndTruncateInline,
  redactAndTruncateMultiline,
  resolveHcBridgeActivation,
  sanitizeInteractionForWire,
  summarizeToolOutput,
  summarizeToolStart,
} from "./protocol.js";
import { StreamBlockTracker } from "./stream-blocks.js";
import { HcBridgeTransport } from "./transport.js";
import {
  HC_BRIDGE_CLAIMER_ID,
  type HcBridgeAgentStatus,
  type HcBridgeOptions,
  MAX_ERROR_CHARS,
  MAX_STREAM_BLOCK_CHARS,
} from "./types.js";

export type { HcBridgeOptions } from "./types.js";

const DEFAULT_STREAM_THROTTLE_MS = 50;

interface HcBridgeRuntime {
  readonly pi: ExtensionAPI;
  readonly pid: number;
  readonly hcTerminalId?: string;
  readonly explicitSocket: boolean;
  readonly claimedPending: Map<string, TeaInteractionRequest>;
  readonly busUnsubs: Array<() => void>;
  transport: HcBridgeTransport;
  streamTracker: StreamBlockTracker;
  lastCtx: ExtensionContext | null;
  isAgentRunning: boolean;
  lastEmittedStatus: HcBridgeAgentStatus | null;
}

function emitSafe(pi: ExtensionAPI, channel: string, payload: unknown): void {
  try {
    pi.events?.emit(channel, payload);
  } catch (err) {
    void err;
  }
}

function computeStatus(rt: HcBridgeRuntime): HcBridgeAgentStatus {
  if (rt.claimedPending.size > 0) return "blocked";
  return rt.isAgentRunning ? "running" : "idle";
}

function syncAgentState(rt: HcBridgeRuntime): void {
  const next = computeStatus(rt);
  if (!rt.transport.isConnected() || next === rt.lastEmittedStatus) return;
  rt.lastEmittedStatus = next;
  rt.transport.send({ type: "agent_state", status: next });
}

function pushSessionMeta(rt: HcBridgeRuntime, overrides?: SessionMetaOverrides): void {
  if (!rt.lastCtx || !rt.transport.isConnected()) return;
  rt.transport.send(buildSessionMetaMessage(rt.pi, rt.lastCtx, overrides));
}

function sendToolEvent(
  rt: HcBridgeRuntime,
  phase: "start" | "update" | "end",
  toolCallId: string,
  toolName: string,
  summary: string,
  isError: boolean,
): void {
  rt.transport.send({ type: "tool_event", toolCallId, toolName, phase, summary, isError });
}

function unsubscribeBus(rt: HcBridgeRuntime): void {
  while (rt.busUnsubs.length > 0) {
    const unsub = rt.busUnsubs.pop();
    try {
      unsub?.();
    } catch (err) {
      void err;
    }
  }
}

function handleInteractionRequest(rt: HcBridgeRuntime, raw: unknown): void {
  if (!rt.transport.isConnected()) return;
  const envReq = raw as TeaInteractionRequestEnvelope | undefined;
  if (!envReq?.request || typeof envReq.claim !== "function") return;
  if (!envReq.claim(HC_BRIDGE_CLAIMER_ID)) return;
  const safeReq = sanitizeInteractionForWire(envReq.request);
  rt.claimedPending.set(safeReq.requestId, safeReq);
  rt.transport.send({ type: "interaction_open", request: safeReq });
  syncAgentState(rt);
}

function handleInteractionCancel(rt: HcBridgeRuntime, raw: unknown): void {
  const payload = raw as TeaInteractionCancelPayload | undefined;
  if (!payload || typeof payload.requestId !== "string") return;
  if (!rt.claimedPending.delete(payload.requestId)) return;
  rt.transport.send({ type: "interaction_closed", requestId: payload.requestId, reason: payload.reason });
  syncAgentState(rt);
}

function handleTurnSettled(rt: HcBridgeRuntime, raw: unknown): void {
  const payload = raw as TeaTurnSettledPayload | undefined;
  if (!payload) return;
  rt.streamTracker.clear(true);
  rt.isAgentRunning = false;
  const leafId = readLeafId(rt.lastCtx);
  const safeText = redactAndTruncateMultiline(
    typeof payload.text === "string" ? payload.text : "",
    MAX_STREAM_BLOCK_CHARS,
  );
  const safeError =
    typeof payload.error === "string" && payload.error.trim()
      ? redactAndTruncateInline(payload.error, MAX_ERROR_CHARS)
      : undefined;
  rt.transport.send({
    type: "turn_settled",
    aborted: Boolean(payload.aborted),
    text: safeText,
    hasAssistantReply: Boolean(payload.hasAssistantReply),
    ...(safeError ? { error: safeError } : {}),
    ...(leafId ? { leafId } : {}),
  });
  syncAgentState(rt);
  pushSessionMeta(rt, { leafId });
}

function ensureBusSubscribed(rt: HcBridgeRuntime): void {
  if (rt.busUnsubs.length > 0 || typeof rt.pi.events?.on !== "function") return;
  rt.busUnsubs.push(rt.pi.events.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => handleInteractionRequest(rt, raw)));
  rt.busUnsubs.push(rt.pi.events.on(TEA_INTERACTION_CANCEL_EVENT, (raw) => handleInteractionCancel(rt, raw)));
  rt.busUnsubs.push(rt.pi.events.on(TEA_TURN_SETTLED_EVENT, (raw) => handleTurnSettled(rt, raw)));
}

function handleTransportDisconnect(rt: HcBridgeRuntime): void {
  rt.lastEmittedStatus = null;
  rt.streamTracker.clear(false);
  const inTui = rt.lastCtx !== null && isInteractiveTuiMode(rt.lastCtx);
  if (inTui || rt.claimedPending.size === 0) return;
  const pendingIds = [...rt.claimedPending.keys()];
  rt.claimedPending.clear();
  for (const requestId of pendingIds) {
    emitSafe(rt.pi, TEA_INTERACTION_RESPOND_EVENT, {
      requestId,
      kind: "declined",
      claimerId: HC_BRIDGE_CLAIMER_ID,
    });
  }
}

function clearPendingOnSessionStart(rt: HcBridgeRuntime): void {
  if (rt.claimedPending.size === 0) return;
  if (rt.transport.isConnected()) {
    for (const requestId of rt.claimedPending.keys()) {
      rt.transport.send({ type: "interaction_closed", requestId, reason: "session_reset" });
    }
  }
  rt.claimedPending.clear();
}

function bindSessionHooks(rt: HcBridgeRuntime): void {
  const { pi } = rt;
  pi.on("session_start", (_event, ctx) => {
    rt.lastCtx = ctx;
    rt.isAgentRunning = false;
    clearPendingOnSessionStart(rt);
    rt.streamTracker.resetSession();
    if (!rt.explicitSocket && !isInteractiveTuiMode(ctx)) {
      unsubscribeBus(rt);
      rt.transport.stop();
      rt.lastEmittedStatus = null;
      return;
    }
    ensureBusSubscribed(rt);
    if (rt.transport.isConnected()) {
      pushSessionMeta(rt);
      syncAgentState(rt);
    } else {
      rt.transport.start();
    }
  });
  pi.on("session_tree", (event, ctx) => {
    rt.lastCtx = ctx;
    pushSessionMeta(rt, { leafId: event.newLeafId });
    syncAgentState(rt);
  });
  pi.on("session_info_changed", (event, ctx) => {
    rt.lastCtx = ctx;
    pushSessionMeta(rt, { sessionNameOverride: event.name, hasSessionNameOverride: true });
  });
  pi.on("model_select", (event, ctx) => {
    rt.lastCtx = ctx;
    pushSessionMeta(rt, { modelOverride: event.model });
  });
  pi.on("thinking_level_select", (event, ctx) => {
    rt.lastCtx = ctx;
    pushSessionMeta(rt, { thinkingLevelOverride: event.level });
  });
  pi.on("session_shutdown", () => {
    rt.streamTracker.clear(false);
    unsubscribeBus(rt);
    rt.claimedPending.clear();
    rt.transport.stop();
    rt.lastCtx = null;
    rt.isAgentRunning = false;
    rt.lastEmittedStatus = null;
  });
}

function bindAgentAndToolHooks(rt: HcBridgeRuntime): void {
  const { pi } = rt;
  pi.on("agent_start", (_event, ctx) => {
    rt.lastCtx = ctx;
    rt.isAgentRunning = true;
    syncAgentState(rt);
  });
  const markIdle = (_event: unknown, ctx: ExtensionContext) => {
    rt.lastCtx = ctx;
    rt.isAgentRunning = false;
    rt.streamTracker.clear(true);
    syncAgentState(rt);
  };
  pi.on("agent_end", markIdle);
  pi.on("agent_settled", markIdle);
  pi.on("message_start", (event, ctx) => {
    rt.lastCtx = ctx;
    rt.streamTracker.onMessageStart(event.message);
  });
  pi.on("message_update", (event, ctx) => {
    rt.lastCtx = ctx;
    rt.streamTracker.handleMessageUpdate(event);
  });
  pi.on("tool_execution_start", (event, ctx) => {
    rt.lastCtx = ctx;
    sendToolEvent(rt, "start", event.toolCallId, event.toolName, summarizeToolStart(event.toolName, event.args), false);
  });
  pi.on("tool_execution_update", (event, ctx) => {
    rt.lastCtx = ctx;
    sendToolEvent(rt, "update", event.toolCallId, event.toolName, summarizeToolOutput(event.partialResult, event.args), false);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    rt.lastCtx = ctx;
    sendToolEvent(rt, "end", event.toolCallId, event.toolName, summarizeToolOutput(event.result), Boolean(event.isError));
  });
}

function bindLifecycleHooks(rt: HcBridgeRuntime): void {
  bindSessionHooks(rt);
  bindAgentAndToolHooks(rt);
}

export function registerHcBridgeExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  options?: HcBridgeOptions,
): void {
  const activation = resolveHcBridgeActivation(env);
  if (!activation.active) return;

  const rt: HcBridgeRuntime = {
    pi,
    pid: options?.pid ?? process.pid,
    hcTerminalId: activation.hcTerminalId,
    explicitSocket: activation.explicitSocket,
    claimedPending: new Map(),
    busUnsubs: [],
    transport: null as unknown as HcBridgeTransport,
    streamTracker: null as unknown as StreamBlockTracker,
    lastCtx: null,
    isAgentRunning: false,
    lastEmittedStatus: null,
  };

  rt.transport = new HcBridgeTransport({
    socketPath: activation.socketPath,
    reconnectMinMs: options?.reconnectMinMs,
    reconnectMaxMs: options?.reconnectMaxMs,
    onConnect: () => {
      if (!rt.lastCtx) return null;
      const status = computeStatus(rt);
      rt.lastEmittedStatus = status;
      return buildHelloMessage({
        pi: rt.pi,
        ctx: rt.lastCtx,
        pid: rt.pid,
        hcTerminalId: rt.hcTerminalId,
        status,
        pendingInteractions: [...rt.claimedPending.values()],
      });
    },
    onLine: (line) => {
      const parsed = parseInboundCommand(line);
      if (!parsed.ok) {
        if (parsed.id) sendCmdResult(rt.transport, parsed.id, false, parsed.error);
        return;
      }
      executeInboundCommand(
        {
          pi: rt.pi,
          transport: rt.transport,
          getLastCtx: () => rt.lastCtx,
          emitSafe: (ch, data) => emitSafe(rt.pi, ch, data),
        },
        parsed.command,
      );
    },
    onDisconnect: () => handleTransportDisconnect(rt),
  });
  rt.streamTracker = new StreamBlockTracker(rt.transport, options?.streamThrottleMs ?? DEFAULT_STREAM_THROTTLE_MS);

  bindLifecycleHooks(rt);
}
