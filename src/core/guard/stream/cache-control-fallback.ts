/**
 * Runtime fallback for OpenAI-compatible/proxy gateways that reject `cache_control`
 * fields (either via 4xx errors or via an error SSE frame under HTTP 200).
 * Tracks rejections in memory strictly per `(provider, baseUrl, model)` and strips
 * `cache_control` copy-on-write in `before_provider_request`.
 */

const MAX_TRACKED_ENDPOINTS = 64;
const MAX_STRIP_DEPTH = 16;

const CACHE_CONTROL_MENTION_RE = /\bcache[_-]?control\b/i;
const CACHE_CONTROL_REJECTION_RE =
  /\b(?:unsupported|unknown|unrecognized|invalid|unexpected|not\s+allowed|not\s+supported|extra[_\s-]?forbidden|forbid(?:den)?|disallowed|cannot\s+be\s+used)\b/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isCacheControlRejectionError(text: string | undefined): boolean {
  if (!text) return false;
  return CACHE_CONTROL_MENTION_RE.test(text) && CACHE_CONTROL_REJECTION_RE.test(text);
}

export function extractProviderStreamErrorText(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (!isPlainObject(data)) return undefined;
  const err = data.error;
  if (typeof err === "string") return err;
  if (isPlainObject(err)) {
    const parts = [err.message, err.code, err.type].filter((v): v is string => typeof v === "string" && v.length > 0);
    if (parts.length > 0) return parts.join(" ");
  }
  if (data.type === "error" && typeof data.message === "string") return data.message;
  return undefined;
}

function stripRecursive(value: unknown, depth: number): { changed: boolean; value: unknown } {
  if (depth > MAX_STRIP_DEPTH || value === null || value === undefined) return { changed: false, value };

  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = stripRecursive(item, depth + 1);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { changed: true, value: next } : { changed: false, value };
  }

  if (isPlainObject(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "cache_control") {
        changed = true;
        continue;
      }
      const res = stripRecursive(v, depth + 1);
      if (res.changed) changed = true;
      Object.defineProperty(next, k, { value: res.value, enumerable: true, writable: true, configurable: true });
    }
    return changed ? { changed: true, value: next } : { changed: false, value };
  }

  return { changed: false, value };
}

export function stripCacheControlFromPayload(payload: unknown): { changed: boolean; payload: unknown } {
  const res = stripRecursive(payload, 0);
  return { changed: res.changed, payload: res.value };
}

export interface CacheControlEndpointKeyInput {
  readonly provider?: string;
  readonly baseUrl?: string;
  readonly modelId?: string;
}

export function makeCacheControlEndpointKey(input: CacheControlEndpointKeyInput): string | undefined {
  const provider = input.provider?.trim() ?? "";
  const modelId = input.modelId?.trim() ?? "";
  const baseUrl = input.baseUrl?.trim() ?? "";
  if (!provider && !baseUrl && !modelId) return undefined;
  return `${provider}|${baseUrl}|${modelId}`;
}

export class CacheControlFallbackTracker {
  private readonly strippedEndpoints = new Set<string>();

  shouldStrip(input: CacheControlEndpointKeyInput): boolean {
    const key = makeCacheControlEndpointKey(input);
    return key ? this.strippedEndpoints.has(key) : false;
  }

  recordRejectionIfMatched(input: CacheControlEndpointKeyInput, errorText: string | undefined): boolean {
    if (!isCacheControlRejectionError(errorText)) return false;
    const key = makeCacheControlEndpointKey(input);
    if (!key) return false;
    if (this.strippedEndpoints.has(key)) return true;
    this.strippedEndpoints.add(key);
    while (this.strippedEndpoints.size > MAX_TRACKED_ENDPOINTS) {
      const oldest = this.strippedEndpoints.values().next().value;
      if (oldest !== undefined) this.strippedEndpoints.delete(oldest);
      else break;
    }
    return true;
  }

  clear(): void {
    this.strippedEndpoints.clear();
  }
}
