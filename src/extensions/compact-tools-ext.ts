import type { ExtensionAPI, ExtensionContext, MessageUpdateEvent, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { makeCachedLinesComponent, makeLinesComponent } from "../core/subagent-render.js";
import { registerTurnHeaders } from "./prompt-editor-ext.js";
import { findLatestBranchCustomEntryData, isInteractiveTuiMode } from "./session/branch-state.js";
import { SKILL_INVOCATION_MESSAGE_TYPE } from "./session/skill-invocation.js";
import { HIDDEN_THINKING_LABEL, formatExpandedThinkingMarkdown } from "./tui/thinking-preview.js";
import {
  extractErrorTailLines,
  formatCompactEditDiffLines,
  formatErrorTailLines,
} from "./tui/diff-preview.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../core/tui-footer.js";
import {
  type ToolGroupNode,
  type ToolRailPosition,
  ToolTimelineGroupTracker,
  countDiffLineStats,
  extractToolTargetLabel,
  formatGroupedToolBulletLine,
  formatToolDisplayName,
} from "./tool-timeline-group.js";

export { countDiffLineStats };

const TOOLS_DISPLAY_ENTRY_TYPE = "tea-tools-display";
const RUNNING_BLINK_INTERVAL_MS = 500;
const COMPACT_BUILTINS = new Set(["read", "edit", "write", "grep", "find", "ls", "bash", "powershell"]);
const SKIP_TOOLS = new Set(["subagent", "parallel_readonly_subagents", "ask_user", "background_task"]);

function isCompactableTool(toolName: string, base: ToolRenderers | undefined): boolean {
  if (SKIP_TOOLS.has(toolName)) return false;
  if (COMPACT_BUILTINS.has(toolName) || toolName.startsWith("mcp__") || toolName === "codemode") return true;
  return !base?.renderResult;
}

interface CompactToolsState {
  compact: boolean;
  runningBlinkFilled: boolean;
  blinkTimer: ReturnType<typeof setInterval> | null;
  thinkingStartedAt: number | null;
  thinkingEndedAt: number | null;
  sawNarration: boolean;
}

interface ThemeLike {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
}

interface RenderResultLike {
  content: ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
}

interface RenderContextLike {
  toolCallId?: string;
  args?: Record<string, unknown>;
  state: Record<string, unknown>;
  cwd: string;
  argsComplete: boolean;
  isPartial: boolean;
  expanded: boolean;
  isError: boolean;
  durationMs?: number;
  outputPad: number;
  invalidate?: () => void;
  lastComponent?: unknown;
}

interface RenderableComponent {
  render(width: number): string[];
  invalidate?(): void;
}

function restoreCompactMode(ctx: ExtensionContext): boolean {
  const data = findLatestBranchCustomEntryData<{ compact?: unknown }>(ctx, [TOOLS_DISPLAY_ENTRY_TYPE]);
  return typeof data?.compact === "boolean" ? data.compact : true;
}

function extractResultText(result: RenderResultLike): string {
  return result.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n");
}

function extractEditDiffData(
  toolName: string,
  details: unknown,
): { diffStats?: { added: number; removed: number }; diffPreview?: string } {
  if (toolName !== "edit") return {};
  const diff = (details as { diff?: unknown } | undefined)?.diff;
  if (typeof diff !== "string" || diff.length === 0) return {};
  return { diffStats: countDiffLineStats(diff), diffPreview: diff };
}

function extractFilePathArg(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as { file_path?: unknown; path?: unknown };
  const raw = rec.file_path ?? rec.path;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function countNonEmptyOutputLines(toolName: string, result: RenderResultLike, isPartial: boolean, isError: boolean): number | undefined {
  if (isPartial || isError || (toolName !== "bash" && toolName !== "powershell")) return undefined;
  const raw = extractResultText(result).trim();
  if (!raw) return undefined;
  return raw.split(/\r?\n/).length;
}

function renderGroupEvidenceLines(
  members: readonly ToolGroupNode[],
  width: number,
  padX: number,
  hasFollowingGroup: boolean,
  theme: ThemeLike,
): string[] {
  const last = members[members.length - 1]!;
  const pad = " ".repeat(Math.max(0, padX));
  const railPrefix = hasFollowingGroup ? `${pad}${theme.fg("dim", "│ ")}  ` : `${pad}  `;
  if (last.isError && last.errorTail && last.errorTail.length > 0) {
    return formatErrorTailLines(last.errorTail, width, railPrefix, theme);
  }
  if (!last.isError && !last.isPartial && members.length === 1 && last.toolName === "edit" && last.diffPreview) {
    return formatCompactEditDiffLines(last.diffPreview, last.filePath, width, railPrefix, theme, 3);
  }
  return [];
}

function resolveCallId(toolName: string, ctx: RenderContextLike): string {
  if (typeof ctx.toolCallId === "string" && ctx.toolCallId.trim()) return ctx.toolCallId;
  const existing = ctx.state.__teaSynthToolCallId;
  if (typeof existing === "string") return existing;
  const created = `${toolName}-${Math.random().toString(36).slice(2, 10)}`;
  ctx.state.__teaSynthToolCallId = created;
  return created;
}

function wrapBoxedDelegate(
  component: RenderableComponent,
  ctx: RenderContextLike,
  theme: ThemeLike,
): RenderableComponent {
  const bgKey = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
  return makeCachedLinesComponent(
    (width) => {
      const safeWidth = Math.max(1, Math.floor(width));
      const pad = " ".repeat(Math.max(0, ctx.outputPad));
      const innerWidth = Math.max(1, safeWidth - pad.length * 2);
      const rendered = component.render(innerWidth);
      return rendered.map((line) => {
        const clipped = truncateAnsiToWidth(line, innerWidth);
        const fill = " ".repeat(Math.max(0, safeWidth - pad.length - measureVisibleWidth(clipped)));
        const full = `${pad}${clipped}${fill}`;
        return theme.bg ? theme.bg(bgKey, full) : full;
      });
    },
    undefined,
    () => component.invalidate?.(),
  );
}

function delegateBaseCall(
  base: ToolRenderers | undefined,
  toolName: string,
  args: unknown,
  theme: ThemeLike,
  ctx: RenderContextLike,
): RenderableComponent {
  if (!base?.renderCall) {
    const displayName = formatToolDisplayName(toolName);
    const fallback = makeLinesComponent((width) => [
      truncateAnsiToWidth(`${theme.fg("toolTitle", theme.bold(displayName))} ${theme.fg("dim", extractToolTargetLabel(toolName, args))}`, Math.max(1, width)),
    ]);
    return wrapBoxedDelegate(fallback, ctx, theme);
  }
  const baseCtx = { ...ctx, lastComponent: ctx.state.__teaBaseCallComp };
  const comp = (base.renderCall as (a: unknown, t: unknown, c: unknown) => RenderableComponent)(args, theme, baseCtx);
  ctx.state.__teaBaseCallComp = comp;
  return base.renderShell === "self" ? comp : wrapBoxedDelegate(comp, ctx, theme);
}

function delegateBaseResult(
  base: ToolRenderers | undefined,
  result: RenderResultLike,
  options: { expanded: boolean; isPartial: boolean },
  theme: ThemeLike,
  ctx: RenderContextLike,
): RenderableComponent {
  if (!base?.renderResult) {
    const raw = extractResultText(result);
    const allLines = raw ? raw.split(/\r?\n/) : [];
    const color = ctx.isError ? "error" : "toolOutput";
    const fallback = makeLinesComponent((width) =>
      allLines.map((line) => truncateAnsiToWidth(theme.fg(color, line), Math.max(1, width))),
    );
    return wrapBoxedDelegate(fallback, ctx, theme);
  }
  const baseCtx = { ...ctx, lastComponent: ctx.state.__teaBaseResultComp };
  const comp = (base.renderResult as (r: unknown, o: unknown, t: unknown, c: unknown) => RenderableComponent)(
    result,
    options,
    theme,
    baseCtx,
  );
  ctx.state.__teaBaseResultComp = comp;
  return base.renderShell === "self" ? comp : wrapBoxedDelegate(comp, ctx, theme);
}

function stopBlinkTimer(state: CompactToolsState): void {
  if (state.blinkTimer !== null) {
    clearInterval(state.blinkTimer);
    state.blinkTimer = null;
  }
  state.runningBlinkFilled = false;
}

function syncBlinkTimer(state: CompactToolsState, tracker: ToolTimelineGroupTracker): void {
  if (!state.compact || !tracker.hasPartialNodes()) {
    stopBlinkTimer(state);
    return;
  }
  if (state.blinkTimer !== null) return;
  state.blinkTimer = setInterval(() => {
    if (!state.compact || !tracker.hasPartialNodes()) {
      stopBlinkTimer(state);
      return;
    }
    state.runningBlinkFilled = !state.runningBlinkFilled;
    tracker.invalidatePartialLeaders();
  }, RUNNING_BLINK_INTERVAL_MS);
  state.blinkTimer.unref?.();
}

function buildBulletTimelineRenderers(
  toolName: string,
  base: ToolRenderers | undefined,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
): ToolRenderers {
  return {
    ...(base ?? {}),
    renderShell: "self",
    renderCall(args, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      const t = theme as unknown as ThemeLike;
      const id = resolveCallId(toolName, ctx);
      tracker.upsert({
        id,
        toolName,
        label: extractToolTargetLabel(toolName, args),
        filePath: extractFilePathArg(args),
        isPartial: ctx.isPartial,
        isError: ctx.isError,
        expanded: ctx.expanded,
        invalidate: ctx.invalidate,
      });
      syncBlinkTimer(state, tracker);

      if (!state.compact || tracker.isEpochExpanded(id)) {
        return delegateBaseCall(base, toolName, args, t, ctx) as never;
      }

      const rawKeyHint = (context as { keyHint?: (binding: string, desc: string) => string } | undefined)?.keyHint;
      const expandHint = typeof rawKeyHint === "function" ? rawKeyHint("app.tools.expand", "to expand") : undefined;
      return makeCachedLinesComponent(
        (width) => {
          const groups = tracker.getLeaderGroups(id);
          return groups.flatMap((members, idx) => {
            const rail: ToolRailPosition =
              groups.length <= 1 ? "only" : idx === 0 ? "first" : idx === groups.length - 1 ? "last" : "middle";
            const bullet = formatGroupedToolBulletLine(members, width, ctx.outputPad, t, {
              runningFilled: state.runningBlinkFilled,
              rail,
              ...(expandHint ? { expandHint } : {}),
            });
            const evidence = renderGroupEvidenceLines(members, width, ctx.outputPad, idx < groups.length - 1, t);
            return [bullet, ...evidence];
          });
        },
        () => tracker.getEpochRenderKey(id, state.runningBlinkFilled),
      ) as never;
    },
    renderResult(result, options, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      const t = theme as unknown as ThemeLike;
      const res = result as RenderResultLike;
      const id = resolveCallId(toolName, ctx);
      const { diffStats, diffPreview } = extractEditDiffData(toolName, res.details);
      const errorTail = ctx.isError && !options.isPartial ? extractErrorTailLines(extractResultText(res), 3) : undefined;
      const outputLines = countNonEmptyOutputLines(toolName, res, options.isPartial, ctx.isError);
      tracker.upsert({
        id,
        toolName,
        label: ctx.args ? extractToolTargetLabel(toolName, ctx.args) : undefined,
        filePath: ctx.args ? extractFilePathArg(ctx.args) : undefined,
        isPartial: options.isPartial,
        isError: ctx.isError,
        expanded: options.expanded,
        invalidate: ctx.invalidate,
        diffStats,
        diffPreview,
        errorTail,
        outputLines,
      });
      syncBlinkTimer(state, tracker);

      if (!state.compact || tracker.isEpochExpanded(id)) {
        return delegateBaseResult(base, res, options, t, ctx) as never;
      }
      return makeLinesComponent(() => []) as never;
    },
  };
}

function handleToolsDisplayCommand(pi: ExtensionAPI, state: CompactToolsState, args: string, ctx: ExtensionContext): void {
  const sub = args.trim().toLowerCase();
  if (sub === "status") {
    ctx.ui.notify(
      `Tool output display mode: ${state.compact ? "compact (grouped bullet timeline, Ctrl+O expand)" : "verbose (Pi default)"}.`,
      "info",
    );
    return;
  }
  if (sub === "help" || sub === "-h" || sub === "--help") {
    ctx.ui.notify("Usage: /tools [compact | verbose | status]", "info");
    return;
  }
  if (sub !== "" && sub !== "compact" && sub !== "verbose" && sub !== "default") {
    ctx.ui.notify("Usage: /tools [compact | verbose | status]", "warning");
    return;
  }
  state.compact = sub === "compact" ? true : sub === "verbose" || sub === "default" ? false : !state.compact;
  if (!state.compact) stopBlinkTimer(state);
  pi.appendEntry(TOOLS_DISPLAY_ENTRY_TYPE, { compact: state.compact });
  ctx.ui.notify(
    state.compact
      ? "Tool output mode: compact (grouped bullet timeline; Ctrl+O or click expands)."
      : "Tool output mode: verbose (Pi built-in previews).",
    "info",
  );
}

function hasNarration(message: MessageUpdateEvent["message"]): boolean {
  return message?.role === "assistant" && message.content.some((block) =>
    (block.type === "text" && block.text.trim()) || (block.type === "thinking" && block.thinking.trim()),
  );
}

function handleAssistantMessageUpdate(
  { message, assistantMessageEvent: ev }: MessageUpdateEvent,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  now: () => number,
): void {
  if (ev.type === "thinking_delta") state.thinkingStartedAt ??= now();
  const endsThinking = ev.type === "text_delta" || ev.type === "toolcall_start" || ev.type === "toolcall_delta";
  if (endsThinking && state.thinkingStartedAt !== null) state.thinkingEndedAt ??= now();
  if (state.sawNarration) return;
  const visibleDelta = (ev.type === "text_delta" || ev.type === "thinking_delta") && ev.delta.trim();
  if (visibleDelta || hasNarration(message)) {
    state.sawNarration = true;
    tracker.separateNarration();
  }
}

function handleAssistantMessageEnd(
  message: MessageUpdateEvent["message"],
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  now: () => number,
): void {
  if (message.role !== "assistant") return;
  if (state.thinkingStartedAt !== null) {
    const end = state.thinkingEndedAt ?? now();
    const thinkingText = message.content.filter((b) => b.type === "thinking").map((b) => b.thinking.trim()).join("\n\n");
    if (thinkingText) tracker.recordThinkingDuration(thinkingText, Math.max(0, end - state.thinkingStartedAt));
  }
  if (!state.sawNarration && hasNarration(message)) tracker.separateNarration();
}

function indexToolPositions(session: ExtensionContext["sessionManager"]): Map<string, number> {
  const positions = new Map<string, number>();
  let position = 0;
  for (const entry of session.buildContextEntries?.() ?? session.getEntries()) {
    if (entry.type === "custom_message" && entry.customType === SKILL_INVOCATION_MESSAGE_TYPE && entry.display) {
      position++;
      continue;
    }
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "user" || hasNarration(message)) position++;
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "toolCall") positions.set(block.id, position++);
    }
  }
  return positions;
}

function wireToolRenderers(pi: ExtensionAPI, state: CompactToolsState, tracker: ToolTimelineGroupTracker): void {
  let session: ExtensionContext["sessionManager"] | undefined;
  let lastLeaf: string | null | undefined;

  function reset(ctx: ExtensionContext, keepRendered = false) {
    session = ctx.sessionManager;
    lastLeaf = session.getLeafId?.();
    tracker.reset(indexToolPositions(session), keepRendered);
  }

  pi.on("session_start", (_event, ctx) => {
    stopBlinkTimer(state);
    state.compact = restoreCompactMode(ctx);
    state.thinkingStartedAt = null;
    state.thinkingEndedAt = null;
    state.sawNarration = false;
    if (isInteractiveTuiMode(ctx)) {
      ctx.ui.setHiddenThinkingLabel?.(state.compact ? HIDDEN_THINKING_LABEL : undefined);
    }
    // Pi constructs transcript components before session_start on reload and session switches.
    reset(ctx, true);
  });
  pi.on("session_tree", (_event, ctx) => reset(ctx));
  pi.on("session_compact", (_event, ctx) => reset(ctx));

  pi.registerToolRenderer?.((toolName, next) => {
    const base = next();
    // Boundary drafts rebuild the transcript without emitting session_compact.
    if (session) {
      const leaf = session.getLeafEntry?.();
      let entry = leaf;
      while (entry && entry.id !== lastLeaf) {
        if (entry.type === "compaction") {
          tracker.reset(indexToolPositions(session));
          break;
        }
        entry = entry.parentId ? session.getEntry(entry.parentId) : undefined;
      }
      lastLeaf = leaf?.id;
    }
    if (!isCompactableTool(toolName, base)) {
      tracker.bumpEpoch();
      return base;
    }
    return buildBulletTimelineRenderers(toolName, base, state, tracker);
  });
}

function wireTimelineEvents(
  pi: ExtensionAPI,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  now: () => number,
): void {
  pi.on("session_tree", (_event, ctx) => {
    const next = restoreCompactMode(ctx);
    if (next !== state.compact) {
      state.compact = next;
      if (isInteractiveTuiMode(ctx)) {
        ctx.ui.setHiddenThinkingLabel?.(state.compact ? HIDDEN_THINKING_LABEL : undefined);
      }
      tracker.invalidateAll();
    }
  });
  pi.on("session_shutdown", () => stopBlinkTimer(state));
  pi.on("agent_end", () => stopBlinkTimer(state));
  pi.on("agent_start", () => tracker.bumpEpoch());

  pi.on("message_start", (event) => {
    const isDisplayedSkillTurn =
      event.message.role === "custom" &&
      event.message.customType === SKILL_INVOCATION_MESSAGE_TYPE &&
      event.message.display;
    if (event.message.role === "user" || isDisplayedSkillTurn) tracker.bumpEpoch();
    if (event.message.role !== "assistant") return;
    tracker.startAssistantMessage();
    state.thinkingStartedAt = null;
    state.thinkingEndedAt = null;
    state.sawNarration = false;
  });

  pi.on("message_update", (event) => handleAssistantMessageUpdate(event, state, tracker, now));
  pi.on("message_end", (event) => handleAssistantMessageEnd(event.message, state, tracker, now));
}

export function registerCompactToolsExtension(pi: ExtensionAPI, now: () => number = () => Date.now()): void {
  const state: CompactToolsState = {
    compact: true,
    runningBlinkFilled: false,
    blinkTimer: null,
    thinkingStartedAt: null,
    thinkingEndedAt: null,
    sawNarration: false,
  };
  const tracker = new ToolTimelineGroupTracker();

  wireToolRenderers(pi, state, tracker);
  wireTimelineEvents(pi, state, tracker, now);

  registerTurnHeaders(pi, (markdown, context) => {
    if (!state.compact) return markdown;
    const durationMs = context.isStreaming
      ? state.thinkingStartedAt !== null
        ? Math.max(0, now() - state.thinkingStartedAt)
        : undefined
      : tracker.lookupThinkingDuration(markdown);
    return formatExpandedThinkingMarkdown(markdown, {
      isStreaming: context.isStreaming,
      durationMs,
    });
  });

  pi.registerCommand("tools", {
    description: "Toggle grouped bullet tool timeline (default: compact; Ctrl+O expands): /tools [compact|verbose|status]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const opts = [
        { value: "compact", label: "compact", description: "Grouped single-line bullet timeline (default)" },
        { value: "verbose", label: "verbose", description: "Pi built-in multi-line boxed previews" },
        { value: "status", label: "status", description: "Show current tool output mode" },
      ].filter((item) => item.value.startsWith(needle));
      return opts.length > 0 ? opts : null;
    },
    async handler(args, ctx) {
      const wasCompact = state.compact;
      handleToolsDisplayCommand(pi, state, args, ctx);
      if (state.compact !== wasCompact) {
        if (isInteractiveTuiMode(ctx)) {
          ctx.ui.setHiddenThinkingLabel?.(state.compact ? HIDDEN_THINKING_LABEL : undefined);
        }
        tracker.invalidateAll();
      }
    },
  });
}
