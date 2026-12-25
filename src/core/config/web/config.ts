import type { WebConfig, WebEnabledMode, WebProviderId } from "../../config-schema.js";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { hasUnsafeTerminalChars } from "../../guard/terminal-sanitize.js";
import { sanitizePersistedBaseUrl } from "../model-catalog-store.js";

export const DEFAULT_WEB_TIMEOUT_MS = 20_000;
export const MIN_WEB_TIMEOUT_MS = 2_000;
export const MAX_WEB_TIMEOUT_MS = 60_000;
export const WEB_CONFIG_ERROR_PREFIX = "[web] ";

const VALID_WEB_PROVIDERS = new Set<WebProviderId>(["deepseek", "kimi", "glm"]);
const SAFE_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_GLM_ENGINE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface WebConfigPatch {
  readonly enabled?: WebEnabledMode;
  readonly provider?: WebProviderId | null;
  readonly baseUrl?: string | null;
  readonly apiKeyEnv?: string | null;
  readonly timeoutMs?: number;
  readonly kimi?: { readonly mode?: "basic" | "pro" | null } | null;
  readonly glm?: { readonly searchEngine?: string | null } | null;
}

export type PersistWebConfigResult =
  | { readonly ok: true; readonly configPath: string }
  | { readonly ok: false; readonly configPath: string; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pushWebError(warnings: string[], errors: string[], detail: string): void {
  const msg = `${WEB_CONFIG_ERROR_PREFIX}${detail}`;
  warnings.push(msg);
  errors.push(msg);
}

export function createDefaultWebConfig(): WebConfig {
  return { enabled: "auto", timeoutMs: DEFAULT_WEB_TIMEOUT_MS };
}

export function extractWebConfigErrors(errors: readonly string[]): string[] {
  return errors.filter((e) => e.startsWith(WEB_CONFIG_ERROR_PREFIX));
}

export function isValidWebProviderId(value: unknown): value is WebProviderId {
  return typeof value === "string" && VALID_WEB_PROVIDERS.has(value as WebProviderId);
}

export function normalizeWebBaseUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "web.baseUrl must be a non-empty HTTP(S) URL." };
  }
  const trimmed = raw.trim();
  if (hasUnsafeTerminalChars(trimmed)) {
    return { ok: false, error: "web.baseUrl must not contain control characters." };
  }
  const sanitized = sanitizePersistedBaseUrl(trimmed);
  if (!sanitized) {
    return { ok: false, error: "web.baseUrl must be a valid http(s) URL without embedded credentials." };
  }
  return { ok: true, url: sanitized };
}

function mergeWebProviderField(
  target: WebConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (raw === null || raw === "") {
    delete target.provider;
    return;
  }
  if (isValidWebProviderId(raw)) {
    target.provider = raw;
    return;
  }
  pushWebError(warnings, errors, `Invalid web.provider in ${layer} layer (expected "deepseek", "kimi", or "glm").`);
}

function mergeWebBaseUrlField(
  target: WebConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (raw === null || raw === "") {
    delete target.baseUrl;
    return;
  }
  const normalized = normalizeWebBaseUrl(raw);
  if (normalized.ok) {
    target.baseUrl = normalized.url;
    return;
  }
  pushWebError(warnings, errors, `${normalized.error} (${layer} layer)`);
}

function mergeWebApiKeyEnvField(
  target: WebConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (raw === null || raw === "") {
    delete target.apiKeyEnv;
    return;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (SAFE_ENV_VAR_RE.test(trimmed) && redactHighConfidenceSecrets(trimmed).matchedRuleIds.length === 0) {
      target.apiKeyEnv = trimmed;
      return;
    }
  }
  // Never echo the raw value in case a user pasted a literal API key.
  pushWebError(
    warnings,
    errors,
    `Invalid web.apiKeyEnv in ${layer} layer: must be an environment variable name (e.g. DEEPSEEK_API_KEY), never a literal key.`,
  );
}

function mergeKimiOptions(
  target: WebConfig,
  rawKimi: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (rawKimi === undefined) return;
  if (rawKimi === null) {
    delete target.kimi;
    return;
  }
  if (!isRecord(rawKimi)) {
    pushWebError(warnings, errors, `Invalid web.kimi in ${layer} layer (expected object).`);
    return;
  }
  if (rawKimi.mode === null || rawKimi.mode === "") {
    delete target.kimi;
  } else if (rawKimi.mode === "basic" || rawKimi.mode === "pro") {
    target.kimi = { ...target.kimi, mode: rawKimi.mode };
  } else if (rawKimi.mode !== undefined) {
    pushWebError(warnings, errors, `Invalid web.kimi.mode in ${layer} layer (expected "basic" or "pro").`);
  }
}

function mergeGlmOptions(
  target: WebConfig,
  rawGlm: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (rawGlm === undefined) return;
  if (rawGlm === null) {
    delete target.glm;
    return;
  }
  if (!isRecord(rawGlm)) {
    pushWebError(warnings, errors, `Invalid web.glm in ${layer} layer (expected object).`);
    return;
  }
  const eng = rawGlm.searchEngine;
  if (eng === null || eng === "") {
    delete target.glm;
  } else if (typeof eng === "string" && SAFE_GLM_ENGINE_RE.test(eng.trim())) {
    target.glm = { ...target.glm, searchEngine: eng.trim() };
  } else if (eng !== undefined) {
    pushWebError(warnings, errors, `Invalid web.glm.searchEngine in ${layer} layer.`);
  }
}

function mergeWebProviderOptions(
  target: WebConfig,
  raw: Record<string, unknown>,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  mergeKimiOptions(target, raw.kimi, layer, warnings, errors);
  mergeGlmOptions(target, raw.glm, layer, warnings, errors);
}

export function mergeWebConfig(
  target: WebConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    pushWebError(warnings, errors, `Invalid web section in ${layer} layer (expected object).`);
    return;
  }

  if (raw.enabled !== undefined) {
    if (raw.enabled === "auto" || typeof raw.enabled === "boolean") {
      target.enabled = raw.enabled;
    } else {
      pushWebError(warnings, errors, `Invalid web.enabled in ${layer} layer (expected "auto", true, or false).`);
    }
  }

  mergeWebProviderField(target, raw.provider, layer, warnings, errors);
  mergeWebBaseUrlField(target, raw.baseUrl, layer, warnings, errors);
  mergeWebApiKeyEnvField(target, raw.apiKeyEnv, layer, warnings, errors);

  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0) {
      const floored = Math.floor(raw.timeoutMs);
      target.timeoutMs = Math.max(MIN_WEB_TIMEOUT_MS, Math.min(MAX_WEB_TIMEOUT_MS, floored));
    } else {
      pushWebError(warnings, errors, `Invalid web.timeoutMs in ${layer} layer (expected positive number).`);
    }
  }

  mergeWebProviderOptions(target, raw, layer, warnings, errors);
}

function setOrDeleteField(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) return;
  if (value === null) delete obj[key];
  else obj[key] = value;
}

function applyProviderSubPatches(existing: Record<string, unknown>, patch: WebConfigPatch): void {
  if (patch.kimi !== undefined) {
    setOrDeleteField(existing, "kimi", patch.kimi?.mode ? { mode: patch.kimi.mode } : null);
  }
  if (patch.glm !== undefined) {
    setOrDeleteField(existing, "glm", patch.glm?.searchEngine ? { searchEngine: patch.glm.searchEngine } : null);
  }
}

function applyWebPatch(root: Record<string, unknown>, patch: WebConfigPatch): void {
  const existing = isRecord(root.web) ? { ...root.web } : {};
  if (patch.enabled !== undefined) existing.enabled = patch.enabled;
  if (patch.provider !== undefined) {
    // Persist explicit null so Layer 3 clears a Layer 2 web.provider override.
    existing.provider = patch.provider;
  }
  setOrDeleteField(existing, "baseUrl", patch.baseUrl);
  setOrDeleteField(existing, "apiKeyEnv", patch.apiKeyEnv);
  if (patch.timeoutMs !== undefined) {
    existing.timeoutMs = Math.max(MIN_WEB_TIMEOUT_MS, Math.min(MAX_WEB_TIMEOUT_MS, Math.floor(patch.timeoutMs)));
  }
  applyProviderSubPatches(existing, patch);
  if (Object.keys(existing).length === 0) delete root.web;
  else root.web = existing;
}

export async function persistWebConfig(
  configPath: string,
  patch: WebConfigPatch,
): Promise<PersistWebConfigResult> {
  const res = await updateJsonObjectFileLocked({
    filePath: configPath,
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyWebPatch(next, patch);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, configPath, error: res.error };
  return { ok: true, configPath };
}
