import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileExclusive } from "../fs-atomic.js";

export interface HeadTailTruncationOptions {
  maxChars: number;
  headRatio?: number;
  spillPrefix?: string;
  spillDir?: string;
}

export interface HeadTailTruncationResult {
  text: string;
  truncated: boolean;
  originalChars: number;
  omittedChars: number;
  fullOutputPath?: string;
}

const MAX_TRACKED_SPILL_DIRS = 32;
const trackedSpillDirs: string[] = [];

function adjustHighSurrogateEnd(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return idx;
  const code = text.charCodeAt(idx - 1);
  return code >= 0xd800 && code <= 0xdbff ? idx - 1 : idx;
}

function adjustLowSurrogateStart(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return idx;
  const code = text.charCodeAt(idx);
  return code >= 0xdc00 && code <= 0xdfff ? idx + 1 : idx;
}

function sliceHeadSafe(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let cut = text.slice(0, adjustHighSurrogateEnd(text, limit));
  const lastNl = cut.lastIndexOf("\n");
  if (lastNl >= Math.floor(cut.length * 0.6)) cut = cut.slice(0, lastNl);
  return cut.trimEnd();
}

function sliceTailSafe(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const start = adjustLowSurrogateStart(text, text.length - limit);
  let cut = text.slice(start);
  const firstNl = cut.indexOf("\n");
  if (firstNl >= 0 && firstNl <= Math.floor(cut.length * 0.4)) cut = cut.slice(firstNl + 1);
  return cut.trimStart();
}

function spillFullOutputBestEffort(text: string, prefix: string, baseDir?: string): string | undefined {
  try {
    const dir = mkdtempSync(join(baseDir ?? tmpdir(), `${prefix}-`));
    const filePath = join(dir, "output.log");
    writeFileExclusive(filePath, text, 0o600);
    trackedSpillDirs.push(dir);
    while (trackedSpillDirs.length > MAX_TRACKED_SPILL_DIRS) {
      const oldest = trackedSpillDirs.shift();
      if (oldest) rmSync(oldest, { recursive: true, force: true });
    }
    return filePath;
  } catch {
    return undefined;
  }
}

export function cleanupSpilledOutputs(): void {
  while (trackedSpillDirs.length > 0) {
    const dir = trackedSpillDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  }
}

/**
 * Truncates long output keeping both head and tail (default 45% head / 55% tail)
 * along safe UTF-16 surrogate and line boundaries so trailing failure summaries stay visible.
 */
export function truncateHeadTail(text: string, options: HeadTailTruncationOptions): HeadTailTruncationResult {
  const trimmed = text.trim();
  const originalChars = trimmed.length;
  const maxChars = Math.max(80, Math.floor(options.maxChars));
  if (originalChars <= maxChars) {
    return { text: trimmed, truncated: false, originalChars, omittedChars: 0 };
  }

  const ratio = options.headRatio !== undefined && options.headRatio > 0 && options.headRatio < 1 ? options.headRatio : 0.45;
  const fullOutputPath = options.spillPrefix
    ? spillFullOutputBestEffort(trimmed, options.spillPrefix, options.spillDir)
    : undefined;
  const markerHint = fullOutputPath ? ` — full output saved to ${fullOutputPath}` : "";
  const usable = Math.max(40, maxChars - (64 + markerHint.length));
  const headBudget = Math.max(20, Math.floor(usable * ratio));
  const tailBudget = Math.max(20, usable - headBudget);

  const head = sliceHeadSafe(trimmed, headBudget);
  const tail = sliceTailSafe(trimmed, tailBudget);
  const omittedChars = Math.max(0, originalChars - (head.length + tail.length));
  const marker = `...[${omittedChars} chars omitted${markerHint}]...`;

  return {
    text: `${head}\n${marker}\n${tail}`,
    truncated: true,
    originalChars,
    omittedChars,
    ...(fullOutputPath ? { fullOutputPath } : {}),
  };
}
