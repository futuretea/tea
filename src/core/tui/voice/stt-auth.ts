import type { SubagentModelDescriptor } from "../../agent-cards.js";
import type { VoiceConfig, VoiceSttPreset } from "../../config-schema.js";
import { isOfflineEnv } from "../fm/radio-browser.js";
import type { BinaryLookupFn } from "../fm/player-backends.js";
import {
  extractVoiceConfigErrors,
  isLoopbackHostname,
  normalizeVoiceSttBaseUrl,
} from "./config.js";
import { resolveVoicePolishModel } from "./polish-model.js";
import { detectVoiceRecorderBackend } from "./recorder.js";

export interface VoiceSttModelLike extends SubagentModelDescriptor {
  readonly baseUrl?: string;
}

export interface VoiceAuthStatusLike {
  readonly configured: boolean;
  readonly source?: string;
  readonly label?: string;
}

export interface VoiceModelRegistryLike {
  getAll(): readonly VoiceSttModelLike[];
  hasConfiguredAuth(model: VoiceSttModelLike): boolean;
  getProviderAuthStatus?(provider: string): VoiceAuthStatusLike;
  getProvider?(provider: string): { readonly baseUrl?: string } | undefined;
  getApiKeyAndHeaders?(model: VoiceSttModelLike): Promise<
    | { readonly ok: true; readonly apiKey?: string; readonly baseUrl?: string }
    | { readonly ok: false; readonly error: string }
  >;
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
}

export interface VoiceSttPresetMeta {
  readonly id: VoiceSttPreset;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly piProviders: readonly string[];
  readonly envVar?: string;
  readonly requiresApiKey: boolean;
}

export const VOICE_STT_PRESETS: Readonly<Record<VoiceSttPreset, VoiceSttPresetMeta>> = {
  openai: {
    id: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini-transcribe",
    piProviders: ["openai"],
    envVar: "OPENAI_API_KEY",
    requiresApiKey: true,
  },
  groq: {
    id: "groq",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "whisper-large-v3-turbo",
    piProviders: ["groq"],
    envVar: "GROQ_API_KEY",
    requiresApiKey: true,
  },
  siliconflow: {
    id: "siliconflow",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "FunAudioLLM/SenseVoiceSmall",
    piProviders: ["siliconflow"],
    envVar: "SILICONFLOW_API_KEY",
    requiresApiKey: true,
  },
  local: {
    id: "local",
    defaultBaseUrl: "http://127.0.0.1:8080/v1",
    defaultModel: "whisper-1",
    piProviders: [],
    requiresApiKey: false,
  },
};

const AUTO_PRESET_ORDER: readonly VoiceSttPreset[] = ["groq", "openai", "siliconflow"];

export type VoiceSttAvailabilityResult =
  | { readonly status: "disabled" }
  | { readonly status: "unconfigured" }
  | {
      readonly status: "active";
      readonly preset?: VoiceSttPreset;
      readonly piProviderId?: string;
      readonly envVar?: string;
      readonly source: string;
      readonly baseUrl: string;
      readonly endpointUrl: string;
      readonly model: string;
      readonly requiresApiKey: boolean;
    }
  | { readonly status: "error"; readonly error: string; readonly fromConfigError?: boolean };

export type VoiceSttResolvedCredentials =
  | {
      readonly ok: true;
      readonly preset?: VoiceSttPreset;
      readonly source: string;
      readonly endpointUrl: string;
      readonly model: string;
      readonly apiKey?: string;
    }
  | { readonly ok: false; readonly error: string };

export interface DoctorVoiceCheck {
  readonly status: "disabled" | "unconfigured" | "active" | "error";
  readonly ok: boolean;
  readonly preset?: VoiceSttPreset;
  readonly source?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly polishModel?: string;
  readonly polishModelOk?: boolean;
  readonly polishModelError?: string;
  readonly recorderAvailable: boolean;
  readonly recorderLabel?: string;
  readonly recorderHint?: string;
  readonly fromConfigError?: boolean;
  readonly error?: string;
}

export function deriveVoiceTranscriptionEndpoint(
  rawBaseUrl: string,
): { ok: true; baseUrl: string; endpointUrl: string; isLoopback: boolean } | { ok: false; error: string } {
  const norm = normalizeVoiceSttBaseUrl(rawBaseUrl);
  if (!norm.ok) return norm;
  const parsed = new URL(norm.url);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const isLoopback = isLoopbackHostname(parsed.hostname);
  if (cleanPath.endsWith("/audio/transcriptions")) {
    return { ok: true, baseUrl: norm.url, endpointUrl: norm.url, isLoopback };
  }
  const base = `${parsed.origin}${cleanPath}`;
  return { ok: true, baseUrl: base, endpointUrl: `${base}/audio/transcriptions`, isLoopback };
}

function isRegistryAuthActiveInEnv(status: VoiceAuthStatusLike, fallbackEnvVar: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (!status.configured) return false;
  if (status.source !== "environment") return true;
  const key = (typeof status.label === "string" && status.label.trim()) || fallbackEnvVar;
  if (!key) return true;
  return Boolean(env[key]?.trim());
}

function findRegistryProviderBaseUrl(
  registry: VoiceModelRegistryLike | undefined,
  piProviderId: string,
): string | undefined {
  if (!registry) return undefined;
  const fromProvider = typeof registry.getProvider === "function" ? registry.getProvider(piProviderId)?.baseUrl : undefined;
  if (typeof fromProvider === "string" && fromProvider.trim()) return fromProvider.trim();
  if (typeof registry.getAll !== "function") return undefined;
  const match = registry
    .getAll()
    .find((m) => m.provider?.toLowerCase() === piProviderId && typeof m.baseUrl === "string" && m.baseUrl.trim());
  return match?.baseUrl?.trim();
}

function findPresetRegistryBaseUrl(
  meta: VoiceSttPresetMeta,
  registry: VoiceModelRegistryLike | undefined,
): string | undefined {
  for (const piId of meta.piProviders) {
    const baseUrl = findRegistryProviderBaseUrl(registry, piId);
    if (baseUrl) return baseUrl;
  }
  return undefined;
}

function findRegistryMatchForPreset(
  meta: VoiceSttPresetMeta,
  registry: VoiceModelRegistryLike | undefined,
  env: NodeJS.ProcessEnv,
): { readonly piProviderId: string; readonly envVar?: string; readonly source: string; readonly providerBaseUrl?: string } | undefined {
  if (!registry || typeof registry.getProviderAuthStatus !== "function") return undefined;
  for (const piId of meta.piProviders) {
    const status = registry.getProviderAuthStatus(piId);
    if (!isRegistryAuthActiveInEnv(status, meta.envVar, env)) continue;
    const isEnv = status.source === "environment";
    const label = status.label?.trim();
    const providerBaseUrl = findRegistryProviderBaseUrl(registry, piId);
    return {
      piProviderId: piId,
      envVar: isEnv ? (label || meta.envVar) : undefined,
      source: isEnv && label ? `env:${label}` : `pi:${piId}`,
      ...(providerBaseUrl ? { providerBaseUrl } : {}),
    };
  }
  return undefined;
}

function buildActiveAvailability(args: {
  readonly preset?: VoiceSttPreset;
  readonly piProviderId?: string;
  readonly envVar?: string;
  readonly source: string;
  readonly rawBaseUrl: string;
  readonly model: string;
  readonly requiresApiKey: boolean;
  readonly env: NodeJS.ProcessEnv;
}): VoiceSttAvailabilityResult {
  const derived = deriveVoiceTranscriptionEndpoint(args.rawBaseUrl);
  if (!derived.ok) return { status: "error", error: derived.error };
  if (isOfflineEnv(args.env) && !derived.isLoopback) {
    return {
      status: "error",
      error: 'Offline mode (PI_OFFLINE) blocks remote voice STT. Use voice.stt.preset="local" or a loopback baseUrl.',
    };
  }
  return {
    status: "active",
    ...(args.preset ? { preset: args.preset } : {}),
    ...(args.piProviderId ? { piProviderId: args.piProviderId } : {}),
    ...(args.envVar ? { envVar: args.envVar } : {}),
    source: args.source,
    baseUrl: derived.baseUrl,
    endpointUrl: derived.endpointUrl,
    model: args.model,
    requiresApiKey: args.requiresApiKey,
  };
}

function resolveExplicitPreset(
  preset: VoiceSttPreset,
  config: VoiceConfig,
  registry: VoiceModelRegistryLike | undefined,
  env: NodeJS.ProcessEnv,
): VoiceSttAvailabilityResult {
  const meta = VOICE_STT_PRESETS[preset];
  const rawBaseUrl = config.stt.baseUrl ?? meta.defaultBaseUrl;
  const model = config.stt.model ?? meta.defaultModel;

  if (config.stt.apiKeyEnv) {
    if (!env[config.stt.apiKeyEnv]?.trim()) {
      return {
        status: "error",
        error: `Voice STT preset "${preset}" requires environment variable ${config.stt.apiKeyEnv}, which is unset or empty.`,
      };
    }
    return buildActiveAvailability({
      preset,
      envVar: config.stt.apiKeyEnv,
      source: `env:${config.stt.apiKeyEnv}`,
      rawBaseUrl,
      model,
      requiresApiKey: true,
      env,
    });
  }

  if (!meta.requiresApiKey) {
    return buildActiveAvailability({
      preset,
      source: "local",
      rawBaseUrl,
      model,
      requiresApiKey: false,
      env,
    });
  }

  const regMatch = findRegistryMatchForPreset(meta, registry, env);
  if (regMatch) {
    return buildActiveAvailability({
      preset,
      piProviderId: regMatch.piProviderId,
      envVar: regMatch.envVar,
      source: regMatch.source,
      rawBaseUrl: config.stt.baseUrl ?? regMatch.providerBaseUrl ?? meta.defaultBaseUrl,
      model,
      requiresApiKey: true,
      env,
    });
  }
  if (meta.envVar && env[meta.envVar]?.trim()) {
    const regBaseUrl = findPresetRegistryBaseUrl(meta, registry);
    return buildActiveAvailability({
      preset,
      envVar: meta.envVar,
      source: `env:${meta.envVar}`,
      rawBaseUrl: config.stt.baseUrl ?? regBaseUrl ?? meta.defaultBaseUrl,
      model,
      requiresApiKey: true,
      env,
    });
  }
  return {
    status: "error",
    error: `Voice STT preset "${preset}" has no configured credentials. Set ${meta.envVar ?? "voice.stt.apiKeyEnv"} or authenticate "${preset}" via /login.`,
  };
}

function resolveCustomBaseUrlAvailability(
  config: VoiceConfig,
  env: NodeJS.ProcessEnv,
): VoiceSttAvailabilityResult {
  const rawBaseUrl = config.stt.baseUrl!;
  const derived = deriveVoiceTranscriptionEndpoint(rawBaseUrl);
  if (!derived.ok) return { status: "error", error: derived.error };
  const model = config.stt.model ?? "whisper-1";
  if (config.stt.apiKeyEnv) {
    if (!env[config.stt.apiKeyEnv]?.trim()) {
      return {
        status: "error",
        error: `Voice STT requires environment variable ${config.stt.apiKeyEnv}, which is unset or empty.`,
      };
    }
    return buildActiveAvailability({
      envVar: config.stt.apiKeyEnv,
      source: `env:${config.stt.apiKeyEnv}`,
      rawBaseUrl,
      model,
      requiresApiKey: true,
      env,
    });
  }
  if (derived.isLoopback) {
    return buildActiveAvailability({
      source: "local",
      rawBaseUrl,
      model,
      requiresApiKey: false,
      env,
    });
  }
  return {
    status: "error",
    error: "Custom remote voice.stt.baseUrl requires voice.stt.apiKeyEnv (or choose a preset: openai, groq, siliconflow, local).",
  };
}

function resolveAutoDetectedPreset(
  config: VoiceConfig,
  registry: VoiceModelRegistryLike | undefined,
  env: NodeJS.ProcessEnv,
): VoiceSttAvailabilityResult {
  for (const preset of AUTO_PRESET_ORDER) {
    const meta = VOICE_STT_PRESETS[preset];
    const regMatch = findRegistryMatchForPreset(meta, registry, env);
    if (regMatch) {
      const candidate = buildActiveAvailability({
        preset,
        piProviderId: regMatch.piProviderId,
        envVar: regMatch.envVar,
        source: regMatch.source,
        rawBaseUrl: regMatch.providerBaseUrl ?? meta.defaultBaseUrl,
        model: config.stt.model ?? meta.defaultModel,
        requiresApiKey: true,
        env,
      });
      if (candidate.status === "active") return candidate;
      continue;
    }
    if (meta.envVar && env[meta.envVar]?.trim()) {
      const regBaseUrl = findPresetRegistryBaseUrl(meta, registry);
      const candidate = buildActiveAvailability({
        preset,
        envVar: meta.envVar,
        source: `env:${meta.envVar}`,
        rawBaseUrl: regBaseUrl ?? meta.defaultBaseUrl,
        model: config.stt.model ?? meta.defaultModel,
        requiresApiKey: true,
        env,
      });
      if (candidate.status === "active") return candidate;
    }
  }
  return { status: "unconfigured" };
}

export function resolveVoiceSttAvailability(args: {
  readonly config: VoiceConfig;
  readonly configErrors?: readonly string[];
  readonly registry?: VoiceModelRegistryLike;
  readonly env?: NodeJS.ProcessEnv;
}): VoiceSttAvailabilityResult {
  const { config, registry } = args;
  const env = args.env ?? process.env;
  if (!config.enabled) return { status: "disabled" };

  const voiceErrors = extractVoiceConfigErrors(args.configErrors ?? []);
  if (voiceErrors.length > 0) {
    return { status: "error", error: voiceErrors[0]!, fromConfigError: true };
  }
  if (config.stt.preset) return resolveExplicitPreset(config.stt.preset, config, registry, env);
  if (config.stt.baseUrl) return resolveCustomBaseUrlAvailability(config, env);
  if (config.stt.apiKeyEnv) {
    return {
      status: "error",
      error: "voice.stt.apiKeyEnv requires an explicit voice.stt.preset or voice.stt.baseUrl.",
    };
  }
  return resolveAutoDetectedPreset(config, registry, env);
}

async function resolveRegistryKey(
  piProviderId: string,
  registry: VoiceModelRegistryLike,
): Promise<{ readonly apiKey: string; readonly baseUrl?: string } | undefined> {
  const models = typeof registry.getAll === "function" ? registry.getAll() : [];
  const model = models.find((m) => m.provider?.toLowerCase() === piProviderId);
  if (model && typeof registry.getApiKeyAndHeaders === "function") {
    const auth = await registry.getApiKeyAndHeaders(model);
    if (auth.ok && auth.apiKey?.trim()) {
      return {
        apiKey: auth.apiKey.trim(),
        ...(auth.baseUrl?.trim() ? { baseUrl: auth.baseUrl.trim() } : {}),
      };
    }
  }
  if (typeof registry.getApiKeyForProvider === "function") {
    const key = await registry.getApiKeyForProvider(piProviderId);
    if (key?.trim()) return { apiKey: key.trim() };
  }
  return undefined;
}

async function resolveActiveApiKey(
  avail: Extract<VoiceSttAvailabilityResult, { readonly status: "active" }>,
  config: VoiceConfig,
  registry: VoiceModelRegistryLike | undefined,
  env: NodeJS.ProcessEnv,
): Promise<
  | { readonly ok: true; readonly apiKey: string; readonly source: string; readonly endpointUrl: string }
  | { readonly ok: false; readonly error: string }
  | null
> {
  if (avail.envVar && env[avail.envVar]?.trim()) {
    return { ok: true, apiKey: env[avail.envVar]!.trim(), source: avail.source, endpointUrl: avail.endpointUrl };
  }
  if (avail.piProviderId && registry) {
    const regAuth = await resolveRegistryKey(avail.piProviderId, registry);
    if (regAuth) {
      if (regAuth.baseUrl && !config.stt.baseUrl) {
        const derived = deriveVoiceTranscriptionEndpoint(regAuth.baseUrl);
        if (!derived.ok) return { ok: false, error: derived.error };
        if (isOfflineEnv(env) && !derived.isLoopback) {
          return {
            ok: false,
            error: 'Offline mode (PI_OFFLINE) blocks remote voice STT. Use voice.stt.preset="local" or a loopback baseUrl.',
          };
        }
        return { ok: true, apiKey: regAuth.apiKey, source: avail.source, endpointUrl: derived.endpointUrl };
      }
      return { ok: true, apiKey: regAuth.apiKey, source: avail.source, endpointUrl: avail.endpointUrl };
    }
  }
  const presetEnv = avail.preset ? VOICE_STT_PRESETS[avail.preset].envVar : undefined;
  if (presetEnv && env[presetEnv]?.trim()) {
    return { ok: true, apiKey: env[presetEnv]!.trim(), source: `env:${presetEnv}`, endpointUrl: avail.endpointUrl };
  }
  return null;
}

export async function resolveVoiceSttCredentials(args: {
  readonly config: VoiceConfig;
  readonly configErrors?: readonly string[];
  readonly registry?: VoiceModelRegistryLike;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<VoiceSttResolvedCredentials> {
  const env = args.env ?? process.env;
  const avail = resolveVoiceSttAvailability(args);
  if (avail.status !== "active") {
    const message =
      avail.status === "disabled"
        ? "Voice input is disabled in configuration (voice.enabled=false)."
        : avail.status === "unconfigured"
          ? "No STT credentials configured. Run /voice preset <openai|groq|siliconflow|local> or set OPENAI_API_KEY / GROQ_API_KEY / SILICONFLOW_API_KEY."
          : avail.error;
    return { ok: false, error: message };
  }
  const base = {
    ...(avail.preset ? { preset: avail.preset } : {}),
    model: avail.model,
  };
  if (!avail.requiresApiKey) return { ok: true, ...base, endpointUrl: avail.endpointUrl, source: avail.source };
  const resolved = await resolveActiveApiKey(avail, args.config, args.registry, env);
  if (resolved && !resolved.ok) return resolved;
  if (resolved) return { ok: true, ...base, endpointUrl: resolved.endpointUrl, source: resolved.source, apiKey: resolved.apiKey };
  return { ok: false, error: `Failed to resolve API key for voice STT (${avail.source}).` };
}

export function evaluateVoiceDoctorCheck(args: {
  readonly config: VoiceConfig;
  readonly configErrors: readonly string[];
  readonly registry?: VoiceModelRegistryLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly lookupBin?: BinaryLookupFn;
}): DoctorVoiceCheck {
  const env = args.env ?? process.env;
  const recorder = detectVoiceRecorderBackend(env, args.platform, args.lookupBin);
  const recorderFields = recorder.ok
    ? { recorderAvailable: true, recorderLabel: recorder.backend.label }
    : { recorderAvailable: false, recorderHint: recorder.installHint };

  const avail = resolveVoiceSttAvailability({ config: args.config, configErrors: args.configErrors, registry: args.registry, env });

  const polishModel = args.config.polishModel;
  let polishModelOk: boolean | undefined;
  let polishModelError: string | undefined;
  if (polishModel && args.config.enabled && args.registry) {
    const res = resolveVoicePolishModel({ configuredModelRef: polishModel, sessionModel: undefined, registry: args.registry });
    polishModelOk = res.ok;
    if (!res.ok) polishModelError = res.error;
  }

  const common = {
    ...(polishModel ? { polishModel } : {}),
    ...(polishModelOk !== undefined ? { polishModelOk } : {}),
    ...(polishModelError ? { polishModelError } : {}),
    ...recorderFields,
  };

  if (avail.status === "error") {
    return { status: "error", ok: false, fromConfigError: Boolean(avail.fromConfigError), error: avail.error, ...common };
  }
  if (polishModelOk === false) {
    return { status: "error", ok: false, error: polishModelError, ...common };
  }
  if (avail.status === "disabled" || avail.status === "unconfigured") {
    return { status: avail.status, ok: true, ...common };
  }
  return {
    status: "active",
    ok: true,
    ...(avail.preset ? { preset: avail.preset } : {}),
    source: avail.source,
    model: avail.model,
    baseUrl: avail.baseUrl,
    ...common,
  };
}
