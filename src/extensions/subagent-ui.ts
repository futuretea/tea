import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentCapability } from "../core/config-layers.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  type SubagentActivityEvent,
  SubagentActivityLog,
  type SubagentLiveProgress,
  formatSubagentActivity,
} from "../core/subagent-policy.js";
import {
  type ActiveSubagentWidgetEntry,
  type PlainRenderComponent,
  type SubagentRenderOptions,
  type ToolResultLike,
  makeLinesComponent,
  renderActiveSubagentsWidgetLines,
  renderParallelCallLines,
  renderParallelResultLines,
  renderSubagentCallLines,
  renderSubagentResultLines,
} from "../core/subagent-render.js";
import type { FooterThemeAdapter } from "../core/tui-footer.js";

const ACTIVE_WIDGET_KEY = "tea-subagents";

export function syncActiveSubagentsWidget(
  ctx: ExtensionContext,
  activeRuns: ReadonlyMap<string, ActiveSubagentWidgetEntry>,
): void {
  if (!ctx.hasUI) return;
  const ui = ctx.ui as {
    setWidget?: (
      key: string,
      content: ((tui: unknown, theme: FooterThemeAdapter) => PlainRenderComponent) | undefined,
    ) => void;
  };
  if (typeof ui.setWidget !== "function") return;
  if (activeRuns.size === 0) {
    ui.setWidget(ACTIVE_WIDGET_KEY, undefined);
    return;
  }
  const snapshot = [...activeRuns.values()];
  ui.setWidget(ACTIVE_WIDGET_KEY, (_tui, theme) =>
    makeLinesComponent((w) => renderActiveSubagentsWidgetLines(snapshot, w, theme)),
  );
}

export function createInitialSubagentProgress(args: {
  role: string;
  capability: SubagentCapability;
  model?: string;
  effort?: string;
  maxTurns?: number;
  startedAt: number;
}): SubagentLiveProgress {
  return {
    kind: "subagent_progress",
    role: args.role,
    capability: args.capability,
    model: args.model,
    effort: args.effort,
    turn: 1,
    maxTurns: args.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
    startedAt: args.startedAt,
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    steps: [],
    totalSteps: 0,
  };
}

export function createSingleActivityUpdater(args: {
  toolLabel: string;
  role: string;
  capability: SubagentCapability;
  model?: string;
  effort?: string;
  maxTurns: number;
  startedAt: number;
  onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void) | undefined;
  onDetailChange?: (detail: string) => void;
}): (event: SubagentActivityEvent) => void {
  const log = new SubagentActivityLog();
  let currentTurn = 1;
  return (event) => {
    currentTurn = event.turn;
    if (event.kind === "tool_call") log.recordToolCall(event.toolName ?? "tool", event.detail, event.toolCallId);
    else if (event.kind === "tool_blocked") {
      log.recordToolBlocked(event.toolName ?? "tool", event.detail ?? "blocked", event.toolCallId);
    } else if (event.kind === "tool_result") {
      log.recordToolResult(event.toolName ?? "tool", Boolean(event.isError), event.toolCallId);
    }

    const usage = event.usage ?? log.getUsage();
    const activityLine = formatSubagentActivity(event);
    if (event.kind !== "usage_update") {
      const detail = event.toolName ? `${event.toolName}${event.detail ? ` ${event.detail}` : ""}` : "thinking";
      args.onDetailChange?.(detail);
    }

    const progress: SubagentLiveProgress = {
      kind: "subagent_progress",
      role: args.role,
      capability: args.capability,
      model: args.model,
      effort: args.effort,
      turn: currentTurn,
      maxTurns: event.maxTurns || args.maxTurns,
      startedAt: args.startedAt,
      toolCalls: log.getTotalSteps(),
      usage,
      steps: log.getSteps(),
      totalSteps: log.getTotalSteps(),
    };
    args.onUpdate?.({
      content: [{ type: "text", text: `[${args.toolLabel}] Running @${args.role} [${args.capability}] (${activityLine})` }],
      details: progress,
    });
  };
}

export function renderSubagentCallComponent(
  args: { agent?: string; prompt?: string } | undefined,
  theme: unknown,
): PlainRenderComponent {
  return makeLinesComponent((w) => renderSubagentCallLines(args, w, theme as FooterThemeAdapter));
}

export function renderSubagentResultComponent(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  theme: unknown,
): PlainRenderComponent {
  return makeLinesComponent((w) => renderSubagentResultLines(result, options, w, theme as FooterThemeAdapter));
}

export function renderParallelCallComponent(
  args: { tasks?: ReadonlyArray<{ id?: string; agent?: string }> } | undefined,
  theme: unknown,
): PlainRenderComponent {
  return makeLinesComponent((w) => renderParallelCallLines(args, w, theme as FooterThemeAdapter));
}

export function renderParallelResultComponent(
  result: ToolResultLike,
  options: SubagentRenderOptions,
  theme: unknown,
): PlainRenderComponent {
  return makeLinesComponent((w) => renderParallelResultLines(result, options, w, theme as FooterThemeAdapter));
}
