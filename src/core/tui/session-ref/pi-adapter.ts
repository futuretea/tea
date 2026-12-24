import { closeSync, existsSync, lstatSync, readSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { SessionHeader } from "@earendil-works/pi-coding-agent";
import { hasUnsafeTerminalChars, sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { isSameProjectOrWorktree, resolveGitWorktreeProjectDirs } from "./mention.js";
import {
  MAX_SESSION_FILE_BYTES,
  extractPiSessionIndexRecord,
  openSessionFileNoFollow,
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

function resolveAllowedRoots(teaHome: string, allowedSessionDir?: string): string[] {
  const roots: string[] = [];
  const candidates = [join(resolve(teaHome), "sessions")];
  if (allowedSessionDir) candidates.push(resolve(allowedSessionDir));
  for (const candidate of candidates) {
    try {
      const canonical = realpathSync(candidate);
      if (!roots.includes(canonical)) roots.push(canonical);
    } catch (err) {
      void err;
    }
  }
  return roots;
}

function isWithinRootDir(candidateCanonical: string, rootReal: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return candidateCanonical === rootReal || candidateCanonical.startsWith(prefix);
}

function hasSymlinkSegmentBelowRoot(targetPath: string, rootReal: string): boolean {
  let current = resolve(targetPath);
  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch {
      return true;
    }
    if (lst.isSymbolicLink()) return true;
    let curReal: string;
    try {
      curReal = realpathSync(current);
    } catch {
      return true;
    }
    if (curReal === rootReal) return false;
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

function isExistingDirContainedNoSymlink(dirPath: string, allowedRoots: readonly string[]): boolean {
  const absDir = resolve(dirPath);
  let canonicalDir: string;
  try {
    const lst = lstatSync(absDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    canonicalDir = realpathSync(absDir);
  } catch {
    return false;
  }
  return allowedRoots.some(
    (rootReal) => isWithinRootDir(canonicalDir, rootReal) && !hasSymlinkSegmentBelowRoot(absDir, rootReal),
  );
}

function resolveConfinedSessionFile(filePath: string, allowedRoots: readonly string[]): string | null {
  const absFile = resolve(filePath);
  let canonicalFile: string;
  try {
    const lst = lstatSync(absFile);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    canonicalFile = realpathSync(absFile);
  } catch {
    return null;
  }
  for (const rootReal of allowedRoots) {
    const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
    if (canonicalFile.startsWith(prefix) && !hasSymlinkSegmentBelowRoot(absFile, rootReal)) {
      return canonicalFile;
    }
  }
  return null;
}

function readFirstLineFromFd(fd: number): string | undefined {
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

function inspectSessionFileDescriptor(
  filePath: string,
  allowedRoots: readonly string[],
): SessionSourceDescriptor | undefined {
  const canonicalPath = resolveConfinedSessionFile(filePath, allowedRoots);
  if (!canonicalPath) return undefined;

  let opened;
  try {
    opened = openSessionFileNoFollow(canonicalPath);
  } catch {
    return undefined;
  }

  let headerInfo: ParsedHeaderInfo | undefined;
  try {
    if (opened.sizeBytes <= 0) return undefined;
    headerInfo = parseHeaderLine(readFirstLineFromFd(opened.fd));
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
  if (!headerInfo) return undefined;

  return {
    refKey: makeSessionRefKey(PI_SESSION_SOURCE_KIND, headerInfo.id),
    source: PI_SESSION_SOURCE_KIND,
    id: headerInfo.id,
    locator: canonicalPath,
    cwd: headerInfo.cwd,
    title: sanitizeTerminalInlineText(headerInfo.id).slice(0, 12),
    createdAtMs: headerInfo.createdAtMs || opened.birthtimeMs,
    updatedAtMs: opened.mtimeMs,
    sizeBytes: opened.sizeBytes,
    mtimeMs: opened.mtimeMs,
  };
}

async function listJsonlFilesInDir(dirPath: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  if (!existsSync(dirPath)) return [];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".jsonl"))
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
        if (sub.isDirectory() && !sub.isSymbolicLink()) dirs.add(join(sessionsRoot, sub.name));
        else if (sub.isFile() && !sub.isSymbolicLink() && sub.name.endsWith(".jsonl")) dirs.add(sessionsRoot);
      }
    } catch (err) {
      void err;
    }
  }
  if (extraDir) dirs.add(resolve(extraDir));
  return dirs;
}

function collectCurrentProjectSessionDirs(teaHome: string, cwd: string, sessionDir?: string): Set<string> {
  const defaultDir = resolvePiCwdSessionDir(teaHome, cwd);
  if (sessionDir && resolve(sessionDir) !== defaultDir) return new Set([resolve(sessionDir)]);
  const dirs = new Set<string>([defaultDir]);
  if (sessionDir) dirs.add(resolve(sessionDir));
  for (const projectDir of resolveGitWorktreeProjectDirs(cwd)) {
    dirs.add(resolvePiCwdSessionDir(teaHome, projectDir));
  }
  return dirs;
}

async function collectCandidateFiles(teaHome: string, options: SessionDiscoverOptions): Promise<string[]> {
  const dirs =
    options.scope === "current"
      ? collectCurrentProjectSessionDirs(teaHome, options.cwd, options.sessionDir)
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

function classifyVerifyOpenError(err: unknown, safeBase: string): SourceVerifyResult {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") {
    return { ok: false, code: "not_found", error: `Referenced session file no longer exists: ${safeBase}` };
  }
  if (code === "EFBIG") {
    return {
      ok: false,
      code: "unreadable",
      error: `Referenced session file exceeds ${Math.floor(MAX_SESSION_FILE_BYTES / (1024 * 1024))} MiB limit: ${safeBase}`,
    };
  }
  if (code === "ELOOP") {
    return { ok: false, code: "unreadable", error: `Refusing symlinked referenced session path: ${safeBase}` };
  }
  return { ok: false, code: "unreadable", error: `Cannot access referenced session file: ${safeBase}` };
}

function checkLocatorConfinement(
  locator: string,
  allowedRoots: readonly string[],
  safeBase: string,
): { ok: true; canonicalPath: string } | { ok: false; failure: SourceVerifyResult } {
  const absLocator = resolve(locator);
  let lst;
  try {
    lst = lstatSync(absLocator);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" && isExistingDirContainedNoSymlink(dirname(absLocator), allowedRoots)) {
      return {
        ok: false,
        failure: { ok: false, code: "not_found", error: `Referenced session file no longer exists: ${safeBase}` },
      };
    }
    if (code === "ENOENT") {
      return {
        ok: false,
        failure: { ok: false, code: "unreadable", error: `Referenced session path is outside allowed session directories: ${safeBase}` },
      };
    }
    return { ok: false, failure: classifyVerifyOpenError(err, safeBase) };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, failure: { ok: false, code: "unreadable", error: `Refusing symlinked referenced session path: ${safeBase}` } };
  }
  if (!lst.isFile()) {
    return { ok: false, failure: { ok: false, code: "unreadable", error: `Session path is not a regular file: ${safeBase}` } };
  }
  const canonicalPath = resolveConfinedSessionFile(absLocator, allowedRoots);
  if (!canonicalPath) {
    return {
      ok: false,
      failure: { ok: false, code: "unreadable", error: `Referenced session path is outside allowed session directories: ${safeBase}` },
    };
  }
  return { ok: true, canonicalPath };
}

function verifyPiSessionLocator(
  teaHome: string,
  locator: string,
  expectedId: string,
  allowedSessionDir?: string,
): SourceVerifyResult {
  const safeBase = sanitizeTerminalInlineText(basename(locator));
  const allowedRoots = resolveAllowedRoots(teaHome, allowedSessionDir);
  const confined = checkLocatorConfinement(locator, allowedRoots, safeBase);
  if (!confined.ok) return confined.failure;

  let opened;
  try {
    opened = openSessionFileNoFollow(confined.canonicalPath);
  } catch (err) {
    return classifyVerifyOpenError(err, safeBase);
  }

  let firstLine: string | undefined;
  try {
    if (opened.sizeBytes <= 0) {
      return { ok: false, code: "corrupt", error: `Referenced session file is empty: ${safeBase}` };
    }
    firstLine = readFirstLineFromFd(opened.fd);
  } catch {
    return { ok: false, code: "unreadable", error: `Failed to read referenced session header: ${safeBase}` };
  } finally {
    closeSync(opened.fd);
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
  return { ok: true, mtimeMs: opened.mtimeMs, sizeBytes: opened.sizeBytes };
}

async function discoverPiSessions(teaHome: string, options: SessionDiscoverOptions): Promise<readonly SessionSourceDescriptor[]> {
  const files = await collectCandidateFiles(teaHome, options);
  const allowedRoots = resolveAllowedRoots(teaHome, options.sessionDir);
  const defaultDir = resolvePiCwdSessionDir(teaHome, options.cwd);
  const shouldFilterCwd = options.scope === "current" && Boolean(options.sessionDir && resolve(options.sessionDir) !== defaultDir);

  const byKey = new Map<string, SessionSourceDescriptor>();
  let scanned = 0;
  for (const file of files) {
    options.signal?.throwIfAborted();
    if (scanned > 0 && scanned % 32 === 0) {
      await new Promise<void>((r) => setImmediate(r));
      options.signal?.throwIfAborted();
    }
    scanned += 1;
    const desc = inspectSessionFileDescriptor(file, allowedRoots);
    if (!desc) continue;
    if (shouldFilterCwd && desc.cwd && !isSameProjectOrWorktree(desc.cwd, options.cwd)) continue;
    const existing = byKey.get(desc.refKey);
    if (!existing || desc.updatedAtMs > existing.updatedAtMs) byKey.set(desc.refKey, desc);
  }
  return Array.from(byKey.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

function verifyChosenDescriptor(
  teaHome: string,
  desc: SessionSourceDescriptor,
  allowedSessionDir?: string,
): SourceResolveResult {
  const verified = verifyPiSessionLocator(teaHome, desc.locator, desc.id, allowedSessionDir);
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
  if (currentMatch.exact) return verifyChosenDescriptor(teaHome, currentMatch.exact, options.sessionDir);

  const allList = await discoverPiSessions(teaHome, {
    cwd: options.cwd,
    scope: "all",
    sessionDir: options.sessionDir,
    signal: options.signal,
  });
  const allMatch = filterMatchById(allList, rawId, options.excludeId);
  if (allMatch.exact) return verifyChosenDescriptor(teaHome, allMatch.exact, options.sessionDir);

  const candidates = currentMatch.prefixMatches.length > 0 ? currentMatch.prefixMatches : allMatch.prefixMatches;
  if (candidates.length === 1) return verifyChosenDescriptor(teaHome, candidates[0]!, options.sessionDir);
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
    verifyLocator: (locator, expectedId, allowedSessionDir) =>
      verifyPiSessionLocator(resolvedTeaHome, locator, expectedId, allowedSessionDir),
    extractIndexRecord: extractPiSessionIndexRecord,
    readTurns: readPiSessionTurns,
    searchText: searchPiSessionText,
  };
}
