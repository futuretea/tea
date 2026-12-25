/**
 * On-demand discovery of nested subdirectory `AGENTS.md` / `CLAUDE.md` files
 * strictly beneath the session workspace root (`cwd`). Pi's startup loader walks
 * upward from `cwd` for ancestor instructions; this module discovers deeper
 * package-level instructions lazily as tools read/edit/search/list subdirectories,
 * delivering them via KV-cache-safe append-only `<system-reminder>` blocks.
 */

import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseCommandHead, splitShellSegments } from "../shell-parser.js";

export const NESTED_AGENTS_DISCLOSED_ENTRY_TYPE = "tea-agents-md-disclosed";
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
): { readonly content: string; readonly bytes: number; readonly truncated: boolean } | null {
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
    return { content, bytes: usedBytes, truncated };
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
    file: { canonicalPath: canonical, relativePath: rel, content: loaded.content, truncated: loaded.truncated },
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
