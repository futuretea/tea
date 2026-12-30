import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EffectsDisplayMode } from "../../../core/config-schema.js";
import { DEFAULT_EFFECTS_MODE, TUI_EFFECTS_CHANGED_EVENT } from "../../../core/config/display-config.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { makeLinesComponent } from "../../../core/tui/action-hint.js";
import {
  type TranslateBarState,
  getTranslateBarNextDelayMs,
  renderTranslateBarLines,
} from "../../../core/tui/translate/bar-render.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export const TRANSLATE_WIDGET_KEY = "tea-translate-bar";
const NOTICE_AUTOCLEAR_MS = 4_500;

export interface TranslateWidgetUiLike {
  getEditorText?: () => string;
  setEditorText?: (text: string) => void;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  onTerminalInput?: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => () => void;
  setWidget?: (
    key: string,
    content:
      | ((
          tui: { requestRender?: () => void },
          theme: FooterThemeAdapter,
        ) => ReturnType<typeof makeLinesComponent> & { dispose?: () => void })
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

export function formatPrimaryTranslateKeyLabel(keys: readonly string[], fallback: string): string {
  if (keys.length === 0) return fallback;
  return keys[0]!
    .replace(/\bctrl\b/gi, "Ctrl")
    .replace(/\balt\b/gi, "Alt")
    .replace(/\bshift\b/gi, "Shift")
    .replace(/\bf(\d+)\b/gi, "F$1");
}

export function subscribeTranslateEffectsEvent(
  pi: ExtensionAPI,
  onChange: (mode: EffectsDisplayMode) => void,
): () => void {
  const bus = (pi as unknown as {
    events?: { on?: (ev: string, fn: (payload: unknown) => void) => (() => void) | void };
  }).events;
  if (!bus || typeof bus.on !== "function") return () => {};
  const unsub = bus.on(TUI_EFFECTS_CHANGED_EVENT, (payload: unknown) => {
    const rec = payload as { mode?: unknown } | undefined;
    if (rec?.mode === "off" || rec?.mode === "subtle" || rec?.mode === "power") {
      onChange(rec.mode);
    }
  });
  return typeof unsub === "function" ? unsub : () => {};
}

export class TranslateBarHost {
  private readonly now: () => number;
  private state: TranslateBarState = { kind: "idle" };
  private effectsMode: EffectsDisplayMode = DEFAULT_EFFECTS_MODE;
  private mounted = false;
  private requestRender: (() => void) | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private animTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  getState(): TranslateBarState {
    return this.state;
  }

  setEffectsMode(mode: EffectsDisplayMode): void {
    if (this.effectsMode === mode) return;
    this.effectsMode = mode;
    this.syncAnimationTimer();
    this.requestRender?.();
  }

  clearNoticeTimer(): void {
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
  }

  clearAnimationTimer(): void {
    if (this.animTimer !== null) {
      clearTimeout(this.animTimer);
      this.animTimer = null;
    }
  }

  clearAllTimers(): void {
    this.clearNoticeTimer();
    this.clearAnimationTimer();
  }

  private syncAnimationTimer(): void {
    this.clearAnimationTimer();
    if (!this.mounted) return;
    const delay = getTranslateBarNextDelayMs(this.state, this.effectsMode);
    if (delay === null) return;
    this.animTimer = setTimeout(() => {
      this.animTimer = null;
      if (!this.mounted) return;
      this.requestRender?.();
      this.syncAnimationTimer();
    }, delay);
    this.animTimer.unref?.();
  }

  setState(ctx: ExtensionContext | null, next: TranslateBarState): void {
    this.state = next;
    if (next.kind !== "notice") this.clearNoticeTimer();
    if (!ctx || !isInteractiveTuiMode(ctx)) {
      this.clearAnimationTimer();
      return;
    }
    const ui = ctx.ui as TranslateWidgetUiLike | undefined;
    if (typeof ui?.setWidget !== "function") {
      this.clearAnimationTimer();
      return;
    }
    if (next.kind === "idle") {
      this.clearAnimationTimer();
      if (this.mounted) {
        this.mounted = false;
        this.requestRender = null;
        ui.setWidget(TRANSLATE_WIDGET_KEY, undefined);
      }
      return;
    }
    if (!this.mounted) {
      this.mounted = true;
      ui.setWidget(
        TRANSLATE_WIDGET_KEY,
        (tui, theme) => {
          const req = () => { tui?.requestRender?.(); };
          this.requestRender = req;
          const comp = makeLinesComponent((w) =>
            renderTranslateBarLines(this.state, w, theme, {
              effectsMode: this.effectsMode,
              nowMs: this.now(),
            }),
          );
          return {
            ...comp,
            dispose: () => {
              if (this.requestRender === req) {
                this.requestRender = null;
                this.mounted = false;
                this.clearAnimationTimer();
              }
            },
          };
        },
        { placement: "aboveEditor" },
      );
    }
    this.syncAnimationTimer();
    this.requestRender?.();
  }

  showTimedNotice(
    ctx: ExtensionContext,
    level: "info" | "warning" | "error",
    message: string,
    isCurrent: () => boolean,
    getActiveCtx: () => ExtensionContext | null,
  ): void {
    this.setState(ctx, { kind: "notice", level, message: sanitizeTerminalInlineText(message) });
    this.clearNoticeTimer();
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      if (isCurrent() && this.state.kind === "notice") {
        this.setState(getActiveCtx(), { kind: "idle" });
      }
    }, NOTICE_AUTOCLEAR_MS);
    this.noticeTimer.unref?.();
  }
}
