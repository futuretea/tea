import {
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  calculateContextTokens,
} from "@earendil-works/pi-coding-agent";
import {
  type CompactionThrashState,
  createIdleCompactionThrashState,
  evaluateThresholdCompactionGate,
  recordAnsweredTurnConvergence,
  recordCompactionCompleted,
} from "../config/compaction/thrash-breaker.js";

export interface SubagentCompactionModelInfo {
  readonly id?: string;
  readonly contextWindow?: number;
}

function parseSubagentModelInfo(raw: unknown): SubagentCompactionModelInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  return {
    id: typeof rec.id === "string" ? rec.id : undefined,
    contextWindow: typeof rec.contextWindow === "number" ? rec.contextWindow : undefined,
  };
}

/**
 * Registers the threshold-compaction anti-thrash convergence breaker inside isolated
 * subagent sessions (which run with `noExtensions: true`). Reuses the exact main-session
 * state machine and respects PM-469 (aborted signals cancel without tripping anti-thrash).
 */
export function registerSubagentCompactionGuard(
  pi: ExtensionAPI,
  rawModel: unknown,
): void {
  const model = parseSubagentModelInfo(rawModel);
  let thrashState: CompactionThrashState = createIdleCompactionThrashState();

  pi.on("session_before_compact", (event) => {
    const typed = event as {
      reason?: "manual" | "threshold" | "overflow";
      preparation?: { tokensBefore?: number };
      signal?: AbortSignal;
    };
    if (typed.signal?.aborted) return { cancel: true };
    if (!typed.reason) return undefined;

    const decision = evaluateThresholdCompactionGate(thrashState, {
      reason: typed.reason,
      tokensBefore: typed.preparation?.tokensBefore ?? 0,
      contextWindow: model?.contextWindow,
      modelId: model?.id,
    });
    thrashState = decision.nextState;
    return decision.allow ? undefined : { cancel: true };
  });

  pi.on("session_compact", (event) => {
    const typed = event as {
      reason?: "manual" | "threshold" | "overflow";
      compactionEntry?: { id?: string };
    };
    thrashState = recordCompactionCompleted(thrashState, {
      reason: typed.reason ?? "threshold",
      compactionEntryId: typed.compactionEntry?.id,
      modelId: model?.id,
      contextWindow: model?.contextWindow,
    });
  });

  pi.on("turn_end", (event) => {
    const msg = (event as { message?: { role?: unknown; stopReason?: unknown; usage?: unknown } } | undefined)?.message;
    if (!msg || msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error" || !msg.usage) {
      return;
    }
    const usageTokens = calculateContextTokens(msg.usage as Parameters<typeof calculateContextTokens>[0]);
    thrashState = recordAnsweredTurnConvergence(thrashState, {
      usageTokens,
      contextWindow: model?.contextWindow,
      modelId: model?.id,
      compactionSettings: DEFAULT_COMPACTION_SETTINGS,
    });
  });
}
