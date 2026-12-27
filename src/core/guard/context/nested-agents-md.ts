/**
 * On-demand discovery of nested subdirectory `AGENTS.md` / `CLAUDE.md` files
 * strictly beneath the session workspace root (`cwd`). Pi's startup loader walks
 * upward from `cwd` for ancestor instructions; this module discovers deeper
 * package-level instructions lazily as tools read/edit/search/list subdirectories,
 * delivering them via KV-cache-safe append-only `<system-reminder>` blocks.
 */

import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseCommandHead, splitShellSegments } from "../shell-parser.js";

export const NESTED_AGENTS_DISCLOSED_ENTRY_TYPE = "tea-agents-md-disclosed";
export const NESTED_AGENTS_UPDATE_MESSAGE_TYPE = "tea-nested-agents-update";
export const MAX_NESTED_AGENTS_FILE_BYTES = 16 * 1024;
export const MAX_NESTED_AGENTS_TURN_BYTES = 32 * 1024;

const NESTED_AGENTS_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const NESTED_AGENTS_NAME_SET = new Set<string>(NESTED_AGENTS_FILENAMES);
const FILE_ACCESS_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls"]);
const BASH_READ_FILE_BINS = new Set(["cat", "head", "tail", "sed", "less", "bat"]);
const BASH_INSPECTION_BINS = new Set(["ls", "tree", "find", "fd", "rg", "grep", "cat", "head", "tail", "sed", "less", "bat", "exa", "eza", "lsd"]);
const BASH_VALUE_FLAGS = new Set(["-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "-n", "-c", "-maxdepth", "-mindepth", "-name", "-iname", "-path", "-type"]);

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

function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function isWithinRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  if (canonicalTarget === canonicalRoot) return true;
  const prefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  return canonicalTarget.startsWith(prefix);
}

function nearestExistingDir(rawPath: string, cwd: string): string | null {
  let cur = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
  for (let i = 0; i < 32; i += 1) {
    try {
      const st = lstatSync(cur);
      if (st.isDirectory()) return safeRealpath(cur);
      if (st.isFile() || st.isSymbolicLink()) return safeRealpath(dirname(cur));
    } catch (err) {
      void err;
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) return null;
    cur = parent;
  }
  return null;
}

function isStaticPathOperand(arg: string): boolean {
  if (!arg || arg === "-" || arg.startsWith("-")) return false;
  return !/[*?[\]$`~]/.test(arg);
}

function extractInspectionOperands(bin: string, args: readonly string[], activeDir: string): string[] {
  const out: string[] = [];
  let skipNext = false;
  let sawDoubleDash = false;
  let patternSkipped = bin !== "grep" && bin !== "rg";
  for (const arg of args) {
    if (skipNext) { skipNext = false; continue; }
    if (!sawDoubleDash && arg === "--") { sawDoubleDash = true; continue; }
    if (!sawDoubleDash && arg.startsWith("-")) {
      if (BASH_VALUE_FLAGS.has(arg)) skipNext = true;
      continue;
    }
    if (!patternSkipped) { patternSkipped = true; continue; }
    if (isStaticPathOperand(arg)) out.push(resolve(activeDir, arg));
  }
  return out;
}

function extractBashAccessedPaths(
  command: string,
  cwd: string,
): { readonly paths: string[]; readonly selfKnown: string[] } {
  const paths: string[] = [];
  const selfKnown: string[] = [];
  let activeDir = cwd;
  for (const segment of splitShellSegments(command)) {
    const head = parseCommandHead(segment);
    if (!head) continue;
    if (head.bin === "cd") {
      const target = head.args.find((a) => !a.startsWith("-"));
      if (target && isStaticPathOperand(target)) {
        activeDir = resolve(activeDir, target);
        paths.push(activeDir);
      }
      continue;
    }
    if (!BASH_INSPECTION_BINS.has(head.bin)) continue;
    const operands = extractInspectionOperands(head.bin, head.args, activeDir);
    paths.push(...operands);
    if (BASH_READ_FILE_BINS.has(head.bin)) {
      for (const operand of operands) {
        if (!NESTED_AGENTS_NAME_SET.has(basename(operand))) continue;
        const real = safeRealpath(operand);
        if (real) selfKnown.push(real);
      }
    }
  }
  return { paths, selfKnown };
}

/**
 * Extracts workspace paths accessed by a completed tool event, plus canonical
 * paths of any `AGENTS.md`/`CLAUDE.md` file directly read or edited (self-known).
 */
export function extractAccessedPathsFromToolEvent(args: {
  readonly toolName: string;
  readonly input: unknown;
  readonly cwd: string;
}): { readonly accessedPaths: string[]; readonly selfKnownAgentsPaths: string[] } {
  const accessedPaths: string[] = [];
  const selfKnownAgentsPaths: string[] = [];
  if (!args.input || typeof args.input !== "object") {
    return { accessedPaths, selfKnownAgentsPaths };
  }
  const rec = args.input as Record<string, unknown>;

  if (FILE_ACCESS_TOOLS.has(args.toolName)) {
    for (const key of ["path", "file_path", "dir", "directory"] as const) {
      const val = rec[key];
      if (typeof val !== "string" || !val.trim()) continue;
      const abs = isAbsolute(val.trim()) ? resolve(val.trim()) : resolve(args.cwd, val.trim());
      accessedPaths.push(abs);
      if (NESTED_AGENTS_NAME_SET.has(basename(abs))) {
        const real = safeRealpath(abs);
        if (real) selfKnownAgentsPaths.push(real);
      }
    }
    return { accessedPaths, selfKnownAgentsPaths };
  }

  if ((args.toolName === "bash" || args.toolName === "powershell") && typeof rec.command === "string") {
    const bash = extractBashAccessedPaths(rec.command, args.cwd);
    accessedPaths.push(...bash.paths);
    selfKnownAgentsPaths.push(...bash.selfKnown);
  }
  return { accessedPaths, selfKnownAgentsPaths };
}

function collectSubdirsBelowRoot(dir: string, canonicalRoot: string): string[] {
  if (!isWithinRoot(dir, canonicalRoot) || dir === canonicalRoot) return [];
  const chain: string[] = [];
  let cur = dir;
  while (cur !== canonicalRoot && isWithinRoot(cur, canonicalRoot)) {
    chain.push(cur);
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return chain.reverse();
}

function readBoundedInstructionFile(
  canonicalPath: string,
  remainingBytes: number,
): { readonly content: string; readonly bytes: number; readonly truncated: boolean; readonly hash: string } | null {
  const cap = Math.min(MAX_NESTED_AGENTS_FILE_BYTES, remainingBytes);
  if (cap <= 0) return null;
  let fd: number | undefined;
  try {
    fd = openSync(canonicalPath, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return null;
    const toRead = Math.min(st.size, cap + 1);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, 0);
    if (bytesRead <= 0) return null;
    const truncated = bytesRead > cap || st.size > cap;
    const usedBytes = Math.min(bytesRead, cap);
    const decoder = new StringDecoder("utf8");
    const content = decoder.write(buf.subarray(0, usedBytes)).trim();
    if (!content) return null;
    return { content, bytes: usedBytes, truncated, hash: hashNestedAgentsPayload(st.size, content) };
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
 * Discovers undisclosed `AGENTS.md` / `CLAUDE.md` files strictly under `cwd`
 * along the ancestor chain of `accessedPaths`.
 */
export function discoverUndisclosedNestedAgentsFiles(args: {
  readonly accessedPaths: readonly string[];
  readonly cwd: string;
  readonly disclosedCanonicalPaths: ReadonlySet<string>;
  readonly selfKnownCanonicalPaths?: ReadonlySet<string>;
}): DiscoveredNestedAgentsFile[] {
  const canonicalRoot = safeRealpath(args.cwd);
  if (!canonicalRoot || args.accessedPaths.length === 0) return [];

  const candidateDirs = new Set<string>();
  for (const rawPath of args.accessedPaths) {
    const dir = nearestExistingDir(rawPath, canonicalRoot);
    if (dir) {
      for (const sub of collectSubdirsBelowRoot(dir, canonicalRoot)) candidateDirs.add(sub);
    }
  }

  const discovered: DiscoveredNestedAgentsFile[] = [];
  const seenInBatch = new Set<string>();
  let remainingBytes = MAX_NESTED_AGENTS_TURN_BYTES;

  for (const dir of [...candidateDirs].sort()) {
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
    "Additional repository instructions found in accessed subdirectories (apply when working in these paths):",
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
 * strictly beneath `cwd` so `/refresh` and `/reload` can detect later edits accurately.
 */
export function snapshotSelfKnownNestedAgentsFiles(
  canonicalPaths: readonly string[],
  cwd: string,
): DisclosedNestedAgentsFileRecord[] {
  const canonicalRoot = safeRealpath(cwd);
  if (!canonicalRoot || canonicalPaths.length === 0) return [];
  const out: DisclosedNestedAgentsFileRecord[] = [];
  const seen = new Set<string>();
  for (const candidate of canonicalPaths) {
    const canonical = safeRealpath(candidate);
    if (!canonical || seen.has(canonical)) continue;
    if (!isWithinRoot(canonical, canonicalRoot) || dirname(canonical) === canonicalRoot) continue;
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
