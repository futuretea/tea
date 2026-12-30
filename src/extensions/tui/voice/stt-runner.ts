import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TUI_EFFECTS_CHANGED_EVENT } from "../../../core/config/display-config.js";
import type { ConfigResolveResult, EffectsDisplayMode, EffectsPreset, VoiceConfig, VoicePolishStyle } from "../../../core/config-schema.js";
import type { VoiceBarState } from "../../../core/tui/voice/bar-render.js";
import { type FmRadioService, peekSharedFmRadioService } from "../../../core/tui/fm/service.js";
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
import { readSelectedModel } from "../../session/branch-state.js";
import { type CollectedVoicePolishContext, collectVoiceSttHotwordPrompt } from "./context-collector.js";

const FAILED_AUDIO_TTL_MS = 60_000;

export interface ActiveRecordingMeta {
  readonly startedAt: number;
  readonly maxSeconds: number;
  readonly autoPolish: boolean;
  readonly triggerMode: "tap" | "hold";
  readonly providerLabel: string;
  readonly recorderLabel: string;
  readonly recordShortcuts: readonly string[];
  readonly baseDraft: string;
}

export function buildRecordingBarState(
  meta: ActiveRecordingMeta,
  stats: ReturnType<VoiceRecorderLike["getStats"]> | undefined,
  nowMs: number,
): VoiceBarState {
  return {
    kind: "recording",
    elapsedMs: stats ? Math.max(stats.durationMs, nowMs - meta.startedAt) : 0,
    maxSeconds: meta.maxSeconds,
    levels: stats?.levels ?? [],
    currentLevel: stats?.currentLevel ?? 0,
    hasAudioData: stats?.hasAudioData ?? false,
    hasSpeechSignal: stats?.hasSpeechSignal ?? false,
    autoPolish: meta.autoPolish,
    triggerMode: meta.triggerMode,
    providerLabel: meta.providerLabel,
    recorderLabel: meta.recorderLabel,
  };
}

export interface VoiceComposerLike {
  readonly focused: boolean;
  isShowingAutocomplete(): boolean;
}

export interface VoiceRecorderLike {
  readonly backend: VoiceRecorderBackendInfo;
  start(): void;
  getStats(): {
    readonly durationMs: number;
    readonly currentLevel?: number;
    readonly levels: readonly number[];
    readonly hasAudioData?: boolean;
    readonly hasSpeechSignal?: boolean;
    readonly isSilent: boolean;
  };
  stop(): Promise<VoiceRecordingResult>;
  cancel(): void;
  forceKillSync(): void;
}

export interface VoiceControllerDeps {
  readonly now?: () => number;
  readonly polishTimeoutMs?: number;
  readonly getComposer?: () => VoiceComposerLike | undefined;
  readonly onOpenSetup?: (ctx: ExtensionContext) => Promise<void>;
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
    readonly prefetchedWorkspacePaths?: readonly string[];
  }) => Promise<CollectedVoicePolishContext>;
  readonly collectHotwords?: (args: {
    readonly ctx: ExtensionContext;
    readonly env: NodeJS.ProcessEnv;
    readonly prefetchedWorkspacePaths?: readonly string[];
  }) => Promise<string | undefined>;
  readonly peekFm?: () => FmRadioService | undefined;
}

export function createVoiceRecorderInstance(args: {
  readonly createRecorder?: VoiceControllerDeps["createRecorder"];
  readonly backend: VoiceRecorderBackendInfo;
  readonly maxSeconds: number;
  readonly env: NodeJS.ProcessEnv;
  readonly apiKeyEnv?: string;
  readonly callbacks: VoiceRecorderCallbacks;
}): VoiceRecorderLike {
  const extraScrubEnvKeys = args.apiKeyEnv ? [args.apiKeyEnv] : undefined;
  return args.createRecorder
    ? args.createRecorder({
        backend: args.backend,
        maxSeconds: args.maxSeconds,
        env: args.env,
        extraScrubEnvKeys,
        callbacks: args.callbacks,
      })
    : new VoiceRecorderSession({
        backend: args.backend,
        maxSeconds: args.maxSeconds,
        env: args.env,
        extraScrubEnvKeys,
        callbacks: args.callbacks,
      });
}

export function subscribeVoiceEffectsEvent(
  pi: ExtensionAPI,
  onChange: (next: { readonly mode: EffectsDisplayMode; readonly preset: EffectsPreset }) => void,
): (() => void) | null {
  const events = pi.events as { on?: (name: string, fn: (payload: unknown) => void) => () => void } | undefined;
  if (typeof events?.on !== "function") return null;
  return events.on(TUI_EFFECTS_CHANGED_EVENT, (payload) => {
    if (!payload || typeof payload !== "object") return;
    const rec = payload as { mode?: EffectsDisplayMode; preset?: EffectsPreset };
    if (rec.mode && rec.preset) onChange({ mode: rec.mode, preset: rec.preset });
  });
}

export interface FailedVoiceAudioEntry {
  readonly wavBuffer: Buffer;
  readonly durationMs: number;
  readonly mode: "polish" | "raw";
  readonly providerLabel: string;
}

/**
 * Holds a single in-memory retryable WAV buffer with TTL and guaranteed
 * zero-fill wiping on clear/expiry/dispose so audio never lingers in memory.
 */
export class FailedVoiceAudioStore {
  private entry: (FailedVoiceAudioEntry & { readonly timer: ReturnType<typeof setTimeout> }) | null = null;

  has(): boolean {
    return this.entry !== null;
  }

  /**
   * Transfers ownership of the stashed WAV buffer to the caller and cancels the
   * TTL timer so expiry can never zero an in-flight retry buffer.
   */
  take(): FailedVoiceAudioEntry | null {
    if (!this.entry) return null;
    clearTimeout(this.entry.timer);
    const { wavBuffer, durationMs, mode, providerLabel } = this.entry;
    this.entry = null;
    return { wavBuffer, durationMs, mode, providerLabel };
  }

  stash(
    item: FailedVoiceAudioEntry,
    onExpire: () => void,
  ): void {
    // Copy BEFORE clearing so retrying the currently stashed buffer never copies zeroed bytes.
    const copy = Buffer.from(item.wavBuffer);
    this.clear();
    const timer = setTimeout(() => {
      if (this.entry?.wavBuffer === copy) {
        this.clear();
        onExpire();
      }
    }, FAILED_AUDIO_TTL_MS);
    timer.unref?.();
    this.entry = { ...item, wavBuffer: copy, timer };
  }

  clear(): void {
    if (!this.entry) return;
    clearTimeout(this.entry.timer);
    this.entry.wavBuffer.fill(0);
    this.entry = null;
  }
}

/**
 * Coordinates temporary pausing and generation-scoped resuming of `/fm`
 * playback during voice recording without touching disk state.
 */
export class VoiceFmCoordinator {
  private readonly peekFm: () => FmRadioService | undefined;
  private pausedGen: number | null = null;

  constructor(peekFm?: () => FmRadioService | undefined) {
    this.peekFm = peekFm ?? peekSharedFmRadioService;
  }

  pauseIfNeeded(voiceCfg: VoiceConfig, gen: number): void {
    if (!voiceCfg.pauseFmOnRecord) return;
    const fm = this.peekFm();
    const status = fm?.getSnapshot().status;
    if (fm && (status === "playing" || status === "buffering")) {
      fm.pause();
      this.pausedGen = gen;
    }
  }

  resumeIfPaused(expectedGen?: number): void {
    if (this.pausedGen === null) return;
    if (expectedGen !== undefined && this.pausedGen !== expectedGen) return;
    this.pausedGen = null;
    const fm = this.peekFm();
    if (fm && fm.getSnapshot().status === "paused") fm.resume();
  }

  reset(): void {
    this.pausedGen = null;
  }
}

export async function stopVoiceRecorderSafely(
  recorder: VoiceRecorderLike,
): Promise<{ readonly ok: true; readonly recording: VoiceRecordingResult } | { readonly ok: false; readonly error: string }> {
  try {
    return { ok: true, recording: await recorder.stop() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function executeVoiceSttRequest(args: {
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly resolvedCfg: ConfigResolveResult;
  readonly wavBuffer: Buffer;
  readonly signal: AbortSignal;
  readonly prefetchedPaths?: readonly string[];
  readonly collectHotwords?: (p: {
    readonly ctx: ExtensionContext;
    readonly env: NodeJS.ProcessEnv;
    readonly prefetchedWorkspacePaths?: readonly string[];
  }) => Promise<string | undefined>;
  readonly transcribeAudio?: (req: VoiceSttRequest) => Promise<VoiceSttOutcome>;
}): Promise<VoiceSttOutcome | null> {
  const { ctx, env, resolvedCfg, wavBuffer, signal, prefetchedPaths } = args;
  const voiceCfg = resolvedCfg.effective.voice;
  const creds = await resolveVoiceSttCredentials({
    config: voiceCfg,
    configErrors: resolvedCfg.errors,
    registry: ctx.modelRegistry as unknown as VoiceModelRegistryLike | undefined,
    activeModel: readSelectedModel(ctx),
    env,
  });
  if (signal.aborted) return null;
  if (!creds.ok) return { ok: false, error: creds.error, retryable: false };

  const hotwordPrompt = creds.protocol === "deepseek-asr"
    ? undefined
    : await (args.collectHotwords ?? collectVoiceSttHotwordPrompt)({
        ctx, env, prefetchedWorkspacePaths: prefetchedPaths,
      });
  if (signal.aborted) return null;

  return await (args.transcribeAudio ?? transcribeWavAudio)({
    wavBuffer,
    endpointUrl: creds.endpointUrl,
    model: creds.model,
    protocol: creds.protocol,
    maxFileBytes: creds.maxFileBytes,
    apiKey: creds.apiKey,
    language: voiceCfg.stt.language,
    prompt: hotwordPrompt,
    timeoutMs: voiceCfg.stt.timeoutMs,
    signal,
  });
}
