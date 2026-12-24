import type { WebConfig, WebProviderId } from "../../config-schema.js";
import { extractWebConfigErrors, normalizeWebBaseUrl } from "./config.js";

export interface WebModelLike {
  readonly provider?: string;
  readonly id?: string;
  readonly baseUrl?: string;
}

export interface WebAuthStatusLike {
  readonly configured: boolean;
  readonly source?: string;
  readonly label?: string;
}

export interface WebModelRegistryLike {
  getAll(): readonly WebModelLike[];
  getProviderAuthStatus(provider: string): WebAuthStatusLike;
  getProvider?(provider: string): { readonly baseUrl?: string } | undefined;
  getApiKeyAndHeaders?(model: WebModelLike): Promise<
    | { readonly ok: true; readonly apiKey?: string; readonly baseUrl?: string }
    | { readonly ok: false; readonly error: string }
  >;
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
}

export interface WebProviderEndpoints {
  readonly baseUrl: string;
  readonly searchUrl: string;
  readonly fetchUrl: string;
}

export type WebAvailabilityResult =
  | { readonly status: "disabled" }
  | { readonly status: "unconfigured" }
  | {
      readonly status: "active";
      readonly provider: WebProviderId;
      readonly piProviderId?: string;
      readonly source: string;
      readonly envVar?: string;
      readonly endpoints: WebProviderEndpoints;
    }
  | { readonly status: "error"; readonly error: string; readonly fromConfigError?: boolean };

export type WebResolvedCredentials =
  | {
      readonly ok: true;
      readonly provider: WebProviderId;
      readonly apiKey: string;
      readonly source: string;
      readonly endpoints: WebProviderEndpoints;
    }
  | { readonly ok: false; readonly error: string };

export interface DoctorWebCheck {
  readonly status: "disabled" | "unconfigured" | "active" | "error";
  readonly ok: boolean;
  readonly provider?: WebProviderId;
  readonly source?: string;
  readonly baseUrl?: string;
  readonly fromConfigError?: boolean;
  readonly error?: string;
}

interface EnvCandidate {
  readonly envVar: string;
  readonly defaultBaseUrl: string;
}

interface ProviderMeta {
  readonly id: WebProviderId;
  readonly piProviders: readonly string[];
  readonly defaultBaseUrl: string;
  readonly envCandidates: readonly EnvCandidate[];
}

const FIXED_PROVIDER_ORDER: readonly WebProviderId[] = ["deepseek", "kimi", "glm"];

const PROVIDER_META: Readonly<Record<WebProviderId, ProviderMeta>> = {
  deepseek: {
    id: "deepseek",
    piProviders: ["deepseek"],
    defaultBaseUrl: "https://api.deepseek.com",
    envCandidates: [{ envVar: "DEEPSEEK_API_KEY", defaultBaseUrl: "https://api.deepseek.com" }],
  },
  kimi: {
    id: "kimi",
    // Explicitly exclude "kimi-coding" (subscription OAuth plan incompatible with Open Platform /v1/tools/*).
    piProviders: ["moonshotai", "moonshotai-cn"],
    defaultBaseUrl: "https://api.moonshot.ai/v1",
    envCandidates: [{ envVar: "MOONSHOT_API_KEY", defaultBaseUrl: "https://api.moonshot.ai/v1" }],
  },
  glm: {
    id: "glm",
    piProviders: ["zai", "zai-coding-cn", "zhipu", "bigmodel", "glm"],
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    envCandidates: [
      { envVar: "ZHIPU_API_KEY", defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4" },
      { envVar: "ZAI_CODING_CN_API_KEY", defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4" },
      { envVar: "ZAI_API_KEY", defaultBaseUrl: "https://api.z.ai/api/paas/v4" },
    ],
  },
};

const PI_PROVIDER_DEFAULT_BASE_URL: Readonly<Record<string, string>> = {
  deepseek: "https://api.deepseek.com",
  moonshotai: "https://api.moonshot.ai/v1",
  "moonshotai-cn": "https://api.moonshot.cn/v1",
  zai: "https://api.z.ai/api/paas/v4",
  "zai-coding-cn": "https://open.bigmodel.cn/api/paas/v4",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  bigmodel: "https://open.bigmodel.cn/api/paas/v4",
  glm: "https://open.bigmodel.cn/api/paas/v4",
};

const PI_PROVIDER_ENV_VAR: Readonly<Record<string, string>> = {
  deepseek: "DEEPSEEK_API_KEY",
  moonshotai: "MOONSHOT_API_KEY",
  "moonshotai-cn": "MOONSHOT_API_KEY",
  zai: "ZAI_API_KEY",
  "zai-coding-cn": "ZAI_CODING_CN_API_KEY",
};

function mapPiProviderToWebProvider(piProvider: string | undefined): WebProviderId | undefined {
  if (!piProvider) return undefined;
  const lower = piProvider.trim().toLowerCase();
  if (lower === "deepseek") return "deepseek";
  if (lower === "moonshotai" || lower === "moonshotai-cn") return "kimi";
  if (lower === "zai" || lower === "zai-coding-cn" || lower === "zhipu" || lower === "bigmodel" || lower === "glm") {
    return "glm";
  }
  return undefined;
}

export function deriveProviderEndpoints(
  provider: WebProviderId,
  rawBaseUrl: string,
  config: WebConfig,
): { ok: true; endpoints: WebProviderEndpoints } | { ok: false; error: string } {
  const normalized = normalizeWebBaseUrl(rawBaseUrl);
  if (!normalized.ok) return normalized;

  const parsed = new URL(normalized.url);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");

  if (provider === "deepseek") {
    const rootPath = cleanPath.endsWith("/v1") ? cleanPath.slice(0, -3) : cleanPath;
    const base = `${parsed.origin}${rootPath}`;
    return {
      ok: true,
      endpoints: {
        baseUrl: base,
        searchUrl: `${base}/v1/tools/search`,
        fetchUrl: `${base}/v1/tools/fetch`,
      },
    };
  }

  if (provider === "kimi") {
    const v1Path = cleanPath.endsWith("/v1") ? cleanPath : `${cleanPath}/v1`;
    const base = `${parsed.origin}${v1Path}`;
    const searchSegment = config.kimi?.mode === "pro" ? "search_pro" : "search";
    return {
      ok: true,
      endpoints: {
        baseUrl: base,
        searchUrl: `${base}/tools/${searchSegment}`,
        fetchUrl: `${base}/tools/fetch`,
      },
    };
  }

  // GLM (BigModel / Z.AI): normalize Pi coding-plan paths (/api/coding/paas/v4 -> /api/paas/v4).
  let glmPath = cleanPath;
  if (glmPath.endsWith("/api/coding/paas/v4")) {
    glmPath = `${glmPath.slice(0, -"/api/coding/paas/v4".length)}/api/paas/v4`;
  } else if (glmPath === "") {
    glmPath = "/api/paas/v4";
  }
  const base = `${parsed.origin}${glmPath}`;
  return {
    ok: true,
    endpoints: {
      baseUrl: base,
      searchUrl: `${base}/web_search`,
      fetchUrl: `${base}/reader`,
    },
  };
}

function findRegistryProviderBaseUrl(
  registry: WebModelRegistryLike | undefined,
  piProviderId: string,
): string | undefined {
  if (!registry) return undefined;
  const fromProvider = typeof registry.getProvider === "function" ? registry.getProvider(piProviderId)?.baseUrl : undefined;
  if (typeof fromProvider === "string" && fromProvider.trim()) return fromProvider.trim();
  if (typeof registry.getAll !== "function") return undefined;
  const models = registry.getAll();
  const match = models.find((m) => m.provider?.toLowerCase() === piProviderId && typeof m.baseUrl === "string" && m.baseUrl.trim());
  return match?.baseUrl?.trim();
}

interface CandidateMatch {
  readonly provider: WebProviderId;
  readonly piProviderId?: string;
  readonly envVar?: string;
  readonly source: string;
  readonly baseUrl: string;
  readonly isExplicitSource: boolean;
}

function isRegistryAuthActiveInEnv(
  status: WebAuthStatusLike,
  piProviderId: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!status.configured) return false;
  if (status.source !== "environment") return true;
  const envKey = (typeof status.label === "string" && status.label.trim()) || PI_PROVIDER_ENV_VAR[piProviderId];
  if (!envKey) return true;
  return Boolean(env[envKey]?.trim());
}

function buildRegistryCandidate(
  provider: WebProviderId,
  piId: string,
  status: WebAuthStatusLike,
  registry: WebModelRegistryLike,
  config: WebConfig,
): CandidateMatch {
  const baseUrl =
    config.baseUrl ??
    findRegistryProviderBaseUrl(registry, piId) ??
    PI_PROVIDER_DEFAULT_BASE_URL[piId] ??
    PROVIDER_META[provider].defaultBaseUrl;
  const isEnvSource = status.source === "environment";
  const label = status.label?.trim();
  return {
    provider,
    piProviderId: piId,
    envVar: isEnvSource ? (label || PI_PROVIDER_ENV_VAR[piId]) : undefined,
    source: isEnvSource && label ? `env:${label}` : `pi:${piId}`,
    baseUrl,
    isExplicitSource: !isEnvSource,
  };
}

function findRegistryCandidateForProvider(
  provider: WebProviderId,
  registry: WebModelRegistryLike | undefined,
  activeModel: WebModelLike | undefined,
  config: WebConfig,
  env: NodeJS.ProcessEnv,
  lockedPiProviderId?: string,
): CandidateMatch | undefined {
  if (!registry || typeof registry.getProviderAuthStatus !== "function") return undefined;
  const meta = PROVIDER_META[provider];
  const preferredPi = lockedPiProviderId?.trim().toLowerCase() || activeModel?.provider?.trim().toLowerCase();
  const orderedPiIds = preferredPi && meta.piProviders.includes(preferredPi)
    ? [preferredPi, ...meta.piProviders.filter((p) => p !== preferredPi)]
    : [...meta.piProviders];

  const matches: CandidateMatch[] = [];
  for (const piId of orderedPiIds) {
    const status = registry.getProviderAuthStatus(piId);
    if (!isRegistryAuthActiveInEnv(status, piId, env)) continue;
    matches.push(buildRegistryCandidate(provider, piId, status, registry, config));
  }
  if (matches.length === 0) return undefined;
  if (preferredPi && matches[0]?.piProviderId === preferredPi) return matches[0];
  return matches.find((m) => m.isExplicitSource) ?? matches[0];
}

function findEnvCandidateForProvider(
  provider: WebProviderId,
  config: WebConfig,
  env: NodeJS.ProcessEnv,
): CandidateMatch | undefined {
  const meta = PROVIDER_META[provider];
  for (const cand of meta.envCandidates) {
    if (env[cand.envVar]?.trim()) {
      return {
        provider,
        envVar: cand.envVar,
        source: `env:${cand.envVar}`,
        baseUrl: config.baseUrl ?? cand.defaultBaseUrl,
        isExplicitSource: false,
      };
    }
  }
  return undefined;
}

function resolveCandidateForProvider(
  provider: WebProviderId,
  config: WebConfig,
  registry: WebModelRegistryLike | undefined,
  activeModel: WebModelLike | undefined,
  env: NodeJS.ProcessEnv,
  lockedPiProviderId?: string,
): CandidateMatch | undefined {
  return (
    findRegistryCandidateForProvider(provider, registry, activeModel, config, env, lockedPiProviderId) ??
    findEnvCandidateForProvider(provider, config, env)
  );
}

function buildActiveFromCandidate(candidate: CandidateMatch, config: WebConfig): WebAvailabilityResult {
  const derived = deriveProviderEndpoints(candidate.provider, candidate.baseUrl, config);
  if (!derived.ok) return { status: "error", error: derived.error };
  return {
    status: "active",
    provider: candidate.provider,
    ...(candidate.piProviderId ? { piProviderId: candidate.piProviderId } : {}),
    ...(candidate.envVar ? { envVar: candidate.envVar } : {}),
    source: candidate.source,
    endpoints: derived.endpoints,
  };
}

function resolveExplicitProviderAvailability(
  provider: WebProviderId,
  config: WebConfig,
  registry: WebModelRegistryLike | undefined,
  activeModel: WebModelLike | undefined,
  env: NodeJS.ProcessEnv,
  lockedPiProviderId?: string,
): WebAvailabilityResult {
  if (config.apiKeyEnv) {
    if (!env[config.apiKeyEnv]?.trim()) {
      return {
        status: "error",
        error: `Web search provider "${provider}" requires environment variable ${config.apiKeyEnv}, which is unset or empty.`,
        fromConfigError: false,
      };
    }
    const baseUrl = config.baseUrl ?? PROVIDER_META[provider].defaultBaseUrl;
    return buildActiveFromCandidate(
      { provider, envVar: config.apiKeyEnv, source: `env:${config.apiKeyEnv}`, baseUrl, isExplicitSource: true },
      config,
    );
  }
  const match = resolveCandidateForProvider(provider, config, registry, activeModel, env, lockedPiProviderId);
  if (!match) {
    const hintVars = PROVIDER_META[provider].envCandidates.map((c) => c.envVar).join(" / ");
    return {
      status: "error",
      error: `Web search provider "${provider}" has no configured credentials. Configure "${provider}" auth in Tea/Pi or set ${hintVars}.`,
      fromConfigError: false,
    };
  }
  return buildActiveFromCandidate(match, config);
}

export function resolveWebAvailability(args: {
  readonly config: WebConfig;
  readonly configErrors?: readonly string[];
  readonly registry?: WebModelRegistryLike;
  readonly activeModel?: WebModelLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly lockedProvider?: WebProviderId;
  readonly lockedPiProviderId?: string;
}): WebAvailabilityResult {
  const { config, registry, activeModel, lockedProvider, lockedPiProviderId } = args;
  const env = args.env ?? process.env;
  if (config.enabled === false) return { status: "disabled" };

  const webErrors = extractWebConfigErrors(args.configErrors ?? []);
  if (webErrors.length > 0) {
    return { status: "error", error: webErrors[0]!, fromConfigError: true };
  }

  const effectiveProvider = lockedProvider ?? config.provider;
  if ((config.apiKeyEnv || config.baseUrl) && !effectiveProvider) {
    return {
      status: "error",
      error: "web.apiKeyEnv and web.baseUrl require an explicit web.provider (deepseek, kimi, or glm).",
      fromConfigError: false,
    };
  }

  if (effectiveProvider) {
    return resolveExplicitProviderAvailability(effectiveProvider, config, registry, activeModel, env, lockedPiProviderId);
  }

  const affinity = mapPiProviderToWebProvider(activeModel?.provider);
  const candidateOrder: WebProviderId[] = affinity
    ? [affinity, ...FIXED_PROVIDER_ORDER.filter((p) => p !== affinity)]
    : [...FIXED_PROVIDER_ORDER];

  for (const provider of candidateOrder) {
    const match = resolveCandidateForProvider(provider, config, registry, activeModel, env);
    if (match) return buildActiveFromCandidate(match, config);
  }

  if (config.enabled === true) {
    return {
      status: "error",
      error:
        "Web search is enabled (web.enabled=true) but no DeepSeek, Kimi (Moonshot), or GLM credentials were found. Configure auth or set DEEPSEEK_API_KEY / MOONSHOT_API_KEY / ZHIPU_API_KEY / ZAI_API_KEY.",
      fromConfigError: false,
    };
  }
  return { status: "unconfigured" };
}

async function resolveRegistryApiKey(
  avail: Extract<WebAvailabilityResult, { status: "active" }>,
  config: WebConfig,
  registry: WebModelRegistryLike,
): Promise<WebResolvedCredentials | undefined> {
  if (!avail.piProviderId) return undefined;
  const models = typeof registry.getAll === "function" ? registry.getAll() : [];
  const model = models.find((m) => m.provider?.toLowerCase() === avail.piProviderId);
  if (model && typeof registry.getApiKeyAndHeaders === "function") {
    const auth = await registry.getApiKeyAndHeaders(model);
    if (auth.ok && auth.apiKey?.trim()) {
      const finalEndpoints = auth.baseUrl && !config.baseUrl
        ? deriveProviderEndpoints(avail.provider, auth.baseUrl, config)
        : { ok: true as const, endpoints: avail.endpoints };
      if (!finalEndpoints.ok) return { ok: false, error: finalEndpoints.error };
      return {
        ok: true,
        provider: avail.provider,
        apiKey: auth.apiKey.trim(),
        source: avail.source,
        endpoints: finalEndpoints.endpoints,
      };
    }
  }
  if (typeof registry.getApiKeyForProvider === "function") {
    const key = await registry.getApiKeyForProvider(avail.piProviderId);
    if (key?.trim()) {
      return { ok: true, provider: avail.provider, apiKey: key.trim(), source: avail.source, endpoints: avail.endpoints };
    }
  }
  return undefined;
}

export async function resolveWebCredentials(args: {
  readonly config: WebConfig;
  readonly configErrors?: readonly string[];
  readonly registry?: WebModelRegistryLike;
  readonly activeModel?: WebModelLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly lockedProvider?: WebProviderId;
  readonly lockedPiProviderId?: string;
}): Promise<WebResolvedCredentials> {
  const env = args.env ?? process.env;
  const avail = resolveWebAvailability(args);
  if (avail.status !== "active") {
    const message =
      avail.status === "disabled"
        ? "Web search is disabled in configuration (web.enabled=false)."
        : avail.status === "unconfigured"
          ? "No web search provider credentials are configured."
          : avail.error;
    return { ok: false, error: message };
  }

  if (avail.envVar && env[avail.envVar]?.trim()) {
    return {
      ok: true,
      provider: avail.provider,
      apiKey: env[avail.envVar]!.trim(),
      source: avail.source,
      endpoints: avail.endpoints,
    };
  }

  if (args.registry) {
    const fromRegistry = await resolveRegistryApiKey(avail, args.config, args.registry);
    if (fromRegistry) return fromRegistry;
  }

  return {
    ok: false,
    error: `Failed to resolve API key for web provider "${avail.provider}" (${avail.source}).`,
  };
}

export function evaluateWebDoctorCheck(
  config: WebConfig,
  configErrors: readonly string[],
  registry: WebModelRegistryLike | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DoctorWebCheck {
  const avail = resolveWebAvailability({ config, configErrors, registry, env });
  if (avail.status === "disabled") return { status: "disabled", ok: true };
  if (avail.status === "unconfigured") return { status: "unconfigured", ok: true };
  if (avail.status === "active") {
    return {
      status: "active",
      ok: true,
      provider: avail.provider,
      source: avail.source,
      baseUrl: avail.endpoints.baseUrl,
    };
  }
  return {
    status: "error",
    ok: false,
    fromConfigError: Boolean(avail.fromConfigError),
    error: avail.error,
  };
}
