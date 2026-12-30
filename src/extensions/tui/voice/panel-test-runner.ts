import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { persistVoiceConfig } from "../../../core/tui/voice/config.js";
import type { VoicePanelSnapshot, VoicePanelTestState } from "../../../core/tui/voice/panel-state.js";
import {
  type DetectVoiceRecorderResult,
  VoiceRecorderSession,
  detectVoiceRecorderBackend,
} from "../../../core/tui/voice/recorder.js";
import {
  type VoiceModelRegistryLike,
  inspectVoiceSttPresets,
  resolveVoiceSttAvailability,
  resolveVoiceSttCredentials,
} from "../../../core/tui/voice/stt-auth.js";
import { type VoiceSttOutcome, type VoiceSttRequest, transcribeWavAudio } from "../../../core/tui/voice/stt-client.js";
import { readSelectedModel } from "../../session/branch-state.js";
import {
  createModelRegistryRefresher,
  listAuthenticatedPickerModels,
  openGroupedModelPicker,
} from "../model-picker-host.js";
import type { VoiceRecorderLike } from "./stt-runner.js";

const TEST_MAX_RECORD_SECONDS = 8;
const TEST_TICK_MS = 100;

export interface VoiceSetupPanelDeps {
  readonly detectRecorder?: (env: NodeJS.ProcessEnv) => DetectVoiceRecorderResult;
  readonly createRecorder?: (args: {
    readonly backend: Extract<DetectVoiceRecorderResult, { readonly ok: true }>["backend"];
    readonly maxSeconds: number;
    readonly env: NodeJS.ProcessEnv;
    readonly extraScrubEnvKeys?: readonly (string | undefined)[];
    readonly callbacks: {
      readonly onProgress?: () => void;
      readonly onMaxDurationReached?: () => void;
      readonly onError?: (msg: string) => void;
    };
  }) => VoiceRecorderLike;
  readonly transcribeAudio?: (req: VoiceSttRequest) => Promise<VoiceSttOutcome>;
}

export function buildVoicePanelSnapshot(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  detectRecorder?: (e: NodeJS.ProcessEnv) => DetectVoiceRecorderResult,
): VoicePanelSnapshot {
  const teaHome = resolveTeaHome(env);
  const resolved = resolveEffectiveConfigCached(teaHome, ctx.cwd || process.cwd(), env);
  const cfg = resolved.effective.voice;
  const registry = ctx.modelRegistry as unknown as VoiceModelRegistryLike | undefined;
  const activeModel = readSelectedModel(ctx);
  const stt = resolveVoiceSttAvailability({
    config: cfg,
    configErrors: resolved.errors,
    registry,
    activeModel,
    env,
  });
  const presets = inspectVoiceSttPresets({ config: cfg, registry, env });
  const recorder = (detectRecorder ?? ((e) => detectVoiceRecorderBackend(e)))(env);
  const sessionModelRef = activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined;
  return { config: cfg, stt, presets, recorder, ...(sessionModelRef ? { sessionModelRef } : {}) };
}

export async function pickVoicePolishModelInteractively(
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
  const currentRef = resolved.effective.voice.polishModel;
  const picked = await openGroupedModelPicker({
    ctx,
    title: "Select Voice Polish Model",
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
    const saved = await persistVoiceConfig(targetPath, { polishModel: null });
    return saved.ok
      ? { changed: true, message: `Polish model reset to session model (${basename(saved.configPath)}).` }
      : { changed: false, message: `Failed to save: ${saved.error}` };
  }
  const saved = await persistVoiceConfig(targetPath, { polishModel: picked.item.ref });
  return saved.ok
    ? { changed: true, message: `Polish model set to ${picked.item.ref} (${basename(saved.configPath)}).` }
    : { changed: false, message: `Failed to save: ${saved.error}` };
}

/**
 * Self-contained live mic + STT smoke-test runner embedded inside the Voice Setup panel.
 */
export class VoicePanelLiveTester {
  private readonly ctx: ExtensionContext;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: VoiceSetupPanelDeps;
  private readonly onUpdate: (next: VoicePanelTestState) => void;
  private gen = 0;
  private disposed = false;
  private recorder: VoiceRecorderLike | null = null;
  private stoppingRecorder: VoiceRecorderLike | null = null;
  private abort: AbortController | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;

  constructor(params: {
    readonly ctx: ExtensionContext;
    readonly env: NodeJS.ProcessEnv;
    readonly deps: VoiceSetupPanelDeps;
    readonly onUpdate: (next: VoicePanelTestState) => void;
  }) {
    this.ctx = params.ctx;
    this.env = params.env;
    this.deps = params.deps;
    this.onUpdate = params.onUpdate;
  }

  private clearResources(): void {
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    if (this.abort) { this.abort.abort(); this.abort = null; }
    if (this.recorder) { this.recorder.cancel(); this.recorder = null; }
    if (this.stoppingRecorder) { this.stoppingRecorder.cancel(); this.stoppingRecorder = null; }
  }

  cancel(): void {
    this.gen += 1;
    this.clearResources();
    if (!this.disposed) this.onUpdate({ kind: "idle" });
  }

  dispose(): void {
    this.disposed = true;
    this.gen += 1;
    this.clearResources();
  }

  forceDisposeSync(): void {
    this.disposed = true;
    this.gen += 1;
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    if (this.abort) { this.abort.abort(); this.abort = null; }
    if (this.recorder) { this.recorder.forceKillSync(); this.recorder = null; }
    if (this.stoppingRecorder) { this.stoppingRecorder.forceKillSync(); this.stoppingRecorder = null; }
  }

  private createTestRecorderCallbacks(gen: number) {
    return {
      onProgress: () => {
        if (this.disposed || this.gen !== gen || !this.recorder) return;
        const stats = this.recorder.getStats();
        this.onUpdate({ kind: "recording", elapsedMs: Math.max(stats.durationMs, Date.now() - this.startedAt), levels: stats.levels });
      },
      onMaxDurationReached: () => {
        if (!this.disposed && this.gen === gen && this.recorder) void this.finish();
      },
      onError: (err: string) => {
        if (this.disposed || this.gen !== gen) return;
        this.clearResources();
        this.onUpdate({ kind: "error", message: err });
      },
    };
  }

  private startRecordingTest(snapshot: VoicePanelSnapshot): void {
    if (!snapshot.recorder.ok) return;
    const gen = ++this.gen;
    this.clearResources();
    this.startedAt = Date.now();
    const extraScrub = snapshot.config.stt.apiKeyEnv ? [snapshot.config.stt.apiKeyEnv] : undefined;
    const callbacks = this.createTestRecorderCallbacks(gen);
    const rec = this.deps.createRecorder
      ? this.deps.createRecorder({ backend: snapshot.recorder.backend, maxSeconds: TEST_MAX_RECORD_SECONDS, env: this.env, extraScrubEnvKeys: extraScrub, callbacks })
      : new VoiceRecorderSession({ backend: snapshot.recorder.backend, maxSeconds: TEST_MAX_RECORD_SECONDS, env: this.env, extraScrubEnvKeys: extraScrub, callbacks });
    this.recorder = rec;
    this.onUpdate({ kind: "recording", elapsedMs: 0, levels: [] });
    rec.start();
    if (this.gen !== gen || this.recorder !== rec) return;
    this.timer = setInterval(() => {
      if (this.disposed || this.gen !== gen || !this.recorder) return;
      this.onUpdate({ kind: "recording", elapsedMs: Date.now() - this.startedAt, levels: this.recorder.getStats().levels });
    }, TEST_TICK_MS);
    this.timer.unref?.();
  }

  async toggle(snapshot: VoicePanelSnapshot): Promise<void> {
    if (this.stoppingRecorder || this.abort) return;
    if (this.recorder) { await this.finish(); return; }
    if (!snapshot.recorder.ok) { this.onUpdate({ kind: "error", message: snapshot.recorder.reason }); return; }
    if (snapshot.stt.status !== "active") {
      const msg = snapshot.stt.status === "error" ? snapshot.stt.error : "Select or authenticate an STT provider first.";
      this.onUpdate({ kind: "error", message: msg });
      return;
    }
    this.startRecordingTest(snapshot);
  }

  private async transcribeTestAudio(wavBuffer: Buffer, durationMs: number, gen: number): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    try {
      const resolved = resolveEffectiveConfigCached(resolveTeaHome(this.env), this.ctx.cwd || process.cwd(), this.env);
      const creds = await resolveVoiceSttCredentials({
        config: resolved.effective.voice,
        configErrors: resolved.errors,
        registry: this.ctx.modelRegistry as unknown as VoiceModelRegistryLike | undefined,
        activeModel: readSelectedModel(this.ctx),
        env: this.env,
      });
      if (this.disposed || this.gen !== gen || abort.signal.aborted) return;
      if (!creds.ok) { this.onUpdate({ kind: "error", message: creds.error }); return; }
      const res = await (this.deps.transcribeAudio ?? transcribeWavAudio)({
        wavBuffer, endpointUrl: creds.endpointUrl, model: creds.model, protocol: creds.protocol,
        maxFileBytes: creds.maxFileBytes, apiKey: creds.apiKey, language: resolved.effective.voice.stt.language,
        timeoutMs: resolved.effective.voice.stt.timeoutMs, signal: abort.signal,
      });
      if (this.disposed || this.gen !== gen) return;
      this.onUpdate(res.ok ? { kind: "ok", text: res.text || "(empty transcript)", durationMs } : { kind: "error", message: res.error });
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }

  private async finish(): Promise<void> {
    const rec = this.recorder;
    if (!rec) return;
    const gen = this.gen;
    this.recorder = null;
    this.stoppingRecorder = rec;
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    this.onUpdate({ kind: "transcribing" });

    let recording: Awaited<ReturnType<VoiceRecorderLike["stop"]>>;
    try {
      recording = await rec.stop();
    } catch (err) {
      if (!this.disposed && this.gen === gen) {
        this.onUpdate({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      }
      return;
    } finally {
      if (this.stoppingRecorder === rec) this.stoppingRecorder = null;
    }
    try {
      if (this.disposed || this.gen !== gen) return;
      if (recording.stats.isSilent) {
        this.onUpdate({ kind: "error", message: "No speech detected — check microphone permission." });
        return;
      }
      await this.transcribeTestAudio(recording.wavBuffer, recording.stats.durationMs, gen);
    } finally {
      recording.wavBuffer.fill(0);
    }
  }
}
