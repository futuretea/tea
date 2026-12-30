import type { SubagentModelDescriptor } from "../../agent-cards.js";
import type { VoiceConfig, VoiceSttPreset } from "../../config-schema.js";
import { isOfflineEnv } from "../fm/radio-browser.js";
import type { BinaryLookupFn } from "../fm/player-backends.js";
import { extractVoiceConfigErrors } from "./config.js";
import { resolveVoicePolishModel } from "./polish-model.js";
import { detectVoiceRecorderBackend } from "./recorder.js";
import {
  AUTO_VOICE_STT_PRESET_ORDER,
  VOICE_STT_PRESETS,
  VOICE_STT_PRESET_ORDER,
  type VoiceSttPresetMeta,
  type VoiceSttProtocol,
  deriveVoiceTranscriptionEndpoint,
  mapPiProviderToVoicePreset,
} from "./stt-presets.js";

export {
  VOICE_STT_PRESETS,
  VOICE_STT_PRESET_ORDER,
  deriveVoiceTranscriptionEndpoint,
  type VoiceSttPresetMeta,
  type VoiceSttProtocol,
};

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

export type VoiceSttAvailabilityResult =
  | { readonly status: "disabled" }
  | { readonly status: "unconfigured" }
  | {
      readonly status: "active";
      readonly preset?: VoiceSttPreset;
      readonly protocol: VoiceSttProtocol;
      readonly piProviderId?: string;
      readonly envVar?: string;
      readonly source: string;
      readonly baseUrl: string;
      readonly endpointUrl: string;
      readonly model: string;
      readonly requiresApiKey: boolean;
      readonly maxRecordSeconds?: number;
      readonly maxFileBytes?: number;
    }
  | { readonly status: "error"; readonly error: string; readonly fromConfigError?: boolean };

export type VoiceSttResolvedCredentials =
  | {
      readonly ok: true;
      readonly preset?: VoiceSttPreset;
      readonly protocol: VoiceSttProtocol;
      readonly source: string;
      readonly endpointUrl: string;
      readonly model: string;
      readonly apiKey?: string;
      readonly maxRecordSeconds?: number;
      readonly maxFileBytes?: number;
    }
  | { readonly ok: false; readonly error: string };

export interface VoiceSttPresetInspection {
  readonly meta: VoiceSttPresetMeta;
  readonly ready: boolean;
  readonly source?: string;
  readonly reason?: string;
  readonly offlineBlocked?: boolean;
}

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
  readonly protocol: VoiceSttProtocol;
  readonly piProviderId?: string;
  readonly envVar?: string;
  readonly source: string;
  readonly rawBaseUrl: string;
  readonly model: string;
  readonly requiresApiKey: boolean;
  readonly maxRecordSeconds?: number;
  readonly maxFileBytes?: number;
  readonly env: NodeJS.ProcessEnv;
}): VoiceSttAvailabilityResult {
  const derived = deriveVoiceTranscriptionEndpoint(args.rawBaseUrl, args.protocol);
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
    protocol: args.protocol,
    ...(args.piProviderId ? { piProviderId: args.piProviderId } : {}),
    ...(args.envVar ? { envVar: args.envVar } : {}),
    source: args.source,
    baseUrl: derived.baseUrl,
    endpointUrl: derived.endpointUrl,
    model: args.model,
    requiresApiKey: args.requiresApiKey,
    ...(args.maxRecordSeconds !== undefined ? { maxRecordSeconds: args.maxRecordSeconds } : {}),
    ...(args.maxFileBytes !== undefined ? { maxFileBytes: args.maxFileBytes } : {}),
  };
}

function resolveExplicitPresetLimits(meta: VoiceSttPresetMeta): {
  readonly maxRecordSeconds?: number;
  readonly maxFileBytes?: number;
} {
  return {
    ...(meta.maxRecordSeconds !== undefined ? { maxRecordSeconds: meta.maxRecordSeconds } : {}),
    ...(meta.maxFileBytes !== undefined ? { maxFileBytes: meta.maxFileBytes } : {}),
  };
}

function resolveExplicitPresetAuth(
  preset: VoiceSttPreset,
  meta: VoiceSttPresetMeta,
  config: VoiceConfig,
  model: string,
  registry: VoiceModelRegistryLike | undefined,
  env: NodeJS.ProcessEnv,
): VoiceSttAvailabilityResult {
  const limits = resolveExplicitPresetLimits(meta);
  const regMatch = findRegistryMatchForPreset(meta, registry, env);
  if (regMatch) {
    return buildActiveAvailability({
      preset, protocol: meta.protocol, piProviderId: regMatch.piProviderId, envVar: regMatch.envVar,
      source: regMatch.source, rawBaseUrl: config.stt.baseUrl ?? regMatch.providerBaseUrl ?? meta.defaultBaseUrl,
      model, requiresApiKey: true, ...limits, env,
    });
  }
  if (meta.envVar && env[meta.envVar]?.trim()) {
    const regBaseUrl = findPresetRegistryBaseUrl(meta, registry);
    return buildActiveAvailability({
      preset, protocol: meta.protocol, envVar: meta.envVar, source: `env:${meta.envVar}`,
      rawBaseUrl: config.stt.baseUrl ?? regBaseUrl ?? meta.defaultBaseUrl,
      model, requiresApiKey: true, ...limits, env,
    });
  }
  return {
    status: "error",
    error: `Voice STT preset "${preset}" has no configured credentials. Set ${meta.envVar ?? "voice.stt.apiKeyEnv"} or authenticate "${preset}" via /login.`,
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
  const model = meta.supportsCustomModel ? (config.stt.model ?? meta.defaultModel) : meta.defaultModel;
  const limits = resolveExplicitPresetLimits(meta);

  if (config.stt.apiKeyEnv) {
    if (!env[config.stt.apiKeyEnv]?.trim()) {
      return {
        status: "error",
        error: `Voice STT preset "${preset}" requires environment variable ${config.stt.apiKeyEnv}, which is unset or empty.`,
      };
    }
    return buildActiveAvailability({
      preset, protocol: meta.protocol, envVar: config.stt.apiKeyEnv, source: `env:${config.stt.apiKeyEnv}`,
      rawBaseUrl, model, requiresApiKey: true, ...limits, env,
    });
  }
  if (!meta.requiresApiKey) {
    return buildActiveAvailability({
      preset, protocol: meta.protocol, source: "local", rawBaseUrl, model, requiresApiKey: false, ...limits, env,
    });
  }
  return resolveExplicitPresetAuth(preset, meta, config, model, registry, env);
}

function resolveCustomBaseUrlAvailability(
  config: VoiceConfig,
  env: NodeJS.ProcessEnv,
): VoiceSttAvailabilityResult {
  const rawBaseUrl = config.stt.baseUrl!;
  const derived = deriveVoiceTranscriptionEndpoint(rawBaseUrl, "openai-compatible");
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
      protocol: "openai-compatible", envVar: config.stt.apiKeyEnv, source: `env:${config.stt.apiKeyEnv}`,
      rawBaseUrl, model, requiresApiKey: true, env,
    });
  }
  if (derived.isLoopback) {
    return buildActiveAvailability({
      protocol: "openai-compatible", source: "local", rawBaseUrl, model, requiresApiKey: false, env,
    });
  }
  return {
    status: "error",
    error: "Custom remote voice.stt.baseUrl requires voice.stt.apiKeyEnv (or choose a preset: deepseek, groq, openai, siliconflow, local).",
  };
}

function resolveAutoDetectedPreset(
  config: VoiceConfig,
  registry: VoiceModelRegistryLike | undefined,
  env: NodeJS.ProcessEnv,
  activeModel?: { readonly provider?: string },
): VoiceSttAvailabilityResult {
  const affinity = mapPiProviderToVoicePreset(activeModel?.provider);
  const order = affinity
    ? [affinity, ...AUTO_VOICE_STT_PRESET_ORDER.filter((p) => p !== affinity)]
    : AUTO_VOICE_STT_PRESET_ORDER;

  for (const preset of order) {
    const meta = VOICE_STT_PRESETS[preset];
    const model = meta.supportsCustomModel ? (config.stt.model ?? meta.defaultModel) : meta.defaultModel;
    const limits = {
      ...(meta.maxRecordSeconds !== undefined ? { maxRecordSeconds: meta.maxRecordSeconds } : {}),
      ...(meta.maxFileBytes !== undefined ? { maxFileBytes: meta.maxFileBytes } : {}),
    };
    const regMatch = findRegistryMatchForPreset(meta, registry, env);
    if (regMatch) {
      const candidate = buildActiveAvailability({
        preset, protocol: meta.protocol, piProviderId: regMatch.piProviderId, envVar: regMatch.envVar,
        source: regMatch.source, rawBaseUrl: regMatch.providerBaseUrl ?? meta.defaultBaseUrl,
        model, requiresApiKey: true, ...limits, env,
      });
      if (candidate.status === "active") return candidate;
      continue;
    }
    if (meta.envVar && env[meta.envVar]?.trim()) {
      const regBaseUrl = findPresetRegistryBaseUrl(meta, registry);
      const candidate = buildActiveAvailability({
        preset, protocol: meta.protocol, envVar: meta.envVar, source: `env:${meta.envVar}`,
        rawBaseUrl: regBaseUrl ?? meta.defaultBaseUrl, model, requiresApiKey: true, ...limits, env,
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
  readonly activeModel?: { readonly provider?: string };
  readonly env?: NodeJS.ProcessEnv;
}): VoiceSttAvailabilityResult {
  const { config, registry, activeModel } = args;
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
  return resolveAutoDetectedPreset(config, registry, env, activeModel);
}

export function inspectVoiceSttPresets(args: {
  readonly config: VoiceConfig;
  readonly registry?: VoiceModelRegistryLike;
  readonly env?: NodeJS.ProcessEnv;
}): VoiceSttPresetInspection[] {
  const env = args.env ?? process.env;
  return VOICE_STT_PRESET_ORDER.map((preset) => {
    const meta = VOICE_STT_PRESETS[preset];
    const probeCfg: VoiceConfig = {
      ...args.config,
      enabled: true,
      stt: {
        timeoutMs: args.config.stt.timeoutMs,
        preset,
        ...(args.config.stt.preset === preset && args.config.stt.baseUrl ? { baseUrl: args.config.stt.baseUrl } : {}),
        ...(args.config.stt.preset === preset && args.config.stt.apiKeyEnv ? { apiKeyEnv: args.config.stt.apiKeyEnv } : {}),
        ...(args.config.stt.preset === preset && args.config.stt.model ? { model: args.config.stt.model } : {}),
      },
    };
    const res = resolveExplicitPreset(preset, probeCfg, args.registry, env);
    if (res.status === "active") {
      return { meta, ready: true, source: res.source };
    }
    const err = res.status === "error" ? res.error : "Unconfigured";
    const offlineBlocked = err.includes("PI_OFFLINE");
    const isMissingDefaultAuth = err.includes("has no configured credentials");
    return {
      meta,
      ready: false,
      offlineBlocked,
      reason: offlineBlocked
        ? "blocked by PI_OFFLINE"
        : isMissingDefaultAuth && meta.envVar
          ? `set ${meta.envVar} or /login`
          : err,
    };
  });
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
        const derived = deriveVoiceTranscriptionEndpoint(regAuth.baseUrl, avail.protocol);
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
  readonly activeModel?: { readonly provider?: string };
  readonly env?: NodeJS.ProcessEnv;
}): Promise<VoiceSttResolvedCredentials> {
  const env = args.env ?? process.env;
  const avail = resolveVoiceSttAvailability(args);
  if (avail.status !== "active") {
    const message =
      avail.status === "disabled"
        ? "Voice input is disabled in configuration (voice.enabled=false)."
        : avail.status === "unconfigured"
          ? "No STT credentials configured. Run /voice setup (or set DEEPSEEK_API_KEY / GROQ_API_KEY / OPENAI_API_KEY / SILICONFLOW_API_KEY)."
          : avail.error;
    return { ok: false, error: message };
  }
  const base = {
    ...(avail.preset ? { preset: avail.preset } : {}),
    protocol: avail.protocol,
    model: avail.model,
    ...(avail.maxRecordSeconds !== undefined ? { maxRecordSeconds: avail.maxRecordSeconds } : {}),
    ...(avail.maxFileBytes !== undefined ? { maxFileBytes: avail.maxFileBytes } : {}),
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
