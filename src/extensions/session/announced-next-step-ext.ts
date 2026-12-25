import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import {
  ANNOUNCED_NEXT_STEP_MESSAGE_TYPE,
  ANNOUNCED_NEXT_STEP_NUDGE,
  MAX_ANNOUNCED_CONTINUES,
  extractAssistantVisibleText,
  isAnnouncedNextStepStop,
} from "../../core/guard/announced-next-step.js";
import { isNearDuplicateReply } from "../../core/guard/stream/duplicate-reply.js";
import { readSessionPlanState } from "../plan/plan-state.js";

function isEligibleForAnnouncedNudge(
  event: AgentBeforeSettleEvent | undefined,
  ctx: ExtensionContext,
  continuesUsed: number,
): event is AgentBeforeSettleEvent {
  if (ctx.signal?.aborted || !event || event.outcome !== "completed" || event.continue === true) return false;
  if (continuesUsed >= MAX_ANNOUNCED_CONTINUES) return false;
  if (Array.isArray(event.entries) && event.entries.length > 0) return false;
  const pending = event.context?.pendingMessages;
  if (Array.isArray(pending) && pending.length > 0) return false;
  return Array.isArray(event.context?.contextMessages);
}

/**
 * Catches assistant turns that announce a next tool step and prematurely stop with
 * `stopReason === "stop"` and zero tool calls, appending a hidden continuation nudge
 * up to MAX_ANNOUNCED_CONTINUES times per run.
 */
export function registerAnnouncedNextStepExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): void {
  let continuesUsed = 0;
  let lastNudgedReplyText: string | undefined;
  const reset = (): void => {
    continuesUsed = 0;
    lastNudgedReplyText = undefined;
  };

  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("session_shutdown", reset);
  pi.on("before_agent_start", reset);

  pi.on("agent_before_settle", (event: AgentBeforeSettleEvent, ctx: ExtensionContext) => {
    if (!isEligibleForAnnouncedNudge(event, ctx, continuesUsed)) return undefined;

    const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
    if (effective.guardrails.announcedNextStepNudge === false) return undefined;
    if (effective.bundledExtensions.plan !== false && readSessionPlanState(ctx).phase === "reviewing") {
      return undefined;
    }

    // Inspect strictly the final context message (never walk backwards past trailing entries).
    const finalMessage = event.context!.contextMessages!.at(-1);
    if (!isAnnouncedNextStepStop(finalMessage)) return undefined;

    const currentText = extractAssistantVisibleText(finalMessage);
    if (continuesUsed > 0 && isNearDuplicateReply(lastNudgedReplyText, currentText)) {
      return undefined;
    }

    continuesUsed += 1;
    lastNudgedReplyText = currentText;
    return {
      entries: [
        ...(Array.isArray(event.entries) ? event.entries : []),
        {
          type: "custom_message" as const,
          customType: ANNOUNCED_NEXT_STEP_MESSAGE_TYPE,
          content: ANNOUNCED_NEXT_STEP_NUDGE,
          display: false,
        },
      ],
      continue: true,
    };
  });
}
