import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, type KeyId, Markdown, type MarkdownTheme, matchesKey, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { BtwThreadMode } from "../../core/btw/side-session.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../core/guard/terminal-sanitize.js";
import { alignRowWithDroppableHint } from "../../core/tui/row-layout.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  formatActionHintItems,
  renderDockHairline,
} from "../../core/tui/action-hint.js";
import { resolveTypingPromptStyle } from "../../core/tui/terminal-ux.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import { renderUserBannerLines } from "../../core/tui/tool-codeblock-render.js";
import type { TeaTurnTimingData } from "../../core/tui/turn-telemetry.js";
import { formatGhostPlaceholderLine } from "../tui/prompt-suggestion-controller.js";
import type { ComposerEffectsHost } from "../tui/terminal-ux/composer-effects-host.js";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

export function sanitizeBtwMultilineText(text: string): string {
  return sanitizeTerminalMultilineText(text);
}

export interface BtwOverlayTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  getFgAnsi?(color: string): string;
  readonly appearance?: string;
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
  ["ctrl+\\", "toggle_focus"],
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

export function renderMinimizedBtwDockLines(
  params: {
    readonly activeMode: BtwThreadMode;
    readonly busy: boolean;
    readonly turns: number;
    readonly hasDraft: boolean;
  },
  width: number,
  theme: BtwOverlayTheme,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const modeLabel =
    params.activeMode === "readonly" ? "BTW · read-only" : params.activeMode === "tangent" ? "BTW · tangent" : "BTW";
  const status = params.busy
    ? "working..."
    : params.turns > 0
      ? `${params.turns} ${params.turns === 1 ? "turn" : "turns"}`
      : params.hasDraft
        ? "draft"
        : "paused";
  const left = ` ${theme.fg("accent", "▸")} ${theme.bold(theme.fg("accent", modeLabel))}  ${theme.fg("dim", status)}`;
  const hint = theme.fg("dim", "Ctrl+\\ open · /btw clear ");
  return [alignRowWithDroppableHint(left, hint, safeWidth), renderDockHairline(safeWidth, theme)];
}

export function registerBtwToggleShortcuts(
  pi: ExtensionAPI,
  toggleDrawer: (ctx: ExtensionContext) => void,
): void {
  if (typeof pi.registerShortcut !== "function") return;
  pi.registerShortcut("ctrl+\\", {
    description: "Toggle BTW bottom console drawer",
    handler: toggleDrawer,
  });
  pi.registerShortcut("ctrl+`", {
    description: "Toggle BTW bottom console drawer (alias)",
    handler: toggleDrawer,
  });
  pi.registerShortcut("alt+/", {
    description: "Toggle BTW bottom console drawer (alias)",
    handler: toggleDrawer,
  });
}

export function matchSpecialKey(data: string): BtwSpecialKey | null {
  for (const [keyId, action] of KEY_BINDING_MAP) {
    if (matchesKey(data, keyId)) return action;
  }
  return null;
}

export function extractInsertableText(data: string, insideBracketedPaste = false): string | null {
  let raw = data;
  if (raw.startsWith(BRACKETED_PASTE_START)) {
    raw = raw.slice(BRACKETED_PASTE_START.length);
    if (raw.endsWith(BRACKETED_PASTE_END)) raw = raw.slice(0, -BRACKETED_PASTE_END.length);
  } else if (insideBracketedPaste) {
    raw = raw.replaceAll(BRACKETED_PASTE_START, "").replaceAll(BRACKETED_PASTE_END, "");
  } else if (raw.startsWith("\x1b")) {
    return null;
  }
  const normalized = sanitizeTerminalInlineText(raw, {
    newlineReplacement: " ",
    tabReplacement: "",
    collapseWhitespace: false,
    trim: false,
  });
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
  const lines = renderUserBannerLines(text.replace(/\t/g, "    "), width, theme, startedAt, { showLeadSpacer: true });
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

export type BtwHeaderHitValue = "toggle_focus" | "toggle_size" | "escape";

type DraftEditResult = { draft: string; cursorPos: number };

const DRAFT_EDIT_HANDLERS: Partial<Record<BtwSpecialKey, (draft: string, cursorPos: number) => DraftEditResult>> = {
  backspace: (draft, cursorPos) => {
    if (cursorPos <= 0) return { draft, cursorPos };
    const before = Array.from(draft.slice(0, cursorPos));
    const removed = before.pop() ?? "";
    return { draft: before.join("") + draft.slice(cursorPos), cursorPos: cursorPos - removed.length };
  },
  delete: (draft, cursorPos) => {
    if (cursorPos >= draft.length) return { draft, cursorPos };
    const next = Array.from(draft.slice(cursorPos))[0] ?? "";
    return { draft: draft.slice(0, cursorPos) + draft.slice(cursorPos + next.length), cursorPos };
  },
  delete_word: (draft, cursorPos) => {
    if (cursorPos <= 0) return { draft, cursorPos };
    const before = draft.slice(0, cursorPos).replace(/\S+\s*$/, "");
    return { draft: before + draft.slice(cursorPos), cursorPos: before.length };
  },
  home: (draft) => ({ draft, cursorPos: 0 }),
  end: (draft) => ({ draft, cursorPos: draft.length }),
  kill_line: (draft, cursorPos) => ({ draft: draft.slice(cursorPos), cursorPos: 0 }),
  kill_to_end: (draft, cursorPos) => ({ draft: draft.slice(0, cursorPos), cursorPos }),
  left: (draft, cursorPos) => {
    if (cursorPos <= 0) return { draft, cursorPos };
    const prev = Array.from(draft.slice(0, cursorPos)).pop() ?? "";
    return { draft, cursorPos: cursorPos - prev.length };
  },
  right: (draft, cursorPos) => {
    if (cursorPos >= draft.length) return { draft, cursorPos };
    const next = Array.from(draft.slice(cursorPos))[0] ?? "";
    return { draft, cursorPos: cursorPos + next.length };
  },
};

export function applyBtwDraftEditKey(
  draft: string,
  cursorPos: number,
  key: BtwSpecialKey,
): DraftEditResult | null {
  const handler = DRAFT_EDIT_HANDLERS[key];
  return handler ? handler(draft, cursorPos) : null;
}

function buildBtwHeaderHintCandidates(
  hasSuggestion: boolean,
  sizeLabel: "compact" | "tall",
  escLabel: "stop" | "close",
): ReadonlyArray<readonly (ActionHintItem & { readonly hit?: BtwHeaderHitValue })[]> {
  const toggleMain = { key: "Ctrl+\\", label: "main", hit: "toggle_focus" as const };
  const toggleSize = { key: "Shift+Tab", label: sizeLabel, hit: "toggle_size" as const };
  const escItem = { key: "Esc", label: escLabel, hit: "escape" as const };
  if (hasSuggestion) {
    return [
      [{ key: "Tab/→", label: "accept" }, toggleMain, toggleSize, escItem],
      [{ key: "Tab/→", label: "accept" }, toggleMain, escItem],
      [{ key: "Tab", label: "accept" }, toggleMain, escItem],
      [toggleMain, escItem],
      [escItem],
    ];
  }
  return [
    [toggleMain, toggleSize, escItem],
    [toggleMain, escItem],
    [escItem],
  ];
}

export function buildBtwInputBody(params: {
  readonly draft: string;
  readonly cursorPos: number;
  readonly outerWidth: number;
  readonly focused: boolean;
  readonly busy: boolean;
  readonly suggestion: string | null;
  readonly theme: BtwOverlayTheme;
}): { readonly body: string; readonly hasGhostOverlay: boolean } {
  const { draft, cursorPos, outerWidth, focused, busy, suggestion, theme } = params;
  if (suggestion) {
    return {
      body: formatGhostPlaceholderLine(suggestion, Math.max(1, outerWidth - 3), 0, focused, theme),
      hasGhostOverlay: true,
    };
  }
  if (!draft && !focused) {
    const hint = busy ? "Working... (Esc to stop)" : "Type a side question...";
    return { body: theme.fg("dim", hint), hasGhostOverlay: true };
  }
  const budget = Math.max(1, outerWidth - 4);
  const { before, after } = sliceDraftAroundCursor(draft, cursorPos, budget);
  if (!focused) return { body: `${before}${after}`, hasGhostOverlay: false };
  const firstAfter = Array.from(after)[0];
  const highlighted = firstAfter ? `\x1b[7m${firstAfter}\x1b[0m${after.slice(firstAfter.length)}` : "\x1b[7m \x1b[0m";
  return { body: `${before}${CURSOR_MARKER}${highlighted}`, hasGhostOverlay: false };
}

export function frameBtwRow(content: string, innerWidth: number): string {
  const clipped = truncateAnsiToWidth(content, innerWidth);
  const pad = " ".repeat(Math.max(0, innerWidth - measureVisibleWidth(clipped)));
  return `${clipped}${pad}`;
}

export function renderBtwComposerRows(params: {
  readonly effectsHost: ComposerEffectsHost;
  readonly draft: string;
  readonly cursorPos: number;
  readonly outerWidth: number;
  readonly terminalRows: number | undefined;
  readonly includeBorders: boolean;
  readonly focused: boolean;
  readonly busy: boolean;
  readonly suggestion: string | null;
  readonly nowMs: number;
  readonly theme: BtwOverlayTheme;
}): { readonly topBorder: string; readonly skyRow: string | null; readonly input: string; readonly bottomBorder: string } {
  const { effectsHost, outerWidth, terminalRows, includeBorders, focused, nowMs, theme } = params;
  const promptSnapshot = effectsHost.resolvePromptSnapshot(focused, nowMs);
  const { body, hasGhostOverlay } = buildBtwInputBody(params);
  const inset = includeBorders && outerWidth >= 6 ? 1 : 0;
  const borderPlain = !includeBorders ? "" : inset > 0 ? `╶${"─".repeat(outerWidth - 4)}╴` : "─".repeat(outerWidth);
  const baseRule = !includeBorders
    ? ""
    : inset > 0
      ? ` ${theme.fg("borderMuted", borderPlain)} `
      : theme.fg("borderMuted", borderPlain);
  const decorated = effectsHost.decorateRender({
    lines: [baseRule, body, baseRule],
    bottomIdx: 2,
    width: outerWidth,
    terminalRows,
    gutterWidth: 3,
    topBorderPlain: borderPlain,
    topBorderInset: inset,
    bottomBorderPlain: borderPlain,
    bottomBorderInset: inset,
    baseBorderColor: "borderMuted",
    hasGhostOverlay,
    nowMs,
    theme,
    subtleSnapshot: promptSnapshot,
  });
  const style = resolveTypingPromptStyle({ baseColor: "dim", focused, snapshot: promptSnapshot });
  const glyph = theme.fg(style.color, ">");
  const prefix = ` ${style.bold ? theme.bold(glyph) : glyph} `;
  return {
    topBorder: frameBtwRow(decorated.lines[0] ?? baseRule, outerWidth),
    skyRow: includeBorders && decorated.skyRow !== null ? frameBtwRow(decorated.skyRow, outerWidth) : null,
    input: frameBtwRow(`${prefix}${decorated.lines[1] ?? body}`, outerWidth),
    bottomBorder: frameBtwRow(decorated.lines[2] ?? baseRule, outerWidth),
  };
}

export function renderBtwHeaderRow(params: {
  readonly mode: BtwThreadMode;
  readonly width: number;
  readonly scrollTag: string;
  readonly headerRow: number;
  readonly metaLabel: string;
  readonly busy: boolean;
  readonly expanded: boolean;
  readonly hasSuggestion: boolean;
  readonly theme: BtwOverlayTheme;
}): { readonly line: string; readonly hits: MouseHitBox<BtwHeaderHitValue>[] } {
  const { mode, width, scrollTag, headerRow, metaLabel, busy, expanded, hasSuggestion, theme } = params;
  const hits: MouseHitBox<BtwHeaderHitValue>[] = [];
  const title = ` ${theme.bold(theme.fg("accent", overlayTitle(mode)))}`;
  const escLabel = busy ? "stop" : "close";
  const sizeLabel = expanded ? "compact" : "tall";
  const budget = width - measureVisibleWidth(title) - 3;
  const candidates = buildBtwHeaderHintCandidates(hasSuggestion, sizeLabel, escLabel);
  const plainOf = (items: readonly ActionHintItem[]) =>
    items.map((it) => (it.label ? `${it.key} ${it.label}` : it.key)).join(" · ");
  const chosen =
    candidates.find((items) => measureVisibleWidth(`${plainOf(items)}${scrollTag}`) <= budget) ??
    candidates[candidates.length - 1]!;
  const actionPlain = `${plainOf(chosen)}${scrollTag} `;
  const actionStyled = `${formatActionHintItems(chosen, theme)}${scrollTag ? theme.fg("dim", scrollTag) : ""} `;
  const meta = sanitizeTerminalInlineText(metaLabel);
  const showMeta = meta && measureVisibleWidth(meta) + 2 + measureVisibleWidth(actionPlain) <= budget;
  const left = showMeta ? `${title}  ${theme.fg("dim", meta)}` : title;
  const leftW = measureVisibleWidth(left);
  const rightW = measureVisibleWidth(actionPlain);
  if (leftW + 2 + rightW <= width) {
    let cursorX = width - rightW;
    const sepW = measureVisibleWidth(" · ");
    for (let i = 0; i < chosen.length; i += 1) {
      if (i > 0) cursorX += sepW;
      const item = chosen[i]!;
      const w = measureVisibleWidth(item.label ? `${item.key} ${item.label}` : item.key);
      if (item.hit) hits.push({ row: headerRow, startX: cursorX, endX: cursorX + w, value: item.hit });
      cursorX += w;
    }
  }
  return { line: alignRowWithDroppableHint(left, actionStyled, width), hits };
}
