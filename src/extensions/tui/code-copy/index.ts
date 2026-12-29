import { type ExtensionAPI, type ExtensionContext, copyToClipboard } from "@earendil-works/pi-coding-agent";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import {
  CODEBLOCK_COPY_ENTRY_TYPE,
  type ExtractedCodeBlock,
  type SessionCodeBlockItem,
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
  type CodeBlockPickerAction,
  type CodeBlockPickerHitMap,
  CodeBlockPickerState,
  renderCodeBlockPicker,
} from "../../../core/tui/code-copy/panel.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { getSessionBranchEntries, isInteractiveTuiMode } from "../../session/branch-state.js";
import { type CodeCopyFn, TeaCodeBlockCopyBarComponent } from "./bar.js";
import {
  type TranscriptViewportController,
  createReplyScrollTopHandler,
  evaluateLongAssistantReply,
} from "../terminal-ux/viewport-scroll.js";

export type { CodeCopyFn };

interface PickerTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

interface PickerUiLike {
  custom?: <T>(
    factory: (
      tui: PickerTuiLike,
      theme: FooterThemeAdapter,
      kb: unknown,
      done: (value: T) => void,
    ) => TeaCodeBlockPickerPanel,
  ) => Promise<T | undefined>;
  select?: (title: string, options: string[]) => Promise<string | undefined>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  setStatus?: (key: string, text: string | undefined) => void;
}

export class TeaCodeBlockPickerPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: CodeBlockPickerState;
  private readonly tui: PickerTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onDone: (action: CodeBlockPickerAction) => void;
  private lastHitMap: CodeBlockPickerHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private closed = false;

  constructor(
    blocks: readonly SessionCodeBlockItem[],
    title: string,
    tui: PickerTuiLike,
    theme: FooterThemeAdapter,
    onDone: (action: CodeBlockPickerAction) => void,
  ) {
    this.state = new CodeBlockPickerState(blocks, title);
    this.tui = tui;
    this.theme = theme;
    this.onDone = onDone;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      this.closeWith(action);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.scrollByDelta(event.wheelDelta)) this.tui.requestRender();
      return { handled: true };
    }
    if (typeof event.y !== "number") return undefined;
    const rowIdx = this.lastHitMap?.rowMap.get(event.y);
    if (rowIdx === undefined) return undefined;
    if (isPointerHoverOrPress(event)) {
      if (this.state.hoverRow(rowIdx)) {
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true, render: false };
    }
    if (isLeftClick(event)) {
      const action = this.state.activateRow(rowIdx);
      if (action) {
        this.closeWith(action);
        return { handled: true };
      }
    }
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderCodeBlockPicker(this.state, width, this.theme, {
      terminalRows,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {
    // Stateless per-width rendering; nothing cached.
  }

  forceClose(): void {
    this.closeWith({ kind: "cancel" });
  }

  private closeWith(action: CodeBlockPickerAction): void {
    if (this.closed) return;
    this.closed = true;
    this.onDone(action);
  }
}

function readOptionalOutputPad(options: unknown, pi?: ExtensionAPI): number | undefined {
  const optPad = (options as { outputPad?: unknown } | undefined)?.outputPad;
  const raw = typeof optPad === "number" ? optPad : (pi?.getSettings?.() as { outputPad?: unknown } | undefined)?.outputPad;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : undefined;
}

async function copyPayloadWithNotice(
  copyFn: CodeCopyFn,
  payload: string,
  label: string,
  notify?: (message: string, level?: "info" | "warning" | "error") => void,
): Promise<boolean> {
  try {
    await copyFn(payload);
    notify?.(`Copied ${label} (${payload.length} chars).`, "info");
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    notify?.(`Copy failed: ${msg}`, "error");
    return false;
  }
}

function toSessionItems(blocks: readonly ExtractedCodeBlock[]): SessionCodeBlockItem[] {
  return blocks.map((block) => ({ ...block, messageIndex: 0 }));
}

async function openFallbackSelectCodePicker(
  ui: PickerUiLike,
  blocks: readonly SessionCodeBlockItem[],
  title: string,
): Promise<CodeBlockPickerAction> {
  if (typeof ui.select !== "function" || blocks.length === 0) return { kind: "cancel" };
  const options = blocks.map((b, i) => {
    const lang = b.lang || "code";
    const preview = b.previewLine ? ` — ${b.previewLine}` : "";
    return `#${i + 1} ${lang} (${b.lineCount}L)${preview}`;
  });
  const chosen = await ui.select(title, options);
  if (!chosen) return { kind: "cancel" };
  const idx = options.indexOf(chosen);
  const picked = idx >= 0 ? blocks[idx] : undefined;
  return picked ? { kind: "copy_one", block: picked } : { kind: "cancel" };
}

async function openCodeBlockPickerPanel(params: {
  readonly ctx: ExtensionContext;
  readonly blocks: readonly SessionCodeBlockItem[];
  readonly title: string;
  readonly copyFn: CodeCopyFn;
  readonly setActiveCloser: (close: () => void) => void;
  readonly clearActiveCloser: (close: () => void) => void;
}): Promise<void> {
  const { ctx, blocks, title, copyFn, setActiveCloser, clearActiveCloser } = params;
  const ui = ctx.ui as PickerUiLike | undefined;
  if (!ui) return;
  if (blocks.length === 0) {
    ui.notify?.("No fenced code blocks in recent assistant messages.", "info");
    return;
  }
  let action: CodeBlockPickerAction | undefined;
  if (!isInteractiveTuiMode(ctx) || typeof ui.custom !== "function") {
    action = await openFallbackSelectCodePicker(ui, blocks, title);
  } else {
    let ownedCloser: (() => void) | null = null;
    try {
      action = await ui.custom<CodeBlockPickerAction>((tui, theme, _kb, done) => {
        const panel = new TeaCodeBlockPickerPanel(blocks, title, tui, theme, done);
        const closer = () => panel.forceClose();
        ownedCloser = closer;
        setActiveCloser(closer);
        return panel;
      });
    } finally {
      if (ownedCloser) clearActiveCloser(ownedCloser);
    }
  }
  if (!action || action.kind === "cancel") return;
  if (action.kind === "copy_one") {
    const lang = action.block.lang || "code";
    await copyPayloadWithNotice(copyFn, action.block.code, `${lang} block #${action.block.index + 1}`, ui.notify);
    return;
  }
  const joined = action.blocks.map((b) => b.code).join("\n\n");
  const noun = action.blocks.length === 1 ? "code block" : "code blocks";
  await copyPayloadWithNotice(copyFn, joined, `${action.blocks.length} ${noun}`, ui.notify);
}

async function handleCodeSlashCommand(
  args: string,
  ctx: ExtensionContext,
  runtime: CopyExtensionRuntime,
  copyFn: CodeCopyFn,
): Promise<void> {
  const ui = ctx.ui as PickerUiLike | undefined;
  const trimmed = args.trim().toLowerCase();
  const blocks = collectSessionCodeBlocks(getSessionBranchEntries(ctx));
  if (blocks.length === 0) {
    ui?.notify?.("No fenced code blocks in recent assistant messages.", "info");
    return;
  }
  const latestMsgIndex = blocks[0]!.messageIndex;
  const latestBlocks = blocks.filter((b) => b.messageIndex === latestMsgIndex);
  if (trimmed === "all") {
    const joined = latestBlocks.map((b) => b.code).join("\n\n");
    const noun = latestBlocks.length === 1 ? "code block" : "code blocks";
    await copyPayloadWithNotice(copyFn, joined, `${latestBlocks.length} ${noun}`, ui?.notify);
    return;
  }
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    const picked = latestBlocks[idx] ?? blocks[idx];
    if (!picked) {
      const scope =
        blocks.length > latestBlocks.length
          ? `${latestBlocks.length} in latest reply, ${blocks.length} total`
          : `${latestBlocks.length} available`;
      ui?.notify?.(`Code block #${trimmed} not found (${scope}).`, "warning");
      return;
    }
    const lang = picked.lang || "code";
    await copyPayloadWithNotice(copyFn, picked.code, `${lang} block #${picked.index + 1}`, ui?.notify);
    return;
  }
  if (trimmed.length > 0) {
    ui?.notify?.("Usage: /code [number | all]", "warning");
    return;
  }
  if (runtime.activePanelCloser) return;
  await openCodeBlockPickerPanel({
    ctx,
    blocks,
    title: "Code Blocks",
    copyFn,
    setActiveCloser: (close) => { runtime.activePanelCloser = close; },
    clearActiveCloser: (close) => { if (runtime.activePanelCloser === close) runtime.activePanelCloser = null; },
  });
}

interface CopyExtensionRuntime {
  activeCtx: ExtensionContext | null;
  activePanelCloser: (() => void) | null;
  readonly liveEntryBlocks: WeakMap<object, readonly ExtractedCodeBlock[]>;
  readonly liveEntryText: WeakMap<object, string>;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
}

function requestPassiveRender(runtime: CopyExtensionRuntime): void {
  const ui = runtime.activeCtx?.ui as PickerUiLike | undefined;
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

function openMoreFromCopyBar(
  runtime: CopyExtensionRuntime,
  blocks: readonly ExtractedCodeBlock[],
  copyFn: CodeCopyFn,
): void {
  if (!runtime.activeCtx || runtime.activePanelCloser) return;
  const items =
    blocks.length > 0 ? toSessionItems(blocks) : collectSessionCodeBlocks(getSessionBranchEntries(runtime.activeCtx));
  void openCodeBlockPickerPanel({
    ctx: runtime.activeCtx,
    blocks: items,
    title: "Code Blocks",
    copyFn,
    setActiveCloser: (close) => { runtime.activePanelCloser = close; },
    clearActiveCloser: (close) => { if (runtime.activePanelCloser === close) runtime.activePanelCloser = null; },
  });
}

function buildCopyBarComponent(
  pi: ExtensionAPI, runtime: CopyExtensionRuntime, copyFn: CodeCopyFn, viewport: TranscriptViewportController | undefined,
  entry: { readonly id?: string; readonly data?: unknown }, options: unknown, theme: FooterThemeAdapter,
): TeaCodeBlockCopyBarComponent | undefined {
  const parsed = parseCodeBlockCopyEntryData(entry.data);
  if (!parsed) return undefined;
  const canMountScrollTop = Boolean(parsed.longReply && viewport?.shouldMountLongReplyBar());
  const canCopyReply = parsed.copyReply === true;
  if (parsed.count === 0 && !canMountScrollTop && !canCopyReply) return undefined;
  const outputPad = readOptionalOutputPad(options, pi);
  const displayMeta = Array.from({ length: parsed.count }, (_, i) => ({ lang: parsed.langs[i] ?? "", lineCount: parsed.lineCounts[i] ?? 1 }));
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
    displayMeta, outputPad, theme, copyFn, timers: runtime.timers,
    onRequestRender: () => requestPassiveRender(runtime),
    onOpenMore: (blocks) => openMoreFromCopyBar(runtime, blocks, copyFn),
    showScrollTop: () => Boolean(parsed.longReply && viewport?.isFullscreenScrollable()),
    showCopyReply: canCopyReply,
    onScrollTop,
    onMissingReply: () => runtime.activeCtx?.ui?.notify?.("Reply text is no longer available on this branch.", "warning"),
    onCopyError: (err) => runtime.activeCtx?.ui?.notify?.(`Copy failed: ${err instanceof Error ? err.message : String(err)}`, "error"),
  });
}

function registerCopyBarEntryRenderer(
  pi: ExtensionAPI, runtime: CopyExtensionRuntime, copyFn: CodeCopyFn, viewport?: TranscriptViewportController,
): void {
  if (typeof pi.registerEntryRenderer !== "function") return;
  pi.registerEntryRenderer(CODEBLOCK_COPY_ENTRY_TYPE, (entry, options, theme) =>
    buildCopyBarComponent(pi, runtime, copyFn, viewport, entry, options, theme),
  );
}

function registerCodeSlashCommand(pi: ExtensionAPI, runtime: CopyExtensionRuntime, copyFn: CodeCopyFn): void {
  if (typeof pi.registerCommand !== "function") return;
  const items = [
    { value: "1", label: "1", description: "Copy first code block from latest reply" },
    { value: "all", label: "all", description: "Copy all code blocks from latest reply" },
  ];
  pi.registerCommand("code", {
    description: "Preview and copy fenced code blocks from assistant replies: /code [number | all]",
    getArgumentCompletions: (prefix) => {
      const q = prefix.trim().toLowerCase();
      return q ? items.filter((item) => item.value.startsWith(q)) : items;
    },
    handler: async (args, ctx) => { runtime.activeCtx = ctx; await handleCodeSlashCommand(args, ctx, runtime, copyFn); },
  });
}

export function registerCodeBlockCopyExtension(
  pi: ExtensionAPI, copyFn: CodeCopyFn = copyToClipboard, viewport?: TranscriptViewportController,
): void {
  const runtime: CopyExtensionRuntime = {
    activeCtx: null, activePanelCloser: null, liveEntryBlocks: new WeakMap(), liveEntryText: new WeakMap(), timers: new Set(),
  };
  const resetUi = (ctx: ExtensionContext | null) => {
    runtime.activePanelCloser?.();
    runtime.activePanelCloser = null;
    for (const timer of runtime.timers) clearTimeout(timer);
    runtime.timers.clear();
    runtime.activeCtx = ctx;
  };
  registerCopyBarEntryRenderer(pi, runtime, copyFn, viewport);
  registerCodeSlashCommand(pi, runtime, copyFn);
  pi.on("session_start", (_event, ctx) => resetUi(ctx));
  pi.on("session_tree", (_event, ctx) => resetUi(ctx));
  pi.on("session_compact", (_event, ctx) => resetUi(ctx));
  pi.on("session_shutdown", () => resetUi(null));
  pi.on("turn_end", (event, ctx) => {
    runtime.activeCtx = ctx;
    if (!isInteractiveTuiMode(ctx)) return;
    const ev = event as { message?: { role?: unknown; content?: unknown }; messageEntryId?: unknown } | undefined;
    if (ev?.message?.role !== "assistant") return;
    const text = extractAssistantMessageText(ev.message.content);
    const blocks = extractFencedCodeBlocks(text);
    const hasToolCalls = hasAssistantToolCalls(ev.message.content);
    const copyReply = !hasToolCalls && text.trim().length > 0;
    const messageId = typeof ev.messageEntryId === "string" && ev.messageEntryId.trim() ? ev.messageEntryId.trim() : undefined;
    const replyInfo = evaluateLongAssistantReply({
      viewport, text, hasToolCalls, messageId, hasCodeBlocks: blocks.length > 0, hasActionBar: blocks.length > 0 || copyReply,
      outputPad: readOptionalOutputPad(undefined, pi), codeBlockIndent: pi.getSettings?.().markdown?.codeBlockIndent,
    });
    if (blocks.length === 0 && !replyInfo.longReply && !copyReply) return;
    const entryData = buildCodeBlockCopyEntryData(blocks, messageId, { ...replyInfo, copyReply });
    if (blocks.length > 0) runtime.liveEntryBlocks.set(entryData, blocks);
    if (copyReply) runtime.liveEntryText.set(entryData, text);
    pi.appendEntry(CODEBLOCK_COPY_ENTRY_TYPE, entryData);
  });
}
