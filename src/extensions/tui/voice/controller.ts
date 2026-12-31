import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveEffectiveEffectsState } from "../../../core/config/display-config.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { VoiceConfig } from "../../../core/config-schema.js";
import type { VoiceBarState } from "../../../core/tui/voice/bar-render.js";
import { resolveEffectiveVoiceShortcuts } from "../../../core/tui/voice/config.js";
import { SpaceHoldGesture } from "../../../core/tui/voice/hold-gesture.js";
import { VOICE_POLISH_TIMEOUT_MS } from "../../../core/tui/voice/polish-model.js";
import type {
  VoiceRecorderBackendInfo,
  VoiceRecorderCallbacks,
} from "../../../core/tui/voice/recorder.js";
import type { VoiceSttOutcome } from "../../../core/tui/voice/stt-client.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  VOICE_WIDGET_KEY,
  VoiceBarHost,
  type WidgetUiLike,
  formatPrimaryToggleKeyLabel,
  isStopPolishKey,
  mergeDraftWithVoice,
} from "./bar-host.js";
import { collectVoicePolishContext, collectWorkspaceHintPaths } from "./context-collector.js";
import {
  type InFlightPolishMeta,
  type PolishToggleState,
  type VoicePolishRunOutcome,
  applyVoicePolishToEditor,
  resolveSkipPolishRestoredText,
  runVoicePolishRequest,
  toggleVoicePolishDraftInEditor,
} from "./polish-runner.js";
import {
  type PolishDraftOptions,
  preflightVoicePolish,
  preflightVoiceRecording,
} from "./preflight.js";
import {
  type ActiveRecordingMeta,
  FailedVoiceAudioStore,
  type VoiceComposerLike,
  type VoiceControllerDeps,
  VoiceFmCoordinator,
  type VoiceRecorderLike,
  buildRecordingBarState,
  createVoiceRecorderInstance,
  executeVoiceSttRequest,
  stopVoiceRecorderSafely,
  subscribeVoiceEffectsEvent,
} from "./stt-runner.js";

export {
  VOICE_WIDGET_KEY,
  mergeDraftWithVoice,
  type PolishDraftOptions,
  type VoiceComposerLike,
  type VoiceControllerDeps,
  type VoiceRecorderLike,
};
const STATIC_CLOCK_TICK_MS = 500;

export class VoiceController {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: VoiceControllerDeps;
  private readonly now: () => number;
  private readonly polishTimeoutMs: number;
  private readonly bar: VoiceBarHost;
  private readonly holdGesture: SpaceHoldGesture;
  private readonly failedAudio = new FailedVoiceAudioStore();
  private readonly fm: VoiceFmCoordinator;
  private setupOpener: ((ctx: ExtensionContext) => Promise<void>) | undefined;
  private activeCtx: ExtensionContext | null = null;
  private uiPromptActive = false;
  private gen = 0;
  private busyGen: number | null = null;
  private activeRecorder: VoiceRecorderLike | null = null;
  private stoppingRecorder: VoiceRecorderLike | null = null;
  private recordingMeta: ActiveRecordingMeta | null = null;
  private staticClockTimer: ReturnType<typeof setInterval> | null = null;
  private inFlightAbort: AbortController | null = null;
  private inFlightPolish: InFlightPolishMeta | null = null;
  private unsubTerminalInput: (() => void) | null = null;
  private unsubEffects: (() => void) | null = null;
  private toggleState: PolishToggleState | null = null;

  constructor(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env, deps: VoiceControllerDeps = {}) {
    this.pi = pi;
    this.env = env;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.polishTimeoutMs = deps.polishTimeoutMs ?? VOICE_POLISH_TIMEOUT_MS;
    this.setupOpener = deps.onOpenSetup;
    this.fm = new VoiceFmCoordinator(deps.peekFm);
    this.bar = new VoiceBarHost(this.now);
    this.bar.setTickHook(() => this.buildCurrentRecordingState());
    this.holdGesture = new SpaceHoldGesture({
      canTrigger: () => this.canTriggerSpaceHold(),
      getEditorText: () => (this.activeCtx?.ui as WidgetUiLike | undefined)?.getEditorText?.() ?? "",
      setEditorText: (next) => { (this.activeCtx?.ui as WidgetUiLike | undefined)?.setEditorText?.(next); },
      onStart: () => Boolean(this.activeCtx && this.startRecordingInternal(this.activeCtx, "hold", true).ok),
      onEnd: (mode) => { if (this.activeCtx && this.activeRecorder) void this.stopRecording(this.activeCtx, mode); },
      onCancel: () => {
        if (!this.activeCtx) return;
        this.cancelActiveWork(this.activeCtx);
        this.showNotice(this.activeCtx, "info", "Recording cancelled.");
      },
    }, this.now);
  }

  setSetupOpener(opener: (ctx: ExtensionContext) => Promise<void>): void { this.setupOpener = opener; }
  isRecording(): boolean { return this.activeRecorder !== null; }
  hasRetryableAudio(): boolean { return this.failedAudio.has(); }
  getBarState(): VoiceBarState { return this.bar.getState(); }

  onSessionStart(ctx: ExtensionContext): void {
    this.resetRuntime(ctx); this.activeCtx = ctx; this.syncEffectsFromConfig(ctx);
    this.subscribeEffectsEvents(); this.attachSessionInputListener(ctx);
  }
  onSessionTree(ctx: ExtensionContext): void {
    this.resetRuntime(ctx); this.activeCtx = ctx; this.syncEffectsFromConfig(ctx);
    this.attachSessionInputListener(ctx);
  }
  onSessionShutdown(ctx: ExtensionContext): void {
    this.detachEffectsEvents(); this.detachInputListener(); this.resetRuntime(ctx); this.activeCtx = null;
  }
  onUiPromptEnd(): void { this.uiPromptActive = false; }
  onUiPromptStart(): void {
    this.uiPromptActive = true; this.holdGesture.reset(); this.failedAudio.clear();
    this.cancelActiveWork(this.activeCtx); this.bar.setState(this.activeCtx, { kind: "idle" });
  }
  onUserSubmitted(): void {
    this.holdGesture.reset(); this.failedAudio.clear();
    const kind = this.bar.getState().kind;
    if (kind === "preview" || kind === "notice" || kind === "retry") {
      this.toggleState = null; this.bar.setState(this.activeCtx, { kind: "idle" });
    }
  }
  forceDisposeSync(): void {
    this.clearStaticClockTimer(); this.bar.clearAllTimers(); this.holdGesture.dispose(); this.failedAudio.clear();
    this.detachEffectsEvents(); this.detachInputListener();
    this.inFlightAbort?.abort(); this.inFlightAbort = null; this.inFlightPolish = null;
    this.activeRecorder?.forceKillSync(); this.activeRecorder = null;
    this.stoppingRecorder?.forceKillSync(); this.stoppingRecorder = null;
    this.recordingMeta = null; this.busyGen = null; this.fm.reset();
  }

  private readEffective(ctx: ExtensionContext) {
    return resolveEffectiveConfigCached(resolveTeaHome(this.env), ctx.cwd || process.cwd(), this.env);
  }

  private syncEffectsFromConfig(ctx: ExtensionContext): void {
    const eff = resolveEffectiveEffectsState(this.readEffective(ctx).effective.display, this.env);
    this.bar.setEffects({ mode: eff.mode, preset: eff.preset });
  }

  private subscribeEffectsEvents(): void {
    this.detachEffectsEvents();
    this.unsubEffects = subscribeVoiceEffectsEvent(this.pi, (next) => this.bar.setEffects(next));
  }

  private detachEffectsEvents(): void { this.unsubEffects?.(); this.unsubEffects = null; }
  private detachInputListener(): void { this.unsubTerminalInput?.(); this.unsubTerminalInput = null; }
  private clearStaticClockTimer(): void {
    if (this.staticClockTimer !== null) { clearInterval(this.staticClockTimer); this.staticClockTimer = null; }
  }

  private showNotice(ctx: ExtensionContext, level: "info" | "warning" | "error", message: string): void {
    const scheduledGen = this.gen;
    this.bar.showTimedNotice(ctx, level, message, () => this.gen === scheduledGen, () => this.activeCtx);
  }

  private resetRuntime(ctx: ExtensionContext | null): void {
    this.holdGesture.reset(); this.cancelActiveWork(ctx); this.toggleState = null;
    this.uiPromptActive = false; this.bar.setState(ctx ?? this.activeCtx, { kind: "idle" });
  }

  cancelActiveWork(ctx: ExtensionContext | null, options?: { readonly keepHoldGesture?: boolean }): boolean {
    const hadWork = Boolean(this.activeRecorder || this.stoppingRecorder || this.inFlightAbort || this.busyGen !== null || this.failedAudio.has());
    this.gen += 1; this.busyGen = null; this.recordingMeta = null; this.inFlightPolish = null;
    this.failedAudio.clear();
    if (!options?.keepHoldGesture) this.holdGesture.reset();
    this.clearStaticClockTimer(); this.bar.clearNoticeTimer();
    if (this.inFlightAbort) { this.inFlightAbort.abort(); this.inFlightAbort = null; }
    if (this.activeRecorder) { this.activeRecorder.cancel(); this.activeRecorder = null; }
    if (this.stoppingRecorder) { this.stoppingRecorder.cancel(); this.stoppingRecorder = null; }
    this.fm.resumeIfPaused();
    if (hadWork) this.bar.setState(ctx ?? this.activeCtx, { kind: "idle" });
    return hadWork;
  }

  private isComposerInputActive(): boolean {
    const composer = this.deps.getComposer?.();
    return !composer || (composer.focused && !composer.isShowingAutocomplete());
  }

  private canTriggerSpaceHold(): boolean {
    if (!this.activeCtx || this.uiPromptActive || !this.isComposerInputActive()) return false;
    if (this.activeRecorder || this.stoppingRecorder || this.busyGen !== null || this.failedAudio.has()) return false;
    const cfg = this.readEffective(this.activeCtx).effective.voice;
    return cfg.enabled && cfg.holdToTalk;
  }

  private attachSessionInputListener(ctx: ExtensionContext): void {
    this.detachInputListener();
    if (!isInteractiveTuiMode(ctx)) return;
    const ui = ctx.ui as WidgetUiLike | undefined;
    if (typeof ui?.onTerminalInput === "function") {
      this.unsubTerminalInput = ui.onTerminalInput((data: string) => this.handleTerminalInput(ctx, data));
    }
  }

  private handleTerminalInput(ctx: ExtensionContext, data: string): { consume?: boolean } | undefined {
    if (this.activeRecorder) {
      return this.holdGesture.isActive() ? this.holdGesture.handleTerminalInput(data) : this.handleTapRecordingInput(ctx, data);
    }
    if (this.busyGen !== null) return this.handleBusyInput(ctx, data);
    if (this.failedAudio.has() && this.bar.getState().kind === "retry") return this.handleRetryInput(ctx, data);
    this.maybeDismissStalePreviewOnInput(ctx, data);
    return this.holdGesture.handleTerminalInput(data);
  }

  private handleTapRecordingInput(ctx: ExtensionContext, data: string): { consume?: boolean } {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.cancelActiveWork(ctx); this.showNotice(ctx, "info", "Recording cancelled."); return { consume: true };
    }
    if (data === "r" || data === "R") { void this.stopRecording(ctx, "raw"); return { consume: true }; }
    if (isStopPolishKey(data, this.recordingMeta?.recordShortcuts ?? [])) void this.stopRecording(ctx, "polish");
    return { consume: true };
  }

  private handleBusyInput(ctx: ExtensionContext, data: string): { consume?: boolean } | undefined {
    if (!this.isComposerInputActive()) return undefined;
    if (this.bar.getState().kind === "polishing" && (data === "s" || data === "S") && this.inFlightPolish) {
      const kept = this.inFlightPolish;
      const ui = ctx.ui as WidgetUiLike | undefined;
      const liveText = ui?.getEditorText?.() ?? "";
      const skipped = resolveSkipPolishRestoredText(liveText, kept);
      this.cancelActiveWork(ctx);
      if (!skipped.match) return undefined;
      if (skipped.restored !== liveText) ui?.setEditorText?.(skipped.restored);
      this.showRawPreview(ctx, kept.voiceCfg, skipped.restored);
      return { consume: true };
    }
    if (matchesKey(data, "escape")) { this.cancelActiveWork(ctx); return { consume: true }; }
    return undefined;
  }

  private handleRetryInput(ctx: ExtensionContext, data: string): { consume?: boolean } | undefined {
    if (!this.isComposerInputActive()) return undefined;
    if (data === "r" || data === "R") { void this.retryLastTranscription(ctx); return { consume: true }; }
    this.failedAudio.clear();
    this.bar.setState(ctx, { kind: "idle" });
    return matchesKey(data, "escape") ? { consume: true } : undefined;
  }

  private maybeDismissStalePreviewOnInput(ctx: ExtensionContext, data: string): void {
    if (this.bar.getState().kind !== "preview" || !this.toggleState || !data || data.startsWith("\x1b")) return;
    const expected = this.toggleState.showing === "polished" ? this.toggleState.polished : this.toggleState.raw;
    if (((ctx.ui as WidgetUiLike | undefined)?.getEditorText?.() ?? "") !== expected) {
      this.toggleState = null;
      this.bar.setState(ctx, { kind: "idle" });
    }
  }

  async toggleRecording(ctx: ExtensionContext): Promise<void> {
    this.activeCtx = ctx;
    if (this.stoppingRecorder) return;
    if (this.activeRecorder) { await this.stopRecording(ctx, "polish"); return; }
    const res = this.startRecordingInternal(ctx, "tap", Boolean(this.setupOpener && isInteractiveTuiMode(ctx)));
    if (res.ok) return;
    if (this.setupOpener && isInteractiveTuiMode(ctx) && (res.reason === "stt_unconfigured" || res.reason === "recorder_missing")) {
      await this.setupOpener(ctx);
      return;
    }
    if (res.message) ctx.ui?.notify?.(sanitizeTerminalInlineText(res.message), "warning");
  }

  private buildCurrentRecordingState(): VoiceBarState | null {
    if (!this.activeRecorder || !this.recordingMeta) return null;
    return buildRecordingBarState(this.recordingMeta, this.activeRecorder.getStats(), this.now());
  }

  private refreshRecordingSnapshot(): void {
    const next = this.buildCurrentRecordingState();
    if (this.activeCtx && next) this.bar.setState(this.activeCtx, next);
  }

  private buildRecorderCallbacks(ctx: ExtensionContext, gen: number): VoiceRecorderCallbacks {
    return {
      onProgress: () => { if (this.gen === gen && this.activeRecorder) this.refreshRecordingSnapshot(); },
      onMaxDurationReached: () => { if (this.gen === gen && this.activeRecorder) void this.stopRecording(ctx, "polish"); },
      onError: (errMsg) => {
        if (this.gen !== gen) return;
        this.cancelActiveWork(ctx);
        this.showNotice(ctx, "error", `Recorder error: ${errMsg}`);
      },
    };
  }

  private launchRecorderSession(args: {
    readonly ctx: ExtensionContext; readonly gen: number; readonly voiceCfg: VoiceConfig;
    readonly backend: VoiceRecorderBackendInfo; readonly maxSeconds: number;
    readonly triggerMode: "tap" | "hold"; readonly providerLabel: string;
  }): boolean {
    const { ctx, gen, voiceCfg, backend, maxSeconds, triggerMode, providerLabel } = args;
    this.recordingMeta = {
      startedAt: this.now(), maxSeconds, autoPolish: voiceCfg.autoPolish, triggerMode, providerLabel,
      recorderLabel: backend.label, recordShortcuts: resolveEffectiveVoiceShortcuts(voiceCfg).record,
      baseDraft: (ctx.ui as WidgetUiLike).getEditorText?.() ?? "",
    };
    const recorder = createVoiceRecorderInstance({
      createRecorder: this.deps.createRecorder, backend, maxSeconds, env: this.env,
      apiKeyEnv: voiceCfg.stt.apiKeyEnv, callbacks: this.buildRecorderCallbacks(ctx, gen),
    });
    this.activeRecorder = recorder;
    this.bar.setState(ctx, buildRecordingBarState(this.recordingMeta, undefined, this.now()));
    recorder.start();
    if (this.gen !== gen || this.activeRecorder !== recorder) return false;
    this.staticClockTimer = setInterval(() => {
      if (this.gen === gen && this.activeRecorder) this.refreshRecordingSnapshot();
    }, STATIC_CLOCK_TICK_MS);
    this.staticClockTimer.unref?.();
    return true;
  }

  private startRecordingInternal(
    ctx: ExtensionContext,
    triggerMode: "tap" | "hold",
    silentNotify: boolean,
  ): { readonly ok: true } | { readonly ok: false; readonly reason?: string; readonly message?: string } {
    this.activeCtx = ctx;
    if (this.stoppingRecorder) return { ok: false };
    const preflight = preflightVoiceRecording({
      ctx, uiPromptActive: this.uiPromptActive, resolvedCfg: this.readEffective(ctx),
      env: this.env, detectRecorder: this.deps.detectRecorder, silentNotify,
    });
    if (!preflight.ok) {
      if (triggerMode === "hold" && preflight.message) this.showNotice(ctx, "warning", preflight.message);
      return { ok: false, reason: preflight.reason, message: preflight.message };
    }
    this.failedAudio.clear();
    this.cancelActiveWork(ctx, { keepHoldGesture: triggerMode === "hold" });
    if (!this.unsubTerminalInput) this.attachSessionInputListener(ctx);
    const gen = ++this.gen;
    this.busyGen = gen;
    this.toggleState = null;
    this.fm.pauseIfNeeded(preflight.voiceCfg, gen);
    const launched = this.launchRecorderSession({
      ctx, gen, voiceCfg: preflight.voiceCfg, backend: preflight.backend,
      maxSeconds: preflight.effectiveMaxSeconds, triggerMode, providerLabel: preflight.providerLabel,
    });
    return launched ? { ok: true } : { ok: false };
  }

  startRecording(ctx: ExtensionContext, options?: { readonly triggerMode?: "tap" | "hold"; readonly fromOwnPanelClose?: boolean }): boolean {
    // Clearing uiPromptActive when immediately transitioning out of our own closed
    // setup panel avoids Pi's async microtask lag before ui_prompt_end arrives.
    if (options?.fromOwnPanelClose) this.uiPromptActive = false;
    return this.startRecordingInternal(ctx, options?.triggerMode ?? "tap", false).ok;
  }

  private showRawPreview(ctx: ExtensionContext, voiceCfg: VoiceConfig, rawFull: string): void {
    const toggleKeyLabel = formatPrimaryToggleKeyLabel(resolveEffectiveVoiceShortcuts(voiceCfg).toggleRaw);
    this.toggleState = { raw: rawFull, polished: rawFull, showing: "raw" };
    this.bar.setState(ctx, { kind: "preview", showing: "raw", canToggle: false, toggleKeyLabel, settledAtMs: this.now() });
  }

  private async deliverTranscript(
    ctx: ExtensionContext, transcript: string, mode: "polish" | "raw", prefetchedPaths?: readonly string[],
  ): Promise<void> {
    const ui = ctx.ui as WidgetUiLike;
    const liveBase = ui.getEditorText?.() ?? this.recordingMeta?.baseDraft ?? "";
    const rawFull = mergeDraftWithVoice(liveBase, transcript);
    ui.setEditorText?.(rawFull);
    const voiceCfg = this.readEffective(ctx).effective.voice;
    if (mode === "raw" || !voiceCfg.autoPolish) { this.showRawPreview(ctx, voiceCfg, rawFull); return; }
    await this.polishDraft(ctx, { fromVoice: { baseDraft: liveBase, rawSegment: transcript, rawFull } }, prefetchedPaths);
  }

  private async finishTranscriptionPipeline(args: {
    readonly ctx: ExtensionContext; readonly gen: number; readonly wavBuffer: Buffer;
    readonly durationMs: number; readonly mode: "polish" | "raw"; readonly providerLabel: string;
    readonly prefetchedPaths?: readonly string[];
  }): Promise<void> {
    const { ctx, gen, wavBuffer, durationMs, mode, providerLabel, prefetchedPaths } = args;
    const abort = new AbortController();
    this.inFlightAbort = abort;
    this.bar.setState(ctx, { kind: "transcribing", elapsedMs: durationMs, startedAtMs: this.now(), finishing: false, providerLabel });
    let sttOutcome: VoiceSttOutcome | null = null;
    try {
      sttOutcome = await executeVoiceSttRequest({
        ctx, env: this.env, resolvedCfg: this.readEffective(ctx), wavBuffer, signal: abort.signal,
        prefetchedPaths, collectHotwords: this.deps.collectHotwords, transcribeAudio: this.deps.transcribeAudio,
      });
    } finally {
      if (this.inFlightAbort === abort) this.inFlightAbort = null;
      if (this.busyGen === gen) this.busyGen = null;
    }
    if (!sttOutcome || this.gen !== gen || this.uiPromptActive) return;
    if (!sttOutcome.ok) {
      if (sttOutcome.aborted) { this.failedAudio.clear(); return; }
      if (sttOutcome.retryable !== false) {
        this.failedAudio.stash({ wavBuffer, durationMs, mode, providerLabel }, () => {
          if (this.bar.getState().kind === "retry") this.bar.setState(this.activeCtx, { kind: "idle" });
        });
        this.bar.setState(ctx, { kind: "retry", message: sttOutcome.error, retryable: true });
      } else {
        this.failedAudio.clear();
        this.showNotice(ctx, "error", sttOutcome.error);
      }
      return;
    }
    this.failedAudio.clear();
    const transcript = sttOutcome.text.trim();
    if (!transcript) { this.showNotice(ctx, "info", "No speech recognized."); return; }
    await this.deliverTranscript(ctx, transcript, mode, prefetchedPaths);
  }

  async retryLastTranscription(ctx: ExtensionContext): Promise<boolean> {
    this.activeCtx = ctx;
    if (this.activeRecorder || this.stoppingRecorder || this.busyGen !== null) return false;
    const entry = this.failedAudio.take();
    if (!entry) return false;
    const gen = ++this.gen;
    this.busyGen = gen;
    try {
      await this.finishTranscriptionPipeline({ ctx, gen, ...entry });
    } finally {
      entry.wavBuffer.fill(0);
    }
    return true;
  }

  async stopRecording(ctx: ExtensionContext, mode: "polish" | "raw" = "polish"): Promise<void> {
    this.activeCtx = ctx;
    const recorder = this.activeRecorder;
    if (!recorder) return;
    const gen = this.gen;
    const meta = this.recordingMeta;
    const providerLabel = meta?.providerLabel ?? "stt";
    const liveDurationMs = Math.max(recorder.getStats().durationMs, meta ? this.now() - meta.startedAt : 0);
    this.activeRecorder = null; this.stoppingRecorder = recorder; this.holdGesture.reset(); this.clearStaticClockTimer();
    this.bar.setState(ctx, { kind: "transcribing", elapsedMs: liveDurationMs, startedAtMs: this.now(), finishing: true, providerLabel });
    const voiceCfg = this.readEffective(ctx).effective.voice;
    const prefetchPaths = collectWorkspaceHintPaths(ctx.cwd, this.env, [voiceCfg.stt.apiKeyEnv]);
    const stopped = await stopVoiceRecorderSafely(recorder);
    if (this.stoppingRecorder === recorder) this.stoppingRecorder = null;
    this.fm.resumeIfPaused(gen);
    if (!stopped.ok) {
      if (this.busyGen === gen) this.busyGen = null;
      if (this.gen === gen && !this.uiPromptActive) this.showNotice(ctx, "error", `Recorder stop failed: ${stopped.error}`);
      return;
    }
    try {
      if (this.gen !== gen || this.uiPromptActive) return;
      if (stopped.recording.stats.isSilent) {
        this.busyGen = null;
        this.showNotice(ctx, "warning", "No speech detected — check microphone input or terminal mic permission.");
        return;
      }
      const prefetchedPaths = await prefetchPaths.catch(() => undefined);
      if (this.gen !== gen || this.uiPromptActive) return;
      await this.finishTranscriptionPipeline({
        ctx, gen, wavBuffer: stopped.recording.wavBuffer, durationMs: stopped.recording.stats.durationMs, mode, providerLabel, prefetchedPaths,
      });
    } finally {
      stopped.recording.wavBuffer.fill(0);
    }
  }

  private settleFailedPolish(ctx: ExtensionContext, outcome: Extract<VoicePolishRunOutcome, { readonly ok: false }>, timedOut: boolean): void {
    if (timedOut) this.showNotice(ctx, "warning", "Polish timed out (kept original draft).");
    else if (!outcome.aborted) this.showNotice(ctx, "warning", `Kept original draft (${outcome.error})`);
    else this.bar.setState(ctx, { kind: "idle" });
  }

  private async executePolishRun(args: {
    readonly ctx: ExtensionContext; readonly gen: number; readonly voiceCfg: VoiceConfig;
    readonly expectedDraft: string; readonly rawBasis: string; readonly rawSegment: string;
    readonly model: NonNullable<ExtensionContext["model"]>; readonly options?: PolishDraftOptions;
    readonly prefetchedPaths?: readonly string[]; readonly abort: AbortController; readonly isTimedOut: () => boolean;
  }): Promise<boolean> {
    const { ctx, gen, voiceCfg, expectedDraft, rawBasis, rawSegment, model, options, prefetchedPaths, abort, isTimedOut } = args;
    const collected = await (this.deps.collectContext ?? collectVoicePolishContext)({
      pi: this.pi, ctx, env: this.env, rawText: rawSegment, explicitStyle: options?.style, prefetchedWorkspacePaths: prefetchedPaths,
    });
    if (this.gen !== gen || this.uiPromptActive) return false;
    if (abort.signal.aborted) { if (isTimedOut()) this.showNotice(ctx, "warning", "Polish timed out (kept original draft)."); return false; }
    this.bar.setState(ctx, { kind: "polishing", style: collected.style, startedAtMs: this.now(), canSkip: true });
    const outcome = await runVoicePolishRequest({ pi: this.pi, ctx, model, rawSegment, collected, signal: abort.signal, now: this.now });
    if (this.gen !== gen || this.uiPromptActive) return false;
    if (!outcome.ok) { this.settleFailedPolish(ctx, outcome, isTimedOut()); return false; }
    const applied = applyVoicePolishToEditor({
      ctx, voiceCfg, expectedDraft, rawBasis, polishedSegment: outcome.text, style: outcome.style, nowMs: this.now(), fromVoice: options?.fromVoice,
    });
    if (!applied.applied) { this.bar.setState(ctx, { kind: "idle" }); return false; }
    this.toggleState = applied.toggleState; this.bar.setState(ctx, applied.barState);
    return true;
  }

  async polishDraft(ctx: ExtensionContext, options?: PolishDraftOptions, prefetchedPaths?: readonly string[]): Promise<boolean> {
    this.activeCtx = ctx;
    const preflight = preflightVoicePolish({
      ctx, uiPromptActive: this.uiPromptActive, resolvedCfg: this.readEffective(ctx), options, priorToggleRaw: this.toggleState?.raw, env: this.env,
    });
    if (!preflight.ok) {
      if (preflight.fallbackRawFull && preflight.voiceCfg) this.showRawPreview(ctx, preflight.voiceCfg, preflight.fallbackRawFull);
      else if (preflight.notice) this.showNotice(ctx, preflight.notice.level, preflight.notice.message);
      return false;
    }
    const { voiceCfg, expectedDraft, rawSegment, model } = preflight;
    const rawBasis = options?.fromVoice ? options.fromVoice.rawFull : rawSegment;
    this.cancelActiveWork(ctx);
    const gen = ++this.gen; this.busyGen = gen;
    const abort = new AbortController(); this.inFlightAbort = abort;
    this.inFlightPolish = { expectedDraft, rawFull: rawBasis, voiceCfg, fromVoice: Boolean(options?.fromVoice) };
    let timedOut = false;
    const timeoutTimer = setTimeout(() => { timedOut = true; abort.abort(); }, this.polishTimeoutMs);
    timeoutTimer.unref?.();
    try {
      return await this.executePolishRun({
        ctx, gen, voiceCfg, expectedDraft, rawBasis, rawSegment, model, options, prefetchedPaths, abort, isTimedOut: () => timedOut,
      });
    } finally {
      clearTimeout(timeoutTimer);
      if (this.inFlightAbort === abort) this.inFlightAbort = null;
      if (this.busyGen === gen) { this.busyGen = null; this.inFlightPolish = null; }
    }
  }

  toggleRawPolished(ctx: ExtensionContext, options?: { readonly fromCommand?: boolean }): boolean {
    this.activeCtx = ctx;
    if (!isInteractiveTuiMode(ctx)) return false;
    const res = toggleVoicePolishDraftInEditor({
      ctx, voiceCfg: this.readEffective(ctx).effective.voice, state: this.toggleState, fromCommand: options?.fromCommand,
    });
    if (!res.ok) { if (res.clearState) this.toggleState = null; this.showNotice(ctx, "info", res.notice); return false; }
    this.bar.setState(ctx, res.barState);
    return true;
  }
}
