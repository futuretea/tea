/**
 * Neutral read-only snapshot of Pi's outbound wire transcript (`context_with_system`
 * plus the latest `turn_end` assistant/toolResult tail). Shared by same-prefix
 * compaction and same-prefix prompt suggestions without cross-domain coupling.
 */

export const DEFAULT_WIRE_SNAPSHOT_TTL_MS = 10 * 60 * 1000;

export interface WireTranscriptSnapshot {
  readonly sessionId: string;
  readonly modelKey: string;
  readonly thinkingLevel: string;
  readonly capturedAtMs: number;
  readonly messages: readonly unknown[];
  turnEndMessages?: readonly unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns true when `snapshot` starts with Pi's leading `{ role: "system" }` message.
 */
export function hasLeadingSystemMessage(messages: readonly unknown[]): boolean {
  const first = messages[0];
  return isRecord(first) && first.role === "system";
}

/**
 * Returns true when the snapshot matches the active session, physical model,
 * thinking level, and TTL freshness window.
 */
export function matchesWireSnapshotContext(
  snapshot: WireTranscriptSnapshot | undefined,
  expected: {
    readonly sessionId: string;
    readonly modelKey: string;
    readonly thinkingLevel: string;
    readonly nowMs?: number;
    readonly ttlMs?: number;
  },
): snapshot is WireTranscriptSnapshot {
  if (!snapshot) return false;
  if (!hasLeadingSystemMessage(snapshot.messages)) return false;
  if (snapshot.sessionId !== expected.sessionId) return false;
  if (snapshot.modelKey !== expected.modelKey) return false;
  if (snapshot.thinkingLevel !== expected.thinkingLevel) return false;
  const nowMs = expected.nowMs ?? Date.now();
  const ttlMs = expected.ttlMs ?? DEFAULT_WIRE_SNAPSHOT_TTL_MS;
  return nowMs - snapshot.capturedAtMs <= ttlMs;
}

/**
 * Combines the captured `context_with_system` prefix with the latest `turn_end`
 * assistant/toolResult tail (when present).
 */
export function buildWireSnapshotMessages(snapshot: WireTranscriptSnapshot): unknown[] {
  return snapshot.turnEndMessages && snapshot.turnEndMessages.length > 0
    ? [...snapshot.messages, ...snapshot.turnEndMessages]
    : [...snapshot.messages];
}

/**
 * Returns true when the trailing message is an assistant message with `toolCall`
 * parts that have not yet been answered by following `toolResult` messages.
 */
export function hasOpenTrailingToolCalls(messages: readonly unknown[]): boolean {
  const last = messages.at(-1);
  if (!isRecord(last) || last.role !== "assistant" || !Array.isArray(last.content)) return false;
  return last.content.some((part) => isRecord(part) && part.type === "toolCall");
}

/**
 * Returns true when the transcript ends with a closed assistant turn (no open
 * `toolCall` parts and non-error/non-aborted stopReason when present).
 */
export function endsWithClosedAssistantTurn(messages: readonly unknown[]): boolean {
  const last = messages.at(-1);
  if (!isRecord(last) || last.role !== "assistant") return false;
  if (last.stopReason === "aborted" || last.stopReason === "error") return false;
  return !hasOpenTrailingToolCalls(messages);
}

/**
 * Conservative CJK-aware token estimate for serialized wire transcript messages.
 */
export function estimateWireTranscriptTokens(messages: readonly unknown[]): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const msg of messages) {
    let serialized: string;
    try {
      serialized = JSON.stringify(msg) ?? "";
    } catch {
      serialized = "";
    }
    for (let i = 0; i < serialized.length; i += 1) {
      if (serialized.charCodeAt(i) <= 0x7f) ascii += 1;
      else nonAscii += 1;
    }
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}
