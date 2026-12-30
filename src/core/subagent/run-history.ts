import type { SubagentCapability } from "../config-schema.js";
import type { SubagentGlobalRule } from "./subagent-context.js";
import {
  MAX_SUBAGENT_STORED_STEPS,
  type SubagentStepRecord,
  type SubagentUsageTotals,
  mergeSubagentUsages,
  sanitizeSubagentDisplayText,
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
  globalRules?: SubagentGlobalRule[];
  disclosedContextPaths?: string[];
  messages: unknown[];
}

export function extractPartialAssistantText(message: unknown): string {
  if (typeof message !== "object" || message === null) return "";
  const record = message as { role?: unknown; content?: unknown };
  if (record.role !== "assistant" || !Array.isArray(record.content)) return "";
  const texts: string[] = [];
  for (const block of record.content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
      texts.push(b.text.trim());
    }
  }
  return texts.join("\n");
}

const PARTIAL_OUTPUT_LABELS: Readonly<Record<"turn_budget_exceeded" | "timeout" | "aborted" | "error", string>> = {
  timeout: "Partial output produced before timeout (incomplete evidence, not a final conclusion):",
  aborted: "Partial output produced before abort (incomplete evidence, not a final conclusion):",
  turn_budget_exceeded: "Partial output produced before reaching turn limit (incomplete evidence, not a final conclusion):",
  error: "Partial output produced before failure (incomplete evidence, not a final conclusion):",
};

export interface EmptySubagentDiagnosticContext {
  readonly turnsUsed: number;
  readonly toolCalls?: number;
  readonly steps?: ReadonlyArray<SubagentStepRecord>;
  readonly lastStopReason?: string;
  readonly mutated?: boolean;
}

const EMPTY_SUBAGENT_OPENERS: Readonly<
  Record<"completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error", string>
> = {
  completed: "The subagent finished without writing a final answer.",
  turn_budget_exceeded: "The subagent reached its turn limit without writing a final answer.",
  timeout: "The subagent timed out without writing a final answer.",
  aborted: "The subagent was aborted without writing a final answer.",
  error: "The subagent ended without writing a final answer.",
};

function isToolStepRecord(step: SubagentStepRecord): boolean {
  return !(step.toolName === "steer" && step.toolCallId === undefined);
}

const ABNORMAL_NEXT_STEP_HINTS: Readonly<
  Record<"turn_budget_exceeded" | "timeout" | "aborted" | "error", string>
> = {
  aborted: "Next step: This subagent was aborted (likely by the user). Do NOT restart it automatically unless the user asks.",
  timeout: "Next step: Timed out before finishing. Inspect partial findings above, narrow the scope, or call subagent with resume=\"<runId>\" if resumable.",
  turn_budget_exceeded: "Next step: Reached turn limit. Review partial progress above and resume with a narrower follow-up or finish directly.",
  error: "Next step: Inspect the error above before retrying or switching models/parameters.",
};

export function describeEmptySubagentResult(
  opts: EmptySubagentDiagnosticContext & {
    readonly status: "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error";
  },
): string {
  const parts: string[] = [EMPTY_SUBAGENT_OPENERS[opts.status]];
  const toolSteps = (opts.steps ?? []).filter(isToolStepRecord);
  const totalToolCalls = Math.max(opts.toolCalls ?? 0, toolSteps.length);
  const turns = Math.max(0, Math.floor(opts.turnsUsed));

  if (totalToolCalls > 0) {
    if (toolSteps.length > 0) {
      const counted = new Map<string, number>();
      for (const step of toolSteps) {
        const name = sanitizeSubagentDisplayText(step.toolName) || "tool";
        counted.set(name, (counted.get(name) ?? 0) + 1);
      }
      const counts = [...counted.entries()].map(([n, c]) => (c > 1 ? `${n}×${c}` : n));
      if (totalToolCalls > toolSteps.length) counts.push("...");
      parts.push(`It ran ${totalToolCalls} tool call(s) over ${turns} turn(s): ${counts.join(", ")}.`);
    } else {
      parts.push(`It ran ${totalToolCalls} tool call(s) over ${turns} turn(s).`);
    }
  } else {
    parts.push(`It ran no tools over ${turns} turn(s).`);
  }

  const safeStopReason = opts.lastStopReason ? sanitizeSubagentDisplayText(opts.lastStopReason) : "";
  if (safeStopReason) {
    parts.push(`Finish reason: ${safeStopReason}.`);
    if (safeStopReason === "length") {
      parts.push("That means it hit the output token limit before finishing — re-run with a narrower task.");
    }
  }
  if (opts.mutated) {
    parts.push("Workspace files were modified during this run.");
  }
  parts.push(
    opts.status === "completed"
      ? "Treat this as an INCOMPLETE result: inspect any workspace changes or re-run with a more specific instruction."
      : ABNORMAL_NEXT_STEP_HINTS[opts.status],
  );
  return parts.join(" ");
}

export function formatSubagentPartialBody(
  status: "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error",
  boundedSummary: string,
  redactedError: string | undefined,
  emptyDiagnostic?: EmptySubagentDiagnosticContext,
): string {
  if (status === "completed") {
    if (boundedSummary && redactedError) return `${boundedSummary}\n\nError: ${redactedError}`;
    if (redactedError) return `Error: ${redactedError}`;
    if (boundedSummary) return boundedSummary;
    return emptyDiagnostic ? describeEmptySubagentResult({ status, ...emptyDiagnostic }) : "";
  }
  const labeledSummary = boundedSummary ? `${PARTIAL_OUTPUT_LABELS[status]}\n${boundedSummary}` : "";
  const hint = ABNORMAL_NEXT_STEP_HINTS[status];
  if (redactedError && labeledSummary) return `Error: ${redactedError}\n\n${labeledSummary}\n\n${hint}`;
  if (redactedError) return `Error: ${redactedError}\n\n${hint}`;
  if (labeledSummary) return `${labeledSummary}\n\n${hint}`;
  return emptyDiagnostic ? describeEmptySubagentResult({ status, ...emptyDiagnostic }) : hint;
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

function extractLatestAssistantText(messages: ReadonlyArray<unknown>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (typeof msg !== "object" || msg === null) continue;
    if ((msg as { role?: unknown }).role !== "assistant") continue;
    return extractPartialAssistantText(msg);
  }
  return "";
}

function resolveSegmentSummary(
  status: "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error",
  segmentMessages: ReadonlyArray<unknown>,
  fallbackPartial: string,
): string {
  const committedSummary = extractAssistantSummary(segmentMessages);
  if (status === "completed") return committedSummary;
  // On abnormal termination, prefer the interrupted latest assistant turn's committed or
  // streamed partial text over earlier turns' preambles before falling back to earlier text.
  return extractLatestAssistantText(segmentMessages) || fallbackPartial || committedSummary;
}

function formatFallbackError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return err !== undefined ? String(err) : "Subagent failed.";
}

function extractLastAssistantStopReason(messages: ReadonlyArray<unknown>): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const rec = msg as { role?: unknown; stopReason?: unknown };
    if (rec.role !== "assistant") continue;
    return typeof rec.stopReason === "string" && rec.stopReason.trim() ? rec.stopReason.trim() : undefined;
  }
  return undefined;
}

export function resolveSubagentSegmentOutcome(args: {
  rawStatus: "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error";
  sessionMessages: ReadonlyArray<unknown> | undefined;
  seededMessageCount: number;
  partialAssistantText?: string;
  err: unknown;
}): {
  status: "completed" | "turn_budget_exceeded" | "timeout" | "aborted" | "error";
  summary: string;
  lastStopReason?: string;
  error?: string;
  messages?: unknown[];
} {
  const { rawStatus, sessionMessages, seededMessageCount, partialAssistantText, err } = args;
  const fallbackPartial = partialAssistantText?.trim() ?? "";
  if (!sessionMessages) {
    return {
      status: rawStatus,
      summary: rawStatus === "completed" ? "" : fallbackPartial,
      error: rawStatus === "error" ? formatFallbackError(err) : undefined,
    };
  }
  const segmentMessages = sessionMessages.length >= seededMessageCount ? sessionMessages.slice(seededMessageCount) : sessionMessages;
  const assistantError = rawStatus === "completed" ? extractAssistantErrorMessage(segmentMessages) : undefined;
  const status = assistantError ? "error" : rawStatus;
  const lastStopReason = extractLastAssistantStopReason(segmentMessages);
  return {
    status,
    summary: resolveSegmentSummary(status, segmentMessages, fallbackPartial),
    ...(lastStopReason ? { lastStopReason } : {}),
    error: status === "error" ? assistantError ?? formatFallbackError(err) : undefined,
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
      ...(input.globalRules ? { globalRules: input.globalRules.map((r) => ({ ...r })) } : {}),
      ...(input.disclosedContextPaths ? { disclosedContextPaths: [...input.disclosedContextPaths] } : {}),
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
    if (patch.globalRules && !existing.globalRules) {
      existing.globalRules = patch.globalRules.map((r) => ({ ...r }));
    }
    if (patch.messages.length > 0) {
      existing.messages = [...patch.messages];
      if (patch.disclosedContextPaths !== undefined) {
        existing.disclosedContextPaths = [...patch.disclosedContextPaths];
      }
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
      ...(e.globalRules ? { globalRules: e.globalRules.map((r) => ({ ...r })) } : {}),
      ...(e.disclosedContextPaths ? { disclosedContextPaths: [...e.disclosedContextPaths] } : {}),
      messages: [...e.messages],
    }));
  }

  clear(): void {
    this.entries.length = 0;
    this.sequence = 0;
  }
}
