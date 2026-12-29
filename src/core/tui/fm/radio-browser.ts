import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { validateFmStreamUrl } from "./catalog.js";
import type { FmStation } from "./types.js";

const RADIO_BROWSER_MIRRORS: readonly string[] = [
  "https://de1.api.radio-browser.info",
  "https://fi1.api.radio-browser.info",
  "https://at1.api.radio-browser.info",
];

const DEFAULT_TIMEOUT_MS = 6000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_LIMIT = 25;

export interface RadioBrowserSearchOptions {
  readonly limit?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly mirrors?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}

export interface RadioBrowserSearchResult {
  readonly ok: boolean;
  readonly stations: readonly FmStation[];
  readonly error?: string;
  readonly offline?: boolean;
}

interface RawRadioBrowserStation {
  readonly stationuuid?: unknown;
  readonly name?: unknown;
  readonly url_resolved?: unknown;
  readonly url?: unknown;
  readonly tags?: unknown;
  readonly countrycode?: unknown;
  readonly codec?: unknown;
  readonly bitrate?: unknown;
  readonly votes?: unknown;
  readonly clickcount?: unknown;
  readonly lastcheckok?: unknown;
}

export function isOfflineEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PI_OFFLINE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function parseRadioBrowserTags(raw: unknown): readonly string[] | undefined {
  if (typeof raw !== "string") return undefined;
  const tags: string[] = [];
  for (const part of raw.split(",")) {
    const clean = sanitizeTerminalInlineText(part).toLowerCase();
    if (clean && clean.length <= 24 && !tags.includes(clean)) tags.push(clean);
    if (tags.length >= 4) break;
  }
  return tags.length > 0 ? tags : undefined;
}

function cleanUpperField(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeTerminalInlineText(raw).toUpperCase().slice(0, maxLen);
  return cleaned || undefined;
}

function parseBitrate(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.min(4096, Math.floor(raw))
    : undefined;
}

function pickValidatedUrl(item: RawRadioBrowserStation): string | null {
  const candidates = [item.url_resolved, item.url];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const check = validateFmStreamUrl(candidate, { allowPrivate: false });
    if (check.ok) return check.url;
  }
  return null;
}

function normalizeRadioBrowserItem(raw: unknown): FmStation | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const item = raw as RawRadioBrowserStation;
  if (item.lastcheckok === 0) return null;
  const url = pickValidatedUrl(item);
  if (!url) return null;
  const rawName = typeof item.name === "string" ? sanitizeTerminalInlineText(item.name) : "";
  if (!rawName) return null;
  const uuid = typeof item.stationuuid === "string" ? sanitizeTerminalInlineText(item.stationuuid) : "";

  return {
    id: uuid ? `rb:${uuid}` : `rb:${url}`,
    name: rawName.slice(0, 96),
    url,
    source: "search",
    tags: parseRadioBrowserTags(item.tags),
    country: cleanUpperField(item.countrycode, 6),
    codec: cleanUpperField(item.codec, 12),
    bitrate: parseBitrate(item.bitrate),
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += Math.min(value.byteLength, remaining);
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchMirrorJson(
  url: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "futuretea-tea-fm/1.0",
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await readBoundedText(res, MAX_RESPONSE_BYTES);
    return JSON.parse(body) as unknown;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

function buildSearchEndpointPath(query: string, limit: number): string {
  const trimmed = query.trim();
  const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  if (!trimmed) {
    return `/json/stations/topclick/${clampedLimit}?hidebroken=true`;
  }
  const params = new URLSearchParams({
    name: trimmed,
    limit: String(clampedLimit),
    order: "clickcount",
    reverse: "true",
    hidebroken: "true",
  });
  return `/json/stations/search?${params.toString()}`;
}

function buildTagEndpointPath(tag: string, limit: number): string {
  const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const params = new URLSearchParams({
    tag: tag.trim(),
    limit: String(clampedLimit),
    order: "clickcount",
    reverse: "true",
    hidebroken: "true",
  });
  return `/json/stations/search?${params.toString()}`;
}

function deduplicateStations(rawItems: readonly unknown[], limit: number): FmStation[] {
  const stations: FmStation[] = [];
  const seenUrls = new Set<string>();
  for (const item of rawItems) {
    const parsed = normalizeRadioBrowserItem(item);
    if (!parsed || seenUrls.has(parsed.url)) continue;
    seenUrls.add(parsed.url);
    stations.push(parsed);
    if (stations.length >= limit) break;
  }
  return stations;
}

function resolveSearchEndpointPath(query: string, limit: number): string {
  const trimmed = query.trim();
  return trimmed.startsWith("#") && trimmed.length > 1
    ? buildTagEndpointPath(trimmed.slice(1), limit)
    : buildSearchEndpointPath(trimmed, limit);
}

/**
 * Searches public Radio Browser directory mirrors (or fetches top popular stations when query is empty).
 * Prefixing query with `#` searches by tag (e.g. `#lofi`, `#jazz`, `#classical`).
 */
export async function searchRadioBrowserStations(
  query: string,
  options: RadioBrowserSearchOptions = {},
): Promise<RadioBrowserSearchResult> {
  if (isOfflineEnv(options.env)) {
    return { ok: false, stations: [], offline: true, error: "Offline mode (PI_OFFLINE) — directory search disabled." };
  }
  if (options.signal?.aborted) {
    return { ok: false, stations: [], error: "Search cancelled." };
  }

  const limit = options.limit ?? DEFAULT_LIMIT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const mirrors = options.mirrors ?? RADIO_BROWSER_MIRRORS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const path = resolveSearchEndpointPath(query, limit);

  let lastError = "Radio directory unavailable.";
  for (const base of mirrors) {
    if (options.signal?.aborted) return { ok: false, stations: [], error: "Search cancelled." };
    try {
      const data = await fetchMirrorJson(`${base}${path}`, timeoutMs, options.signal, fetchImpl);
      if (Array.isArray(data)) return { ok: true, stations: deduplicateStations(data, limit) };
      lastError = "Unexpected directory response format.";
    } catch (err) {
      if (options.signal?.aborted) return { ok: false, stations: [], error: "Search cancelled." };
      lastError = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || lastError;
    }
  }
  return { ok: false, stations: [], error: `Radio directory search failed: ${lastError}` };
}
