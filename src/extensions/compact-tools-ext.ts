import type { ExtensionAPI, ExtensionContext, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { makeLinesComponent } from "../core/subagent-render.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../core/tui-footer.js";
import {
  ToolTimelineGroupTracker,
  countDiffLineStats,
  extractToolTargetLabel,
  formatCompactThinkingLine,
  formatGroupedToolBulletLine,
} from "./tool-timeline-group.js";

export { countDiffLineStats };

const TOOLS_DISPLAY_ENTRY_TYPE = "tea-tools-display";
const RUNNING_BLINK_INTERVAL_MS = 500;
const COMPACT_BUILTINS = new Set(["read", "edit", "write", "grep", "find", "ls", "bash", "powershell"]);
const SKIP_TOOLS = new Set(["subagent", "parallel_readonly_subagents"]);

interface CompactToolsState {
  compact: boolean;
  runningBlinkFilled: boolean;
  blinkTimer: ReturnType<typeof setInterval> | null;
  thinkingStartedAt: number | null;
  thinkingEndedAt: number | null;
  sawTextInMessage: boolean;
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
  let compact = true;
  try {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === TOOLS_DISPLAY_ENTRY_TYPE) {
        const data = entry.data as { compact?: unknown } | undefined;
        if (typeof data?.compact === "boolean") compact = data.compact;
      }
    }
  } catch {
    return compact;
  }
  return compact;
}

function extractResultText(result: RenderResultLike): string {
  return result.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n");
}

function extractEditDiffStats(toolName: string, details: unknown): { added: number; removed: number } | undefined {
  if (toolName !== "edit") return undefined;
  const diff = (details as { diff?: unknown } | undefined)?.diff;
  return typeof diff === "string" && diff.length > 0 ? countDiffLineStats(diff) : undefined;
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
  return makeLinesComponent((width) => {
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
  });
}

function delegateBaseCall(
  base: ToolRenderers | undefined,
  toolName: string,
  args: unknown,
  theme: ThemeLike,
  ctx: RenderContextLike,
): RenderableComponent {
  if (!base?.renderCall) {
    const fallback = makeLinesComponent((width) => [
      truncateAnsiToWidth(`${theme.fg("toolTitle", theme.bold(toolName))} ${theme.fg("dim", extractToolTargetLabel(toolName, args))}`, Math.max(1, width)),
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
      const node = tracker.upsert({
        id,
        toolName,
        label: extractToolTargetLabel(toolName, args),
        isPartial: ctx.isPartial,
        isError: ctx.isError,
        expanded: ctx.expanded,
        invalidate: ctx.invalidate,
      });
      syncBlinkTimer(state, tracker);

      if (!state.compact || tracker.isEpochExpanded(id)) {
        return delegateBaseCall(base, toolName, args, t, ctx) as never;
      }

      return makeLinesComponent((width) => {
        if (!tracker.isEpochLeader(id)) return [];
        const groups = tracker.getEpochGroups(node.epoch);
        const targetGroups = groups.length > 0 ? groups : [[node]];
        return targetGroups.map((members) =>
          formatGroupedToolBulletLine(members, width, ctx.outputPad, t, {
            runningFilled: state.runningBlinkFilled,
          }),
        );
      }) as never;
    },
    renderResult(result, options, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      const t = theme as unknown as ThemeLike;
      const res = result as RenderResultLike;
      const id = resolveCallId(toolName, ctx);
      const diffStats = extractEditDiffStats(toolName, res.details);
      tracker.upsert({
        id,
        toolName,
        label: ctx.args ? extractToolTargetLabel(toolName, ctx.args) : undefined,
        isPartial: options.isPartial,
        isError: ctx.isError,
        expanded: options.expanded,
        invalidate: ctx.invalidate,
        diffStats,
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

function extractThinkingTextFromMessage(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; thinking?: unknown } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "thinking"))
    .map((b) => (typeof b.thinking === "string" ? b.thinking.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
}

function messageHasVisibleText(message: unknown): boolean {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string" && ((b as { text: string }).text.trim().length > 0)),
  );
}

function handleAssistantMessageUpdate(
  event: { assistantMessageEvent?: unknown },
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  now: () => number,
): void {
  const ev = event.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
  const evType = ev?.type;
  if (evType === "thinking_delta") {
    if (state.thinkingStartedAt === null) {
      state.thinkingStartedAt = now();
      if (tracker.hasNodesInCurrentEpoch()) tracker.bumpEpoch();
    }
    return;
  }
  const endsThinking = evType === "text_delta" || evType === "toolcall_start" || evType === "toolcall_delta";
  if (endsThinking && state.thinkingStartedAt !== null && state.thinkingEndedAt === null) {
    state.thinkingEndedAt = now();
  }
  const hasVisibleDelta = evType === "text_delta" && typeof ev?.delta === "string" && ev.delta.trim().length > 0;
  if (hasVisibleDelta && !state.sawTextInMessage) {
    state.sawTextInMessage = true;
    tracker.bumpEpoch();
  }
}

function handleAssistantMessageEnd(
  message: unknown,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  now: () => number,
): void {
  if ((message as { role?: unknown } | undefined)?.role !== "assistant") return;
  if (state.thinkingStartedAt !== null) {
    const end = state.thinkingEndedAt ?? now();
    const thinkingText = extractThinkingTextFromMessage(message);
    if (thinkingText) tracker.recordThinkingDuration(thinkingText, Math.max(0, end - state.thinkingStartedAt));
  }
  if (messageHasVisibleText(message) || (extractThinkingTextFromMessage(message) && tracker.hasNodesInCurrentEpoch())) {
    tracker.bumpEpoch();
  }
}

function wireTimelineEvents(
  pi: ExtensionAPI,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  now: () => number,
): void {
  pi.on("session_start", (_event, ctx) => {
    stopBlinkTimer(state);
    state.compact = restoreCompactMode(ctx);
    state.thinkingStartedAt = null;
    state.thinkingEndedAt = null;
    state.sawTextInMessage = false;
    tracker.reset();
  });

  pi.on("session_shutdown", () => stopBlinkTimer(state));
  pi.on("agent_end", () => stopBlinkTimer(state));
  pi.on("agent_start", () => tracker.bumpEpoch());
  pi.on("tool_execution_start", (event) => {
    if (SKIP_TOOLS.has(event.toolName) && tracker.hasNodesInCurrentEpoch()) tracker.bumpEpoch();
  });

  pi.on("message_start", (event) => {
    if ((event.message as { role?: unknown } | undefined)?.role !== "assistant") return;
    state.thinkingStartedAt = null;
    state.thinkingEndedAt = null;
    state.sawTextInMessage = false;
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
    sawTextInMessage: false,
  };
  const tracker = new ToolTimelineGroupTracker();

  wireTimelineEvents(pi, state, tracker, now);

  if (typeof pi.registerToolRenderer === "function") {
    pi.registerToolRenderer((toolName, next) => {
      const base = next();
      if (SKIP_TOOLS.has(toolName)) return base;
      if (COMPACT_BUILTINS.has(toolName) || !base?.renderResult) {
        return buildBulletTimelineRenderers(toolName, base, state, tracker);
      }
      return base;
    });
  }

  if (typeof pi.registerMarkdownTransformer === "function") {
    pi.registerMarkdownTransformer(
      (markdown, context) => {
        if (!state.compact) return markdown;
        const durationMs = context.isStreaming
          ? state.thinkingStartedAt !== null
            ? Math.max(0, now() - state.thinkingStartedAt)
            : undefined
          : tracker.lookupThinkingDuration(markdown);
        return formatCompactThinkingLine(markdown, {
          isStreaming: context.isStreaming,
          durationMs,
          availableWidth: context.availableWidth,
        });
      },
      { messageTypes: ["assistant-thinking"] },
    );
  }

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
      handleToolsDisplayCommand(pi, state, args, ctx);
    },
  });
}
