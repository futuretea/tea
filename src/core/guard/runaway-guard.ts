import { createHash } from "node:crypto";

export interface RunawayObservation {
  toolName: string;
  input: unknown;
  isError: boolean;
}

function stableStringify(value: unknown, seen = new Set<unknown>()): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint" ? `${value.toString()}n` : (JSON.stringify(value) ?? String(value));
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v, seen)).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v, seen)}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function fingerprintCall(obs: RunawayObservation): string {
  const payload = `${obs.toolName}|${obs.isError ? "err" : "ok"}|${stableStringify(obs.input)}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * Pure per-turn state machine detecting repeated identical tool calls or consecutive errors
 * on the same tool, returning a gentle reminder once threshold is reached (never hard-killing).
 */
export class RunawayLoopGuard {
  private lastFingerprint = "";
  private consecutiveIdentical = 0;
  private lastErrorTool = "";
  private consecutiveToolErrors = 0;

  observe(obs: RunawayObservation, threshold = 3): string | null {
    const limit = Math.max(2, Math.min(10, Math.floor(threshold)));
    const fp = fingerprintCall(obs);
    if (fp === this.lastFingerprint) {
      this.consecutiveIdentical += 1;
    } else {
      this.lastFingerprint = fp;
      this.consecutiveIdentical = 1;
    }

    if (obs.isError && obs.toolName === this.lastErrorTool) {
      this.consecutiveToolErrors += 1;
    } else if (obs.isError) {
      this.lastErrorTool = obs.toolName;
      this.consecutiveToolErrors = 1;
    } else {
      this.lastErrorTool = "";
      this.consecutiveToolErrors = 0;
    }

    if (this.consecutiveIdentical >= limit) {
      return `<tea-runaway-hint>Tool "${obs.toolName}" was invoked with identical arguments ${this.consecutiveIdentical} times in a row. Stop repeating the same call and reconsider your approach or ask the user.</tea-runaway-hint>`;
    }
    if (this.consecutiveToolErrors >= limit) {
      return `<tea-runaway-hint>Tool "${obs.toolName}" failed ${this.consecutiveToolErrors} consecutive times. Inspect the underlying cause instead of retrying the same pattern.</tea-runaway-hint>`;
    }
    return null;
  }

  reset(): void {
    this.lastFingerprint = "";
    this.consecutiveIdentical = 0;
    this.lastErrorTool = "";
    this.consecutiveToolErrors = 0;
  }
}
