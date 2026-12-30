import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import {
  type ExtractedCodeBlock,
  type SessionCodeBlockItem,
  collectSessionCodeBlocks,
} from "../../../core/tui/code-copy/extract.js";
import {
  type CodeBlockPickerAction,
  type CodeBlockPickerHitMap,
  CodeBlockPickerState,
  renderCodeBlockPicker,
} from "../../../core/tui/code-copy/panel.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { getSessionBranchEntries, isInteractiveTuiMode } from "../../session/branch-state.js";
import type { CodeCopyFn } from "./bar.js";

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

export function toSessionCodeItems(blocks: readonly ExtractedCodeBlock[]): SessionCodeBlockItem[] {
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

export async function openCodeBlockPickerPanel(params: {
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

export async function handleCodeSlashCommand(params: {
  readonly args: string;
  readonly ctx: ExtensionContext;
  readonly copyFn: CodeCopyFn;
  readonly hasActivePanel: () => boolean;
  readonly setActiveCloser: (close: () => void) => void;
  readonly clearActiveCloser: (close: () => void) => void;
}): Promise<void> {
  const { args, ctx, copyFn, hasActivePanel, setActiveCloser, clearActiveCloser } = params;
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
  if (hasActivePanel()) return;
  await openCodeBlockPickerPanel({
    ctx,
    blocks,
    title: "Code Blocks",
    copyFn,
    setActiveCloser,
    clearActiveCloser,
  });
}
