import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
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

function wrapPlainLineToWidth(line: string, maxWidth: number): string[] {
  if (maxWidth <= 1 || !line || measureVisibleWidth(line) <= maxWidth) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest.length > 0 && measureVisibleWidth(rest) > maxWidth) {
    let acc = 0;
    let fitIdx = 0;
    let breakIdx = -1;
    for (let i = 0; i < rest.length; ) {
      const cp = rest.codePointAt(i);
      if (cp === undefined) break;
      const step = cp > 0xffff ? 2 : 1;
      const ch = rest.slice(i, i + step);
      const w = measureVisibleWidth(ch);
      if (acc + w > maxWidth) break;
      acc += w;
      i += step;
      fitIdx = i;
      if (ch === " " || ch === "\t") breakIdx = i;
    }
    const splitAt = breakIdx > 0 ? breakIdx : Math.max(1, fitIdx);
    out.push(rest.slice(0, splitAt).trimEnd());
    rest = rest.slice(splitAt).replace(/^[ \t]+/, "");
  }
  if (rest.length > 0 || out.length === 0) out.push(rest);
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

function extractUserEntryText(entry: unknown): string {
  const msg = (entry as { message?: { role?: unknown; content?: unknown } } | undefined)?.message;
  if (msg?.role !== "user") return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b): b is { type: string; text?: unknown } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"))
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("\n");
}

function matchesHeaderText(candidate: string, headerText: string): boolean {
  const normCandidate = candidate.trim();
  const normHeader = headerText.trim();
  if (!normHeader) return false;
  return normCandidate === normHeader || normCandidate.startsWith(`${normHeader}\n\n`);
}

function collectSuppressedUserEntryIds(ctx: ExtensionContext): Set<string> {
  const ids = new Set<string>();
  try {
    const entries = ctx.sessionManager.getEntries() as ReadonlyArray<{
      id?: string;
      type?: string;
      customType?: string;
      data?: unknown;
      message?: { role?: string; content?: unknown };
    }>;
    let pendingHeaderText: string | null = null;
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === TURN_HEADER_ENTRY_TYPE) {
        pendingHeaderText = parseTurnHeaderData(entry.data)?.text ?? null;
        continue;
      }
      if (entry.type === "message") {
        if (entry.message?.role === "user" && pendingHeaderText !== null) {
          const text = extractUserEntryText(entry);
          if (entry.id && matchesHeaderText(text, pendingHeaderText)) {
            ids.add(entry.id);
          }
          pendingHeaderText = null;
        } else if (entry.message?.role && entry.message.role !== "system") {
          pendingHeaderText = null;
        }
      }
    }
  } catch {
    return ids;
  }
  return ids;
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
  if (!ctx.hasUI) return;
  const ui = ctx.ui as unknown as UiWithEditor;
  if (typeof ui.setEditorComponent !== "function") return;
  if (typeof ui.getEditorComponent === "function" && ui.getEditorComponent() !== undefined) return;
  ui.setEditorComponent((tui, editorTheme, keybindings) => new TeaPromptEditor(tui, editorTheme, keybindings, () => ui.theme));
}

function shouldSuppressUserMarkdown(
  markdown: string,
  messageId: string | undefined,
  suppressedEntryIds: ReadonlySet<string>,
  suppressedLiveTexts: ReadonlySet<string>,
): boolean {
  if (messageId) return suppressedEntryIds.has(messageId);
  for (const headerText of suppressedLiveTexts) {
    if (matchesHeaderText(markdown, headerText)) return true;
  }
  return false;
}

export function registerPromptEditorExtension(pi: ExtensionAPI): void {
  const suppressedEntryIds = new Set<string>();
  const suppressedLiveTexts = new Set<string>();

  pi.on("session_start", (_event, ctx) => {
    installPromptEditor(ctx);
    suppressedLiveTexts.clear();
    suppressedEntryIds.clear();
    for (const id of collectSuppressedUserEntryIds(ctx)) suppressedEntryIds.add(id);
  });

  pi.on("session_shutdown", () => {
    suppressedLiveTexts.clear();
    suppressedEntryIds.clear();
  });

  pi.on("before_agent_start", (event, ctx) => {
    const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
    const trimmed = prompt.trim();
    if (!ctx.hasUI || !trimmed || trimmed.startsWith("<skill ")) return undefined;
    pi.appendEntry<TeaTurnHeaderData>(TURN_HEADER_ENTRY_TYPE, { text: prompt });
    suppressedLiveTexts.add(trimmed);
    return undefined;
  });

  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer<TeaTurnHeaderData>(TURN_HEADER_ENTRY_TYPE, (entry, _options, theme) => {
      const parsed = parseTurnHeaderData(entry.data);
      if (!parsed) return undefined;
      return {
        render: (width: number) => formatTurnHeaderLines(parsed.text, width, theme as unknown as PromptUiTheme),
        invalidate() {},
      };
    });
  }

  if (typeof pi.registerMarkdownTransformer === "function") {
    pi.registerMarkdownTransformer(
      (markdown, context) => {
        if (context.messageType !== "user") return markdown;
        return shouldSuppressUserMarkdown(markdown, context.messageId, suppressedEntryIds, suppressedLiveTexts)
          ? ""
          : markdown;
      },
      { messageTypes: ["user"] },
    );
  }
}
