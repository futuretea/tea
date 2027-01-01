import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../config-schema.js";
import { hasUnsafeTerminalChars, sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../guard/secret-redact.js";

export {
  type PersistSyncedModelsResult,
  type SyncedModelDefinition,
  persistSyncedModelsToFile,
  sanitizePersistedBaseUrl,
} from "./model-catalog-store.js";
import type { SyncedModelDefinition } from "./model-catalog-store.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 32_768;

const SENSITIVE_HEADER_RE = /(?:^|-)(?:auth|authorization|token|key|secret|cookie|credential)(?:$|-)/i;

const PROVIDER_DEFAULT_USER_AGENTS: Readonly<Record<string, string>> = {
  "kimi-coding": "KimiCLI/1.0",
};

export interface SyncTemplateModel {
  readonly id: string;
  readonly provider: string;
  readonly baseUrl?: string;
  readonly api?: string;
  readonly name?: string;
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>>;
  readonly input?: readonly ("text" | "image")[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly compat?: Record<string, unknown>;
}

export interface RemoteModelEntry {
  readonly id: string;
  readonly raw: Record<string, unknown>;
}

export type FetchRemoteModelsResult =
  | { readonly ok: true; readonly endpoint: string; readonly models: readonly RemoteModelEntry[] }
  | { readonly ok: false; readonly endpoint?: string; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return undefined;
  return Math.floor(value);
}

function collectSecretTokens(apiKey?: string, headers?: Readonly<Record<string, string>>): string[] {
  const tokens = new Set<string>();
  const add = (val: string | undefined): void => {
    const trimmed = val?.trim();
    if (trimmed && trimmed.length >= 6) tokens.add(trimmed);
  };
  add(apiKey);
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (typeof v !== "string" || !SENSITIVE_HEADER_RE.test(k)) continue;
    add(v);
    add(v.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, ""));
  }
  return Array.from(tokens).sort((a, b) => b.length - a.length);
}

function sanitizeErrorSnippet(raw: string, secrets: readonly string[] = []): string {
  let cleaned = sanitizeTerminalMultilineText(raw);
  for (const secret of secrets) {
    cleaned = cleaned.split(secret).join("[REDACTED]");
  }
  cleaned = redactHighConfidenceSecrets(cleaned).text;
  cleaned = sanitizeTerminalInlineText(cleaned);
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

export function resolveProviderModelsEndpoint(baseUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = baseUrl.trim();
  if (!trimmed) return { ok: false, error: "Provider baseUrl is empty." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid provider baseUrl." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: `Unsupported baseUrl protocol "${parsed.protocol}" (expected http: or https:).` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Refusing baseUrl with embedded credentials." };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath.endsWith("/models")) {
    parsed.pathname = cleanPath;
  } else if (cleanPath === "") {
    parsed.pathname = "/v1/models";
  } else {
    parsed.pathname = `${cleanPath}/models`;
  }
  parsed.search = "";
  parsed.hash = "";
  return { ok: true, url: parsed.toString() };
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function parseRemoteModelsPayload(payload: unknown): RemoteModelEntry[] {
  let list: unknown[] | undefined;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.data)) list = payload.data;
    else if (Array.isArray(payload.models)) list = payload.models;
  }
  if (!list) return [];
  const seen = new Set<string>();
  const out: RemoteModelEntry[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id || hasUnsafeTerminalChars(id)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, raw: item });
  }
  return out;
}

function buildRemoteRequestHeaders(params: {
  provider: string;
  apiKey?: string;
  headers?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    if (typeof v === "string") headers[k] = v;
  }
  if (!hasHeaderCaseInsensitive(headers, "accept")) {
    headers.Accept = "application/json";
  }
  if (params.apiKey && !hasHeaderCaseInsensitive(headers, "authorization")) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }
  const defaultUa = PROVIDER_DEFAULT_USER_AGENTS[params.provider.toLowerCase()];
  if (defaultUa && !hasHeaderCaseInsensitive(headers, "user-agent")) {
    headers["User-Agent"] = defaultUa;
  }
  return headers;
}

async function cancelBodyQuietly(res: Response): Promise<boolean> {
  try {
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
  failOnExceed = true,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly overflow: true }> {
  const contentLength = Number(res.headers.get("content-length") ?? "");
  if (failOnExceed && Number.isFinite(contentLength) && contentLength > maxBytes) {
    await cancelBodyQuietly(res);
    return { ok: false, overflow: true };
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return failOnExceed ? { ok: false, overflow: true } : { ok: true, text: text.slice(0, maxBytes) };
    }
    return { ok: true, text };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (totalBytes + value.byteLength > maxBytes) {
      if (!failOnExceed) {
        const take = Math.max(0, maxBytes - totalBytes);
        if (take > 0) chunks.push(value.subarray(0, take));
        totalBytes += take;
      }
      await reader.cancel();
      return failOnExceed
        ? { ok: false, overflow: true }
        : { ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf8") };
    }
    totalBytes += value.byteLength;
    chunks.push(value);
  }
  return { ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf8") };
}

async function readAndParseRemoteModels(
  res: Response,
  endpoint: string,
  secrets: readonly string[],
): Promise<FetchRemoteModelsResult> {
  if (!res.ok) {
    const errBody = await readBoundedText(res, MAX_ERROR_BODY_BYTES, false);
    const detail = errBody.ok ? sanitizeErrorSnippet(errBody.text, secrets) : "";
    return { ok: false, endpoint, error: `HTTP ${res.status}${detail ? `: ${detail}` : ""}` };
  }
  const body = await readBoundedText(res, MAX_RESPONSE_BYTES);
  if (!body.ok) {
    return { ok: false, endpoint, error: `Model list response exceeded ${MAX_RESPONSE_BYTES} bytes.` };
  }
  try {
    return { ok: true, endpoint, models: parseRemoteModelsPayload(JSON.parse(body.text)) };
  } catch (err) {
    const msg = sanitizeErrorSnippet(err instanceof Error ? err.message : String(err), secrets);
    return { ok: false, endpoint, error: `Invalid JSON from ${endpoint}: ${msg}` };
  }
}

export async function fetchProviderRemoteModels(params: {
  provider: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<FetchRemoteModelsResult> {
  const endpointRes = resolveProviderModelsEndpoint(params.baseUrl);
  if (!endpointRes.ok) return { ok: false, error: endpointRes.error };
  if (params.signal?.aborted) return { ok: false, endpoint: endpointRes.url, error: "Request aborted." };

  const headers = buildRemoteRequestHeaders(params);
  const secrets = collectSecretTokens(params.apiKey, headers);
  const timeoutSignal = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;
  const doFetch = params.fetchImpl ?? fetch;

  try {
    const res = await doFetch(endpointRes.url, { method: "GET", headers, signal, redirect: "error" });
    return await readAndParseRemoteModels(res, endpointRes.url, secrets);
  } catch (err) {
    return {
      ok: false,
      endpoint: endpointRes.url,
      error: sanitizeErrorSnippet(err instanceof Error ? err.message : String(err), secrets),
    };
  }
}

function extractRemoteValidEfforts(raw: Record<string, unknown>): string[] | undefined {
  const thinkEfforts = isRecord(raw.think_efforts) ? raw.think_efforts : undefined;
  if (thinkEfforts?.support === false) return undefined;
  if (thinkEfforts && Array.isArray(thinkEfforts.valid_efforts)) {
    const list = thinkEfforts.valid_efforts.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (list.length > 0) return list;
  }
  const reasoning = isRecord(raw.reasoning) ? raw.reasoning : undefined;
  const effort = reasoning && isRecord(reasoning.effort) ? reasoning.effort : undefined;
  if (effort && Array.isArray(effort.valid)) {
    const list = effort.valid.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (list.length > 0) return list;
  }
  return undefined;
}

function buildThinkingLevelMapFromEfforts(
  validEfforts: readonly string[],
): Partial<Record<SubagentEffort, string | null>> | undefined {
  const validSet = new Set(validEfforts.map((e) => e.trim().toLowerCase()));
  const map: Partial<Record<SubagentEffort, string | null>> = {};
  let matched = 0;
  for (const level of VALID_SUBAGENT_EFFORTS) {
    if (validSet.has(level)) {
      map[level] = level;
      matched += 1;
    } else {
      map[level] = null;
    }
  }
  return matched > 0 ? map : undefined;
}

function resolveRemoteInputModalities(
  raw: Record<string, unknown>,
  template?: SyncTemplateModel,
): ("text" | "image")[] {
  const modalities = isRecord(raw.modalities) ? raw.modalities : undefined;
  if (modalities && Array.isArray(modalities.input)) {
    const hasImage = modalities.input.some((m) => typeof m === "string" && m.toLowerCase() === "image");
    return hasImage ? ["text", "image"] : ["text"];
  }
  if (typeof raw.supports_image_in === "boolean") {
    return raw.supports_image_in ? ["text", "image"] : ["text"];
  }
  if (template?.input && template.input.length > 0) {
    return [...template.input];
  }
  return ["text"];
}

function resolveRemoteReasoning(raw: Record<string, unknown>, template?: SyncTemplateModel): boolean {
  if (typeof raw.supports_reasoning === "boolean") return raw.supports_reasoning;
  if (typeof raw.reasoning === "boolean") return raw.reasoning;
  if (isRecord(raw.reasoning)) return true;
  return template?.reasoning ?? false;
}

export function selectSyncTemplateModel(models: readonly SyncTemplateModel[]): SyncTemplateModel | undefined {
  if (models.length === 0) return undefined;
  return (
    models.find((m) => m.reasoning && m.thinkingLevelMap && m.compat) ??
    models.find((m) => m.reasoning && m.compat) ??
    models.find((m) => m.compat) ??
    models[0]
  );
}

function firstPositiveInt(candidates: readonly unknown[]): number | undefined {
  for (const val of candidates) {
    const parsed = parsePositiveInt(val);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function resolveRemoteName(entry: RemoteModelEntry): string {
  for (const key of ["display_name", "name"] as const) {
    const val = entry.raw[key];
    if (typeof val === "string") {
      const clean = sanitizeTerminalInlineText(val);
      if (clean) return clean;
    }
  }
  return entry.id;
}

function resolveRemoteMaxTokens(
  raw: Record<string, unknown>,
  limit: Record<string, unknown> | undefined,
  contextWindow: number,
  template?: SyncTemplateModel,
): number {
  const explicit = firstPositiveInt([raw.max_output_tokens, raw.max_tokens, limit?.output, raw.maxTokens]);
  if (explicit !== undefined) return explicit;
  const templateMax = parsePositiveInt(template?.maxTokens);
  if (templateMax === undefined) return Math.min(DEFAULT_MAX_TOKENS, contextWindow);
  return template?.contextWindow === templateMax ? contextWindow : Math.min(templateMax, contextWindow);
}

function resolveRemoteThinkingMap(
  raw: Record<string, unknown>,
  reasoning: boolean,
  template?: SyncTemplateModel,
): Partial<Record<SubagentEffort, string | null>> | undefined {
  if (!reasoning) return undefined;
  const remoteEfforts = extractRemoteValidEfforts(raw);
  if (remoteEfforts) return buildThinkingLevelMapFromEfforts(remoteEfforts);
  if (template?.thinkingLevelMap) return { ...template.thinkingLevelMap };
  return undefined;
}

export function buildSyncedModelDefinition(
  entry: RemoteModelEntry,
  template?: SyncTemplateModel,
): SyncedModelDefinition {
  const raw = entry.raw;
  const limit = isRecord(raw.limit) ? raw.limit : undefined;
  const contextWindow =
    firstPositiveInt([raw.context_length, limit?.context, raw.context_window, raw.contextWindow, template?.contextWindow]) ??
    DEFAULT_CONTEXT_WINDOW;
  const maxTokens = resolveRemoteMaxTokens(raw, limit, contextWindow, template);
  const reasoning = resolveRemoteReasoning(raw, template);
  const thinkingLevelMap = resolveRemoteThinkingMap(raw, reasoning, template);
  const input = resolveRemoteInputModalities(raw, template);
  const compat = template?.compat && isRecord(template.compat) ? { ...template.compat } : undefined;

  return {
    id: entry.id,
    name: resolveRemoteName(entry),
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input,
    contextWindow,
    maxTokens,
    ...(compat ? { compat } : {}),
  };
}

export function diffSyncedModels(
  remoteEntries: readonly RemoteModelEntry[],
  existingIds: ReadonlySet<string>,
  template?: SyncTemplateModel,
): SyncedModelDefinition[] {
  const knownLower = new Set(Array.from(existingIds, (id) => id.trim().toLowerCase()));
  const added: SyncedModelDefinition[] = [];
  for (const entry of remoteEntries) {
    if (knownLower.has(entry.id.toLowerCase())) continue;
    knownLower.add(entry.id.toLowerCase());
    added.push(buildSyncedModelDefinition(entry, template));
  }
  return added.sort((a, b) => a.id.localeCompare(b.id));
}
