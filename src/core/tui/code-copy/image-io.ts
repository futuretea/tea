import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getImageDimensions } from "@earendil-works/pi-tui";
import type { ProtectedPathRule } from "../../config-schema.js";
import { isCleanBase64 } from "../../guard/context/message-sanitizer.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  canonicalizePathBestEffort,
  findProtectedPathHitForFile,
  formatProtectedPathBlockReason,
  hasDanglingSymlinkInChain,
} from "../../protected-paths.js";

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp";
export type ExtractedImageOrigin = "tool" | "data-url" | "markdown" | "path";

export type ExtractedImageSource =
  | {
      readonly kind: "inline";
      readonly data: string;
      readonly mimeType: SupportedImageMime;
    }
  | {
      readonly kind: "file";
      readonly rawRef: string;
      readonly resolvedPath: string;
      readonly canonicalPath: string;
      readonly sizeBytes?: number;
    };

export interface ExtractedImage {
  readonly index: number;
  readonly label: string;
  readonly origin: ExtractedImageOrigin;
  readonly mimeType: SupportedImageMime;
  readonly source: ExtractedImageSource;
  readonly toolName?: string;
  readonly widthPx?: number;
  readonly heightPx?: number;
}

export interface SessionImageItem extends ExtractedImage {
  readonly messageIndex: number;
  readonly messageId?: string;
  readonly timestamp?: number;
}

export interface ImageBarMeta {
  readonly label: string;
  readonly mimeType: string;
}

export interface ImageExtractOptions {
  readonly cwd: string;
  readonly protectedPaths?: readonly ProtectedPathRule[];
  readonly maxBytes?: number;
  readonly maxImages?: number;
  readonly homeDir?: string;
}

export interface InspectedLocalImage {
  readonly resolvedPath: string;
  readonly canonicalPath: string;
  readonly mimeType: SupportedImageMime;
  readonly sizeBytes: number;
  readonly widthPx?: number;
  readonly heightPx?: number;
}

export type LoadedImagePayload =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly mimeType: SupportedImageMime }
  | { readonly ok: false; readonly error: string };

export const MAX_IMAGE_COPY_BYTES = 20 * 1024 * 1024;
export const MAX_EXTRACTED_IMAGES_PER_EXCHANGE = 20;
const IMAGE_SNIFF_BYTES = 4100;
const MAX_IMAGE_LABEL_LEN = 24;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function startsWithBytes(buf: Uint8Array, sig: readonly number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

function startsWithAscii(buf: Uint8Array, offset: number, text: string): boolean {
  if (buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

export function detectImageMimeFromBytes(bytes: Uint8Array): SupportedImageMime | null {
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return bytes[3] === 0xf7 ? null : "image/jpeg";
  }
  if (startsWithBytes(bytes, PNG_SIG) && bytes.length >= 16 && startsWithAscii(bytes, 12, "IHDR")) {
    return "image/png";
  }
  if (startsWithAscii(bytes, 0, "GIF87a") || startsWithAscii(bytes, 0, "GIF89a")) {
    return "image/gif";
  }
  if (startsWithAscii(bytes, 0, "RIFF") && startsWithAscii(bytes, 8, "WEBP")) {
    return "image/webp";
  }
  if (startsWithAscii(bytes, 0, "BM") && bytes.length >= 26) {
    return "image/bmp";
  }
  return null;
}

export function normalizeSupportedImageMime(raw: unknown): SupportedImageMime | null {
  if (typeof raw !== "string") return null;
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "image/png") return "image/png";
  if (base === "image/jpeg" || base === "image/jpg") return "image/jpeg";
  if (base === "image/gif") return "image/gif";
  if (base === "image/webp") return "image/webp";
  if (base === "image/bmp") return "image/bmp";
  return null;
}

export function shortImageMimeLabel(mime: string): string {
  const norm = normalizeSupportedImageMime(mime);
  if (norm === "image/jpeg") return "jpg";
  if (norm === "image/png") return "png";
  if (norm === "image/gif") return "gif";
  if (norm === "image/webp") return "webp";
  if (norm === "image/bmp") return "bmp";
  return "img";
}

export function sanitizeImageLabel(raw: string, fallback = "img"): string {
  const clean = sanitizeTerminalInlineText(raw);
  if (!clean) return fallback;
  return clean.length > MAX_IMAGE_LABEL_LEN ? `${clean.slice(0, MAX_IMAGE_LABEL_LEN - 1)}…` : clean;
}

function isUncOrProtocolRelative(value: string): boolean {
  return /^[/\\]{2}/.test(value);
}

function resolveLocalFileUri(trimmed: string): string | null {
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host !== "" && host !== "localhost") return null;
    const path = fileURLToPath(parsed);
    return isUncOrProtocolRelative(path) ? null : path;
  } catch {
    return null;
  }
}

function expandHomePath(raw: string, homeDir: string): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/")) return join(homeDir, raw.slice(2));
  if (process.platform === "win32" && raw.startsWith("~\\")) return join(homeDir, raw.slice(2));
  return raw;
}

export function resolveCandidateFilePath(rawRef: string, cwd: string, homeDir: string): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.includes("\0") || isUncOrProtocolRelative(trimmed)) return null;
  if (/^file:/i.test(trimmed)) return resolveLocalFileUri(trimmed);
  if (URI_SCHEME_RE.test(trimmed) && !WINDOWS_DRIVE_RE.test(trimmed)) return null;
  const withoutFragment = trimmed.replace(/[?#][^/\\]*$/, "");
  if (!withoutFragment || isUncOrProtocolRelative(withoutFragment)) return null;
  const expanded = expandHomePath(withoutFragment, homeDir);
  const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  return isUncOrProtocolRelative(resolved) ? null : resolved;
}

function safeCloseFd(fd: number): void {
  try {
    closeSync(fd);
  } catch (err) {
    void err;
  }
}

function openReadOnlyRegularFile(
  canonicalPath: string,
  maxBytes: number,
): { readonly ok: true; readonly fd: number; readonly size: number } | { readonly ok: false; readonly error: string } {
  const safePath = sanitizeTerminalInlineText(canonicalPath);
  const flags =
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  let fd: number;
  try {
    fd = openSync(canonicalPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return {
      ok: false,
      error: code === "ENOENT" ? `Image file is no longer available: ${safePath}` : `Unable to open image file: ${safePath}`,
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      safeCloseFd(fd);
      return { ok: false, error: `Refusing non-regular image file: ${safePath}` };
    }
    if (stat.size <= 0) {
      safeCloseFd(fd);
      return { ok: false, error: `Image file is empty: ${safePath}` };
    }
    if (stat.size > maxBytes) {
      safeCloseFd(fd);
      return { ok: false, error: `Image file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.` };
    }
    return { ok: true, fd, size: stat.size };
  } catch {
    safeCloseFd(fd);
    return { ok: false, error: `Unable to inspect image file: ${safePath}` };
  }
}

function inspectResolvedPath(resolvedPath: string, options: ImageExtractOptions): InspectedLocalImage | null {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_COPY_BYTES;
  if (hasDanglingSymlinkInChain(resolvedPath)) return null;
  const canonicalPath = canonicalizePathBestEffort(resolvedPath);
  const protectedPaths = options.protectedPaths ?? [];
  if (
    protectedPaths.length > 0 &&
    (findProtectedPathHitForFile(resolvedPath, protectedPaths, options.cwd) ||
      findProtectedPathHitForFile(canonicalPath, protectedPaths, options.cwd))
  ) {
    return null;
  }
  const opened = openReadOnlyRegularFile(canonicalPath, maxBytes);
  if (!opened.ok) return null;
  try {
    const toRead = Math.min(opened.size, IMAGE_SNIFF_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(opened.fd, buf, 0, toRead, 0);
    const slice = buf.subarray(0, bytesRead);
    const mimeType = detectImageMimeFromBytes(slice);
    if (!mimeType) return null;
    const dims = getImageDimensions(slice.toString("base64"), mimeType);
    return {
      resolvedPath,
      canonicalPath,
      mimeType,
      sizeBytes: opened.size,
      ...(dims ? { widthPx: dims.widthPx, heightPx: dims.heightPx } : {}),
    };
  } catch {
    return null;
  } finally {
    safeCloseFd(opened.fd);
  }
}

export function inspectLocalImageFile(rawRef: string, options: ImageExtractOptions): InspectedLocalImage | null {
  const homeDir = options.homeDir ?? homedir();
  const resolved = resolveCandidateFilePath(rawRef, options.cwd, homeDir);
  if (!resolved) return null;
  const direct = inspectResolvedPath(resolved, options);
  if (direct) return direct;
  if (rawRef.includes("%")) {
    try {
      const decoded = decodeURIComponent(rawRef);
      if (decoded !== rawRef) {
        const decodedResolved = resolveCandidateFilePath(decoded, options.cwd, homeDir);
        if (decodedResolved) return inspectResolvedPath(decodedResolved, options);
      }
    } catch {
      return null;
    }
  }
  return null;
}

function readAllFdBounded(fd: number, maxBytes: number): Uint8Array | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);
  while (true) {
    const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

function loadInlineImagePayload(data: string, maxBytes: number): LoadedImagePayload {
  if (!isCleanBase64(data)) {
    return { ok: false, error: "Stored image payload is not valid base64." };
  }
  const cleanB64 = data.replace(/[\r\n]/g, "");
  const estimatedBytes = Math.floor((cleanB64.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > maxBytes) {
    return { ok: false, error: `Inline image exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.` };
  }
  const bytes = Buffer.from(cleanB64, "base64");
  const detected = detectImageMimeFromBytes(bytes);
  if (!detected) return { ok: false, error: "Stored image payload is not a supported raster image." };
  return { ok: true, bytes, mimeType: detected };
}

function loadLocalFileImagePayload(
  resolvedPath: string,
  cwd: string | undefined,
  protectedPaths: readonly ProtectedPathRule[],
  maxBytes: number,
): LoadedImagePayload {
  if (hasDanglingSymlinkInChain(resolvedPath)) {
    return { ok: false, error: "Refusing to read image through a dangling symlink." };
  }
  const canonicalPath = canonicalizePathBestEffort(resolvedPath);
  const protectedHit =
    protectedPaths.length > 0
      ? (findProtectedPathHitForFile(resolvedPath, protectedPaths, cwd) ??
        findProtectedPathHitForFile(canonicalPath, protectedPaths, cwd))
      : null;
  if (protectedHit) return { ok: false, error: formatProtectedPathBlockReason(protectedHit) };
  const opened = openReadOnlyRegularFile(canonicalPath, maxBytes);
  if (!opened.ok) return opened;
  try {
    const bytes = readAllFdBounded(opened.fd, maxBytes);
    if (!bytes || bytes.length === 0) {
      return { ok: false, error: `Image file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit or is empty.` };
    }
    const detected = detectImageMimeFromBytes(bytes);
    if (!detected) return { ok: false, error: `File is not a supported raster image: ${sanitizeTerminalInlineText(basename(resolvedPath))}` };
    return { ok: true, bytes, mimeType: detected };
  } catch (err) {
    const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err)) || "Unknown read error.";
    return { ok: false, error: `Failed to read image file: ${msg}` };
  } finally {
    safeCloseFd(opened.fd);
  }
}

export function loadExtractedImagePayload(
  image: ExtractedImage,
  options?: {
    readonly cwd?: string;
    readonly protectedPaths?: readonly ProtectedPathRule[];
    readonly maxBytes?: number;
  },
): LoadedImagePayload {
  const maxBytes = options?.maxBytes ?? MAX_IMAGE_COPY_BYTES;
  if (image.source.kind === "inline") return loadInlineImagePayload(image.source.data, maxBytes);
  return loadLocalFileImagePayload(image.source.resolvedPath, options?.cwd, options?.protectedPaths ?? [], maxBytes);
}
