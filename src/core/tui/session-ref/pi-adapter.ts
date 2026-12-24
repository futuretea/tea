import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { SessionHeader } from "@earendil-works/pi-coding-agent";
import { hasUnsafeTerminalChars, sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  extractPiSessionIndexRecord,
  parseTimestampMs,
  readPiSessionTurns,
  searchPiSessionText,
} from "./pi-extract.js";
import {
  type SessionDiscoverOptions,
  type SessionResolveByIdOptions,
  type SessionSourceAdapter,
  type SessionSourceDescriptor,
  type SourceResolveResult,
  type SourceVerifyResult,
  makeSessionRefKey,
} from "./types.js";

export const PI_SESSION_SOURCE_KIND = "pi";

const HEADER_CHUNK_BYTES = 4096;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;

interface ParsedHeaderInfo {
  readonly id: string;
  readonly cwd: string;
  readonly createdAtMs: number;
}

function encodePiSessionDirName(cwd: string): string {
  const resolved = resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function resolvePiCwdSessionDir(teaHome: string, cwd: string): string {
  return join(resolve(teaHome), "sessions", encodePiSessionDirName(cwd));
}

function normalizeCwdForMatch(cwd: string): string {
  if (!cwd) return "";
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

function readFirstLineBounded(filePath: string): string | undefined {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(HEADER_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < MAX_HEADER_SCAN_BYTES) {
      const toRead = Math.min(HEADER_CHUNK_BYTES, MAX_HEADER_SCAN_BYTES - total);
      const bytesRead = readSync(fd, buf, 0, toRead, total);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(slice.subarray(0, nl)));
        return Buffer.concat(chunks).toString("utf8").trim();
      }
      chunks.push(Buffer.from(slice));
      total += bytesRead;
    }
    return chunks.length > 0 ? Buffer.concat(chunks).toString("utf8").trim() : undefined;
  } finally {
    closeSync(fd);
  }
}

function parseHeaderLine(line: string | undefined): ParsedHeaderInfo | undefined {
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line) as Partial<SessionHeader>;
    if (parsed.type !== "session" || typeof parsed.id !== "string") return undefined;
    const id = parsed.id.trim();
    if (!id || hasUnsafeTerminalChars(id)) return undefined;
    const createdAtMs = parseTimestampMs(parsed.timestamp) ?? 0;
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
    return { id, cwd, createdAtMs };
  } catch {
    return undefined;
  }
}

function inspectSessionFileDescriptor(filePath: string): SessionSourceDescriptor | undefined {
  let canonicalPath: string;
  try {
    canonicalPath = realpathSync(filePath);
  } catch {
    return undefined;
  }
  let st;
  try {
    st = statSync(canonicalPath);
    if (!st.isFile() || st.size <= 0) return undefined;
  } catch {
    return undefined;
  }
  let headerInfo: ParsedHeaderInfo | undefined;
  try {
    headerInfo = parseHeaderLine(readFirstLineBounded(canonicalPath));
  } catch {
    return undefined;
  }
  if (!headerInfo) return undefined;

  return {
    refKey: makeSessionRefKey(PI_SESSION_SOURCE_KIND, headerInfo.id),
    source: PI_SESSION_SOURCE_KIND,
    id: headerInfo.id,
    locator: canonicalPath,
    cwd: headerInfo.cwd,
    title: sanitizeTerminalInlineText(headerInfo.id).slice(0, 12),
    createdAtMs: headerInfo.createdAtMs || Math.floor(st.birthtimeMs || st.mtimeMs),
    updatedAtMs: Math.floor(st.mtimeMs),
    sizeBytes: st.size,
    mtimeMs: Math.floor(st.mtimeMs),
  };
}

async function listJsonlFilesInDir(dirPath: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  if (!existsSync(dirPath)) return [];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".jsonl"))
      .map((e) => join(dirPath, e.name));
  } catch {
    return [];
  }
}

async function collectAllSessionDirs(teaHome: string, extraDir: string | undefined, signal?: AbortSignal): Promise<Set<string>> {
  const dirs = new Set<string>();
  const sessionsRoot = join(resolve(teaHome), "sessions");
  if (existsSync(sessionsRoot)) {
    try {
      const subdirs = await readdir(sessionsRoot, { withFileTypes: true });
      for (const sub of subdirs) {
        signal?.throwIfAborted();
        if (sub.isDirectory() || sub.isSymbolicLink()) dirs.add(join(sessionsRoot, sub.name));
        else if (sub.isFile() && sub.name.endsWith(".jsonl")) dirs.add(sessionsRoot);
      }
    } catch (err) {
      void err;
    }
  }
  if (extraDir) dirs.add(resolve(extraDir));
  return dirs;
}

async function collectCandidateFiles(teaHome: string, options: SessionDiscoverOptions): Promise<string[]> {
  const dirs =
    options.scope === "current"
      ? new Set([options.sessionDir ? resolve(options.sessionDir) : resolvePiCwdSessionDir(teaHome, options.cwd)])
      : await collectAllSessionDirs(teaHome, options.sessionDir, options.signal);

  const seenPaths = new Set<string>();
  const files: string[] = [];
  for (const dir of dirs) {
    options.signal?.throwIfAborted();
    for (const file of await listJsonlFilesInDir(dir, options.signal)) {
      if (seenPaths.has(file)) continue;
      seenPaths.add(file);
      files.push(file);
    }
  }
  return files;
}

function filterMatchById(
  descriptors: readonly SessionSourceDescriptor[],
  rawNeedle: string,
  excludeId?: string,
): { exact?: SessionSourceDescriptor; prefixMatches: SessionSourceDescriptor[] } {
  const needle = rawNeedle.trim();
  const lower = needle.toLowerCase();
  const prefixMatches: SessionSourceDescriptor[] = [];
  for (const desc of descriptors) {
    if (excludeId && desc.id === excludeId) continue;
    if (desc.id === needle || desc.refKey === needle) return { exact: desc, prefixMatches: [desc] };
    if (desc.id.toLowerCase().startsWith(lower)) prefixMatches.push(desc);
  }
  return { prefixMatches };
}

function verifyPiSessionLocator(locator: string, expectedId: string): SourceVerifyResult {
  const safeBase = sanitizeTerminalInlineText(basename(locator));
  let st;
  try {
    const lst = lstatSync(locator);
    if (!lst.isFile() && !lst.isSymbolicLink()) {
      return { ok: false, code: "unreadable", error: `Session path is not a regular file: ${safeBase}` };
    }
    st = statSync(locator);
    if (!st.isFile()) {
      return { ok: false, code: "unreadable", error: `Session target is not a regular file: ${safeBase}` };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ok: false, code: "not_found", error: `Referenced session file no longer exists: ${safeBase}` };
    }
    return { ok: false, code: "unreadable", error: `Cannot access referenced session file: ${safeBase}` };
  }

  if (st.size <= 0) {
    return { ok: false, code: "corrupt", error: `Referenced session file is empty: ${safeBase}` };
  }

  let firstLine: string | undefined;
  try {
    firstLine = readFirstLineBounded(locator);
  } catch {
    return { ok: false, code: "unreadable", error: `Failed to read referenced session header: ${safeBase}` };
  }
  const header = parseHeaderLine(firstLine);
  if (!header) {
    return { ok: false, code: "corrupt", error: `Referenced session file has a corrupted or missing header: ${safeBase}` };
  }
  if (header.id !== expectedId) {
    return {
      ok: false,
      code: "corrupt",
      error: `Referenced session ID mismatch (expected ${sanitizeTerminalInlineText(expectedId)}, found ${sanitizeTerminalInlineText(header.id)}).`,
    };
  }
  return { ok: true, mtimeMs: Math.floor(st.mtimeMs), sizeBytes: st.size };
}

async function discoverPiSessions(teaHome: string, options: SessionDiscoverOptions): Promise<readonly SessionSourceDescriptor[]> {
  const files = await collectCandidateFiles(teaHome, options);
  const currentCwdNorm = options.scope === "current" ? normalizeCwdForMatch(options.cwd) : "";
  const defaultDir = resolvePiCwdSessionDir(teaHome, options.cwd);
  const shouldFilterCwd = options.scope === "current" && Boolean(options.sessionDir && resolve(options.sessionDir) !== defaultDir);

  const byKey = new Map<string, SessionSourceDescriptor>();
  for (const file of files) {
    options.signal?.throwIfAborted();
    const desc = inspectSessionFileDescriptor(file);
    if (!desc) continue;
    if (shouldFilterCwd && desc.cwd && normalizeCwdForMatch(desc.cwd) !== currentCwdNorm) continue;
    const existing = byKey.get(desc.refKey);
    if (!existing || desc.updatedAtMs > existing.updatedAtMs) byKey.set(desc.refKey, desc);
  }
  return Array.from(byKey.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

function verifyChosenDescriptor(desc: SessionSourceDescriptor): SourceResolveResult {
  const verified = verifyPiSessionLocator(desc.locator, desc.id);
  return verified.ok ? { ok: true, descriptor: desc } : verified;
}

async function resolvePiSessionById(teaHome: string, options: SessionResolveByIdOptions): Promise<SourceResolveResult> {
  const rawId = options.id.trim();
  if (!rawId) return { ok: false, code: "not_found", error: "Session ID cannot be empty." };
  if (options.excludeId && (rawId === options.excludeId || rawId === makeSessionRefKey(PI_SESSION_SOURCE_KIND, options.excludeId))) {
    return { ok: false, code: "self_reference", error: "Cannot reference the currently active session." };
  }

  const currentList = await discoverPiSessions(teaHome, {
    cwd: options.cwd,
    scope: "current",
    sessionDir: options.sessionDir,
    signal: options.signal,
  });
  const currentMatch = filterMatchById(currentList, rawId, options.excludeId);
  if (currentMatch.exact) return verifyChosenDescriptor(currentMatch.exact);

  const allList = await discoverPiSessions(teaHome, {
    cwd: options.cwd,
    scope: "all",
    sessionDir: options.sessionDir,
    signal: options.signal,
  });
  const allMatch = filterMatchById(allList, rawId, options.excludeId);
  if (allMatch.exact) return verifyChosenDescriptor(allMatch.exact);

  const candidates = currentMatch.prefixMatches.length > 0 ? currentMatch.prefixMatches : allMatch.prefixMatches;
  if (candidates.length === 1) return verifyChosenDescriptor(candidates[0]!);
  if (candidates.length > 1) {
    return {
      ok: false,
      code: "ambiguous",
      error: `Session ID prefix "${sanitizeTerminalInlineText(rawId)}" matches ${candidates.length} sessions. Provide a longer prefix.`,
      candidates: candidates.slice(0, 6),
    };
  }
  return { ok: false, code: "not_found", error: `Session "${sanitizeTerminalInlineText(rawId)}" was not found.` };
}

export function createPiSessionSourceAdapter(teaHome: string): SessionSourceAdapter {
  const resolvedTeaHome = resolve(teaHome);
  return {
    kind: PI_SESSION_SOURCE_KIND,
    discover: (options) => discoverPiSessions(resolvedTeaHome, options),
    resolveById: (options) => resolvePiSessionById(resolvedTeaHome, options),
    verifyLocator: verifyPiSessionLocator,
    extractIndexRecord: extractPiSessionIndexRecord,
    readTurns: readPiSessionTurns,
    searchText: searchPiSessionText,
  };
}
