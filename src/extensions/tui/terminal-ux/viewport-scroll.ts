import { Markdown, type MarkdownTheme, matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import { resolvePositiveTerminalRows } from "../../../core/tui/action-hint.js";

const identityText = (text: string): string => text;
const PLAIN_MARKDOWN_THEME: MarkdownTheme = {
  heading: identityText,
  link: identityText,
  linkUrl: identityText,
  code: identityText,
  codeBlock: identityText,
  codeBlockBorder: identityText,
  quote: identityText,
  quoteBorder: identityText,
  hr: identityText,
  listBullet: identityText,
  bold: identityText,
  italic: identityText,
  strikethrough: identityText,
  underline: identityText,
};

const DEFAULT_DOCK_RESERVE_ROWS = 7;
const DEFAULT_TERMINAL_ROWS = 24;
const DEFAULT_COLUMNS = 80;
const MAX_CACHED_REPLY_ENTRIES = 64;
const MIN_LONG_REPLY_ROWS = 14;
const LONG_REPLY_VIEWPORT_RATIO = 0.85;
const REPLY_BAR_GAP_ROWS = 2;

export interface TranscriptScrollTuiLike {
  readonly mode?: string;
  readonly terminal?: { readonly rows?: number; readonly columns?: number };
  readonly viewportTop?: number;
  readonly isFollowingOutput?: boolean;
  scrollBy?(lines: number): void;
  scrollToTop?(): void;
  scrollToBottom?(): void;
  invalidate?(): void;
  requestRender?(): void;
}

export interface LatestReplyScrollState {
  readonly messageId?: string;
  readonly width: number;
  readonly rowCount: number;
  readonly hasBar: boolean;
  readonly outputPad?: number;
  readonly codeBlockIndent?: string;
  readonly resolveText?: () => string;
}

function resolvePositiveColumns(...candidates: ReadonlyArray<number | undefined>): number {
  for (const raw of candidates) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 20) return Math.floor(raw);
  }
  return DEFAULT_COLUMNS;
}

export function resolveLongReplyThresholdRows(viewportRows: number): number {
  const safeRows = Math.max(6, Math.floor(viewportRows));
  return Math.max(MIN_LONG_REPLY_ROWS, Math.floor(safeRows * LONG_REPLY_VIEWPORT_RATIO));
}

export function measureAssistantReplyRows(text: string, contentWidth: number, codeBlockIndent?: string): number {
  if (!text.trim()) return 0;
  const safeWidth = Math.max(1, Math.floor(contentWidth));
  if (text.includes("\x1b")) {
    return text.replace(/\r\n?/g, "\n").split("\n").length;
  }
  const sanitized = sanitizeTerminalMultilineText(text);
  const mdTheme = codeBlockIndent !== undefined ? { ...PLAIN_MARKDOWN_THEME, codeBlockIndent } : PLAIN_MARKDOWN_THEME;
  const rows = new Markdown(sanitized, 0, 0, mdTheme).render(safeWidth);
  return rows.length === 1 && rows[0] === "" ? 0 : rows.length;
}

export class TranscriptViewportController {
  private tui: TranscriptScrollTuiLike | undefined = undefined;
  private pendingAttachRefresh = false;
  private readonly replyRowCache = new Map<string, { width: number; rowCount: number }>();
  private latestReply: LatestReplyScrollState | undefined = undefined;

  shouldMountLongReplyBar(): boolean {
    if (!this.tui) {
      this.pendingAttachRefresh = true;
      return true;
    }
    return this.isFullscreenScrollable();
  }

  attachTui(tui: TranscriptScrollTuiLike | undefined): void {
    const shouldRefresh = this.pendingAttachRefresh && tui !== undefined;
    this.tui = tui;
    if (shouldRefresh) {
      this.pendingAttachRefresh = false;
      const target = tui;
      queueMicrotask(() => {
        if (this.tui !== target) return;
        target.invalidate?.();
        target.requestRender?.();
      });
    }
  }

  detach(): void {
    this.tui = undefined;
    this.pendingAttachRefresh = false;
    this.clearSession();
  }

  clearSession(): void {
    this.replyRowCache.clear();
    this.latestReply = undefined;
  }

  clearLatestReply(): void {
    this.latestReply = undefined;
  }

  isFullscreenScrollable(): boolean {
    return typeof this.tui?.scrollBy === "function" && typeof this.tui?.scrollToBottom === "function";
  }

  getViewportRows(): number {
    const termRows = resolvePositiveTerminalRows(this.tui?.terminal?.rows, process.stdout.rows) ?? DEFAULT_TERMINAL_ROWS;
    return Math.max(6, termRows - DEFAULT_DOCK_RESERVE_ROWS);
  }

  getTerminalColumns(): number {
    return resolvePositiveColumns(this.tui?.terminal?.columns, process.stdout.columns);
  }

  recordReplyRows(messageId: string | undefined, width: number, rowCount: number): void {
    if (!Number.isFinite(width) || width < 1 || !Number.isFinite(rowCount) || rowCount <= 0) return;
    const safeWidth = Math.floor(width);
    const safeRows = Math.floor(rowCount);
    if (messageId) {
      this.replyRowCache.delete(messageId);
      this.replyRowCache.set(messageId, { width: safeWidth, rowCount: safeRows });
      if (this.replyRowCache.size > MAX_CACHED_REPLY_ENTRIES) {
        const oldest = this.replyRowCache.keys().next().value;
        if (oldest !== undefined) this.replyRowCache.delete(oldest);
      }
      if (this.latestReply?.messageId === messageId) {
        this.latestReply = { ...this.latestReply, width: safeWidth, rowCount: safeRows };
      }
    }
  }

  setLatestReply(info: LatestReplyScrollState): void {
    if (!Number.isFinite(info.rowCount) || info.rowCount <= 0) {
      this.latestReply = undefined;
      return;
    }
    this.latestReply = {
      ...(info.messageId ? { messageId: info.messageId } : {}),
      width: Math.max(1, Math.floor(info.width)),
      rowCount: Math.floor(info.rowCount),
      hasBar: info.hasBar,
      ...(info.outputPad !== undefined ? { outputPad: Math.max(0, Math.floor(info.outputPad)) } : {}),
      ...(info.codeBlockIndent !== undefined ? { codeBlockIndent: info.codeBlockIndent } : {}),
      ...(info.resolveText ? { resolveText: info.resolveText } : {}),
    };
    if (info.messageId) this.recordReplyRows(info.messageId, info.width, info.rowCount);
  }

  getReplyRows(messageId: string | undefined, width: number): number | undefined {
    if (!messageId) return undefined;
    const hit = this.replyRowCache.get(messageId);
    if (hit && hit.width === Math.floor(width)) return hit.rowCount;
    return undefined;
  }

  getLatestReply(): LatestReplyScrollState | undefined {
    return this.latestReply;
  }

  scrollHalfPage(direction: -1 | 1): boolean {
    if (!this.isFullscreenScrollable()) return false;
    const step = Math.max(4, Math.floor(this.getViewportRows() / 2));
    this.tui!.scrollBy!(direction * step);
    return true;
  }

  scrollToReplyTop(args: { readonly replyRows: number; readonly barScreenY?: number; readonly gapRows?: number }): boolean {
    if (!this.isFullscreenScrollable() || !Number.isFinite(args.replyRows) || args.replyRows <= 0) return false;
    const gap = Math.max(0, Math.floor(args.gapRows ?? REPLY_BAR_GAP_ROWS));
    const anchorY =
      typeof args.barScreenY === "number" && Number.isFinite(args.barScreenY)
        ? Math.floor(args.barScreenY)
        : this.getViewportRows() - 1;
    const delta = anchorY - (Math.floor(args.replyRows) + gap);
    if (delta >= 0) return false;
    this.tui!.scrollBy!(delta);
    return true;
  }

  private resolveCurrentLatestReplyRows(): number | undefined {
    const latest = this.latestReply;
    if (!latest || latest.rowCount <= 0) return undefined;
    const pad = Math.max(0, Math.floor(latest.outputPad ?? 1));
    const currentWidth = Math.max(1, this.getTerminalColumns() - pad * 2);
    if (latest.width === currentWidth) return latest.rowCount;
    if (!latest.resolveText) return undefined;
    const measured = measureAssistantReplyRows(latest.resolveText(), currentWidth, latest.codeBlockIndent);
    if (measured <= 0) return undefined;
    this.latestReply = { ...latest, width: currentWidth, rowCount: measured };
    if (latest.messageId) this.recordReplyRows(latest.messageId, currentWidth, measured);
    return measured;
  }

  scrollToLatestReplyTop(): boolean {
    if (!this.isFullscreenScrollable()) return false;
    const viewportRows = this.getViewportRows();
    const rowCount = this.tui?.isFollowingOutput === true ? this.resolveCurrentLatestReplyRows() : undefined;
    if (rowCount !== undefined && this.latestReply) {
      // Account for optional action bar (2 rows) + settled turn timing line (2 rows) beneath the reply text.
      const tailRows = (this.latestReply.hasBar ? 2 : 0) + 2;
      const delta = viewportRows - tailRows - (rowCount + 1);
      if (delta < 0) {
        this.tui!.scrollBy!(delta);
        return true;
      }
    }
    this.tui!.scrollBy!(-Math.max(4, viewportRows - 2));
    return true;
  }

  scrollToBottom(): boolean {
    if (!this.isFullscreenScrollable()) return false;
    this.tui!.scrollToBottom!();
    return true;
  }
}

export function handleViewportScrollKey(
  data: string,
  viewport: TranscriptViewportController | undefined,
): boolean {
  if (!viewport?.isFullscreenScrollable()) return false;
  if (matchesKey(data, "shift+up")) return viewport.scrollHalfPage(-1);
  if (matchesKey(data, "shift+down")) return viewport.scrollHalfPage(1);
  if (matchesKey(data, "shift+home")) return viewport.scrollToLatestReplyTop();
  if (matchesKey(data, "shift+end")) return viewport.scrollToBottom();
  return false;
}

export function resolveEntryReplyRows(params: {
  readonly viewport: TranscriptViewportController;
  readonly messageId?: string;
  readonly barWidth: number;
  readonly outputPad?: number;
  readonly fallbackRows?: number;
  readonly resolveReplyText: () => string;
  readonly codeBlockIndent?: string;
}): number {
  const pad = Math.max(0, Math.floor(params.outputPad ?? 1));
  const width = params.barWidth > 0 ? params.barWidth : params.viewport.getTerminalColumns();
  const contentWidth = Math.max(1, width - pad * 2);
  const cached = params.viewport.getReplyRows(params.messageId, contentWidth);
  if (cached !== undefined) return cached;
  const text = params.resolveReplyText();
  if (text) {
    const measured = measureAssistantReplyRows(text, contentWidth, params.codeBlockIndent);
    if (measured > 0) {
      params.viewport.recordReplyRows(params.messageId, contentWidth, measured);
      return measured;
    }
  }
  return params.fallbackRows ?? 0;
}

export function evaluateLongAssistantReply(params: {
  readonly viewport: TranscriptViewportController | undefined;
  readonly text: string;
  readonly hasToolCalls: boolean;
  readonly messageId: string | undefined;
  readonly hasCodeBlocks: boolean;
  readonly outputPad?: number;
  readonly codeBlockIndent?: string;
}): { readonly longReply: boolean; readonly replyLines?: number } {
  const { viewport, text, hasToolCalls, messageId, hasCodeBlocks, outputPad, codeBlockIndent } = params;
  if (!viewport) return { longReply: false };
  if (!viewport.isFullscreenScrollable() || hasToolCalls || !text.trim()) {
    viewport.clearLatestReply();
    return { longReply: false };
  }
  const pad = Math.max(0, Math.floor(outputPad ?? 1));
  const contentWidth = Math.max(1, viewport.getTerminalColumns() - pad * 2);
  const replyLines =
    viewport.getReplyRows(messageId, contentWidth) ?? measureAssistantReplyRows(text, contentWidth, codeBlockIndent);
  if (replyLines <= 0) {
    viewport.clearLatestReply();
    return { longReply: false };
  }
  const longReply = replyLines >= resolveLongReplyThresholdRows(viewport.getViewportRows());
  viewport.setLatestReply({
    messageId,
    width: contentWidth,
    rowCount: replyLines,
    hasBar: hasCodeBlocks || longReply,
    outputPad: pad,
    codeBlockIndent,
    resolveText: () => text,
  });
  return longReply ? { longReply: true, replyLines } : { longReply: false };
}

export function createReplyScrollTopHandler(params: {
  readonly viewport: TranscriptViewportController;
  readonly messageId?: string;
  readonly outputPad?: number;
  readonly fallbackRows?: number;
  readonly codeBlockIndent?: string;
  readonly resolveReplyText: () => string;
}): (barWidth: number, screenY: number | undefined) => void {
  return (barWidth, screenY) => {
    const replyRows = resolveEntryReplyRows({
      viewport: params.viewport,
      messageId: params.messageId,
      barWidth,
      outputPad: params.outputPad,
      fallbackRows: params.fallbackRows,
      codeBlockIndent: params.codeBlockIndent,
      resolveReplyText: params.resolveReplyText,
    });
    params.viewport.scrollToReplyTop({ replyRows, barScreenY: screenY });
  };
}
