/**
 * Shared read-only `context_with_system` / `turn_end` wire transcript observer.
 * Captures the exact outbound wire prefix (including leading `role: "system"` +
 * `toolsAdded`) for direct physical models so same-prefix compaction and
 * same-prefix prompt suggestions share one single-source observation hub.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isVirtualModelLike } from "../../core/config/routing/config.js";
import {
  type WireTranscriptSnapshot,
  hasLeadingSystemMessage,
} from "../../core/guard/session/wire-snapshot.js";
import { TEA_SHAKE_CHANGED_EVENT } from "../../core/guard/shake/types.js";

export interface WireSnapshotReader {
  getSnapshot(): WireTranscriptSnapshot | undefined;
}

function resolveSessionId(ctx: ExtensionContext): string {
  const id = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : "";
  return typeof id === "string" && id.trim() ? id.trim() : "unknown";
}

function captureSnapshot(
  pi: ExtensionAPI,
  event: unknown,
  ctx: ExtensionContext,
): WireTranscriptSnapshot | undefined {
  const active = ctx.model;
  if (!active || isVirtualModelLike(active)) return undefined;
  const messages = (event as { messages?: readonly unknown[] } | undefined)?.messages;
  if (!Array.isArray(messages) || messages.length === 0 || !hasLeadingSystemMessage(messages)) {
    return undefined;
  }
  const thinkingLevel = typeof pi.getThinkingLevel === "function" ? String(pi.getThinkingLevel() ?? "off") : "off";
  return {
    sessionId: resolveSessionId(ctx),
    modelKey: `${active.provider}/${active.id}`,
    thinkingLevel,
    capturedAtMs: Date.now(),
    messages: messages.slice(),
  };
}

function attachTurnEndTail(
  snapshot: WireTranscriptSnapshot | undefined,
  event: unknown,
  ctx: ExtensionContext,
): void {
  const active = ctx.model;
  if (!snapshot || !active || isVirtualModelLike(active)) return;
  if (snapshot.sessionId !== resolveSessionId(ctx) || snapshot.modelKey !== `${active.provider}/${active.id}`) {
    return;
  }
  const typed = event as {
    message?: { role?: unknown; stopReason?: unknown };
    toolResults?: readonly unknown[];
  } | undefined;
  const msg = typed?.message;
  if (!msg || msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") {
    return;
  }
  const tail: unknown[] = [msg];
  if (Array.isArray(typed?.toolResults) && typed.toolResults.length > 0) {
    tail.push(...typed.toolResults);
  }
  snapshot.turnEndMessages = tail;
}

/**
 * Registers the single read-only `context_with_system` observer and lifecycle
 * invalidators, returning a lightweight reader consumed by compaction and
 * prompt-suggestion extensions.
 */
export function registerWireSnapshotHub(pi: ExtensionAPI): WireSnapshotReader {
  let latestSnapshot: WireTranscriptSnapshot | undefined;
  let unsubShake: (() => void) | null = null;

  const clear = (): void => {
    latestSnapshot = undefined;
  };

  const subscribeShake = (): void => {
    if (unsubShake || typeof pi.events?.on !== "function") return;
    const unsub = pi.events.on(TEA_SHAKE_CHANGED_EVENT, clear);
    unsubShake = typeof unsub === "function" ? unsub : null;
  };

  subscribeShake();

  pi.on("session_start", () => {
    clear();
    subscribeShake();
  });
  pi.on("session_tree", clear);
  pi.on("session_compact", clear);
  pi.on("model_select", clear);
  pi.on("thinking_level_select", clear);
  pi.on("session_shutdown", () => {
    clear();
    unsubShake?.();
    unsubShake = null;
  });

  pi.on("context_with_system", (event, ctx) => {
    latestSnapshot = captureSnapshot(pi, event, ctx);
    // Strictly read-only: never mutate or return modified messages.
    return undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    attachTurnEndTail(latestSnapshot, event, ctx);
  });

  return {
    getSnapshot: () => latestSnapshot,
  };
}
