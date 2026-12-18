import { CustomEditor, type ExtensionAPI, type ExtensionContext, type MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../core/tui-footer.js";

const MIN_GUTTER_RENDER_WIDTH = 8;
export const TURN_HEADER_ENTRY_TYPE = "tea-turn-header";

export interface TeaTurnHeaderData {
  readonly text: string;
}

interface PromptUiTheme {
  fg(color: "accent" | "warning" | "dim" | "text", text: string): string;
  bold(text: string): string;
}

export function wrapPlainLineToWidth(line: string, maxWidth: number, preserveSpaces = false): string[] {
  if (maxWidth <= 1 || measureVisibleWidth(line) <= maxWidth) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest) {
    let width = 0;
    let fit = 0;
    let lastSpace = 0;
    for (const ch of rest) {
      width += measureVisibleWidth(ch);
      if (width > maxWidth) break;
      fit += ch.length;
      if (ch === " " || ch === "\t") lastSpace = fit;
    }
    if (fit === rest.length) {
      out.push(rest);
      break;
    }
    const split = preserveSpaces ? fit : lastSpace || fit;
    const part = rest.slice(0, split);
    out.push(preserveSpaces ? part : part.trimEnd());
    rest = rest.slice(split);
    if (!preserveSpaces) rest = rest.replace(/^[ \t]+/, "");
  }
  return out;
}

export function formatTurnHeaderLines(text: string, width: number, theme: PromptUiTheme): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const rule = theme.fg("dim", "─".repeat(safeWidth));
  const glyph = theme.bold(theme.fg("accent", ">"));
  const contentWidth = Math.max(4, safeWidth - 3);
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  const body: string[] = [];
  let isFirst = true;
  for (const raw of rawLines) {
    for (const part of wrapPlainLineToWidth(raw, contentWidth)) {
      const prefix = isFirst ? ` ${glyph} ` : "   ";
      body.push(truncateAnsiToWidth(`${prefix}${theme.fg("text", part)}`, safeWidth));
      isFirst = false;
    }
  }
  return [rule, ...body];
}

function parseTurnHeaderData(raw: unknown): TeaTurnHeaderData | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const text = (raw as { text?: unknown }).text;
  return typeof text === "string" && text.trim().length > 0 ? { text } : undefined;
}

function matchesHeader(content: string | readonly { type: string; text?: string }[], header: TeaTurnHeaderData): boolean {
  const text = typeof content === "string" ? content : content.map((part) => part.type === "text" ? part.text : "").join("");
  return text === header.text;
}

function indexTurnHeaders(session: ExtensionContext["sessionManager"]) {
  const paired = new Set<string>();
  let pending: { id: string; data: TeaTurnHeaderData } | undefined;
  for (const entry of session.buildContextEntries?.() ?? session.getEntries()) {
    if (entry.type === "custom" && entry.customType === TURN_HEADER_ENTRY_TYPE) {
      const data = parseTurnHeaderData(entry.data);
      pending = data && { id: entry.id, data };
    } else if (entry.type === "message") {
      // Pi flushes queued notices and shell output before the run's starting user message.
      if (entry.message.role === "system" || entry.message.role === "bashExecution") continue;
      if (pending && entry.message.role === "user" && matchesHeader(entry.message.content, pending.data)) {
        paired.add(pending.id);
        paired.add(entry.id);
      }
      pending = undefined;
    } else if (entry.type === "branch_summary") {
      pending = undefined;
    }
  }
  return { leaf: session.getLeafId?.(), paired };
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
    const glyph = uiTheme ? uiTheme.fg("dim", ">") : ">";
    return gutterWidth === 3 ? ` ${glyph} ` : ` ${glyph}`;
  }

  private withNeutralBorderColor<T>(fn: () => T): T {
    const uiTheme = this.getUiTheme();
    if (!uiTheme) return fn();
    const prev = this.borderColor;
    this.borderColor = (text: string) => uiTheme.fg("dim", text);
    try {
      return fn();
    } finally {
      this.borderColor = prev;
    }
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    this.lastHiddenTop = hiddenLineCount;
    const targetWidth = this.outerWidth > 0 ? this.outerWidth : width;
    return this.withNeutralBorderColor(() => super.renderTopBorder(targetWidth, hiddenLineCount));
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    const targetWidth = this.outerWidth > 0 ? this.outerWidth : width;
    const rendered = this.withNeutralBorderColor(() => super.renderBottomBorder(targetWidth, hiddenLineCount));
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
  if (!isInteractiveTuiMode(ctx)) return;
  const ui = ctx.ui as unknown as UiWithEditor;
  if (typeof ui.setEditorComponent !== "function") return;
  if (typeof ui.getEditorComponent === "function" && ui.getEditorComponent() !== undefined) return;
  ui.setEditorComponent((tui, editorTheme, keybindings) => new TeaPromptEditor(tui, editorTheme, keybindings, () => ui.theme));
}

export function registerPromptEditorExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => installPromptEditor(ctx));
}

function registerHeaderHistory(pi: ExtensionAPI, getPending: () => TeaTurnHeaderData | undefined) {
  let session: ExtensionContext["sessionManager"] | undefined;
  let index: ReturnType<typeof indexTurnHeaders> | undefined;

  function isPaired(id: string): boolean {
    if (!session) return false;
    if (!index || index.leaf !== session.getLeafId?.()) index = indexTurnHeaders(session);
    return index.paired.has(id);
  }

  pi.on("session_start", (_event, ctx) => {
    session = ctx.sessionManager;
    index = undefined;
  });
  pi.on("session_shutdown", () => {
    session = undefined;
    index = undefined;
  });
  pi.registerEntryRenderer?.<TeaTurnHeaderData>(TURN_HEADER_ENTRY_TYPE, (entry, _options, theme) => {
    const parsed = parseTurnHeaderData(entry.data);
    const visible = () => entry.data === getPending() || !entry.id || isPaired(entry.id);
    if (!parsed || (session && !visible())) return undefined;
    return {
      render: (width: number) => visible() ? formatTurnHeaderLines(parsed.text, width, theme as unknown as PromptUiTheme) : [],
      invalidate() {},
    };
  });
  return isPaired;
}

export function registerTurnHeaders(pi: ExtensionAPI, transformThinking: MarkdownTransformer): void {
  let pending: TeaTurnHeaderData | undefined;
  const isPaired = registerHeaderHistory(pi, () => pending);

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
    pending = undefined;
    bindMarkdown();
  });
  pi.on("before_agent_start", (event, ctx) => {
    pending = undefined;
    const prompt = "prompt" in event ? event.prompt : "";
    const trimmed = prompt.trim();
    if (!isInteractiveTuiMode(ctx) || !trimmed || trimmed.startsWith("<skill ")) return bindMarkdown();
    const header = { text: prompt };
    pending = header;
    pi.appendEntry(TURN_HEADER_ENTRY_TYPE, header);
    bindMarkdown((markdown) => matchesHeader(markdown, header));
  });
  pi.on("message_start", ({ message }) => {
    if (!pending || message.role !== "user") return;
    const paired = matchesHeader(message.content, pending);
    bindMarkdown(() => paired);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "user" || !pending) return;
    pending = undefined;
    bindMarkdown();
  });
}
