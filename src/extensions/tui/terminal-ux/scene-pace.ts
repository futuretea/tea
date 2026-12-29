import type { MessageUpdateEvent } from "@earendil-works/pi-coding-agent";
import { CHARS_PER_TOKEN_ESTIMATE, extractDeltaFromAssistantEvent } from "../../../core/tui/footer-usage.js";
import { PASTE_BURST_CHAR_INTERVAL_MS } from "../../../core/tui/terminal-ux.js";

const OUTPUT_WINDOW_MS = 1400;

// An exponentially weighted count per second. A single batched response cannot
// keep the animation at top speed while the provider is silent.
class RecentRate {
  private rate = 0;
  private last = 0;

  constructor(private readonly windowMs: number, private readonly ceiling: number) {}

  read(now: number): number {
    return this.rate * Math.exp(-Math.max(0, now - this.last) / this.windowMs);
  }

  add(now: number, count: number): void {
    this.rate = Math.min(this.ceiling, this.read(now) + count * 1000 / this.windowMs);
    this.last = now;
  }

  clear(): void {
    this.rate = 0;
  }
}

export class ScenePace {
  private readonly keys = new RecentRate(850, 12);
  private readonly tokens = new RecentRate(OUTPUT_WINDOW_MS, 125);
  private readonly estimate = new RecentRate(OUTPUT_WINDOW_MS, 125);
  private lastKey = -Infinity;
  // Undefined until the first usage sample when joining an in-flight message.
  private output: number | undefined = 0;

  reset(midStream = false): void {
    this.keys.clear();
    this.lastKey = -Infinity;
    this.resetStream();
    if (midStream) this.output = undefined;
  }

  resetStream(): void {
    this.tokens.clear();
    this.estimate.clear();
    this.output = 0;
  }

  keystroke(): void {
    // The terminal can split a paste into keys before the editor detects the burst.
    const now = Date.now();
    if (now - this.lastKey > PASTE_BURST_CHAR_INTERVAL_MS) this.keys.add(now, 1);
    this.lastKey = now;
  }

  stream(event: MessageUpdateEvent["assistantMessageEvent"]): void {
    // Start/end events can share the same partial usage as the following delta.
    if (event.type !== "text_delta" && event.type !== "thinking_delta" && event.type !== "toolcall_delta") return;
    const { delta, partialOutput } = extractDeltaFromAssistantEvent(event);
    const now = Date.now();
    if (delta) this.estimate.add(now, delta.length / CHARS_PER_TOKEN_ESTIMATE);
    if (!partialOutput || !Number.isFinite(partialOutput) || partialOutput <= (this.output ?? 0)) return;
    const added = partialOutput - (this.output ?? partialOutput);
    this.output = partialOutput;
    this.tokens.add(now, added);
  }

  inputSpeed(now: number): number {
    return 0.15 + 0.7 * Math.min(1, this.keys.read(now) / 10);
  }

  outputRate(now: number): number {
    // Both signals describe the same output. Use the stronger recent signal,
    // never their sum: usage may be shared across deltas or stall until EOF.
    return Math.max(this.tokens.read(now), this.estimate.read(now));
  }
}
