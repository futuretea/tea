import type { SubagentCapability } from "./config-schema.js";
import { scanHighConfidenceSecrets } from "./guardrails.js";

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
  kind: "turn_start" | "tool_call" | "tool_blocked" | "tool_result" | "usage_update";
  turn: number;
  maxTurns: number;
  toolCallId?: string;
  toolName?: string;
  detail?: string;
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
  maxTurns: number;
  startedAt: number;
  toolCalls: number;
  usage: SubagentUsageTotals;
  steps: SubagentStepRecord[];
  totalSteps: number;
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

export function clipRedactedPreview(raw: string, maxChars = 80): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  if (scanHighConfidenceSecrets(singleLine).length > 0) return "[redacted secret]";
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 3)}...` : singleLine;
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
  const prefix = `turn ${event.turn}/${event.maxTurns}`;
  if (event.kind === "turn_start") return `${prefix} · thinking...`;
  if (event.kind === "usage_update") return `${prefix} · updating usage`;
  if (event.kind === "tool_blocked") {
    return `${prefix} · blocked ${event.toolName ?? "tool"}${event.detail ? `: ${clipRedactedPreview(event.detail, 90)}` : ""}`;
  }
  if (event.kind === "tool_result") {
    return `${prefix} · ${event.toolName ?? "tool"} ${event.isError ? "failed" : "done"}`;
  }
  return `${prefix} · ${event.toolName ?? "tool"}${event.detail ? ` ${event.detail}` : ""}`;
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
