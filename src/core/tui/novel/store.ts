import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { updateJsonObjectFileLocked, validateRegularFileNoSymlink } from "../../fs-atomic.js";
import { hasUnsafeTerminalChars, sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

const NOVEL_STATE_FILENAME = "novel-state.json";
const MAX_BOOKSHELF_ENTRIES = 20;

export interface NovelShelfEntry {
  readonly path: string;
  readonly title: string;
  readonly chapterIndex: number;
  readonly chapterTitle: string;
  readonly lineOffset: number;
  readonly totalChapters: number;
  readonly percent: number;
  readonly updatedAt: string;
}

export function resolveNovelStatePath(teaHome: string): string {
  return join(teaHome, NOVEL_STATE_FILENAME);
}

export function resolveUserNovelPath(rawInput: string, cwd: string, homeDir = homedir()): string {
  const trimmed = rawInput.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (!unquoted) return "";
  if (unquoted === "~") return homeDir;
  if (unquoted.startsWith("~/") || unquoted.startsWith("~\\")) {
    return resolve(homeDir, unquoted.slice(2));
  }
  return isAbsolute(unquoted) ? resolve(unquoted) : resolve(cwd, unquoted);
}

function readClampedInt(raw: unknown, min: number, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function readCleanText(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = sanitizeTerminalInlineText(raw);
  return cleaned || fallback;
}

function parseShelfEntry(raw: unknown): NovelShelfEntry | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.path !== "string" || !rec.path.trim() || hasUnsafeTerminalChars(rec.path)) return null;
  return {
    path: rec.path,
    title: readCleanText(rec.title, "Untitled"),
    chapterIndex: readClampedInt(rec.chapterIndex, 0, 0),
    chapterTitle: readCleanText(rec.chapterTitle, ""),
    lineOffset: readClampedInt(rec.lineOffset, 0, 0),
    totalChapters: readClampedInt(rec.totalChapters, 1, 1),
    percent: readClampedInt(rec.percent, 0, 0, 100),
    updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
  };
}

function extractBooksFromRecord(data: Record<string, unknown>): NovelShelfEntry[] {
  const rawBooks = data.books;
  if (!Array.isArray(rawBooks)) return [];
  const entries: NovelShelfEntry[] = [];
  const seen = new Set<string>();
  for (const item of rawBooks) {
    const parsed = parseShelfEntry(item);
    if (!parsed || seen.has(parsed.path)) continue;
    seen.add(parsed.path);
    entries.push(parsed);
    if (entries.length >= MAX_BOOKSHELF_ENTRIES) break;
  }
  return entries;
}

export function readNovelShelf(teaHome: string): NovelShelfEntry[] {
  const filePath = resolveNovelStatePath(teaHome);
  if (!existsSync(filePath) || !validateRegularFileNoSymlink(filePath).ok) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    return extractBooksFromRecord(parsed as Record<string, unknown>);
  } catch {
    return [];
  }
}

export async function saveNovelProgress(teaHome: string, entry: NovelShelfEntry): Promise<NovelShelfEntry[]> {
  const filePath = resolveNovelStatePath(teaHome);
  const res = await updateJsonObjectFileLocked<NovelShelfEntry[]>({
    filePath,
    mutate(current) {
      const existing = extractBooksFromRecord(current).filter((item) => item.path !== entry.path);
      const nextBooks = [entry, ...existing].slice(0, MAX_BOOKSHELF_ENTRIES);
      return {
        next: { ...current, books: nextBooks },
        result: nextBooks,
      };
    },
  });
  return res.ok ? res.result : [entry];
}

export async function removeNovelShelfEntry(teaHome: string, targetPath: string): Promise<NovelShelfEntry[]> {
  const filePath = resolveNovelStatePath(teaHome);
  const res = await updateJsonObjectFileLocked<NovelShelfEntry[]>({
    filePath,
    mutate(current) {
      const existing = extractBooksFromRecord(current);
      const nextBooks = existing.filter((item) => item.path !== targetPath);
      if (nextBooks.length === existing.length) return { result: existing };
      return {
        next: { ...current, books: nextBooks },
        result: nextBooks,
      };
    },
  });
  return res.ok ? res.result : [];
}
