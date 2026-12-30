import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { TranslateConfig } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveEffectiveEffectsState } from "../../../core/config/display-config.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { resolveEffectiveTranslateShortcuts } from "../../../core/tui/translate/config.js";
import { TranslateHistoryStore, collectSessionAssistantReplies } from "../../../core/tui/translate/history.js";
import { type TranslateTargetMode, resolveTranslationDirection } from "../../../core/tui/translate/lang.js";
import { TRANSLATE_TIMEOUT_MS, resolveTranslateModel } from "../../../core/tui/translate/model.js";
import type { TranslatePanelMode, TranslatePanelTab } from "../../../core/tui/translate/panel-state.js";
import { type TranslateInputKind, isUnsupportedTranslateInput } from "../../../core/tui/translate/prompt.js";
import { getSessionBranchEntries, isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import {
  TRANSLATE_WIDGET_KEY,
  TranslateBarHost,
  type TranslateWidgetUiLike,
  formatPrimaryTranslateKeyLabel,
  subscribeTranslateEffectsEvent,
} from "./bar-host.js";
import {
  type TranslateCopyFn,
  type TranslatePanelHandle,
  openTranslatePanel,
} from "./panel-host.js";
import { runHeadlessTranslationRequest, runTranslateStream } from "./runner.js";

export { TRANSLATE_WIDGET_KEY };

export interface TranslateComposerLike {
  readonly focused: boolean;
  isShowingAutocomplete(): boolean;
}

export interface TranslateControllerDeps {
  readonly getComposer?: () => TranslateComposerLike | null | undefined;
  readonly copyFn?: TranslateCopyFn;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export interface DraftToggleState {
  readonly raw: string;
  readonly translated: string;
  showing: "translated" | "raw";
  readonly sourceLang: string;
  readonly targetLang: string;
}

export class TranslateController {
  readonly history = new TranslateHistoryStore();
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: TranslateControllerDeps;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly bar: TranslateBarHost;
  private activeCtx: ExtensionContext | null = null;
  private activePanel: TranslatePanelHandle | null = null;
  private sessionEpoch = 0;
  private gen = 0;
  private busyGen: number | null = null;
  private uiPromptActive = false;
  private inFlightAbort: AbortController | null = null;
  private toggleState: DraftToggleState | null = null;
  private unsubTerminalInput: (() => void) | null = null;
  private unsubEffects: (() => void) | null = null;

  constructor(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env, deps: TranslateControllerDeps = {}) {
    this.pi = pi;
    this.env = env;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? TRANSLATE_TIMEOUT_MS;
    this.bar = new TranslateBarHost(this.now);
  }

  getBarState() {
    return this.bar.getState();
  }

  isEnabled(ctx?: ExtensionContext | null): boolean {
    const cwd = ctx?.cwd || process.cwd();
    return resolveEffectiveConfigCached(resolveTeaHome(this.env), cwd, this.env).effective.translate.enabled;
  }

  private readEffective(ctx: ExtensionContext) {
    return resolveEffectiveConfigCached(resolveTeaHome(this.env), ctx.cwd || process.cwd(), this.env);
  }

  private syncEffectsFromConfig(ctx: ExtensionContext): void {
    const eff = resolveEffectiveEffectsState(this.readEffective(ctx).effective.display, this.env);
    this.bar.setEffectsMode(eff.mode);
  }

  private closeActivePanel(): void {
    const handle = this.activePanel;
    this.activePanel = null;
    handle?.close();
  }

  private isComposerInputActive(): boolean {
    const composer = this.deps.getComposer?.();
    return !composer || (composer.focused && !composer.isShowingAutocomplete());
  }

  private detachInputListener(): void {
    this.unsubTerminalInput?.();
    this.unsubTerminalInput = null;
  }

  private detachEffectsEvents(): void {
    this.unsubEffects?.();
    this.unsubEffects = null;
  }

  private attachInputListener(ctx: ExtensionContext): void {
    this.detachInputListener();
    if (!isInteractiveTuiMode(ctx)) return;
    const ui = ctx.ui as TranslateWidgetUiLike | undefined;
    if (typeof ui?.onTerminalInput === "function") {
      this.unsubTerminalInput = ui.onTerminalInput((data: string) => this.handleTerminalInput(ctx, data));
    }
  }

  private handleTerminalInput(ctx: ExtensionContext, data: string): { consume?: boolean } | undefined {
    if (this.busyGen !== null) {
      if (this.isComposerInputActive() && matchesKey(data, "escape")) {
        this.cancelDraftWork(ctx);
        this.showNotice(ctx, "info", "Draft translation cancelled.");
        return { consume: true };
      }
      return undefined;
    }
    if (this.bar.getState().kind === "preview" && this.toggleState && data && !data.startsWith("\x1b")) {
      const expected = this.toggleState.showing === "translated" ? this.toggleState.translated : this.toggleState.raw;
      const live = (ctx.ui as TranslateWidgetUiLike | undefined)?.getEditorText?.() ?? "";
      if (live !== expected) {
        // Hide the preview bar while user types (e.g. typing `/tr raw`), while keeping toggleState
        // available for `/tr raw` until the next submitted prompt turn or manual shortcut mismatch.
        this.bar.setState(ctx, { kind: "idle" });
      }
    }
    return undefined;
  }

  private showNotice(ctx: ExtensionContext, level: "info" | "warning" | "error", message: string): void {
    if (!isInteractiveTuiMode(ctx)) {
      ctx.ui?.notify?.(sanitizeTerminalInlineText(message), level);
      return;
    }
    const scheduledGen = this.gen;
    this.bar.showTimedNotice(ctx, level, message, () => this.gen === scheduledGen, () => this.activeCtx);
  }

  cancelDraftWork(ctx: ExtensionContext | null): boolean {
    const hadWork = Boolean(this.inFlightAbort || this.busyGen !== null);
    this.gen += 1;
    this.busyGen = null;
    this.bar.clearNoticeTimer();
    if (this.inFlightAbort) {
      this.inFlightAbort.abort();
      this.inFlightAbort = null;
    }
    if (hadWork) this.bar.setState(ctx ?? this.activeCtx, { kind: "idle" });
    return hadWork;
  }

  onSessionStart(ctx: ExtensionContext): void {
    this.sessionEpoch += 1;
    this.closeActivePanel();
    this.cancelDraftWork(ctx);
    this.toggleState = null;
    this.uiPromptActive = false;
    this.bar.setState(ctx, { kind: "idle" });
    this.activeCtx = ctx;
    this.syncEffectsFromConfig(ctx);
    this.detachEffectsEvents();
    this.unsubEffects = subscribeTranslateEffectsEvent(this.pi, (mode) => this.bar.setEffectsMode(mode));
    this.attachInputListener(ctx);
  }

  onSessionTree(ctx: ExtensionContext): void {
    this.onSessionStart(ctx);
  }

  onUiPromptStart(): void {
    this.uiPromptActive = true;
    this.cancelDraftWork(this.activeCtx);
    this.bar.setState(this.activeCtx, { kind: "idle" });
  }

  onUiPromptEnd(): void {
    this.uiPromptActive = false;
  }

  onUserSubmitted(): void {
    this.cancelDraftWork(this.activeCtx);
    this.toggleState = null;
    this.bar.setState(this.activeCtx, { kind: "idle" });
  }

  onSessionShutdown(ctx: ExtensionContext): void {
    this.sessionEpoch += 1;
    this.closeActivePanel();
    this.detachEffectsEvents();
    this.detachInputListener();
    this.cancelDraftWork(ctx);
    this.bar.clearAllTimers();
    this.toggleState = null;
    this.uiPromptActive = false;
    this.bar.setState(ctx, { kind: "idle" });
    this.activeCtx = null;
  }

  async openPanel(
    ctx: ExtensionContext,
    options?: {
      readonly initialTab?: TranslatePanelTab;
      readonly initialMode?: TranslatePanelMode;
      readonly initialSourceText?: string;
      readonly initialTargetMode?: TranslateTargetMode;
      readonly initialOrigin?: TranslateInputKind;
      readonly initialReplyIndex?: number;
      readonly initialMessageId?: string;
      readonly autoStart?: boolean;
    },
  ): Promise<void> {
    this.activeCtx = ctx;
    if (!this.isEnabled(ctx)) {
      ctx.ui?.notify?.("Translation is disabled (translate.enabled = false).", "warning");
      return;
    }
    if (!isInteractiveTuiMode(ctx)) {
      if (options?.initialSourceText?.trim()) {
        const resolved = this.readEffective(ctx);
        await runHeadlessTranslationRequest({
          pi: this.pi, ctx, cfg: resolved.effective.translate, routingRoutes: resolved.effective.routing.routes,
          history: this.history, sourceText: options.initialSourceText,
          targetMode: options.initialTargetMode ?? "auto", origin: options.initialOrigin ?? "panel",
          timeoutMs: this.timeoutMs, now: this.now,
        });
      } else {
        ctx.ui?.notify?.("Interactive /tr panel requires TUI mode. Use /tr <text> or /tr reply.", "info");
      }
      return;
    }
    this.closeActivePanel();
    const replies = collectSessionAssistantReplies(getSessionBranchEntries(ctx));
    let replyIdx = options?.initialReplyIndex ?? -1;
    if (replyIdx < 0 && options?.initialOrigin === "reply") {
      if (options.initialMessageId) {
        replyIdx = replies.findIndex((r) => r.messageId === options.initialMessageId);
      }
      if (replyIdx < 0 && options.initialSourceText) {
        replyIdx = replies.findIndex((r) => r.text === options.initialSourceText!.trim());
      }
    }

    const result = await openTranslatePanel({
      pi: this.pi,
      ctx,
      env: this.env,
      history: this.history,
      copyFn: this.deps.copyFn,
      now: this.now,
      timeoutMs: this.timeoutMs,
      getEpoch: () => this.sessionEpoch,
      setActivePanel: (handle) => { this.activePanel = handle; },
      clearActivePanel: (handle) => { if (this.activePanel === handle) this.activePanel = null; },
      initialTab: options?.initialTab,
      initialMode: options?.initialMode,
      initialSourceText: options?.initialSourceText,
      initialTargetMode: options?.initialTargetMode,
      initialOrigin: options?.initialOrigin,
      replies,
      initialReplyIndex: replyIdx,
      autoStart: options?.autoStart,
    });
    if (result.kind === "insert") {
      (ctx.ui as TranslateWidgetUiLike).setEditorText?.(result.text);
    }
  }

  async translateReplyText(
    ctx: ExtensionContext,
    args: { readonly text: string; readonly messageId?: string; readonly targetMode?: TranslateTargetMode },
  ): Promise<void> {
    await this.openPanel(ctx, {
      initialTab: "translate",
      initialMode: "browse",
      initialSourceText: args.text,
      initialTargetMode: args.targetMode ?? "auto",
      initialOrigin: "reply",
      initialMessageId: args.messageId,
      autoStart: true,
    });
  }

  async translateReplyByIndex(
    ctx: ExtensionContext,
    oneBasedIndex = 1,
    targetMode: TranslateTargetMode = "auto",
  ): Promise<void> {
    this.activeCtx = ctx;
    if (!this.isEnabled(ctx)) {
      ctx.ui?.notify?.("Translation is disabled (translate.enabled = false).", "warning");
      return;
    }
    const replies = collectSessionAssistantReplies(getSessionBranchEntries(ctx));
    if (replies.length === 0) {
      ctx.ui?.notify?.("No assistant replies found on the current branch.", "warning");
      return;
    }
    const idx = Math.max(0, Math.min(replies.length - 1, Math.floor(oneBasedIndex) - 1));
    const target = replies[idx]!;
    await this.openPanel(ctx, {
      initialTab: "translate",
      initialMode: "browse",
      initialSourceText: target.text,
      initialTargetMode: targetMode,
      initialOrigin: "reply",
      initialReplyIndex: idx,
      initialMessageId: target.messageId,
      autoStart: true,
    });
  }

  private showDraftPreview(ctx: ExtensionContext, cfg: TranslateConfig, state: DraftToggleState): void {
    const toggleKeyLabel = formatPrimaryTranslateKeyLabel(resolveEffectiveTranslateShortcuts(cfg).toggleRaw, "/tr raw");
    this.bar.setState(ctx, {
      kind: "preview",
      showing: state.showing,
      sourceLang: state.sourceLang,
      targetLang: state.targetLang,
      canToggle: state.raw !== state.translated,
      toggleKeyLabel,
    });
  }

  private preflightDraftTranslation(
    ctx: ExtensionContext,
    targetMode: TranslateTargetMode,
    options?: { readonly explicitText?: string; readonly fromCommand?: boolean },
  ):
    | {
        readonly ok: true;
        readonly cfg: TranslateConfig;
        readonly rawDraft: string;
        readonly expectedDraft: string;
        readonly model: NonNullable<ExtensionContext["model"]>;
        readonly dir: ReturnType<typeof resolveTranslationDirection>;
      }
    | { readonly ok: false; readonly empty?: boolean; readonly level?: "info" | "warning" | "error"; readonly message?: string } {
    const resolved = this.readEffective(ctx);
    const cfg = resolved.effective.translate;
    if (!cfg.enabled) {
      return { ok: false, level: "warning", message: "Translation is disabled (translate.enabled = false)." };
    }
    const liveEditor = (ctx.ui as TranslateWidgetUiLike).getEditorText?.() ?? "";
    const rawDraft = options?.explicitText !== undefined ? options.explicitText : liveEditor;
    if (!rawDraft.trim()) {
      const hint = options?.fromCommand
        ? "Editor is empty (slash commands clear the prompt on submit). Press Ctrl+' / F6 on your draft, or run /tr draft [<lang>] <text>."
        : "Editor draft is empty.";
      return { ok: false, empty: true, level: "info", message: hint };
    }
    const unsupported = isUnsupportedTranslateInput(rawDraft, "draft");
    if (unsupported) return { ok: false, level: "warning", message: unsupported };
    const modelRes = resolveTranslateModel({
      configuredModelRef: cfg.model,
      sessionModel: readSelectedModel(ctx),
      registry: ctx.modelRegistry,
      routingRoutes: resolved.effective.routing.routes,
    });
    if (!modelRes.ok) return { ok: false, level: "error", message: modelRes.error };
    const dir = resolveTranslationDirection({
      text: rawDraft, targetMode, primaryLang: cfg.primaryLang, secondaryLang: cfg.secondaryLang,
    });
    return { ok: true, cfg, rawDraft, expectedDraft: liveEditor, model: modelRes.model, dir };
  }

  private applyDraftTranslationOutcome(args: {
    readonly ctx: ExtensionContext;
    readonly cfg: TranslateConfig;
    readonly rawDraft: string;
    readonly expectedDraft: string;
    readonly dir: ReturnType<typeof resolveTranslationDirection>;
    readonly outcome: Awaited<ReturnType<typeof runTranslateStream>>;
    readonly timedOut: boolean;
  }): boolean {
    const { ctx, cfg, rawDraft, expectedDraft, dir, outcome, timedOut } = args;
    if (!outcome.ok) {
      if (timedOut) this.showNotice(ctx, "warning", "Draft translation timed out (kept original draft).");
      else if (!outcome.aborted) this.showNotice(ctx, "warning", `Kept original draft (${outcome.error})`);
      else this.bar.setState(ctx, { kind: "idle" });
      return false;
    }
    const ui = ctx.ui as TranslateWidgetUiLike;
    // Never overwrite concurrent manual edits made while translation was in flight.
    if ((ui.getEditorText?.() ?? "") !== expectedDraft) {
      this.bar.setState(ctx, { kind: "idle" });
      return false;
    }
    ui.setEditorText?.(outcome.text);
    this.history.push({
      sourceText: rawDraft, translatedText: outcome.text, sourceLang: dir.sourceLang, targetLang: dir.targetLang,
      style: cfg.style, modelRef: outcome.modelRef, origin: "draft", timestamp: this.now(),
    });
    const nextToggle: DraftToggleState = {
      raw: rawDraft, translated: outcome.text, showing: "translated",
      sourceLang: dir.sourceLang, targetLang: dir.targetLang,
    };
    this.toggleState = nextToggle;
    this.showDraftPreview(ctx, cfg, nextToggle);
    return true;
  }

  async translateDraft(
    ctx: ExtensionContext,
    options?: {
      readonly targetMode?: TranslateTargetMode;
      readonly openPanelIfEmpty?: boolean;
      readonly explicitText?: string;
      readonly fromCommand?: boolean;
    },
  ): Promise<boolean> {
    this.activeCtx = ctx;
    if (this.uiPromptActive) return false;
    const preflight = this.preflightDraftTranslation(ctx, options?.targetMode ?? "auto", options);
    if (!preflight.ok) {
      if (preflight.empty && options?.openPanelIfEmpty && isInteractiveTuiMode(ctx)) {
        await this.openPanel(ctx, { initialMode: "compose" });
        return true;
      }
      if (preflight.message) this.showNotice(ctx, preflight.level ?? "info", preflight.message);
      return false;
    }

    const { cfg, rawDraft, expectedDraft, model, dir } = preflight;
    this.cancelDraftWork(ctx);
    const gen = ++this.gen;
    this.busyGen = gen;
    const abort = new AbortController();
    this.inFlightAbort = abort;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort.abort(); }, this.timeoutMs);
    timer.unref?.();

    this.bar.setState(ctx, {
      kind: "translating", sourceLang: dir.sourceLang, targetLang: dir.targetLang, startedAtMs: this.now(),
    });

    try {
      const outcome = await runTranslateStream({
        pi: this.pi, ctx, model, sourceText: rawDraft, sourceLangHint: dir.sourceLang,
        targetLang: dir.targetLang, style: cfg.style, glossary: cfg.glossary,
        kind: "draft", signal: abort.signal, now: this.now,
      });
      if (this.gen !== gen || this.uiPromptActive) return false;
      return this.applyDraftTranslationOutcome({ ctx, cfg, rawDraft, expectedDraft, dir, outcome, timedOut });
    } finally {
      clearTimeout(timer);
      if (this.inFlightAbort === abort) this.inFlightAbort = null;
      if (this.busyGen === gen) this.busyGen = null;
    }
  }

  toggleRawDraft(ctx: ExtensionContext, options?: { readonly fromCommand?: boolean }): boolean {
    this.activeCtx = ctx;
    if (!isInteractiveTuiMode(ctx)) return false;
    const state = this.toggleState;
    if (!state || state.raw === state.translated) {
      this.showNotice(ctx, "info", "No translated draft pair to toggle.");
      return false;
    }
    const ui = ctx.ui as TranslateWidgetUiLike;
    const current = ui.getEditorText?.() ?? "";
    const expected = state.showing === "translated" ? state.translated : state.raw;
    if (current !== expected && !(options?.fromCommand && current === "")) {
      this.toggleState = null;
      this.showNotice(ctx, "info", "Draft was manually edited; keeping your edits.");
      return false;
    }
    state.showing = state.showing === "translated" ? "raw" : "translated";
    ui.setEditorText?.(state.showing === "translated" ? state.translated : state.raw);
    const cfg = this.readEffective(ctx).effective.translate;
    this.showDraftPreview(ctx, cfg, state);
    return true;
  }
}
