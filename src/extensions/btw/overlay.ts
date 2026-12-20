import { CURSOR_MARKER, type KeyId, Markdown, type MarkdownTheme, matchesKey, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { BtwExchange, BtwStreamEvent, BtwThreadMode } from "../../core/btw/side-session.js";
import { alignRowWithDroppableHint } from "../../core/subagent-render.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui-footer.js";
import { formatTurnHeaderLines, wrapPlainLineToWidth as wrapPlainLine } from "../prompt-editor-ext.js";
import {
  ToolTimelineGroupTracker,
  countDiffLineStats,
  extractToolTargetLabel,
  formatCompactThinkingLine,
  formatGroupedToolBulletLine,
} from "../tool-timeline-group.js";
import { type TeaTurnTimingData, formatTurnTimingLine } from "../working-status-ext.js";

const BLINK_INTERVAL_MS = 500;
const CHROME_ROWS = 5;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

export type BtwDrawerSize = "compact" | "expanded";

export interface BtwOverlayTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

type BtwBlock =
  | { kind: "user"; text: string }
  | { kind: "thinking"; text: string; startedAt: number; endedAt?: number; streaming: boolean }
  | { kind: "tool"; toolCallId: string }
  | { kind: "assistant"; text: string; streaming: boolean }
  | { kind: "error"; text: string }
  | { kind: "timing"; data: TeaTurnTimingData };

type BtwSpecialKey =
  | "toggle_focus"
  | "toggle_size"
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
  ["alt+w", "toggle_size"],
  ["alt+shift+w", "toggle_size"],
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

function matchSpecialKey(data: string): BtwSpecialKey | null {
  for (const [keyId, action] of KEY_BINDING_MAP) {
    if (matchesKey(data, keyId)) return action;
  }
  return null;
}

function extractInsertableText(data: string): string | null {
  let raw = data;
  if (raw.startsWith(BRACKETED_PASTE_START)) {
    raw = raw.slice(BRACKETED_PASTE_START.length);
    if (raw.endsWith(BRACKETED_PASTE_END)) raw = raw.slice(0, -BRACKETED_PASTE_END.length);
  } else if (raw.startsWith("\x1b")) {
    return null;
  }
  const normalized = raw.replace(/\r\n|\r|\n/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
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

function renderMarkdownLines(text: string, width: number, theme: BtwOverlayTheme, streaming: boolean): string[] {
  const safeWidth = Math.max(4, width - (streaming ? 1 : 0));
  const md = new Markdown(text, 1, 0, buildOverlayMarkdownTheme(theme), {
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

function renderUserLines(text: string, width: number, theme: BtwOverlayTheme, showDivider: boolean): string[] {
  const lines = formatTurnHeaderLines(text.replace(/\t/g, "    "), width, theme);
  return showDivider ? lines : lines.slice(1);
}

function sliceDraftAroundCursor(draft: string, cursorPos: number, budget: number): { before: string; after: string } {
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

function needsBtwBlankSeparator(prevKind: BtwBlock["kind"] | null, nextKind: BtwBlock["kind"]): boolean {
  if (prevKind === null) return false;
  if (COMPACT_BTW_KINDS.has(prevKind) && (COMPACT_BTW_KINDS.has(nextKind) || nextKind === "timing")) {
    return false;
  }
  return true;
}

function overlayTitle(mode: BtwThreadMode): string {
  if (mode === "readonly") return "BTW · read-only";
  if (mode === "tangent") return "BTW · tangent";
  return "BTW";
}

export interface BtwOverlayCallbacks {
  readonly onSubmit: (text: string) => void;
  readonly onAbortOrClose: () => void;
  readonly onUnfocus: () => void;
  readonly onToggleSize: () => void;
  readonly getSizeMode: () => BtwDrawerSize;
  readonly getMetaLabel: () => string;
  readonly isBusy: () => boolean;
}

export interface BtwOverlayTui {
  requestRender(): void;
  readonly terminal?: { readonly rows: number };
}

export class TeaBtwOverlay {
  focused = false;
  readonly capturesViewportInput = true;
  private readonly tui: BtwOverlayTui;
  private readonly theme: BtwOverlayTheme;
  private readonly cb: BtwOverlayCallbacks;
  private readonly blocks: BtwBlock[] = [];
  private readonly tracker = new ToolTimelineGroupTracker();
  private draft = "";
  private cursorPos = 0;
  private scrollOffset = 0;
  private followTail = true;
  private viewportHeight = 14;
  private blinkFilled = false;
  private blinkTimer: ReturnType<typeof setInterval> | null = null;
  private mounted = true;
  private mode: BtwThreadMode;

  constructor(
    tui: BtwOverlayTui,
    theme: BtwOverlayTheme,
    mode: BtwThreadMode,
    cb: BtwOverlayCallbacks,
    exchanges: readonly BtwExchange[] = [],
  ) {
    this.tui = tui;
    this.theme = theme;
    this.mode = mode;
    this.cb = cb;
    for (const { user, assistant } of exchanges) {
      this.blocks.push({ kind: "user", text: user }, { kind: "assistant", text: assistant, streaming: false });
    }
  }

  setMode(mode: BtwThreadMode): void { this.mode = mode; if (this.mounted) this.tui.requestRender(); }
  setMounted(mounted: boolean): void {
    this.mounted = mounted;
    if (!mounted) this.stopBlink();
    else this.syncBlink();
  }
  resumeBlink(): void { this.setMounted(true); }
  hasDraft(): boolean { return this.draft.trim().length > 0; }

  clearTranscript(): void {
    this.blocks.length = 0;
    this.tracker.reset();
    this.stopBlink();
    this.scrollOffset = 0;
    this.followTail = true;
    this.tui.requestRender();
  }

  private stopBlink(): void {
    if (this.blinkTimer !== null) {
      clearInterval(this.blinkTimer);
      this.blinkTimer = null;
    }
    this.blinkFilled = false;
  }

  private syncBlink(): void {
    if (!this.mounted || !this.tracker.hasPartialNodes()) { this.stopBlink(); return; }
    if (this.blinkTimer !== null) return;
    this.blinkTimer = setInterval(() => {
      if (!this.mounted || !this.tracker.hasPartialNodes()) { this.stopBlink(); return; }
      this.blinkFilled = !this.blinkFilled;
      this.tui.requestRender();
    }, BLINK_INTERVAL_MS);
    this.blinkTimer.unref?.();
  }

  private finishStreamingBlocks(): void {
    const now = Date.now();
    for (const block of this.blocks) {
      if (block.kind === "thinking" && block.streaming) {
        block.streaming = false;
        block.endedAt = block.endedAt ?? now;
      } else if (block.kind === "assistant" && block.streaming) {
        block.streaming = false;
      }
    }
  }

  private appendThinkingDelta(text: string): void {
    const last = this.blocks[this.blocks.length - 1];
    if (last?.kind === "thinking" && last.streaming) last.text += text;
    else this.blocks.push({ kind: "thinking", text, startedAt: Date.now(), streaming: true });
  }

  private appendTextDelta(text: string): void {
    const last = this.blocks[this.blocks.length - 1];
    if (last?.kind === "thinking" && last.streaming) { last.streaming = false; last.endedAt = Date.now(); }
    if (last?.kind === "assistant" && last.streaming) { last.text += text; return; }
    if (text.trim()) this.tracker.bumpEpoch();
    this.blocks.push({ kind: "assistant", text, streaming: true });
  }

  private recordAgentEnd(ev: BtwStreamEvent): void {
    this.finishStreamingBlocks();
    this.stopBlink();
    if (typeof ev.durationMs !== "number") return;
    this.blocks.push({
      kind: "timing",
      data: {
        durationMs: ev.durationMs,
        steps: ev.steps ?? 1,
        toolCalls: ev.toolCalls ?? 0,
        outcome: ev.outcome ?? "completed",
      },
    });
  }

  private discardFailedAttempt(): void {
    let last = this.blocks.at(-1);
    while (last?.kind === "assistant" || last?.kind === "thinking") {
      this.blocks.pop();
      last = this.blocks.at(-1);
    }
  }

  pushStreamEvent(ev: BtwStreamEvent): void {
    if (ev.kind === "retry") this.discardFailedAttempt();
    else if (ev.kind === "user" && ev.text) {
      this.finishStreamingBlocks();
      this.tracker.bumpEpoch();
      this.blocks.push({ kind: "user", text: ev.text });
      this.followTail = true;
    } else if (ev.kind === "thinking_delta" && ev.text) this.appendThinkingDelta(ev.text);
    else if (ev.kind === "text_delta" && ev.text) this.appendTextDelta(ev.text);
    else if (ev.kind === "tool" && ev.tool) this.handleToolEvent(ev.tool);
    else if (ev.kind === "error" && ev.text) {
      this.finishStreamingBlocks();
      this.blocks.push({ kind: "error", text: ev.text });
    } else if (ev.kind === "agent_end") this.recordAgentEnd(ev);
    if (this.mounted) this.tui.requestRender();
  }

  private handleToolEvent(tool: NonNullable<BtwStreamEvent["tool"]>): void {
    const last = this.blocks[this.blocks.length - 1];
    if (last?.kind === "thinking" && last.streaming) { last.streaming = false; last.endedAt = Date.now(); }
    if (last?.kind === "assistant" && last.streaming) last.streaming = false;

    const isStart = tool.kind === "tool_start";
    this.tracker.upsert({
      id: tool.toolCallId,
      toolName: tool.toolName,
      label: isStart ? extractToolTargetLabel(tool.toolName, tool.args) : undefined,
      isPartial: isStart,
      isError: Boolean(tool.isError),
      expanded: false,
      diffStats: tool.diff ? countDiffLineStats(tool.diff) : undefined,
    });
    if (isStart && !this.blocks.some((b) => b.kind === "tool" && b.toolCallId === tool.toolCallId)) {
      this.blocks.push({ kind: "tool", toolCallId: tool.toolCallId });
    }
    this.syncBlink();
  }

  private renderEmptyHintLines(innerWidth: number): string[] {
    return [
      "Enter sends a side question · Ctrl+` main · Shift+Tab size",
      "Main session: /btw:inject · /btw:summarize · /btw:clear",
    ].flatMap((text) => wrapPlainLine(text, innerWidth - 2).map((part) => ` ${this.theme.fg("dim", part)}`));
  }

  private renderSingleBlock(block: BtwBlock, innerWidth: number, prevKind: BtwBlock["kind"] | null, now: number): string[] {
    if (block.kind === "user") return renderUserLines(block.text, innerWidth, this.theme, prevKind !== null);
    if (block.kind === "thinking") {
      const line = formatCompactThinkingLine(block.text, {
        isStreaming: block.streaming,
        durationMs: (block.endedAt ?? now) - block.startedAt,
        availableWidth: Math.max(20, innerWidth - 1),
      });
      return [` ${this.theme.fg("dim", line)}`];
    }
    if (block.kind === "tool") {
      if (!this.tracker.isGroupLeader(block.toolCallId)) return [];
      const members = this.tracker.getGroupMembersForId(block.toolCallId);
      if (members.length === 0) return [];
      return [formatGroupedToolBulletLine(members, innerWidth, 1, this.theme, { runningFilled: this.blinkFilled, showExpandHint: false })];
    }
    if (block.kind === "assistant") return renderMarkdownLines(block.text, innerWidth, this.theme, block.streaming);
    if (block.kind === "error") {
      const lines = `● Error: ${block.text}`.replace(/\t/g, "    ").split(/\r\n?|\n/);
      return lines.flatMap((line) => wrapPlainLine(line, innerWidth - 2)).map((line) => ` ${this.theme.fg("error", line)}`);
    }
    return [formatTurnTimingLine(block.data, innerWidth, this.theme)];
  }

  private renderTranscriptLines(innerWidth: number): string[] {
    if (this.blocks.length === 0) return this.renderEmptyHintLines(innerWidth);
    const out: string[] = [];
    let prevKind: BtwBlock["kind"] | null = null;
    const now = Date.now();
    for (const block of this.blocks) {
      const lines = this.renderSingleBlock(block, innerWidth, prevKind, now);
      if (lines.length === 0) continue;
      if (needsBtwBlankSeparator(prevKind, block.kind)) out.push("");
      out.push(...lines);
      prevKind = block.kind;
    }
    return out;
  }

  private scrollBy(delta: number): void {
    if (delta < 0) this.followTail = false;
    this.scrollOffset = Math.max(0, this.scrollOffset + delta);
    this.tui.requestRender();
  }

  handleMouse(event: { type?: string; wheelDelta?: number }): unknown {
    if (event.type !== "wheel") return undefined;
    if (event.wheelDelta) this.scrollBy(event.wheelDelta);
    return { handled: true };
  }

  private deleteCharBeforeCursor(): void {
    if (this.cursorPos <= 0) return;
    const before = Array.from(this.draft.slice(0, this.cursorPos));
    const removed = before.pop() ?? "";
    this.draft = before.join("") + this.draft.slice(this.cursorPos);
    this.cursorPos -= removed.length;
  }

  private deleteWordBeforeCursor(): void {
    if (this.cursorPos <= 0) return;
    const before = this.draft.slice(0, this.cursorPos).replace(/\S+\s*$/, "");
    this.draft = before + this.draft.slice(this.cursorPos);
    this.cursorPos = before.length;
  }

  private deleteCharAtCursor(): void {
    if (this.cursorPos >= this.draft.length) return;
    const next = Array.from(this.draft.slice(this.cursorPos))[0] ?? "";
    this.draft = this.draft.slice(0, this.cursorPos) + this.draft.slice(this.cursorPos + next.length);
  }

  private moveCursor(direction: -1 | 1): void {
    if (direction < 0 && this.cursorPos > 0) {
      const prev = Array.from(this.draft.slice(0, this.cursorPos)).pop() ?? "";
      this.cursorPos -= prev.length;
    } else if (direction > 0 && this.cursorPos < this.draft.length) {
      const next = Array.from(this.draft.slice(this.cursorPos))[0] ?? "";
      this.cursorPos += next.length;
    }
  }

  private submitDraft(): void {
    if (this.cb.isBusy()) return;
    const text = this.draft.trim();
    if (!text) return;
    this.draft = "";
    this.cursorPos = 0;
    this.cb.onSubmit(text);
  }

  private applyEditingKey(key: BtwSpecialKey): boolean {
    if (key === "enter") { this.submitDraft(); return true; }
    if (key === "backspace") { this.deleteCharBeforeCursor(); return true; }
    if (key === "delete") { this.deleteCharAtCursor(); return true; }
    if (key === "delete_word") { this.deleteWordBeforeCursor(); return true; }
    if (key === "home") { this.cursorPos = 0; return true; }
    if (key === "end") { this.cursorPos = this.draft.length; return true; }
    if (key === "kill_line") { this.draft = this.draft.slice(this.cursorPos); this.cursorPos = 0; return true; }
    if (key === "kill_to_end") { this.draft = this.draft.slice(0, this.cursorPos); return true; }
    this.moveCursor(key === "left" ? -1 : 1);
    return true;
  }

  private applySpecialKey(key: BtwSpecialKey): boolean {
    if (key === "toggle_focus") { this.cb.onUnfocus(); return false; }
    if (key === "toggle_size") { this.cb.onToggleSize(); return false; }
    if (key === "escape") { this.cb.onAbortOrClose(); return false; }
    if (key === "up") { this.scrollBy(-1); return false; }
    if (key === "down") { this.scrollBy(1); return false; }
    if (key === "page_up") { this.scrollBy(-Math.max(1, this.viewportHeight - 1)); return false; }
    if (key === "page_down") { this.scrollBy(Math.max(1, this.viewportHeight - 1)); return false; }
    return this.applyEditingKey(key);
  }

  handleInput(data: string): void {
    const special = matchSpecialKey(data);
    if (special) {
      if (this.applySpecialKey(special)) this.tui.requestRender();
      return;
    }
    const text = extractInsertableText(data);
    if (!text) return;
    this.draft = this.draft.slice(0, this.cursorPos) + text + this.draft.slice(this.cursorPos);
    this.cursorPos += text.length;
    this.tui.requestRender();
  }

  private renderHeader(width: number, scrollTag: string): string {
    const title = ` ${this.theme.bold(this.theme.fg("accent", overlayTitle(this.mode)))}`;
    const escape = `Esc ${this.cb.isBusy() ? "stop" : "close"}`;
    const sizeLabel = this.cb.getSizeMode() === "expanded" ? "compact" : "tall";
    const budget = width - measureVisibleWidth(title) - 3;
    const hints = [`Ctrl+\` main · Shift+Tab ${sizeLabel} · `, "Ctrl+` main · ", ""];
    const action = hints.map((hint) => `${hint}${escape}${scrollTag}`)
      .find((hint) => measureVisibleWidth(hint) <= budget) ?? escape;
    const meta = this.cb.getMetaLabel();
    const showMeta = meta && measureVisibleWidth(meta) + 2 + measureVisibleWidth(action) <= budget;
    const left = showMeta ? `${title}  ${this.theme.fg("dim", meta)}` : title;
    return alignRowWithDroppableHint(left, this.theme.fg("dim", `${action} `), width);
  }

  private renderInputRow(innerWidth: number): string {
    const prefix = ` ${this.theme.fg("dim", ">")} `;
    const budget = Math.max(1, innerWidth - 4);
    if (!this.draft && !this.focused) {
      const hint = this.cb.isBusy() ? "Working... (Esc to stop)" : "Type a side question...";
      return truncateAnsiToWidth(`${prefix}${this.theme.fg("dim", hint)}`, innerWidth);
    }
    const { before, after } = sliceDraftAroundCursor(this.draft, this.cursorPos, budget);
    if (!this.focused) return truncateAnsiToWidth(`${prefix}${before}${after}`, innerWidth);
    const firstAfter = Array.from(after)[0];
    const highlighted = firstAfter ? `\x1b[7m${firstAfter}\x1b[0m${after.slice(firstAfter.length)}` : "\x1b[7m \x1b[0m";
    return truncateAnsiToWidth(`${prefix}${before}${CURSOR_MARKER}${highlighted}`, innerWidth);
  }

  private frameRow(content: string, innerWidth: number): string {
    const clipped = truncateAnsiToWidth(content, innerWidth);
    const pad = " ".repeat(Math.max(0, innerWidth - measureVisibleWidth(clipped)));
    return `${clipped}${pad}`;
  }

  invalidate(): void {}
  dispose(): void { this.stopBlink(); }

  private resolveHeight(expanded: boolean): number {
    const rows = this.tui.terminal?.rows ?? process.stdout.rows ?? 30;
    if (expanded) {
      const maxAllowed = Math.max(1, rows - (rows >= 16 ? 4 : rows >= 8 ? 2 : 1));
      const target = Math.min(34, Math.max(18, Math.floor(rows * 0.68)));
      return Math.min(maxAllowed, target);
    }
    const maxAllowed = Math.max(1, rows - (rows >= 16 ? 6 : rows >= 8 ? 3 : 1));
    const target = Math.min(20, Math.max(14, Math.floor(rows * 0.44)));
    return Math.min(maxAllowed, target);
  }

  render(width: number): string[] {
    const outerWidth = Math.max(1, Math.floor(width));
    const expanded = this.cb.getSizeMode() === "expanded";
    const frame = (text: string) => this.frameRow(text, outerWidth);
    const input = frame(this.renderInputRow(outerWidth));
    const dialogHeight = this.resolveHeight(expanded);
    if (dialogHeight === 1) return [input];
    const compactChrome = dialogHeight < 8;
    this.viewportHeight = dialogHeight - (compactChrome ? 2 : CHROME_ROWS);

    const allLines = this.renderTranscriptLines(outerWidth);
    const maxScroll = Math.max(0, allLines.length - this.viewportHeight);
    if (this.blocks.length === 0) {
      this.scrollOffset = 0;
      this.followTail = true;
    } else {
      this.scrollOffset = this.followTail ? maxScroll : Math.min(this.scrollOffset, maxScroll);
      if (this.scrollOffset >= maxScroll) this.followTail = true;
    }

    const visible = Array.from({ length: this.viewportHeight }, (_, i) => frame(allLines[this.scrollOffset + i] ?? ""));
    const hiddenAbove = this.scrollOffset;
    const hiddenBelow = Math.max(0, maxScroll - this.scrollOffset);
    const scrollTag = hiddenAbove || hiddenBelow ? `  ↑${hiddenAbove} ↓${hiddenBelow}` : "";
    const header = frame(this.renderHeader(outerWidth, scrollTag));
    if (compactChrome) return [header, ...visible, input];

    const solidRule = this.theme.fg("borderMuted", "─".repeat(outerWidth));
    const insetRule =
      outerWidth >= 6
        ? ` ${this.theme.fg("borderMuted", `╶${"─".repeat(outerWidth - 4)}╴`)} `
        : solidRule;
    return [solidRule, header, ...visible, insetRule, input, insetRule];
  }
}
