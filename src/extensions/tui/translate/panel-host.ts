import { basename } from "node:path";
import { type ExtensionAPI, type ExtensionContext, type Theme, copyToClipboard } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import { persistTranslateConfig } from "../../../core/tui/translate/config.js";
import type { SessionAssistantReplyItem, TranslateHistoryStore } from "../../../core/tui/translate/history.js";
import { type TranslateTargetMode, resolveTranslationDirection } from "../../../core/tui/translate/lang.js";
import { TRANSLATE_TIMEOUT_MS, resolveTranslateModel } from "../../../core/tui/translate/model.js";
import {
  type TranslateBodyMarkdownRenderer,
  type TranslatePanelHitMap,
  renderTranslatePanel,
} from "../../../core/tui/translate/panel-render.js";
import {
  type TranslatePanelAction,
  type TranslatePanelMode,
  type TranslatePanelSizeMode,
  TranslatePanelState,
  type TranslatePanelTab,
  type TranslateStreamStatus,
  type TranslateViewMode,
} from "../../../core/tui/translate/panel-state.js";
import { type TranslateInputKind, isUnsupportedTranslateInput } from "../../../core/tui/translate/prompt.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import {
  type AssistantMarkdownOptions,
  isPiTheme,
  renderThemedMarkdownLines,
} from "../markdown/assistant.js";
import {
  createModelRegistryRefresher,
  listAuthenticatedPickerModels,
  openGroupedModelPicker,
} from "../model-picker-host.js";
import { runTranslateStream } from "./runner.js";

export interface TranslateRestoredResult {
  readonly translatedText: string;
  readonly status: TranslateStreamStatus;
  readonly resolvedSourceLang: string;
  readonly resolvedTargetLang: string;
  readonly usedModelRef: string;
  readonly viewMode: TranslateViewMode;
  readonly sizeMode: TranslatePanelSizeMode;
}

export type TranslateCopyFn = (text: string) => Promise<void> | void;

interface PanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export interface TranslatePanelHandle {
  readonly close: () => void;
}

export type TranslatePanelCloseResult =
  | { readonly kind: "closed" }
  | { readonly kind: "insert"; readonly text: string }
  | { readonly kind: "pick_model" };

export async function pickTranslateModelInteractively(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly changed: boolean; readonly message?: string }> {
  const teaHome = resolveTeaHome(env);
  const resolved = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const models = listAuthenticatedPickerModels(ctx.modelRegistry, { excludeVirtual: true });
  if (models.length === 0) {
    return { changed: false, message: "No authenticated physical models available. Run /login first." };
  }
  const activeModel = readSelectedModel(ctx);
  const currentRef = resolved.effective.translate.model;
  const picked = await openGroupedModelPicker({
    ctx,
    title: "Select Translation Model",
    models,
    customGroups: resolved.effective.models.groups,
    currentModelRef: currentRef ?? (activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined),
    allowClear: Boolean(currentRef),
    clearLabel: "(use active session model)",
    signal: ctx.signal,
    onRefresh: createModelRegistryRefresher(ctx.modelRegistry, env, { excludeVirtual: true }),
    env,
  });
  if (picked.kind === "cancel") return { changed: false };
  const targetPath = resolveLocalConfigPath(teaHome);
  if (picked.kind === "clear") {
    const saved = await persistTranslateConfig(targetPath, { model: null });
    return saved.ok
      ? { changed: true, message: `Translation model reset to session model (${basename(saved.configPath)}).` }
      : { changed: false, message: `Failed to save: ${saved.error}` };
  }
  const saved = await persistTranslateConfig(targetPath, { model: picked.item.ref });
  return saved.ok
    ? { changed: true, message: `Translation model set to ${picked.item.ref} (${basename(saved.configPath)}).` }
    : { changed: false, message: `Failed to save: ${saved.error}` };
}

function buildModelDisplayLabel(ctx: ExtensionContext, configuredModel?: string): string {
  if (configuredModel) return configuredModel;
  const active = readSelectedModel(ctx);
  return active ? `${active.provider}/${active.id}` : "session";
}

function readMarkdownOptions(pi: ExtensionAPI, ctx: ExtensionContext): AssistantMarkdownOptions {
  const settings = pi.getSettings?.();
  return {
    cwd: ctx.cwd || process.cwd(),
    ...(settings?.markdown?.codeBlockIndent !== undefined ? { codeBlockIndent: settings.markdown.codeBlockIndent } : {}),
    ...(settings?.markdown?.showLinkUrls !== undefined ? { showLinkUrls: settings.markdown.showLinkUrls } : {}),
  };
}

export class TeaTranslatePanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: TranslatePanelState;
  private readonly pi: ExtensionAPI;
  private readonly ctx: ExtensionContext;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tui: PanelTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly history: TranslateHistoryStore;
  private readonly copyFn: TranslateCopyFn;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly onClose: (result: TranslatePanelCloseResult) => void;
  private readonly renderBodyLines?: TranslateBodyMarkdownRenderer;
  private lastHitMap: TranslatePanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private inFlightAbort: AbortController | null = null;
  private streamSeq = 0;
  private closed = false;

  constructor(params: {
    readonly pi: ExtensionAPI;
    readonly ctx: ExtensionContext;
    readonly env: NodeJS.ProcessEnv;
    readonly tui: PanelTuiLike;
    readonly theme: FooterThemeAdapter | Theme;
    readonly history: TranslateHistoryStore;
    readonly copyFn: TranslateCopyFn;
    readonly now: () => number;
    readonly timeoutMs: number;
    readonly onClose: (result: TranslatePanelCloseResult) => void;
    readonly initialTab?: TranslatePanelTab;
    readonly initialMode?: TranslatePanelMode;
    readonly initialSourceText?: string;
    readonly initialTargetMode?: TranslateTargetMode;
    readonly initialOrigin?: TranslateInputKind;
    readonly replies?: readonly SessionAssistantReplyItem[];
    readonly initialReplyIndex?: number;
    readonly initialNotice?: string;
    readonly restoredResult?: TranslateRestoredResult;
    readonly autoStart?: boolean;
  }) {
    this.pi = params.pi;
    this.ctx = params.ctx;
    this.env = params.env;
    this.tui = params.tui;
    this.theme = params.theme;
    this.history = params.history;
    this.copyFn = params.copyFn;
    this.now = params.now;
    this.timeoutMs = params.timeoutMs;
    this.onClose = params.onClose;

    const resolvedCfg = resolveEffectiveConfigCached(resolveTeaHome(this.env), this.ctx.cwd || process.cwd(), this.env);
    const cfg = resolvedCfg.effective.translate;
    this.state = new TranslatePanelState({
      primaryLang: cfg.primaryLang,
      secondaryLang: cfg.secondaryLang,
      style: cfg.style,
      modelLabel: buildModelDisplayLabel(this.ctx, cfg.model),
      initialTab: params.initialTab,
      initialMode: params.initialMode,
      initialSourceText: params.initialSourceText,
      initialTargetMode: params.initialTargetMode,
      initialOrigin: params.initialOrigin,
      replies: params.replies,
      initialReplyIndex: params.initialReplyIndex,
      history: this.history.list(),
    });
    if (params.restoredResult) {
      this.state.translatedText = params.restoredResult.translatedText;
      this.state.status = params.restoredResult.status;
      this.state.resolvedSourceLang = params.restoredResult.resolvedSourceLang;
      this.state.resolvedTargetLang = params.restoredResult.resolvedTargetLang;
      this.state.usedModelRef = params.restoredResult.usedModelRef;
      this.state.viewMode = params.restoredResult.viewMode;
      this.state.sizeMode = params.restoredResult.sizeMode;
    }
    if (params.initialNotice) this.state.setNotice(params.initialNotice, "info");

    if (isPiTheme(params.theme)) {
      const piTheme = params.theme;
      this.renderBodyLines = (content, bodyWidth) =>
        renderThemedMarkdownLines(content, bodyWidth, piTheme, readMarkdownOptions(this.pi, this.ctx));
    }

    if (params.autoStart && this.state.sourceText.trim()) {
      void this.startTranslation(this.state.sourceText, this.state.targetMode, this.state.origin);
    }
  }

  private abortInFlight(): void {
    this.streamSeq += 1;
    if (this.inFlightAbort) {
      this.inFlightAbort.abort();
      this.inFlightAbort = null;
    }
  }

  private closeWith(result: TranslatePanelCloseResult): void {
    if (this.closed) return;
    this.closed = true;
    this.abortInFlight();
    this.onClose(result);
  }

  private prepareTranslationRun(sourceText: string, targetMode: TranslateTargetMode, origin: TranslateInputKind) {
    const unsupported = isUnsupportedTranslateInput(sourceText, origin);
    if (unsupported) return { ok: false as const, error: unsupported };
    const resolvedCfg = resolveEffectiveConfigCached(resolveTeaHome(this.env), this.ctx.cwd || process.cwd(), this.env);
    const cfg = resolvedCfg.effective.translate;
    this.state.updateConfig({
      primaryLang: cfg.primaryLang,
      secondaryLang: cfg.secondaryLang,
      style: cfg.style,
      modelLabel: buildModelDisplayLabel(this.ctx, cfg.model),
    });
    const modelRes = resolveTranslateModel({
      configuredModelRef: cfg.model,
      sessionModel: readSelectedModel(this.ctx),
      registry: this.ctx.modelRegistry,
      routingRoutes: resolvedCfg.effective.routing.routes,
    });
    if (!modelRes.ok) return { ok: false as const, error: modelRes.error };
    const dir = resolveTranslationDirection({
      text: sourceText, targetMode, primaryLang: cfg.primaryLang, secondaryLang: cfg.secondaryLang,
    });
    return { ok: true as const, cfg, model: modelRes.model, dir };
  }

  async startTranslation(
    sourceText: string,
    targetMode: TranslateTargetMode,
    origin: TranslateInputKind,
  ): Promise<void> {
    if (this.closed) return;
    const prep = this.prepareTranslationRun(sourceText, targetMode, origin);
    if (!prep.ok) {
      this.state.failStream(prep.error);
      this.tui.requestRender();
      return;
    }
    const { cfg, model, dir } = prep;
    const modelRef = `${model.provider}/${model.id}`;

    this.abortInFlight();
    const seq = ++this.streamSeq;
    const abort = new AbortController();
    this.inFlightAbort = abort;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort.abort(); }, this.timeoutMs);
    timer.unref?.();

    this.state.beginStream({ sourceLang: dir.sourceLang, targetLang: dir.targetLang, modelRef });
    this.tui.requestRender();

    try {
      const outcome = await runTranslateStream({
        pi: this.pi, ctx: this.ctx, model, sourceText, sourceLangHint: dir.sourceLang,
        targetLang: dir.targetLang, style: cfg.style, glossary: cfg.glossary,
        kind: origin, signal: abort.signal, now: this.now,
        onDelta: (partial) => {
          if (this.closed || this.streamSeq !== seq) return;
          this.state.applyStreamDelta(partial);
          this.tui.requestRender();
        },
      });
      if (this.closed || this.streamSeq !== seq) return;
      if (!outcome.ok) {
        if (timedOut) this.state.failStream("Translation timed out.");
        else if (outcome.aborted) this.state.cancelStream();
        else this.state.failStream(outcome.error);
      } else {
        this.state.completeStream(outcome.text);
        this.history.push({
          sourceText, translatedText: outcome.text, sourceLang: dir.sourceLang, targetLang: dir.targetLang,
          style: cfg.style, modelRef: outcome.modelRef, origin, timestamp: this.now(),
        });
        this.state.updateHistory(this.history.list());
      }
      this.tui.requestRender();
    } finally {
      clearTimeout(timer);
      if (this.inFlightAbort === abort) this.inFlightAbort = null;
    }
  }

  private handleCopyAction(text: string): void {
    void Promise.resolve()
      .then(() => this.copyFn(text))
      .then(() => {
        if (this.closed) return;
        this.state.setNotice("Copied translation to clipboard.", "info");
        this.tui.requestRender();
      })
      .catch((err) => {
        if (this.closed) return;
        const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err));
        this.state.setNotice(`Copy failed: ${msg || "Unknown error."}`, "error");
        this.tui.requestRender();
      });
  }

  private executeAction(action: TranslatePanelAction): void {
    if (action.kind === "close") { this.closeWith({ kind: "closed" }); return; }
    if (action.kind === "abort") {
      this.abortInFlight();
      this.state.cancelStream();
      this.tui.requestRender();
      return;
    }
    if (action.kind === "submit") {
      void this.startTranslation(action.sourceText, action.targetMode, action.origin);
      return;
    }
    if (action.kind === "load_history") {
      this.abortInFlight();
      this.state.loadHistoryEntry(action.entry);
      this.tui.requestRender();
      return;
    }
    if (action.kind === "copy") { this.handleCopyAction(action.text); return; }
    if (action.kind === "insert") { this.closeWith({ kind: "insert", text: action.text }); return; }
    if (action.kind === "pick_model") { this.closeWith({ kind: "pick_model" }); return; }
    if (action.kind === "clear_history") {
      this.history.clear();
      this.state.updateHistory(this.history.list());
      this.state.setNotice("Cleared translation history.", "info");
      this.tui.requestRender();
    }
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    if (action) {
      this.executeAction(action);
      return;
    }
    this.tui.requestRender();
  }

  private handleMouseHover(event: TuiMouseEventLike, hitMap: TranslatePanelHitMap): TuiMouseResultLike | undefined {
    const tab = findMouseHit(hitMap.tabHits, event.x, event.y);
    let changed = this.state.hoverTab(tab);
    const rowIdx = this.state.tab === "history" && event.y !== undefined ? hitMap.rowMap.get(event.y) : undefined;
    if (rowIdx !== undefined && this.state.hoverHistoryRow(rowIdx)) changed = true;
    if (changed) this.tui.requestRender();
    return tab !== undefined || rowIdx !== undefined ? { handled: true } : undefined;
  }

  private handleMouseClick(event: TuiMouseEventLike, hitMap: TranslatePanelHitMap): TuiMouseResultLike | undefined {
    const tab = findMouseHit(hitMap.tabHits, event.x, event.y);
    if (tab) {
      if (this.state.selectTab(tab)) this.tui.requestRender();
      return { handled: true };
    }
    const rowIdx = this.state.tab === "history" && event.y !== undefined ? hitMap.rowMap.get(event.y) : undefined;
    if (rowIdx !== undefined) {
      const entry = this.state.historyEntries[rowIdx];
      if (entry) {
        this.abortInFlight();
        this.state.historyIndex = rowIdx;
        this.state.loadHistoryEntry(entry);
        this.tui.requestRender();
        return { handled: true };
      }
    }
    if (!hitMap.canResize) return undefined;
    const hitHeader = hitMap.headerRow >= 0 && event.y === hitMap.headerRow;
    const hitToggle = findMouseHit(hitMap.sizeToggleHits, event.x, event.y);
    if (!hitHeader && hitToggle !== "Shift+Tab" && hitToggle !== "S-Tab") return undefined;
    this.state.toggleSizeMode();
    this.tui.requestRender();
    return { handled: true };
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed || !this.lastHitMap) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.scrollByDelta(event.wheelDelta)) this.tui.requestRender();
      return { handled: true };
    }
    if (isPointerHoverOrPress(event)) return this.handleMouseHover(event, this.lastHitMap);
    if (isLeftClick(event)) return this.handleMouseClick(event, this.lastHitMap);
    return undefined;
  }

  render(width: number): string[] {
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderTranslatePanel(this.state, width, this.theme, {
      terminalRows,
      focused: this.focused,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
      ...(this.renderBodyLines ? { renderBodyLines: this.renderBodyLines } : {}),
    });
  }

  invalidate(): void {
    this.state.bumpWrapVersion();
  }

  forceClose(): void {
    this.closeWith({ kind: "closed" });
  }
}

interface OpenPanelPassState {
  tab?: TranslatePanelTab;
  mode?: TranslatePanelMode;
  sourceText?: string;
  targetMode?: TranslateTargetMode;
  origin?: TranslateInputKind;
  replyIndex?: number;
  autoStart?: boolean;
  notice?: string;
  restoredResult?: TranslateRestoredResult;
}

function snapshotPanelStateForReopen(panel: TeaTranslatePanel, pass: OpenPanelPassState): void {
  const s = panel.state;
  pass.tab = s.tab;
  pass.mode = s.mode;
  pass.sourceText = s.sourceText;
  pass.targetMode = s.targetMode;
  pass.origin = s.origin;
  pass.replyIndex = s.replyIndex;
  pass.restoredResult = {
    translatedText: s.translatedText,
    status: s.status === "streaming" ? (s.translatedText.trim() ? "done" : "idle") : s.status,
    resolvedSourceLang: s.resolvedSourceLang,
    resolvedTargetLang: s.resolvedTargetLang,
    usedModelRef: s.usedModelRef,
    viewMode: s.viewMode,
    sizeMode: s.sizeMode,
  };
}

async function mountSingleTranslatePanelPass(
  args: Parameters<typeof openTranslatePanel>[0],
  pass: OpenPanelPassState,
): Promise<{ readonly result: TranslatePanelCloseResult; readonly panel: TeaTranslatePanel | null }> {
  const { ctx } = args;
  const activeRef: { panel: TeaTranslatePanel | null; handle: TranslatePanelHandle | null } = { panel: null, handle: null };
  const onAbort = () => { activeRef.panel?.forceClose(); };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await ctx.ui.custom<TranslatePanelCloseResult>((tui, theme, _kb, done) => {
      const panel = new TeaTranslatePanel({
        pi: args.pi, ctx, env: args.env, tui, theme, history: args.history,
        copyFn: args.copyFn ?? copyToClipboard, now: args.now ?? Date.now,
        timeoutMs: args.timeoutMs ?? TRANSLATE_TIMEOUT_MS, onClose: done,
        initialTab: pass.tab, initialMode: pass.mode, initialSourceText: pass.sourceText,
        initialTargetMode: pass.targetMode, initialOrigin: pass.origin,
        replies: args.replies, initialReplyIndex: pass.replyIndex,
        initialNotice: pass.notice, restoredResult: pass.autoStart ? undefined : pass.restoredResult,
        autoStart: pass.autoStart,
      });
      const handle: TranslatePanelHandle = { close: () => panel.forceClose() };
      activeRef.panel = panel;
      activeRef.handle = handle;
      args.setActivePanel(handle);
      return panel;
    });
    return { result, panel: activeRef.panel };
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
    if (activeRef.handle) args.clearActivePanel(activeRef.handle);
  }
}

export async function openTranslatePanel(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly history: TranslateHistoryStore;
  readonly copyFn?: TranslateCopyFn;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly getEpoch: () => number;
  readonly setActivePanel: (handle: TranslatePanelHandle) => void;
  readonly clearActivePanel: (handle: TranslatePanelHandle) => void;
  readonly initialTab?: TranslatePanelTab;
  readonly initialMode?: TranslatePanelMode;
  readonly initialSourceText?: string;
  readonly initialTargetMode?: TranslateTargetMode;
  readonly initialOrigin?: TranslateInputKind;
  readonly replies?: readonly SessionAssistantReplyItem[];
  readonly initialReplyIndex?: number;
  readonly autoStart?: boolean;
}): Promise<TranslatePanelCloseResult> {
  const { ctx } = args;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui.custom !== "function" || ctx.signal?.aborted) {
    return { kind: "closed" };
  }

  const pass: OpenPanelPassState = {
    tab: args.initialTab, mode: args.initialMode, sourceText: args.initialSourceText,
    targetMode: args.initialTargetMode, origin: args.initialOrigin,
    replyIndex: args.initialReplyIndex, autoStart: args.autoStart,
  };

  while (!ctx.signal?.aborted) {
    const startEpoch = args.getEpoch();
    const { result, panel } = await mountSingleTranslatePanelPass(args, pass);
    if (args.getEpoch() !== startEpoch || ctx.signal?.aborted) return { kind: "closed" };
    if (result.kind !== "pick_model") return result;

    if (panel) snapshotPanelStateForReopen(panel, pass);
    const picked = await pickTranslateModelInteractively(ctx, args.env);
    if (args.getEpoch() !== startEpoch || ctx.signal?.aborted) return { kind: "closed" };
    pass.notice = picked.message;
    pass.autoStart = Boolean(picked.changed && pass.sourceText?.trim() && pass.mode === "browse");
  }
  return { kind: "closed" };
}
