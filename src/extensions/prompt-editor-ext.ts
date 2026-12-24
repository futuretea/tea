import { CustomEditor, type ExtensionAPI, type ExtensionContext, type MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import {
  SKILL_INVOCATION_MESSAGE_TYPE,
  type ResolvedSkillCommand,
  attachSkillAutocompleteProvider,
  extractSkillAutocompletePrefix,
  extractSkillBodyFromContent,
  formatSkillBulletLines,
  parseTurnHeaderSkillFields,
  queueStreamingSkillMessage,
  registerSkillInvocationRenderer,
  resolveSkillCommandInput,
  resolveSkillExpandHint,
} from "./session/skill-invocation.js";
import { ComposerHintController, classifyComposerIntent, resolveComposerChrome } from "./tui/composer-hints.js";
import { installModelCommandInterceptor } from "./tui/model-picker-host.js";
import { PromptSuggestionController, type PromptSuggestionEditorBridge, formatGhostPlaceholderLine, registerSuggestionsCommand } from "./tui/prompt-suggestion-controller.js";
import { makeToggleableLinesComponent } from "../core/tui/action-hint.js";
import { renderUserBannerLines } from "../core/tui/tool-codeblock-render.js";
import { isValidClockTimestamp, wrapPlainLineToWidth } from "../core/tui/turn-telemetry.js";
import { measureVisibleWidth } from "../core/tui-footer.js";

export { wrapPlainLineToWidth };

const MIN_GUTTER_RENDER_WIDTH = 8;
const MIN_BORDER_INSET_WIDTH = 6;
export const TURN_HEADER_ENTRY_TYPE = "tea-turn-header";

export interface TeaTurnHeaderData {
  readonly text: string;
  readonly displayText?: string;
  readonly skillName?: string;
  readonly skillNames?: readonly string[];
  readonly startedAt?: number;
}

interface PromptUiTheme {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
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

function formatHairlineEndcaps(text: string, innerWidth: number, callIndex: number): string {
  let out = text;
  if (callIndex === 0 && out.startsWith("─")) {
    out = `╶${out.slice(1)}`;
  }
  const isFullLine = callIndex === 0 && measureVisibleWidth(out) >= innerWidth;
  if ((isFullLine || callIndex > 0) && out.endsWith("─")) {
    out = `${out.slice(0, -1)}╴`;
  }
  return out;
}

type CustomEditorConstructorArgs = ConstructorParameters<typeof CustomEditor>;
type MouseEventArg = Parameters<CustomEditor["handleMouse"]>[0];
type MouseEventResult = ReturnType<CustomEditor["handleMouse"]>;

const DOUBLE_ESC_REWIND_WINDOW_MS = 500;

export class TeaPromptEditor extends CustomEditor {
  private readonly getUiTheme: () => PromptUiTheme | undefined;
  private readonly onDraftChange?: (text: string) => void;
  private readonly suggestionBridge?: PromptSuggestionEditorBridge;
  private readonly isIdleForRewind: () => boolean;
  private readonly now: () => number;
  private readonly onModelCommand?: (query?: string) => boolean;
  private readonly editorKeybindings: CustomEditorConstructorArgs[2];
  private inBracketedPaste = false;
  private lastEmptyEscAt = 0;
  private outerWidth = 0;
  private lastHiddenTop = 0;
  private lastBottomBorder = "";
  private renderChrome: ReturnType<typeof resolveComposerChrome> | null = null;

  constructor(
    tui: CustomEditorConstructorArgs[0],
    editorTheme: CustomEditorConstructorArgs[1],
    keybindings: CustomEditorConstructorArgs[2],
    getUiTheme: () => PromptUiTheme | undefined,
    onDraftChange?: (text: string) => void,
    suggestionBridge?: PromptSuggestionEditorBridge,
    options?: { isIdle?: () => boolean; now?: () => number; onModelCommand?: (query?: string) => boolean },
  ) {
    super(tui, editorTheme, keybindings, { embedWorkingStatus: false });
    this.editorKeybindings = keybindings;
    this.getUiTheme = getUiTheme;
    this.onDraftChange = onDraftChange;
    this.suggestionBridge = suggestionBridge;
    this.isIdleForRewind = options?.isIdle ?? (() => true);
    this.now = options?.now ?? Date.now;
    this.onModelCommand = options?.onModelCommand;
    if (this.onModelCommand) installModelCommandInterceptor(this, this.onModelCommand);
  }

  resetDoubleEscape(): void {
    this.lastEmptyEscAt = 0;
  }

  requestRender(): void {
    this.tui.requestRender();
  }

  private resolveCurrentChrome() {
    if (this.renderChrome) return this.renderChrome;
    const text = typeof this.getText === "function" ? this.getText() : "";
    return resolveComposerChrome(classifyComposerIntent(text));
  }

  private resolveGutterWidth(width: number): number {
    if (width < MIN_GUTTER_RENDER_WIDTH) return 0;
    return this.getPaddingX() > 0 ? 2 : 3;
  }

  private buildPromptPrefix(gutterWidth: number): string {
    const uiTheme = this.getUiTheme();
    const chrome = this.resolveCurrentChrome();
    const styled = uiTheme
      ? chrome.gutterColor === "dim"
        ? uiTheme.fg("dim", ">")
        : uiTheme.bold(uiTheme.fg(chrome.gutterColor, ">"))
      : ">";
    return gutterWidth === 3 ? ` ${styled} ` : ` ${styled}`;
  }

  private renderInsetBorder(width: number, renderInner: (innerWidth: number) => string): string {
    const targetWidth = this.outerWidth > 0 ? this.outerWidth : width;
    const inset = targetWidth >= MIN_BORDER_INSET_WIDTH ? 1 : 0;
    const innerWidth = Math.max(1, targetWidth - inset * 2);
    const uiTheme = this.getUiTheme();
    const color = this.resolveCurrentChrome().borderColor;
    const prev = this.borderColor;
    let callIndex = 0;
    this.borderColor = (text: string) => {
      const styledText = inset > 0 ? formatHairlineEndcaps(text, innerWidth, callIndex) : text;
      callIndex += 1;
      return uiTheme ? uiTheme.fg(color, styledText) : prev(styledText);
    };
    try {
      const rendered = renderInner(innerWidth);
      return inset > 0 ? ` ${rendered} ` : rendered;
    } finally {
      this.borderColor = prev;
    }
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    this.lastHiddenTop = hiddenLineCount;
    return this.renderInsetBorder(width, (innerWidth) => super.renderTopBorder(innerWidth, hiddenLineCount));
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    const rendered = this.renderInsetBorder(width, (innerWidth) => super.renderBottomBorder(innerWidth, hiddenLineCount));
    this.lastBottomBorder = rendered;
    return rendered;
  }

  override setText(text: string): void {
    super.setText(text);
    this.onDraftChange?.(this.getText());
  }

  override insertTextAtCursor(text: string): void {
    super.insertTextAtCursor(text);
    this.onDraftChange?.(this.getText());
  }

  private matchesEditorAction(data: string, action: "tui.input.tab" | "app.model.select"): boolean {
    if (typeof this.editorKeybindings?.matches === "function") {
      return this.editorKeybindings.matches(data, action);
    }
    return getKeybindings().matches(data, action);
  }

  private tryHandleDoubleEscapeRewind(data: string, insidePaste: boolean): boolean {
    if (
      insidePaste ||
      !this.isIdleForRewind() ||
      this.getText().trim().length > 0 ||
      this.isShowingAutocomplete() ||
      !matchesKey(data, "escape")
    ) {
      this.lastEmptyEscAt = 0;
      return false;
    }
    const now = this.now();
    if (now - this.lastEmptyEscAt < DOUBLE_ESC_REWIND_WINDOW_MS) {
      this.lastEmptyEscAt = 0;
      this.onSubmit?.("/rewind");
      return true;
    }
    this.lastEmptyEscAt = now;
    return false;
  }

  private tryHandleEmptySuggestionKey(data: string, insidePaste: boolean): boolean {
    if (insidePaste || this.getText().length > 0 || this.isShowingAutocomplete()) return false;
    const suggestion = this.suggestionBridge?.getVisibleSuggestion();
    if (!suggestion) return false;
    if (matchesKey(data, "escape")) {
      this.lastEmptyEscAt = 0;
      this.suggestionBridge?.dismiss?.();
      this.tui.requestRender();
      return true;
    }
    if (this.matchesEditorAction(data, "tui.input.tab") || matchesKey(data, "right")) {
      this.setText(suggestion);
      this.tui.requestRender();
      return true;
    }
    return false;
  }

  override handleInput(data: string): void {
    const startsPaste = data.includes("\x1b[200~");
    const endsPaste = data.includes("\x1b[201~");
    const insidePaste = this.inBracketedPaste || startsPaste;
    if (startsPaste && !endsPaste) this.inBracketedPaste = true;
    else if (endsPaste) this.inBracketedPaste = false;
    if (!insidePaste && this.onModelCommand && this.matchesEditorAction(data, "app.model.select")) {
      if (this.onModelCommand()) return;
    }
    if (this.tryHandleEmptySuggestionKey(data, insidePaste)) return;
    if (this.tryHandleDoubleEscapeRewind(data, insidePaste)) return;
    const beforeText = this.getText();
    super.handleInput(data);
    this.tryTriggerMidMessageSkillAutocomplete(beforeText, insidePaste);
    this.onDraftChange?.(this.getText());
  }

  private tryTriggerMidMessageSkillAutocomplete(beforeText: string, insidePaste: boolean): void {
    if (insidePaste || this.isShowingAutocomplete() || this.getText() === beforeText) return;
    const { line, col } = this.getCursor();
    if (!extractSkillAutocompletePrefix(this.getLines()[line] ?? "", col)) return;
    (this as unknown as { tryTriggerAutocomplete?: () => void }).tryTriggerAutocomplete?.();
  }

  private resolveActiveGhostSuggestion(): string | undefined {
    if (this.lastHiddenTop !== 0 || this.getText().length > 0 || this.isShowingAutocomplete()) return undefined;
    return this.suggestionBridge?.getVisibleSuggestion();
  }

  override render(width: number): string[] {
    this.renderChrome = resolveComposerChrome(classifyComposerIntent(typeof this.getText === "function" ? this.getText() : ""));
    try {
      const gutterWidth = this.resolveGutterWidth(width);
      if (gutterWidth === 0) {
        this.outerWidth = 0;
        const lines = super.render(width);
        const ghost = this.resolveActiveGhostSuggestion();
        if (ghost && lines.length >= 2) lines[1] = formatGhostPlaceholderLine(ghost, width, this.getPaddingX(), this.focused, this.getUiTheme());
        return lines;
      }
      this.outerWidth = width;
      this.lastHiddenTop = 0;
      this.lastBottomBorder = "";
      const innerWidth = width - gutterWidth;
      const lines = super.render(innerWidth);
      this.outerWidth = 0;
      const bottomIdx = this.isShowingAutocomplete() && this.lastBottomBorder ? lines.lastIndexOf(this.lastBottomBorder) : lines.length - 1;
      const promptPrefix = this.buildPromptPrefix(gutterWidth);
      const blankPrefix = " ".repeat(gutterWidth);
      const ghost = this.resolveActiveGhostSuggestion();
      return lines.map((line, idx) => {
        if (idx === 0 || idx === bottomIdx) return line;
        if (idx === 1 && this.lastHiddenTop === 0) {
          return `${promptPrefix}${ghost ? formatGhostPlaceholderLine(ghost, innerWidth, this.getPaddingX(), this.focused, this.getUiTheme()) : line}`;
        }
        return `${blankPrefix}${line}`;
      });
    } finally {
      this.renderChrome = null;
    }
  }

  override handleMouse(event: MouseEventArg): MouseEventResult {
    const beforeText = this.getText();
    const gutterWidth = this.resolveGutterWidth(event.width);
    const res = gutterWidth === 0
      ? super.handleMouse(event)
      : super.handleMouse({ ...event, x: Math.max(0, event.x - gutterWidth), width: Math.max(1, event.width - gutterWidth) });
    const afterText = this.getText();
    if (afterText !== beforeText) this.onDraftChange?.(afterText);
    return res;
  }
}

interface UiWithEditor {
  theme?: PromptUiTheme;
  setEditorComponent?: (factory: ((...args: CustomEditorConstructorArgs) => CustomEditor) | undefined) => void;
  getEditorComponent?: () => unknown;
}

function installPromptEditor(
  ctx: ExtensionContext, hints: ComposerHintController, suggestions: PromptSuggestionController,
  isIdle: () => boolean, onEditorCreated: (editor: TeaPromptEditor) => void, onModelCommand?: (query?: string) => boolean,
): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const ui = ctx.ui as unknown as UiWithEditor;
  if (typeof ui.setEditorComponent !== "function") return false;
  if (typeof ui.getEditorComponent === "function" && ui.getEditorComponent() !== undefined) return false;
  ui.setEditorComponent((tui, editorTheme, keybindings) => {
    const editor = new TeaPromptEditor(tui, editorTheme, keybindings, () => ui.theme, (text) => { hints.onDraftChange(text); suggestions.onDraftChange(text); }, suggestions, { isIdle, onModelCommand });
    onEditorCreated(editor);
    return editor;
  });
  return true;
}

export function registerPromptEditorExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env, onModelCommand?: (ctx: ExtensionContext, query?: string) => boolean): void {
  const hints = new ComposerHintController();
  let activeEditor: TeaPromptEditor | undefined;
  let activeCtx: ExtensionContext | undefined;
  let isWorking = false;
  let bashStartEntryCount: number | null = null;
  const isIdleForRewind = (): boolean => {
    if (isWorking) return false;
    if (bashStartEntryCount !== null) {
      if ((activeCtx?.sessionManager?.getEntries?.().length ?? 0) <= bashStartEntryCount) return false;
      bashStartEntryCount = null;
    }
    return typeof activeCtx?.isIdle !== "function" || activeCtx.isIdle();
  };
  const suggestions = new PromptSuggestionController(
    pi,
    env,
    () => { activeEditor?.requestRender(); },
    () => activeEditor !== undefined,
    () => (activeEditor ? activeEditor.getText().length === 0 : true),
  );
  registerSuggestionsCommand(pi, suggestions, env);
  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx; isWorking = false; bashStartEntryCount = null; suggestions.onSessionStart();
    attachSkillAutocompleteProvider(pi, ctx);
    const modelHook = onModelCommand ? (query?: string) => (activeCtx ? onModelCommand(activeCtx, query) : false) : undefined;
    if (installPromptEditor(ctx, hints, suggestions, isIdleForRewind, (editor) => { activeEditor = editor; }, modelHook)) hints.mount(ctx);
  });
  pi.on("session_tree", () => { bashStartEntryCount = null; activeEditor?.resetDoubleEscape(); suggestions.onSessionTree(); });
  pi.on("user_bash", (_event, ctx) => {
    activeCtx = ctx; bashStartEntryCount = ctx.sessionManager?.getEntries?.().length ?? 0; activeEditor?.resetDoubleEscape();
  });
  pi.on("ui_prompt_start", () => { activeEditor?.resetDoubleEscape(); hints.setPromptActive(true); suggestions.onUiPromptStart(); });
  pi.on("ui_prompt_end", () => { hints.setPromptActive(false); suggestions.onUiPromptEnd(); });
  pi.on("input", () => { bashStartEntryCount = null; suggestions.onInput(); return { action: "continue" as const }; });
  pi.on("before_agent_start", (event) => { bashStartEntryCount = null; suggestions.onBeforeAgentStart(event as { messageType?: string; prompt?: string }); });
  pi.on("agent_start", () => { isWorking = true; activeEditor?.resetDoubleEscape(); hints.setWorking(true); suggestions.onAgentStart(); });
  pi.on("agent_end", () => { isWorking = false; hints.setWorking(false); suggestions.onAgentEnd(); });
  pi.on("agent_settled", (event, ctx) => suggestions.onAgentSettled(event, ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    activeCtx = undefined; isWorking = false; bashStartEntryCount = null; activeEditor = undefined;
    suggestions.onSessionShutdown(); hints.dispose(ctx);
  });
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
  const headerLines = formatTurnHeaderLines(parsed.displayText ?? parsed.text, width, theme, parsed.startedAt, {
    ...(options.outputPad !== undefined ? { outputPad: options.outputPad } : {}),
  });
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
        visible() ? renderTurnHeaderEntry(parsed, width, theme as unknown as PromptUiTheme, { expanded: isExpanded, body: resolveBody(), expandHint, outputPad }) : [],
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

export function registerTurnHeaders(pi: ExtensionAPI, transformThinking: MarkdownTransformer): void {
  const runtime: TurnHeaderRuntime = {
    pending: undefined,
    pendingSkill: undefined,
    liveSkillBodies: new WeakMap<TeaTurnHeaderData, string>(),
  };
  const isPaired = registerHeaderHistory(pi, () => runtime.pending, runtime.liveSkillBodies);
  registerSkillInvocationRenderer(pi, formatTurnHeaderLines);

  // Pi snapshots the transformer for each live user component, before Markdown is rendered.
  function bindMarkdown(hideLive: (markdown: string) => boolean = () => false) {
    pi.registerMarkdownTransformer?.((markdown, context) => {
      if (context.messageType !== "user") return transformThinking(markdown, context);
      const paired = context.messageId ? isPaired(context.messageId) : hideLive(markdown);
      return paired ? "" : markdown;
    }, { messageTypes: ["user", "assistant-thinking"] });
  }

  bindMarkdown();
  pi.on("session_shutdown", () => {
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
