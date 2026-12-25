import type { SubagentCapability } from "../config-schema.js";
import {
  MAX_SUBAGENT_STORED_STEPS,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  mergeSubagentUsages,
} from "./activity-log.js";

export const MAX_SUBAGENT_HISTORY_ENTRIES = 12;

export interface SubagentRunHistoryEntry {
  id: string;
  role: string;
  agent?: string;
  capability: SubagentCapability;
  cwd: string;
  model?: string;
  effort?: string;
  prompt: string;
  status: string;
  summary: string;
  turnsUsed: number;
  durationMs: number;
  toolCalls: number;
  usage: SubagentUsageTotals;
  steps: SubagentStepRecord[];
  mutated: boolean;
  resumedCount: number;
  completedAt: number;
  sessionId?: string;
  messages: unknown[];
}

export function extractAssistantSummary(messages: ReadonlyArray<unknown>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (typeof msg !== "object" || msg === null) continue;
    const record = msg as { role?: unknown; content?: unknown };
    if (record.role !== "assistant" || !Array.isArray(record.content)) continue;
    const texts: string[] = [];
    for (const block of record.content) {
      if (typeof block === "object" && block !== null) {
        const b = block as { type?: unknown; text?: unknown };
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          texts.push(b.text.trim());
        }
      }
    }
    if (texts.length > 0) return texts.join("\n");
  }
  return "";
}

export function extractAssistantErrorMessage(messages: ReadonlyArray<unknown>): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const rec = msg as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
    if (rec.role !== "assistant") continue;
    if (rec.stopReason === "error") {
      return typeof rec.errorMessage === "string" && rec.errorMessage.trim()
        ? rec.errorMessage.trim()
        : "Subagent model call failed.";
    }
    return undefined;
  }
  return undefined;
}

export function resolveSubagentSegmentOutcome(args: {
  rawStatus: "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error";
  sessionMessages: ReadonlyArray<unknown> | undefined;
  seededMessageCount: number;
  err: unknown;
}): {
  status: "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error";
  summary: string;
  error?: string;
  messages?: unknown[];
} {
  const { rawStatus, sessionMessages, seededMessageCount, err } = args;
  if (!sessionMessages) {
    const error = rawStatus === "error" ? (err instanceof Error ? err.message : String(err ?? "Subagent failed.")) : undefined;
    return { status: rawStatus, summary: "", error };
  }
  const segmentMessages = sessionMessages.length >= seededMessageCount ? sessionMessages.slice(seededMessageCount) : sessionMessages;
  const assistantError = rawStatus === "completed" ? extractAssistantErrorMessage(segmentMessages) : undefined;
  const status = assistantError ? "error" : rawStatus;
  const fallbackErr = err instanceof Error ? err.message : err !== undefined ? String(err) : "Subagent failed.";
  return {
    status,
    summary: extractAssistantSummary(segmentMessages),
    error: status === "error" ? assistantError ?? fallbackErr : undefined,
    messages: extractResumableMessages(sessionMessages),
  };
}

function isAssistantIncompleteForResume(msg: {
  role?: unknown;
  stopReason?: unknown;
  content?: unknown;
}): boolean {
  if (msg.role !== "assistant") return false;
  if (
    msg.stopReason === "toolUse" ||
    msg.stopReason === "aborted" ||
    msg.stopReason === "error" ||
    msg.stopReason === "pending"
  ) {
    return true;
  }
  if (Array.isArray(msg.content)) {
    return msg.content.some(
      (part) => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "toolCall",
    );
  }
  return false;
}

function collectStrictToolCallIds(content: unknown): Set<string> | null {
  if (!Array.isArray(content)) return null;
  const callIds = new Set<string>();
  for (const part of content) {
    if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "toolCall") continue;
    const id = (part as { id?: unknown }).id;
    if (typeof id !== "string" || !id || callIds.has(id)) return null;
    callIds.add(id);
  }
  return callIds.size > 0 ? callIds : null;
}

const ABORTED_OR_ERROR_STOP_REASONS = new Set<unknown>(["error", "aborted", "pending"]);

function collectTrailingToolResultIds(
  valid: ReadonlyArray<unknown>,
): { resultIds: Set<string>; assistantIndex: number } | null {
  let idx = valid.length - 1;
  const resultIds = new Set<string>();
  while (idx >= 0 && (valid[idx] as { role?: unknown }).role === "toolResult") {
    const id = (valid[idx] as { toolCallId?: unknown }).toolCallId;
    if (typeof id !== "string" || !id || resultIds.has(id)) return null;
    resultIds.add(id);
    idx -= 1;
  }
  return resultIds.size > 0 && idx >= 0 ? { resultIds, assistantIndex: idx } : null;
}

function hasCompleteTrailingToolTurn(valid: ReadonlyArray<unknown>): boolean {
  const trailing = collectTrailingToolResultIds(valid);
  if (!trailing) return false;
  const assistant = valid[trailing.assistantIndex] as { role?: unknown; stopReason?: unknown; content?: unknown };
  if (assistant.role !== "assistant" || ABORTED_OR_ERROR_STOP_REASONS.has(assistant.stopReason)) return false;
  const callIds = collectStrictToolCallIds(assistant.content);
  if (!callIds || callIds.size !== trailing.resultIds.size) return false;
  for (const id of callIds) {
    if (!trailing.resultIds.has(id)) return false;
  }
  return true;
}

function isValidResumableTail(valid: ReadonlyArray<unknown>): boolean {
  if (valid.length === 0) return false;
  const tail = valid[valid.length - 1] as { role?: unknown; stopReason?: unknown; content?: unknown };
  if (tail.role === "assistant" && !isAssistantIncompleteForResume(tail)) return true;
  if (tail.role === "toolResult") return hasCompleteTrailingToolTurn(valid);
  return false;
}

export function extractResumableMessages(rawMessages: ReadonlyArray<unknown>): unknown[] {
  const valid: unknown[] = [];
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== "object") continue;
    const role = (raw as { role?: unknown }).role;
    if (role === "system" || role === "user" || role === "assistant" || role === "toolResult") {
      valid.push(raw);
    }
  }
  // Drop trailing incomplete turns (errored/aborted assistant, unanswered or partially answered
  // tool calls, or orphaned user prompts) while preserving complete assistant(toolCall)+toolResult
  // chains so mid-run aborts/errors can resume without losing prior tool progress.
  while (valid.length > 0 && !isValidResumableTail(valid)) {
    valid.pop();
  }
  if (!valid.some((msg) => (msg as { role?: unknown }).role !== "system")) return [];
  return valid;
}

function normalizeHistorySlug(role: string): string {
  const cleaned = role.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "subagent";
}

export class SubagentRunHistoryStore {
  private readonly maxEntries: number;
  private readonly entries: SubagentRunHistoryEntry[] = [];
  private sequence = 0;

  constructor(maxEntries: number = MAX_SUBAGENT_HISTORY_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  record(input: Omit<SubagentRunHistoryEntry, "id" | "resumedCount">): SubagentRunHistoryEntry {
    this.sequence += 1;
    const id = `${normalizeHistorySlug(input.role)}-${this.sequence}`;
    const entry: SubagentRunHistoryEntry = {
      ...input,
      id,
      resumedCount: 0,
      usage: { ...input.usage },
      steps: input.steps.map((s) => ({ ...s })),
      messages: [...input.messages],
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
    return entry;
  }

  updateResumed(
    id: string,
    patch: Omit<SubagentRunHistoryEntry, "id" | "role" | "agent" | "cwd" | "resumedCount">,
  ): SubagentRunHistoryEntry | undefined {
    const normalized = id.trim().replace(/^#/, "").toLowerCase();
    if (!normalized) return undefined;
    const idx = this.entries.findIndex((e) => e.id.toLowerCase() === normalized);
    if (idx < 0) return undefined;
    const existing = this.entries[idx];
    if (!existing) return undefined;
    existing.capability = patch.capability;
    existing.model = patch.model ?? existing.model;
    existing.effort = patch.effort ?? existing.effort;
    existing.prompt = patch.prompt;
    existing.status = patch.status;
    existing.summary = patch.summary;
    existing.turnsUsed += patch.turnsUsed;
    existing.durationMs += patch.durationMs;
    existing.toolCalls += patch.toolCalls;
    existing.usage = mergeSubagentUsages([existing.usage, patch.usage]);
    existing.steps = [...existing.steps, ...patch.steps].slice(-MAX_SUBAGENT_STORED_STEPS);
    existing.mutated = existing.mutated || patch.mutated;
    existing.resumedCount += 1;
    existing.completedAt = patch.completedAt;
    if (patch.sessionId) {
      existing.sessionId = patch.sessionId;
    }
    if (patch.messages.length > 0) {
      existing.messages = [...patch.messages];
    }
    this.entries.splice(idx, 1);
    this.entries.push(existing);
    return existing;
  }

  get(rawId: string): SubagentRunHistoryEntry | undefined {
    const normalized = rawId.trim().replace(/^#/, "").toLowerCase();
    if (!normalized) return undefined;
    return this.entries.find((e) => e.id.toLowerCase() === normalized);
  }

  list(): SubagentRunHistoryEntry[] {
    return [...this.entries].reverse().map((e) => ({
      ...e,
      usage: { ...e.usage },
      steps: e.steps.map((s) => ({ ...s })),
      messages: [...e.messages],
    }));
  }

  clear(): void {
    this.entries.length = 0;
    this.sequence = 0;
  }
}
