import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { measureVisibleWidth } from "../core/tui/tui-primitives.js";
import { PasteBurstDetector, normalizeCapsLockedCtrl } from "../core/tui/terminal-ux.js";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import { extractSkillAutocompletePrefix } from "./session/skill-invocation.js";
import { type ComposerHintController, classifyComposerIntent, resolveComposerChrome } from "./tui/composer-hints.js";
import { installModelCommandInterceptor } from "./tui/model-picker-host.js";
import {
  type PromptSuggestionController,
  type PromptSuggestionEditorBridge,
  formatGhostPlaceholderLine,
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
  private inBracketedPaste = false;
  private lastEmptyEscAt = 0;
  private lastEmptyTabAt: number | null = null;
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
    this.pasteBurst = new PasteBurstDetector(this.now);
    this.onModelCommand = options?.onModelCommand;
    if (this.onModelCommand) installModelCommandInterceptor(this, this.onModelCommand);
  }

  resetDoubleEscape(): void {
    this.lastEmptyEscAt = 0;
    this.lastEmptyTabAt = null;
    this.pasteBurst.reset();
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
      this.lastEmptyTabAt = null;
      this.suggestionBridge?.dismiss?.();
      this.tui.requestRender();
      return true;
    }
    if (this.matchesEditorAction(data, "tui.input.tab") || matchesKey(data, "right")) {
      this.lastEmptyEscAt = 0;
      this.lastEmptyTabAt = null;
      this.setText(suggestion);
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
    if (this.tryHandleEmptySuggestionKey(data, insidePaste)) return;
    if (this.tryHandleDoubleTabSuggest(data, insidePaste)) return;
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
    return this.suggestionBridge?.getVisibleSuggestion() ?? this.suggestionBridge?.getLoadingPlaceholder?.();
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

export function installPromptEditor(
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
