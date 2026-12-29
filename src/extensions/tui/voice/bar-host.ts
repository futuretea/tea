import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { type ActionHintTheme, makeLinesComponent } from "../../../core/tui/action-hint.js";
import { type VoiceBarState, renderVoiceBarLines } from "../../../core/tui/voice/bar-render.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export const VOICE_WIDGET_KEY = "tea-voice-bar";
const NOTICE_AUTOCLEAR_MS = 4_500;
const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

export interface WidgetUiLike {
  getEditorText?: () => string;
  setEditorText?: (text: string) => void;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  onTerminalInput?: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => () => void;
  setWidget?: (
    key: string,
    content: ((tui: { requestRender?: () => void }, theme: ActionHintTheme) => ReturnType<typeof makeLinesComponent> & { dispose?: () => void }) | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => void;
}

export function mergeDraftWithVoice(baseDraft: string, segment: string): string {
  const cleanSeg = segment.trim();
  if (!cleanSeg) return baseDraft;
  if (!baseDraft.trim()) return cleanSeg;
  if (/[\s\n]$/u.test(baseDraft)) return `${baseDraft}${cleanSeg}`;
  const lastChar = baseDraft.slice(-1);
  const firstChar = cleanSeg.slice(0, 1);
  const needsSpace = !CJK_CHAR_RE.test(lastChar) && !CJK_CHAR_RE.test(firstChar);
  return needsSpace ? `${baseDraft} ${cleanSeg}` : `${baseDraft}${cleanSeg}`;
}

export function formatPrimaryToggleKeyLabel(keys: readonly string[]): string {
  if (keys.length === 0) return "/polish raw";
  return keys[0]!.replace(/\bctrl\b/gi, "Ctrl").replace(/\balt\b/gi, "Alt").replace(/\bf(\d+)\b/gi, "F$1");
}

export function matchesAnyShortcut(data: string, keys: readonly string[]): boolean {
  for (const key of keys) {
    try {
      if (matchesKey(data, key as Parameters<typeof matchesKey>[1])) return true;
    } catch (err) {
      void err;
    }
  }
  return false;
}

export function isStopPolishKey(data: string, recordShortcuts: readonly string[]): boolean {
  return (
    matchesKey(data, "enter") ||
    data === "\r" ||
    data === "\n" ||
    matchesKey(data, "space") ||
    data === " " ||
    matchesAnyShortcut(data, recordShortcuts)
  );
}

export class VoiceBarHost {
  private state: VoiceBarState = { kind: "idle" };
  private mounted = false;
  private requestRender: (() => void) | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  getState(): VoiceBarState {
    return this.state;
  }

  clearNoticeTimer(): void {
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
  }

  setState(ctx: ExtensionContext | null, next: VoiceBarState): void {
    this.state = next;
    if (next.kind !== "notice") this.clearNoticeTimer();
    if (!ctx || !isInteractiveTuiMode(ctx)) return;
    const ui = ctx.ui as WidgetUiLike | undefined;
    if (typeof ui?.setWidget !== "function") return;
    if (next.kind === "idle") {
      if (this.mounted) {
        this.mounted = false;
        this.requestRender = null;
        ui.setWidget(VOICE_WIDGET_KEY, undefined);
      }
      return;
    }
    if (!this.mounted) {
      this.mounted = true;
      ui.setWidget(
        VOICE_WIDGET_KEY,
        (tui, theme) => {
          const req = () => { tui?.requestRender?.(); };
          this.requestRender = req;
          const comp = makeLinesComponent((w) => renderVoiceBarLines(this.state, w, theme));
          return {
            ...comp,
            dispose: () => {
              if (this.requestRender === req) {
                this.requestRender = null;
                this.mounted = false;
              }
            },
          };
        },
        { placement: "aboveEditor" },
      );
    }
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
