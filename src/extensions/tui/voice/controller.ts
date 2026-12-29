import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import type { VoiceConfig, VoicePolishStyle } from "../../../core/config-schema.js";
import { type FmRadioService, peekSharedFmRadioService } from "../../../core/tui/fm/service.js";
import type { VoiceBarState } from "../../../core/tui/voice/bar-render.js";
import { resolveEffectiveVoiceShortcuts } from "../../../core/tui/voice/config.js";
import { VOICE_POLISH_TIMEOUT_MS } from "../../../core/tui/voice/polish-model.js";
import {
  type DetectVoiceRecorderResult,
  type VoiceRecorderBackendInfo,
  type VoiceRecorderCallbacks,
  type VoiceRecordingResult,
  VoiceRecorderSession,
} from "../../../core/tui/voice/recorder.js";
import {
  type VoiceModelRegistryLike,
  resolveVoiceSttCredentials,
} from "../../../core/tui/voice/stt-auth.js";
import { type VoiceSttOutcome, type VoiceSttRequest, transcribeWavAudio } from "../../../core/tui/voice/stt-client.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  VOICE_WIDGET_KEY,
  VoiceBarHost,
  type WidgetUiLike,
  formatPrimaryToggleKeyLabel,
  isStopPolishKey,
  mergeDraftWithVoice,
} from "./bar-host.js";
import {
  type CollectedVoicePolishContext,
  collectVoicePolishContext,
  collectVoiceSttHotwordPrompt,
} from "./context-collector.js";
import { type VoicePolishRunOutcome, runVoicePolishRequest } from "./polish-runner.js";
import {
  type FromVoicePolishPayload,
  type PolishDraftOptions,
  preflightVoicePolish,
  preflightVoiceRecording,
} from "./preflight.js";

export { VOICE_WIDGET_KEY, mergeDraftWithVoice, type PolishDraftOptions };
const RECORDING_TICK_MS = 120;

export interface VoiceRecorderLike {
  readonly backend: VoiceRecorderBackendInfo;
  start(): void;
  getStats(): { readonly durationMs: number; readonly levels: readonly number[]; readonly isSilent: boolean };
  stop(): Promise<VoiceRecordingResult>;
  cancel(): void;
  forceKillSync(): void;
}

export interface VoiceControllerDeps {
  readonly now?: () => number;
  readonly polishTimeoutMs?: number;
  readonly detectRecorder?: (env: NodeJS.ProcessEnv) => DetectVoiceRecorderResult;
  readonly createRecorder?: (args: {
    readonly backend: VoiceRecorderBackendInfo;
    readonly maxSeconds: number;
    readonly env: NodeJS.ProcessEnv;
    readonly extraScrubEnvKeys?: readonly (string | undefined)[];
    readonly callbacks: VoiceRecorderCallbacks;
  }) => VoiceRecorderLike;
  readonly transcribeAudio?: (req: VoiceSttRequest) => Promise<VoiceSttOutcome>;
  readonly collectContext?: (args: {
    readonly pi: ExtensionAPI;
    readonly ctx: ExtensionContext;
    readonly env: NodeJS.ProcessEnv;
    readonly rawText: string;
    readonly explicitStyle?: VoicePolishStyle;
  }) => Promise<CollectedVoicePolishContext>;
  readonly collectHotwords?: (args: {
    readonly ctx: ExtensionContext;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<string | undefined>;
  readonly peekFm?: () => FmRadioService | undefined;
}

interface PolishToggleState {
  readonly raw: string;
  readonly polished: string;
  showing: "polished" | "raw";
  readonly style?: VoicePolishStyle;
}

export class VoiceController {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: VoiceControllerDeps;
  private readonly now: () => number;
  private readonly polishTimeoutMs: number;
  private readonly bar = new VoiceBarHost();
  private activeCtx: ExtensionContext | null = null;
  private uiPromptActive = false;
  private gen = 0;
  private busyGen: number | null = null;
  private activeRecorder: VoiceRecorderLike | null = null;
  private stoppingRecorder: VoiceRecorderLike | null = null;
  private recordStartedAt = 0;
  private recordMaxSeconds = 120;
  private recordAutoPolish = true;
  private recordBaseDraft = "";
  private recordTickTimer: ReturnType<typeof setInterval> | null = null;
  private inFlightAbort: AbortController | null = null;
  private unsubTerminalInput: (() => void) | null = null;
  private pausedFmGen: number | null = null;
  private toggleState: PolishToggleState | null = null;

  constructor(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env, deps: VoiceControllerDeps = {}) {
    this.pi = pi;
    this.env = env;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.polishTimeoutMs = deps.polishTimeoutMs ?? VOICE_POLISH_TIMEOUT_MS;
  }

  isRecording(): boolean { return this.activeRecorder !== null; }
  getBarState(): VoiceBarState { return this.bar.getState(); }
  onSessionStart(ctx: ExtensionContext): void { this.resetRuntime(ctx); this.activeCtx = ctx; }
  onSessionTree(ctx: ExtensionContext): void { this.resetRuntime(ctx); this.activeCtx = ctx; }
  onSessionShutdown(ctx: ExtensionContext): void { this.resetRuntime(ctx); this.activeCtx = null; }
  onUiPromptEnd(): void { this.uiPromptActive = false; }

  onUiPromptStart(): void {
    this.uiPromptActive = true;
    this.cancelActiveWork(this.activeCtx);
    this.bar.setState(this.activeCtx, { kind: "idle" });
  }

  onUserSubmitted(): void {
    const kind = this.bar.getState().kind;
    if (kind === "preview" || kind === "notice") {
      this.toggleState = null;
      this.bar.setState(this.activeCtx, { kind: "idle" });
    }
  }

  forceDisposeSync(): void {
    this.clearTickTimer();
    this.bar.clearNoticeTimer();
    this.detachInputListener();
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.activeRecorder?.forceKillSync();
    this.activeRecorder = null;
    this.stoppingRecorder?.forceKillSync();
    this.stoppingRecorder = null;
    this.busyGen = null;
    this.pausedFmGen = null;
  }

  private readEffective(ctx: ExtensionContext) {
    return resolveEffectiveConfigCached(resolveTeaHome(this.env), ctx.cwd || process.cwd(), this.env);
  }

  private clearTickTimer(): void {
    if (this.recordTickTimer !== null) { clearInterval(this.recordTickTimer); this.recordTickTimer = null; }
  }

  private detachInputListener(): void {
    this.unsubTerminalInput?.();
    this.unsubTerminalInput = null;
  }

  private pauseFmIfNeeded(voiceCfg: VoiceConfig, gen: number): void {
    if (!voiceCfg.pauseFmOnRecord) return;
    const fm = (this.deps.peekFm ?? peekSharedFmRadioService)();
    const status = fm?.getSnapshot().status;
    if (fm && (status === "playing" || status === "buffering")) {
      fm.pause();
      this.pausedFmGen = gen;
    }
  }

  private resumeFmIfPaused(expectedGen?: number): void {
    if (this.pausedFmGen === null) return;
    if (expectedGen !== undefined && this.pausedFmGen !== expectedGen) return;
    this.pausedFmGen = null;
    const fm = (this.deps.peekFm ?? peekSharedFmRadioService)();
    if (fm && fm.getSnapshot().status === "paused") fm.resume();
  }

  private showNotice(ctx: ExtensionContext, level: "info" | "warning" | "error", message: string): void {
    const scheduledGen = this.gen;
    this.bar.showTimedNotice(ctx, level, message, () => this.gen === scheduledGen, () => this.activeCtx);
  }

  private resetRuntime(ctx: ExtensionContext | null): void {
    this.cancelActiveWork(ctx);
    this.toggleState = null;
    this.uiPromptActive = false;
    this.bar.setState(ctx ?? this.activeCtx, { kind: "idle" });
  }

  cancelActiveWork(ctx: ExtensionContext | null): boolean {
    const hadWork = Boolean(this.activeRecorder || this.stoppingRecorder || this.inFlightAbort || this.busyGen !== null);
    this.gen += 1;
    this.busyGen = null;
    this.clearTickTimer();
    this.bar.clearNoticeTimer();
    this.detachInputListener();
    if (this.inFlightAbort) { this.inFlightAbort.abort(); this.inFlightAbort = null; }
    if (this.activeRecorder) { this.activeRecorder.cancel(); this.activeRecorder = null; }
    if (this.stoppingRecorder) { this.stoppingRecorder.cancel(); this.stoppingRecorder = null; }
    this.resumeFmIfPaused();
    if (hadWork) this.bar.setState(ctx ?? this.activeCtx, { kind: "idle" });
    return hadWork;
  }

  private attachRecordingInputHandler(ctx: ExtensionContext, voiceCfg: VoiceConfig): void {
    this.detachInputListener();
    const ui = ctx.ui as WidgetUiLike | undefined;
    if (typeof ui?.onTerminalInput !== "function") return;
    const recordShortcuts = resolveEffectiveVoiceShortcuts(voiceCfg).record;
    this.unsubTerminalInput = ui.onTerminalInput((data: string) => {
      if (!this.activeRecorder) return undefined;
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        this.cancelActiveWork(ctx);
        this.showNotice(ctx, "info", "Recording cancelled.");
        return { consume: true };
      }
      if (data === "r" || data === "R") { void this.stopRecording(ctx, "raw"); return { consume: true }; }
      if (isStopPolishKey(data, recordShortcuts)) void this.stopRecording(ctx, "polish");
      return { consume: true };
    });
  }

  private attachBusyCancelHandler(ctx: ExtensionContext, expectedGen: number): void {
    this.detachInputListener();
    const ui = ctx.ui as WidgetUiLike | undefined;
    if (typeof ui?.onTerminalInput !== "function") return;
    this.unsubTerminalInput = ui.onTerminalInput((data: string) => {
      if (this.gen !== expectedGen || this.busyGen !== expectedGen) return undefined;
      if (matchesKey(data, "escape")) { this.cancelActiveWork(ctx); return { consume: true }; }
      return undefined;
    });
  }

  async toggleRecording(ctx: ExtensionContext): Promise<void> {
    this.activeCtx = ctx;
    if (this.stoppingRecorder) return;
    if (this.activeRecorder) { await this.stopRecording(ctx, "polish"); return; }
    this.startRecording(ctx);
  }

  private createRecorderCallbacks(ctx: ExtensionContext, gen: number): VoiceRecorderCallbacks {
    return {
      onProgress: (stats) => {
        if (this.gen !== gen || !this.activeRecorder) return;
        this.bar.setState(ctx, {
          kind: "recording",
          elapsedMs: Math.max(stats.durationMs, this.now() - this.recordStartedAt),
          maxSeconds: this.recordMaxSeconds,
          levels: stats.levels,
          autoPolish: this.recordAutoPolish,
        });
      },
      onMaxDurationReached: () => {
        if (this.gen === gen && this.activeRecorder) void this.stopRecording(ctx, "polish");
      },
      onError: (errMsg) => {
        if (this.gen !== gen) return;
        this.cancelActiveWork(ctx);
        this.showNotice(ctx, "error", `Recorder error: ${errMsg}`);
      },
    };
  }

  startRecording(ctx: ExtensionContext): boolean {
    this.activeCtx = ctx;
    if (this.stoppingRecorder) return false;
    const preflight = preflightVoiceRecording({
      ctx,
      uiPromptActive: this.uiPromptActive,
      resolvedCfg: this.readEffective(ctx),
      env: this.env,
      detectRecorder: this.deps.detectRecorder,
    });
    if (!preflight.ok) return false;
    const { voiceCfg, backend } = preflight;

    this.cancelActiveWork(ctx);
    const gen = ++this.gen;
    this.busyGen = gen;
    this.recordBaseDraft = (ctx.ui as WidgetUiLike).getEditorText?.() ?? "";
    this.recordStartedAt = this.now();
    this.recordMaxSeconds = voiceCfg.maxRecordSeconds;
    this.recordAutoPolish = voiceCfg.autoPolish;
    this.toggleState = null;
    this.pauseFmIfNeeded(voiceCfg, gen);

    const callbacks = this.createRecorderCallbacks(ctx, gen);
    const extraScrubEnvKeys = voiceCfg.stt.apiKeyEnv ? [voiceCfg.stt.apiKeyEnv] : undefined;
    const recorder = this.deps.createRecorder
      ? this.deps.createRecorder({ backend, maxSeconds: voiceCfg.maxRecordSeconds, env: this.env, extraScrubEnvKeys, callbacks })
      : new VoiceRecorderSession({ backend, maxSeconds: voiceCfg.maxRecordSeconds, env: this.env, extraScrubEnvKeys, callbacks });
    this.activeRecorder = recorder;
    this.attachRecordingInputHandler(ctx, voiceCfg);
    this.bar.setState(ctx, {
      kind: "recording",
      elapsedMs: 0,
      maxSeconds: voiceCfg.maxRecordSeconds,
      levels: [],
      autoPolish: voiceCfg.autoPolish,
    });
    recorder.start();
    if (this.gen !== gen || this.activeRecorder !== recorder) return false;

    this.recordTickTimer = setInterval(() => {
      if (this.gen !== gen || !this.activeRecorder) return;
      this.bar.setState(ctx, {
        kind: "recording",
        elapsedMs: this.now() - this.recordStartedAt,
        maxSeconds: this.recordMaxSeconds,
        levels: this.activeRecorder.getStats().levels,
        autoPolish: this.recordAutoPolish,
      });
    }, RECORDING_TICK_MS);
    this.recordTickTimer.unref?.();
    return true;
  }

  private async runTranscription(ctx: ExtensionContext, gen: number, recording: VoiceRecordingResult): Promise<VoiceSttOutcome | null> {
    const resolvedCfg = this.readEffective(ctx);
    const voiceCfg = resolvedCfg.effective.voice;
    const abortController = new AbortController();
    this.inFlightAbort = abortController;
    this.attachBusyCancelHandler(ctx, gen);
    this.bar.setState(ctx, { kind: "transcribing", elapsedMs: recording.stats.durationMs });

    try {
      const creds = await resolveVoiceSttCredentials({
        config: voiceCfg,
        configErrors: resolvedCfg.errors,
        registry: ctx.modelRegistry as unknown as VoiceModelRegistryLike | undefined,
        env: this.env,
      });
      if (this.gen !== gen || abortController.signal.aborted) return null;
      if (!creds.ok) return { ok: false, error: creds.error };

      const hotwordPrompt = await (this.deps.collectHotwords ?? collectVoiceSttHotwordPrompt)({ ctx, env: this.env });
      if (this.gen !== gen || abortController.signal.aborted) return null;
      return await (this.deps.transcribeAudio ?? transcribeWavAudio)({
        wavBuffer: recording.wavBuffer,
        endpointUrl: creds.endpointUrl,
        model: creds.model,
        apiKey: creds.apiKey,
        language: voiceCfg.stt.language,
        prompt: hotwordPrompt,
        timeoutMs: voiceCfg.stt.timeoutMs,
        signal: abortController.signal,
      });
    } finally {
      if (this.inFlightAbort === abortController) this.inFlightAbort = null;
      this.detachInputListener();
    }
  }

  private showRawPreview(ctx: ExtensionContext, voiceCfg: VoiceConfig, rawFull: string): void {
    const toggleKeyLabel = formatPrimaryToggleKeyLabel(resolveEffectiveVoiceShortcuts(voiceCfg).toggleRaw);
    this.toggleState = { raw: rawFull, polished: rawFull, showing: "raw" };
    this.bar.setState(ctx, { kind: "preview", showing: "raw", canToggle: false, toggleKeyLabel });
  }

  private async deliverTranscript(ctx: ExtensionContext, transcript: string, mode: "polish" | "raw"): Promise<void> {
    const ui = ctx.ui as WidgetUiLike;
    // Re-read live editor text so edits made during async transcription are preserved.
    const liveBase = ui.getEditorText?.() ?? this.recordBaseDraft;
    const rawFull = mergeDraftWithVoice(liveBase, transcript);
    ui.setEditorText?.(rawFull);
    const voiceCfg = this.readEffective(ctx).effective.voice;
    if (mode === "raw" || !voiceCfg.autoPolish) {
      this.showRawPreview(ctx, voiceCfg, rawFull);
      return;
    }
    await this.polishDraft(ctx, { fromVoice: { baseDraft: liveBase, rawSegment: transcript, rawFull } });
  }

  async stopRecording(ctx: ExtensionContext, mode: "polish" | "raw" = "polish"): Promise<void> {
    this.activeCtx = ctx;
    const recorder = this.activeRecorder;
    if (!recorder) return;
    const gen = this.gen;
    this.activeRecorder = null;
    this.stoppingRecorder = recorder;
    this.clearTickTimer();
    this.detachInputListener();

    let recording: VoiceRecordingResult;
    try {
      recording = await recorder.stop();
    } finally {
      if (this.stoppingRecorder === recorder) this.stoppingRecorder = null;
      this.resumeFmIfPaused(gen);
    }
    if (this.gen !== gen || this.uiPromptActive) return;
    if (recording.stats.isSilent) {
      this.busyGen = null;
      this.showNotice(ctx, "warning", "No speech detected — check microphone input or terminal mic permission.");
      return;
    }

    const sttOutcome = await this.runTranscription(ctx, gen, recording);
    if (this.busyGen === gen) this.busyGen = null;
    if (!sttOutcome || this.gen !== gen || this.uiPromptActive) return;
    if (!sttOutcome.ok) {
      if (!sttOutcome.aborted) this.showNotice(ctx, "error", sttOutcome.error);
      return;
    }
    const transcript = sttOutcome.text.trim();
    if (!transcript) { this.showNotice(ctx, "info", "No speech recognized."); return; }
    await this.deliverTranscript(ctx, transcript, mode);
  }

  private applyPolishResult(args: {
    readonly ctx: ExtensionContext;
    readonly voiceCfg: VoiceConfig;
    readonly expectedDraft: string;
    readonly rawBasis: string;
    readonly polishedSegment: string;
    readonly style: VoicePolishStyle;
    readonly fromVoice?: FromVoicePolishPayload;
  }): boolean {
    const { ctx, voiceCfg, expectedDraft, rawBasis, polishedSegment, style, fromVoice } = args;
    const ui = ctx.ui as WidgetUiLike;
    if ((ui.getEditorText?.() ?? "") !== expectedDraft) {
      this.bar.setState(ctx, { kind: "idle" });
      return false;
    }
    const nextFull = fromVoice ? mergeDraftWithVoice(fromVoice.baseDraft, polishedSegment) : polishedSegment;
    ui.setEditorText?.(nextFull);
    const toggleKeyLabel = formatPrimaryToggleKeyLabel(resolveEffectiveVoiceShortcuts(voiceCfg).toggleRaw);
    this.toggleState = { raw: rawBasis, polished: nextFull, showing: "polished", style };
    this.bar.setState(ctx, {
      kind: "preview",
      showing: "polished",
      style,
      canToggle: nextFull !== rawBasis,
      toggleKeyLabel,
    });
    return true;
  }

  private settleFailedPolish(ctx: ExtensionContext, outcome: Extract<VoicePolishRunOutcome, { readonly ok: false }>, timedOut: boolean): void {
    if (timedOut) this.showNotice(ctx, "warning", "Polish timed out (kept original draft).");
    else if (!outcome.aborted) this.showNotice(ctx, "warning", `Kept original draft (${outcome.error})`);
    else this.bar.setState(ctx, { kind: "idle" });
  }

  private handlePolishPreflightFailure(
    ctx: ExtensionContext,
    preflight: Extract<ReturnType<typeof preflightVoicePolish>, { readonly ok: false }>,
  ): void {
    if (preflight.fallbackRawFull && preflight.voiceCfg) this.showRawPreview(ctx, preflight.voiceCfg, preflight.fallbackRawFull);
    else if (preflight.notice) this.showNotice(ctx, preflight.notice.level, preflight.notice.message);
  }

  async polishDraft(ctx: ExtensionContext, options?: PolishDraftOptions): Promise<boolean> {
    this.activeCtx = ctx;
    const preflight = preflightVoicePolish({
      ctx,
      uiPromptActive: this.uiPromptActive,
      resolvedCfg: this.readEffective(ctx),
      options,
      priorToggleRaw: this.toggleState?.raw,
    });
    if (!preflight.ok) { this.handlePolishPreflightFailure(ctx, preflight); return false; }
    const { voiceCfg, expectedDraft, rawSegment, model } = preflight;
    const rawBasis = options?.fromVoice ? options.fromVoice.rawFull : rawSegment;

    this.cancelActiveWork(ctx);
    const gen = ++this.gen;
    this.busyGen = gen;
    const abortController = new AbortController();
    this.inFlightAbort = abortController;
    let timedOut = false;
    const timeoutTimer = setTimeout(() => { timedOut = true; abortController.abort(); }, this.polishTimeoutMs);
    timeoutTimer.unref?.();
    this.attachBusyCancelHandler(ctx, gen);

    try {
      const collected = await (this.deps.collectContext ?? collectVoicePolishContext)({
        pi: this.pi, ctx, env: this.env, rawText: rawSegment, explicitStyle: options?.style,
      });
      if (this.gen !== gen || this.uiPromptActive) return false;
      if (abortController.signal.aborted) {
        if (timedOut) this.showNotice(ctx, "warning", "Polish timed out (kept original draft).");
        return false;
      }
      this.bar.setState(ctx, { kind: "polishing", style: collected.style });
      const outcome = await runVoicePolishRequest({
        pi: this.pi, ctx, model, rawSegment, collected, signal: abortController.signal, now: this.now,
      });
      if (this.gen !== gen || this.uiPromptActive) return false;
      if (!outcome.ok) { this.settleFailedPolish(ctx, outcome, timedOut); return false; }
      return this.applyPolishResult({
        ctx, voiceCfg, expectedDraft, rawBasis, polishedSegment: outcome.text, style: outcome.style, fromVoice: options?.fromVoice,
      });
    } finally {
      clearTimeout(timeoutTimer);
      if (this.inFlightAbort === abortController) this.inFlightAbort = null;
      if (this.busyGen === gen) this.busyGen = null;
      this.detachInputListener();
    }
  }

  toggleRawPolished(ctx: ExtensionContext, options?: { readonly fromCommand?: boolean }): boolean {
    this.activeCtx = ctx;
    if (!isInteractiveTuiMode(ctx)) return false;
    const state = this.toggleState;
    if (!state || state.raw === state.polished) {
      this.showNotice(ctx, "info", "No polished voice/draft pair to toggle.");
      return false;
    }
    const ui = ctx.ui as WidgetUiLike;
    const current = ui.getEditorText?.() ?? "";
    const expected = state.showing === "polished" ? state.polished : state.raw;
    if (current !== expected && !(options?.fromCommand && current === "")) {
      this.toggleState = null;
      this.showNotice(ctx, "info", "Draft was manually edited; keeping your edits.");
      return false;
    }
    const nextShowing = state.showing === "polished" ? "raw" : "polished";
    state.showing = nextShowing;
    ui.setEditorText?.(nextShowing === "polished" ? state.polished : state.raw);
    const toggleKeyLabel = formatPrimaryToggleKeyLabel(resolveEffectiveVoiceShortcuts(this.readEffective(ctx).effective.voice).toggleRaw);
    this.bar.setState(ctx, {
      kind: "preview",
      showing: nextShowing,
      ...(state.style ? { style: state.style } : {}),
      canToggle: true,
      toggleKeyLabel,
    });
    return true;
  }
}
