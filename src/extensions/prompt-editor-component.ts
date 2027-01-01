import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { DEFAULT_EFFECTS_PRESET, type PowerBurstKind } from "../core/config/display-config.js";
import { resolvePositiveTerminalRows } from "../core/tui/action-hint.js";
import { measureVisibleWidth } from "../core/tui/tui-primitives.js";
import {
  PasteBurstDetector,
  type TypingEffectSnapshot,
  normalizeCapsLockedCtrl,
  resolveTypingPromptStyle,
} from "../core/tui/terminal-ux.js";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import { extractSkillAutocompletePrefix } from "./session/skill-invocation.js";
import { type ComposerHintController, classifyComposerIntent, resolveComposerChrome } from "./tui/composer-hints.js";
import { installModelCommandInterceptor } from "./tui/model-picker-host.js";
import {
  type PromptSuggestionEditorBridge,
  type PromptSuggestionPrefixMatch,
  formatInlineGhostLine,
  resolveGhostSuggestionBadges,
} from "./tui/prompt-suggestion-controller.js";
import { ComposerEffectsHost, type PromptEffectsState } from "./tui/terminal-ux/composer-effects-host.js";
import { type TranscriptScrollTuiLike, type TranscriptViewportController, handleViewportScrollKey } from "./tui/terminal-ux/viewport-scroll.js";

export type { PromptEffectsState };

const MIN_GUTTER_RENDER_WIDTH = 8;
const MIN_BORDER_INSET_WIDTH = 6;
const DOUBLE_ESC_REWIND_WINDOW_MS = 500;
const DOUBLE_TAB_SUGGEST_WINDOW_MS = 500;

export interface PromptUiTheme {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
  getFgAnsi?(color: string): string;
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
  private readonly onDraftChange?: (text: string, meta?: { readonly userTyped?: boolean }) => void;
  private readonly suggestionBridge?: PromptSuggestionEditorBridge;
  private readonly isIdleForRewind: () => boolean;
  private readonly now: () => number;
  private readonly onModelCommand?: (query?: string) => boolean;
  private readonly onChangelogCommand?: (query?: string) => boolean;
  private readonly viewport?: TranscriptViewportController;
  private readonly editorKeybindings: CustomEditorConstructorArgs[2];
  private readonly pasteBurst: PasteBurstDetector;
  private readonly effectsHost: ComposerEffectsHost;
  private lastRenderWidth = 0;
  private lastRenderedPowerSky = false;
  private inBracketedPaste = false;
  private lastEmptyEscAt = 0;
  private lastEmptyTabAt: number | null = null;
  private acceptedSuggestionState: { readonly text: string; readonly index: number } | null = null;
  private outerWidth = 0;
  private lastHiddenTop = 0;
  private lastTopBorderPlain = "";
  private lastTopBorderInset = 0;
  private lastBottomBorderPlain = "";
  private lastBottomBorderInset = 0;
  private lastBottomBorder = "";
  private renderChrome: ReturnType<typeof resolveComposerChrome> | null = null;
  private renderTypingEffect: TypingEffectSnapshot | null = null;

  constructor(
    tui: CustomEditorConstructorArgs[0],
    editorTheme: CustomEditorConstructorArgs[1],
    keybindings: CustomEditorConstructorArgs[2],
    getUiTheme: () => PromptUiTheme | undefined,
    onDraftChange?: (text: string, meta?: { readonly userTyped?: boolean }) => void,
    suggestionBridge?: PromptSuggestionEditorBridge,
    options?: {
      isIdle?: () => boolean; now?: () => number; onModelCommand?: (query?: string) => boolean; onChangelogCommand?: (query?: string) => boolean;
      isEffectsEnabled?: () => boolean; getEffectsState?: () => PromptEffectsState; viewport?: TranscriptViewportController;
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
    this.onChangelogCommand = options?.onChangelogCommand;
    this.viewport = options?.viewport;
    this.viewport?.attachTui(tui as unknown as TranscriptScrollTuiLike);
    this.effectsHost = new ComposerEffectsHost({
      getEffectsState: options?.getEffectsState ?? (() => ({
        mode: options?.isEffectsEnabled?.() ? "subtle" : "off",
        preset: DEFAULT_EFFECTS_PRESET,
      })),
      isFocused: () => this.focused,
      now: this.now,
      requestRender: () => this.tui.requestRender(),
    });
    if (this.onModelCommand || this.onChangelogCommand) {
      installModelCommandInterceptor(this, this.onModelCommand, this.onChangelogCommand);
    }
  }

  resetDoubleEscape(): void { this.lastEmptyEscAt = 0; this.lastEmptyTabAt = null; this.acceptedSuggestionState = null; this.pasteBurst.reset(); }
  disposeEffects(): void { this.effectsHost.dispose(); }
  setWorking(active: boolean): void { this.effectsHost.setWorking(active); }
  triggerPowerBurst(kind: PowerBurstKind): void { this.effectsHost.triggerPowerBurst(kind, this.lastRenderWidth); }
  requestRender(): void { this.tui.requestRender(); }

  private isSubmitInputKey(data: string): boolean {
    return data === "\r" || matchesKey(data, "enter") || this.matchesEditorAction(data, "tui.input.submit");
  }

  private observeTypingEffect(
    data: string, beforeText: string, afterText: string, insidePaste: boolean,
  ): void {
    if (!this.focused || insidePaste) return;
    if (!this.isShowingAutocomplete() && beforeText.trim().length > 0 && afterText.length === 0 && this.isSubmitInputKey(data)) {
      this.effectsHost.observeSubmit(this.lastRenderWidth);
      return;
    }
    if (afterText === beforeText || this.pasteBurst.isBurstActive()) return;
    const { line, col } = this.getCursor();
    this.effectsHost.observeKeystroke({
      input: data,
      beforeText,
      afterText,
      lineBeforeCursor: (this.getLines()[line] ?? "").slice(0, col),
      renderWidth: this.lastRenderWidth,
      gutterWidth: this.lastRenderWidth > 0 ? this.resolveGutterWidth(this.lastRenderWidth) : 3,
      paddingX: this.getPaddingX(),
      minBorderInsetWidth: MIN_BORDER_INSET_WIDTH,
    });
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
    captureRole: "top" | "bottom" | null = null,
  ): string {
    const targetWidth = this.outerWidth > 0 ? this.outerWidth : width;
    const inset = targetWidth >= MIN_BORDER_INSET_WIDTH ? 1 : 0;
    const innerWidth = Math.max(1, targetWidth - inset * 2);
    const uiTheme = this.getUiTheme();
    const prev = this.borderColor;
    let callIndex = 0;
    this.borderColor = (text: string) => {
      const styledText = inset > 0 ? formatHairlineEndcaps(text, innerWidth, callIndex) : text;
      if (callIndex === 0 && captureRole === "top") { this.lastTopBorderPlain = styledText; this.lastTopBorderInset = inset; }
      if (callIndex === 0 && captureRole === "bottom") { this.lastBottomBorderPlain = styledText; this.lastBottomBorderInset = inset; }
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
    this.lastTopBorderPlain = "";
    this.lastTopBorderInset = 0;
    return this.renderInsetBorder(width, this.resolveCurrentChrome().borderColor, (innerWidth) => super.renderTopBorder(innerWidth, hiddenLineCount), "top");
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    this.lastBottomBorderPlain = "";
    this.lastBottomBorderInset = 0;
    const rendered = this.renderInsetBorder(width, "borderMuted", (innerWidth) => super.renderBottomBorder(innerWidth, hiddenLineCount), "bottom");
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

  private tryHandleViewportScrollKey(data: string, insidePaste: boolean): boolean {
    if (insidePaste || this.isShowingAutocomplete() || !handleViewportScrollKey(data, this.viewport)) return false;
    this.lastEmptyEscAt = 0;
    this.lastEmptyTabAt = null;
    return true;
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

  private canDisplaySingleLineGhost(text: string, targetInnerWidth?: number): boolean {
    if (!this.isSingleLineCursorAtEnd(text)) return false;
    const width = targetInnerWidth ?? (this.lastRenderWidth > 0 ? Math.max(1, this.lastRenderWidth - this.resolveGutterWidth(this.lastRenderWidth)) : 0);
    if (width <= 0) return true;
    const maxPad = Math.max(0, Math.floor((Math.max(1, width) - 1) / 2));
    const contentWidth = Math.max(1, width - Math.min(Math.max(0, this.getPaddingX()), maxPad) * 2);
    return text.length === 0 || measureVisibleWidth(text) < Math.max(1, contentWidth - 1);
  }

  private getSuggestionCandidates(): readonly string[] {
    if (typeof this.suggestionBridge?.getVisibleSuggestions === "function") return this.suggestionBridge.getVisibleSuggestions();
    const single = this.suggestionBridge?.getVisibleSuggestion();
    return single ? [single] : [];
  }

  private resolvePrefixSuggestionMatch(text: string): PromptSuggestionPrefixMatch | undefined {
    if (!this.canDisplaySingleLineGhost(text)) return undefined;
    if (typeof this.suggestionBridge?.matchPrefixSuggestion === "function") return this.suggestionBridge.matchPrefixSuggestion(text);
    const single = this.suggestionBridge?.getVisibleSuggestion();
    if (!single) return undefined;
    if (text.length === 0) return { fullText: single, suffix: single, index: 0, total: 1 };
    if (text.trim().length > 0 && single.length > text.length && single.startsWith(text)) {
      return { fullText: single, suffix: single.slice(text.length), index: 0, total: 1 };
    }
    return undefined;
  }

  private syncAcceptedSuggestionState(text: string, candidates: readonly string[]): void {
    if (this.acceptedSuggestionState && (text !== this.acceptedSuggestionState.text || candidates.length <= 1)) {
      this.acceptedSuggestionState = null;
    }
  }

  private tryHandleAcceptedCycleKey(data: string, text: string, candidates: readonly string[]): boolean {
    this.syncAcceptedSuggestionState(text, candidates);
    if (!this.acceptedSuggestionState || !this.isSingleLineCursorAtEnd(text)) return false;
    if (this.matchesEditorAction(data, "tui.input.tab")) {
      const nextIdx = (this.acceptedSuggestionState.index + 1) % candidates.length;
      const nextText = candidates[nextIdx]!;
      this.lastEmptyEscAt = 0; this.lastEmptyTabAt = null;
      this.suggestionBridge?.markAccepted?.(text, nextText);
      this.setText(nextText);
      this.acceptedSuggestionState = { text: nextText, index: nextIdx };
      this.tui.requestRender();
      return true;
    }
    if (matchesKey(data, "escape")) {
      this.lastEmptyEscAt = 0; this.lastEmptyTabAt = null; this.acceptedSuggestionState = null;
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
    if (this.acceptedSuggestionState) return false;
    const match = this.resolvePrefixSuggestionMatch(text);
    if (!match) return false;
    if (matchesKey(data, "escape")) {
      this.lastEmptyEscAt = 0; this.lastEmptyTabAt = null; this.acceptedSuggestionState = null;
      this.suggestionBridge?.dismiss?.(text);
      this.tui.requestRender();
      return true;
    }
    if (this.matchesEditorAction(data, "tui.input.tab") || matchesKey(data, "right")) {
      this.lastEmptyEscAt = 0; this.lastEmptyTabAt = null;
      this.suggestionBridge?.markAccepted?.(text, match.fullText);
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
    if (this.tryHandleViewportScrollKey(data, insidePaste)) return;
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
    this.onDraftChange?.(afterText, { userTyped: this.isForwardUserDraftEdit(beforeText, afterText, insidePaste) });
  }
  private isForwardUserDraftEdit(beforeText: string, afterText: string, insidePaste: boolean): boolean {
    return !insidePaste && !this.pasteBurst.isBurstActive() && !this.isShowingAutocomplete() && afterText.length > beforeText.length && this.canDisplaySingleLineGhost(afterText);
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
  ): { readonly typed: string; readonly suffix: string; readonly badge?: string; readonly fallbackBadge?: string } | undefined {
    if (this.lastHiddenTop !== 0 || this.isShowingAutocomplete() || renderedLineCount !== 3) return undefined;
    const text = this.getText();
    if (!this.canDisplaySingleLineGhost(text, targetInnerWidth)) return undefined;

    const candidates = this.getSuggestionCandidates();
    this.syncAcceptedSuggestionState(text, candidates);
    if (this.acceptedSuggestionState && candidates.length > 1) {
      return { typed: text, suffix: "", badge: `  Tab ${candidates.length - 1} more` };
    }
    const match = this.resolvePrefixSuggestionMatch(text);
    if (match) {
      const badges = resolveGhostSuggestionBadges(text, match, Boolean(this.suggestionBridge?.shouldShowOffHint?.()));
      return { typed: text, suffix: match.suffix, ...badges };
    }
    if (text.length === 0) {
      const loading = this.suggestionBridge?.getLoadingPlaceholder?.();
      if (loading) return { typed: "", suffix: loading };
    }
    return undefined;
  }

  private readTerminalRows(): number | undefined {
    return resolvePositiveTerminalRows((this.tui as { terminal?: { rows?: number } } | undefined)?.terminal?.rows, process.stdout.rows);
  }

  private renderDecoratedLines(
    lines: string[], bottomIdx: number, width: number, gutterWidth: number, hasGhostOverlay: boolean, nowMs: number,
  ) {
    return this.effectsHost.decorateRender({
      lines, bottomIdx, width, terminalRows: this.readTerminalRows(), gutterWidth, topBorderPlain: this.lastTopBorderPlain, topBorderInset: this.lastTopBorderInset,
      bottomBorderPlain: this.lastBottomBorderPlain, bottomBorderInset: this.lastBottomBorderInset, baseBorderColor: this.resolveCurrentChrome().borderColor, hasGhostOverlay, nowMs,
      theme: this.getUiTheme(), subtleSnapshot: this.renderTypingEffect,
    });
  }

  override render(width: number): string[] {
    this.lastRenderWidth = width;
    const nowMs = this.now();
    this.renderChrome = resolveComposerChrome(classifyComposerIntent(typeof this.getText === "function" ? this.getText() : ""));
    this.renderTypingEffect = this.effectsHost.resolvePromptSnapshot(this.focused, nowMs);
    try {
      const gutterWidth = this.resolveGutterWidth(width);
      if (gutterWidth === 0) {
        this.outerWidth = 0; this.lastRenderedPowerSky = false;
        const baseLines = super.render(width);
        const overlay = this.resolveInlineGhostOverlay(baseLines.length, width);
        const { lines } = this.renderDecoratedLines(baseLines, baseLines.length - 1, width, 0, Boolean(overlay), nowMs);
        if (overlay && lines.length >= 2) lines[1] = formatInlineGhostLine({ ...overlay, innerWidth: width, paddingX: this.getPaddingX(), focused: this.focused, theme: this.getUiTheme() });
        return lines;
      }
      this.outerWidth = width; this.lastHiddenTop = 0; this.lastBottomBorder = "";
      const innerWidth = width - gutterWidth;
      const baseLines = super.render(innerWidth);
      this.outerWidth = 0;
      const bottomIdx = this.isShowingAutocomplete() && this.lastBottomBorder ? baseLines.lastIndexOf(this.lastBottomBorder) : baseLines.length - 1;
      const overlay = this.resolveInlineGhostOverlay(baseLines.length, innerWidth);
      const { lines, skyRow } = this.renderDecoratedLines(baseLines, bottomIdx, width, gutterWidth, Boolean(overlay), nowMs);
      this.lastRenderedPowerSky = skyRow !== null;
      const promptPrefix = this.buildPromptPrefix(gutterWidth);
      const blankPrefix = " ".repeat(gutterWidth);
      const mapped = lines.map((line, idx) => {
        if (idx === 0 || idx === bottomIdx) return line;
        if (idx === 1 && this.lastHiddenTop === 0) {
          return `${promptPrefix}${overlay ? formatInlineGhostLine({ ...overlay, innerWidth, paddingX: this.getPaddingX(), focused: this.focused, theme: this.getUiTheme() }) : line}`;
        }
        return `${blankPrefix}${line}`;
      });
      return skyRow !== null ? [mapped[0]!, skyRow, ...mapped.slice(1)] : mapped;
    } finally {
      this.renderChrome = null; this.renderTypingEffect = null;
    }
  }

  override handleMouse(event: MouseEventArg): MouseEventResult {
    const beforeText = this.getText();
    const hasSky = this.lastRenderedPowerSky;
    if (hasSky && event.y === 1) {
      return event.type === "click" && event.button === "left" ? { handled: true, focus: true } : undefined;
    }
    const adjusted = hasSky && event.y >= 2 ? { ...event, y: event.y - 1 } : event;
    const gutterWidth = this.resolveGutterWidth(adjusted.width);
    const res = gutterWidth === 0
      ? super.handleMouse(adjusted)
      : super.handleMouse({ ...adjusted, x: Math.max(0, adjusted.x - gutterWidth), width: Math.max(1, adjusted.width - gutterWidth) });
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
  ctx: ExtensionContext, hints: ComposerHintController, suggestions: PromptSuggestionEditorBridge,
  isIdle: () => boolean, onEditorCreated: (editor: TeaPromptEditor) => void, onModelCommand?: (query?: string) => boolean,
  getEffectsState?: () => PromptEffectsState, viewport?: TranscriptViewportController, onChangelogCommand?: (query?: string) => boolean,
): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const ui = ctx.ui as unknown as UiWithEditor;
  if (typeof ui.setEditorComponent !== "function" || (typeof ui.getEditorComponent === "function" && ui.getEditorComponent() !== undefined)) return false;
  ui.setEditorComponent((tui, editorTheme, keybindings) => {
    const editor = new TeaPromptEditor(tui, editorTheme, keybindings, () => ui.theme, (text, meta) => { hints.onDraftChange(text); suggestions.onDraftChange?.(text, meta); }, suggestions, { isIdle, onModelCommand, onChangelogCommand, getEffectsState, viewport });
    onEditorCreated(editor);
    return editor;
  });
  return true;
}
