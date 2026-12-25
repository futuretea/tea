import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import type { SubagentRequest, SubagentResult } from "../../core/subagent-policy.js";
import { renderSubagentResultLines } from "../../core/subagent-render.js";
import { makeToggleableLinesComponent } from "../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { readSessionPlanState } from "../plan/plan-state.js";
import type { BgNotificationItem } from "../session/bg-notification-delivery.js";
import { readSessionActiveWorkflowRunPaths } from "../workflow/active-run-state.js";

export const BG_SUBAGENT_RESULT_MESSAGE_TYPE = "tea-subagent-bg-result";

export interface BgSubagentDeliveryPayload {
  readonly bgId: string;
  readonly content: string;
  readonly result: SubagentResult;
}

interface BgSubagentBatchItem {
  readonly bgId: string;
  readonly content: string;
  readonly result: SubagentResult;
}

interface BgSubagentBatchDetails {
  readonly batch: true;
  readonly count: number;
  readonly items: ReadonlyArray<BgSubagentBatchItem>;
}

function isBgSubagentBatchDetails(value: unknown): value is BgSubagentBatchDetails {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return rec.batch === true && Array.isArray(rec.items);
}

export function buildBgSubagentDeliveryMessage(items: ReadonlyArray<BgNotificationItem<BgSubagentDeliveryPayload>>): {
  content: string;
  details: Record<string, unknown>;
} {
  if (items.length === 1) {
    const only = items[0]!;
    return {
      content: only.payload.content,
      details: { ...only.payload.result },
    };
  }
  return {
    content: items.map((item) => item.payload.content).join("\n\n"),
    details: {
      batch: true,
      count: items.length,
      items: items.map((item) => ({
        bgId: item.payload.bgId,
        content: item.payload.content,
        result: item.payload.result,
      })),
    },
  };
}

export function registerBackgroundSubagentRenderer(pi: ExtensionAPI): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer(BG_SUBAGENT_RESULT_MESSAGE_TYPE, (message, options, theme) => {
    const contentText = typeof message.content === "string" ? message.content : "";
    const keyHintFn = (options as { keyHint?: (binding: string, desc: string) => string } | undefined)?.keyHint;
    const expandHint = typeof keyHintFn === "function" ? keyHintFn("app.tools.expand", "to expand") : undefined;
    return makeToggleableLinesComponent(options.expanded, (width, isExpanded) => {
      if (isBgSubagentBatchDetails(message.details)) {
        const lines: string[] = [];
        for (let i = 0; i < message.details.items.length; i += 1) {
          const item = message.details.items[i]!;
          if (i > 0) lines.push("");
          lines.push(
            ...renderSubagentResultLines(
              { content: [{ type: "text", text: item.content }], details: item.result },
              { expanded: isExpanded, isPartial: false, padX: 1, ...(expandHint ? { expandHint } : {}) },
              width,
              theme as FooterThemeAdapter,
            ),
          );
        }
        return lines;
      }
      return renderSubagentResultLines(
        { content: [{ type: "text", text: contentText }], details: message.details },
        { expanded: isExpanded, isPartial: false, padX: 1, ...(expandHint ? { expandHint } : {}) },
        width,
        theme as FooterThemeAdapter,
      );
    });
  });
}

export function createBackgroundLivePolicyResolver(
  agentDir: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): NonNullable<SubagentRequest["resolvePolicy"]> {
  return () => {
    const { effective } = resolveEffectiveConfigCached(agentDir, ctx.cwd, env);
    const planPhase = effective.bundledExtensions.plan !== false ? readSessionPlanState(ctx).phase : "idle";
    return {
      guardrails: effective.guardrails,
      readonlyModeEnabled: true,
      planMode:
        planPhase === "planning" || planPhase === "reviewing"
          ? { active: true, allowPlanFileWrite: false, teaHome: agentDir }
          : undefined,
      activeWorkflowRunPaths: readSessionActiveWorkflowRunPaths(ctx),
    };
  };
}

export function notifyUiSafe(ctx: ExtensionContext | null, message: string): boolean {
  try {
    ctx?.ui?.notify?.(message, "info");
    return true;
  } catch {
    return false;
  }
}
