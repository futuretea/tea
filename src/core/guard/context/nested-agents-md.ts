/**
 * On-demand discovery of nested subdirectory `AGENTS.md` / `CLAUDE.md` files
 * within the session workspace root (`cwd`). Pi's startup loader walks
 * upward from `cwd` for ancestor instructions; this module discovers deeper
 * package-level instructions lazily as tools read/edit/search/list subdirectories
 * (or inclusive of root when `includeRoot: true` for isolated subagents),
 * delivering them via KV-cache-safe append-only `<system-reminder>` blocks.
 */

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  NESTED_AGENTS_FILENAMES,
  collectDirsInRoot,
  extractAccessedPathsFromToolEvent,
  isWithinRoot,
  nearestExistingDir,
  safeRealpath,
} from "./accessed-paths.js";

export { extractAccessedPathsFromToolEvent };

export const NESTED_AGENTS_DISCLOSED_ENTRY_TYPE = "tea-agents-md-disclosed";
export const NESTED_AGENTS_UPDATE_MESSAGE_TYPE = "tea-nested-agents-update";
export const MAX_NESTED_AGENTS_FILE_BYTES = 16 * 1024;
export const MAX_NESTED_AGENTS_TURN_BYTES = 32 * 1024;

export interface DiscoveredNestedAgentsFile {
  readonly canonicalPath: string;
  readonly relativePath: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly hash: string;
}

export interface DisclosedNestedAgentsFileRecord {
  readonly path: string;
  readonly hash: string;
}

export interface NestedAgentsRefreshInspection {
  readonly updated: readonly DiscoveredNestedAgentsFile[];
  readonly removed: ReadonlyArray<{ readonly canonicalPath: string; readonly relativePath: string }>;
  readonly deferredResetPaths: readonly string[];
}

function hashNestedAgentsPayload(fileSize: number, content: string): string {
  return createHash("sha256").update(`${fileSize}\0${content}`).digest("hex").slice(0, 16);
}

function readBoundedInstructionFile(
  canonicalPath: string,
  remainingBytes: number,
): { readonly content: string; readonly bytes: number; readonly truncated: boolean; readonly hash: string } | null {
  const cap = Math.min(MAX_NESTED_AGENTS_FILE_BYTES, remainingBytes);
  if (cap <= 0 || !isRegularFileSafe(canonicalPath)) return null;
  let fd: number | undefined;
  try {
    const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    fd = openSync(canonicalPath, constants.O_RDONLY | nonBlock | noFollow);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return null;
    // Always hash over the canonical per-file cap so turn-budget truncation never causes false /refresh drift.
    const hashCap = Math.min(st.size, MAX_NESTED_AGENTS_FILE_BYTES);
    const toRead = Math.min(st.size, Math.max(cap + 1, hashCap));
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, 0);
    if (bytesRead <= 0) return null;
    const truncated = bytesRead > cap || st.size > cap;
    const usedBytes = Math.min(bytesRead, cap);
    const content = new StringDecoder("utf8").write(buf.subarray(0, usedBytes)).trim();
    if (!content) return null;
    const hashBytes = Math.min(bytesRead, MAX_NESTED_AGENTS_FILE_BYTES);
    const hashBasis = hashBytes === usedBytes ? content : new StringDecoder("utf8").write(buf.subarray(0, hashBytes)).trim();
    return { content, bytes: usedBytes, truncated, hash: hashNestedAgentsPayload(st.size, hashBasis || content) };
  } catch (err) {
    void err;
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch (err) { void err; }
    }
  }
}

function tryLoadCandidateAgentsFile(params: {
  readonly candidate: string;
  readonly canonicalRoot: string;
  readonly disclosed: ReadonlySet<string>;
  readonly selfKnown?: ReadonlySet<string>;
  readonly seenInBatch: Set<string>;
  readonly remainingBytes: number;
}): { readonly file: DiscoveredNestedAgentsFile; readonly bytes: number } | null {
  const canonical = safeRealpath(params.candidate);
  if (!canonical || !isWithinRoot(canonical, params.canonicalRoot)) return null;
  if (params.disclosed.has(canonical) || params.selfKnown?.has(canonical) || params.seenInBatch.has(canonical)) {
    return null;
  }
  try {
    if (!lstatSync(canonical).isFile()) return null;
  } catch (err) {
    void err;
    return null;
  }
  const loaded = readBoundedInstructionFile(canonical, params.remainingBytes);
  if (!loaded) return null;
  params.seenInBatch.add(canonical);
  const rel = relative(params.canonicalRoot, canonical).replace(/\\/g, "/");
  return {
    file: {
      canonicalPath: canonical,
      relativePath: rel,
      content: loaded.content,
      truncated: loaded.truncated,
      hash: loaded.hash,
    },
    bytes: loaded.bytes,
  };
}

/**
 * Discovers undisclosed `AGENTS.md` / `CLAUDE.md` files within `cwd`
 * along the ancestor chain of `accessedPaths` (strictly below `cwd` by default,
 * or inclusive of `cwd` when `includeRoot: true`, e.g. for isolated subagents).
 */
export function discoverUndisclosedNestedAgentsFiles(args: {
  readonly accessedPaths: readonly string[];
  readonly cwd: string;
  readonly disclosedCanonicalPaths: ReadonlySet<string>;
  readonly selfKnownCanonicalPaths?: ReadonlySet<string>;
  readonly includeRoot?: boolean;
}): DiscoveredNestedAgentsFile[] {
  const canonicalRoot = safeRealpath(args.cwd);
  if (!canonicalRoot || args.accessedPaths.length === 0) return [];

  const includeRoot = args.includeRoot === true;
  const candidateDirs = new Set<string>();
  for (const rawPath of args.accessedPaths) {
    const dir = nearestExistingDir(rawPath, canonicalRoot);
    if (dir) {
      for (const sub of collectDirsInRoot(dir, canonicalRoot, includeRoot)) candidateDirs.add(sub);
    }
  }

  const discovered: DiscoveredNestedAgentsFile[] = [];
  const seenInBatch = new Set<string>();
  let remainingBytes = MAX_NESTED_AGENTS_TURN_BYTES;

  for (const dir of [...candidateDirs].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    for (const filename of NESTED_AGENTS_FILENAMES) {
      const hit = tryLoadCandidateAgentsFile({
        candidate: join(dir, filename),
        canonicalRoot,
        disclosed: args.disclosedCanonicalPaths,
        selfKnown: args.selfKnownCanonicalPaths,
        seenInBatch,
        remainingBytes,
      });
      if (!hit) continue;
      discovered.push(hit.file);
      remainingBytes -= hit.bytes;
      if (remainingBytes <= 0) return discovered;
    }
  }
  return discovered;
}

export function formatNestedAgentsReminder(files: readonly DiscoveredNestedAgentsFile[]): string {
  if (files.length === 0) return "";
  const sections = files.map((file) => {
    const note = file.truncated ? "\n[truncated — read full file if needed]" : "";
    return `--- ${file.relativePath} ---\n${file.content}${note}`;
  });
  return [
    "<system-reminder>",
    "Additional repository instructions found in accessed paths (apply when working in these paths):",
    "",
    sections.join("\n\n"),
    "</system-reminder>",
  ].join("\n");
}

export function formatNestedAgentsRefreshReminder(files: readonly DiscoveredNestedAgentsFile[]): string {
  if (files.length === 0) return "";
  const sections = files.map((file) => {
    const note = file.truncated ? "\n[truncated — read full file if needed]" : "";
    return `--- ${file.relativePath} ---\n${file.content}${note}`;
  });
  return [
    "<system-reminder>",
    "Updated subdirectory repository instructions reloaded from disk (supersede earlier versions of these files):",
    "",
    sections.join("\n\n"),
    "</system-reminder>",
  ].join("\n");
}

/**
 * Computes bounded content hashes for directly read/edited nested instruction files
 * within `cwd` so `/refresh` and `/reload` can detect later edits accurately.
 */
export function snapshotSelfKnownNestedAgentsFiles(
  canonicalPaths: readonly string[],
  cwd: string,
  includeRoot = false,
): DisclosedNestedAgentsFileRecord[] {
  const canonicalRoot = safeRealpath(cwd);
  if (!canonicalRoot || canonicalPaths.length === 0) return [];
  const out: DisclosedNestedAgentsFileRecord[] = [];
  const seen = new Set<string>();
  for (const candidate of canonicalPaths) {
    const canonical = safeRealpath(candidate);
    if (!canonical || seen.has(canonical)) continue;
    if (!isWithinRoot(canonical, canonicalRoot)) continue;
    if (!includeRoot && dirname(canonical) === canonicalRoot) continue;
    seen.add(canonical);
    const loaded = readBoundedInstructionFile(canonical, MAX_NESTED_AGENTS_FILE_BYTES);
    if (loaded) out.push({ path: canonical, hash: loaded.hash });
  }
  return out;
}

function applyRemovedDisclosedPaths(acc: Map<string, string | null>, removedPaths: unknown): void {
  if (!Array.isArray(removedPaths)) return;
  for (const p of removedPaths) {
    if (typeof p === "string" && p) acc.delete(p);
  }
}

function applyHashedDisclosedFiles(acc: Map<string, string | null>, files: unknown): Set<string> {
  const hashed = new Set<string>();
  if (!Array.isArray(files)) return hashed;
  for (const item of files) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { path?: unknown; hash?: unknown };
    if (typeof rec.path === "string" && rec.path && typeof rec.hash === "string" && rec.hash) {
      acc.set(rec.path, rec.hash);
      hashed.add(rec.path);
    }
  }
  return hashed;
}

function applyLegacyDisclosedPaths(
  acc: Map<string, string | null>,
  paths: unknown,
  hashedInEntry: ReadonlySet<string>,
): void {
  if (!Array.isArray(paths)) return;
  for (const p of paths) {
    if (typeof p === "string" && p && !hashedInEntry.has(p) && !acc.has(p)) {
      acc.set(p, null);
    }
  }
}

function applyDisclosedEntryToMap(acc: Map<string, string | null>, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const entry = raw as {
    type?: unknown;
    customType?: unknown;
    data?: { paths?: unknown; files?: unknown; removedPaths?: unknown };
  };
  if (entry.type !== "custom" || entry.customType !== NESTED_AGENTS_DISCLOSED_ENTRY_TYPE) return;
  applyRemovedDisclosedPaths(acc, entry.data?.removedPaths);
  const hashedInEntry = applyHashedDisclosedFiles(acc, entry.data?.files);
  applyLegacyDisclosedPaths(acc, entry.data?.paths, hashedInEntry);
}

/**
 * Left-folds post-compaction `tea-agents-md-disclosed` entries into a map of
 * canonical file path -> last disclosed content hash (`null` for legacy path-only entries).
 */
export function foldDisclosedNestedAgentsState(
  postCompactionEntries: ReadonlyArray<unknown>,
): Map<string, string | null> {
  const acc = new Map<string, string | null>();
  for (const raw of postCompactionEntries) {
    applyDisclosedEntryToMap(acc, raw);
  }
  return acc;
}

function formatRelativeNestedPath(canonicalPath: string, canonicalRoot: string): string {
  const rel = relative(canonicalRoot, canonicalPath).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : basename(canonicalPath);
}

function isRegularFileSafe(canonical: string): boolean {
  try {
    return lstatSync(canonical).isFile();
  } catch {
    return false;
  }
}

type SingleNestedInspection =
  | { readonly kind: "unchanged" }
  | { readonly kind: "defer"; readonly path: string }
  | { readonly kind: "removed"; readonly canonicalPath: string; readonly relativePath: string }
  | { readonly kind: "updated"; readonly file: DiscoveredNestedAgentsFile; readonly bytes: number };

function inspectSingleDisclosedNestedFile(
  storedPath: string,
  prevHash: string | null,
  canonicalRoot: string,
  remainingBytes: number,
): SingleNestedInspection {
  const canonical = safeRealpath(storedPath);
  if (canonical && dirname(canonical) === canonicalRoot) {
    return { kind: "defer", path: storedPath };
  }
  const relativePath = formatRelativeNestedPath(storedPath, canonicalRoot);
  if (!canonical || !isWithinRoot(canonical, canonicalRoot) || !isRegularFileSafe(canonical)) {
    return { kind: "removed", canonicalPath: storedPath, relativePath };
  }
  const probe = readBoundedInstructionFile(canonical, MAX_NESTED_AGENTS_FILE_BYTES);
  if (!probe) return { kind: "removed", canonicalPath: storedPath, relativePath };
  if (prevHash !== null && prevHash === probe.hash) return { kind: "unchanged" };
  if (remainingBytes <= 0) return { kind: "defer", path: storedPath };
  const loaded = probe.bytes <= remainingBytes ? probe : readBoundedInstructionFile(canonical, remainingBytes);
  if (!loaded) return { kind: "defer", path: storedPath };
  return {
    kind: "updated",
    file: {
      canonicalPath: canonical,
      relativePath: formatRelativeNestedPath(canonical, canonicalRoot),
      content: loaded.content,
      truncated: loaded.truncated,
      hash: loaded.hash,
    },
    bytes: loaded.bytes,
  };
}

/**
 * Re-inspects previously disclosed nested `AGENTS.md`/`CLAUDE.md` files on disk
 * to detect changed or removed files for `/refresh` and `/reload` without re-sending
 * unchanged files.
 */
export function inspectDisclosedNestedAgentsChanges(args: {
  readonly cwd: string;
  readonly disclosedState: ReadonlyMap<string, string | null>;
}): NestedAgentsRefreshInspection {
  const canonicalRoot = safeRealpath(args.cwd);
  if (!canonicalRoot || args.disclosedState.size === 0) {
    return { updated: [], removed: [], deferredResetPaths: [] };
  }

  const updated: DiscoveredNestedAgentsFile[] = [];
  const removed: Array<{ canonicalPath: string; relativePath: string }> = [];
  const deferredResetPaths: string[] = [];
  let remainingBytes = MAX_NESTED_AGENTS_TURN_BYTES;

  for (const [storedPath, prevHash] of [...args.disclosedState.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const result = inspectSingleDisclosedNestedFile(storedPath, prevHash, canonicalRoot, remainingBytes);
    if (result.kind === "defer") deferredResetPaths.push(result.path);
    else if (result.kind === "removed") removed.push({ canonicalPath: result.canonicalPath, relativePath: result.relativePath });
    else if (result.kind === "updated") {
      updated.push(result.file);
      remainingBytes -= result.bytes;
    }
  }

  return { updated, removed, deferredResetPaths };
}
