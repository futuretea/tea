import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
} from "../../../core/tui/action-hint.js";
import type { ExtractedCodeBlock } from "../../../core/tui/code-copy/extract.js";
import {
  type CodeBlockBarHit,
  isSameCodeBlockBarHit,
  renderCodeBlockCopyBar,
} from "../../../core/tui/code-copy/panel.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";

const COPY_FLASH_MS = 2000;

export type CodeCopyFn = (text: string) => Promise<void> | void;

type CopiedBarTarget = { readonly kind: "reply" } | { readonly kind: "copy"; readonly index: number };

export interface CopyBarComponentParams {
  readonly resolveBlocks: () => readonly ExtractedCodeBlock[];
  readonly resolveReplyText?: () => string;
  readonly displayMeta: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>;
  readonly outputPad?: number;
  readonly theme: FooterThemeAdapter;
  readonly copyFn: CodeCopyFn;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
  readonly onRequestRender: () => void;
  readonly onOpenMore: (blocks: readonly ExtractedCodeBlock[]) => void;
  readonly onCopyError: (err: unknown) => void;
  readonly onMissingReply?: () => void;
  readonly showScrollTop?: () => boolean;
  readonly showCopyReply?: boolean;
  readonly onScrollTop?: (barWidth: number, screenY: number | undefined) => void;
}

export class TeaCodeBlockCopyBarComponent {
  private hoveredHit: CodeBlockBarHit | undefined = undefined;
  private copiedTarget: CopiedBarTarget | undefined = undefined;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedWidth = -1;
  private cachedKey = "";
  private cachedLines: string[] | null = null;
  private lastHits: ReturnType<typeof renderCodeBlockCopyBar>["hits"] = [];

  constructor(private readonly params: CopyBarComponentParams) {}

  private clearFlash(): void {
    if (this.flashTimer === null) return;
    clearTimeout(this.flashTimer);
    this.params.timers.delete(this.flashTimer);
    this.flashTimer = null;
  }

  private scheduleFlashReset(): void {
    this.clearFlash();
    const timer = setTimeout(() => {
      this.params.timers.delete(timer);
      if (this.flashTimer === timer) this.flashTimer = null;
      this.copiedTarget = undefined;
      this.cachedLines = null;
      this.params.onRequestRender();
    }, COPY_FLASH_MS);
    timer.unref?.();
    this.flashTimer = timer;
    this.params.timers.add(timer);
  }

  private startCopy(target: CopiedBarTarget, payload: string): void {
    this.copiedTarget = target;
    this.cachedLines = null;
    this.scheduleFlashReset();
    void Promise.resolve()
      .then(() => this.params.copyFn(payload))
      .catch((err) => {
        this.clearFlash();
        this.copiedTarget = undefined;
        this.cachedLines = null;
        this.params.onRequestRender();
        this.params.onCopyError(err);
      });
  }

  render(width: number): string[] {
    const displayMeta = this.params.displayMeta;
    const showTop = Boolean(this.params.showScrollTop?.());
    const showReply = this.params.showCopyReply === true;
    const hoverKey = this.hoveredHit ? (this.hoveredHit.kind === "copy" ? `c:${this.hoveredHit.index}` : this.hoveredHit.kind) : "";
    const copyKey = this.copiedTarget ? (this.copiedTarget.kind === "copy" ? `c:${this.copiedTarget.index}` : "r") : "";
    const key = `${showTop ? 1 : 0}:${showReply ? 1 : 0}:${displayMeta.length}:${hoverKey}:${copyKey}:${this.params.outputPad ?? 1}`;
    if (this.cachedLines !== null && this.cachedWidth === width && this.cachedKey === key) return this.cachedLines;
    const rendered = renderCodeBlockCopyBar({
      blocks: displayMeta,
      width,
      outputPad: this.params.outputPad,
      hoveredHit: this.hoveredHit,
      copiedIndex: this.copiedTarget?.kind === "copy" ? this.copiedTarget.index : undefined,
      showScrollTop: showTop,
      showCopyReply: showReply,
      copiedReply: this.copiedTarget?.kind === "reply",
      theme: this.params.theme,
    });
    this.cachedWidth = width;
    this.cachedKey = key;
    this.cachedLines = rendered.lines;
    this.lastHits = rendered.hits;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedLines = null;
  }

  private handleHover(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const hit = findMouseHit(this.lastHits, event.x, event.y);
    if (!isSameCodeBlockBarHit(this.hoveredHit, hit)) {
      this.hoveredHit = hit;
      this.cachedLines = null;
      return { handled: true, render: true };
    }
    return hit !== undefined ? { handled: true, render: false } : undefined;
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (isPointerHoverOrPress(event)) return this.handleHover(event);
    if (!isLeftClick(event)) return undefined;
    const hit = findMouseHit(this.lastHits, event.x, event.y);
    if (!hit) return undefined;
    if (hit.kind === "top") {
      this.hoveredHit = undefined;
      this.cachedLines = null;
      this.params.onScrollTop?.(this.cachedWidth, event.screenY);
      return { handled: true, render: true };
    }
    if (hit.kind === "reply") {
      const text = this.params.resolveReplyText?.() ?? "";
      if (!text) {
        this.params.onMissingReply?.();
        return { handled: true, render: false };
      }
      this.startCopy({ kind: "reply" }, text);
      return { handled: true, render: true };
    }
    const blocks = this.params.resolveBlocks();
    if (hit.kind === "more") {
      this.hoveredHit = undefined;
      this.cachedLines = null;
      this.params.onOpenMore(blocks);
      return { handled: true, render: true };
    }
    const target = blocks[hit.index];
    if (!target) return undefined;
    this.startCopy({ kind: "copy", index: hit.index }, target.code);
    return { handled: true, render: true };
  }
}
