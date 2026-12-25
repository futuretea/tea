/**
 * Wire-level prompt-cache continuity oracle (`PromptCacheLedger`).
 * Records outbound `[params, system, tools, messages]` prefix segments on every
 * LLM request and fails tests whenever an unexplained prefix break occurs across
 * turns or session reloads.
 */

export interface CacheRequestSnapshot {
  readonly label?: string;
  readonly sessionId?: string;
  readonly modelKey?: string;
  readonly params?: Record<string, unknown>;
  readonly system?: unknown;
  readonly tools?: readonly unknown[];
  readonly messages: readonly unknown[];
}

export interface ExpectedCacheBreak {
  readonly reason: string;
  readonly at: "header" | "history";
  readonly keepsBefore?: number;
}

export interface CacheBreakViolation {
  readonly requestIndex: number;
  readonly label?: string;
  readonly at: "header" | "history";
  readonly detail: string;
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(",")}}`;
}

function extractLeadingSystemAndTools(messages: readonly unknown[]): {
  readonly leadingSystem: unknown[];
  readonly history: unknown[];
} {
  const leadingSystem: unknown[] = [];
  let idx = 0;
  while (idx < messages.length) {
    const msg = messages[idx];
    if (msg && typeof msg === "object" && (msg as { role?: unknown }).role === "system") {
      leadingSystem.push(msg);
      idx += 1;
    } else {
      break;
    }
  }
  return { leadingSystem, history: messages.slice(idx) };
}

interface SerializedRequest {
  readonly label?: string;
  readonly headerKey: string;
  readonly historyKeys: readonly string[];
}

export class PromptCacheLedger {
  private readonly requests: SerializedRequest[] = [];
  private readonly pendingBreaks: Array<ExpectedCacheBreak & { consumed: boolean }> = [];
  private readonly violations: CacheBreakViolation[] = [];

  expectCacheBreak(spec: ExpectedCacheBreak): void {
    this.pendingBreaks.push({ ...spec, consumed: false });
  }

  record(req: CacheRequestSnapshot): void {
    const { leadingSystem, history } = extractLeadingSystemAndTools(req.messages);
    const headerKey = stableJson({
      sessionId: req.sessionId,
      modelKey: req.modelKey,
      params: req.params,
      system: req.system ?? leadingSystem,
      tools: req.tools,
    });
    const historyKeys = history.map((msg) => stableJson(msg));
    const current: SerializedRequest = { label: req.label, headerKey, historyKeys };
    const prev = this.requests.at(-1);
    const requestIndex = this.requests.length;
    this.requests.push(current);

    if (!prev) return;

    if (prev.headerKey !== current.headerKey) {
      if (!this.consumeExpectedBreak("header")) {
        this.violations.push({
          requestIndex,
          label: req.label,
          at: "header",
          detail: `Unexplained header/system/tools/params prefix mutation between request #${requestIndex - 1} and #${requestIndex}.`,
        });
      }
      return;
    }

    const commonPrefixLen = this.countCommonPrefix(prev.historyKeys, current.historyKeys);
    if (commonPrefixLen < prev.historyKeys.length) {
      if (!this.consumeExpectedBreak("history", commonPrefixLen)) {
        this.violations.push({
          requestIndex,
          label: req.label,
          at: "history",
          detail: `Unexplained history prefix mutation at message index ${commonPrefixLen} (previous had ${prev.historyKeys.length}, current has ${current.historyKeys.length}).`,
        });
      }
    }
  }

  private countCommonPrefix(prev: readonly string[], next: readonly string[]): number {
    const minLen = Math.min(prev.length, next.length);
    let idx = 0;
    while (idx < minLen && prev[idx] === next[idx]) idx += 1;
    return idx;
  }

  private consumeExpectedBreak(at: "header" | "history", commonPrefixLen?: number): boolean {
    const idx = this.pendingBreaks.findIndex((b) => {
      if (b.consumed || b.at !== at) return false;
      if (b.keepsBefore !== undefined && commonPrefixLen !== undefined && commonPrefixLen < b.keepsBefore) {
        return false;
      }
      return true;
    });
    if (idx < 0) return false;
    this.pendingBreaks[idx]!.consumed = true;
    return true;
  }

  getViolations(): readonly CacheBreakViolation[] {
    return this.violations;
  }

  assertClean(): void {
    const unconsumed = this.pendingBreaks.filter((b) => !b.consumed);
    if (this.violations.length === 0 && unconsumed.length === 0) return;
    const lines: string[] = [];
    for (const v of this.violations) {
      lines.push(`[${v.at}] #${v.requestIndex}${v.label ? ` (${v.label})` : ""}: ${v.detail}`);
    }
    for (const u of unconsumed) {
      lines.push(`[unconsumed expectation] ${u.at}: ${u.reason}`);
    }
    throw new Error(`PromptCacheLedger assertion failed:\n${lines.join("\n")}`);
  }
}
