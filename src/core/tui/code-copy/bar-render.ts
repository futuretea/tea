import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import type { MouseHitBox } from "../action-hint.js";
import { type ImageBarMeta, sanitizeImageLabel, shortImageMimeLabel } from "./image-io.js";

const MAX_INLINE_COPY_BUTTONS = 3;
const MAX_INLINE_IMAGE_BUTTONS = 2;
const MAX_CHIP_IMAGE_LABEL = 16;

export type CodeBlockBarHit =
  | { readonly kind: "top" }
  | { readonly kind: "reply" }
  | { readonly kind: "translate" }
  | { readonly kind: "image"; readonly index: number }
  | { readonly kind: "more_images" }
  | { readonly kind: "copy"; readonly index: number }
  | { readonly kind: "more" };

export interface CodeBlockCopyBarRenderResult {
  readonly lines: string[];
  readonly hits: readonly MouseHitBox<CodeBlockBarHit>[];
}

export function isSameCodeBlockBarHit(a: CodeBlockBarHit | undefined, b: CodeBlockBarHit | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "copy" && b.kind === "copy") return a.index === b.index;
  if (a.kind === "image" && b.kind === "image") return a.index === b.index;
  return true;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatReplyCopyButtonPlain(hasOtherTargets: boolean, copied: boolean): string {
  if (copied) return hasOtherTargets ? "[copied reply ✓]" : "[copied ✓]";
  return hasOtherTargets ? "[copy reply]" : "[copy]";
}

function formatImageButtonPlain(
  image: ImageBarMeta,
  index: number,
  total: number,
  copied: boolean,
): string {
  if (copied) return total > 1 ? `[copied img #${index + 1} ✓]` : "[copied img ✓]";
  const clean = sanitizeImageLabel(image.label, shortImageMimeLabel(image.mimeType));
  const shortLabel = clean.length > MAX_CHIP_IMAGE_LABEL ? `${clean.slice(0, MAX_CHIP_IMAGE_LABEL - 1)}…` : clean;
  if (total > 1) return `[copy img #${index + 1} · ${shortLabel}]`;
  return shortLabel && shortLabel !== "img" ? `[copy img · ${shortLabel}]` : "[copy img]";
}

function formatBlockButtonPlain(
  block: { readonly lang: string; readonly lineCount: number },
  index: number,
  total: number,
  copied: boolean,
): string {
  if (copied) return total > 1 ? `[copied #${index + 1} ✓]` : "[copied ✓]";
  const lang = block.lang || "code";
  const prefix = total > 1 ? `copy #${index + 1} ` : "copy ";
  return `[${prefix}${lang} · ${block.lineCount}L]`;
}

function styleBarButton(
  plain: string,
  copied: boolean,
  hovered: boolean,
  theme: FooterThemeAdapter,
): string {
  if (copied) return theme.fg("success", plain);
  if (hovered) return theme.fg("text", plain);
  return theme.fg("dim", plain);
}

function countVisibleCopyButtons(
  blocks: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>,
  safeWidth: number,
  padLen: number,
  copiedIndex: number | undefined,
): number {
  const total = blocks.length;
  const maxDirect = Math.min(total, MAX_INLINE_COPY_BUTTONS);
  const sepW = 2;
  let shown = 0;
  let usedW = padLen;
  for (let i = 0; i < maxDirect; i += 1) {
    const plain = formatBlockButtonPlain(blocks[i]!, i, total, copiedIndex === i);
    const btnW = measureVisibleWidth(plain);
    const remainingAfter = total - (i + 1);
    const moreW = remainingAfter > 0 ? sepW + measureVisibleWidth(`[+${remainingAfter} more…]`) : 0;
    const nextW = usedW + (shown > 0 ? sepW : 0) + btnW;
    if (shown > 0 && nextW + moreW > safeWidth) break;
    usedW = nextW;
    shown = i + 1;
  }
  return shown;
}

function countVisibleImageButtons(
  images: readonly ImageBarMeta[],
  maxDirectLimit: number,
  safeWidth: number,
  startX: number,
  copiedImageIndex: number | undefined,
): number {
  const total = images.length;
  const maxDirect = Math.min(total, maxDirectLimit);
  const sepW = 2;
  let shown = 0;
  let usedW = startX;
  for (let i = 0; i < maxDirect; i += 1) {
    const plain = formatImageButtonPlain(images[i]!, i, total, copiedImageIndex === i);
    const btnW = measureVisibleWidth(plain);
    const remainingAfter = total - (i + 1);
    const moreW = remainingAfter > 0 ? sepW + measureVisibleWidth(`[+${remainingAfter} img…]`) : 0;
    const nextW = usedW + (shown > 0 ? sepW : 0) + btnW;
    if (shown > 0 && nextW + moreW > safeWidth) break;
    usedW = nextW;
    shown = i + 1;
  }
  return shown;
}

function appendBarChip(args: {
  readonly rawPlain: string;
  readonly maxBudget: number;
  readonly cursorX: number;
  readonly safeWidth: number;
  readonly copied: boolean;
  readonly hovered: boolean;
  readonly hit: CodeBlockBarHit;
  readonly theme: FooterThemeAdapter;
  readonly parts: string[];
  readonly hits: MouseHitBox<CodeBlockBarHit>[];
}): number {
  const fitted = measureVisibleWidth(args.rawPlain) <= args.maxBudget
    ? args.rawPlain
    : truncateAnsiToWidth(args.rawPlain, args.maxBudget, "…");
  const w = measureVisibleWidth(fitted);
  args.parts.push(styleBarButton(fitted, args.copied, args.hovered, args.theme));
  if (args.cursorX < args.safeWidth && w > 0) {
    args.hits.push({ row: 0, startX: args.cursorX, endX: Math.min(args.safeWidth, args.cursorX + w), value: args.hit });
  }
  return args.cursorX + w;
}

interface BarRenderCursor {
  cursorX: number;
  hasChip: boolean;
}

function appendLeadingBarChip(
  state: BarRenderCursor,
  args: {
    readonly rawPlain: string;
    readonly copied: boolean;
    readonly hit: CodeBlockBarHit;
    readonly hoveredHit?: CodeBlockBarHit;
    readonly safeWidth: number;
    readonly theme: FooterThemeAdapter;
    readonly parts: string[];
    readonly hits: MouseHitBox<CodeBlockBarHit>[];
  },
): void {
  if (state.hasChip && state.cursorX + 6 > args.safeWidth) return;
  if (state.hasChip) {
    args.parts.push("  ");
    state.cursorX += 2;
  }
  state.cursorX = appendBarChip({
    rawPlain: args.rawPlain,
    maxBudget: Math.max(1, args.safeWidth - state.cursorX),
    cursorX: state.cursorX,
    safeWidth: args.safeWidth,
    copied: args.copied,
    hovered: isSameCodeBlockBarHit(args.hoveredHit, args.hit),
    hit: args.hit,
    theme: args.theme,
    parts: args.parts,
    hits: args.hits,
  });
  state.hasChip = true;
}

function appendImageChips(
  state: BarRenderCursor,
  args: {
    readonly images: readonly ImageBarMeta[];
    readonly hasCodeBlocks: boolean;
    readonly safeWidth: number;
    readonly hoveredHit?: CodeBlockBarHit;
    readonly copiedImageIndex?: number;
    readonly theme: FooterThemeAdapter;
    readonly parts: string[];
    readonly hits: MouseHitBox<CodeBlockBarHit>[];
  },
): void {
  const { images, hasCodeBlocks, safeWidth, hoveredHit, copiedImageIndex, theme, parts, hits } = args;
  if (images.length === 0 || (state.hasChip && state.cursorX + 6 > safeWidth)) return;
  if (state.hasChip) {
    parts.push("  ");
    state.cursorX += 2;
  }
  const maxDirect = hasCodeBlocks ? 1 : MAX_INLINE_IMAGE_BUTTONS;
  const total = images.length;
  const shown = countVisibleImageButtons(images, maxDirect, safeWidth, state.cursorX, copiedImageIndex);
  const hidden = total - shown;
  const morePlain = hidden > 0 ? `[+${hidden} img…]` : "";
  const reservedMoreW = hidden > 0 ? 2 + measureVisibleWidth(morePlain) : 0;

  for (let i = 0; i < shown; i += 1) {
    if (i > 0) {
      parts.push("  ");
      state.cursorX += 2;
    }
    const copied = copiedImageIndex === i;
    const hit: CodeBlockBarHit = { kind: "image", index: i };
    const reserveTail = i === shown - 1 ? reservedMoreW : 0;
    state.cursorX = appendBarChip({
      rawPlain: formatImageButtonPlain(images[i]!, i, total, copied),
      maxBudget: Math.max(1, safeWidth - state.cursorX - reserveTail),
      cursorX: state.cursorX,
      safeWidth,
      copied,
      hovered: isSameCodeBlockBarHit(hoveredHit, hit),
      hit,
      theme,
      parts,
      hits,
    });
    state.hasChip = true;
  }

  if (hidden > 0 && state.cursorX + 2 < safeWidth) {
    parts.push("  ");
    state.cursorX += 2;
    const hit: CodeBlockBarHit = { kind: "more_images" };
    state.cursorX = appendBarChip({
      rawPlain: morePlain,
      maxBudget: Math.max(1, safeWidth - state.cursorX),
      cursorX: state.cursorX,
      safeWidth,
      copied: false,
      hovered: isSameCodeBlockBarHit(hoveredHit, hit),
      hit,
      theme,
      parts,
      hits,
    });
    state.hasChip = true;
  }
}

function appendCopyBlockChips(args: {
  readonly blocks: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>;
  readonly safeWidth: number;
  readonly cursorX: number;
  readonly hoveredHit?: CodeBlockBarHit;
  readonly copiedIndex?: number;
  readonly theme: FooterThemeAdapter;
  readonly parts: string[];
  readonly hits: MouseHitBox<CodeBlockBarHit>[];
}): void {
  const { blocks, safeWidth, hoveredHit, copiedIndex, theme, parts, hits } = args;
  let cursorX = args.cursorX;
  const total = blocks.length;
  const shown = countVisibleCopyButtons(blocks, safeWidth, cursorX, copiedIndex);
  const hidden = total - shown;
  const morePlain = hidden > 0 ? `[+${hidden} more…]` : "";
  const reservedMoreW = hidden > 0 ? 2 + measureVisibleWidth(morePlain) : 0;

  for (let i = 0; i < shown; i += 1) {
    if (i > 0) {
      parts.push("  ");
      cursorX += 2;
    }
    const copied = copiedIndex === i;
    const hit: CodeBlockBarHit = { kind: "copy", index: i };
    const reserveTail = i === shown - 1 ? reservedMoreW : 0;
    cursorX = appendBarChip({
      rawPlain: formatBlockButtonPlain(blocks[i]!, i, total, copied),
      maxBudget: Math.max(1, safeWidth - cursorX - reserveTail),
      cursorX, safeWidth, copied, hovered: isSameCodeBlockBarHit(hoveredHit, hit), hit, theme, parts, hits,
    });
  }

  if (hidden > 0 && cursorX + 2 < safeWidth) {
    parts.push("  ");
    cursorX += 2;
    const hit: CodeBlockBarHit = { kind: "more" };
    appendBarChip({
      rawPlain: morePlain,
      maxBudget: Math.max(1, safeWidth - cursorX),
      cursorX, safeWidth, copied: false, hovered: isSameCodeBlockBarHit(hoveredHit, hit), hit, theme, parts, hits,
    });
  }
}

function appendCodeBlockSection(
  state: BarRenderCursor,
  args: {
    readonly blocks: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>;
    readonly safeWidth: number;
    readonly hoveredHit?: CodeBlockBarHit;
    readonly copiedIndex?: number;
    readonly theme: FooterThemeAdapter;
    readonly parts: string[];
    readonly hits: MouseHitBox<CodeBlockBarHit>[];
  },
): void {
  if (args.blocks.length === 0 || (state.hasChip && state.cursorX + 6 > args.safeWidth)) return;
  if (state.hasChip) {
    args.parts.push("  ");
    state.cursorX += 2;
  }
  appendCopyBlockChips({
    blocks: args.blocks,
    safeWidth: args.safeWidth,
    cursorX: state.cursorX,
    hoveredHit: args.hoveredHit,
    copiedIndex: args.copiedIndex,
    theme: args.theme,
    parts: args.parts,
    hits: args.hits,
  });
}

/**
 * Renders a quiet, single-line clickable action bar placed underneath an assistant reply
 * (jump-to-top chip for long replies, full-reply copy chip, image copy chips, and/or code-block copy chips).
 */
export function renderCodeBlockCopyBar(params: {
  readonly blocks: ReadonlyArray<{ readonly lang: string; readonly lineCount: number }>;
  readonly images?: readonly ImageBarMeta[];
  readonly width: number;
  readonly outputPad?: number;
  readonly hoveredHit?: CodeBlockBarHit;
  readonly copiedIndex?: number;
  readonly copiedImageIndex?: number;
  readonly showScrollTop?: boolean;
  readonly showCopyReply?: boolean;
  readonly copiedReply?: boolean;
  readonly showTranslateReply?: boolean;
  readonly theme: FooterThemeAdapter;
}): CodeBlockCopyBarRenderResult {
  const safeWidth = Math.max(0, Math.floor(params.width));
  const showTop = params.showScrollTop === true;
  const showCopyReply = params.showCopyReply === true;
  const showTranslateReply = params.showTranslateReply === true;
  const images = params.images ?? [];
  const hasAnyChip = showTop || showCopyReply || showTranslateReply || images.length > 0 || params.blocks.length > 0;
  if (safeWidth === 0 || !hasAnyChip) return { lines: [], hits: [] };

  const rawPad = Math.max(0, Math.floor(params.outputPad ?? 1));
  const padLen = safeWidth > rawPad ? rawPad : 0;
  const parts: string[] = [" ".repeat(padLen)];
  const hits: MouseHitBox<CodeBlockBarHit>[] = [];
  const state: BarRenderCursor = { cursorX: padLen, hasChip: false };

  if (showTop) {
    appendLeadingBarChip(state, {
      rawPlain: "[↑ Top]", copied: false, hit: { kind: "top" },
      hoveredHit: params.hoveredHit, safeWidth, theme: params.theme, parts, hits,
    });
  }

  if (showCopyReply) {
    const hasOtherTargets = params.blocks.length > 0 || images.length > 0;
    appendLeadingBarChip(state, {
      rawPlain: formatReplyCopyButtonPlain(hasOtherTargets, params.copiedReply === true),
      copied: params.copiedReply === true, hit: { kind: "reply" },
      hoveredHit: params.hoveredHit, safeWidth, theme: params.theme, parts, hits,
    });
  }

  if (showTranslateReply) {
    appendLeadingBarChip(state, {
      rawPlain: "[tr]", copied: false, hit: { kind: "translate" },
      hoveredHit: params.hoveredHit, safeWidth, theme: params.theme, parts, hits,
    });
  }

  appendImageChips(state, {
    images,
    hasCodeBlocks: params.blocks.length > 0,
    safeWidth,
    hoveredHit: params.hoveredHit,
    copiedImageIndex: params.copiedImageIndex,
    theme: params.theme,
    parts,
    hits,
  });

  appendCodeBlockSection(state, {
    blocks: params.blocks,
    safeWidth,
    hoveredHit: params.hoveredHit,
    copiedIndex: params.copiedIndex,
    theme: params.theme,
    parts,
    hits,
  });

  return { lines: [clamp(parts.join(""), safeWidth)], hits };
}
