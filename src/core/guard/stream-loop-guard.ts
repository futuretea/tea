import { createHash } from "node:crypto";
import { redactHighConfidenceSecrets, scanHighConfidenceSecrets } from "./secret-redact.js";
import { sanitizeTerminalInlineText } from "./terminal-sanitize.js";

export const THINKING_LOOP_WINDOW = 32 * 1024;
export const THINKING_LOOP_NEEDLE = 200;
export const THINKING_LOOP_MIN_SPAN = 4_000;
export const THINKING_LOOP_MIN_REPEATS = 4;
export const THINKING_LOOP_CHECK_EVERY = 512;

export const TOOL_INPUT_RUNAWAY_WINDOW = 16 * 1024;
export const TOOL_INPUT_MAX_PERIOD = 256;
export const TOOL_INPUT_CHECK_EVERY = 1_024;

export const HARD_REPEATED_TOOL_CALL_MAX = 20;

export const THINKING_LOOP_MESSAGE =
  "The model kept repeating the same passage while thinking, so the reply was stopped. Try again, or pick another model.";

const WATCHDOG_DELTA_TYPES = new Set([
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);

export interface StreamLoopTrip {
  readonly kind: "thinking_loop" | "runaway_tool_input";
  readonly message: string;
  readonly toolName?: string;
  readonly unit?: string;
}

export interface AssistantDeltaEventLike {
  readonly type?: unknown;
  readonly contentIndex?: unknown;
  readonly delta?: unknown;
  readonly partial?: {
    readonly content?: ReadonlyArray<{ readonly type?: unknown; readonly name?: unknown }>;
  };
}

export function isWatchdogDeltaEvent(event: AssistantDeltaEventLike | undefined): boolean {
  return Boolean(event && typeof event.type === "string" && WATCHDOG_DELTA_TYPES.has(event.type));
}

/**
 * Returns true when the tail of `text` ends in one exact passage repeated
 * at least THINKING_LOOP_MIN_REPEATS times across at least THINKING_LOOP_MIN_SPAN chars.
 */
export function isThinkingLooping(text: string): boolean {
  const s = text.length > THINKING_LOOP_WINDOW ? text.slice(text.length - THINKING_LOOP_WINDOW) : text;
  const n = s.length;
  if (n < THINKING_LOOP_MIN_SPAN) return false;
  const needle = s.slice(n - THINKING_LOOP_NEEDLE);
  const idx = s.lastIndexOf(needle, n - THINKING_LOOP_NEEDLE - 1);
  if (idx < 0) return false;
  const period = n - THINKING_LOOP_NEEDLE - idx;
  if (period <= 0) return false;
  let j = n - period - 1;
  while (j >= 0 && s.charCodeAt(j) === s.charCodeAt(j + period)) j -= 1;
  const span = n - (j + 1);
  return span >= THINKING_LOOP_MIN_SPAN && span >= THINKING_LOOP_MIN_REPEATS * period;
}

/**
 * Returns the shortest repeating unit (length 1..TOOL_INPUT_MAX_PERIOD) in O(n) via KMP
 * prefix function when the last TOOL_INPUT_RUNAWAY_WINDOW chars repeat one unit.
 */
export function findRepeatingToolInputUnit(text: string): string | null {
  if (text.length < TOOL_INPUT_RUNAWAY_WINDOW) return null;
  const s = text.length === TOOL_INPUT_RUNAWAY_WINDOW ? text : text.slice(-TOOL_INPUT_RUNAWAY_WINDOW);
  const n = s.length;
  const pi = new Int32Array(n);
  let k = 0;
  for (let i = 1; i < n; i += 1) {
    while (k > 0 && s.charCodeAt(i) !== s.charCodeAt(k)) {
      k = pi[k - 1]!;
    }
    if (s.charCodeAt(i) === s.charCodeAt(k)) k += 1;
    pi[i] = k;
  }
  const period = n - pi[n - 1]!;
  if (period < 1 || period > TOOL_INPUT_MAX_PERIOD) return null;
  return s.slice(-period);
}

/**
 * Rotates a repeating unit so it starts after whitespace or punctuation for readability.
 */
export function formatReadableRepeatingUnit(unit: string): string {
  const predicates: Array<(ch: string) => boolean> = [
    (ch) => /\s/.test(ch),
    (ch) => /[\s.,;:!?()[\]{}"'`]/.test(ch),
  ];
  for (const isBreak of predicates) {
    for (let k = 0; k < unit.length; k += 1) {
      const rotated = unit.slice(k) + unit.slice(0, k);
      if (!isBreak(rotated[0]!) && isBreak(rotated[rotated.length - 1]!)) return rotated;
    }
  }
  return unit;
}

function sanitizeSafeRepeatingUnit(unit: string, rawWindow: string): string {
  // Scan cyclic double-unit and raw window so secrets straddling the rotation seam or rotated PEM keys cannot leak.
  if (
    scanHighConfidenceSecrets(unit + unit).length > 0 ||
    scanHighConfidenceSecrets(rawWindow).length > 0
  ) {
    return "[REDACTED]";
  }
  const redacted = redactHighConfidenceSecrets(unit).text;
  const sanitized = sanitizeTerminalInlineText(redacted);
  const cps = Array.from(sanitized);
  return cps.length > 40 ? `${cps.slice(0, 39).join("")}…` : sanitized;
}

function extractPartialToolName(event: AssistantDeltaEventLike, contentIndex: number): string | undefined {
  const block = event.partial?.content?.[contentIndex];
  if (block && typeof block.name === "string" && block.name.trim()) {
    return sanitizeTerminalInlineText(block.name.trim());
  }
  return undefined;
}

interface StreamDeltaBuffer {
  text: string;
  unchecked: number;
}

function appendBoundedDelta(buf: StreamDeltaBuffer, delta: string, windowSize: number): void {
  buf.text += delta;
  if (buf.text.length > 2 * windowSize) {
    buf.text = buf.text.slice(-windowSize);
  }
  buf.unchecked += delta.length;
}

/**
 * Stateful streaming watchdog detecting verbatim thinking loops and runaway repeating
 * tool-call argument streams before they exhaust output budgets or stall the session.
 */
export class StreamDegenerateLoopGuard {
  private readonly thinkingBuffers = new Map<number, StreamDeltaBuffer>();
  private readonly toolInputBuffers = new Map<number, StreamDeltaBuffer>();
  private tripped = false;

  resetMessage(): void {
    this.thinkingBuffers.clear();
    this.toolInputBuffers.clear();
    this.tripped = false;
  }

  observeDelta(event: AssistantDeltaEventLike | undefined): StreamLoopTrip | null {
    if (this.tripped || !isWatchdogDeltaEvent(event)) return null;
    const typed = event!;
    const idx = typeof typed.contentIndex === "number" && Number.isInteger(typed.contentIndex) ? typed.contentIndex : 0;

    if (typed.type === "thinking_start") {
      this.thinkingBuffers.set(idx, { text: "", unchecked: 0 });
      return null;
    }
    if (typed.type === "thinking_end") {
      this.thinkingBuffers.delete(idx);
      return null;
    }
    if (typed.type === "thinking_delta" && typeof typed.delta === "string") {
      return this.observeThinkingDelta(idx, typed.delta);
    }
    if (typed.type === "toolcall_start") {
      this.toolInputBuffers.set(idx, { text: "", unchecked: 0 });
      return null;
    }
    if (typed.type === "toolcall_end") {
      this.toolInputBuffers.delete(idx);
      return null;
    }
    if (typed.type === "toolcall_delta" && typeof typed.delta === "string") {
      return this.observeToolInputDelta(idx, typed.delta, typed);
    }
    return null;
  }

  private observeThinkingDelta(idx: number, delta: string): StreamLoopTrip | null {
    const buf = this.thinkingBuffers.get(idx) ?? { text: "", unchecked: 0 };
    appendBoundedDelta(buf, delta, THINKING_LOOP_WINDOW);
    this.thinkingBuffers.set(idx, buf);
    if (buf.text.length < THINKING_LOOP_MIN_SPAN || buf.unchecked < THINKING_LOOP_CHECK_EVERY) return null;
    buf.unchecked = 0;
    if (!isThinkingLooping(buf.text)) return null;
    this.tripped = true;
    return { kind: "thinking_loop", message: THINKING_LOOP_MESSAGE };
  }

  private observeToolInputDelta(idx: number, delta: string, event: AssistantDeltaEventLike): StreamLoopTrip | null {
    const buf = this.toolInputBuffers.get(idx) ?? { text: "", unchecked: 0 };
    appendBoundedDelta(buf, delta, TOOL_INPUT_RUNAWAY_WINDOW);
    this.toolInputBuffers.set(idx, buf);
    if (buf.text.length < TOOL_INPUT_RUNAWAY_WINDOW || buf.unchecked < TOOL_INPUT_CHECK_EVERY) return null;
    buf.unchecked = 0;
    const repeated = findRepeatingToolInputUnit(buf.text);
    if (!repeated) return null;
    this.tripped = true;
    const safeUnit = sanitizeSafeRepeatingUnit(formatReadableRepeatingUnit(repeated), buf.text.slice(-TOOL_INPUT_RUNAWAY_WINDOW));
    const toolName = extractPartialToolName(event, idx);
    const label = toolName ? ` ${toolName}` : "";
    return {
      kind: "runaway_tool_input",
      toolName,
      unit: safeUnit,
      message: `The model's${label} tool call arguments degenerated into repeating ${JSON.stringify(safeUnit)}, so the stream was stopped. Try again, or pick another model.`,
    };
  }
}

function canonicalizeJsonValue(value: unknown, stripTimings: boolean, seen = new Set<unknown>()): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => canonicalizeJsonValue(item, stripTimings, seen));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (stripTimings && (key.endsWith("Ms") || key.endsWith("At"))) continue;
      out[key] = canonicalizeJsonValue((value as Record<string, unknown>)[key], stripTimings, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function normalizeTextBlockForFingerprint(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(canonicalizeJsonValue(parsed, true));
    } catch (err) {
      void err;
    }
  }
  return text;
}

/**
 * Normalizes a tool output payload into a deterministic fingerprint string while
 * stripping volatile timing fields (`*Ms`, `*At`) so changing poll outputs reset streaks.
 */
export function normalizeToolOutputForFingerprint(output: unknown): string {
  if (output === undefined || output === null) return "";
  if (typeof output === "string") return normalizeTextBlockForFingerprint(output);
  if (Array.isArray(output)) {
    return output
      .map((part) => {
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
          return normalizeTextBlockForFingerprint((part as { text: string }).text);
        }
        return JSON.stringify(canonicalizeJsonValue(part, true));
      })
      .join("\n");
  }
  if (typeof output === "object") {
    return JSON.stringify(canonicalizeJsonValue(output, true));
  }
  return String(output);
}

export type RepeatedToolCallVerdict =
  | { readonly kind: "none"; readonly streak: number }
  | { readonly kind: "nudge"; readonly streak: number; readonly stage: 1 | 2 | 3; readonly text: string }
  | { readonly kind: "abort"; readonly streak: number; readonly message: string };

function buildProgressiveRepeatNudge(safeTool: string, streak: number): { stage: 1 | 2 | 3; text: string } | null {
  if (streak === 3) {
    return {
      stage: 1,
      text: `<system-reminder>You have called ${safeTool} 3 times in a row with identical input and identical output. Before calling another tool, state in one sentence what genuinely new information the next call will produce; otherwise stop repeating this call.</system-reminder>`,
    };
  }
  if (streak === 5) {
    return {
      stage: 2,
      text: `<system-reminder>Repeated identical ${safeTool} call with no new output (${streak} consecutive times). Choose ONE of: (1) run the cheapest different check that can falsify your hypothesis, (2) ask the user for the missing input/decision, or (3) conclude now using the evidence already gathered.</system-reminder>`,
    };
  }
  if (streak === 8) {
    return {
      stage: 3,
      text: `<system-reminder>Loop guard (${streak} identical ${safeTool} calls with identical results): stop calling tools now and write your final response using the evidence already gathered.</system-reminder>`,
    };
  }
  return null;
}

/**
 * Per-run output-aware repeat breaker: emits progressive `<system-reminder>`
 * nudges at streaks 3, 5, and 8, and hard-aborts once the exact same tool +
 * input + status + output repeats HARD_REPEATED_TOOL_CALL_MAX consecutive times.
 */
export class RepeatedIdenticalToolCallGuard {
  private lastKey = "";
  private consecutive = 0;
  private tripped = false;

  reset(): void {
    this.lastKey = "";
    this.consecutive = 0;
    this.tripped = false;
  }

  observeProgressive(
    obs: { readonly toolName: string; readonly input: unknown; readonly isError: boolean; readonly output: unknown },
    maxRepeats = HARD_REPEATED_TOOL_CALL_MAX,
  ): RepeatedToolCallVerdict {
    if (this.tripped) return { kind: "none", streak: this.consecutive };
    const limit = Math.max(2, Math.floor(maxRepeats));
    // Preserve ALL input keys (including *Ms/*At cursors or timeouts); only strip volatile timings from output.
    const inputStr = JSON.stringify(canonicalizeJsonValue(obs.input ?? null, false));
    const outputStr = normalizeToolOutputForFingerprint(obs.output);
    const key = createHash("sha256")
      .update(`${obs.toolName}\0${obs.isError ? "err" : "ok"}\0${inputStr}\0${outputStr}`)
      .digest("hex");
    if (key === this.lastKey) {
      this.consecutive += 1;
    } else {
      this.lastKey = key;
      this.consecutive = 1;
    }
    const safeTool = sanitizeTerminalInlineText(obs.toolName);
    if (this.consecutive >= limit) {
      this.tripped = true;
      return {
        kind: "abort",
        streak: this.consecutive,
        message: `The model kept making the same ${safeTool} call with the same result without moving on, so the reply was stopped. Tell it what to do differently, or pick another model.`,
      };
    }
    const nudge = buildProgressiveRepeatNudge(safeTool, this.consecutive);
    if (nudge) {
      return { kind: "nudge", streak: this.consecutive, stage: nudge.stage, text: nudge.text };
    }
    return { kind: "none", streak: this.consecutive };
  }

  observe(
    obs: { readonly toolName: string; readonly input: unknown; readonly isError: boolean; readonly output: unknown },
    maxRepeats = HARD_REPEATED_TOOL_CALL_MAX,
  ): string | null {
    const verdict = this.observeProgressive(obs, maxRepeats);
    return verdict.kind === "abort" ? verdict.message : null;
  }
}
