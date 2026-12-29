import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { updateJsonObjectFileLocked, validateRegularFileNoSymlink } from "../../fs-atomic.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { validateFmStreamUrl } from "./catalog.js";
import type { FmStation, FmStationSource, FmStoreState } from "./types.js";

const FM_STATE_FILENAME = "fm-state.json";
const MAX_FAVORITE_STATIONS = 100;
const MAX_CUSTOM_STATIONS = 50;
export const DEFAULT_FM_VOLUME = 70;

export function resolveFmStatePath(teaHome: string): string {
  return join(teaHome, FM_STATE_FILENAME);
}

export function clampFmVolume(raw: unknown, fallback = DEFAULT_FM_VOLUME): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function cleanOptionalText(raw: unknown, maxLen = 80): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeTerminalInlineText(raw);
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function cleanTags(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tags: string[] = [];
  for (const item of raw) {
    const clean = cleanOptionalText(item, 24);
    if (clean && !tags.includes(clean)) tags.push(clean);
    if (tags.length >= 6) break;
  }
  return tags.length > 0 ? tags : undefined;
}

function parseSource(raw: unknown, fallback: FmStationSource): FmStationSource {
  return raw === "preset" || raw === "custom" || raw === "search" ? raw : fallback;
}

function parseStoredStation(raw: unknown, defaultSource: FmStationSource): FmStation | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.url !== "string") return null;
  const urlCheck = validateFmStreamUrl(rec.url);
  if (!urlCheck.ok) return null;
  const id = cleanOptionalText(rec.id, 128);
  const name = cleanOptionalText(rec.name, 96);
  if (!id || !name) return null;
  const bitrate =
    typeof rec.bitrate === "number" && Number.isFinite(rec.bitrate) && rec.bitrate > 0
      ? Math.min(4096, Math.floor(rec.bitrate))
      : undefined;
  return {
    id,
    name,
    url: urlCheck.url,
    source: parseSource(rec.source, defaultSource),
    tags: cleanTags(rec.tags),
    country: cleanOptionalText(rec.country, 16),
    codec: cleanOptionalText(rec.codec, 16),
    bitrate,
    description: cleanOptionalText(rec.description, 160),
  };
}

function extractStationList(raw: unknown, defaultSource: FmStationSource, limit: number): FmStation[] {
  if (!Array.isArray(raw)) return [];
  const out: FmStation[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseStoredStation(item, defaultSource);
    if (!parsed || seen.has(parsed.id) || seen.has(parsed.url)) continue;
    seen.add(parsed.id);
    seen.add(parsed.url);
    out.push(parsed);
    if (out.length >= limit) break;
  }
  return out;
}

function extractStoreState(data: Record<string, unknown>): FmStoreState {
  return {
    volume: clampFmVolume(data.volume, DEFAULT_FM_VOLUME),
    muted: data.muted === true,
    lastStationId: cleanOptionalText(data.lastStationId, 128) ?? null,
    favorites: extractStationList(data.favorites, "search", MAX_FAVORITE_STATIONS),
    customStations: extractStationList(data.customStations, "custom", MAX_CUSTOM_STATIONS),
  };
}

export function createDefaultFmStoreState(): FmStoreState {
  return {
    volume: DEFAULT_FM_VOLUME,
    muted: false,
    lastStationId: null,
    favorites: [],
    customStations: [],
  };
}

export function readFmStoreState(teaHome: string): FmStoreState {
  const filePath = resolveFmStatePath(teaHome);
  if (!existsSync(filePath) || !validateRegularFileNoSymlink(filePath).ok) {
    return createDefaultFmStoreState();
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return createDefaultFmStoreState();
    }
    return extractStoreState(parsed as Record<string, unknown>);
  } catch {
    return createDefaultFmStoreState();
  }
}

async function mutateFmStore(
  teaHome: string,
  updater: (state: FmStoreState) => FmStoreState,
): Promise<FmStoreState> {
  const filePath = resolveFmStatePath(teaHome);
  const res = await updateJsonObjectFileLocked<FmStoreState>({
    filePath,
    mutate(current) {
      const prev = extractStoreState(current);
      const next = updater(prev);
      return {
        next: {
          ...current,
          volume: next.volume,
          muted: next.muted,
          lastStationId: next.lastStationId,
          favorites: next.favorites,
          customStations: next.customStations,
        },
        result: next,
      };
    },
  });
  return res.ok ? res.result : readFmStoreState(teaHome);
}

export function saveFmAudioSettings(teaHome: string, volume: number, muted: boolean): Promise<FmStoreState> {
  const clamped = clampFmVolume(volume);
  return mutateFmStore(teaHome, (state) => ({ ...state, volume: clamped, muted }));
}

export function saveFmLastStationId(teaHome: string, stationId: string | null): Promise<FmStoreState> {
  const cleanId = stationId ? cleanOptionalText(stationId, 128) ?? null : null;
  return mutateFmStore(teaHome, (state) => ({ ...state, lastStationId: cleanId }));
}

export function toggleFmFavoriteStation(teaHome: string, station: FmStation): Promise<FmStoreState> {
  return mutateFmStore(teaHome, (state) => {
    const exists = state.favorites.some((item) => item.id === station.id || item.url === station.url);
    const favorites = exists
      ? state.favorites.filter((item) => item.id !== station.id && item.url !== station.url)
      : [station, ...state.favorites].slice(0, MAX_FAVORITE_STATIONS);
    return { ...state, favorites };
  });
}

export function addFmCustomStationToStore(teaHome: string, station: FmStation): Promise<FmStoreState> {
  return mutateFmStore(teaHome, (state) => {
    const filtered = state.customStations.filter((item) => item.id !== station.id && item.url !== station.url);
    const customStations = [{ ...station, source: "custom" as const }, ...filtered].slice(0, MAX_CUSTOM_STATIONS);
    return { ...state, customStations };
  });
}

export function removeFmCustomStationFromStore(teaHome: string, stationIdOrUrl: string): Promise<FmStoreState> {
  return mutateFmStore(teaHome, (state) => {
    const customStations = state.customStations.filter(
      (item) => item.id !== stationIdOrUrl && item.url !== stationIdOrUrl,
    );
    const favorites = state.favorites.filter((item) => item.id !== stationIdOrUrl && item.url !== stationIdOrUrl);
    return { ...state, customStations, favorites };
  });
}
