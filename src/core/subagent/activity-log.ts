import type { SubagentCapability } from "../config-schema.js";
import { clipRedactedPreview, clipRedactedTailPreview, sanitizeRedactedMultilineText } from "../guard/redacted-preview.js";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";

export const MAX_SUBAGENT_STORED_STEPS = 20;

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
  kind: "turn_start" | "tool_call" | "tool_blocked" | "tool_result" | "usage_update" | "text_delta" | "steer";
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
  return sanitizeTerminalInlineText(raw);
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

function summarizeLensToolInput(input: Record<string, unknown>): string {
  const action = asNonEmptyString(input.action) ?? "query";
  if (action === "rename") {
    const target = asNonEmptyString(input.target) ?? "";
    const next = asNonEmptyString(input.new_name) ?? "";
    return clipRedactedPreview(`rename ${target}${next ? ` -> ${next}` : ""}`.trim());
  }
  const firstFile = Array.isArray(input.files) ? asNonEmptyString(input.files[0]) : undefined;
  const subject =
    asNonEmptyString(input.target) ??
    asNonEmptyString(input.path) ??
    firstFile ??
    (action === "check" && input.workspace === true ? "--workspace" : undefined);
  return clipRedactedPreview(subject ? `${action} ${subject}` : action);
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
  if (toolName === "lens") return summarizeLensToolInput(input);
  const target =
    asNonEmptyString(input.path) ??
    asNonEmptyString(input.pattern) ??
    asNonEmptyString(input.query) ??
    asNonEmptyString(input.url);
  return target ? clipRedactedPreview(target) : undefined;
}

function formatToolActivitySuffix(event: SubagentActivityEvent): string {
  const safeTool = sanitizeSubagentDisplayText(event.toolName ?? "") || "tool";
  const safeDetail = event.detail ? clipRedactedPreview(event.detail, 90) : "";
  if (event.kind === "tool_blocked") return `blocked ${safeTool}${safeDetail ? `: ${safeDetail}` : ""}`;
  if (event.kind === "tool_result") return `${safeTool} ${event.isError ? "failed" : "done"}`;
  return `${safeTool}${safeDetail ? ` ${safeDetail}` : ""}`;
}

export function formatSubagentActivity(event: SubagentActivityEvent): string {
  const prefix = event.maxTurns !== undefined ? `turn ${event.turn}/${event.maxTurns}` : `turn ${event.turn}`;
  if (event.kind === "turn_start") return `${prefix} · thinking...`;
  if (event.kind === "usage_update") return `${prefix} · updating usage`;
  if (event.kind === "text_delta") {
    return event.preview ? `${prefix} · ${clipRedactedTailPreview(event.preview, 90)}` : `${prefix} · streaming...`;
  }
  if (event.kind === "steer") {
    const safeDetail = event.detail ? clipRedactedPreview(event.detail, 90) : "";
    return `${prefix} · steered${safeDetail ? `: ${safeDetail}` : ""}`;
  }
  return `${prefix} · ${formatToolActivitySuffix(event)}`;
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

  recordSteer(text: string): void {
    this.steps.push({
      toolName: "steer",
      detail: clipRedactedPreview(text, 90),
      status: "done",
    });
    if (this.steps.length > this.maxStoredSteps) {
      this.steps.shift();
    }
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
