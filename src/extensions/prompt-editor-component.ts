import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { measureVisibleWidth } from "../core/tui/tui-primitives.js";
import {
  PasteBurstDetector,
  type TypingEffectSnapshot,
  TypingEffectTracker,
  computeComposerCursorBorderColumn,
  extractCursorMarkerBorderColumn,
  normalizeCapsLockedCtrl,
  renderAnimatedTopBorderHairline,
  resolveTypingPromptStyle,
} from "../core/tui/terminal-ux.js";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import { extractSkillAutocompletePrefix } from "./session/skill-invocation.js";
import { type ComposerHintController, classifyComposerIntent, resolveComposerChrome } from "./tui/composer-hints.js";
import { installModelCommandInterceptor } from "./tui/model-picker-host.js";
import {
  type PromptSuggestionController,
  type PromptSuggestionEditorBridge,
  type PromptSuggestionPrefixMatch,
  formatInlineGhostLine,
} from "./tui/prompt-suggestion-controller.js";

const MIN_GUTTER_RENDER_WIDTH = 8;
const MIN_BORDER_INSET_WIDTH = 6;
const DOUBLE_ESC_REWIND_WINDOW_MS = 500;
const DOUBLE_TAB_SUGGEST_WINDOW_MS = 500;

export interface PromptUiTheme {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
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

export class TeaPromptEditor extends CustomEditor {
  private readonly getUiTheme: () => PromptUiTheme | undefined;
  private readonly onDraftChange?: (text: string) => void;
  private readonly suggestionBridge?: PromptSuggestionEditorBridge;
  private readonly isIdleForRewind: () => boolean;
  private readonly now: () => number;
  private readonly onModelCommand?: (query?: string) => boolean;
  private readonly editorKeybindings: CustomEditorConstructorArgs[2];
  private readonly pasteBurst: PasteBurstDetector;
  private readonly typingEffects = new TypingEffectTracker();
  private readonly isEffectsEnabled: () => boolean;
  private effectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRenderWidth = 0;
  private inBracketedPaste = false;
  private lastEmptyEscAt = 0;
  private lastEmptyTabAt: number | null = null;
  private acceptedSuggestionState: { readonly text: string; readonly index: number } | null = null;
  private outerWidth = 0;
  private lastHiddenTop = 0;
  private lastTopBorderPlain = "";
  private lastTopBorderInset = 0;
  private lastBottomBorder = "";
  private renderChrome: ReturnType<typeof resolveComposerChrome> | null = null;
  private renderTypingEffect: TypingEffectSnapshot | null = null;

  constructor(
    tui: CustomEditorConstructorArgs[0],
    editorTheme: CustomEditorConstructorArgs[1],
    keybindings: CustomEditorConstructorArgs[2],
    getUiTheme: () => PromptUiTheme | undefined,
    onDraftChange?: (text: string) => void,
    suggestionBridge?: PromptSuggestionEditorBridge,
    options?: {
      isIdle?: () => boolean;
      now?: () => number;
      onModelCommand?: (query?: string) => boolean;
      isEffectsEnabled?: () => boolean;
    },
  ) {
    super(tui, editorTheme, keybindings, { embedWorkingStatus: false });
    this.editorKeybindings = keybindings;
    this.getUiTheme = getUiTheme;
    this.onDraftChange = onDraftChange;
    this.suggestionBridge = suggestionBridge;
    this.isIdleForRewind = options?.isIdle ?? (() => true);
    this.now = options?.now ?? Date.now;
    this.pasteBurst = new PasteBurstDetector(this.now);
    this.onModelCommand = options?.onModelCommand;
    this.isEffectsEnabled = options?.isEffectsEnabled ?? (() => false);
    if (this.onModelCommand) installModelCommandInterceptor(this, this.onModelCommand);
  }

  resetDoubleEscape(): void {
    this.lastEmptyEscAt = 0;
    this.lastEmptyTabAt = null;
    this.acceptedSuggestionState = null;
    this.pasteBurst.reset();
  }

  disposeEffects(): void {
    if (this.effectTimer !== null) {
      clearTimeout(this.effectTimer);
      this.effectTimer = null;
    }
    this.typingEffects.reset();
  }

  requestRender(): void {
    this.tui.requestRender();
  }

  private scheduleEffectFrame(): void {
    if (this.effectTimer !== null) {
      clearTimeout(this.effectTimer);
      this.effectTimer = null;
    }
    if (!this.isEffectsEnabled()) { this.typingEffects.reset(); return; }
    const delay = this.typingEffects.getNextFrameDelayMs(this.now());
    if (delay === null) return;
    this.effectTimer = setTimeout(() => {
      this.effectTimer = null;
      if (!this.isEffectsEnabled()) this.typingEffects.reset();
      this.tui.requestRender();
      if (this.isEffectsEnabled()) this.scheduleEffectFrame();
    }, delay);
    this.effectTimer.unref?.();
  }

  private observeTypingEffect(
    data: string, beforeText: string, afterText: string, insidePaste: boolean,
  ): void {
    if (!this.isEffectsEnabled() || !this.focused || insidePaste) return;
    const isSubmitKey = data === "\r" || matchesKey(data, "enter") || this.matchesEditorAction(data, "tui.input.submit");
    if (!this.isShowingAutocomplete() && beforeText.trim().length > 0 && afterText.length === 0 && isSubmitKey) {
      this.typingEffects.triggerSubmitSweep(this.now());
      this.scheduleEffectFrame();
      return;
    }
    if (afterText === beforeText || this.pasteBurst.isBurstActive()) return;
    const { line, col } = this.getCursor();
    const lineBeforeCursor = (this.getLines()[line] ?? "").slice(0, col);
    const gutterWidth = this.lastRenderWidth > 0 ? this.resolveGutterWidth(this.lastRenderWidth) : 3;
    this.typingEffects.triggerKeystroke(computeComposerCursorBorderColumn({
      visualCol: measureVisibleWidth(lineBeforeCursor),
      renderWidth: this.lastRenderWidth, gutterWidth, paddingX: this.getPaddingX(),
      minBorderInsetWidth: MIN_BORDER_INSET_WIDTH, lineBeforeCursor,
    }), this.now());
    this.scheduleEffectFrame();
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
    const style = resolveTypingPromptStyle({
      baseColor: this.resolveCurrentChrome().gutterColor,
      focused: this.focused,
      snapshot: this.renderTypingEffect,
    });
    const glyph = uiTheme?.fg(style.color, ">") ?? ">";
    const styled = uiTheme && style.bold ? uiTheme.bold(glyph) : glyph;
    return gutterWidth === 3 ? ` ${styled} ` : ` ${styled}`;
  }

  private renderInsetBorder(
    width: number,
    color: ReturnType<typeof resolveComposerChrome>["borderColor"],
    renderInner: (innerWidth: number) => string,
    captureTopBorder = false,
  ): string {
    const targetWidth = this.outerWidth > 0 ? this.outerWidth : width;
    const inset = targetWidth >= MIN_BORDER_INSET_WIDTH ? 1 : 0;
    const innerWidth = Math.max(1, targetWidth - inset * 2);
    const uiTheme = this.getUiTheme();
    const prev = this.borderColor;
    let callIndex = 0;
    this.borderColor = (text: string) => {
      const styledText = inset > 0 ? formatHairlineEndcaps(text, innerWidth, callIndex) : text;
      if (captureTopBorder && callIndex === 0) {
        this.lastTopBorderPlain = styledText;
        this.lastTopBorderInset = inset;
      }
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

  private applyAnimatedTopBorder(lines: string[], bottomIdx: number, gutterWidth: number): void {
    const effect = this.renderTypingEffect;
    const uiTheme = this.getUiTheme();
    if (!effect || !uiTheme || !this.lastTopBorderPlain || lines.length === 0) return;
    const liveCol = effect.kind === "pulse" ? extractCursorMarkerBorderColumn(lines, bottomIdx, gutterWidth, this.lastTopBorderInset) : undefined;
    const snapshot: TypingEffectSnapshot = effect.kind === "pulse" && liveCol !== undefined ? { ...effect, cursorCol: liveCol } : effect;
    const styled = renderAnimatedTopBorderHairline({ plainBorder: this.lastTopBorderPlain, baseColor: this.resolveCurrentChrome().borderColor, snapshot, theme: uiTheme });
    lines[0] = this.lastTopBorderInset > 0 ? ` ${styled} ` : styled;
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    this.lastHiddenTop = hiddenLineCount;
    this.lastTopBorderPlain = "";
    this.lastTopBorderInset = 0;
    return this.renderInsetBorder(width, this.resolveCurrentChrome().borderColor, (innerWidth) => super.renderTopBorder(innerWidth, hiddenLineCount), true);
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    const rendered = this.renderInsetBorder(width, "borderMuted", (innerWidth) => super.renderBottomBorder(innerWidth, hiddenLineCount));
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

  private matchesEditorAction(data: string, action: "tui.input.tab" | "tui.input.submit" | "app.model.select"): boolean {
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

  private isSingleLineCursorAtEnd(text: string): boolean {
    if (text.includes("\n") || text.includes("\t")) return false;
    const { line, col } = this.getCursor();
    return line === 0 && col === text.length;
  }

  private getSuggestionCandidates(): readonly string[] {
    if (typeof this.suggestionBridge?.getVisibleSuggestions === "function") {
      return this.suggestionBridge.getVisibleSuggestions();
    }
    const single = this.suggestionBridge?.getVisibleSuggestion();
    return single ? [single] : [];
  }

  private resolvePrefixSuggestionMatch(text: string): PromptSuggestionPrefixMatch | undefined {
    if (!this.isSingleLineCursorAtEnd(text)) return undefined;
    if (typeof this.suggestionBridge?.matchPrefixSuggestion === "function") {
      return this.suggestionBridge.matchPrefixSuggestion(text);
    }
    const single = this.suggestionBridge?.getVisibleSuggestion();
    if (!single) return undefined;
    if (text.length === 0) return { fullText: single, suffix: single, index: 0, total: 1 };
    if (text.trim().length > 0 && single.length > text.length && single.startsWith(text)) {
      return { fullText: single, suffix: single.slice(text.length), index: 0, total: 1 };
    }
    return undefined;
  }

  private syncAcceptedSuggestionState(text: string, candidates: readonly string[]): void {
    if (!this.acceptedSuggestionState) return;
    if (text !== this.acceptedSuggestionState.text || candidates.length <= 1) {
      this.acceptedSuggestionState = null;
    }
  }

  private tryHandleAcceptedCycleKey(data: string, text: string, candidates: readonly string[]): boolean {
    this.syncAcceptedSuggestionState(text, candidates);
    if (!this.acceptedSuggestionState || !this.isSingleLineCursorAtEnd(text)) return false;
    if (this.matchesEditorAction(data, "tui.input.tab")) {
      const nextIdx = (this.acceptedSuggestionState.index + 1) % candidates.length;
      const nextText = candidates[nextIdx]!;
      this.lastEmptyEscAt = 0;
      this.lastEmptyTabAt = null;
      this.setText(nextText);
      this.acceptedSuggestionState = { text: nextText, index: nextIdx };
      this.tui.requestRender();
      return true;
    }
    if (matchesKey(data, "escape")) {
      this.lastEmptyEscAt = 0;
      this.lastEmptyTabAt = null;
      this.acceptedSuggestionState = null;
      this.tui.requestRender();
      return true;
    }
    return false;
  }

  private tryHandleSuggestionKey(data: string, insidePaste: boolean): boolean {
    if (insidePaste || this.isShowingAutocomplete()) return false;
    const text = this.getText();
    const candidates = this.getSuggestionCandidates();
    if (this.tryHandleAcceptedCycleKey(data, text, candidates)) return true;
    const match = this.resolvePrefixSuggestionMatch(text);
    if (!match) return false;
    if (matchesKey(data, "escape")) {
      this.lastEmptyEscAt = 0;
      this.lastEmptyTabAt = null;
      this.acceptedSuggestionState = null;
      this.suggestionBridge?.dismiss?.();
      this.tui.requestRender();
      return true;
    }
    if (this.matchesEditorAction(data, "tui.input.tab") || matchesKey(data, "right")) {
      this.lastEmptyEscAt = 0;
      this.lastEmptyTabAt = null;
      this.setText(match.fullText);
      this.acceptedSuggestionState = match.total > 1 ? { text: match.fullText, index: match.index } : null;
      this.tui.requestRender();
      return true;
    }
    return false;
  }

  private tryHandleDoubleTabSuggest(data: string, insidePaste: boolean): boolean {
    if (
      insidePaste ||
      !this.isIdleForRewind() ||
      this.getText().length > 0 ||
      this.isShowingAutocomplete() ||
      typeof this.suggestionBridge?.triggerManual !== "function"
    ) {
      this.lastEmptyTabAt = null;
      return false;
    }
    if (this.suggestionBridge.getLoadingPlaceholder?.()) {
      if (matchesKey(data, "escape")) {
        this.lastEmptyEscAt = 0;
        this.lastEmptyTabAt = null;
        this.suggestionBridge.dismiss?.();
        this.tui.requestRender();
        return true;
      }
      if (this.matchesEditorAction(data, "tui.input.tab")) {
        this.lastEmptyEscAt = 0;
        this.lastEmptyTabAt = null;
        return true;
      }
      this.lastEmptyTabAt = null;
      return false;
    }
    if (!this.matchesEditorAction(data, "tui.input.tab")) {
      this.lastEmptyTabAt = null;
      return false;
    }
    this.lastEmptyEscAt = 0;
    const now = this.now();
    if (this.lastEmptyTabAt !== null && now - this.lastEmptyTabAt < DOUBLE_TAB_SUGGEST_WINDOW_MS) {
      this.lastEmptyTabAt = null;
      this.suggestionBridge.triggerManual();
      this.tui.requestRender();
      return true;
    }
    this.lastEmptyTabAt = now;
    return true;
  }

  override handleInput(rawData: string): void {
    const data = normalizeCapsLockedCtrl(rawData);
    const startsPaste = data.includes("\x1b[200~");
    const endsPaste = data.includes("\x1b[201~");
    const insidePaste = this.inBracketedPaste || startsPaste;
    if (startsPaste && !endsPaste) {
      this.inBracketedPaste = true;
      this.pasteBurst.reset();
    } else if (endsPaste) {
      this.inBracketedPaste = false;
      this.pasteBurst.reset();
    }
    if (!insidePaste && this.pasteBurst.observe(data) === "newline") {
      this.insertTextAtCursor("\n");
      this.tui.requestRender();
      return;
    }
    if (!insidePaste && this.onModelCommand && this.matchesEditorAction(data, "app.model.select")) {
      if (this.onModelCommand()) return;
    }
    if (this.tryHandleSuggestionKey(data, insidePaste)) return;
    if (this.tryHandleDoubleTabSuggest(data, insidePaste)) return;
    if (this.tryHandleDoubleEscapeRewind(data, insidePaste)) return;
    const beforeText = this.getText();
    super.handleInput(data);
    const afterText = this.getText();
    this.syncAcceptedSuggestionState(afterText, this.getSuggestionCandidates());
    this.tryTriggerMidMessageSkillAutocomplete(beforeText, insidePaste);
    this.observeTypingEffect(data, beforeText, afterText, insidePaste);
    this.onDraftChange?.(afterText);
  }

  private tryTriggerMidMessageSkillAutocomplete(beforeText: string, insidePaste: boolean): void {
    if (insidePaste || this.isShowingAutocomplete() || this.getText() === beforeText) return;
    const { line, col } = this.getCursor();
    if (!extractSkillAutocompletePrefix(this.getLines()[line] ?? "", col)) return;
    (this as unknown as { tryTriggerAutocomplete?: () => void }).tryTriggerAutocomplete?.();
  }

  private resolveInlineGhostOverlay(
    renderedLineCount: number,
    targetInnerWidth: number,
  ): { readonly typed: string; readonly suffix: string; readonly badge?: string } | undefined {
    if (this.lastHiddenTop !== 0 || this.isShowingAutocomplete() || renderedLineCount !== 3) return undefined;
    const text = this.getText();
    if (!this.isSingleLineCursorAtEnd(text)) return undefined;
    const maxPad = Math.max(0, Math.floor((Math.max(1, targetInnerWidth) - 1) / 2));
    const contentWidth = Math.max(1, targetInnerWidth - Math.min(Math.max(0, this.getPaddingX()), maxPad) * 2);
    if (measureVisibleWidth(text) >= contentWidth) return undefined;

    const candidates = this.getSuggestionCandidates();
    this.syncAcceptedSuggestionState(text, candidates);
    if (this.acceptedSuggestionState && candidates.length > 1) {
      return { typed: text, suffix: "", badge: `  Tab ${candidates.length - 1} more` };
    }
    const match = this.resolvePrefixSuggestionMatch(text);
    if (match) {
      const badge = text.length === 0 && match.total > 1 ? ` · ${match.index + 1}/${match.total}` : undefined;
      return { typed: text, suffix: match.suffix, ...(badge ? { badge } : {}) };
    }
    if (text.length === 0) {
      const loading = this.suggestionBridge?.getLoadingPlaceholder?.();
      if (loading) return { typed: "", suffix: loading };
    }
    return undefined;
  }

  override render(width: number): string[] {
    this.lastRenderWidth = width;
    this.renderChrome = resolveComposerChrome(classifyComposerIntent(typeof this.getText === "function" ? this.getText() : ""));
    this.renderTypingEffect = this.isEffectsEnabled() && this.focused ? this.typingEffects.getSnapshot(this.now()) : null;
    try {
      const gutterWidth = this.resolveGutterWidth(width);
      if (gutterWidth === 0) {
        this.outerWidth = 0;
        const lines = super.render(width);
        this.applyAnimatedTopBorder(lines, lines.length - 1, 0);
        const overlay = this.resolveInlineGhostOverlay(lines.length, width);
        if (overlay && lines.length >= 2) {
          lines[1] = formatInlineGhostLine({ ...overlay, innerWidth: width, paddingX: this.getPaddingX(), focused: this.focused, theme: this.getUiTheme() });
        }
        return lines;
      }
      this.outerWidth = width;
      this.lastHiddenTop = 0;
      this.lastBottomBorder = "";
      const innerWidth = width - gutterWidth;
      const lines = super.render(innerWidth);
      this.outerWidth = 0;
      const bottomIdx = this.isShowingAutocomplete() && this.lastBottomBorder ? lines.lastIndexOf(this.lastBottomBorder) : lines.length - 1;
      this.applyAnimatedTopBorder(lines, bottomIdx, gutterWidth);
      const promptPrefix = this.buildPromptPrefix(gutterWidth);
      const blankPrefix = " ".repeat(gutterWidth);
      const overlay = this.resolveInlineGhostOverlay(lines.length, innerWidth);
      return lines.map((line, idx) => {
        if (idx === 0 || idx === bottomIdx) return line;
        if (idx === 1 && this.lastHiddenTop === 0) {
          return `${promptPrefix}${overlay ? formatInlineGhostLine({ ...overlay, innerWidth, paddingX: this.getPaddingX(), focused: this.focused, theme: this.getUiTheme() }) : line}`;
        }
        return `${blankPrefix}${line}`;
      });
    } finally {
      this.renderChrome = null;
      this.renderTypingEffect = null;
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

export function installPromptEditor(
  ctx: ExtensionContext, hints: ComposerHintController, suggestions: PromptSuggestionController,
  isIdle: () => boolean, onEditorCreated: (editor: TeaPromptEditor) => void, onModelCommand?: (query?: string) => boolean,
  isEffectsEnabled?: () => boolean,
): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const ui = ctx.ui as unknown as UiWithEditor;
  if (typeof ui.setEditorComponent !== "function") return false;
  if (typeof ui.getEditorComponent === "function" && ui.getEditorComponent() !== undefined) return false;
  ui.setEditorComponent((tui, editorTheme, keybindings) => {
    const editor = new TeaPromptEditor(tui, editorTheme, keybindings, () => ui.theme, (text) => { hints.onDraftChange(text); suggestions.onDraftChange(text); }, suggestions, { isIdle, onModelCommand, isEffectsEnabled });
    onEditorCreated(editor);
    return editor;
  });
  return true;
}
