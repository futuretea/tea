import { type KeyId, Markdown, type MarkdownTheme, matchesKey, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { BtwThreadMode } from "../../core/btw/side-session.js";
import { measureVisibleWidth } from "../../core/tui-footer.js";
import { formatTurnHeaderLines } from "../prompt-editor-ext.js";
import type { TeaTurnTimingData } from "../working-status-ext.js";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const UNSAFE_BTW_CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const UNSAFE_BTW_MULTILINE_CTRL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export function sanitizeBtwMultilineText(text: string): string {
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(UNSAFE_BTW_MULTILINE_CTRL_RE, "");
}

export interface BtwOverlayTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export type BtwBlock =
  | { kind: "user"; text: string; startedAt?: number }
  | { kind: "thinking"; text: string; startedAt: number; endedAt?: number; streaming: boolean }
  | { kind: "tool"; toolCallId: string }
  | { kind: "assistant"; text: string; streaming: boolean }
  | { kind: "error"; text: string }
  | { kind: "timing"; data: TeaTurnTimingData };

export type BtwSpecialKey =
  | "toggle_focus"
  | "toggle_size"
  | "tab"
  | "escape"
  | "enter"
  | "backspace"
  | "delete"
  | "home"
  | "end"
  | "kill_line"
  | "kill_to_end"
  | "delete_word"
  | "left"
  | "right"
  | "up"
  | "down"
  | "page_up"
  | "page_down";

const KEY_BINDING_MAP: ReadonlyArray<readonly [KeyId, BtwSpecialKey]> = [
  ["ctrl+`", "toggle_focus"],
  ["alt+/", "toggle_focus"],
  ["shift+tab", "toggle_size"],
  ["tab", "tab"],
  ["alt+w", "toggle_size"],
  ["alt+shift+w", "toggle_size"],
  ["ctrl+c", "escape"],
  ["escape", "escape"],
  ["enter", "enter"],
  ["backspace", "backspace"],
  ["delete", "delete"],
  ["home", "home"],
  ["ctrl+a", "home"],
  ["end", "end"],
  ["ctrl+e", "end"],
  ["ctrl+u", "kill_line"],
  ["ctrl+k", "kill_to_end"],
  ["ctrl+w", "delete_word"],
  ["left", "left"],
  ["right", "right"],
  ["up", "up"],
  ["down", "down"],
  ["pageUp", "page_up"],
  ["pageDown", "page_down"],
];

export function matchSpecialKey(data: string): BtwSpecialKey | null {
  for (const [keyId, action] of KEY_BINDING_MAP) {
    if (matchesKey(data, keyId)) return action;
  }
  return null;
}

export function extractInsertableText(data: string): string | null {
  let raw = data;
  if (raw.startsWith(BRACKETED_PASTE_START)) {
    raw = raw.slice(BRACKETED_PASTE_START.length);
    if (raw.endsWith(BRACKETED_PASTE_END)) raw = raw.slice(0, -BRACKETED_PASTE_END.length);
  } else if (raw.startsWith("\x1b")) {
    return null;
  }
  const normalized = raw.replace(/\r\n|\r|\n/g, " ").replace(UNSAFE_BTW_CTRL_RE, "");
  return normalized.length > 0 ? normalized : null;
}

function buildOverlayMarkdownTheme(theme: BtwOverlayTheme): MarkdownTheme {
  return {
    heading: (t) => theme.bold(theme.fg("accent", t)),
    link: (t) => theme.fg("accent", t),
    linkUrl: (t) => theme.fg("dim", t),
    code: (t) => theme.fg("accent", t),
    codeBlock: (t) => theme.fg("muted", t),
    codeBlockBorder: (t) => theme.fg("borderMuted", t),
    quote: (t) => theme.fg("muted", t),
    quoteBorder: (t) => theme.fg("borderMuted", t),
    hr: (t) => theme.fg("borderMuted", t),
    listBullet: (t) => theme.fg("accent", t),
    bold: (t) => theme.bold(t),
    italic: (t) => t,
    strikethrough: (t) => theme.fg("dim", t),
    underline: (t) => t,
  };
}

export function renderMarkdownLines(text: string, width: number, theme: BtwOverlayTheme, streaming: boolean): string[] {
  const safeWidth = Math.max(4, width - (streaming ? 1 : 0));
  const cleanText = sanitizeBtwMultilineText(text);
  const md = new Markdown(cleanText, 1, 0, buildOverlayMarkdownTheme(theme), {
    color: (t) => theme.fg("text", t),
  });
  const out = [...md.render(safeWidth)];
  while (out.length > 0 && out[out.length - 1]?.trim() === "") out.pop();
  if (streaming) {
    const cursor = theme.fg("accent", "▍");
    let targetIdx = out.length - 1;
    while (targetIdx > 0 && /^`{3,}\s*$/.test(stripTerminalSequences(out[targetIdx] ?? "").trim())) {
      targetIdx -= 1;
    }
    if (targetIdx < 0) out.push(` ${cursor}`);
    else out[targetIdx] = `${(out[targetIdx] ?? "").trimEnd()}${cursor}`;
  }
  return out;
}

export function renderUserLines(
  text: string,
  width: number,
  theme: BtwOverlayTheme,
  _showDivider: boolean,
  startedAt?: number,
): string[] {
  const lines = formatTurnHeaderLines(text.replace(/\t/g, "    "), width, theme, startedAt);
  return lines.slice(1);
}

export function sliceDraftAroundCursor(draft: string, cursorPos: number, budget: number): { before: string; after: string } {
  const beforeChars = Array.from(draft.slice(0, cursorPos));
  const afterChars = Array.from(draft.slice(cursorPos));
  const maxBefore = Math.max(0, budget - 1);
  let beforeWidth = 0;
  let start = beforeChars.length;
  while (start > 0) {
    const w = measureVisibleWidth(beforeChars[start - 1] ?? "");
    if (beforeWidth + w > maxBefore) break;
    beforeWidth += w;
    start -= 1;
  }
  const visibleBefore = beforeChars.slice(start).join("");
  const remaining = Math.max(0, budget - beforeWidth);
  let afterWidth = 0;
  let end = 0;
  while (end < afterChars.length) {
    const w = measureVisibleWidth(afterChars[end] ?? "");
    if (afterWidth + w > remaining) break;
    afterWidth += w;
    end += 1;
  }
  return { before: visibleBefore, after: afterChars.slice(0, end).join("") };
}

const COMPACT_BTW_KINDS = new Set<BtwBlock["kind"]>(["thinking", "tool", "error"]);

export function needsBtwBlankSeparator(prevKind: BtwBlock["kind"] | null, nextKind: BtwBlock["kind"]): boolean {
  if (prevKind === null) return false;
  if (COMPACT_BTW_KINDS.has(prevKind) && (COMPACT_BTW_KINDS.has(nextKind) || nextKind === "timing")) {
    return false;
  }
  return true;
}

export function overlayTitle(mode: BtwThreadMode): string {
  if (mode === "readonly") return "BTW · read-only";
  if (mode === "tangent") return "BTW · tangent";
  return "BTW";
}
