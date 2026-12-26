import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ActionHintItem, type ActionHintTheme, formatActionHintItems } from "../../core/tui/action-hint.js";
import { alignRow } from "../../core/tui/row-layout.js";
import { resolveSlashCommandSyntaxHint } from "../../core/tui/terminal-ux.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import { extractSkillMentionNames } from "../session/skill-invocation.js";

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
  readonly tipIndex?: number;
  readonly commandSyntax?: string;
}

export function classifyComposerIntent(draft: string): ComposerIntent {
  const trimmed = draft.trimStart();
  if (!trimmed) return "empty";
  if (trimmed.startsWith("!")) return "bash";
  if (trimmed.startsWith("/skill:")) return "skill";
  if (trimmed.startsWith("/")) return "command";
  if (trimmed.includes("/skill:") && extractSkillMentionNames(trimmed).length > 0) return "skill";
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

export function formatComposerHintLines(
  state: ComposerHintState,
  width: number,
  theme: ActionHintTheme,
): string[] {
  if (state.isWorking || state.isPromptActive) return [];
  if (state.intent === "empty" || state.intent === "prompt") return [];
  const safeWidth = Math.max(1, Math.floor(width));
  const chrome = resolveComposerChrome(state.intent);
  const mode = ` ${theme.bold(theme.fg(chrome.modeColor, chrome.modeLabel))}`;
  const primary = formatActionHintItems(chrome.hints.slice(0, 1), theme);
  const innerWidth = safeWidth - 1;
  const syntax = state.intent === "command" ? state.commandSyntax : undefined;
  const withSyntax = syntax ? `${mode}${theme.fg("dim", " · ")}${theme.fg("muted", syntax)}` : mode;
  const left = measureVisibleWidth(withSyntax) + 2 + measureVisibleWidth(primary) <= innerWidth ? withSyntax : mode;
  const space = innerWidth - measureVisibleWidth(left) - 2;
  if (space < measureVisibleWidth(primary)) return [truncateAnsiToWidth(left, safeWidth)];
  const full = formatActionHintItems(chrome.hints, theme);
  const right = measureVisibleWidth(full) <= space ? full : primary;
  return [`${alignRow(left, right, innerWidth)} `];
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
  private commandSyntax: string | undefined = undefined;
  private isWorking = false;
  private isPromptActive = false;
  private requestRender: (() => void) | null = null;

  getSnapshot(): ComposerHintState {
    return {
      intent: this.intent,
      isWorking: this.isWorking,
      isPromptActive: this.isPromptActive,
      ...(this.commandSyntax ? { commandSyntax: this.commandSyntax } : {}),
    };
  }

  onDraftChange(text: string): void {
    const nextIntent = classifyComposerIntent(text);
    const nextSyntax = nextIntent === "command" ? resolveSlashCommandSyntaxHint(text) : undefined;
    if (nextIntent === this.intent && nextSyntax === this.commandSyntax) return;
    this.intent = nextIntent;
    this.commandSyntax = nextSyntax;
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

  mount(ctx: ExtensionContext): void {
    this.isWorking = false;
    this.isPromptActive = false;
    if (!isInteractiveTuiMode(ctx)) return;
    const ui: WidgetUiLike = ctx.ui;
    if (typeof ui.setWidget !== "function") return;
    ui.setWidget(
      COMPOSER_HINT_WIDGET_KEY,
      (tui, theme) => {
        this.requestRender = () => tui.requestRender();
        return {
          render: (width: number) => formatComposerHintLines(this.getSnapshot(), width, theme),
          invalidate() {},
          dispose: () => {
            this.requestRender = null;
          },
        };
      },
      { placement: "aboveEditor" },
    );
  }

  dispose(ctx?: ExtensionContext): void {
    this.requestRender = null;
    this.isWorking = false;
    this.isPromptActive = false;
    this.intent = "empty";
    this.commandSyntax = undefined;
    if (!ctx || !isInteractiveTuiMode(ctx)) return;
    const ui: WidgetUiLike = ctx.ui;
    ui.setWidget?.(COMPOSER_HINT_WIDGET_KEY, undefined);
  }
}
