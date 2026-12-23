import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { SubagentCapability } from "./config-schema.js";
import { redactHighConfidenceSecrets, scanHighConfidenceSecrets } from "./guardrails.js";

const UNSAFE_TERMINAL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;
const UNSAFE_MULTILINE_TERMINAL_CHARS_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;

export const MAX_SUBAGENT_STORED_STEPS = 20;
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

export interface SubagentUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface SubagentStepRecord {
  toolCallId?: string;
  toolName: string;
  detail?: string;
  status: "running" | "done" | "error" | "blocked";
  durationMs?: number;
}

export interface SubagentActivityEvent {
  kind: "turn_start" | "tool_call" | "tool_blocked" | "tool_result" | "usage_update" | "text_delta";
  turn: number;
  maxTurns?: number;
  toolCallId?: string;
  toolName?: string;
  detail?: string;
  preview?: string;
  streamLines?: readonly string[];
  isError?: boolean;
  usage?: SubagentUsageTotals;
}

export interface SubagentLiveProgress {
  kind: "subagent_progress";
  role: string;
  capability: SubagentCapability;
  model?: string;
  effort?: string;
  turn: number;
  maxTurns?: number;
  startedAt: number;
  toolCalls: number;
  usage: SubagentUsageTotals;
  steps: SubagentStepRecord[];
  totalSteps: number;
  preview?: string;
  streamLines?: readonly string[];
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function createEmptySubagentUsage(): SubagentUsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

export function sumSubagentUsageTokens(usage: SubagentUsageTotals | undefined): number {
  if (!usage) return 0;
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

export function mergeSubagentUsages(usages: ReadonlyArray<SubagentUsageTotals | undefined>): SubagentUsageTotals {
  const total = createEmptySubagentUsage();
  for (const u of usages) {
    if (!u) continue;
    total.input += u.input;
    total.output += u.output;
    total.cacheRead += u.cacheRead;
    total.cacheWrite += u.cacheWrite;
    total.cost += u.cost;
  }
  return total;
}

export function sanitizeSubagentDisplayText(raw: string): string {
  return stripTerminalSequences(raw)
    .replace(/\r\n|\r|\n|\t/g, " ")
    .replace(UNSAFE_TERMINAL_CHARS_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function sanitizeRedactedMultilineText(raw: string): string {
  const cleaned = stripTerminalSequences(raw)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(UNSAFE_MULTILINE_TERMINAL_CHARS_RE, "");
  return redactHighConfidenceSecrets(cleaned).text;
}

export function clipRedactedPreview(raw: string, maxChars = 80): string {
  const singleLine = sanitizeSubagentDisplayText(raw);
  if (!singleLine) return "";
  if (scanHighConfidenceSecrets(singleLine).length > 0) return "[redacted secret]";
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 3)}...` : singleLine;
}

export function clipRedactedTailPreview(raw: string, maxChars = 140): string {
  const singleLine = sanitizeSubagentDisplayText(raw);
  if (!singleLine) return "";
  if (scanHighConfidenceSecrets(singleLine).length > 0) return "[redacted secret]";
  return singleLine.length > maxChars ? `...${singleLine.slice(-(maxChars - 3))}` : singleLine;
}

function extractLatestAssistantStreamSource(message: unknown): { source: string; isThinking: boolean } | null {
  if (!message || typeof message !== "object") return null;
  const rec = message as { role?: unknown; content?: unknown };
  if (rec.role !== "assistant" || !Array.isArray(rec.content)) return null;
  let lastText = "";
  let lastThinking = "";
  for (const part of rec.content) {
    if (!part || typeof part !== "object") continue;
    const block = part as { type?: unknown; text?: unknown; thinking?: unknown };
    const textVal = block.type === "text" ? asNonEmptyString(block.text) : undefined;
    const thinkVal = block.type === "thinking" ? asNonEmptyString(block.thinking) : undefined;
    if (textVal) lastText = textVal;
    if (thinkVal) lastThinking = thinkVal;
  }
  if (lastText) return { source: lastText, isThinking: false };
  return lastThinking ? { source: lastThinking, isThinking: true } : null;
}

function extractLastLines(text: string, maxLines: number): string[] {
  if (maxLines <= 0 || !text) return [];
  let pos = text.length;
  for (let count = 0; count < maxLines; count += 1) {
    const nl = text.lastIndexOf("\n", pos - 1);
    if (nl < 0) return text.split("\n");
    pos = nl;
  }
  return text.slice(pos + 1).split("\n");
}

function buildSanitizedTailPreview(sanitizedSource: string, isThinking: boolean, maxChars: number): string | undefined {
  const trimmedEnd = sanitizedSource.trimEnd();
  if (!trimmedEnd) return undefined;
  const windowSize = Math.max(maxChars * 4, 1024);
  const sliced = trimmedEnd.length > windowSize;
  let collapsed = (sliced ? trimmedEnd.slice(-windowSize) : trimmedEnd).replace(/\s+/g, " ").trim();
  if (sliced && collapsed.length <= maxChars) {
    collapsed = trimmedEnd.replace(/\s+/g, " ").trim();
  }
  if (!collapsed) return undefined;
  const text = isThinking && (!sliced || collapsed.length <= maxChars) ? `○ ${collapsed}` : collapsed;
  return text.length > maxChars ? `...${text.slice(-(maxChars - 3))}` : text;
}

export function extractSanitizedStreamTail(
  message: unknown,
  maxLines = 40,
  maxPreviewChars = 240,
): { preview?: string; streamLines?: string[] } {
  const extracted = extractLatestAssistantStreamSource(message);
  if (!extracted) return {};
  const { source, isThinking } = extracted;
  const sanitizedSource = sanitizeRedactedMultilineText(source);
  const rawLines = extractLastLines(sanitizedSource, maxLines);
  const streamLines = rawLines.map((line, idx) => {
    const clean = line.trimEnd();
    if (!clean) return "";
    return isThinking && idx === 0 ? `○ ${clean}` : clean;
  });
  while (streamLines.length > 0 && streamLines[0] === "") streamLines.shift();
  if (streamLines.length === 0) return {};
  const preview = buildSanitizedTailPreview(sanitizedSource, isThinking, maxPreviewChars);
  return { preview, streamLines };
}

export function summarizeSubagentToolInput(toolName: string, rawInput: unknown): string | undefined {
  if (typeof rawInput !== "object" || rawInput === null) return undefined;
  const input = rawInput as Record<string, unknown>;
  if (toolName === "bash" || toolName === "powershell") {
    const cmd = asNonEmptyString(input.command);
    return cmd ? clipRedactedPreview(cmd) : undefined;
  }
  if (toolName === "grep") {
    const pattern = asNonEmptyString(input.pattern);
    if (!pattern) return undefined;
    const pathPart = asNonEmptyString(input.path);
    return clipRedactedPreview(pathPart ? `/${pattern}/ ${pathPart}` : `/${pattern}/`);
  }
  const target = asNonEmptyString(input.path) ?? asNonEmptyString(input.pattern);
  return target ? clipRedactedPreview(target) : undefined;
}

export function formatSubagentActivity(event: SubagentActivityEvent): string {
  const prefix = event.maxTurns !== undefined ? `turn ${event.turn}/${event.maxTurns}` : `turn ${event.turn}`;
  const safeTool = sanitizeSubagentDisplayText(event.toolName ?? "") || "tool";
  const safeDetail = event.detail ? clipRedactedPreview(event.detail, 90) : "";
  if (event.kind === "turn_start") return `${prefix} · thinking...`;
  if (event.kind === "usage_update") return `${prefix} · updating usage`;
  if (event.kind === "text_delta") {
    return event.preview ? `${prefix} · ${clipRedactedTailPreview(event.preview, 90)}` : `${prefix} · streaming...`;
  }
  if (event.kind === "tool_blocked") {
    return `${prefix} · blocked ${safeTool}${safeDetail ? `: ${safeDetail}` : ""}`;
  }
  if (event.kind === "tool_result") {
    return `${prefix} · ${safeTool} ${event.isError ? "failed" : "done"}`;
  }
  return `${prefix} · ${safeTool}${safeDetail ? ` ${safeDetail}` : ""}`;
}

export class SubagentActivityLog {
  private readonly now: () => number;
  private readonly maxStoredSteps: number;
  private readonly steps: SubagentStepRecord[] = [];
  private readonly startedAtByCallId = new Map<string, number>();
  private readonly usage: SubagentUsageTotals = createEmptySubagentUsage();
  private totalSteps = 0;

  constructor(options?: { now?: () => number; maxStoredSteps?: number }) {
    this.now = options?.now ?? (() => Date.now());
    this.maxStoredSteps = options?.maxStoredSteps ?? MAX_SUBAGENT_STORED_STEPS;
  }

  private pushStep(step: SubagentStepRecord): void {
    this.totalSteps += 1;
    this.steps.push(step);
    if (this.steps.length > this.maxStoredSteps) {
      this.steps.shift();
    }
  }

  recordToolCall(toolName: string, detail: string | undefined, toolCallId?: string): void {
    const safeDetail = detail ? clipRedactedPreview(detail, 90) : undefined;
    if (toolCallId) this.startedAtByCallId.set(toolCallId, this.now());
    this.pushStep({ toolCallId, toolName, detail: safeDetail, status: "running" });
  }

  recordToolBlocked(toolName: string, reason: string, toolCallId?: string): void {
    this.pushStep({
      toolCallId,
      toolName,
      detail: clipRedactedPreview(reason, 90),
      status: "blocked",
    });
  }

  recordToolResult(toolName: string, isError: boolean, toolCallId?: string): void {
    const startedAt = toolCallId ? this.startedAtByCallId.get(toolCallId) : undefined;
    if (toolCallId) this.startedAtByCallId.delete(toolCallId);
    const durationMs = startedAt !== undefined ? Math.max(0, this.now() - startedAt) : undefined;
    const status = isError ? "error" : "done";

    for (let i = this.steps.length - 1; i >= 0; i -= 1) {
      const step = this.steps[i];
      if (!step || step.status !== "running") continue;
      const matches = toolCallId ? step.toolCallId === toolCallId : step.toolName === toolName;
      if (matches) {
        step.status = status;
        if (durationMs !== undefined) step.durationMs = durationMs;
        return;
      }
    }
  }

  addMessageUsage(message: unknown): boolean {
    if (!message || typeof message !== "object") return false;
    const m = message as {
      role?: unknown;
      usage?: {
        input?: unknown;
        output?: unknown;
        cacheRead?: unknown;
        cacheWrite?: unknown;
        cost?: { total?: unknown };
      };
    };
    if (m.role !== "assistant" || !m.usage) return false;
    const u = m.usage;
    let changed = false;
    if (typeof u.input === "number" && u.input > 0) {
      this.usage.input += u.input;
      changed = true;
    }
    if (typeof u.output === "number" && u.output > 0) {
      this.usage.output += u.output;
      changed = true;
    }
    if (typeof u.cacheRead === "number" && u.cacheRead > 0) {
      this.usage.cacheRead += u.cacheRead;
      changed = true;
    }
    if (typeof u.cacheWrite === "number" && u.cacheWrite > 0) {
      this.usage.cacheWrite += u.cacheWrite;
      changed = true;
    }
    if (typeof u.cost?.total === "number" && u.cost.total > 0) {
      this.usage.cost += u.cost.total;
      changed = true;
    }
    return changed;
  }

  getUsage(): SubagentUsageTotals {
    return { ...this.usage };
  }

  getSteps(): SubagentStepRecord[] {
    return this.steps.map((s) => ({ ...s }));
  }

  getTotalSteps(): number {
    return this.totalSteps;
  }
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
