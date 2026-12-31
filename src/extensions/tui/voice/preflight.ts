import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ConfigResolveResult, VoiceConfig, VoicePolishStyle } from "../../../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { resolveEffectiveVoiceShortcuts } from "../../../core/tui/voice/config.js";
import { resolveVoicePolishModel } from "../../../core/tui/voice/polish-model.js";
import { isUnsupportedPolishDraft } from "../../../core/tui/voice/polish-prompt.js";
import {
  type DetectVoiceRecorderResult,
  type VoiceRecorderBackendInfo,
  detectVoiceRecorderBackend,
} from "../../../core/tui/voice/recorder.js";
import {
  type VoiceModelRegistryLike,
  type VoiceSttAvailabilityResult,
  resolveVoiceSttAvailability,
} from "../../../core/tui/voice/stt-auth.js";
import { isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import { resolveSessionTeam } from "../../router/team/session-state.js";
import { type WidgetUiLike, formatPrimaryToggleKeyLabel } from "./bar-host.js";

export interface FromVoicePolishPayload {
  readonly baseDraft: string;
  readonly rawSegment: string;
  readonly rawFull: string;
}

export interface PolishDraftOptions {
  readonly style?: VoicePolishStyle;
  readonly explicitText?: string;
  readonly fromCommand?: boolean;
  readonly fromVoice?: FromVoicePolishPayload;
}

export type ActiveVoiceSttAvailability = Extract<VoiceSttAvailabilityResult, { readonly status: "active" }>;

export type RecordingPreflightResult =
  | {
      readonly ok: true;
      readonly voiceCfg: VoiceConfig;
      readonly backend: VoiceRecorderBackendInfo;
      readonly stt: ActiveVoiceSttAvailability;
      readonly effectiveMaxSeconds: number;
      readonly providerLabel: string;
    }
  | {
      readonly ok: false;
      readonly reason: "not_tui" | "ui_prompt" | "disabled" | "recorder_missing" | "stt_unconfigured" | "stt_error";
      readonly message?: string;
    };

export type PolishPreflightResult =
  | {
      readonly ok: true;
      readonly voiceCfg: VoiceConfig;
      readonly expectedDraft: string;
      readonly rawSegment: string;
      readonly model: NonNullable<ExtensionContext["model"]>;
    }
  | {
      readonly ok: false;
      readonly fallbackRawFull?: string;
      readonly voiceCfg?: VoiceConfig;
      readonly notice?: { readonly level: "info" | "warning"; readonly message: string };
    };

export function preflightVoiceRecording(args: {
  readonly ctx: ExtensionContext;
  readonly uiPromptActive: boolean;
  readonly resolvedCfg: ConfigResolveResult;
  readonly env: NodeJS.ProcessEnv;
  readonly detectRecorder?: (env: NodeJS.ProcessEnv) => DetectVoiceRecorderResult;
  readonly silentNotify?: boolean;
}): RecordingPreflightResult {
  const { ctx, uiPromptActive, resolvedCfg, env, silentNotify } = args;
  const notify = (msg: string) => {
    if (!silentNotify) ctx.ui?.notify?.(sanitizeTerminalInlineText(msg), "warning");
  };
  if (!isInteractiveTuiMode(ctx)) {
    const msg = "Voice recording requires interactive TUI mode.";
    notify(msg);
    return { ok: false, reason: "not_tui", message: msg };
  }
  if (uiPromptActive) return { ok: false, reason: "ui_prompt" };
  const voiceCfg = resolvedCfg.effective.voice;
  if (!voiceCfg.enabled) {
    const msg = "Voice input is disabled in configuration (voice.enabled=false).";
    notify(msg);
    return { ok: false, reason: "disabled", message: msg };
  }
  const sttAvail = resolveVoiceSttAvailability({
    config: voiceCfg,
    configErrors: resolvedCfg.errors,
    registry: ctx.modelRegistry as unknown as VoiceModelRegistryLike | undefined,
    activeModel: readSelectedModel(ctx),
    env,
  });
  if (sttAvail.status === "unconfigured") {
    const msg = "No STT credentials configured. Run /voice setup (or set DEEPSEEK_API_KEY / GROQ_API_KEY / OPENAI_API_KEY / SILICONFLOW_API_KEY).";
    notify(msg);
    return { ok: false, reason: "stt_unconfigured", message: msg };
  }
  if (sttAvail.status !== "active") {
    const msg = sttAvail.status === "error" ? sttAvail.error : "Voice input is disabled.";
    notify(msg);
    return { ok: false, reason: "stt_error", message: msg };
  }
  const recorderRes = (args.detectRecorder ?? ((e) => detectVoiceRecorderBackend(e)))(env);
  if (!recorderRes.ok) {
    notify(recorderRes.reason);
    return { ok: false, reason: "recorder_missing", message: recorderRes.reason };
  }
  const effectiveMaxSeconds = sttAvail.maxRecordSeconds !== undefined
    ? Math.min(voiceCfg.maxRecordSeconds, sttAvail.maxRecordSeconds)
    : voiceCfg.maxRecordSeconds;
  const providerLabel = sttAvail.preset ?? "custom";
  return {
    ok: true,
    voiceCfg,
    backend: recorderRes.backend,
    stt: sttAvail,
    effectiveMaxSeconds,
    providerLabel,
  };
}

function resolveDraftForPolish(
  ctx: ExtensionContext,
  options: PolishDraftOptions | undefined,
  priorToggleRaw: string | undefined,
): { readonly expectedDraft: string; readonly rawSegment: string } {
  if (options?.fromVoice) {
    return { expectedDraft: options.fromVoice.rawFull, rawSegment: options.fromVoice.rawSegment };
  }
  const current = (ctx.ui as WidgetUiLike).getEditorText?.() ?? "";
  if (options?.explicitText !== undefined) {
    return { expectedDraft: current, rawSegment: options.explicitText.trim() };
  }
  if (!current.trim() && options?.fromCommand && priorToggleRaw?.trim()) {
    return { expectedDraft: current, rawSegment: priorToggleRaw };
  }
  return { expectedDraft: current, rawSegment: current };
}

export function preflightVoicePolish(args: {
  readonly ctx: ExtensionContext;
  readonly uiPromptActive: boolean;
  readonly resolvedCfg: ConfigResolveResult;
  readonly options?: PolishDraftOptions;
  readonly priorToggleRaw?: string;
  readonly env?: NodeJS.ProcessEnv;
}): PolishPreflightResult {
  const { ctx, uiPromptActive, resolvedCfg, options, priorToggleRaw } = args;
  if (!isInteractiveTuiMode(ctx)) {
    ctx.ui?.notify?.("Semantic polish requires interactive TUI mode.", "warning");
    return { ok: false };
  }
  if (uiPromptActive) return { ok: false };
  const voiceCfg = resolvedCfg.effective.voice;
  if (!voiceCfg.enabled) {
    ctx.ui?.notify?.("Voice/polish is disabled in configuration (voice.enabled=false).", "warning");
    return { ok: false };
  }
  const { expectedDraft, rawSegment } = resolveDraftForPolish(ctx, options, priorToggleRaw);
  const unsupported = isUnsupportedPolishDraft(rawSegment);
  if (unsupported) {
    if (options?.fromVoice) return { ok: false, fallbackRawFull: options.fromVoice.rawFull, voiceCfg };
    if (!rawSegment.trim() && options?.fromCommand) {
      const key = formatPrimaryToggleKeyLabel(resolveEffectiveVoiceShortcuts(voiceCfg).polish);
      return { ok: false, notice: { level: "info", message: `Editor draft is empty. Use ${key} in-place or /polish [light|struct] <text>.` } };
    }
    return { ok: false, notice: { level: "info", message: unsupported } };
  }
  const activeTeamSlots = resolveSessionTeam(ctx, resolvedCfg.effective.team, args.env).slots;
  const modelRes = resolveVoicePolishModel({
    configuredModelRef: voiceCfg.polishModel,
    teamFastModelRef: activeTeamSlots.fast?.model,
    sessionModel: readSelectedModel(ctx),
    registry: ctx.modelRegistry,
    routingRoutes: resolvedCfg.effective.routing?.routes ?? [],
  });
  if (!modelRes.ok) {
    const safeErr = sanitizeTerminalInlineText(redactHighConfidenceSecrets(modelRes.error).text);
    return { ok: false, notice: { level: "warning", message: `Polish skipped: ${safeErr}` } };
  }
  return { ok: true, voiceCfg, expectedDraft, rawSegment, model: modelRes.model };
}
