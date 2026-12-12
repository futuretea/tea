import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const MIN_GUTTER_RENDER_WIDTH = 8;

interface PromptUiTheme {
  fg(color: "accent" | "warning" | "dim", text: string): string;
  bold(text: string): string;
}

type CustomEditorConstructorArgs = ConstructorParameters<typeof CustomEditor>;
type MouseEventArg = Parameters<CustomEditor["handleMouse"]>[0];
type MouseEventResult = ReturnType<CustomEditor["handleMouse"]>;

export class TeaPromptEditor extends CustomEditor {
  private readonly getUiTheme: () => PromptUiTheme | undefined;
  private outerWidth = 0;
  private lastHiddenTop = 0;
  private lastBottomBorder = "";

  constructor(
    tui: CustomEditorConstructorArgs[0],
    editorTheme: CustomEditorConstructorArgs[1],
    keybindings: CustomEditorConstructorArgs[2],
    getUiTheme: () => PromptUiTheme | undefined,
  ) {
    super(tui, editorTheme, keybindings, { embedWorkingStatus: true });
    this.getUiTheme = getUiTheme;
  }

  private resolveGutterWidth(width: number): number {
    if (width < MIN_GUTTER_RENDER_WIDTH) return 0;
    return this.getPaddingX() > 0 ? 2 : 3;
  }

  private buildPromptPrefix(gutterWidth: number): string {
    const uiTheme = this.getUiTheme();
    const isBash = this.getText().startsWith("!");
    const glyph = uiTheme ? uiTheme.bold(uiTheme.fg(isBash ? "warning" : "accent", ">")) : ">";
    return gutterWidth === 3 ? ` ${glyph} ` : ` ${glyph}`;
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    this.lastHiddenTop = hiddenLineCount;
    return super.renderTopBorder(this.outerWidth > 0 ? this.outerWidth : width, hiddenLineCount);
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    const rendered = super.renderBottomBorder(this.outerWidth > 0 ? this.outerWidth : width, hiddenLineCount);
    this.lastBottomBorder = rendered;
    return rendered;
  }

  override render(width: number): string[] {
    const gutterWidth = this.resolveGutterWidth(width);
    if (gutterWidth === 0) {
      this.outerWidth = 0;
      return super.render(width);
    }

    this.outerWidth = width;
    this.lastHiddenTop = 0;
    this.lastBottomBorder = "";
    const lines = super.render(width - gutterWidth);
    this.outerWidth = 0;

    const bottomIdx =
      this.isShowingAutocomplete() && this.lastBottomBorder
        ? lines.lastIndexOf(this.lastBottomBorder)
        : lines.length - 1;
    const promptPrefix = this.buildPromptPrefix(gutterWidth);
    const blankPrefix = " ".repeat(gutterWidth);

    return lines.map((line, idx) => {
      if (idx === 0 || idx === bottomIdx) return line;
      if (idx === 1 && this.lastHiddenTop === 0) return `${promptPrefix}${line}`;
      return `${blankPrefix}${line}`;
    });
  }

  override handleMouse(event: MouseEventArg): MouseEventResult {
    const gutterWidth = this.resolveGutterWidth(event.width);
    if (gutterWidth === 0) return super.handleMouse(event);
    return super.handleMouse({
      ...event,
      x: Math.max(0, event.x - gutterWidth),
      width: Math.max(1, event.width - gutterWidth),
    });
  }
}

interface UiWithEditor {
  theme?: PromptUiTheme;
  setEditorComponent?: (factory: ((...args: CustomEditorConstructorArgs) => CustomEditor) | undefined) => void;
  getEditorComponent?: () => unknown;
}

function installPromptEditor(ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;
  const ui = ctx.ui as unknown as UiWithEditor;
  if (typeof ui.setEditorComponent !== "function") return;
  if (typeof ui.getEditorComponent === "function" && ui.getEditorComponent() !== undefined) return;
  ui.setEditorComponent((tui, editorTheme, keybindings) => new TeaPromptEditor(tui, editorTheme, keybindings, () => ui.theme));
}

export function registerPromptEditorExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    installPromptEditor(ctx);
  });
}
