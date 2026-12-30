import { createHash } from "node:crypto";
import { basename } from "node:path";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { isCleanBase64 } from "../../guard/context/message-sanitizer.js";
import {
  type ExtractedImage,
  type ExtractedImageOrigin,
  type ImageExtractOptions,
  MAX_EXTRACTED_IMAGES_PER_EXCHANGE,
  MAX_IMAGE_COPY_BYTES,
  detectImageMimeFromBytes,
  inspectLocalImageFile,
  normalizeSupportedImageMime,
  sanitizeImageLabel,
  shortImageMimeLabel,
} from "./image-io.js";

const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
export const IMAGE_TEXT_HINT_RE = /data:image\/|\.(?:png|jpe?g|gif|webp|bmp)(?:[^A-Za-z0-9_]|$)/i;
const DATA_URL_RE = /data:(image\/(?:png|jpe?g|gif|webp|bmp));base64,([A-Za-z0-9+/=]+)/gi;
const REMOTE_URL_RE = /(?:\b(?!file:)[a-z][a-z0-9+.-]*:\/\/|(?<![A-Za-z0-9_:/])\/\/)[^\s`"'<>()[\]{}，。；：！？、（）【】《》]+/gi;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const INLINE_CODE_RE = /`([^`\r\n]+)`/g;
const FILE_URI_RE = /file:\/\/[^\s`"'<>()[\]{}，。；：！？、（）【】《》]+/gi;
const PLAIN_PATH_RE =
  /(?<![A-Za-z0-9_:/])(?:\.{0,2}\/|~\/|[A-Za-z]:[\\/])?[^\s`"'<>()[\]{}，。；：！？、（）【】《》]+\.(?:png|jpe?g|gif|webp|bmp)(?=$|[\s`"'<>()[\]{}.,;:!?，。；：！？、（）【】《》])/gi;

export interface ImageAccumulator {
  readonly items: ExtractedImage[];
  readonly seenPaths: Set<string>;
  readonly seenInline: Set<string>;
  readonly maxImages: number;
  readonly maxBytes: number;
}

function inlineFingerprint(mimeType: string, base64Data: string): string {
  const trimmed = base64Data.replace(/[\r\n]/g, "");
  return `${mimeType}:${createHash("sha256").update(trimmed).digest("hex")}`;
}

function isClosingFence(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const trimmedStart = line.replace(/^ {0,3}/, "");
  if (!trimmedStart.startsWith(fenceChar)) return false;
  let count = 0;
  while (count < trimmedStart.length && trimmedStart[count] === fenceChar) count += 1;
  return count >= fenceLen && trimmedStart.slice(count).trim().length === 0;
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar: "`" | "~" = "`";
  let fenceLen = 3;
  for (const line of lines) {
    if (!inFence) {
      const open = FENCE_OPEN_RE.exec(line);
      if (open && !(open[2]![0] === "`" && (open[3] ?? "").includes("`"))) {
        inFence = true;
        fenceChar = open[2]![0] as "`" | "~";
        fenceLen = open[2]!.length;
        out.push("");
        continue;
      }
      out.push(line);
      continue;
    }
    out.push("");
    if (isClosingFence(line, fenceChar, fenceLen)) inFence = false;
  }
  return out.join("\n");
}

interface MarkdownLinkMatch {
  readonly start: number;
  readonly end: number;
  readonly isImage: boolean;
  readonly alt: string;
  readonly target: string;
}

function parseAngleBracketTarget(text: string, angleStart: number): { target: string; closeIndex: number } | null {
  const closeAngle = text.indexOf(">", angleStart + 1);
  if (closeAngle < 0) return null;
  const rawTarget = text.slice(angleStart + 1, closeAngle).trim();
  const closeParen = text.indexOf(")", closeAngle + 1);
  return rawTarget && closeParen >= 0 ? { target: rawTarget, closeIndex: closeParen } : null;
}

function isLinkTitleStart(text: string, index: number): boolean {
  const rest = text.slice(index).trimStart();
  return rest.startsWith('"') || rest.startsWith("'") || rest.startsWith(")");
}

function skipInlineSpaces(text: string, from: number): number {
  let i = from;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  return i;
}

function isInlineSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function parseBalancedParenTarget(text: string, start: number): { target: string; closeIndex: number } | null {
  let depth = 0;
  let endTarget = -1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) {
        const target = text.slice(start, endTarget >= 0 ? endTarget : i).trim();
        return target ? { target, closeIndex: i } : null;
      }
      depth -= 1;
      continue;
    }
    if (depth === 0 && endTarget < 0 && isInlineSpace(ch) && isLinkTitleStart(text, i)) {
      endTarget = i;
    }
  }
  return null;
}

function parseMarkdownLinkTarget(text: string, parenStart: number): { target: string; closeIndex: number } | null {
  const start = skipInlineSpaces(text, parenStart + 1);
  if (start >= text.length) return null;
  return text[start] === "<" ? parseAngleBracketTarget(text, start) : parseBalancedParenTarget(text, start);
}

function findCloseBracketBeforeParen(text: string, from: number): number {
  let pos = from;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\n" || ch === "\r" || ch === "[") return -1;
    if (ch === "]" && text[pos + 1] === "(") return pos;
    pos += 1;
  }
  return -1;
}

function findMarkdownLinks(text: string): MarkdownLinkMatch[] {
  const matches: MarkdownLinkMatch[] = [];
  let i = 0;
  while (i < text.length) {
    const isImage = text[i] === "!" && text[i + 1] === "[";
    const bracketStart = isImage ? i + 1 : text[i] === "[" ? i : -1;
    if (bracketStart < 0) {
      i += 1;
      continue;
    }
    const closeBracket = findCloseBracketBeforeParen(text, bracketStart + 1);
    if (closeBracket < 0) {
      i += 1;
      continue;
    }
    const alt = text.slice(bracketStart + 1, closeBracket);
    const parsed = parseMarkdownLinkTarget(text, closeBracket + 1);
    if (!parsed) {
      i += 1;
      continue;
    }
    matches.push({ start: i, end: parsed.closeIndex + 1, isImage, alt, target: parsed.target });
    i = parsed.closeIndex + 1;
  }
  return matches;
}

function maskRange(chars: string[], start: number, end: number): void {
  for (let i = start; i < end && i < chars.length; i += 1) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

export function tryAddInlineImage(
  acc: ImageAccumulator,
  args: {
    readonly data: string;
    readonly label: string;
    readonly origin: ExtractedImageOrigin;
    readonly toolName?: string;
    readonly canonicalSourcePath?: string;
  },
): void {
  if (acc.items.length >= acc.maxImages || !isCleanBase64(args.data)) return;
  const cleanB64 = args.data.replace(/[\r\n]/g, "");
  const estimatedBytes = Math.floor((cleanB64.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > acc.maxBytes) return;
  const sniffLen = Math.min(cleanB64.length, 5600);
  const alignedLen = sniffLen - (sniffLen % 4);
  if (alignedLen < 4) return;
  const headBytes = Buffer.from(cleanB64.slice(0, alignedLen), "base64");
  const detectedMime = detectImageMimeFromBytes(headBytes);
  if (!detectedMime) return;
  const fp = inlineFingerprint(detectedMime, cleanB64);
  if (acc.seenInline.has(fp)) return;
  acc.seenInline.add(fp);
  if (args.canonicalSourcePath) acc.seenPaths.add(args.canonicalSourcePath);
  const dims = getImageDimensions(cleanB64, detectedMime);
  acc.items.push({
    index: acc.items.length,
    label: sanitizeImageLabel(args.label, shortImageMimeLabel(detectedMime)),
    origin: args.origin,
    mimeType: detectedMime,
    source: { kind: "inline", data: cleanB64, mimeType: detectedMime },
    ...(args.toolName ? { toolName: args.toolName } : {}),
    ...(dims ? { widthPx: dims.widthPx, heightPx: dims.heightPx } : {}),
  });
}

function tryAddLocalFileImage(
  acc: ImageAccumulator,
  rawRef: string,
  origin: ExtractedImageOrigin,
  options: ImageExtractOptions,
): void {
  if (acc.items.length >= acc.maxImages) return;
  const inspected = inspectLocalImageFile(rawRef, options);
  if (!inspected || acc.seenPaths.has(inspected.canonicalPath)) return;
  acc.seenPaths.add(inspected.canonicalPath);
  acc.items.push({
    index: acc.items.length,
    label: sanitizeImageLabel(basename(inspected.resolvedPath), shortImageMimeLabel(inspected.mimeType)),
    origin,
    mimeType: inspected.mimeType,
    source: {
      kind: "file",
      rawRef,
      resolvedPath: inspected.resolvedPath,
      canonicalPath: inspected.canonicalPath,
      sizeBytes: inspected.sizeBytes,
    },
    ...(inspected.widthPx !== undefined && inspected.heightPx !== undefined
      ? { widthPx: inspected.widthPx, heightPx: inspected.heightPx }
      : {}),
  });
}

function tryAddDataUrl(acc: ImageAccumulator, rawUrl: string, alt: string): boolean {
  const m = /^data:(image\/(?:png|jpe?g|gif|webp|bmp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(rawUrl.trim());
  if (!m?.[1] || !m[2]) return false;
  const mime = normalizeSupportedImageMime(m[1]);
  if (!mime) return false;
  const label = alt.trim() ? alt.trim() : `inline.${shortImageMimeLabel(mime)}`;
  tryAddInlineImage(acc, { data: m[2], label, origin: "data-url" });
  return true;
}

function maskMatches(chars: string[], re: RegExp, onMatch?: (m: RegExpExecArray) => void): void {
  const text = chars.join("");
  re.lastIndex = 0;
  for (const m of text.matchAll(re)) {
    if (m.index === undefined) continue;
    onMatch?.(m);
    maskRange(chars, m.index, m.index + m[0].length);
  }
}

export function appendTextImageRefs(acc: ImageAccumulator, text: string, options: ImageExtractOptions): void {
  if (!text || acc.items.length >= acc.maxImages || !IMAGE_TEXT_HINT_RE.test(text)) return;
  const outsideFences = stripFencedCodeBlocks(text);
  // Split by UTF-16 code units so indices match JS string & RegExp matchAll offsets even with astral emojis.
  const chars = outsideFences.split("");

  for (const link of findMarkdownLinks(outsideFences)) {
    if (acc.items.length >= acc.maxImages) break;
    if (link.isImage) {
      if (!tryAddDataUrl(acc, link.target, link.alt)) tryAddLocalFileImage(acc, link.target, "markdown", options);
      maskRange(chars, link.start, link.end);
    } else if (IMAGE_EXT_RE.test(link.target.replace(/[?#][^/\\]*$/, "")) || /^file:/i.test(link.target)) {
      tryAddLocalFileImage(acc, link.target, "markdown", options);
      maskRange(chars, link.start, link.end);
    }
  }

  maskMatches(chars, DATA_URL_RE, (m) => tryAddDataUrl(acc, m[0], ""));
  maskMatches(chars, INLINE_CODE_RE, (m) => {
    const inner = (m[1] ?? "").trim();
    if (inner && (IMAGE_EXT_RE.test(inner) || /^file:/i.test(inner))) tryAddLocalFileImage(acc, inner, "path", options);
  });
  maskMatches(chars, REMOTE_URL_RE);
  maskMatches(chars, FILE_URI_RE, (m) => {
    const uri = m[0].replace(/[.,;:!?]+$/, "");
    if (IMAGE_EXT_RE.test(uri)) tryAddLocalFileImage(acc, uri, "path", options);
  });
  maskMatches(chars, PLAIN_PATH_RE, (m) => tryAddLocalFileImage(acc, m[0], "path", options));
}

export function extractTextImageReferences(text: string, options: ImageExtractOptions): ExtractedImage[] {
  const acc: ImageAccumulator = {
    items: [],
    seenPaths: new Set(),
    seenInline: new Set(),
    maxImages: options.maxImages ?? MAX_EXTRACTED_IMAGES_PER_EXCHANGE,
    maxBytes: options.maxBytes ?? MAX_IMAGE_COPY_BYTES,
  };
  appendTextImageRefs(acc, text, options);
  return acc.items;
}
