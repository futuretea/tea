import type { MessageUpdateEvent } from "@earendil-works/pi-coding-agent";
import { redactAndTruncateMultiline } from "./protocol.js";
import type { HcBridgeTransport } from "./transport.js";
import { MAX_STREAM_BLOCK_CHARS } from "./types.js";

interface PendingStreamBlock {
  readonly messageId: string;
  readonly blockIndex: number;
  text: string;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ExtractedTextUpdate {
  readonly blockIndex: number;
  readonly rawText: string;
  readonly isEnd: boolean;
  readonly partial: { responseId?: unknown; timestamp?: unknown } | undefined;
}

function extractTextUpdate(event: MessageUpdateEvent): ExtractedTextUpdate | null {
  const ame = event.assistantMessageEvent;
  if (!ame || (ame.type !== "text_delta" && ame.type !== "text_end")) return null;
  const blockIndex = ame.contentIndex;
  const block = ame.partial?.content?.[blockIndex];
  if (block && block.type === "text" && typeof block.text === "string") {
    return { blockIndex, rawText: block.text, isEnd: ame.type === "text_end", partial: ame.partial };
  }
  if (ame.type === "text_end" && typeof ame.content === "string") {
    return { blockIndex, rawText: ame.content, isEnd: true, partial: ame.partial };
  }
  return null;
}

export class StreamBlockTracker {
  private readonly transport: HcBridgeTransport;
  private readonly throttleMs: number;
  private readonly blocks = new Map<string, PendingStreamBlock>();
  private messageSeq = 0;

  constructor(transport: HcBridgeTransport, throttleMs: number) {
    this.transport = transport;
    this.throttleMs = Math.max(0, throttleMs);
  }

  resetSession(): void {
    this.messageSeq = 0;
    this.clear(false);
  }

  onMessageStart(message: unknown): void {
    if ((message as { role?: unknown } | undefined)?.role === "assistant") {
      this.messageSeq += 1;
    }
  }

  clear(flushDone: boolean): void {
    for (const entry of this.blocks.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (flushDone && this.transport.isConnected()) {
        this.transport.send({
          type: "message_block_update",
          messageId: entry.messageId,
          blockIndex: entry.blockIndex,
          text: entry.text,
          done: true,
        });
      }
    }
    this.blocks.clear();
  }

  handleMessageUpdate(event: MessageUpdateEvent): void {
    if (!this.transport.isConnected()) return;
    const update = extractTextUpdate(event);
    if (!update) return;

    const messageId = this.resolveMessageId(event.message, update.partial);
    const safeText = redactAndTruncateMultiline(update.rawText, MAX_STREAM_BLOCK_CHARS);
    const key = `${messageId}:${update.blockIndex}`;

    if (update.isEnd) {
      const existing = this.blocks.get(key);
      if (existing?.timer) clearTimeout(existing.timer);
      this.blocks.delete(key);
      this.transport.send({
        type: "message_block_update",
        messageId,
        blockIndex: update.blockIndex,
        text: safeText,
        done: true,
      });
      return;
    }
    this.queueDelta(key, messageId, update.blockIndex, safeText);
  }

  private queueDelta(key: string, messageId: string, blockIndex: number, safeText: string): void {
    let entry = this.blocks.get(key);
    if (!entry) {
      entry = { messageId, blockIndex, text: safeText, timer: null };
      this.blocks.set(key, entry);
    } else {
      entry.text = safeText;
    }
    if (entry.timer) return;
    const timer = setTimeout(() => {
      const cur = this.blocks.get(key);
      if (!cur) return;
      cur.timer = null;
      this.transport.send({
        type: "message_block_update",
        messageId: cur.messageId,
        blockIndex: cur.blockIndex,
        text: cur.text,
        done: false,
      });
    }, this.throttleMs);
    timer.unref?.();
    entry.timer = timer;
  }

  private resolveMessageId(
    message: unknown,
    partial: { responseId?: unknown; timestamp?: unknown } | undefined,
  ): string {
    const msg = message as { id?: unknown; responseId?: unknown; timestamp?: unknown } | undefined;
    if (typeof msg?.id === "string" && msg.id.trim()) return msg.id.trim();
    if (typeof msg?.responseId === "string" && msg.responseId.trim()) return msg.responseId.trim();
    if (typeof partial?.responseId === "string" && partial.responseId.trim()) return partial.responseId.trim();
    if (typeof msg?.timestamp === "number" && Number.isFinite(msg.timestamp)) return `msg-${msg.timestamp}`;
    if (typeof partial?.timestamp === "number" && Number.isFinite(partial.timestamp)) return `msg-${partial.timestamp}`;
    return `msg-${this.messageSeq || 1}`;
  }
}
