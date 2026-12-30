import { type ExtensionAPI, type ExtensionContext, copyToClipboard } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { type ImageCopyFn, copyImageToClipboard } from "../../../core/tui/code-copy/clipboard-image.js";
import {
  CODEBLOCK_COPY_ENTRY_TYPE,
  type ExtractedCodeBlock,
  buildCodeBlockCopyEntryData,
  collectSessionCodeBlocks,
  extractAssistantMessageText,
  extractAssistantTextForCopyEntry,
  extractBlocksForCopyEntry,
  extractFencedCodeBlocks,
  hasAssistantToolCalls,
  parseCodeBlockCopyEntryData,
} from "../../../core/tui/code-copy/extract.js";
import {
  type ExtractedImage,
  collectSessionImages,
  extractImagesForCopyEntry,
  extractImagesForTurnEnd,
  hasPotentialImagesForTurnEnd,
} from "../../../core/tui/code-copy/extract-images.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { getSessionBranchEntries, isInteractiveTuiMode } from "../../session/branch-state.js";
import { type CodeCopyFn, TeaCodeBlockCopyBarComponent } from "./bar.js";
import {
  TeaCodeBlockPickerPanel,
  handleCodeSlashCommand,
  openCodeBlockPickerPanel,
  toSessionCodeItems,
} from "./code-picker-host.js";
import {
  TeaImagePickerPanel,
  buildImageExtractOptions,
  copyExtractedImage,
  handleImageSlashCommand,
  openImagePickerPanel,
  toSessionImageItems,
} from "./image-picker-host.js";
import {
  type TranscriptViewportController,
  createReplyScrollTopHandler,
  evaluateLongAssistantReply,
} from "../terminal-ux/viewport-scroll.js";

export type { CodeCopyFn, ImageCopyFn };
export { TeaCodeBlockPickerPanel, TeaImagePickerPanel };

export interface ReplyTranslateHook {
  readonly isEnabled: (ctx: ExtensionContext | null) => boolean;
  readonly onTranslate: (ctx: ExtensionContext, args: { readonly text: string; readonly messageId?: string }) => Promise<void> | void;
}

interface PassiveRenderUiLike {
  setStatus?: (key: string, text: string | undefined) => void;
}

interface CopyExtensionRuntime {
  activeCtx: ExtensionContext | null;
  activePanelCloser: (() => void) | null;
  readonly liveEntryBlocks: WeakMap<object, readonly ExtractedCodeBlock[]>;
  readonly liveEntryText: WeakMap<object, string>;
  readonly liveEntryImages: WeakMap<object, readonly ExtractedImage[]>;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
}

function readOptionalOutputPad(options: unknown, pi?: ExtensionAPI): number | undefined {
  const optPad = (options as { outputPad?: unknown } | undefined)?.outputPad;
  const raw = typeof optPad === "number" ? optPad : (pi?.getSettings?.() as { outputPad?: unknown } | undefined)?.outputPad;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : undefined;
}

function requestPassiveRender(runtime: CopyExtensionRuntime): void {
  const ui = runtime.activeCtx?.ui as PassiveRenderUiLike | undefined;
  ui?.setStatus?.("__tea_codeblock_copy", undefined);
}

function createEntryTextResolver(
  runtime: CopyExtensionRuntime,
  entry: { readonly id?: string; readonly data?: unknown },
  messageId: string | undefined,
): () => string {
  return () => {
    const dataObj = entry.data && typeof entry.data === "object" ? entry.data : undefined;
    const cached = dataObj ? runtime.liveEntryText.get(dataObj) : undefined;
    if (cached) return cached;
    if (!runtime.activeCtx) return "";
    const text = extractAssistantTextForCopyEntry(getSessionBranchEntries(runtime.activeCtx), entry.id, messageId);
    if (dataObj && text) runtime.liveEntryText.set(dataObj, text);
    return text;
  };
}

function createEntryBlockResolver(
  runtime: CopyExtensionRuntime,
  entry: { readonly id?: string; readonly data?: unknown },
  messageId: string | undefined,
): () => readonly ExtractedCodeBlock[] {
  return () => {
    const dataObj = entry.data && typeof entry.data === "object" ? entry.data : undefined;
    const cached = dataObj ? runtime.liveEntryBlocks.get(dataObj) : undefined;
    if (cached && cached.length > 0) return cached;
    if (!runtime.activeCtx) return [];
    const extracted = extractBlocksForCopyEntry(getSessionBranchEntries(runtime.activeCtx), entry.id, messageId);
    if (dataObj && extracted.length > 0) runtime.liveEntryBlocks.set(dataObj, extracted);
    return extracted;
  };
}

function createEntryImageResolver(
  runtime: CopyExtensionRuntime,
  entry: { readonly id?: string; readonly data?: unknown },
  messageId: string | undefined,
  env: NodeJS.ProcessEnv,
): () => readonly ExtractedImage[] {
  return () => {
    const dataObj = entry.data && typeof entry.data === "object" ? entry.data : undefined;
    const cached = dataObj ? runtime.liveEntryImages.get(dataObj) : undefined;
    if (cached && cached.length > 0) return cached;
    if (!runtime.activeCtx) return [];
    const extracted = extractImagesForCopyEntry(
      getSessionBranchEntries(runtime.activeCtx),
      entry.id,
      messageId,
      buildImageExtractOptions(runtime.activeCtx, env),
    );
    if (dataObj && extracted.length > 0) runtime.liveEntryImages.set(dataObj, extracted);
    return extracted;
  };
}

function openMoreFromCopyBar(
  runtime: CopyExtensionRuntime,
  blocks: readonly ExtractedCodeBlock[],
  copyFn: CodeCopyFn,
): void {
  if (!runtime.activeCtx || runtime.activePanelCloser) return;
  const items =
    blocks.length > 0 ? toSessionCodeItems(blocks) : collectSessionCodeBlocks(getSessionBranchEntries(runtime.activeCtx));
  void openCodeBlockPickerPanel({
    ctx: runtime.activeCtx,
    blocks: items,
    title: "Code Blocks",
    copyFn,
    setActiveCloser: (close) => { runtime.activePanelCloser = close; },
    clearActiveCloser: (close) => { if (runtime.activePanelCloser === close) runtime.activePanelCloser = null; },
  });
}

function openMoreImagesFromCopyBar(
  runtime: CopyExtensionRuntime,
  images: readonly ExtractedImage[],
  copyImageFn: ImageCopyFn,
  env: NodeJS.ProcessEnv,
): void {
  if (!runtime.activeCtx || runtime.activePanelCloser) return;
  const items =
    images.length > 0
      ? toSessionImageItems(images)
      : collectSessionImages(getSessionBranchEntries(runtime.activeCtx), buildImageExtractOptions(runtime.activeCtx, env));
  void openImagePickerPanel({
    ctx: runtime.activeCtx,
    images: items,
    title: "Reply Images",
    copyImageFn,
    env,
    setActiveCloser: (close) => { runtime.activePanelCloser = close; },
    clearActiveCloser: (close) => { if (runtime.activePanelCloser === close) runtime.activePanelCloser = null; },
  });
}

function buildBarDisplayMeta(parsed: NonNullable<ReturnType<typeof parseCodeBlockCopyEntryData>>) {
  const displayMeta = Array.from({ length: parsed.count }, (_, i) => ({
    lang: parsed.langs[i] ?? "",
    lineCount: parsed.lineCounts[i] ?? 1,
  }));
  const imageMeta = Array.from({ length: parsed.imageCount ?? 0 }, (_, i) => ({
    label: parsed.imageLabels?.[i] ?? "img",
    mimeType: parsed.imageMimes?.[i] ?? "image/png",
  }));
  return { displayMeta, imageMeta };
}

function buildReplyTranslateOptions(
  runtime: CopyExtensionRuntime,
  canCopyReply: boolean,
  messageId: string | undefined,
  translateReply: ReplyTranslateHook | undefined,
) {
  if (!canCopyReply || !translateReply) return {};
  return {
    showTranslateReply: () => translateReply.isEnabled(runtime.activeCtx),
    onTranslateReply: (text: string) => {
      if (!runtime.activeCtx) return;
      void Promise.resolve(translateReply.onTranslate(runtime.activeCtx, { text, messageId })).catch(() => {});
    },
  };
}

function buildCopyBarComponent(
  pi: ExtensionAPI,
  runtime: CopyExtensionRuntime,
  copyFn: CodeCopyFn,
  copyImageFn: ImageCopyFn,
  env: NodeJS.ProcessEnv,
  viewport: TranscriptViewportController | undefined,
  translateReply: ReplyTranslateHook | undefined,
  entry: { readonly id?: string; readonly data?: unknown },
  options: unknown,
  theme: FooterThemeAdapter,
): TeaCodeBlockCopyBarComponent | undefined {
  const parsed = parseCodeBlockCopyEntryData(entry.data);
  if (!parsed) return undefined;
  const canMountScrollTop = Boolean(parsed.longReply && viewport?.shouldMountLongReplyBar());
  const canCopyReply = parsed.copyReply === true;
  const { displayMeta, imageMeta } = buildBarDisplayMeta(parsed);
  if (displayMeta.length === 0 && imageMeta.length === 0 && !canMountScrollTop && !canCopyReply) return undefined;
  const outputPad = readOptionalOutputPad(options, pi);
  const codeBlockIndent = pi.getSettings?.().markdown?.codeBlockIndent;
  const resolveReplyText = createEntryTextResolver(runtime, entry, parsed.messageId);
  const onScrollTop = viewport
    ? createReplyScrollTopHandler({
        viewport, messageId: parsed.messageId, outputPad, fallbackRows: parsed.replyLines, codeBlockIndent, resolveReplyText,
      })
    : undefined;
  return new TeaCodeBlockCopyBarComponent({
    resolveBlocks: createEntryBlockResolver(runtime, entry, parsed.messageId),
    resolveReplyText,
    resolveImages: createEntryImageResolver(runtime, entry, parsed.messageId, env),
    displayMeta, imageMeta, outputPad, theme, copyFn,
    copyImageFn: async (img) => { await copyExtractedImage(img, copyImageFn, runtime.activeCtx, env); },
    timers: runtime.timers,
    onRequestRender: () => requestPassiveRender(runtime),
    onOpenMore: (blocks) => openMoreFromCopyBar(runtime, blocks, copyFn),
    onOpenMoreImages: (images) => openMoreImagesFromCopyBar(runtime, images, copyImageFn, env),
    showScrollTop: () => Boolean(parsed.longReply && viewport?.isFullscreenScrollable()),
    showCopyReply: canCopyReply,
    ...buildReplyTranslateOptions(runtime, canCopyReply, parsed.messageId, translateReply),
    onScrollTop,
    onMissingReply: () => runtime.activeCtx?.ui?.notify?.("Reply text is no longer available on this branch.", "warning"),
    onMissingImage: () => runtime.activeCtx?.ui?.notify?.("Image is no longer available on this branch.", "warning"),
    onCopyError: (err) => runtime.activeCtx?.ui?.notify?.(`Copy failed: ${sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || "Unknown error."}`, "error"),
    onImageCopyError: (err) => runtime.activeCtx?.ui?.notify?.(`Copy image failed: ${sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || "Unknown error."}`, "error"),
  });
}

function registerCodeAndImageCommands(
  pi: ExtensionAPI,
  runtime: CopyExtensionRuntime,
  copyFn: CodeCopyFn,
  copyImageFn: ImageCopyFn,
  env: NodeJS.ProcessEnv,
): void {
  if (typeof pi.registerCommand !== "function") return;
  const codeItems = [
    { value: "1", label: "1", description: "Copy first code block from latest reply" },
    { value: "all", label: "all", description: "Copy all code blocks from latest reply" },
  ];
  pi.registerCommand("code", {
    description: "Preview and copy fenced code blocks from assistant replies: /code [number | all]",
    getArgumentCompletions: (prefix) => {
      const q = prefix.trim().toLowerCase();
      return q ? codeItems.filter((item) => item.value.startsWith(q)) : codeItems;
    },
    handler: async (args, ctx) => {
      runtime.activeCtx = ctx;
      await handleCodeSlashCommand({
        args,
        ctx,
        copyFn,
        hasActivePanel: () => runtime.activePanelCloser !== null,
        setActiveCloser: (close) => { runtime.activePanelCloser = close; },
        clearActiveCloser: (close) => { if (runtime.activePanelCloser === close) runtime.activePanelCloser = null; },
      });
    },
  });

  const imageItems = [
    { value: "1", label: "1", description: "Copy first image from latest reply" },
    { value: "latest", label: "latest", description: "Copy latest image from recent replies" },
  ];
  pi.registerCommand("image", {
    description: "Browse and copy images from assistant replies and tool results: /image [number | latest]",
    getArgumentCompletions: (prefix) => {
      const q = prefix.trim().toLowerCase();
      return q ? imageItems.filter((item) => item.value.startsWith(q)) : imageItems;
    },
    handler: async (args, ctx) => {
      runtime.activeCtx = ctx;
      await handleImageSlashCommand({
        args,
        ctx,
        copyImageFn,
        env,
        hasActivePanel: () => runtime.activePanelCloser !== null,
        setActiveCloser: (close) => { runtime.activePanelCloser = close; },
        clearActiveCloser: (close) => { if (runtime.activePanelCloser === close) runtime.activePanelCloser = null; },
      });
    },
  });
}

function extractTurnEndImages(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  message: { role?: unknown; content?: unknown },
  text: string,
  hasToolCalls: boolean,
  messageId: string | undefined,
): ExtractedImage[] {
  if (hasToolCalls) return [];
  const branchEntries = getSessionBranchEntries(ctx);
  if (!hasPotentialImagesForTurnEnd(branchEntries, text, messageId, message)) return [];
  return extractImagesForTurnEnd(branchEntries, message.content, messageId, buildImageExtractOptions(ctx, env), message);
}

function recordAndAppendCopyEntry(
  pi: ExtensionAPI,
  runtime: CopyExtensionRuntime,
  args: {
    readonly blocks: readonly ExtractedCodeBlock[];
    readonly images: readonly ExtractedImage[];
    readonly text: string;
    readonly copyReply: boolean;
    readonly messageId: string | undefined;
    readonly replyInfo: { readonly longReply: boolean; readonly replyLines?: number };
  },
): void {
  const { blocks, images, text, copyReply, messageId, replyInfo } = args;
  const imageMeta = images.length > 0 ? images.map((img) => ({ label: img.label, mimeType: img.mimeType })) : undefined;
  const entryData = buildCodeBlockCopyEntryData(blocks, messageId, {
    ...replyInfo,
    copyReply,
    ...(imageMeta ? { images: imageMeta } : {}),
  });
  if (blocks.length > 0) runtime.liveEntryBlocks.set(entryData, blocks);
  if (copyReply) runtime.liveEntryText.set(entryData, text);
  if (images.length > 0) runtime.liveEntryImages.set(entryData, images);
  pi.appendEntry(CODEBLOCK_COPY_ENTRY_TYPE, entryData);
}

function handleCopyExtensionTurnEnd(
  pi: ExtensionAPI,
  runtime: CopyExtensionRuntime,
  viewport: TranscriptViewportController | undefined,
  env: NodeJS.ProcessEnv,
  event: unknown,
  ctx: ExtensionContext,
): void {
  runtime.activeCtx = ctx;
  if (!isInteractiveTuiMode(ctx)) return;
  const ev = event as { message?: { role?: unknown; content?: unknown }; messageEntryId?: unknown } | undefined;
  if (ev?.message?.role !== "assistant") return;
  const text = extractAssistantMessageText(ev.message.content);
  const blocks = extractFencedCodeBlocks(text);
  const hasToolCalls = hasAssistantToolCalls(ev.message.content);
  const copyReply = !hasToolCalls && text.trim().length > 0;
  const messageId = typeof ev.messageEntryId === "string" ? (ev.messageEntryId.trim() || undefined) : undefined;
  const images = extractTurnEndImages(ctx, env, ev.message, text, hasToolCalls, messageId);
  const hasActionBar = blocks.length > 0 || images.length > 0 || copyReply;
  const replyInfo = evaluateLongAssistantReply({
    viewport,
    text,
    hasToolCalls,
    messageId,
    hasCodeBlocks: blocks.length > 0,
    hasActionBar,
    outputPad: readOptionalOutputPad(undefined, pi),
    codeBlockIndent: pi.getSettings?.().markdown?.codeBlockIndent,
  });
  if (!hasActionBar && !replyInfo.longReply) return;
  recordAndAppendCopyEntry(pi, runtime, { blocks, images, text, copyReply, messageId, replyInfo });
}

export function registerCodeBlockCopyExtension(
  pi: ExtensionAPI,
  copyFn: CodeCopyFn = copyToClipboard,
  viewport?: TranscriptViewportController,
  copyImageFn: ImageCopyFn = copyImageToClipboard,
  env: NodeJS.ProcessEnv = process.env,
  translateReply?: ReplyTranslateHook,
): void {
  const runtime: CopyExtensionRuntime = {
    activeCtx: null,
    activePanelCloser: null,
    liveEntryBlocks: new WeakMap(),
    liveEntryText: new WeakMap(),
    liveEntryImages: new WeakMap(),
    timers: new Set(),
  };
  const resetUi = (ctx: ExtensionContext | null) => {
    runtime.activePanelCloser?.();
    runtime.activePanelCloser = null;
    for (const timer of runtime.timers) clearTimeout(timer);
    runtime.timers.clear();
    runtime.activeCtx = ctx;
  };
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer(CODEBLOCK_COPY_ENTRY_TYPE, (entry, options, theme) =>
      buildCopyBarComponent(pi, runtime, copyFn, copyImageFn, env, viewport, translateReply, entry, options, theme),
    );
  }
  registerCodeAndImageCommands(pi, runtime, copyFn, copyImageFn, env);
  pi.on("session_start", (_event, ctx) => resetUi(ctx));
  pi.on("session_tree", (_event, ctx) => resetUi(ctx));
  pi.on("session_compact", (_event, ctx) => resetUi(ctx));
  pi.on("session_shutdown", () => resetUi(null));
  pi.on("turn_end", (event, ctx) => handleCopyExtensionTurnEnd(pi, runtime, viewport, env, event, ctx));
}
