import type { VoiceSttPreset } from "../../config-schema.js";
import { isLoopbackHostname, normalizeVoiceSttBaseUrl } from "./config.js";

export type VoiceSttProtocol = "deepseek-asr" | "openai-compatible";

export const DEEPSEEK_ASR_MAX_SECONDS = 120;
export const DEEPSEEK_ASR_MAX_BYTES = 8 * 1024 * 1024;

export interface VoiceSttPresetMeta {
  readonly id: VoiceSttPreset;
  readonly label: string;
  readonly description: string;
  readonly protocol: VoiceSttProtocol;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly piProviders: readonly string[];
  readonly envVar?: string;
  readonly requiresApiKey: boolean;
  readonly maxRecordSeconds?: number;
  readonly maxFileBytes?: number;
  readonly supportsCustomModel: boolean;
  readonly supportsLanguageHint: boolean;
  readonly supportsHotwordPrompt: boolean;
}

export const VOICE_STT_PRESETS: Readonly<Record<VoiceSttPreset, VoiceSttPresetMeta>> = {
  deepseek: {
    id: "deepseek",
    label: "DeepSeek ASR",
    description: "20+ langs auto-detect · 120s / 8 MiB · /v1/tools/asr",
    protocol: "deepseek-asr",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-asr",
    piProviders: ["deepseek"],
    envVar: "DEEPSEEK_API_KEY",
    requiresApiKey: true,
    maxRecordSeconds: DEEPSEEK_ASR_MAX_SECONDS,
    maxFileBytes: DEEPSEEK_ASR_MAX_BYTES,
    supportsCustomModel: false,
    supportsLanguageHint: false,
    supportsHotwordPrompt: false,
  },
  groq: {
    id: "groq",
    label: "Groq Whisper",
    description: "whisper-large-v3-turbo · fast cloud STT",
    protocol: "openai-compatible",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "whisper-large-v3-turbo",
    piProviders: ["groq"],
    envVar: "GROQ_API_KEY",
    requiresApiKey: true,
    supportsCustomModel: true,
    supportsLanguageHint: true,
    supportsHotwordPrompt: true,
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    description: "gpt-4o-mini-transcribe · OpenAI audio API",
    protocol: "openai-compatible",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini-transcribe",
    piProviders: ["openai"],
    envVar: "OPENAI_API_KEY",
    requiresApiKey: true,
    supportsCustomModel: true,
    supportsLanguageHint: true,
    supportsHotwordPrompt: true,
  },
  siliconflow: {
    id: "siliconflow",
    label: "SiliconFlow",
    description: "FunAudioLLM/SenseVoiceSmall · CN-friendly",
    protocol: "openai-compatible",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "FunAudioLLM/SenseVoiceSmall",
    piProviders: ["siliconflow"],
    envVar: "SILICONFLOW_API_KEY",
    requiresApiKey: true,
    supportsCustomModel: true,
    supportsLanguageHint: true,
    supportsHotwordPrompt: true,
  },
  local: {
    id: "local",
    label: "Local / Self-hosted",
    description: "whisper.cpp / faster-whisper on loopback (no key)",
    protocol: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:8080/v1",
    defaultModel: "whisper-1",
    piProviders: [],
    requiresApiKey: false,
    supportsCustomModel: true,
    supportsLanguageHint: true,
    supportsHotwordPrompt: true,
  },
};

export const VOICE_STT_PRESET_ORDER: readonly VoiceSttPreset[] = [
  "deepseek",
  "groq",
  "openai",
  "siliconflow",
  "local",
];

export const AUTO_VOICE_STT_PRESET_ORDER: readonly VoiceSttPreset[] = [
  "deepseek",
  "groq",
  "openai",
  "siliconflow",
];

export function mapPiProviderToVoicePreset(piProvider: string | undefined): VoiceSttPreset | undefined {
  if (!piProvider) return undefined;
  const lower = piProvider.trim().toLowerCase();
  for (const preset of AUTO_VOICE_STT_PRESET_ORDER) {
    if (VOICE_STT_PRESETS[preset].piProviders.includes(lower)) return preset;
  }
  return undefined;
}

export function deriveVoiceTranscriptionEndpoint(
  rawBaseUrl: string,
  protocol: VoiceSttProtocol = "openai-compatible",
): { ok: true; baseUrl: string; endpointUrl: string; isLoopback: boolean } | { ok: false; error: string } {
  const norm = normalizeVoiceSttBaseUrl(rawBaseUrl);
  if (!norm.ok) return norm;
  const parsed = new URL(norm.url);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const isLoopback = isLoopbackHostname(parsed.hostname);

  if (protocol === "deepseek-asr") {
    if (cleanPath.endsWith("/v1/tools/asr")) {
      const root = cleanPath.slice(0, -"/v1/tools/asr".length);
      return { ok: true, baseUrl: `${parsed.origin}${root}`, endpointUrl: norm.url, isLoopback };
    }
    const rootPath = cleanPath.endsWith("/v1") ? cleanPath.slice(0, -3) : cleanPath;
    const base = `${parsed.origin}${rootPath}`;
    return { ok: true, baseUrl: base, endpointUrl: `${base}/v1/tools/asr`, isLoopback };
  }

  if (cleanPath.endsWith("/audio/transcriptions")) {
    return { ok: true, baseUrl: norm.url, endpointUrl: norm.url, isLoopback };
  }
  const base = `${parsed.origin}${cleanPath}`;
  return { ok: true, baseUrl: base, endpointUrl: `${base}/audio/transcriptions`, isLoopback };
}
