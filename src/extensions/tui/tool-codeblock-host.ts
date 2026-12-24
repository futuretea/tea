import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { isLeftClick } from "../../core/tui/action-hint.js";
import { getCodemodeCallsCacheKey } from "../../core/tui/tool-codeblock-codemode.js";
import {
  type CodeBlockTheme,
  type CopyHitRange,
  extractRawToolResultText,
  extractToolCopyableInput,
  renderToolCodeBlockCall,
  renderToolCodeBlockResult,
} from "../../core/tui/tool-codeblock-render.js";

const COPY_FLASH_DURATION_MS = 1800;
const MAX_CLIPBOARD_HISTORY = 10;

export interface MouseEventLike {
  readonly type?: string;
  readonly button?: string;
  readonly x?: number;
  readonly y?: number;
}

export interface InteractiveCodeBlockComponent {
  render(width: number): string[];
  invalidate(): void;
  handleMouse(event: MouseEventLike): { handled: boolean } | undefined;
}

export interface ToolCallRenderCache {
  width: number;
  key: string;
  args: unknown;
  lines: string[];
  copyHitRange?: CopyHitRange;
  copyPayload?: string;
}

export interface ToolCardSharedState {
  hasResult: boolean;
  callCopied: boolean;
  resultCopied: boolean;
  diffStats?: { readonly added: number; readonly removed: number };
  callTimer: ReturnType<typeof setTimeout> | null;
  resultTimer: ReturnType<typeof setTimeout> | null;
  callRenderCache?: ToolCallRenderCache;
}

export interface ToolClipboardEntry {
  readonly id: string;
  readonly toolName: string;
  commandText?: string;
  outputText?: string;
}

interface StoredClipboardEntry {
  readonly id: string;
  readonly toolName: string;
  rawArgs?: unknown;
  hasRawArgs: boolean;
  commandCached: boolean;
  commandText?: string;
  rawResult?: CodeBlockResultLike;
  rawIsPartial: boolean;
  outputCached: boolean;
  outputText?: string;
}

function hasRawResultPayload(result: CodeBlockResultLike): boolean {
  const diff = (result.details as { diff?: unknown } | undefined)?.diff;
  if (typeof diff === "string" && diff.trim().length > 0) return true;
  return result.content.some((p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0);
}

function resolveStoredCommandText(entry: StoredClipboardEntry): string | undefined {
  if (!entry.commandCached) {
    entry.commandCached = true;
    entry.commandText = entry.hasRawArgs ? extractCopyableCommandText(entry.toolName, entry.rawArgs) : undefined;
  }
  return entry.commandText;
}

function resolveStoredOutputText(entry: StoredClipboardEntry): string | undefined {
  if (!entry.outputCached) {
    entry.outputCached = true;
    if (entry.rawResult) {
      const extracted = extractRawToolResultText(entry.rawResult, entry.toolName, entry.rawIsPartial);
      if (extracted.trim().length > 0) entry.outputText = extracted;
    }
  }
  return entry.outputText;
}

export interface CodeBlockRenderContext {
  readonly toolCallId?: string;
  readonly args?: Record<string, unknown>;
  readonly state: Record<string, unknown>;
  readonly cwd: string;
  readonly isPartial: boolean;
  readonly expanded: boolean;
  readonly isError: boolean;
  readonly durationMs?: number;
  readonly outputPad: number;
  readonly invalidate?: () => void;
  readonly keyHint?: (binding: string, desc: string) => string;
}

export interface CodeBlockResultLike {
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly details?: unknown;
}

export type CopyFn = (text: string) => Promise<void> | void;

function buildCallCacheKey(
  toolName: string,
  shared: ToolCardSharedState,
  ctx: CodeBlockRenderContext,
  detailExpanded: boolean,
): string {
  const diff = shared.diffStats;
  const flags = `${Number(shared.hasResult)}${Number(shared.callCopied)}${Number(ctx.isPartial)}${Number(ctx.isError)}${Number(detailExpanded)}`;
  return `${toolName}:${flags}:${diff?.added ?? 0}:${diff?.removed ?? 0}:${ctx.durationMs ?? ""}:${ctx.outputPad}`;
}

function makeCardMouseHandler(
  getHit: () => CopyHitRange | undefined,
  getPayload: () => string | undefined,
  onCopy: (payload: string) => void,
  onCardClick?: () => boolean,
): (event: MouseEventLike) => { handled: boolean } | undefined {
  return (event: MouseEventLike) => {
    const payload = getPayload();
    if (payload && isHit(event, getHit())) {
      onCopy(payload);
      return { handled: true };
    }
    if (onCardClick && isLeftClick(event) && onCardClick()) {
      return { handled: true };
    }
    return undefined;
  };
}

function getOrCreateSharedState(ctxState: Record<string, unknown>): ToolCardSharedState {
  const existing = ctxState.__teaCodeBlockCardState as ToolCardSharedState | undefined;
  if (existing) return existing;
  const created: ToolCardSharedState = {
    hasResult: false,
    callCopied: false,
    resultCopied: false,
    callTimer: null,
    resultTimer: null,
  };
  ctxState.__teaCodeBlockCardState = created;
  return created;
}

function isHit(event: MouseEventLike, range: CopyHitRange | undefined): boolean {
  if (!range || event.type !== "click" || event.button !== "left") return false;
  if (typeof event.x !== "number" || typeof event.y !== "number") return false;
  return event.y === range.row && event.x >= range.startX && event.x < range.endX;
}

export function extractCopyableCommandText(toolName: string, args: unknown): string | undefined {
  return extractToolCopyableInput(toolName, args);
}

export class ToolCodeBlockController {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly history: StoredClipboardEntry[] = [];
  private readonly seenIds = new Set<string>();
  private readonly copyFn: CopyFn;
  private disposed = false;

  constructor(copyFn: CopyFn = copyToClipboard) {
    this.copyFn = copyFn;
  }

  recordCall(id: string, toolName: string, args: unknown): void {
    const existing = this.upsertHistory(id, toolName);
    if (!existing || (existing.hasRawArgs && existing.rawArgs === args)) return;
    existing.rawArgs = args;
    existing.hasRawArgs = true;
    existing.commandCached = false;
  }

  recordResult(id: string, toolName: string, result: CodeBlockResultLike, isPartial = false): void {
    const existing = this.upsertHistory(id, toolName);
    if (!existing) return;
    if (existing.rawResult === result && existing.rawIsPartial === isPartial) return;
    if (!hasRawResultPayload(result)) return;
    existing.rawResult = result;
    existing.rawIsPartial = isPartial;
    existing.outputCached = false;
  }

  clearHistory(): void {
    this.history.length = 0;
    this.seenIds.clear();
  }

  getLatestEntry(): ToolClipboardEntry | undefined {
    const latest = this.history.at(-1);
    if (!latest) return undefined;
    const commandText = resolveStoredCommandText(latest);
    const outputText = resolveStoredOutputText(latest);
    return {
      id: latest.id,
      toolName: latest.toolName,
      ...(commandText !== undefined ? { commandText } : {}),
      ...(outputText !== undefined ? { outputText } : {}),
    };
  }

  async copyText(text: string): Promise<boolean> {
    try {
      await this.copyFn(text);
      return true;
    } catch {
      return false;
    }
  }

  async copyLatest(mode: "auto" | "cmd" | "output" | "both"): Promise<
    | { readonly ok: true; readonly toolName: string; readonly label: string; readonly chars: number }
    | { readonly ok: false; readonly reason: string }
  > {
    const latest = this.getLatestEntry();
    if (!latest) return { ok: false, reason: "No tool calls recorded in this session yet." };

    let payload: string | undefined;
    let label: string;
    if (mode === "cmd") {
      payload = latest.commandText;
      label = "command/input";
    } else if (mode === "output") {
      payload = latest.outputText;
      label = "output";
    } else if (mode === "both") {
      const parts = [latest.commandText, latest.outputText].filter((p): p is string => Boolean(p && p.trim()));
      payload = parts.length > 0 ? parts.join("\n\n") : undefined;
      label = "command + output";
    } else if (latest.commandText) {
      payload = latest.commandText;
      label = "command/input";
    } else {
      payload = latest.outputText;
      label = "output";
    }

    if (!payload) return { ok: false, reason: `Latest tool (${latest.toolName}) has no ${label} to copy.` };
    const copied = await this.copyText(payload);
    if (!copied) return { ok: false, reason: "Clipboard copy failed in this terminal environment." };
    return { ok: true, toolName: latest.toolName, label, chars: payload.length };
  }

  clearCallRenderCache(state: Record<string, unknown>): void {
    const shared = state.__teaCodeBlockCardState as ToolCardSharedState | undefined;
    if (shared) shared.callRenderCache = undefined;
  }

  buildCallComponent(
    toolName: string,
    args: unknown,
    theme: CodeBlockTheme,
    ctx: CodeBlockRenderContext,
    renderOptions?: { readonly detailExpanded?: boolean; readonly onCardClick?: () => boolean },
  ): InteractiveCodeBlockComponent {
    const shared = getOrCreateSharedState(ctx.state);
    shared.hasResult = false;
    let lastHit = shared.callRenderCache?.copyHitRange;
    let lastPayload = shared.callRenderCache?.copyPayload;

    return {
      render(width: number): string[] {
        const detailExpanded = renderOptions?.detailExpanded ?? ctx.expanded;
        const key = buildCallCacheKey(toolName, shared, ctx, detailExpanded);
        const prev = shared.callRenderCache;
        if (prev && prev.width === width && prev.key === key && prev.args === args) {
          lastHit = prev.copyHitRange;
          lastPayload = prev.copyPayload;
          return prev.lines;
        }
        const rendered = renderToolCodeBlockCall(
          {
            toolName,
            args,
            cwd: ctx.cwd,
            isPartial: ctx.isPartial,
            isError: ctx.isError,
            expanded: detailExpanded,
            durationMs: ctx.durationMs,
            hasResult: shared.hasResult,
            copied: shared.callCopied,
            diffStats: shared.diffStats,
          },
          width,
          ctx.outputPad,
          theme,
        );
        shared.callRenderCache = {
          width,
          key,
          args,
          lines: rendered.lines,
          copyHitRange: rendered.copyHitRange,
          copyPayload: rendered.copyPayload,
        };
        lastHit = rendered.copyHitRange;
        lastPayload = rendered.copyPayload;
        return rendered.lines;
      },
      invalidate(): void {
        shared.callRenderCache = undefined;
      },
      handleMouse: makeCardMouseHandler(
        () => lastHit,
        () => lastPayload,
        (payload) => this.triggerCopyFlash(shared, "call", payload, ctx.invalidate),
        renderOptions?.onCardClick,
      ),
    };
  }

  buildResultComponent(
    toolName: string,
    result: CodeBlockResultLike,
    options: {
      readonly expanded: boolean;
      readonly canExpandMore?: boolean;
      readonly isPartial: boolean;
      readonly maxPreviewLines?: number;
      readonly onCardClick?: () => boolean;
    },
    theme: CodeBlockTheme,
    ctx: CodeBlockRenderContext,
    diffStats?: { readonly added: number; readonly removed: number },
  ): InteractiveCodeBlockComponent {
    const shared = getOrCreateSharedState(ctx.state);
    shared.hasResult = true;
    shared.diffStats = diffStats;
    const canExpandMore = options.canExpandMore ?? !options.expanded;
    const expandHint = canExpandMore && typeof ctx.keyHint === "function" ? ctx.keyHint("app.tools.expand", "for more") : undefined;
    let cachedWidth = -1;
    let cachedKey = "";
    let cachedLines: string[] | null = null;
    let lastHit: CopyHitRange | undefined;
    let lastPayload: string | undefined;

    const renderKey = () => {
      const codemodeKey = toolName === "codemode" ? getCodemodeCallsCacheKey(result.details) : "";
      const flags = `${Number(shared.resultCopied)}${Number(options.isPartial)}${Number(ctx.isError)}${Number(options.expanded)}${Number(canExpandMore)}`;
      return `${flags}:${options.maxPreviewLines ?? ""}:${ctx.outputPad}:${codemodeKey}`;
    };

    return {
      render(width: number): string[] {
        const key = renderKey();
        if (cachedLines !== null && cachedWidth === width && cachedKey === key) return cachedLines;
        const rendered = renderToolCodeBlockResult(
          {
            toolName,
            args: ctx.args,
            result,
            cwd: ctx.cwd,
            isPartial: options.isPartial,
            isError: ctx.isError,
            expanded: options.expanded,
            canExpandMore,
            maxPreviewLines: options.maxPreviewLines,
            copied: shared.resultCopied,
            expandHint,
          },
          width,
          ctx.outputPad,
          theme,
        );
        cachedWidth = width;
        cachedKey = key;
        cachedLines = rendered.lines;
        lastHit = rendered.copyHitRange;
        lastPayload = rendered.copyPayload;
        return cachedLines;
      },
      invalidate(): void {
        cachedLines = null;
      },
      handleMouse: makeCardMouseHandler(
        () => lastHit,
        () => lastPayload,
        (payload) => this.triggerCopyFlash(shared, "result", payload, ctx.invalidate),
        options.onCardClick,
      ),
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.clearHistory();
  }

  private upsertHistory(id: string, toolName: string): StoredClipboardEntry | undefined {
    const existing = this.history.find((entry) => entry.id === id);
    if (existing) return existing;
    if (this.seenIds.has(id)) return undefined;
    this.seenIds.add(id);
    const created: StoredClipboardEntry = {
      id,
      toolName,
      hasRawArgs: false,
      commandCached: true,
      rawIsPartial: false,
      outputCached: true,
    };
    this.history.push(created);
    if (this.history.length > MAX_CLIPBOARD_HISTORY) this.history.shift();
    return created;
  }

  private triggerCopyFlash(
    shared: ToolCardSharedState,
    slot: "call" | "result",
    payload: string,
    invalidate?: () => void,
  ): void {
    void this.copyText(payload).then((ok) => {
      if (!ok || this.disposed) return;
      const timerKey = slot === "call" ? "callTimer" : "resultTimer";
      const copiedKey = slot === "call" ? "callCopied" : "resultCopied";
      const prev = shared[timerKey];
      if (prev !== null) {
        clearTimeout(prev);
        this.timers.delete(prev);
      }
      shared[copiedKey] = true;
      invalidate?.();
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        shared[timerKey] = null;
        shared[copiedKey] = false;
        invalidate?.();
      }, COPY_FLASH_DURATION_MS);
      timer.unref?.();
      this.timers.add(timer);
      shared[timerKey] = timer;
    });
  }
}
