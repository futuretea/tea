import type { ExtensionAPI, ExtensionContext, MessageUpdateEvent, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { syncGlobalPiSettings } from "../core/config-layers.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { normalizeThinkingDisplayMode, normalizeToolDisplayMode, persistDisplayConfig } from "../core/config/display-config.js";
import { isLeftClick, makeCachedLinesComponent, makeLinesComponent, type TuiMouseEventLike } from "../core/tui/action-hint.js";
import { formatCodemodeCompactCallsLabel } from "../core/tui/tool-codeblock-codemode.js";
import { DEFAULT_EXPANDED_PREVIEW_LINES, DEFAULT_FULL_EXPAND_MAX_LINES } from "../core/tui/tool-codeblock-render.js";
import { registerTurnHeaders } from "./prompt-editor-ext.js";
import { findLatestBranchCustomEntryData, isInteractiveTuiMode } from "./session/branch-state.js";
import { SKILL_INVOCATION_MESSAGE_TYPE } from "./session/skill-invocation.js";
import { HIDDEN_THINKING_LABEL, formatExpandedThinkingMarkdown } from "./tui/thinking-preview.js";
import {
  type CodeBlockRenderContext,
  type CodeBlockResultLike,
  ToolCodeBlockController,
} from "./tui/tool-codeblock-host.js";
import {
  ToolTimelineGroupTracker,
  countDiffLineStats,
  extractToolTargetLabel,
  formatEpochToolLines,
} from "./tool-timeline-group.js";

export { countDiffLineStats };

const TOOLS_DISPLAY_ENTRY_TYPE = "tea-tools-display";
const RUNNING_BLINK_INTERVAL_MS = 500;
const COMPACT_BUILTINS = new Set(["read", "edit", "write", "grep", "find", "ls", "bash", "powershell"]);
const SKIP_TOOLS = new Set(["subagent", "parallel_readonly_subagents", "ask_user", "html_view", "background_task", "plan_submit", "todo_write", "advisor"]);

function isCompactableTool(toolName: string, base: ToolRenderers | undefined): boolean {
  if (SKIP_TOOLS.has(toolName)) return false;
  if (COMPACT_BUILTINS.has(toolName) || toolName.startsWith("mcp__") || toolName === "codemode") return true;
  return !base?.renderResult;
}

interface CompactToolsState {
  compact: boolean;
  maxToolLines?: number;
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

function resolveConfiguredDisplay(
  cwd: string,
  env: NodeJS.ProcessEnv,
): { tools: "compact" | "expanded"; thinking: "collapsed" | "expanded"; maxToolLines?: number } {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.display;
}

function restoreCompactMode(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
  const data = findLatestBranchCustomEntryData<{ compact?: unknown }>(ctx, [TOOLS_DISPLAY_ENTRY_TYPE]);
  if (typeof data?.compact === "boolean") return data.compact;
  return resolveConfiguredDisplay(ctx.cwd, env).tools !== "expanded";
}

function extractEditDiffStats(toolName: string, details: unknown): { added: number; removed: number } | undefined {
  if (toolName !== "edit") return undefined;
  const diff = (details as { diff?: unknown } | undefined)?.diff;
  return typeof diff === "string" && diff.length > 0 ? countDiffLineStats(diff) : undefined;
}

function resolveCallId(toolName: string, ctx: CodeBlockRenderContext): string {
  if (typeof ctx.toolCallId === "string" && ctx.toolCallId.trim()) return ctx.toolCallId;
  const existing = ctx.state.__teaSynthToolCallId;
  if (typeof existing === "string") return existing;
  const created = `${toolName}-${Math.random().toString(36).slice(2, 10)}`;
  ctx.state.__teaSynthToolCallId = created;
  return created;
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

function resolveCallTimelineLabel(toolName: string, args: unknown, state: Record<string, unknown>): string {
  if (toolName === "codemode" && typeof state.__teaCodemodeLabel === "string") {
    return state.__teaCodemodeLabel;
  }
  return extractToolTargetLabel(toolName, args);
}

function resolveResultTimelineLabel(toolName: string, res: CodeBlockResultLike, ctx: CodeBlockRenderContext): string | undefined {
  if (toolName === "codemode") {
    const codemodeLabel = formatCodemodeCompactCallsLabel(res.details);
    if (codemodeLabel !== undefined) {
      ctx.state.__teaCodemodeLabel = codemodeLabel;
      return codemodeLabel;
    }
    delete ctx.state.__teaCodemodeLabel;
  }
  return ctx.args ? extractToolTargetLabel(toolName, ctx.args) : undefined;
}

function buildBulletTimelineRenderers(
  toolName: string,
  base: ToolRenderers | undefined,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  codeBlockController: ToolCodeBlockController,
): ToolRenderers {
  return {
    ...(base ?? {}),
    renderShell: "self",
    renderCall(args, theme, context) {
      const ctx = context as unknown as CodeBlockRenderContext;
      const t = theme as unknown as ThemeLike;
      const id = resolveCallId(toolName, ctx);
      codeBlockController.recordCall(id, toolName, args);
      tracker.upsert({
        id,
        toolName,
        label: resolveCallTimelineLabel(toolName, args, ctx.state),
        isPartial: ctx.isPartial,
        isError: ctx.isError,
        expanded: ctx.expanded,
        invalidate: ctx.invalidate,
      });
      syncBlinkTimer(state, tracker);

      const onCompactCardClick = state.compact ? () => { tracker.toggleEpochManualExpand(id); return true; } : undefined;
      if (!state.compact || tracker.isEpochExpanded(id)) {
        return codeBlockController.buildCallComponent(toolName, args, t, ctx, { detailExpanded: !state.compact && ctx.expanded, onCardClick: onCompactCardClick }) as never;
      }

      const expandHint = typeof ctx.keyHint === "function" ? ctx.keyHint("app.tools.expand", "to expand") : undefined;
      const bulletComp = makeCachedLinesComponent(
        (width) => formatEpochToolLines(tracker.getLeaderGroups(id), width, ctx.outputPad, t, { runningFilled: state.runningBlinkFilled, ...(expandHint ? { expandHint } : {}) }),
        () => tracker.getEpochRenderKey(id, state.runningBlinkFilled),
      );
      return {
        ...bulletComp,
        invalidate: () => { codeBlockController.clearCallRenderCache(ctx.state); bulletComp.invalidate(); },
        handleMouse: (event: TuiMouseEventLike) => (isLeftClick(event) ? (tracker.toggleEpochManualExpand(id), { handled: true }) : undefined),
      } as never;
    },
    renderResult(result, options, theme, context) {
      const ctx = context as unknown as CodeBlockRenderContext;
      const t = theme as unknown as ThemeLike;
      const res = result as CodeBlockResultLike;
      const id = resolveCallId(toolName, ctx);
      const diffStats = extractEditDiffStats(toolName, res.details);
      codeBlockController.recordResult(id, toolName, res, options.isPartial);
      tracker.upsert({
        id,
        toolName,
        label: resolveResultTimelineLabel(toolName, res, ctx),
        isPartial: options.isPartial,
        isError: ctx.isError,
        expanded: options.expanded,
        invalidate: ctx.invalidate,
        diffStats,
      });
      syncBlinkTimer(state, tracker);

      if (!state.compact || tracker.isEpochExpanded(id)) {
        const onCompactCardClick = state.compact ? () => { tracker.toggleEpochManualExpand(id); return true; } : undefined;
        return codeBlockController.buildResultComponent(
          toolName,
          res,
          { expanded: !state.compact && options.expanded, canExpandMore: !state.compact && !options.expanded, isPartial: options.isPartial, maxPreviewLines: state.maxToolLines, onCardClick: onCompactCardClick },
          t,
          ctx,
          diffStats,
        ) as never;
      }
      return makeLinesComponent(() => []) as never;
    },
  };
}

const TOOLS_USAGE =
  "Usage: /tools [compact | expanded | default <compact|expanded> | default thinking <collapsed|expanded> | copy [cmd|output|both] | status]";

async function handleDefaultSubcommand(
  pi: ExtensionAPI,
  state: CompactToolsState,
  tokens: string[],
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const teaHome = resolveTeaHome(env);
  const localPath = resolveLocalConfigPath(teaHome);

  if (tokens[1] === "thinking") {
    const mode = normalizeThinkingDisplayMode(tokens[2]);
    if (!mode) {
      ctx.ui.notify("Usage: /tools default thinking <collapsed|expanded>", "warning");
      return;
    }
    const saved = await persistDisplayConfig(localPath, "local", { thinking: mode });
    if (!saved.ok) {
      ctx.ui.notify(`Failed to save display.thinking: ${saved.error}`, "error");
      return;
    }
    try {
      await syncGlobalPiSettings(teaHome, env);
    } catch (err) {
      ctx.ui.notify(
        `Saved display.thinking = "${mode}" to ${saved.configPath}, but failed to sync settings.json: ${err instanceof Error ? err.message : String(err)}`,
        "warning",
      );
      return;
    }
    ctx.ui.notify(`Saved default display.thinking = "${mode}" to ${saved.configPath} (takes effect on next session/reload; Ctrl+T toggles now).`, "info");
    return;
  }

  const toolMode = normalizeToolDisplayMode(tokens[1]);
  if (!toolMode) {
    ctx.ui.notify("Usage: /tools default <compact|expanded> | /tools default thinking <collapsed|expanded>", "warning");
    return;
  }
  const saved = await persistDisplayConfig(localPath, "local", { tools: toolMode });
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save display.tools: ${saved.error}`, "error");
    return;
  }
  state.compact = toolMode === "compact";
  if (!state.compact) stopBlinkTimer(state);
  pi.appendEntry(TOOLS_DISPLAY_ENTRY_TYPE, { compact: state.compact });
  ctx.ui.notify(`Saved default display.tools = "${toolMode}" to ${saved.configPath} and applied to this session.`, "info");
}

async function handleCopySubcommand(
  tokens: string[],
  ctx: ExtensionContext,
  controller: ToolCodeBlockController,
): Promise<void> {
  const rawMode = tokens[1] ?? "auto";
  const mode =
    rawMode === "cmd" || rawMode === "command" || rawMode === "input"
      ? "cmd"
      : rawMode === "output" || rawMode === "result"
        ? "output"
        : rawMode === "both"
          ? "both"
          : rawMode === "auto"
            ? "auto"
            : null;
  if (!mode) {
    ctx.ui.notify("Usage: /tools copy [cmd | output | both]", "warning");
    return;
  }
  const res = await controller.copyLatest(mode);
  if (!res.ok) {
    ctx.ui.notify(res.reason, "warning");
    return;
  }
  ctx.ui.notify(`Copied ${res.toolName} ${res.label} to clipboard (${res.chars} chars).`, "info");
}

function resolveNextCompactMode(sub: string, current: boolean): boolean | undefined {
  if (sub === "") return !current;
  if (sub === "compact") return true;
  if (sub === "expanded" || sub === "verbose") return false;
  return undefined;
}

async function handleToolsDisplayCommand(
  pi: ExtensionAPI,
  state: CompactToolsState,
  args: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  controller: ToolCodeBlockController,
): Promise<void> {
  const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sub = tokens[0] ?? "";
  if (sub === "status") {
    const cfg = resolveConfiguredDisplay(ctx.cwd, env);
    const maxLines = cfg.maxToolLines ?? DEFAULT_EXPANDED_PREVIEW_LINES;
    const level2Lines = Math.max(DEFAULT_FULL_EXPAND_MAX_LINES, maxLines * 5);
    ctx.ui.notify(
      `Tool display: ${state.compact ? "compact (grouped timeline; Ctrl+O preview)" : `expanded (code-block cards; Ctrl+O ${level2Lines}-line view)`} | defaults: tools=${cfg.tools}, thinking=${cfg.thinking}, maxToolLines=${maxLines}.`,
      "info",
    );
    return;
  }
  if (sub === "help" || sub === "-h" || sub === "--help") {
    ctx.ui.notify(TOOLS_USAGE, "info");
    return;
  }
  if (sub === "default") return handleDefaultSubcommand(pi, state, tokens, ctx, env);
  if (sub === "copy") return handleCopySubcommand(tokens, ctx, controller);

  const nextCompact = resolveNextCompactMode(sub, state.compact);
  if (nextCompact === undefined) {
    ctx.ui.notify(TOOLS_USAGE, "warning");
    return;
  }
  state.compact = nextCompact;
  if (!state.compact) stopBlinkTimer(state);
  pi.appendEntry(TOOLS_DISPLAY_ENTRY_TYPE, { compact: state.compact });
  const maxLines = state.maxToolLines ?? DEFAULT_EXPANDED_PREVIEW_LINES;
  const level2Lines = Math.max(DEFAULT_FULL_EXPAND_MAX_LINES, maxLines * 5);
  ctx.ui.notify(
    state.compact
      ? "Tool display mode: compact (grouped bullet timeline; Ctrl+O or click previews)."
      : `Tool display mode: expanded (code-block cards; Ctrl+O toggles ${level2Lines}-line view; [copy] copies full text).`,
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

function wireToolRenderers(
  pi: ExtensionAPI,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  codeBlockController: ToolCodeBlockController,
  env: NodeJS.ProcessEnv,
): void {
  let session: ExtensionContext["sessionManager"] | undefined;
  let lastLeaf: string | null | undefined;

  function reset(ctx: ExtensionContext, keepRendered = false) {
    session = ctx.sessionManager;
    lastLeaf = session.getLeafId?.();
    tracker.reset(indexToolPositions(session), keepRendered);
  }

  pi.on("session_start", (_event, ctx) => {
    stopBlinkTimer(state);
    codeBlockController.clearHistory();
    const prevCompact = state.compact;
    const prevMaxLines = state.maxToolLines;
    state.maxToolLines = resolveConfiguredDisplay(ctx.cwd, env).maxToolLines;
    state.compact = restoreCompactMode(ctx, env);
    state.thinkingStartedAt = null;
    state.thinkingEndedAt = null;
    state.sawNarration = false;
    if (isInteractiveTuiMode(ctx)) {
      ctx.ui.setHiddenThinkingLabel?.(HIDDEN_THINKING_LABEL);
    }
    // Pi constructs transcript components before session_start on reload and session switches.
    reset(ctx, true);
    if (state.compact !== prevCompact || state.maxToolLines !== prevMaxLines) tracker.invalidateAll();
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
    return buildBulletTimelineRenderers(toolName, base, state, tracker, codeBlockController);
  });
}

function wireTimelineEvents(
  pi: ExtensionAPI,
  state: CompactToolsState,
  tracker: ToolTimelineGroupTracker,
  codeBlockController: ToolCodeBlockController,
  env: NodeJS.ProcessEnv,
  now: () => number,
): void {
  pi.on("session_tree", (_event, ctx) => {
    codeBlockController.clearHistory();
    const prevMaxLines = state.maxToolLines;
    state.maxToolLines = resolveConfiguredDisplay(ctx.cwd, env).maxToolLines;
    const next = restoreCompactMode(ctx, env);
    if (next !== state.compact || state.maxToolLines !== prevMaxLines) {
      state.compact = next;
      if (isInteractiveTuiMode(ctx)) ctx.ui.setHiddenThinkingLabel?.(HIDDEN_THINKING_LABEL);
      tracker.invalidateAll();
    }
  });
  pi.on("session_shutdown", () => {
    stopBlinkTimer(state);
    codeBlockController.dispose();
  });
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

function getToolsCompletions(prefix: string): Array<{ value: string; label: string; description: string }> | null {
  const trimmed = prefix.trimStart().toLowerCase();
  if (trimmed.startsWith("default thinking ")) {
    const rest = trimmed.slice("default thinking ".length);
    return [
      { value: "default thinking collapsed", label: "collapsed", description: "Collapse thinking blocks by default" },
      { value: "default thinking expanded", label: "expanded", description: "Expand thinking blocks by default" },
    ].filter((o) => o.label.startsWith(rest));
  }
  if (trimmed.startsWith("default ")) {
    const rest = trimmed.slice("default ".length);
    return [
      { value: "default compact", label: "compact", description: "Persist compact bullet timeline as default" },
      { value: "default expanded", label: "expanded", description: "Persist code-block cards as default" },
      { value: "default thinking", label: "thinking", description: "Persist default thinking display (collapsed|expanded)" },
    ].filter((o) => o.label.startsWith(rest));
  }
  if (trimmed.startsWith("copy ")) {
    const rest = trimmed.slice("copy ".length);
    return [
      { value: "copy cmd", label: "cmd", description: "Copy latest tool command/input" },
      { value: "copy output", label: "output", description: "Copy latest tool full output" },
      { value: "copy both", label: "both", description: "Copy latest tool command and output" },
    ].filter((o) => o.label.startsWith(rest));
  }
  if (prefix.includes(" ")) return null;
  const opts = [
    { value: "compact", label: "compact", description: "Grouped single-line bullet timeline (default)" },
    { value: "expanded", label: "expanded", description: "Code-block cards with command/output split & [copy]" },
    { value: "default", label: "default", description: "Persist default display mode in tea.local.json" },
    { value: "copy", label: "copy", description: "Copy latest tool command or output to clipboard" },
    { value: "status", label: "status", description: "Show current tool/thinking display settings" },
  ].filter((item) => item.value.startsWith(trimmed));
  return opts.length > 0 ? opts : null;
}

export function registerCompactToolsExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = () => Date.now(),
): void {
  const state: CompactToolsState = {
    compact: true,
    runningBlinkFilled: false,
    blinkTimer: null,
    thinkingStartedAt: null,
    thinkingEndedAt: null,
    sawNarration: false,
  };
  const tracker = new ToolTimelineGroupTracker();
  const codeBlockController = new ToolCodeBlockController();

  wireToolRenderers(pi, state, tracker, codeBlockController, env);
  wireTimelineEvents(pi, state, tracker, codeBlockController, env, now);

  registerTurnHeaders(pi, (markdown, context) => {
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
    description: "Toggle tool timeline vs code-block cards, persist defaults, or copy latest tool: /tools [compact|expanded|default|copy|status]",
    getArgumentCompletions: getToolsCompletions,
    async handler(args, ctx) {
      const wasCompact = state.compact;
      await handleToolsDisplayCommand(pi, state, args, ctx, env, codeBlockController);
      if (state.compact !== wasCompact) {
        if (isInteractiveTuiMode(ctx)) ctx.ui.setHiddenThinkingLabel?.(HIDDEN_THINKING_LABEL);
        tracker.invalidateAll();
      }
    },
  });
}
