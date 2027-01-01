import type { ExtensionAPI, ExtensionContext, MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import {
  DEFAULT_EFFECTS_PRESET,
  TUI_EFFECTS_CHANGED_EVENT,
  TUI_POWER_BURST_EVENT,
  isPowerBurstKind,
  normalizeEffectsDisplayMode,
  normalizeEffectsPreset,
  resolveEffectiveEffectsState,
} from "../core/config/display-config.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { makeToggleableLinesComponent } from "../core/tui/action-hint.js";
import { renderUserBannerLines } from "../core/tui/tool-codeblock-render.js";
import { isValidClockTimestamp, wrapPlainLineToWidth } from "../core/tui/turn-telemetry.js";
import { type PromptEffectsState, type PromptUiTheme, TeaPromptEditor, installPromptEditor } from "./prompt-editor-component.js";
import { TURN_HEADER_ENTRY_TYPE, isInteractiveTuiMode } from "./session/branch-state.js";
import {
  SKILL_INVOCATION_MESSAGE_TYPE,
  type ResolvedSkillCommand,
  attachSkillAutocompleteProvider,
  extractSkillBodyFromContent,
  formatSkillBulletLines,
  parseTurnHeaderSkillFields,
  queueStreamingSkillMessage,
  registerSkillInvocationRenderer,
  resolveSkillCommandInput,
  resolveSkillExpandHint,
} from "./session/skill-invocation.js";
import { ComposerHintController } from "./tui/composer-hints.js";
import { registerRide } from "./tui/terminal-ux/ride.js";
import { renderAssistantMarkdown } from "./tui/markdown/assistant.js";
import {
  PromptSuggestionController,
  type PromptSuggestionEditorBridge,
  registerSuggestionsCommand,
} from "./tui/prompt-suggestion-controller.js";
import { InlineCompletionController } from "./tui/suggestion/inline-completion-controller.js";
import type { TranscriptViewportController } from "./tui/terminal-ux/viewport-scroll.js";
import type { WireSnapshotReader } from "./session/wire-snapshot-hub.js";

const OSC133_PROMPT_START = "\x1b]133;A\x07";

function markPromptZoneStart(lines: string[]): string[] {
  if (lines.length === 0) return lines;
  return [OSC133_PROMPT_START + lines[0], ...lines.slice(1)];
}

export { TURN_HEADER_ENTRY_TYPE, TeaPromptEditor, wrapPlainLineToWidth };

export interface TeaTurnHeaderData {
  readonly text: string;
  readonly displayText?: string;
  readonly skillName?: string;
  readonly skillNames?: readonly string[];
  readonly startedAt?: number;
}

export function formatTurnHeaderLines(
  text: string,
  width: number,
  theme: PromptUiTheme,
  startedAt?: number,
  options?: { readonly showRule?: boolean; readonly outputPad?: number },
): string[] {
  return renderUserBannerLines(text, width, theme, startedAt, {
    showLeadSpacer: options?.showRule !== false,
    ...(options?.outputPad !== undefined ? { outputPad: options.outputPad } : {}),
  });
}

function parseTurnHeaderData(raw: unknown): TeaTurnHeaderData | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as { text?: unknown; displayText?: unknown; skillName?: unknown; skillNames?: unknown; startedAt?: unknown };
  if (typeof r.text !== "string" || !r.text.trim()) return undefined;
  const displayText = typeof r.displayText === "string" && r.displayText.trim() ? r.displayText : undefined;
  const startedAt = isValidClockTimestamp(r.startedAt) ? r.startedAt : undefined;
  return { text: r.text, ...(displayText && { displayText }), ...parseTurnHeaderSkillFields(r), ...(startedAt !== undefined && { startedAt }) };
}

function matchesHeader(content: string | readonly { type: string; text?: string }[], header: TeaTurnHeaderData): boolean {
  const text = typeof content === "string" ? content : content.map((part) => part.type === "text" ? part.text : "").join("");
  return text === header.text;
}

interface TurnIndexState {
  readonly paired: Set<string>;
  readonly skillBodies: Map<string, string>;
  pending?: { id: string; data: TeaTurnHeaderData };
  lastSkillHeaderId?: string;
}

function pairTurnMessage(
  state: TurnIndexState,
  entry: Extract<ReturnType<ExtensionContext["sessionManager"]["getEntries"]>[number], { type: "message" }>,
): void {
  if (entry.message.role === "system" || entry.message.role === "bashExecution") return;
  if (state.pending && entry.message.role === "user" && matchesHeader(entry.message.content, state.pending.data)) {
    state.paired.add(state.pending.id);
    state.paired.add(entry.id);
    state.lastSkillHeaderId = state.pending.data.skillName ? state.pending.id : undefined;
  } else {
    state.lastSkillHeaderId = undefined;
  }
  state.pending = undefined;
}

function advanceTurnIndex(state: TurnIndexState, entry: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>[number]): void {
  if (entry.type === "custom" && entry.customType === TURN_HEADER_ENTRY_TYPE) {
    const data = parseTurnHeaderData(entry.data);
    state.pending = data && { id: entry.id, data };
    state.lastSkillHeaderId = undefined;
    return;
  }
  if (entry.type === "custom_message" && entry.customType === SKILL_INVOCATION_MESSAGE_TYPE && state.lastSkillHeaderId) {
    const body = extractSkillBodyFromContent(entry.content);
    if (body) state.skillBodies.set(state.lastSkillHeaderId, body);
    state.lastSkillHeaderId = undefined;
    return;
  }
  if (entry.type === "branch_summary") {
    state.pending = undefined;
    state.lastSkillHeaderId = undefined;
    return;
  }
  if (entry.type === "message") pairTurnMessage(state, entry);
}

function indexTurnHeaders(session: ExtensionContext["sessionManager"]) {
  const state: TurnIndexState = { paired: new Set<string>(), skillBodies: new Map<string, string>() };
  for (const entry of session.buildContextEntries?.() ?? session.getEntries()) {
    advanceTurnIndex(state, entry);
  }
  return { leaf: session.getLeafId?.(), paired: state.paired, skillBodies: state.skillBodies };
}

function bindEffectsBus(
  pi: ExtensionAPI,
  onEffectsChanged: (payload: unknown) => void,
  onPowerBurst: (payload: unknown) => void,
): (() => void)[] {
  const unsubs: (() => void)[] = [];
  if (typeof pi.events?.on !== "function") return unsubs;
  const offChanged = pi.events.on(TUI_EFFECTS_CHANGED_EVENT, onEffectsChanged);
  if (typeof offChanged === "function") unsubs.push(offChanged);
  const offBurst = pi.events.on(TUI_POWER_BURST_EVENT, onPowerBurst);
  if (typeof offBurst === "function") unsubs.push(offBurst);
  return unsubs;
}

function resolveSessionEffectsState(ctx: ExtensionContext, env: NodeJS.ProcessEnv): PromptEffectsState {
  if (!isInteractiveTuiMode(ctx)) return { mode: "off", preset: DEFAULT_EFFECTS_PRESET };
  const display = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.display;
  const eff = resolveEffectiveEffectsState(display, env);
  return { mode: eff.mode, preset: eff.preset };
}

function parseEffectsChangedPayload(payload: unknown, current: PromptEffectsState): PromptEffectsState | null {
  const rec = payload as { mode?: unknown; preset?: unknown; enabled?: unknown } | undefined;
  const nextMode = normalizeEffectsDisplayMode(rec?.mode ?? rec?.enabled);
  if (!nextMode) return null;
  return { mode: nextMode, preset: normalizeEffectsPreset(rec?.preset) ?? current.preset };
}

function createPromptEffectsController(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
  getEditor: () => TeaPromptEditor | undefined,
) {
  let state: PromptEffectsState = { mode: "off", preset: DEFAULT_EFFECTS_PRESET };
  let promptActive = false;
  let working = false;
  let unsubs: (() => void)[] = [];
  const syncWorkingGlint = () => {
    if (state.mode !== "off" && working && !promptActive) getEditor()?.setWorking(true);
  };
  const ride = registerRide(pi, () => state, getEditor, syncWorkingGlint);

  const handleEffectsChanged = (payload: unknown) => {
    const next = parseEffectsChangedPayload(payload, state);
    if (!next) return;
    const modeChanged = next.mode !== state.mode;
    state = next;
    ride.motion?.effectsChanged();
    if (next.mode === "off" || modeChanged) getEditor()?.disposeEffects();
    syncWorkingGlint();
    getEditor()?.requestRender();
  };

  const handlePowerBurst = (payload: unknown) => {
    const kind = promptActive ? undefined : (payload as { kind?: unknown } | undefined)?.kind;
    if (isPowerBurstKind(kind)) getEditor()?.triggerPowerBurst(kind);
  };

  const subscribe = () => {
    if (unsubs.length === 0) unsubs = bindEffectsBus(pi, handleEffectsChanged, handlePowerBurst);
  };

  return {
    getState: ride.composerState,
    setWorking(active: boolean) {
      working = active;
      getEditor()?.setWorking(active && !promptActive);
    },
    setPromptActive(active: boolean) {
      promptActive = active;
      if (active) getEditor()?.disposeEffects();
      else syncWorkingGlint();
    },
    subscribe,
    onSessionStart(ctx: ExtensionContext) {
      promptActive = false;
      working = false;
      getEditor()?.disposeEffects();
      state = resolveSessionEffectsState(ctx, env);
      subscribe();
    },
    shutdown() {
      for (const off of unsubs.splice(0)) off();
      promptActive = false;
      working = false;
      state = { mode: "off", preset: DEFAULT_EFFECTS_PRESET };
      getEditor()?.disposeEffects();
    },
  };
}

function createCompositeSuggestionBridge(
  suggestions: PromptSuggestionController,
  inlineCompletion: InlineCompletionController,
): PromptSuggestionEditorBridge {
  return {
    getVisibleSuggestion: () => suggestions.getVisibleSuggestion(),
    getVisibleSuggestions: () => suggestions.getVisibleSuggestions(),
    matchPrefixSuggestion: (typed) =>
      suggestions.matchPrefixSuggestion(typed) ?? (typed.length > 0 ? inlineCompletion.matchDraft(typed) : undefined),
    getLoadingPlaceholder: () => suggestions.getLoadingPlaceholder(),
    shouldShowOffHint: () => suggestions.shouldShowOffHint(),
    triggerManual: () => suggestions.triggerManual(),
    markAccepted: (typed, fullText) => {
      const tier0Hit = typed !== undefined ? Boolean(suggestions.matchPrefixSuggestion(typed)) : true;
      if (tier0Hit) suggestions.markAccepted();
      inlineCompletion.markAccepted(fullText ?? typed ?? "");
    },
    dismiss: (typed) => {
      if (typed && typed.length > 0 && !suggestions.matchPrefixSuggestion(typed)) {
        inlineCompletion.dismiss(typed);
        return;
      }
      suggestions.dismiss();
      if (typed && typed.length > 0) inlineCompletion.dismiss(typed);
      else inlineCompletion.cancelPending();
    },
    onDraftChange: (text, meta) => {
      suggestions.onDraftChange(text);
      inlineCompletion.onDraftChange(text, meta);
    },
  };
}

function createSuggestionCommandAdapter(
  suggestions: PromptSuggestionController,
  inlineCompletion: InlineCompletionController,
) {
  return {
    getLastModelError: () => suggestions.getLastModelError(),
    clearLastModelError: () => suggestions.clearLastModelError(),
    cancelAndClear: () => { suggestions.cancelAndClear(); inlineCompletion.cancelAndClear(); },
    resetDismissBackoff: () => suggestions.resetDismissBackoff(),
    isAutoSnoozed: () => suggestions.isAutoSnoozed(),
    onInlineModeChanged: () => inlineCompletion.cancelAndClear(),
    describeInlineStatus: (ctx: ExtensionContext) => inlineCompletion.describeStatus(ctx),
  };
}

export function registerPromptEditorExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  onModelCommand?: (ctx: ExtensionContext, query?: string) => boolean,
  wireSnapshotReader?: WireSnapshotReader,
  viewport?: TranscriptViewportController,
  onChangelogCommand?: (ctx: ExtensionContext, query?: string) => boolean,
): { readonly getComposer: () => TeaPromptEditor | undefined } {
  const hints = new ComposerHintController();
  let activeEditor: TeaPromptEditor | undefined;
  let activeCtx: ExtensionContext | undefined;
  let isWorking = false;
  let bashStartEntryCount: number | null = null;
  const effects = createPromptEffectsController(pi, env, () => activeEditor);
  const isIdleForRewind = (): boolean => {
    if (isWorking) return false;
    if (bashStartEntryCount !== null) {
      if ((activeCtx?.sessionManager?.getEntries?.().length ?? 0) <= bashStartEntryCount) return false;
      bashStartEntryCount = null;
    }
    return typeof activeCtx?.isIdle !== "function" || activeCtx.isIdle();
  };
  const renderEditor = () => { activeEditor?.requestRender(); };
  const isMounted = () => activeEditor !== undefined;
  const suggestions = new PromptSuggestionController(pi, env, renderEditor, isMounted, () => (activeEditor ? activeEditor.getText().length === 0 : true), wireSnapshotReader);
  const inlineCompletion = new InlineCompletionController(pi, env, renderEditor, isMounted, () => activeEditor?.getText() ?? "", (typed) => Boolean(suggestions.matchPrefixSuggestion(typed)));
  const suggestionBridge = createCompositeSuggestionBridge(suggestions, inlineCompletion);
  registerSuggestionsCommand(pi, createSuggestionCommandAdapter(suggestions, inlineCompletion), env);
  effects.subscribe();
  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx; isWorking = false; bashStartEntryCount = null; viewport?.clearSession(); suggestions.onSessionStart(ctx); inlineCompletion.onSessionStart(ctx);
    effects.onSessionStart(ctx);
    attachSkillAutocompleteProvider(pi, ctx);
    const modelHook = onModelCommand ? (query?: string) => (activeCtx ? onModelCommand(activeCtx, query) : false) : undefined;
    const changelogHook = onChangelogCommand ? (query?: string) => (activeCtx ? onChangelogCommand(activeCtx, query) : false) : undefined;
    if (installPromptEditor(ctx, hints, suggestionBridge, isIdleForRewind, (editor) => { activeEditor = editor; }, modelHook, effects.getState, viewport, changelogHook)) hints.mount(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    activeCtx = ctx; isWorking = false; effects.setWorking(false); bashStartEntryCount = null; viewport?.clearSession(); activeEditor?.resetDoubleEscape(); activeEditor?.disposeEffects(); suggestions.onSessionTree(ctx); inlineCompletion.onSessionTree(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    activeCtx = ctx; bashStartEntryCount = null; viewport?.clearSession(); activeEditor?.resetDoubleEscape(); suggestions.onSessionCompact(ctx); inlineCompletion.onSessionCompact(ctx);
  });
  pi.on("user_bash", (_event, ctx) => {
    activeCtx = ctx; bashStartEntryCount = ctx.sessionManager?.getEntries?.().length ?? 0; viewport?.clearLatestReply(); activeEditor?.resetDoubleEscape();
  });
  pi.on("ui_prompt_start", () => { activeEditor?.resetDoubleEscape(); effects.setPromptActive(true); hints.setPromptActive(true); suggestions.onUiPromptStart(); inlineCompletion.onUiPromptStart(); });
  pi.on("ui_prompt_end", () => { effects.setPromptActive(false); hints.setPromptActive(false); suggestions.onUiPromptEnd(); inlineCompletion.onUiPromptEnd(); });
  pi.on("input", () => { bashStartEntryCount = null; suggestions.onInput(); inlineCompletion.onInput(); return { action: "continue" as const }; });
  pi.on("before_agent_start", (event, ctx) => { bashStartEntryCount = null; const e = event as { messageType?: string; prompt?: string }; suggestions.onBeforeAgentStart(e); inlineCompletion.onBeforeAgentStart(e, ctx); });
  pi.on("agent_start", () => { isWorking = true; effects.setWorking(true); viewport?.clearLatestReply(); activeEditor?.resetDoubleEscape(); hints.setWorking(true); suggestions.onAgentStart(); inlineCompletion.onAgentStart(); });
  pi.on("agent_end", () => { isWorking = false; effects.setWorking(false); hints.setWorking(false); suggestions.onAgentEnd(); inlineCompletion.onAgentEnd(); });
  pi.on("agent_settled", (event, ctx) => { activeCtx = ctx; isWorking = false; effects.setWorking(false); suggestions.onAgentSettled(event, ctx); inlineCompletion.onAgentSettled(ctx); });
  pi.on("session_shutdown", (_event, ctx) => {
    effects.shutdown(); viewport?.detach(); activeCtx = undefined; isWorking = false; bashStartEntryCount = null; activeEditor = undefined;
    suggestions.onSessionShutdown(); inlineCompletion.onSessionShutdown(); hints.dispose(ctx);
  });
  return { getComposer: () => activeEditor };
}

function readOptionalOutputPad(options: unknown): number | undefined {
  const rawPad = (options as { outputPad?: unknown } | undefined)?.outputPad;
  return typeof rawPad === "number" && Number.isFinite(rawPad) ? Math.max(0, Math.floor(rawPad)) : undefined;
}

function renderTurnHeaderEntry(
  parsed: TeaTurnHeaderData,
  width: number,
  theme: PromptUiTheme,
  options: { expanded: boolean; body?: string; expandHint?: string; outputPad?: number },
): string[] {
  const headerLines = markPromptZoneStart(
    formatTurnHeaderLines(parsed.displayText ?? parsed.text, width, theme, parsed.startedAt, {
      ...(options.outputPad !== undefined ? { outputPad: options.outputPad } : {}),
    }),
  );
  const names = parsed.skillNames?.length ? parsed.skillNames : parsed.skillName ? [parsed.skillName] : [];
  return names.length === 0 ? headerLines : [...headerLines, "", ...formatSkillBulletLines(names, width, theme, options)];
}

function registerHeaderHistory(
  pi: ExtensionAPI,
  getPending: () => TeaTurnHeaderData | undefined,
  liveSkillBodies: WeakMap<TeaTurnHeaderData, string>,
) {
  let session: ExtensionContext["sessionManager"] | undefined;
  let index: ReturnType<typeof indexTurnHeaders> | undefined;

  function ensureIndex() {
    if (!session) return undefined;
    if (!index || index.leaf !== session.getLeafId?.()) index = indexTurnHeaders(session);
    return index;
  }

  function isPaired(id: string): boolean {
    return Boolean(ensureIndex()?.paired.has(id));
  }

  pi.on("session_start", (_event, ctx) => { session = ctx.sessionManager; index = undefined; });
  pi.on("session_shutdown", () => { session = undefined; index = undefined; });
  pi.registerEntryRenderer?.<TeaTurnHeaderData>(TURN_HEADER_ENTRY_TYPE, (entry, options, theme) => {
    const parsed = parseTurnHeaderData(entry.data);
    const visible = () => entry.data === getPending() || !entry.id || isPaired(entry.id);
    if (!parsed || (session && !visible())) return undefined;
    const expanded = Boolean((options as { expanded?: unknown } | undefined)?.expanded);
    const outputPad = readOptionalOutputPad(options);
    const expandHint = resolveSkillExpandHint(options);
    const resolveBody = (): string | undefined =>
      (entry.data ? liveSkillBodies.get(entry.data) : undefined) ??
      (entry.id ? ensureIndex()?.skillBodies.get(entry.id) : undefined);
    return makeToggleableLinesComponent(
      expanded,
      (width: number, isExpanded: boolean) =>
        visible() ? renderTurnHeaderEntry(parsed, width, theme, { expanded: isExpanded, body: resolveBody(), expandHint, outputPad }) : [],
      {
        canToggle: Boolean(parsed.skillName),
        getCacheKey: () => {
          if (!visible()) return "hidden";
          const body = resolveBody();
          return body ? `v:${body.length}:${body.slice(0, 24)}` : "v:";
        },
      },
    );
  });
  return isPaired;
}

interface TurnHeaderRuntime {
  pending: TeaTurnHeaderData | undefined;
  pendingSkill: ResolvedSkillCommand | undefined;
  readonly liveSkillBodies: WeakMap<TeaTurnHeaderData, string>;
}

function handleSkillTurnInput(
  pi: ExtensionAPI,
  runtime: TurnHeaderRuntime,
  event: { text: string; streamingBehavior?: "steer" | "followUp"; images?: Array<{ type: "image"; data: string; mimeType: string }> },
  ctx: ExtensionContext,
): { action: "continue" | "handled" } | { action: "transform"; text: string } {
  runtime.pendingSkill = undefined;
  const resolved = resolveSkillCommandInput(pi, event.text);
  if (!resolved) return { action: "continue" };
  if (!isInteractiveTuiMode(ctx)) {
    return resolved.isSingleLeadingSkill ? { action: "continue" } : { action: "transform", text: `${resolved.skillBlock}\n\n${resolved.userText}` };
  }
  if (event.streamingBehavior) { queueStreamingSkillMessage(pi, resolved, event.streamingBehavior, event.images); return { action: "handled" }; }
  runtime.pendingSkill = resolved;
  return { action: "transform", text: resolved.userText };
}

function handleTurnBeforeAgentStart(
  pi: ExtensionAPI,
  runtime: TurnHeaderRuntime,
  bindMarkdown: (hideLive?: (markdown: string) => boolean) => void,
  event: { prompt?: string },
  ctx: ExtensionContext,
) {
  runtime.pending = undefined;
  const candidateSkill = runtime.pendingSkill;
  runtime.pendingSkill = undefined;
  const prompt = typeof event.prompt === "string" ? event.prompt : "";
  const trimmed = prompt.trim();
  if (!isInteractiveTuiMode(ctx) || !trimmed || trimmed.startsWith("<skill ")) return bindMarkdown();

  const matchedSkill = candidateSkill && prompt === candidateSkill.userText ? candidateSkill : undefined;
  const startedAt = Date.now();
  const skillNames = matchedSkill?.skills.map((s) => s.name);
  const header: TeaTurnHeaderData = matchedSkill
    ? { text: prompt, displayText: matchedSkill.displayText, skillName: matchedSkill.name, skillNames, startedAt }
    : { text: prompt, startedAt };
  if (matchedSkill) runtime.liveSkillBodies.set(header, matchedSkill.body);
  runtime.pending = header;
  pi.appendEntry(TURN_HEADER_ENTRY_TYPE, header);
  bindMarkdown((markdown) => matchesHeader(markdown, header));
  if (!matchedSkill) return undefined;
  return {
    message: { customType: SKILL_INVOCATION_MESSAGE_TYPE, content: matchedSkill.skillBlock, display: false, details: { name: matchedSkill.name, location: matchedSkill.location, names: skillNames } },
  };
}

export function registerTurnHeaders(
  pi: ExtensionAPI,
  transformThinking: MarkdownTransformer,
): void {
  const runtime: TurnHeaderRuntime = {
    pending: undefined,
    pendingSkill: undefined,
    liveSkillBodies: new WeakMap<TeaTurnHeaderData, string>(),
  };
  const isPaired = registerHeaderHistory(pi, () => runtime.pending, runtime.liveSkillBodies);
  registerSkillInvocationRenderer(pi, (text, width, t, startedAt, opts) =>
    markPromptZoneStart(formatTurnHeaderLines(text, width, t, startedAt, opts)),
  );

  // Pi's theme proxy follows theme changes; read live Markdown settings so `/settings`
  // updates (e.g. `markdown.showLinkUrls`) take effect without restarting the session.
  let assistant: { theme: ExtensionContext["ui"]["theme"]; cwd: string } | undefined;
  pi.on("session_start", (_event, ctx) => {
    assistant = isInteractiveTuiMode(ctx) && ctx.ui.theme
      ? { theme: ctx.ui.theme, cwd: ctx.cwd }
      : undefined;
  });

  // Pi snapshots the transformer for each live user component, before Markdown is rendered.
  function bindMarkdown(hideLive: (markdown: string) => boolean = () => false) {
    pi.registerMarkdownTransformer?.((markdown, context) => {
      if (context.messageType === "assistant") {
        if (context.isStreaming || !assistant) return markdown;
        const md = pi.getSettings?.().markdown;
        return renderAssistantMarkdown(markdown, context.availableWidth, assistant.theme, {
          codeBlockIndent: md?.codeBlockIndent,
          cwd: assistant.cwd,
          showLinkUrls: md?.showLinkUrls,
        });
      }
      if (context.messageType === "assistant-thinking") return transformThinking(markdown, context);
      const paired = context.messageId ? isPaired(context.messageId) : hideLive(markdown);
      return paired ? "" : markdown;
    }, { messageTypes: ["user", "assistant", "assistant-thinking"] });
  }

  bindMarkdown();
  pi.on("session_shutdown", () => {
    assistant = undefined;
    runtime.pending = undefined;
    runtime.pendingSkill = undefined;
    bindMarkdown();
  });
  pi.on("input", (event, ctx) => handleSkillTurnInput(pi, runtime, event, ctx));
  pi.on("before_agent_start", (event, ctx) =>
    handleTurnBeforeAgentStart(pi, runtime, bindMarkdown, event as { prompt?: string }, ctx),
  );
  pi.on("message_start", ({ message }) => {
    if (!runtime.pending || message.role !== "user") return;
    const paired = matchesHeader(message.content, runtime.pending);
    bindMarkdown(() => paired);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "user" || !runtime.pending) return;
    runtime.pending = undefined;
    bindMarkdown();
  });
}
