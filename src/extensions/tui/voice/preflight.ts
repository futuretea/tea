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
  resolveVoiceSttAvailability,
} from "../../../core/tui/voice/stt-auth.js";
import { isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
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

export type RecordingPreflightResult =
  | { readonly ok: true; readonly voiceCfg: VoiceConfig; readonly backend: VoiceRecorderBackendInfo }
  | { readonly ok: false };

export type PolishPreflightResult =
  | {
      readonly ok: true;
      readonly voiceCfg: VoiceConfig;
      readonly expectedDraft: string;
      readonly rawSegment: string;
      readonly model: NonNullable<ExtensionContext["model"]>;
    }
  | { readonly ok: false; readonly fallbackRawFull?: string; readonly voiceCfg?: VoiceConfig; readonly notice?: { readonly level: "info" | "warning"; readonly message: string } };

export function preflightVoiceRecording(args: {
  readonly ctx: ExtensionContext;
  readonly uiPromptActive: boolean;
  readonly resolvedCfg: ConfigResolveResult;
  readonly env: NodeJS.ProcessEnv;
  readonly detectRecorder?: (env: NodeJS.ProcessEnv) => DetectVoiceRecorderResult;
}): RecordingPreflightResult {
  const { ctx, uiPromptActive, resolvedCfg, env } = args;
  if (!isInteractiveTuiMode(ctx)) {
    ctx.ui?.notify?.("Voice recording requires interactive TUI mode.", "warning");
    return { ok: false };
  }
  if (uiPromptActive) return { ok: false };
  const voiceCfg = resolvedCfg.effective.voice;
  if (!voiceCfg.enabled) {
    ctx.ui?.notify?.("Voice input is disabled in configuration (voice.enabled=false).", "warning");
    return { ok: false };
  }
  const recorderRes = (args.detectRecorder ?? ((e) => detectVoiceRecorderBackend(e)))(env);
  if (!recorderRes.ok) {
    ctx.ui?.notify?.(recorderRes.reason, "warning");
    return { ok: false };
  }
  const sttAvail = resolveVoiceSttAvailability({
    config: voiceCfg,
    configErrors: resolvedCfg.errors,
    registry: ctx.modelRegistry as unknown as VoiceModelRegistryLike | undefined,
    env,
  });
  if (sttAvail.status !== "active") {
    const msg = sttAvail.status === "error"
      ? sttAvail.error
      : "No STT credentials configured. Run /voice preset <openai|groq|siliconflow|local> or set OPENAI_API_KEY / GROQ_API_KEY / SILICONFLOW_API_KEY.";
    ctx.ui?.notify?.(sanitizeTerminalInlineText(msg), "warning");
    return { ok: false };
  }
  return { ok: true, voiceCfg, backend: recorderRes.backend };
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
  const modelRes = resolveVoicePolishModel({
    configuredModelRef: voiceCfg.polishModel,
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
