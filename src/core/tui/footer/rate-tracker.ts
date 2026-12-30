export type FooterStreamPhase = "idle" | "waiting" | "thinking" | "streaming" | "tool";

export interface TokenRateSnapshot {
  active: boolean;
  tokensPerSec: number | null;
  estimated: boolean;
  ttftMs: number | null;
}

export interface FooterLiveTelemetry {
  readonly phase: FooterStreamPhase;
  readonly rateSamples: readonly number[];
  readonly peakRate: number;
  readonly activeTools: number;
}

const MIN_ELAPSED_MS = 100;
const RATE_SAMPLE_WINDOW_MS = 200;
const MAX_RATE_SAMPLES = 10;
export const CHARS_PER_TOKEN_ESTIMATE = 4;

export function extractPhaseFromAssistantEvent(ev: unknown): FooterStreamPhase | undefined {
  if (!ev || typeof ev !== "object") return undefined;
  const type = (ev as { type?: unknown }).type;
  if (type === "thinking_delta" || type === "thinking_start") return "thinking";
  if (type === "text_delta" || type === "text_start") return "streaming";
  if (type === "toolcall_delta" || type === "toolcall_start") return "tool";
  return undefined;
}

export class TokenRateTracker {
  private readonly now: () => number;
  private isStreaming = false;
  private requestStartMs: number | null = null;
  private firstTokenMs: number | null = null;
  private streamingChars = 0;
  private streamingUsageOutput = 0;
  private lastRate: number | null = null;
  private lastEstimated = false;
  private lastTtftMs: number | null = null;
  private phase: FooterStreamPhase = "idle";
  private activeTools = 0;
  private rateSamples: number[] = [];
  private peakRate = 0;
  private streamHasFreshSamples = false;
  private sampleWindowStartMs: number | null = null;
  private sampleWindowBaseTokens = 0;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private estimateCurrentOutputTokens(): number {
    return this.streamingUsageOutput > 0
      ? this.streamingUsageOutput
      : this.streamingChars / CHARS_PER_TOKEN_ESTIMATE;
  }

  private pushRateSample(rate: number): void {
    if (!Number.isFinite(rate) || rate < 0) return;
    this.rateSamples.push(rate);
    if (this.rateSamples.length > MAX_RATE_SAMPLES) {
      this.rateSamples.splice(0, this.rateSamples.length - MAX_RATE_SAMPLES);
    }
    if (rate > this.peakRate) this.peakRate = rate;
  }

  onStreamStart(): void {
    this.isStreaming = true;
    this.requestStartMs = this.now();
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
    this.phase = "waiting";
    this.streamHasFreshSamples = false;
    this.sampleWindowStartMs = null;
    this.sampleWindowBaseTokens = 0;
  }

  onStreamPhase(phase: FooterStreamPhase): void {
    if (this.isStreaming && phase !== "idle") this.phase = phase;
  }

  onToolStart(): void {
    this.activeTools += 1;
    if (!this.isStreaming) this.phase = "tool";
  }

  onToolEnd(): void {
    this.activeTools = Math.max(0, this.activeTools - 1);
    if (!this.isStreaming && this.activeTools === 0) this.phase = "idle";
  }

  onAgentEnd(): void {
    this.activeTools = 0;
    this.onStreamEnd();
    this.phase = "idle";
  }

  private applyDeltaPhase(phaseHint?: FooterStreamPhase): void {
    if (phaseHint && phaseHint !== "idle") {
      this.phase = phaseHint;
    } else if (this.phase === "idle" || this.phase === "waiting") {
      this.phase = "streaming";
    }
  }

  private sampleDeltaWindow(t: number): void {
    const curTokens = this.estimateCurrentOutputTokens();
    if (!this.streamHasFreshSamples) {
      this.streamHasFreshSamples = true;
      this.rateSamples = [];
      this.peakRate = 0;
      this.sampleWindowStartMs = t;
      this.sampleWindowBaseTokens = curTokens;
      return;
    }
    if (this.sampleWindowStartMs === null || t - this.sampleWindowStartMs < RATE_SAMPLE_WINDOW_MS) return;
    const winSec = (t - this.sampleWindowStartMs) / 1000;
    const instant = Math.max(0, curTokens - this.sampleWindowBaseTokens) / winSec;
    const elapsedSec = Math.max(MIN_ELAPSED_MS, t - (this.firstTokenMs ?? t)) / 1000;
    const avg = curTokens / elapsedSec;
    this.pushRateSample(instant > 0 ? instant * 0.7 + avg * 0.3 : avg * 0.5);
    this.sampleWindowStartMs = t;
    this.sampleWindowBaseTokens = curTokens;
  }

  onStreamDelta(deltaText: string, partialOutputTokens?: number, phaseHint?: FooterStreamPhase): void {
    const t = this.now();
    if (!this.isStreaming) {
      this.isStreaming = true;
      this.requestStartMs = t;
    }
    this.applyDeltaPhase(phaseHint);

    const validPartial =
      typeof partialOutputTokens === "number" && Number.isFinite(partialOutputTokens) && partialOutputTokens > 0;
    const hasOutput = deltaText.length > 0 || validPartial;
    if (hasOutput && this.firstTokenMs === null) {
      this.firstTokenMs = t;
      this.lastTtftMs = this.requestStartMs !== null ? Math.max(0, t - this.requestStartMs) : null;
    }
    if (deltaText.length > 0) this.streamingChars += deltaText.length;
    if (validPartial && partialOutputTokens > this.streamingUsageOutput) {
      this.streamingUsageOutput = partialOutputTokens;
    }
    if (hasOutput) this.sampleDeltaWindow(t);
  }

  onStreamEnd(finalOutputTokens?: number): void {
    if (!this.isStreaming && this.requestStartMs === null) {
      if (this.activeTools === 0) this.phase = "idle";
      return;
    }
    const t = this.now();
    const startMs = this.firstTokenMs ?? this.requestStartMs ?? t;
    const elapsedSec = Math.max(MIN_ELAPSED_MS, t - startMs) / 1000;
    let producedRate: number | null = null;

    if (typeof finalOutputTokens === "number" && Number.isFinite(finalOutputTokens) && finalOutputTokens > 0) {
      producedRate = finalOutputTokens / elapsedSec;
      this.lastRate = producedRate;
      this.lastEstimated = false;
    } else if (this.streamingUsageOutput > 0) {
      producedRate = this.streamingUsageOutput / elapsedSec;
      this.lastRate = producedRate;
      this.lastEstimated = false;
    } else if (this.streamingChars > 0) {
      producedRate = this.streamingChars / CHARS_PER_TOKEN_ESTIMATE / elapsedSec;
      this.lastRate = producedRate;
      this.lastEstimated = true;
    }

    if (producedRate !== null && producedRate > 0) {
      if (!this.streamHasFreshSamples) {
        this.rateSamples = [];
        this.peakRate = 0;
      }
      this.pushRateSample(producedRate);
    }

    this.isStreaming = false;
    this.requestStartMs = null;
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
    this.sampleWindowStartMs = null;
    this.sampleWindowBaseTokens = 0;
    this.phase = this.activeTools > 0 ? "tool" : "idle";
  }

  reset(): void {
    this.isStreaming = false;
    this.requestStartMs = null;
    this.firstTokenMs = null;
    this.streamingChars = 0;
    this.streamingUsageOutput = 0;
    this.lastRate = null;
    this.lastEstimated = false;
    this.lastTtftMs = null;
    this.phase = "idle";
    this.activeTools = 0;
    this.rateSamples = [];
    this.peakRate = 0;
    this.streamHasFreshSamples = false;
    this.sampleWindowStartMs = null;
    this.sampleWindowBaseTokens = 0;
  }

  getLiveTelemetry(): FooterLiveTelemetry {
    return {
      phase: this.phase,
      rateSamples: [...this.rateSamples],
      peakRate: this.peakRate,
      activeTools: this.activeTools,
    };
  }

  getSnapshot(): TokenRateSnapshot {
    if (!this.isStreaming) {
      return {
        active: false,
        tokensPerSec: this.lastRate,
        estimated: this.lastEstimated,
        ttftMs: this.lastTtftMs,
      };
    }
    if (this.firstTokenMs === null) {
      return {
        active: true,
        tokensPerSec: null,
        estimated: false,
        ttftMs: this.lastTtftMs,
      };
    }
    const elapsedSec = Math.max(MIN_ELAPSED_MS, this.now() - this.firstTokenMs) / 1000;
    if (this.streamingUsageOutput > 0) {
      return {
        active: true,
        tokensPerSec: this.streamingUsageOutput / elapsedSec,
        estimated: false,
        ttftMs: this.lastTtftMs,
      };
    }
    if (this.streamingChars > 0) {
      return {
        active: true,
        tokensPerSec: this.streamingChars / CHARS_PER_TOKEN_ESTIMATE / elapsedSec,
        estimated: true,
        ttftMs: this.lastTtftMs,
      };
    }
    return {
      active: true,
      tokensPerSec: null,
      estimated: false,
      ttftMs: this.lastTtftMs,
    };
  }
}
