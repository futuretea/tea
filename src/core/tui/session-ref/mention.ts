import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { SessionCatalogEntry } from "./types.js";

const PRE_MENTION_CHAR_RE = /[A-Za-z0-9._~:/\\\-?&=+#%]/;
const AUTOCOMPLETE_HASH_RE = /(?:^|[\s([{\u3000，。；：、！？（【「《])(#([^\s#]*))$/;
const INLINE_REF_TOKEN_RE = /#ref:([^\s#`"'<>()[\]{},，。;；!！?？、)）\]】]+)/gi;
const SLUG_FORBIDDEN_RE = /[#:`"'<>()[\]{}\\/|,;!?，。；：！？、（）【】「」《》]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?，。；：！？)）\]】、"'`]+$/;
const VALID_ID_QUERY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
const MAX_SLUG_CHARS = 18;
const MAX_WORKTREE_DIRS = 32;
const MAX_GIT_POINTER_BYTES = 4096;

export interface SessionRefAutocompleteHit {
  readonly prefix: string;
  readonly start: number;
  readonly needle: string;
}

export interface SessionRefMention {
  readonly raw: string;
  readonly idQuery: string;
  readonly start: number;
  readonly end: number;
}

export function extractSessionRefAutocompletePrefix(
  line: string,
  cursorCol: number,
): SessionRefAutocompleteHit | null {
  const before = line.slice(0, Math.max(0, cursorCol));
  const match = AUTOCOMPLETE_HASH_RE.exec(before);
  if (!match?.[1]) return null;
  const prefix = match[1];
  const rawNeedle = match[2] ?? "";
  const start = before.length - prefix.length;
  const prev = start > 0 ? before[start - 1] ?? "" : "";
  if (prev && PRE_MENTION_CHAR_RE.test(prev)) return null;
  const needle = rawNeedle.toLowerCase().startsWith("ref:") ? rawNeedle.slice(4) : rawNeedle;
  return { prefix, start, needle };
}

export function buildSessionRefSlug(title: string, fallbackId: string): string {
  const safe = sanitizeTerminalInlineText(title)
    .replace(SLUG_FORBIDDEN_RE, " ")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!safe) return "";
  const idLower = fallbackId.toLowerCase();
  if (safe.toLowerCase() === idLower || idLower.startsWith(safe.toLowerCase())) return "";
  const chars = Array.from(safe);
  const clipped = chars.length > MAX_SLUG_CHARS ? chars.slice(0, MAX_SLUG_CHARS).join("") : safe;
  return clipped.replace(/-+$/, "");
}

export function computeUniqueSessionRefPrefixes(
  items: ReadonlyArray<Pick<SessionCatalogEntry, "id">>,
  minLen = 8,
): ReadonlyMap<string, string> {
  const sanitized = items.map((item) => ({
    id: item.id,
    clean: sanitizeTerminalInlineText(item.id) || "session",
  }));
  const result = new Map<string, string>();
  const candidateLens = [minLen, 13, 18];
  for (const entry of sanitized) {
    const lower = entry.clean.toLowerCase();
    let chosen = entry.clean;
    for (const len of candidateLens) {
      if (entry.clean.length <= len) {
        chosen = entry.clean;
        break;
      }
      const prefixLower = lower.slice(0, len);
      const collides = sanitized.some(
        (other) => other.id !== entry.id && other.clean.toLowerCase().startsWith(prefixLower),
      );
      if (!collides) {
        chosen = entry.clean.slice(0, len);
        break;
      }
    }
    result.set(entry.id, chosen);
  }
  return result;
}

export function formatSessionRefToken(
  item: Pick<SessionCatalogEntry, "id" | "title">,
  shortIdOverride?: string,
): string {
  const shortId =
    (shortIdOverride ? sanitizeTerminalInlineText(shortIdOverride) : "") ||
    sanitizeTerminalInlineText(item.id).slice(0, 8) ||
    "session";
  const slug = buildSessionRefSlug(item.title, item.id);
  return slug ? `#ref:${slug}:${shortId}` : `#ref:${shortId}`;
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

function matchFencedCodeSpan(text: string, start: number): number | undefined {
  const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(text.slice(start));
  if (!fenceMatch?.[1]) return undefined;
  const firstNl = text.indexOf("\n", start);
  const infoLine = text.slice(start + fenceMatch[0].length, firstNl === -1 ? text.length : firstNl);
  const fenceChar = fenceMatch[1][0]!;
  if (fenceChar === "`" && infoLine.includes("`")) return undefined;

  const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceMatch[1].length},}[ \\t]*\\r?$`);
  let pos = firstNl === -1 ? text.length : firstNl + 1;
  while (pos < text.length) {
    const nextNl = text.indexOf("\n", pos);
    const lineEnd = nextNl === -1 ? text.length : nextNl;
    const line = text.slice(pos, lineEnd);
    pos = nextNl === -1 ? text.length : nextNl + 1;
    if (closeRe.test(line)) break;
  }
  return pos;
}

function scanBacktickRun(text: string, start: number): number {
  let end = start;
  while (end < text.length && text[end] === "`") end += 1;
  return end - start;
}

function findInlineCodeEnd(text: string, afterOpen: number, tickCount: number): number {
  let i = afterOpen;
  while (i < text.length) {
    if (text[i] === "\n") return -1;
    if (text[i] === "`") {
      const run = scanBacktickRun(text, i);
      if (run === tickCount) return i + run;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findExcludedCodeSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    if (lineStart) {
      const fenceEnd = matchFencedCodeSpan(text, i);
      if (fenceEnd !== undefined) {
        spans.push({ start: i, end: fenceEnd });
        i = fenceEnd;
        lineStart = true;
        continue;
      }
    }
    const ch = text[i]!;
    if (ch === "`") {
      const ticks = scanBacktickRun(text, i);
      const endIdx = findInlineCodeEnd(text, i + ticks, ticks);
      if (endIdx !== -1) {
        spans.push({ start: i, end: endIdx });
        i = endIdx;
      } else {
        i += ticks;
      }
      lineStart = false;
      continue;
    }
    lineStart = ch === "\n";
    i += 1;
  }
  return spans;
}

function isInsideSpans(pos: number, spans: readonly TextSpan[]): boolean {
  for (const span of spans) {
    if (pos >= span.start && pos < span.end) return true;
  }
  return false;
}

export function extractSessionRefMentions(rawText: string): readonly SessionRefMention[] {
  if (!rawText || !rawText.toLowerCase().includes("#ref:")) return [];
  const excluded = findExcludedCodeSpans(rawText);
  const seen = new Set<string>();
  const out: SessionRefMention[] = [];
  INLINE_REF_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = INLINE_REF_TOKEN_RE.exec(rawText)) !== null) {
    const start = match.index;
    if (isInsideSpans(start, excluded)) continue;
    const prev = start > 0 ? rawText[start - 1] ?? "" : "";
    if (prev && PRE_MENTION_CHAR_RE.test(prev)) continue;

    const rawBody = (match[1] ?? "").replace(TRAILING_PUNCT_RE, "");
    if (!rawBody) continue;
    const colonIdx = rawBody.lastIndexOf(":");
    const idQuery = (colonIdx >= 0 ? rawBody.slice(colonIdx + 1) : rawBody).trim();
    if (!VALID_ID_QUERY_RE.test(idQuery)) continue;

    const dedupeKey = idQuery.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const fullRaw = `#ref:${rawBody}`;
    out.push({ raw: fullRaw, idQuery, start, end: start + fullRaw.length });
  }
  return out;
}

export function tokenizeSessionSearchQuery(query: string): readonly string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesSessionSearchTokens(
  item: Pick<SessionCatalogEntry, "id" | "title" | "cwd" | "filesTouched" | "recentTopics">,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return true;
  const hay = [
    item.title,
    item.id,
    item.cwd,
    basename(item.cwd || ""),
    ...item.filesTouched,
    ...item.recentTopics,
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((tok) => hay.includes(tok));
}

function normalizeRealPath(p: string): string {
  if (!p) return "";
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function tryReadTrimmedFile(filePath: string): string | undefined {
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow | nonBlock);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_GIT_POINTER_BYTES) return undefined;
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = readSync(fd, buf, 0, st.size, 0);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8").trim() || undefined : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function tryReadDirEntries(dirPath: string) {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

function inspectDotGitDir(cur: string): string | undefined {
  const dotGit = join(cur, ".git");
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return undefined;
  }
  if (st.isDirectory()) return dotGit;
  if (!st.isFile()) return undefined;
  const raw = tryReadTrimmedFile(dotGit);
  const m = raw ? /^gitdir:\s*(.+)$/im.exec(raw) : null;
  if (!m?.[1]) return undefined;
  const gitDir = resolve(cur, m[1].trim());
  const rel = tryReadTrimmedFile(join(gitDir, "commondir"));
  return rel ? resolve(gitDir, rel) : gitDir;
}

function resolveGitCommonDirRaw(startDir: string): string | undefined {
  if (!startDir) return undefined;
  let cur = resolve(startDir);
  for (let depth = 0; depth < 32; depth += 1) {
    const found = inspectDotGitDir(cur);
    if (found) return found;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

export function resolveGitCommonDir(startDir: string): string | undefined {
  const raw = resolveGitCommonDirRaw(startDir);
  return raw ? normalizeRealPath(raw) : undefined;
}

function addDirVariants(target: Set<string>, dirPath: string): void {
  if (!dirPath) return;
  const abs = resolve(dirPath);
  if (target.size < MAX_WORKTREE_DIRS) target.add(abs);
  const real = normalizeRealPath(abs);
  if (real && target.size < MAX_WORKTREE_DIRS) target.add(real);
}

export function resolveGitWorktreeProjectDirs(cwd: string): readonly string[] {
  if (!cwd) return [];
  const dirs = new Set<string>();
  addDirVariants(dirs, cwd);
  const rawCommonDir = resolveGitCommonDirRaw(cwd);
  if (!rawCommonDir) return Array.from(dirs);

  const mainRoot = dirname(rawCommonDir);
  if (mainRoot && mainRoot !== rawCommonDir) addDirVariants(dirs, mainRoot);

  const worktreesDir = join(rawCommonDir, "worktrees");
  const entries = tryReadDirEntries(worktreesDir);
  if (!entries) return Array.from(dirs);
  for (const entry of entries) {
    if (dirs.size >= MAX_WORKTREE_DIRS) break;
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const gitdirFile = join(worktreesDir, entry.name, "gitdir");
    const raw = tryReadTrimmedFile(gitdirFile);
    if (!raw) continue;
    const worktreeRoot = dirname(resolve(dirname(gitdirFile), raw));
    if (worktreeRoot) addDirVariants(dirs, worktreeRoot);
  }
  return Array.from(dirs);
}

export function isSameProjectOrWorktree(cwdA: string, cwdB: string): boolean {
  if (!cwdA || !cwdB) return false;
  const normA = normalizeRealPath(cwdA);
  const normB = normalizeRealPath(cwdB);
  if (normA === normB) return true;
  const commonA = resolveGitCommonDir(normA);
  if (!commonA) return false;
  return commonA === resolveGitCommonDir(normB);
}
