import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { FmStation } from "./types.js";

export const BUILTIN_FM_STATIONS: readonly FmStation[] = [
  {
    id: "preset:somafm-groovesalad",
    name: "SomaFM Groove Salad",
    url: "https://ice1.somafm.com/groovesalad-128-mp3",
    source: "preset",
    tags: ["ambient", "downtempo", "chill"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Ambient/downtempo beats and chilled grooves",
  },
  {
    id: "preset:somafm-dronezone",
    name: "SomaFM Drone Zone",
    url: "https://ice1.somafm.com/dronezone-128-mp3",
    source: "preset",
    tags: ["ambient", "space", "focus"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Atmospheric textures with minimal beats",
  },
  {
    id: "preset:somafm-lush",
    name: "SomaFM Lush",
    url: "https://ice1.somafm.com/lush-128-mp3",
    source: "preset",
    tags: ["chill", "electronic", "vocals"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Sensuous and mellow electronic & vocals",
  },
  {
    id: "preset:somafm-defcon",
    name: "SomaFM DEF CON Radio",
    url: "https://ice1.somafm.com/defcon-128-mp3",
    source: "preset",
    tags: ["coding", "electronic", "cyber"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Music for hacking and deep coding sessions",
  },
  {
    id: "preset:somafm-fluid",
    name: "SomaFM Fluid",
    url: "https://ice1.somafm.com/fluid-128-mp3",
    source: "preset",
    tags: ["lofi", "instrumental", "hiphop"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Instrumental hip-hop, future soul and lo-fi beats",
  },
  {
    id: "preset:somafm-synphaera",
    name: "SomaFM Synphaera",
    url: "https://ice1.somafm.com/synphaera-128-mp3",
    source: "preset",
    tags: ["ambient", "space", "focus"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Pure instrumental space music for deep focus",
  },
  {
    id: "preset:somafm-spacestation",
    name: "SomaFM Space Station",
    url: "https://ice1.somafm.com/spacestation-128-mp3",
    source: "preset",
    tags: ["ambient", "electro", "space"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Spaced-out ambient and mid-tempo electronica",
  },
  {
    id: "preset:somafm-deepspaceone",
    name: "SomaFM Deep Space One",
    url: "https://ice1.somafm.com/deepspaceone-128-mp3",
    source: "preset",
    tags: ["space", "deep-ambient", "focus"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Deep ambient electronic and experimental space music",
  },
  {
    id: "preset:somafm-sonicuniverse",
    name: "SomaFM Sonic Universe",
    url: "https://ice1.somafm.com/sonicuniverse-128-mp3",
    source: "preset",
    tags: ["jazz", "nu-jazz", "eclectic"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Transcending the world of jazz with eclectic beats",
  },
  {
    id: "preset:somafm-beatblender",
    name: "SomaFM Beat Blender",
    url: "https://ice1.somafm.com/beatblender-128-mp3",
    source: "preset",
    tags: ["deep-house", "downtempo", "chill"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Late night blend of deep-house and downtempo",
  },
  {
    id: "preset:nightride-fm",
    name: "Nightride FM",
    url: "https://stream.nightride.fm/nightride.mp3",
    source: "preset",
    tags: ["synthwave", "retrowave", "coding"],
    country: "US",
    codec: "MP3",
    bitrate: 192,
    description: "Classic synthwave and outrun radio",
  },
  {
    id: "preset:nightride-chillsynth",
    name: "Chillsynth FM",
    url: "https://stream.nightride.fm/chillsynth.mp3",
    source: "preset",
    tags: ["chillsynth", "lofi", "synthwave"],
    country: "US",
    codec: "MP3",
    bitrate: 192,
    description: "Relaxed synthwave and lo-fi ambient",
  },
  {
    id: "preset:radio-paradise-mellow",
    name: "Radio Paradise Mellow Mix",
    url: "https://stream.radioparadise.com/mellow-128",
    source: "preset",
    tags: ["mellow", "chill", "focus"],
    country: "US",
    codec: "AAC",
    bitrate: 128,
    description: "Soft, relaxed acoustic and mellow mix",
  },
  {
    id: "preset:radio-paradise",
    name: "Radio Paradise Main Mix",
    url: "https://stream.radioparadise.com/mp3-128",
    source: "preset",
    tags: ["eclectic", "rock", "indie"],
    country: "US",
    codec: "MP3",
    bitrate: 128,
    description: "Listener-supported eclectic music mix",
  },
  {
    id: "preset:venice-classic",
    name: "Venice Classic Radio",
    url: "https://uk2.streamingpulse.com/ssl/vcr1",
    source: "preset",
    tags: ["classical", "instrumental", "focus"],
    country: "IT",
    codec: "MP3",
    bitrate: 128,
    description: "Non-stop classical music from Venice",
  },
  {
    id: "preset:classic-vinyl-hd",
    name: "Classic Vinyl HD",
    url: "https://icecast.walmradio.com:8443/classic",
    source: "preset",
    tags: ["jazz", "swing", "oldies"],
    country: "US",
    codec: "MP3",
    bitrate: 320,
    description: "High-bitrate classic jazz, swing and easy listening",
  },
];

const MAX_URL_LENGTH = 2048;

export type UrlValidationResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string };

export type FmUrlHostClass = "forbidden_meta" | "local_or_private" | "public";

const FORBIDDEN_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "0.0.0.0",
  "::",
  "0:0:0:0:0:0:0:0",
]);

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return a === 100 && b >= 64 && b <= 127;
}

function classifyIpv4Address(ip: string): FmUrlHostClass | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || (a === 169 && b === 254)) return "forbidden_meta";
  return isPrivateIpv4Octets(a, b) ? "local_or_private" : "public";
}

function classifyIpv6Address(rawIp: string): FmUrlHostClass {
  const ip = rawIp.toLowerCase().split("%")[0] ?? "";
  if (ip === "::" || ip === "0:0:0:0:0:0:0:0" || ip === "fd00:ec2::254") return "forbidden_meta";
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return "forbidden_meta";
  if (ip === "::1" || ip === "0:0:0:0:0:0:0:1") return "local_or_private";
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return "local_or_private";
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    const v4 = classifyIpv4Address(mapped);
    if (v4) return v4;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return classifyIpv4Address(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`) ?? "local_or_private";
    }
  }
  return "public";
}

export function classifyFmHostname(rawHost: string): FmUrlHostClass {
  const host = stripIpv6Brackets(rawHost.trim().toLowerCase()).replace(/\.+$/, "");
  if (!host || FORBIDDEN_HOSTNAMES.has(host)) return "forbidden_meta";
  if (host === "localhost" || host.endsWith(".localhost")) return "local_or_private";
  if (host.includes(":")) return classifyIpv6Address(host);
  return classifyIpv4Address(host) ?? "public";
}

export function classifyFmUrlHost(url: string): FmUrlHostClass {
  try {
    return classifyFmHostname(new URL(url).hostname);
  } catch {
    return "forbidden_meta";
  }
}

export interface ValidateFmStreamUrlOptions {
  readonly allowPrivate?: boolean;
}

function hasControlOrSpaceChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(text);
}

function validateParsedFmUrl(parsed: URL, allowPrivate: boolean): UrlValidationResult {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported URL protocol "${parsed.protocol}". Use http:// or https://.` };
  }
  if (!parsed.hostname) return { ok: false, reason: "Stream URL must include a hostname." };
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Stream URL must not contain embedded credentials." };
  }
  const hostClass = classifyFmHostname(parsed.hostname);
  if (hostClass === "forbidden_meta") {
    return { ok: false, reason: "Stream URL points to a blocked link-local or metadata host." };
  }
  if (!allowPrivate && hostClass !== "public") {
    return { ok: false, reason: "Stream URL points to a local or private network host." };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Validates and normalizes an FM radio stream URL.
 * Only allows http:// and https:// URLs without control chars or embedded credentials.
 * Always blocks link-local/cloud-metadata/unspecified hosts; blocks loopback/RFC1918
 * when `allowPrivate` is false.
 */
export function validateFmStreamUrl(raw: string, options: ValidateFmStreamUrlOptions = {}): UrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "Stream URL cannot be empty." };
  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, reason: `Stream URL exceeds ${MAX_URL_LENGTH} characters.` };
  }
  if (hasControlOrSpaceChars(trimmed)) {
    return { ok: false, reason: "Stream URL contains whitespace or control characters." };
  }
  try {
    return validateParsedFmUrl(new URL(trimmed), options.allowPrivate !== false);
  } catch {
    return { ok: false, reason: "Invalid URL format. Expected http:// or https:// stream URL." };
  }
}

export function isLikelyHlsUrl(url: string, contentType?: string): boolean {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("application/vnd.apple.mpegurl")) return true;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith(".m3u8");
  } catch {
    return false;
  }
}

export function isLikelyPlaylistContent(url: string, contentType?: string): boolean {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("scpls") || ct.includes("mpegurl") || ct.includes("pls+xml")) return true;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith(".pls") || pathname.endsWith(".m3u");
  } catch {
    return false;
  }
}

export interface ParsedPlaylistResult {
  readonly isHlsManifest: boolean;
  readonly urls: readonly string[];
}

function resolvePlaylistEntry(rawEntry: string, baseUrl: string, allowPrivate: boolean): string | null {
  const candidate = rawEntry.trim();
  if (!candidate) return null;
  try {
    const resolved = new URL(candidate, baseUrl).toString();
    const check = validateFmStreamUrl(resolved, { allowPrivate });
    return check.ok ? check.url : null;
  } catch {
    return null;
  }
}

const PLS_KEY_VALUE_RE = /^[A-Za-z][A-Za-z0-9]*\s*=/;

/**
 * Parses `.pls` or `.m3u` playlist text into validated HTTP(S) stream URLs.
 * Detects HLS manifests (`#EXT-X-`) so callers leave HLS intact for direct playback.
 */
export function parsePlaylistUrls(
  text: string,
  baseUrl: string,
  options: ValidateFmStreamUrlOptions = {},
): ParsedPlaylistResult {
  const allowPrivate = options.allowPrivate ?? true;
  const lines = text.split(/\r?\n/);
  const urls: string[] = [];
  const seen = new Set<string>();
  let isHlsManifest = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-")) {
      isHlsManifest = true;
      break;
    }
    if (line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) continue;
    const plsMatch = /^File\d+\s*=\s*(.+)$/i.exec(line);
    const rawCandidate = plsMatch ? plsMatch[1] : PLS_KEY_VALUE_RE.test(line) ? "" : line;
    if (!rawCandidate) continue;
    const resolved = resolvePlaylistEntry(rawCandidate, baseUrl, allowPrivate);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      urls.push(resolved);
    }
  }

  return { isHlsManifest, urls };
}

export function deriveStationNameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const pathPart = parsed.pathname.replace(/\/+$/, "").split("/").filter(Boolean).pop() ?? "";
    const cleanPath = pathPart.replace(/\.(mp3|aac|ogg|opus|flac|m3u8?|pls)$/i, "");
    const raw = cleanPath ? `${parsed.hostname} / ${cleanPath}` : parsed.hostname;
    return sanitizeTerminalInlineText(raw) || "Custom Radio";
  } catch {
    return "Custom Radio";
  }
}

const CONTENT_TYPE_EXTENSIONS: ReadonlyArray<readonly [string, string]> = [
  ["aac", "aac"],
  ["mp4", "aac"],
  ["ogg", "ogg"],
  ["opus", "ogg"],
  ["flac", "flac"],
  ["mpeg", "mp3"],
  ["mp3", "mp3"],
];

const PATH_SUFFIX_EXTENSIONS: ReadonlyArray<readonly [string, string]> = [
  [".aac", "aac"],
  [".aacp", "aac"],
  [".ogg", "ogg"],
  [".opus", "ogg"],
  [".flac", "flac"],
];

function inferExtensionFromUrlPath(fallbackUrl: string | undefined): string | null {
  if (!fallbackUrl) return null;
  let pathname: string;
  try {
    pathname = new URL(fallbackUrl).pathname.toLowerCase();
  } catch {
    return null;
  }
  const hit = PATH_SUFFIX_EXTENSIONS.find(([suffix]) => pathname.endsWith(suffix));
  return hit ? hit[1] : null;
}

export function inferAudioExtensionFromContentType(contentType?: string, fallbackUrl?: string): string {
  const ct = (contentType ?? "").toLowerCase();
  const ctHit = CONTENT_TYPE_EXTENSIONS.find(([token]) => ct.includes(token));
  if (ctHit) return ctHit[1];
  return inferExtensionFromUrlPath(fallbackUrl) ?? "mp3";
}
