import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ActionHintItem, type ActionHintTheme, formatActionHintItems } from "../../core/tui/action-hint.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui-footer.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

export const COMPOSER_HINT_WIDGET_KEY = "tea-composer-hint";

export type ComposerIntent = "empty" | "prompt" | "bash" | "command" | "skill";

export interface ComposerChromeStyle {
  readonly borderColor: "borderMuted" | "warning" | "accent";
  readonly gutterColor: "dim" | "warning" | "accent";
  readonly modeLabel: string;
  readonly modeColor: "accent" | "warning";
  readonly hints: readonly ActionHintItem[];
}

export interface ComposerHintState {
  readonly intent: ComposerIntent;
  readonly isWorking: boolean;
  readonly isPromptActive?: boolean;
  readonly tipIndex: number;
  readonly hasSuggestion?: boolean;
}

export const COMPOSER_TIP_ROTATE_MS = 30_000;

export const COMPOSER_IDLE_TIPS: readonly string[] = [
  "Tip: /btw asks a quick side question without leaving this turn",
  "Tip: /tools toggles compact bullet timeline or verbose previews",
  "Tip: /footer detailed shows token usage, cache hit rate, and cost",
  "Tip: /readonly enables read-only guardrail mode for safe exploration",
  "Tip: /subagent runs isolated role-capable subagents",
  "Tip: /wf opens the workflow dashboard to run, create, or track TWL workflows",
  "Tip: /plan drafts a structured plan before editing files",
  "Tip: /theme switches between tea-dark and tea-light",
];

export function classifyComposerIntent(draft: string): ComposerIntent {
  const trimmed = draft.trimStart();
  if (!trimmed) return "empty";
  if (trimmed.startsWith("!")) return "bash";
  if (trimmed.startsWith("/skill:")) return "skill";
  if (trimmed.startsWith("/")) return "command";
  return "prompt";
}

export function resolveComposerChrome(intent: ComposerIntent): ComposerChromeStyle {
  if (intent === "bash") {
    return {
      borderColor: "warning",
      gutterColor: "warning",
      modeLabel: "Shell",
      modeColor: "warning",
      hints: [
        { key: "Enter", label: "run" },
        { key: "!!", label: "no context" },
      ],
    };
  }
  if (intent === "skill") {
    return {
      borderColor: "accent",
      gutterColor: "accent",
      modeLabel: "Skill",
      modeColor: "accent",
      hints: [
        { key: "Enter", label: "invoke" },
        { key: "Tab", label: "complete" },
      ],
    };
  }
  if (intent === "command") {
    return {
      borderColor: "accent",
      gutterColor: "accent",
      modeLabel: "Command",
      modeColor: "accent",
      hints: [
        { key: "Enter", label: "run" },
        { key: "Tab", label: "complete" },
      ],
    };
  }
  return {
    borderColor: "borderMuted",
    gutterColor: "dim",
    modeLabel: "Message",
    modeColor: "accent",
    hints: [
      { key: "Enter", label: "send" },
      { key: "Shift+Enter", label: "newline" },
    ],
  };
}

function formatSuggestionHintLine(safeWidth: number, theme: ActionHintTheme): string {
  const sep = theme.fg("dim", " · ");
  const accept = formatActionHintItems([{ key: "Tab", label: "accept" }], theme);
  const full = ` ${theme.bold(theme.fg("accent", "Suggested next message"))}${sep}${accept}`;
  if (measureVisibleWidth(full) <= safeWidth) return full;
  const compact = ` ${theme.bold(theme.fg("accent", "Suggestion"))}${sep}${accept}`;
  if (measureVisibleWidth(compact) <= safeWidth) return compact;
  return truncateAnsiToWidth(` ${accept}`, safeWidth);
}

export function formatComposerHintLines(
  state: ComposerHintState,
  width: number,
  theme: ActionHintTheme,
): string[] {
  if (state.isWorking || state.isPromptActive) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  if (state.intent === "empty" && state.hasSuggestion) {
    return [formatSuggestionHintLine(safeWidth, theme)];
  }
  const chrome = resolveComposerChrome(state.intent);
  const sep = theme.fg("dim", " · ");
  const modeText = theme.bold(theme.fg(chrome.modeColor, chrome.modeLabel));
  const hintsFull = formatActionHintItems(chrome.hints, theme);
  const fullLeft = ` ${modeText}${sep}${hintsFull}`;

  const compactLeft =
    chrome.hints[0] !== undefined
      ? ` ${modeText}${sep}${formatActionHintItems([chrome.hints[0]], theme)}`
      : ` ${modeText}`;
  const left = measureVisibleWidth(fullLeft) <= safeWidth ? fullLeft : compactLeft;

  if (state.intent !== "empty") {
    return [truncateAnsiToWidth(left, safeWidth)];
  }

  const tipRaw = COMPOSER_IDLE_TIPS[Math.abs(state.tipIndex) % COMPOSER_IDLE_TIPS.length] ?? "";
  if (!tipRaw) return [truncateAnsiToWidth(left, safeWidth)];
  const right = `${theme.fg("dim", tipRaw)} `;
  const leftW = measureVisibleWidth(left);
  const rightW = measureVisibleWidth(right);
  if (leftW + rightW + 4 <= safeWidth) {
    return [`${left}${" ".repeat(safeWidth - leftW - rightW)}${right}`];
  }
  return [truncateAnsiToWidth(left, safeWidth)];
}

interface WidgetUiLike {
  setWidget?: (
    key: string,
    content: ((tui: { requestRender(): void }, theme: ActionHintTheme) => { render(width: number): string[]; invalidate(): void; dispose?(): void }) | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

export class ComposerHintController {
  private intent: ComposerIntent = "empty";
  private isDraftStrictlyEmpty = true;
  private isWorking = false;
  private isPromptActive = false;
  private hasSuggestion = false;
  private tipIndex = 0;
  private tipTimer: ReturnType<typeof setInterval> | null = null;
  private requestRender: (() => void) | null = null;

  getSnapshot(): ComposerHintState {
    return {
      intent: this.intent,
      isWorking: this.isWorking,
      isPromptActive: this.isPromptActive,
      tipIndex: this.tipIndex,
      hasSuggestion: this.hasSuggestion && this.isDraftStrictlyEmpty,
    };
  }

  onDraftChange(text: string): void {
    const next = classifyComposerIntent(text);
    const nextStrictlyEmpty = text.length === 0;
    if (next === this.intent && nextStrictlyEmpty === this.isDraftStrictlyEmpty) return;
    this.intent = next;
    this.isDraftStrictlyEmpty = nextStrictlyEmpty;
    this.requestRender?.();
  }

  setWorking(working: boolean): void {
    if (this.isWorking === working) return;
    this.isWorking = working;
    this.requestRender?.();
  }

  setPromptActive(active: boolean): void {
    if (this.isPromptActive === active) return;
    this.isPromptActive = active;
    this.requestRender?.();
  }

  setHasSuggestion(hasSuggestion: boolean): void {
    if (this.hasSuggestion === hasSuggestion) return;
    this.hasSuggestion = hasSuggestion;
    this.requestRender?.();
  }

  private stopTimer(): void {
    if (this.tipTimer !== null) {
      clearInterval(this.tipTimer);
      this.tipTimer = null;
    }
  }

  private ensureTimer(): void {
    if (this.tipTimer !== null) return;
    this.tipTimer = setInterval(() => {
      if (this.isWorking || this.isPromptActive || this.intent !== "empty" || this.hasSuggestion) return;
      this.tipIndex = (this.tipIndex + 1) % COMPOSER_IDLE_TIPS.length;
      this.requestRender?.();
    }, COMPOSER_TIP_ROTATE_MS);
    this.tipTimer.unref?.();
  }

  mount(ctx: ExtensionContext): void {
    this.isWorking = false;
    this.isPromptActive = false;
    if (!isInteractiveTuiMode(ctx)) return;
    const ui = ctx.ui as unknown as WidgetUiLike;
    if (typeof ui.setWidget !== "function") return;
    ui.setWidget(
      COMPOSER_HINT_WIDGET_KEY,
      (tui, theme) => {
        this.requestRender = () => tui.requestRender();
        this.ensureTimer();
        return {
          render: (width: number) => formatComposerHintLines(this.getSnapshot(), width, theme),
          invalidate() {},
          dispose: () => {
            this.stopTimer();
            this.requestRender = null;
          },
        };
      },
      { placement: "aboveEditor" },
    );
  }

  dispose(ctx?: ExtensionContext): void {
    this.stopTimer();
    this.requestRender = null;
    this.isWorking = false;
    this.isPromptActive = false;
    this.hasSuggestion = false;
    this.isDraftStrictlyEmpty = true;
    this.intent = "empty";
    if (!ctx || !isInteractiveTuiMode(ctx)) return;
    const ui = ctx.ui as unknown as WidgetUiLike;
    ui.setWidget?.(COMPOSER_HINT_WIDGET_KEY, undefined);
  }
}
