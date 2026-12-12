import type { BtwStreamEvent, BtwThreadMode } from "../../core/btw/side-session.js";
import { alignRowWithDroppableHint } from "../../core/subagent-render.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui-footer.js";
import {
  ToolTimelineGroupTracker,
  countDiffLineStats,
  extractToolTargetLabel,
  formatCompactThinkingLine,
  formatGroupedToolBulletLine,
} from "../tool-timeline-group.js";
import { type TeaTurnTimingData, formatTurnTimingLine } from "../working-status-ext.js";

const CURSOR_MARKER = "\x1b_pi:c\x07";
const BLINK_INTERVAL_MS = 500;
const CHROME_ROWS = 6; // top border, header, rule, bottom rule, input, bottom border
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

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
  | "alt_slash"
  | "alt_w"
  | "escape"
  | "enter"
  | "backspace"
  | "delete"
  | "home"
  | "end"
  | "kill_line"
  | "left"
  | "right"
  | "up"
  | "down"
  | "page_up"
  | "page_down";

const EXACT_SPECIAL_KEYS = new Map<string, BtwSpecialKey>([
  ["\x1b/", "alt_slash"], ["\x1bw", "alt_w"], ["\x1bW", "alt_w"], ["\x1b", "escape"],
  ["\r", "enter"], ["\n", "enter"], ["\x7f", "backspace"], ["\b", "backspace"], ["\x1b[3~", "delete"],
  ["\x01", "home"], ["\x1b[H", "home"], ["\x1b[1;1H", "home"],
  ["\x05", "end"], ["\x1b[F", "end"], ["\x1b[1;1F", "end"], ["\x15", "kill_line"],
  ["\x1b[D", "left"], ["\x1b[1;1D", "left"], ["\x1b[C", "right"], ["\x1b[1;1C", "right"],
  ["\x1b[A", "up"], ["\x1b[1;1A", "up"], ["\x1b[B", "down"], ["\x1b[1;1B", "down"],
  ["\x1b[5~", "page_up"], ["\x1b[6~", "page_down"],
]);

const KITTY_SPECIAL_PATTERNS: ReadonlyArray<readonly [RegExp, BtwSpecialKey]> = [
  [/^\x1b\[47;3(?:[:;][^u]*)?u$/, "alt_slash"],
  [/^\x1b\[(?:119|87);3(?:[:;][^u]*)?u$/, "alt_w"],
  [/^\x1b\[27(?:;[0-9:]+)?u$/, "escape"],
  [/^\x1b\[13(?:;1(?:[:;][^u]*)?)?u$/, "enter"],
  [/^\x1b\[127(?:;1(?:[:;][^u]*)?)?u$/, "backspace"],
  [/^\x1b\[57348(?:;1(?:[:;][^u]*)?)?u$/, "delete"],
];

function matchSpecialKey(data: string): BtwSpecialKey | null {
  const exact = EXACT_SPECIAL_KEYS.get(data);
  if (exact) return exact;
  for (const [pattern, key] of KITTY_SPECIAL_PATTERNS) {
    if (pattern.test(data)) return key;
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

function wrapPlainLine(line: string, maxWidth: number): string[] {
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

function styleInlineMarkdown(line: string, theme: BtwOverlayTheme): string {
  const heading = line.match(/^(#{1,3})\s+(.+)$/);
  if (heading) return theme.bold(theme.fg("accent", heading[2] ?? line));
  return line
    .replace(/\*\*([^*]+)\*\*/g, (_m, inner: string) => theme.bold(inner))
    .replace(/`([^`]+)`/g, (_m, code: string) => theme.fg("accent", code));
}

function renderMarkdownLines(text: string, width: number, theme: BtwOverlayTheme, streaming: boolean): string[] {
  const safeWidth = Math.max(4, width - 2);
  const out: string[] = [];
  let inCode = false;
  const rawLines = text.split(/\r?\n/);

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    if (raw.trim().startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (!raw.trim()) {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      continue;
    }
    const wrapped = wrapPlainLine(raw, safeWidth);
    for (const part of wrapped) {
      const styled = inCode ? theme.fg("muted", `  ${part}`) : theme.fg("text", styleInlineMarkdown(part, theme));
      out.push(` ${truncateAnsiToWidth(styled, Math.max(1, width - 1))}`);
    }
  }
  if (streaming) {
    const cursor = theme.fg("accent", "▍");
    if (out.length === 0) out.push(` ${cursor}`);
    else out[out.length - 1] = `${out[out.length - 1]}${cursor}`;
  }
  return out;
}

function renderUserLines(text: string, width: number, theme: BtwOverlayTheme, showDivider: boolean): string[] {
  const glyph = theme.bold(theme.fg("accent", ">"));
  const wrapped = wrapPlainLine(text, Math.max(4, width - 4));
  const lines = wrapped.map((line, idx) =>
    truncateAnsiToWidth(`${idx === 0 ? ` ${glyph} ` : "   "}${theme.fg("text", line)}`, width),
  );
  return showDivider ? [theme.fg("dim", "─".repeat(Math.max(1, width))), ...lines] : lines;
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
  readonly onToggleWidth: () => void;
  readonly getWidthMode: () => "window" | "full";
  readonly getMetaLabel: () => string;
  readonly isBusy: () => boolean;
}

export class TeaBtwOverlay {
  focused = false;
  private readonly tui: { requestRender(): void };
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
  private mode: BtwThreadMode;

  constructor(
    tui: { requestRender(): void },
    theme: BtwOverlayTheme,
    mode: BtwThreadMode,
    cb: BtwOverlayCallbacks,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.mode = mode;
    this.cb = cb;
  }

  setMode(mode: BtwThreadMode): void {
    this.mode = mode;
    this.tui.requestRender();
  }

  resumeBlink(): void {
    this.syncBlink();
  }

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
    if (!this.tracker.hasPartialNodes()) {
      this.stopBlink();
      return;
    }
    if (this.blinkTimer !== null) return;
    this.blinkTimer = setInterval(() => {
      if (!this.tracker.hasPartialNodes()) {
        this.stopBlink();
        return;
      }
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
    if (last?.kind === "thinking" && last.streaming) {
      last.streaming = false;
      last.endedAt = Date.now();
    }
    if (last?.kind === "assistant" && last.streaming) {
      last.text += text;
      return;
    }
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

  pushStreamEvent(ev: BtwStreamEvent): void {
    if (ev.kind === "user" && ev.text) {
      this.finishStreamingBlocks();
      this.tracker.bumpEpoch();
      this.blocks.push({ kind: "user", text: ev.text });
      this.followTail = true;
    } else if (ev.kind === "thinking_delta" && ev.text) {
      this.appendThinkingDelta(ev.text);
    } else if (ev.kind === "text_delta" && ev.text) {
      this.appendTextDelta(ev.text);
    } else if (ev.kind === "tool" && ev.tool) {
      this.handleToolEvent(ev.tool);
    } else if (ev.kind === "error" && ev.text) {
      this.finishStreamingBlocks();
      this.blocks.push({ kind: "error", text: ev.text });
    } else if (ev.kind === "agent_end") {
      this.recordAgentEnd(ev);
    }
    this.tui.requestRender();
  }

  private handleToolEvent(tool: NonNullable<BtwStreamEvent["tool"]>): void {
    const last = this.blocks[this.blocks.length - 1];
    if (last?.kind === "thinking" && last.streaming) {
      last.streaming = false;
      last.endedAt = Date.now();
    }
    if (last?.kind === "assistant" && last.streaming) last.streaming = false;

    const isStart = tool.kind === "tool_start";
    const diffStats = tool.diff ? countDiffLineStats(tool.diff) : undefined;
    this.tracker.upsert({
      id: tool.toolCallId,
      toolName: tool.toolName,
      label: isStart ? extractToolTargetLabel(tool.toolName, tool.args) : undefined,
      isPartial: isStart,
      isError: Boolean(tool.isError),
      expanded: false,
      diffStats,
    });
    if (isStart && !this.blocks.some((b) => b.kind === "tool" && b.toolCallId === tool.toolCallId)) {
      this.blocks.push({ kind: "tool", toolCallId: tool.toolCallId });
    }
    this.syncBlink();
  }

  private renderTranscriptLines(innerWidth: number): string[] {
    if (this.blocks.length === 0) {
      return [
        "",
        ` ${this.theme.fg("dim", "Ask a side question without interrupting the main session.")}`,
        ` ${this.theme.fg("dim", "Commands: /btw:ask (read-only) · /btw:new · /btw:inject · /btw:summarize · /btw:clear")}`,
      ];
    }
    const out: string[] = [];
    let prevKind: BtwBlock["kind"] | null = null;
    const pushBlock = (kind: BtwBlock["kind"], lines: string[]) => {
      if (lines.length === 0) return;
      if (needsBtwBlankSeparator(prevKind, kind)) out.push("");
      out.push(...lines);
      prevKind = kind;
    };
    const now = Date.now();
    for (const block of this.blocks) {
      if (block.kind === "user") {
        pushBlock("user", renderUserLines(block.text, innerWidth, this.theme, prevKind !== null));
      } else if (block.kind === "thinking") {
        const dur = (block.endedAt ?? now) - block.startedAt;
        const line = formatCompactThinkingLine(block.text, {
          isStreaming: block.streaming,
          durationMs: dur,
          availableWidth: Math.max(20, innerWidth - 1),
        });
        pushBlock("thinking", [` ${this.theme.fg("dim", line)}`]);
      } else if (block.kind === "tool") {
        if (!this.tracker.isGroupLeader(block.toolCallId)) continue;
        const line = this.renderToolBlockLine(block.toolCallId, innerWidth);
        if (line) pushBlock("tool", [line]);
      } else if (block.kind === "assistant") {
        pushBlock("assistant", renderMarkdownLines(block.text, innerWidth, this.theme, block.streaming));
      } else if (block.kind === "error") {
        pushBlock("error", [` ${this.theme.fg("error", `● Error: ${block.text}`)}`]);
      } else if (block.kind === "timing") {
        pushBlock("timing", [formatTurnTimingLine(block.data, innerWidth, this.theme)]);
      }
    }
    return out;
  }

  private renderToolBlockLine(toolCallId: string, width: number): string | undefined {
    const members = this.tracker.getGroupMembersForId(toolCallId);
    if (members.length === 0) return undefined;
    return formatGroupedToolBulletLine(members, width, 1, this.theme, {
      runningFilled: this.blinkFilled,
      showExpandHint: false,
    });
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

  private applySpecialKey(key: BtwSpecialKey): boolean {
    if (key === "alt_slash") { this.cb.onUnfocus(); return false; }
    if (key === "alt_w") { this.cb.onToggleWidth(); return false; }
    if (key === "escape") { this.cb.onAbortOrClose(); return false; }
    if (key === "up") { this.scrollBy(-1); return false; }
    if (key === "down") { this.scrollBy(1); return false; }
    if (key === "page_up") { this.scrollBy(-Math.max(1, this.viewportHeight - 1)); return false; }
    if (key === "page_down") { this.scrollBy(Math.max(1, this.viewportHeight - 1)); return false; }
    if (key === "enter") { this.submitDraft(); return true; }
    if (key === "backspace") { this.deleteCharBeforeCursor(); return true; }
    if (key === "delete") { this.deleteCharAtCursor(); return true; }
    if (key === "home") { this.cursorPos = 0; return true; }
    if (key === "end") { this.cursorPos = this.draft.length; return true; }
    if (key === "kill_line") { this.draft = this.draft.slice(this.cursorPos); this.cursorPos = 0; return true; }
    if (key === "left") { this.moveCursor(-1); return true; }
    this.moveCursor(1);
    return true;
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

  private renderInputRow(innerWidth: number): string {
    const promptGlyph = this.theme.bold(this.theme.fg("accent", ">"));
    const prefix = ` ${promptGlyph} `;
    const budget = Math.max(1, innerWidth - 4);
    if (!this.draft && !this.focused) {
      const hint = this.cb.isBusy() ? "Working... (Esc to stop)" : "Type a side question...";
      return truncateAnsiToWidth(`${prefix}${this.theme.fg("dim", hint)}`, innerWidth);
    }
    const { before, after } = sliceDraftAroundCursor(this.draft, this.cursorPos, budget);
    if (!this.focused) {
      return truncateAnsiToWidth(`${prefix}${before}${after}`, innerWidth);
    }
    const firstAfter = Array.from(after)[0];
    const highlighted = firstAfter
      ? `\x1b[7m${firstAfter}\x1b[0m${after.slice(firstAfter.length)}`
      : "\x1b[7m \x1b[0m";
    return truncateAnsiToWidth(`${prefix}${before}${CURSOR_MARKER}${highlighted}`, innerWidth);
  }

  private frameRow(content: string, innerWidth: number, borderless: boolean): string {
    const clipped = truncateAnsiToWidth(content, innerWidth);
    const pad = " ".repeat(Math.max(0, innerWidth - measureVisibleWidth(clipped)));
    if (borderless) return `${clipped}${pad}`;
    const bar = this.theme.fg("border", "│");
    return `${bar}${clipped}${pad}${bar}`;
  }

  invalidate(): void {}

  dispose(): void {
    this.stopBlink();
  }

  render(width: number): string[] {
    const outerWidth = Math.max(1, Math.floor(width));
    const borderless = this.cb.getWidthMode() === "full" || outerWidth < 4;
    const innerWidth = Math.max(1, outerWidth - (borderless ? 0 : 2));
    const rows = process.stdout.rows ?? 30;
    const dialogHeight = Math.max(16, Math.min(30, Math.floor(rows * 0.74)));
    this.viewportHeight = Math.max(4, dialogHeight - CHROME_ROWS);

    const allLines = this.renderTranscriptLines(innerWidth);
    const maxScroll = Math.max(0, allLines.length - this.viewportHeight);
    this.scrollOffset = this.followTail ? maxScroll : Math.min(this.scrollOffset, maxScroll);
    if (this.scrollOffset >= maxScroll) this.followTail = true;

    const visible = allLines.slice(this.scrollOffset, this.scrollOffset + this.viewportHeight);
    const hiddenAbove = this.scrollOffset;
    const hiddenBelow = Math.max(0, maxScroll - this.scrollOffset);
    const scrollTag = hiddenAbove || hiddenBelow ? `  ↑${hiddenAbove} ↓${hiddenBelow}` : "";

    const meta = this.cb.getMetaLabel();
    const titleLeft = ` ${this.theme.bold(this.theme.fg("accent", overlayTitle(this.mode)))}${meta ? `  ${this.theme.fg("dim", meta)}` : ""}`;
    const hintRight = this.theme.fg("dim", `Alt+/ focus · Alt+W width · Esc ${this.cb.isBusy() ? "stop" : "close"}${scrollTag} `);
    const headerRow = alignRowWithDroppableHint(titleLeft, hintRight, innerWidth);

    const topBorder = borderless
      ? this.theme.fg("border", "─".repeat(innerWidth))
      : this.theme.fg("border", `┌${"─".repeat(innerWidth)}┐`);
    const rule = borderless
      ? this.theme.fg("border", "─".repeat(innerWidth))
      : this.theme.fg("border", `├${"─".repeat(innerWidth)}┤`);
    const bottomBorder = borderless
      ? this.theme.fg("border", "─".repeat(innerWidth))
      : this.theme.fg("border", `└${"─".repeat(innerWidth)}┘`);

    const lines = [topBorder, this.frameRow(headerRow, innerWidth, borderless), rule];
    for (const line of visible) lines.push(this.frameRow(line, innerWidth, borderless));
    for (let i = visible.length; i < this.viewportHeight; i += 1) lines.push(this.frameRow("", innerWidth, borderless));
    lines.push(rule);
    lines.push(this.frameRow(this.renderInputRow(innerWidth), innerWidth, borderless));
    lines.push(bottomBorder);
    return lines;
  }
}
