import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import type { BtwExchange, BtwStreamEvent, BtwThreadMode } from "../../core/btw/side-session.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { alignRowWithDroppableHint } from "../../core/tui/row-layout.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  formatActionHintItems,
  isLeftClick,
} from "../../core/tui/action-hint.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import { formatTurnTimingLines, wrapPlainLineToWidth as wrapPlainLine } from "../../core/tui/turn-telemetry.js";
import {
  ToolTimelineGroupTracker,
  countDiffLineStats,
  extractToolTargetLabel,
  formatCompactThinkingLine,
  formatEpochToolLines,
} from "../tool-timeline-group.js";
import { formatGhostPlaceholderLine } from "../tui/prompt-suggestion-controller.js";
import {
  type BtwBlock,
  type BtwOverlayTheme,
  type BtwSpecialKey,
  extractInsertableText,
  matchSpecialKey,
  needsBtwBlankSeparator,
  overlayTitle,
  renderMarkdownLines,
  renderUserLines,
  sanitizeBtwMultilineText,
  sliceDraftAroundCursor,
} from "./overlay-format.js";

const BLINK_INTERVAL_MS = 500;
const CHROME_ROWS = 5;

export type BtwDrawerSize = "compact" | "expanded";
export type { BtwOverlayTheme };

export interface BtwOverlayCallbacks {
  readonly onSubmit: (text: string) => void;
  readonly onAbortOrClose: () => void;
  readonly onUnfocus: () => void;
  readonly onToggleSize: () => void;
  readonly getSizeMode: () => BtwDrawerSize;
  readonly getMetaLabel: () => string;
  readonly isBusy: () => boolean;
  readonly getSuggestion?: () => string | null;
  readonly onDismissSuggestion?: () => void;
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
  private readonly seenToolBlockIds = new Set<string>();
  private readonly blockRenderCache = new Map<BtwBlock, { width: number; key: string; lines: string[] }>();
  private readonly tracker = new ToolTimelineGroupTracker();
  private draft = "";
  private cursorPos = 0;
  private scrollOffset = 0;
  private followTail = true;
  private viewportHeight = 14;
  private headerHits: MouseHitBox<"toggle_focus" | "toggle_size" | "escape">[] = [];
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
  refreshSuggestion(): void { if (this.mounted) this.tui.requestRender(); }
  hasDraft(): boolean { return this.draft.trim().length > 0; }
  isDraftEmpty(): boolean { return this.draft.length === 0; }

  clearTranscript(): void {
    this.blocks.length = 0;
    this.seenToolBlockIds.clear();
    this.blockRenderCache.clear();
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
    else {
      this.tracker.bumpEpoch();
      this.blocks.push({ kind: "thinking", text, startedAt: Date.now(), streaming: true });
    }
  }

  private appendTextDelta(text: string): void {
    const last = this.blocks[this.blocks.length - 1];
    if (last?.kind === "thinking" && last.streaming) { last.streaming = false; last.endedAt = Date.now(); }
    if (last?.kind === "assistant" && last.streaming) {
      if (!last.text.trim() && text.trim()) this.tracker.bumpEpoch();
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
        ...(ev.ttftMs !== undefined ? { ttftMs: ev.ttftMs } : {}),
        ...(ev.finishedAt !== undefined ? { finishedAt: ev.finishedAt } : {}),
        ...(ev.tokensPerSec !== undefined ? { tokensPerSec: ev.tokensPerSec } : {}),
        ...(ev.usage ? { usage: ev.usage } : {}),
      },
    });
  }

  private discardFailedAttempt(): void {
    let last = this.blocks.at(-1);
    while (last?.kind === "assistant" || last?.kind === "thinking") {
      this.blockRenderCache.delete(last);
      this.blocks.pop();
      last = this.blocks.at(-1);
    }
  }

  pushStreamEvent(ev: BtwStreamEvent): void {
    if (ev.kind === "retry") this.discardFailedAttempt();
    else if (ev.kind === "user" && ev.text) {
      this.finishStreamingBlocks();
      this.tracker.bumpEpoch();
      this.blocks.push({ kind: "user", text: ev.text, ...(ev.startedAt !== undefined ? { startedAt: ev.startedAt } : {}) });
      this.followTail = true;
    } else if (ev.kind === "thinking_delta" && ev.text) this.appendThinkingDelta(ev.text);
    else if (ev.kind === "text_delta" && ev.text) this.appendTextDelta(ev.text);
    else if (ev.kind === "tool" && ev.tool) this.handleToolEvent(ev.tool);
    else if (ev.kind === "error" && ev.text) {
      this.finishStreamingBlocks();
      this.tracker.bumpEpoch();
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
    if (isStart && !this.seenToolBlockIds.has(tool.toolCallId)) {
      this.seenToolBlockIds.add(tool.toolCallId);
      this.blocks.push({ kind: "tool", toolCallId: tool.toolCallId });
    }
    this.syncBlink();
  }

  private renderEmptyHintLines(innerWidth: number): string[] {
    return [
      "Enter sends a side question · Ctrl+\\ main · Shift+Tab size",
      "Here: /inject · /summarize · /clear  ·  Main: /btw inject|summarize|clear",
    ].flatMap((text) => wrapPlainLine(text, innerWidth - 2).map((part) => ` ${this.theme.fg("dim", part)}`));
  }

  private renderSingleBlock(block: BtwBlock, innerWidth: number, prevKind: BtwBlock["kind"] | null, now: number): string[] {
    if (block.kind === "user") return renderUserLines(block.text, innerWidth, this.theme, prevKind !== null, block.startedAt);
    if (block.kind === "thinking") {
      const cleanThinking = sanitizeBtwMultilineText(block.text);
      const formatted = formatCompactThinkingLine(cleanThinking, {
        isStreaming: block.streaming,
        durationMs: (block.endedAt ?? now) - block.startedAt,
        availableWidth: Math.max(20, innerWidth - 1),
      });
      return formatted.split("\n").map((row) => ` ${this.theme.fg("dim", row)}`);
    }
    if (block.kind === "tool") {
      const groups = this.tracker.getLeaderGroups(block.toolCallId);
      if (groups.length === 0) return [];
      return formatEpochToolLines(groups, innerWidth, 1, this.theme, {
        runningFilled: this.blinkFilled,
        showExpandHint: false,
      });
    }
    if (block.kind === "assistant") return renderMarkdownLines(block.text, innerWidth, this.theme, block.streaming);
    if (block.kind === "error") {
      const safeErr = sanitizeBtwMultilineText(redactHighConfidenceSecrets(block.text).text);
      const lines = `● Error: ${safeErr}`.replace(/\t/g, "    ").split("\n");
      return lines.flatMap((line) => wrapPlainLine(line, innerWidth - 2)).map((line) => ` ${this.theme.fg("error", line)}`);
    }
    return formatTurnTimingLines(block.data, innerWidth, this.theme, { minimal: true });
  }

  private resolveBlockCacheKey(block: BtwBlock): string | null {
    if (block.kind === "user" || block.kind === "error" || block.kind === "timing") return "";
    if (block.kind === "assistant") return `${block.streaming ? "s" : "d"}:${block.text.length}`;
    if (block.kind === "thinking") return block.streaming ? null : `d:${block.text.length}:${block.endedAt ?? 0}`;
    return this.tracker.getEpochRenderKey(block.toolCallId, this.blinkFilled);
  }

  private renderSingleBlockCached(block: BtwBlock, innerWidth: number, prevKind: BtwBlock["kind"] | null, now: number): string[] {
    const key = this.resolveBlockCacheKey(block);
    if (key !== null) {
      const hit = this.blockRenderCache.get(block);
      if (hit && hit.width === innerWidth && hit.key === key) return hit.lines;
      const lines = this.renderSingleBlock(block, innerWidth, prevKind, now);
      this.blockRenderCache.set(block, { width: innerWidth, key, lines });
      return lines;
    }
    return this.renderSingleBlock(block, innerWidth, prevKind, now);
  }

  private renderTranscriptLines(innerWidth: number): string[] {
    if (this.blocks.length === 0) return this.renderEmptyHintLines(innerWidth);
    const out: string[] = [];
    let prevKind: BtwBlock["kind"] | null = null;
    const now = Date.now();
    for (const block of this.blocks) {
      const lines = this.renderSingleBlockCached(block, innerWidth, prevKind, now);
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

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (event.type === "wheel" && event.wheelDelta) {
      this.scrollBy(event.wheelDelta);
      return { handled: true };
    }
    if (!isLeftClick(event)) return undefined;
    const hit = findMouseHit(this.headerHits, event.x, event.y);
    if (hit === "toggle_focus") { this.cb.onUnfocus(); return { handled: true }; }
    if (hit === "toggle_size") { this.cb.onToggleSize(); return { handled: true }; }
    if (hit === "escape") { this.cb.onAbortOrClose(); return { handled: true }; }
    return undefined;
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

  private resolveVisibleSuggestion(): string | null {
    if (this.draft.length > 0 || this.cb.isBusy()) return null;
    const text = this.cb.getSuggestion?.();
    return text && text.length > 0 ? text : null;
  }

  private submitDraft(): void {
    if (this.cb.isBusy()) return;
    const text = this.draft.trim();
    if (!text) return;
    this.draft = "";
    this.cursorPos = 0;
    this.cb.onDismissSuggestion?.();
    this.cb.onSubmit(text);
  }

  private applyEditingKey(key: BtwSpecialKey): boolean {
    if (key === "tab" || (key === "right" && this.draft.length === 0)) {
      const suggestion = this.resolveVisibleSuggestion();
      if (!suggestion) return false;
      this.draft = suggestion;
      this.cursorPos = suggestion.length;
      this.cb.onDismissSuggestion?.();
      return true;
    }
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
    this.cb.onDismissSuggestion?.();
    this.draft = this.draft.slice(0, this.cursorPos) + text + this.draft.slice(this.cursorPos);
    this.cursorPos += text.length;
    this.tui.requestRender();
  }

  private buildHeaderHintCandidates(
    hasSuggestion: boolean,
    sizeLabel: "compact" | "tall",
    escLabel: "stop" | "close",
  ): ReadonlyArray<readonly (ActionHintItem & { readonly hit?: "toggle_focus" | "toggle_size" | "escape" })[]> {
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

  private renderHeader(width: number, scrollTag: string, headerRow: number): string {
    this.headerHits = [];
    const title = ` ${this.theme.bold(this.theme.fg("accent", overlayTitle(this.mode)))}`;
    const escLabel = this.cb.isBusy() ? "stop" : "close";
    const sizeLabel = this.cb.getSizeMode() === "expanded" ? "compact" : "tall";
    const budget = width - measureVisibleWidth(title) - 3;
    const candidates = this.buildHeaderHintCandidates(this.resolveVisibleSuggestion() !== null, sizeLabel, escLabel);
    const plainOf = (items: readonly ActionHintItem[]) =>
      items.map((it) => (it.label ? `${it.key} ${it.label}` : it.key)).join(" · ");
    const chosen =
      candidates.find((items) => measureVisibleWidth(`${plainOf(items)}${scrollTag}`) <= budget) ??
      candidates[candidates.length - 1]!;
    const actionPlain = `${plainOf(chosen)}${scrollTag} `;
    const actionStyled = `${formatActionHintItems(chosen, this.theme)}${scrollTag ? this.theme.fg("dim", scrollTag) : ""} `;
    const meta = sanitizeTerminalInlineText(this.cb.getMetaLabel());
    const showMeta = meta && measureVisibleWidth(meta) + 2 + measureVisibleWidth(actionPlain) <= budget;
    const left = showMeta ? `${title}  ${this.theme.fg("dim", meta)}` : title;
    const leftW = measureVisibleWidth(left);
    const rightW = measureVisibleWidth(actionPlain);
    if (leftW + 2 + rightW <= width) {
      let cursorX = width - rightW;
      const sepW = measureVisibleWidth(" · ");
      for (let i = 0; i < chosen.length; i += 1) {
        if (i > 0) cursorX += sepW;
        const item = chosen[i]!;
        const w = measureVisibleWidth(item.label ? `${item.key} ${item.label}` : item.key);
        if (item.hit) this.headerHits.push({ row: headerRow, startX: cursorX, endX: cursorX + w, value: item.hit });
        cursorX += w;
      }
    }
    return alignRowWithDroppableHint(left, actionStyled, width);
  }

  private renderInputRow(innerWidth: number): string {
    const prefix = ` ${this.theme.fg("dim", ">")} `;
    const budget = Math.max(1, innerWidth - 4);
    const suggestion = this.resolveVisibleSuggestion();
    if (suggestion) {
      const ghost = formatGhostPlaceholderLine(suggestion, Math.max(1, innerWidth - 3), 0, this.focused, this.theme);
      return truncateAnsiToWidth(`${prefix}${ghost}`, innerWidth);
    }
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

  invalidate(): void { this.blockRenderCache.clear(); }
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
    if (dialogHeight === 1) {
      this.headerHits = [];
      return [input];
    }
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
    const header = frame(this.renderHeader(outerWidth, scrollTag, compactChrome ? 0 : 1));
    if (compactChrome) return [header, ...visible, input];

    const solidRule = this.theme.fg("borderMuted", "─".repeat(outerWidth));
    const insetRule =
      outerWidth >= 6
        ? ` ${this.theme.fg("borderMuted", `╶${"─".repeat(outerWidth - 4)}╴`)} `
        : solidRule;
    return [solidRule, header, ...visible, insetRule, input, insetRule];
  }
}
