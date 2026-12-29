import {
  type TeaTurnTimingData,
  type TurnTimingOutcome,
  TurnUsageAccumulator,
  aggregateTurnUsage,
} from "./turn-telemetry.js";

const MIN_GEN_DURATION_MS = 100;

export function hasAssistantDeltaContent(assistantMessageEvent: unknown): boolean {
  if (!assistantMessageEvent || typeof assistantMessageEvent !== "object") return false;
  const ev = assistantMessageEvent as { type?: unknown; delta?: unknown };
  if (ev.type !== "thinking_delta" && ev.type !== "text_delta" && ev.type !== "toolcall_delta") {
    return false;
  }
  return typeof ev.delta === "string" && ev.delta.length > 0;
}

// A nested call replaces its parent placeholder until the last child returns.
export function resolveVisibleWorkingLabels(
  activeTools: ReadonlyMap<string, { readonly label: string; readonly parentId?: string }>,
): string[] {
  const parentsWithActiveChild = new Set<string>();
  for (const entry of activeTools.values()) {
    if (entry.parentId) parentsWithActiveChild.add(entry.parentId);
  }
  const labels: string[] = [];
  for (const [id, entry] of activeTools.entries()) {
    if (!parentsWithActiveChild.has(id)) labels.push(entry.label);
  }
  return labels;
}

export class TurnTelemetryTracker {
  private turnStartedAt: number | null = null;
  private firstMessageStartAt: number | null = null;
  private firstTokenAt: number | null = null;
  private currentMsgStartAt: number | null = null;
  private currentMsgFirstTokenAt: number | null = null;
  private totalGenMs = 0;
  private completedSteps = 0;
  private toolCallCount = 0;
  private usage = new TurnUsageAccumulator();

  startTurn(nowMs: number): void {
    this.reset();
    this.turnStartedAt = nowMs;
  }

  reset(): void {
    this.turnStartedAt = null;
    this.firstMessageStartAt = null;
    this.firstTokenAt = null;
    this.currentMsgStartAt = null;
    this.currentMsgFirstTokenAt = null;
    this.totalGenMs = 0;
    this.completedSteps = 0;
    this.toolCallCount = 0;
    this.usage = new TurnUsageAccumulator();
  }

  isActive(): boolean {
    return this.turnStartedAt !== null;
  }

  getStartedAt(): number | null {
    return this.turnStartedAt;
  }

  onAssistantStart(nowMs: number): void {
    if (this.turnStartedAt === null) this.turnStartedAt = nowMs;
    if (this.firstMessageStartAt === null) this.firstMessageStartAt = nowMs;
    this.currentMsgStartAt = nowMs;
    this.currentMsgFirstTokenAt = null;
  }

  onAssistantDelta(nowMs: number): void {
    if (this.turnStartedAt === null) this.turnStartedAt = nowMs;
    if (this.firstTokenAt === null) this.firstTokenAt = nowMs;
    if (this.currentMsgFirstTokenAt === null) this.currentMsgFirstTokenAt = nowMs;
  }

  onAssistantEnd(nowMs: number, usage?: unknown): void {
    const prevOut = this.usage.getTotalOutput();
    this.usage.add(usage);
    const addedOut = this.usage.getTotalOutput() - prevOut;
    const genOrigin = this.currentMsgFirstTokenAt ?? (addedOut > 0 ? this.currentMsgStartAt : null);
    if (genOrigin !== null && addedOut > 0) {
      this.totalGenMs += Math.max(MIN_GEN_DURATION_MS, nowMs - genOrigin);
    }
    this.currentMsgStartAt = null;
    this.currentMsgFirstTokenAt = null;
  }

  onToolStart(nowMs: number): void {
    if (this.turnStartedAt === null) this.turnStartedAt = nowMs;
    this.toolCallCount += 1;
  }

  onStepEnd(): void {
    if (this.turnStartedAt !== null) this.completedSteps += 1;
  }

  finish(nowMs: number, outcome: TurnTimingOutcome, fallbackMessages?: unknown): TeaTurnTimingData | undefined {
    if (this.turnStartedAt === null) return undefined;
    const durationMs = Math.max(0, nowMs - this.turnStartedAt);
    const ttftOrigin = this.firstMessageStartAt ?? this.turnStartedAt;
    const ttftMs = this.firstTokenAt !== null ? Math.max(0, this.firstTokenAt - ttftOrigin) : undefined;
    const usage = this.usage.snapshot() ?? aggregateTurnUsage(fallbackMessages);
    const totalOut = usage?.output ?? 0;
    const tokensPerSec = totalOut > 0 && this.totalGenMs > 0 ? totalOut / (this.totalGenMs / 1000) : undefined;

    return {
      durationMs,
      steps: this.completedSteps,
      toolCalls: this.toolCallCount,
      outcome,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      finishedAt: nowMs,
      ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
      ...(usage ? { usage } : {}),
    };
  }
}
