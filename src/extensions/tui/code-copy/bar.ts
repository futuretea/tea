import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
} from "../../../core/tui/action-hint.js";
import type { ExtractedCodeBlock } from "../../../core/tui/code-copy/extract.js";
import type { ExtractedImage, ImageBarMeta } from "../../../core/tui/code-copy/image-io.js";
import {
  type CodeBlockBarHit,
  isSameCodeBlockBarHit,
  renderCodeBlockCopyBar,
} from "../../../core/tui/code-copy/panel.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";

const COPY_FLASH_MS = 2000;

export type CodeCopyFn = (text: string) => Promise<void> | void;
export type BarImageCopyFn = (image: ExtractedImage) => Promise<void> | void;

type CopiedBarTarget =
  | { readonly kind: "reply" }
  | { readonly kind: "copy"; readonly index: number }
  | { readonly kind: "image"; readonly index: number };

export interface CopyBarComponentParams {
  readonly resolveBlocks: () => readonly ExtractedCodeBlock[];
  readonly resolveReplyText?: () => string;
  readonly resolveImages?: () => readonly ExtractedImage[];
  readonly displayMeta: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>;
  readonly imageMeta?: readonly ImageBarMeta[];
  readonly outputPad?: number;
  readonly theme: FooterThemeAdapter;
  readonly copyFn: CodeCopyFn;
  readonly copyImageFn?: BarImageCopyFn;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
  readonly onRequestRender: () => void;
  readonly onOpenMore: (blocks: readonly ExtractedCodeBlock[]) => void;
  readonly onOpenMoreImages?: (images: readonly ExtractedImage[]) => void;
  readonly onCopyError: (err: unknown) => void;
  readonly onImageCopyError?: (err: unknown) => void;
  readonly onMissingReply?: () => void;
  readonly onMissingImage?: () => void;
  readonly showScrollTop?: () => boolean;
  readonly showCopyReply?: boolean;
  readonly showTranslateReply?: () => boolean;
  readonly onTranslateReply?: (text: string) => void;
  readonly onScrollTop?: (barWidth: number, screenY: number | undefined) => void;
}

function encodeBarHitKey(hit: CodeBlockBarHit | undefined): string {
  if (!hit) return "";
  if (hit.kind === "copy") return `c:${hit.index}`;
  if (hit.kind === "image") return `i:${hit.index}`;
  return hit.kind;
}

function encodeCopiedKey(target: CopiedBarTarget | undefined): string {
  if (!target) return "";
  if (target.kind === "copy") return `c:${target.index}`;
  if (target.kind === "image") return `i:${target.index}`;
  return "r";
}

function resolveImageForBarSlot(
  images: readonly ExtractedImage[],
  imageMeta: readonly ImageBarMeta[],
  index: number,
): ExtractedImage | undefined {
  if (images.length === imageMeta.length) return images[index];
  const expected = imageMeta[index];
  if (!expected) return images[index];
  let occurrence = 0;
  for (let i = 0; i < index; i += 1) {
    const prev = imageMeta[i];
    if (prev && prev.label === expected.label && prev.mimeType === expected.mimeType) occurrence += 1;
  }
  let matched = 0;
  for (const img of images) {
    if (img.label !== expected.label || img.mimeType !== expected.mimeType) continue;
    if (matched === occurrence) return img;
    matched += 1;
  }
  return undefined;
}

export class TeaCodeBlockCopyBarComponent {
  private hoveredHit: CodeBlockBarHit | undefined = undefined;
  private copiedTarget: CopiedBarTarget | undefined = undefined;
  private copySeq = 0;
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

  private startAsyncCopy(
    target: CopiedBarTarget,
    runCopy: () => Promise<void> | void,
    onError: (err: unknown) => void,
  ): void {
    const seq = ++this.copySeq;
    this.copiedTarget = target;
    this.cachedLines = null;
    this.scheduleFlashReset();
    void Promise.resolve()
      .then(() => runCopy())
      .catch((err) => {
        if (this.copySeq === seq) {
          this.clearFlash();
          this.copiedTarget = undefined;
          this.cachedLines = null;
          this.params.onRequestRender();
        }
        onError(err);
      });
  }

  render(width: number): string[] {
    const displayMeta = this.params.displayMeta;
    const imageMeta = this.params.imageMeta ?? [];
    const showTop = Boolean(this.params.showScrollTop?.());
    const showReply = this.params.showCopyReply === true;
    const showTranslate = Boolean(this.params.showTranslateReply?.());
    const key = [
      showTop ? 1 : 0,
      showReply ? 1 : 0,
      showTranslate ? 1 : 0,
      imageMeta.length,
      displayMeta.length,
      encodeBarHitKey(this.hoveredHit),
      encodeCopiedKey(this.copiedTarget),
      this.params.outputPad ?? 1,
    ].join(":");
    if (this.cachedLines !== null && this.cachedWidth === width && this.cachedKey === key) return this.cachedLines;
    const rendered = renderCodeBlockCopyBar({
      blocks: displayMeta,
      images: imageMeta,
      width,
      outputPad: this.params.outputPad,
      hoveredHit: this.hoveredHit,
      copiedIndex: this.copiedTarget?.kind === "copy" ? this.copiedTarget.index : undefined,
      copiedImageIndex: this.copiedTarget?.kind === "image" ? this.copiedTarget.index : undefined,
      showScrollTop: showTop,
      showCopyReply: showReply,
      copiedReply: this.copiedTarget?.kind === "reply",
      showTranslateReply: showTranslate,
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

  private handleImageClick(index: number): TuiMouseResultLike {
    const images = this.params.resolveImages?.() ?? [];
    const target = resolveImageForBarSlot(images, this.params.imageMeta ?? [], index);
    if (!target || !this.params.copyImageFn) {
      this.params.onMissingImage?.();
      return { handled: true, render: false };
    }
    const copyImage = this.params.copyImageFn;
    this.startAsyncCopy(
      { kind: "image", index },
      () => copyImage(target),
      this.params.onImageCopyError ?? this.params.onCopyError,
    );
    return { handled: true, render: true };
  }

  private handleCodeClick(index: number): TuiMouseResultLike | undefined {
    const target = this.params.resolveBlocks()[index];
    if (!target) return undefined;
    this.startAsyncCopy({ kind: "copy", index }, () => this.params.copyFn(target.code), this.params.onCopyError);
    return { handled: true, render: true };
  }

  private handleClickHit(hit: CodeBlockBarHit, event: TuiMouseEventLike): TuiMouseResultLike | undefined {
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
      this.startAsyncCopy({ kind: "reply" }, () => this.params.copyFn(text), this.params.onCopyError);
      return { handled: true, render: true };
    }
    if (hit.kind === "translate") {
      const text = this.params.resolveReplyText?.() ?? "";
      if (!text) {
        this.params.onMissingReply?.();
        return { handled: true, render: false };
      }
      this.hoveredHit = undefined;
      this.cachedLines = null;
      this.params.onTranslateReply?.(text);
      return { handled: true, render: true };
    }
    if (hit.kind === "more_images") {
      this.hoveredHit = undefined;
      this.cachedLines = null;
      this.params.onOpenMoreImages?.(this.params.resolveImages?.() ?? []);
      return { handled: true, render: true };
    }
    if (hit.kind === "image") return this.handleImageClick(hit.index);
    if (hit.kind === "more") {
      this.hoveredHit = undefined;
      this.cachedLines = null;
      this.params.onOpenMore(this.params.resolveBlocks());
      return { handled: true, render: true };
    }
    return this.handleCodeClick(hit.index);
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (isPointerHoverOrPress(event)) return this.handleHover(event);
    if (!isLeftClick(event)) return undefined;
    const hit = findMouseHit(this.lastHits, event.x, event.y);
    return hit ? this.handleClickHit(hit, event) : undefined;
  }
}
