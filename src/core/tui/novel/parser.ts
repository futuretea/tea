import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename, extname } from "node:path";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import { measureVisibleWidth } from "../tui-primitives.js";

export const MAX_NOVEL_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB
const FALLBACK_SECTION_LINES = 120;
const MAX_CHAPTER_TITLE_CHARS = 80;

export type NovelEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

export interface NovelChapter {
  readonly index: number;
  readonly title: string;
  readonly startLine: number;
  readonly endLine: number; // exclusive
}

export interface ParsedNovel {
  readonly filePath: string;
  readonly title: string;
  readonly encoding: NovelEncoding;
  readonly lines: readonly string[];
  readonly chapters: readonly NovelChapter[];
  readonly generatedToc: boolean;
}

export type LoadNovelResult =
  | { readonly ok: true; readonly novel: ParsedNovel }
  | { readonly ok: false; readonly error: string };

const CHAPTER_HEADING_PATTERNS: readonly RegExp[] = [
  /^[ \t\u3000]*第[零一二三四五六七八九十百千万〇两\d]+[章节回卷集部篇话](?:[ \t\u3000:：、.\-—].*)?$/,
  /^[ \t\u3000]*(?:序章|序言|楔子|引子|前言|尾声|终章|后记|大结局|番外(?:[ \t\u3000]*[\d一二三四五六七八九十]+)?)(?:[ \t\u3000:：、.\-—].*)?$/,
  /^[ \t\u3000]*(?:Chapter|CHAPTER|Part|PART|Prologue|PROLOGUE|Epilogue|EPILOGUE)\b(?:[ \t]*[0-9IVXLCDM]+)?(?:[ \t:.\-—].*)?$/,
  /^[ \t\u3000]*卷[零一二三四五六七八九十百千万〇两\d]+(?:[ \t\u3000:：、.\-—].*)?$/,
];

export function isNovelChapterHeading(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CHAPTER_TITLE_CHARS) return false;
  return CHAPTER_HEADING_PATTERNS.some((re) => re.test(trimmed));
}

function hasLikelyBinaryNul(buf: Uint8Array): boolean {
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function decodeNovelBuffer(buf: Uint8Array): { readonly text: string; readonly encoding: NovelEncoding } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(3)), encoding: "utf-8" };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le", { fatal: false }).decode(buf.subarray(2)), encoding: "utf-16le" };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder("utf-16be", { fatal: false }).decode(buf.subarray(2)), encoding: "utf-16be" };
  }
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { text: utf8, encoding: "utf-8" };
  } catch {
    const gb = new TextDecoder("gb18030", { fatal: false }).decode(buf);
    return { text: gb, encoding: "gb18030" };
  }
}

function deriveBookTitle(filePath: string): string {
  const base = basename(filePath);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return sanitizeTerminalInlineText(stem) || "Untitled";
}

function buildFallbackChapters(lines: readonly string[]): NovelChapter[] {
  if (lines.length === 0) {
    return [{ index: 0, title: "正文", startLine: 0, endLine: 0 }];
  }
  const chapters: NovelChapter[] = [];
  let start = 0;
  let sectionNo = 1;
  while (start < lines.length) {
    const end = Math.min(lines.length, start + FALLBACK_SECTION_LINES);
    chapters.push({
      index: chapters.length,
      title: `第 ${sectionNo} 节 (L${start + 1}–${end})`,
      startLine: start,
      endLine: end,
    });
    start = end;
    sectionNo += 1;
  }
  return chapters;
}

export function parseNovelText(
  rawText: string,
  filePath: string,
  encoding: NovelEncoding = "utf-8",
): ParsedNovel {
  const sanitized = sanitizeTerminalMultilineText(rawText, { tabReplacement: "  " });
  const lines = sanitized.split("\n");
  const title = deriveBookTitle(filePath);

  const headingIndices: Array<{ readonly lineIndex: number; readonly title: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (isNovelChapterHeading(line)) {
      headingIndices.push({ lineIndex: i, title: sanitizeTerminalInlineText(line) });
    }
  }

  if (headingIndices.length === 0) {
    return {
      filePath,
      title,
      encoding,
      lines,
      chapters: buildFallbackChapters(lines),
      generatedToc: true,
    };
  }

  const chapters: NovelChapter[] = [];
  const firstHeadingLine = headingIndices[0]!.lineIndex;
  const hasPrefaceContent = lines.slice(0, firstHeadingLine).some((l) => l.trim().length > 0);
  if (hasPrefaceContent) {
    chapters.push({
      index: 0,
      title: "序 / 卷首",
      startLine: 0,
      endLine: firstHeadingLine,
    });
  }

  for (let i = 0; i < headingIndices.length; i += 1) {
    const cur = headingIndices[i]!;
    const nextStart = i + 1 < headingIndices.length ? headingIndices[i + 1]!.lineIndex : lines.length;
    chapters.push({
      index: chapters.length,
      title: cur.title,
      startLine: cur.lineIndex,
      endLine: nextStart,
    });
  }

  return {
    filePath,
    title,
    encoding,
    lines,
    chapters,
    generatedToc: false,
  };
}

const NOVEL_READ_CHUNK_BYTES = 64 * 1024;

function readBoundedRegularFile(
  filePath: string,
  safePath: string,
): { readonly ok: true; readonly buf: Buffer } | { readonly ok: false; readonly error: string } {
  const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
  const fd = openSync(filePath, constants.O_RDONLY | nonBlock);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, error: `Not a regular file: ${safePath}` };
    }
    if (st.size > MAX_NOVEL_FILE_BYTES) {
      const mb = (st.size / (1024 * 1024)).toFixed(1);
      return { ok: false, error: `File too large (${mb} MiB; max 32 MiB): ${safePath}` };
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const scratch = Buffer.allocUnsafe(NOVEL_READ_CHUNK_BYTES);
    while (true) {
      const bytesRead = readSync(fd, scratch, 0, scratch.length, null);
      if (bytesRead <= 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_NOVEL_FILE_BYTES) {
        const mb = (totalBytes / (1024 * 1024)).toFixed(1);
        return { ok: false, error: `File too large (${mb} MiB; max 32 MiB): ${safePath}` };
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return { ok: true, buf: Buffer.concat(chunks, totalBytes) };
  } finally {
    try {
      closeSync(fd);
    } catch (err) {
      void err;
    }
  }
}

export function loadNovelFile(filePath: string): LoadNovelResult {
  const safePath = sanitizeTerminalInlineText(filePath);
  try {
    const readRes = readBoundedRegularFile(filePath, safePath);
    if (!readRes.ok) return readRes;
    const { buf } = readRes;
    const hasUtf16Bom =
      buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
    if (!hasUtf16Bom && hasLikelyBinaryNul(buf)) {
      return { ok: false, error: `File appears to be binary, not plain text: ${safePath}` };
    }
    const { text, encoding } = decodeNovelBuffer(buf);
    return { ok: true, novel: parseNovelText(text, filePath, encoding) };
  } catch (err) {
    const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err));
    return { ok: false, error: `Failed to open ${safePath}: ${msg}` };
  }
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function wrapNovelLine(line: string, maxWidth: number): string[] {
  const safeWidth = Math.max(4, Math.floor(maxWidth));
  if (line.length === 0) return [""];
  if (measureVisibleWidth(line) <= safeWidth) return [line];

  const out: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (const { segment } of GRAPHEME_SEGMENTER.segment(line)) {
    const segWidth = measureVisibleWidth(segment);
    if (currentWidth + segWidth > safeWidth && current.length > 0) {
      out.push(current);
      current = segment;
      currentWidth = segWidth;
    } else {
      current += segment;
      currentWidth += segWidth;
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

export function wrapChapterLines(novel: ParsedNovel, chapterIndex: number, maxWidth: number): string[] {
  const chapter = novel.chapters[chapterIndex];
  if (!chapter) return [];
  const wrapped: string[] = [];
  for (let i = chapter.startLine; i < chapter.endLine; i += 1) {
    const raw = novel.lines[i] ?? "";
    const parts = wrapNovelLine(raw, maxWidth);
    for (const part of parts) wrapped.push(part);
  }
  return wrapped.length > 0 ? wrapped : [""];
}
