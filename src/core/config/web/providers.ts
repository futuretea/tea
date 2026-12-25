import type { WebConfig, WebProviderId } from "../../config-schema.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import type { WebProviderEndpoints } from "./auth.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_ERROR_SNIPPET_CHARS = 240;
const MAX_TITLE_CHARS = 500;
const MAX_URL_CHARS = 2048;

export type WebFetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface WebExecutionContext {
  readonly provider: WebProviderId;
  readonly apiKey: string;
  readonly endpoints: WebProviderEndpoints;
  readonly config: WebConfig;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: WebFetchImpl;
}

export interface WebSearchItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly siteName?: string;
  readonly date?: string;
  readonly score?: number;
}

export interface WebSearchResponse {
  readonly ok: true;
  readonly provider: WebProviderId;
  readonly results: readonly WebSearchItem[];
}

export interface WebFetchResponse {
  readonly ok: true;
  readonly provider: WebProviderId;
  readonly url: string;
  readonly title: string;
  readonly content: string;
}

export interface WebErrorResponse {
  readonly ok: false;
  readonly provider: WebProviderId;
  readonly error: string;
  readonly statusCode?: number;
}

export type WebSearchOutcome = WebSearchResponse | WebErrorResponse;
export type WebFetchOutcome = WebFetchResponse | WebErrorResponse;

export interface WebProviderAdapter {
  readonly id: WebProviderId;
  search(ctx: WebExecutionContext, query: string, count: number): Promise<WebSearchOutcome>;
  fetch(ctx: WebExecutionContext, url: string): Promise<WebFetchOutcome>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function redactAndSanitizeError(raw: string, apiKey: string): string {
  let cleaned = raw;
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length >= 6) {
    cleaned = cleaned.split(trimmedKey).join("[REDACTED]");
  }
  // Always redact high-confidence secrets BEFORE truncating/slicing (REVIEW.md #10).
  cleaned = redactHighConfidenceSecrets(cleaned).text;
  cleaned = sanitizeTerminalInlineText(cleaned);
  return cleaned.length > MAX_ERROR_SNIPPET_CHARS
    ? `${cleaned.slice(0, MAX_ERROR_SNIPPET_CHARS - 3)}...`
    : cleaned;
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
  failOnExceed: boolean,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (failOnExceed && Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, error: "Response body exceeded 2 MiB limit." };
    }
    return { ok: true, text: failOnExceed ? text : text.slice(0, maxBytes) };
  }

  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        if (failOnExceed) {
          await reader.cancel().catch(() => {});
          return { ok: false, error: "Response body exceeded 2 MiB limit." };
        }
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(decoder.decode(value.subarray(0, remaining), { stream: false }));
        }
        await reader.cancel().catch(() => {});
        return { ok: true, text: chunks.join("") };
      }
      total += value.byteLength;
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return { ok: true, text: chunks.join("") };
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}

function buildGlmAuthHint(status: number, snippet: string): string {
  if (status === 401 || status === 403 || (status === 429 && snippet.includes("1113"))) {
    return " (If using a GLM Coding Plan key, standalone /api/paas/v4 web tools may require a pay-as-you-go API key via web.apiKeyEnv=ZHIPU_API_KEY or switching web.provider.)";
  }
  return "";
}

type PostJsonResult =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly error: string; readonly statusCode?: number };

function formatTransportError(ctx: WebExecutionContext, timeoutSignal: AbortSignal, err: unknown): PostJsonResult {
  if (ctx.signal?.aborted) {
    return { ok: false, error: `Web request to ${ctx.provider} was aborted.` };
  }
  if (timeoutSignal.aborted) {
    return { ok: false, error: `Web request to ${ctx.provider} timed out after ${ctx.config.timeoutMs}ms.` };
  }
  const rawMsg = err instanceof Error ? err.message : String(err);
  return { ok: false, error: `Web request to ${ctx.provider} failed: ${redactAndSanitizeError(rawMsg, ctx.apiKey)}` };
}

async function formatHttpErrorResponse(ctx: WebExecutionContext, res: Response): Promise<PostJsonResult> {
  const rawErr = await readBoundedText(res, MAX_ERROR_BODY_BYTES, false).catch(() => ({ ok: true as const, text: "" }));
  const snippet = rawErr.ok && rawErr.text ? redactAndSanitizeError(rawErr.text, ctx.apiKey) : "";
  const hint = ctx.provider === "glm" ? buildGlmAuthHint(res.status, snippet) : "";
  const detail = snippet ? `: ${snippet}` : "";
  return {
    ok: false,
    statusCode: res.status,
    error: `Web provider "${ctx.provider}" returned HTTP ${res.status}${detail}${hint}`,
  };
}

async function postWebToolJson(
  ctx: WebExecutionContext,
  endpointUrl: string,
  body: Record<string, unknown>,
): Promise<PostJsonResult> {
  if (ctx.signal?.aborted) {
    return { ok: false, error: `Web request to ${ctx.provider} aborted before execution.` };
  }
  const timeoutSignal = AbortSignal.timeout(ctx.config.timeoutMs);
  const combinedSignal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal;
  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;

  let res: Response;
  try {
    res = await fetchFn(endpointUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: combinedSignal,
    });
  } catch (err) {
    return formatTransportError(ctx, timeoutSignal, err);
  }

  if (!res.ok) return formatHttpErrorResponse(ctx, res);

  let bodyRes: { ok: true; text: string } | { ok: false; error: string };
  try {
    bodyRes = await readBoundedText(res, MAX_RESPONSE_BYTES, true);
  } catch (err) {
    if (ctx.signal?.aborted || timeoutSignal.aborted) {
      return formatTransportError(ctx, timeoutSignal, err);
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed reading ${ctx.provider} response: ${redactAndSanitizeError(rawMsg, ctx.apiKey)}` };
  }
  if (!bodyRes.ok) return { ok: false, error: `${ctx.provider}: ${bodyRes.error}` };

  try {
    return { ok: true, payload: JSON.parse(bodyRes.text) as unknown };
  } catch {
    return { ok: false, error: `Web provider "${ctx.provider}" returned invalid JSON.` };
  }
}

function clampInlineText(raw: string, maxChars: number): string {
  const cleaned = sanitizeTerminalInlineText(raw).trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 3)}...` : cleaned;
}

function sanitizeHttpUrlOrFallback(raw: string, fallback: string): string {
  const candidate = sanitizeTerminalInlineText(raw).trim();
  if (candidate && candidate.length <= MAX_URL_CHARS && URL.canParse(candidate)) {
    const parsed = new URL(candidate);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
  }
  return clampInlineText(fallback, MAX_URL_CHARS);
}

function sanitizeSearchItem(raw: {
  title: string;
  url: string;
  snippet: string;
  siteName?: string;
  date?: string;
  score?: number;
}): WebSearchItem | null {
  const url = clampInlineText(raw.url, MAX_URL_CHARS);
  if (!url) return null;
  const title = clampInlineText(raw.title, MAX_TITLE_CHARS) || url;
  const snippet = sanitizeTerminalMultilineText(raw.snippet).trim();
  const siteName = raw.siteName ? clampInlineText(raw.siteName, 120) || undefined : undefined;
  const date = raw.date ? clampInlineText(raw.date, 64) || undefined : undefined;
  return {
    title,
    url,
    snippet,
    ...(siteName ? { siteName } : {}),
    ...(date ? { date } : {}),
    ...(typeof raw.score === "number" && Number.isFinite(raw.score) ? { score: raw.score } : {}),
  };
}

function describePayloadKeys(payload: unknown): string {
  if (!isRecord(payload)) return typeof payload;
  const keys = Object.keys(payload)
    .slice(0, 8)
    .map((k) => sanitizeTerminalInlineText(redactHighConfidenceSecrets(k).text).slice(0, 40));
  return keys.length > 0 ? `keys=[${keys.join(", ")}]` : "empty object";
}

const deepseekAdapter: WebProviderAdapter = {
  id: "deepseek",
  async search(ctx, query, count) {
    const res = await postWebToolJson(ctx, ctx.endpoints.searchUrl, { query, count });
    if (!res.ok) return { ok: false, provider: "deepseek", error: res.error, statusCode: res.statusCode };
    if (!isRecord(res.payload) || !Array.isArray(res.payload.results)) {
      return { ok: false, provider: "deepseek", error: `Unexpected DeepSeek search response (${describePayloadKeys(res.payload)}).` };
    }
    const results: WebSearchItem[] = [];
    for (const entry of res.payload.results.slice(0, count)) {
      if (!isRecord(entry)) continue;
      const item = sanitizeSearchItem({
        title: asString(entry.title),
        url: asString(entry.url),
        snippet: asString(entry.summary).trim() || asString(entry.snippet),
        siteName: asString(entry.site_name) || undefined,
        date: asString(entry.date) || undefined,
        score: typeof entry.rerank_score === "number" ? entry.rerank_score : undefined,
      });
      if (item) results.push(item);
    }
    return { ok: true, provider: "deepseek", results };
  },
  async fetch(ctx, url) {
    const res = await postWebToolJson(ctx, ctx.endpoints.fetchUrl, { url });
    if (!res.ok) return { ok: false, provider: "deepseek", error: res.error, statusCode: res.statusCode };
    if (!isRecord(res.payload)) {
      return { ok: false, provider: "deepseek", error: `Unexpected DeepSeek fetch response (${describePayloadKeys(res.payload)}).` };
    }
    const content = sanitizeTerminalMultilineText(asString(res.payload.content)).trim();
    if (!content) {
      return { ok: false, provider: "deepseek", error: `DeepSeek fetch returned empty content for ${sanitizeTerminalInlineText(url)}.` };
    }
    const title = clampInlineText(asString(res.payload.title), MAX_TITLE_CHARS);
    return { ok: true, provider: "deepseek", url: clampInlineText(url, MAX_URL_CHARS), title, content };
  },
};

function extractKimiSnippet(entry: Record<string, unknown>): string {
  const direct = asString(entry.snippet).trim();
  if (Array.isArray(entry.chunks) && entry.chunks.length > 0) {
    const passages = entry.chunks
      .filter((c): c is Record<string, unknown> => isRecord(c))
      .map((c) => asString(c.text).trim())
      .filter(Boolean);
    if (passages.length > 0) return passages.join("\n\n");
  }
  return direct || asString(entry.text).trim();
}

const kimiAdapter: WebProviderAdapter = {
  id: "kimi",
  async search(ctx, query, count) {
    const isPro = ctx.config.kimi?.mode === "pro";
    const body: Record<string, unknown> = isPro
      ? { text_query: query, limit: Math.min(20, count) }
      : { text_query: query };
    const res = await postWebToolJson(ctx, ctx.endpoints.searchUrl, body);
    if (!res.ok) return { ok: false, provider: "kimi", error: res.error, statusCode: res.statusCode };
    if (!isRecord(res.payload) || !Array.isArray(res.payload.search_results)) {
      return { ok: false, provider: "kimi", error: `Unexpected Kimi search response (${describePayloadKeys(res.payload)}).` };
    }
    const results: WebSearchItem[] = [];
    for (const entry of res.payload.search_results.slice(0, count)) {
      if (!isRecord(entry)) continue;
      const item = sanitizeSearchItem({
        title: asString(entry.title),
        url: asString(entry.url),
        snippet: extractKimiSnippet(entry),
        siteName: asString(entry.site_name) || undefined,
        date: asString(entry.date) || undefined,
      });
      if (item) results.push(item);
    }
    return { ok: true, provider: "kimi", results };
  },
  async fetch(ctx, url) {
    const res = await postWebToolJson(ctx, ctx.endpoints.fetchUrl, { url });
    if (!res.ok) return { ok: false, provider: "kimi", error: res.error, statusCode: res.statusCode };
    if (!isRecord(res.payload)) {
      return { ok: false, provider: "kimi", error: `Unexpected Kimi fetch response (${describePayloadKeys(res.payload)}).` };
    }
    const content = sanitizeTerminalMultilineText(asString(res.payload.markdown)).trim();
    if (!content) {
      return { ok: false, provider: "kimi", error: `Kimi fetch returned empty content for ${sanitizeTerminalInlineText(url)}.` };
    }
    const title = clampInlineText(asString(res.payload.title), MAX_TITLE_CHARS);
    const resolvedUrl = sanitizeHttpUrlOrFallback(asString(res.payload.url), url);
    return { ok: true, provider: "kimi", url: resolvedUrl, title, content };
  },
};

function resolveDefaultGlmSearchEngine(searchUrl: string): string {
  try {
    const host = new URL(searchUrl).hostname.toLowerCase();
    return host === "api.z.ai" ? "search-prime" : "search_std";
  } catch {
    return "search_std";
  }
}

const glmAdapter: WebProviderAdapter = {
  id: "glm",
  async search(ctx, query, count) {
    const searchEngine = ctx.config.glm?.searchEngine ?? resolveDefaultGlmSearchEngine(ctx.endpoints.searchUrl);
    const res = await postWebToolJson(ctx, ctx.endpoints.searchUrl, {
      search_query: query,
      search_engine: searchEngine,
      count,
    });
    if (!res.ok) return { ok: false, provider: "glm", error: res.error, statusCode: res.statusCode };
    if (!isRecord(res.payload) || !Array.isArray(res.payload.search_result)) {
      return { ok: false, provider: "glm", error: `Unexpected GLM search response (${describePayloadKeys(res.payload)}).` };
    }
    const results: WebSearchItem[] = [];
    for (const entry of res.payload.search_result.slice(0, count)) {
      if (!isRecord(entry)) continue;
      const item = sanitizeSearchItem({
        title: asString(entry.title),
        url: asString(entry.link),
        snippet: asString(entry.content),
        siteName: asString(entry.media) || undefined,
        date: asString(entry.publish_date) || undefined,
      });
      if (item) results.push(item);
    }
    return { ok: true, provider: "glm", results };
  },
  async fetch(ctx, url) {
    const res = await postWebToolJson(ctx, ctx.endpoints.fetchUrl, { url });
    if (!res.ok) return { ok: false, provider: "glm", error: res.error, statusCode: res.statusCode };
    const reader = isRecord(res.payload) && isRecord(res.payload.reader_result) ? res.payload.reader_result : null;
    if (!reader) {
      return { ok: false, provider: "glm", error: `Unexpected GLM reader response (${describePayloadKeys(res.payload)}).` };
    }
    const content = sanitizeTerminalMultilineText(asString(reader.content)).trim();
    if (!content) {
      return { ok: false, provider: "glm", error: `GLM reader returned empty content for ${sanitizeTerminalInlineText(url)}.` };
    }
    const title = clampInlineText(asString(reader.title), MAX_TITLE_CHARS);
    const resolvedUrl = sanitizeHttpUrlOrFallback(asString(reader.url), url);
    return { ok: true, provider: "glm", url: resolvedUrl, title, content };
  },
};

export const WEB_PROVIDER_ADAPTERS: Readonly<Record<WebProviderId, WebProviderAdapter>> = {
  deepseek: deepseekAdapter,
  kimi: kimiAdapter,
  glm: glmAdapter,
};

export async function executeWebSearch(
  ctx: WebExecutionContext,
  query: string,
  count: number,
): Promise<WebSearchOutcome> {
  return WEB_PROVIDER_ADAPTERS[ctx.provider].search(ctx, query, count);
}

export async function executeWebFetch(
  ctx: WebExecutionContext,
  url: string,
): Promise<WebFetchOutcome> {
  return WEB_PROVIDER_ADAPTERS[ctx.provider].fetch(ctx, url);
}
