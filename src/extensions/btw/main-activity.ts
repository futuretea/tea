import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type BtwMainActivitySnapshot,
  type BtwMainInFlightTool,
  type BtwMainSessionSnapshot,
  formatBtwMainToolArgsSummary,
} from "../../core/btw/main-sync.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";

const MAX_ACTIVE_TOOLS = 8;
const MAX_STREAMING_BUFFER_CHARS = 4_000;
const KEEP_STREAMING_TAIL_CHARS = 2_000;

export class BtwMainActivityTracker {
  private busy = false;
  private readonly activeTools = new Map<string, BtwMainInFlightTool>();
  private streamingText = "";

  reset(): void {
    this.busy = false;
    this.activeTools.clear();
    this.streamingText = "";
  }

  onAgentStart(): void {
    this.busy = true;
    this.activeTools.clear();
    this.streamingText = "";
  }

  onAgentFinish(): void {
    this.reset();
  }

  onMessageStart(role: unknown): void {
    if (role === "assistant") {
      this.busy = true;
      this.streamingText = "";
    }
  }

  onMessageUpdate(role: unknown, assistantEvent: { type?: unknown; delta?: unknown } | undefined): void {
    if (role !== "assistant" || !assistantEvent) return;
    if (assistantEvent.type === "text_delta" && typeof assistantEvent.delta === "string") {
      this.busy = true;
      this.streamingText += assistantEvent.delta;
      if (this.streamingText.length > MAX_STREAMING_BUFFER_CHARS) {
        // Sanitize and redact before slicing so ANSI-wrapped or boundary-straddling secrets cannot leak (REVIEW.md #10).
        const cleaned = sanitizeTerminalMultilineText(this.streamingText, { tabReplacement: " " });
        this.streamingText = redactHighConfidenceSecrets(cleaned).text;
        if (this.streamingText.length > MAX_STREAMING_BUFFER_CHARS) {
          let start = this.streamingText.length - KEEP_STREAMING_TAIL_CHARS;
          const code = this.streamingText.charCodeAt(start);
          if (code >= 0xdc00 && code <= 0xdfff) start += 1;
          this.streamingText = this.streamingText.slice(start);
        }
      }
    }
  }

  onMessageEnd(role: unknown): void {
    if (role === "assistant") {
      this.streamingText = "";
    }
  }

  onToolStart(event: { toolCallId?: unknown; toolName?: unknown; args?: unknown }): void {
    if (typeof event.toolCallId !== "string" || !event.toolCallId) return;
    if (typeof event.toolName !== "string") return;
    const cleanName = sanitizeTerminalInlineText(event.toolName).trim();
    if (!cleanName) return;
    this.busy = true;
    if (!this.activeTools.has(event.toolCallId) && this.activeTools.size >= MAX_ACTIVE_TOOLS) {
      const oldestKey = this.activeTools.keys().next().value;
      if (oldestKey !== undefined) this.activeTools.delete(oldestKey);
    }
    const argsSummary = formatBtwMainToolArgsSummary(cleanName, event.args);
    this.activeTools.set(event.toolCallId, {
      toolCallId: event.toolCallId,
      toolName: cleanName,
      ...(argsSummary ? { argsSummary } : {}),
    });
  }

  onToolEnd(toolCallId: unknown): void {
    if (typeof toolCallId === "string" && toolCallId) {
      this.activeTools.delete(toolCallId);
    }
  }

  snapshot(): BtwMainActivitySnapshot {
    const trimmedStreaming = this.streamingText.trim();
    return {
      busy: this.busy,
      activeTools: [...this.activeTools.values()],
      ...(trimmedStreaming ? { streamingText: trimmedStreaming } : {}),
    };
  }
}

export function attachBtwMainActivityListeners(
  pi: ExtensionAPI,
  tracker: BtwMainActivityTracker,
  onContext?: (ctx: ExtensionContext) => void,
): void {
  pi.on("agent_start", (_event, ctx) => {
    onContext?.(ctx);
    tracker.onAgentStart();
  });
  pi.on("agent_end", (_event, ctx) => {
    onContext?.(ctx);
    tracker.onAgentFinish();
  });
  pi.on("agent_settled", (_event, ctx) => {
    onContext?.(ctx);
    tracker.onAgentFinish();
  });
  pi.on("message_start", (event, ctx) => {
    onContext?.(ctx);
    tracker.onMessageStart((event.message as { role?: unknown } | undefined)?.role);
  });
  pi.on("message_update", (event, ctx) => {
    onContext?.(ctx);
    tracker.onMessageUpdate(
      (event.message as { role?: unknown } | undefined)?.role,
      event.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined,
    );
  });
  pi.on("message_end", (event, ctx) => {
    onContext?.(ctx);
    tracker.onMessageEnd((event.message as { role?: unknown } | undefined)?.role);
  });
  pi.on("tool_execution_start", (event, ctx) => {
    onContext?.(ctx);
    tracker.onToolStart(event);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    onContext?.(ctx);
    tracker.onToolEnd(event.toolCallId);
  });
}

export function readBtwMainSessionSnapshot(
  ctx: ExtensionContext,
  tracker?: BtwMainActivityTracker,
): BtwMainSessionSnapshot {
  const sm = ctx.sessionManager as { getEntries?: () => unknown[]; getLeafId?: () => string | null } | undefined;
  const entries = typeof sm?.getEntries === "function" ? sm.getEntries() : [];
  const leafId = typeof sm?.getLeafId === "function" ? sm.getLeafId() : null;
  const activity = tracker?.snapshot();
  return {
    entries,
    leafId,
    ...(activity ? { activity } : {}),
  };
}
