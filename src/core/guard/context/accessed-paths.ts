/**
 * Shared workspace path extraction and canonical root-confinement helpers
 * for lazy `AGENTS.md`/`CLAUDE.md` and `REVIEW.md`/`CONTRACT.md` disclosure.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { parseCommandHead, splitShellSegments } from "../shell-parser.js";
import { BATCH_EDIT_TOOL_NAME, extractBatchEditFilePaths } from "../tool-call/batch-edit.js";

export const NESTED_AGENTS_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
export const REVIEW_CONTRACT_FILENAME = "REVIEW.md";
export const ARCH_CONTRACT_FILENAME = "CONTRACT.md";

const NESTED_AGENTS_NAME_SET = new Set<string>(NESTED_AGENTS_FILENAMES);
const REPO_CONTRACT_NAME_SET = new Set<string>([REVIEW_CONTRACT_FILENAME, ARCH_CONTRACT_FILENAME]);
const FILE_ACCESS_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls"]);
const FILE_DIRECT_TOOLS = new Set(["read", "edit", "write"]);
const BASH_READ_FILE_BINS = new Set(["cat", "head", "tail", "sed", "less", "bat"]);
const BASH_LIST_ONLY_BINS = new Set(["ls", "tree", "find", "fd", "exa", "eza", "lsd"]);
const BASH_INSPECTION_BINS = new Set([
  "ls", "tree", "find", "fd", "rg", "grep", "cat", "head", "tail", "sed", "less", "bat", "exa", "eza", "lsd",
]);
const BASH_VALUE_FLAGS_BY_BIN: Readonly<Record<string, ReadonlySet<string>>> = {
  grep: new Set(["-e", "-f", "-m", "-A", "-B", "-C", "--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context"]),
  rg: new Set(["-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "--glob", "--type", "--type-not", "--regexp", "--file", "--max-count"]),
  sed: new Set(["-e", "-f", "--expression", "--file"]),
  head: new Set(["-n", "-c", "--lines", "--bytes"]),
  tail: new Set(["-n", "-c", "--lines", "--bytes"]),
  find: new Set(["-maxdepth", "-mindepth", "-name", "-iname", "-path", "-type", "-regex", "-newer"]),
  fd: new Set(["-d", "--max-depth", "-t", "--type", "-e", "--extension", "-E", "--exclude"]),
};
const BASH_PATTERN_SUPPLY_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  grep: new Set(["-e", "-f", "--regexp", "--file"]),
  rg: new Set(["-e", "-f", "--regexp", "--file"]),
  sed: new Set(["-e", "-f", "--expression", "--file"]),
};
const BASH_POSITIONAL_PATTERN_BINS = new Set(["grep", "rg", "sed"]);
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env",
]);
const GIT_READONLY_INSPECT_SUBCOMMANDS = new Set(["diff", "show", "status"]);

export function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

export function isWithinRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  if (canonicalTarget === canonicalRoot) return true;
  const prefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  return canonicalTarget.startsWith(prefix);
}

export function nearestExistingDir(rawPath: string, canonicalRoot: string): string | null {
  let cur = isAbsolute(rawPath) ? resolve(rawPath) : resolve(canonicalRoot, rawPath);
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

export function collectDirsInRoot(dir: string, canonicalRoot: string, includeRoot: boolean): string[] {
  if (!isWithinRoot(dir, canonicalRoot)) return [];
  if (dir === canonicalRoot) return includeRoot ? [canonicalRoot] : [];
  const chain: string[] = [];
  let cur = dir;
  while (cur !== canonicalRoot && isWithinRoot(cur, canonicalRoot)) {
    chain.push(cur);
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  if (includeRoot) chain.push(canonicalRoot);
  return chain.reverse();
}

function isStaticPathOperand(arg: string): boolean {
  if (!arg || arg === "-" || arg.startsWith("-")) return false;
  return !/[*?[\]$`~]/.test(arg);
}

function inspectFlagEffect(
  arg: string,
  valueFlags: ReadonlySet<string> | undefined,
  patternFlags: ReadonlySet<string> | undefined,
): { readonly consumesNext: boolean; readonly suppliesPattern: boolean } {
  if (valueFlags?.has(arg)) {
    return { consumesNext: true, suppliesPattern: Boolean(patternFlags?.has(arg)) };
  }
  if (arg.startsWith("--")) {
    const eq = arg.indexOf("=");
    const name = eq > 2 ? arg.slice(0, eq) : arg;
    return { consumesNext: false, suppliesPattern: Boolean(patternFlags?.has(name)) };
  }
  if (arg.length > 2 && arg.startsWith("-")) {
    for (let i = 1; i < arg.length; i += 1) {
      const shortFlag = `-${arg[i]}`;
      if (valueFlags?.has(shortFlag)) {
        return { consumesNext: i === arg.length - 1, suppliesPattern: Boolean(patternFlags?.has(shortFlag)) };
      }
    }
  }
  return { consumesNext: false, suppliesPattern: Boolean(patternFlags?.has(arg)) };
}

function extractInspectionOperands(bin: string, args: readonly string[], activeDir: string): string[] {
  const out: string[] = [];
  const valueFlags = BASH_VALUE_FLAGS_BY_BIN[bin];
  const patternFlags = BASH_PATTERN_SUPPLY_FLAGS[bin];
  let skipNext = false;
  let sawDoubleDash = false;
  let patternSkipped = !BASH_POSITIONAL_PATTERN_BINS.has(bin);
  for (const arg of args) {
    if (skipNext) { skipNext = false; continue; }
    if (!sawDoubleDash && arg === "--") { sawDoubleDash = true; continue; }
    if (!sawDoubleDash && arg.startsWith("-")) {
      const effect = inspectFlagEffect(arg, valueFlags, patternFlags);
      if (effect.suppliesPattern) patternSkipped = true;
      if (effect.consumesNext) skipNext = true;
      continue;
    }
    if (!patternSkipped) { patternSkipped = true; continue; }
    if (isStaticPathOperand(arg)) out.push(resolve(activeDir, arg));
  }
  return out;
}

function extractGitInspectPaths(args: readonly string[], activeDir: string): string[] {
  let effectiveDir = activeDir;
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx]!;
    if (arg === "-C" && idx + 1 < args.length) {
      const target = args[idx + 1]!;
      if (isStaticPathOperand(target)) effectiveDir = resolve(effectiveDir, target);
      idx += 2;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) { idx += 2; continue; }
    if (arg.startsWith("-")) { idx += 1; continue; }
    break;
  }
  const sub = args[idx];
  if (!sub || !GIT_READONLY_INSPECT_SUBCOMMANDS.has(sub)) return [];
  const out = [effectiveDir];
  let afterDoubleDash = false;
  for (const operand of args.slice(idx + 1)) {
    if (!afterDoubleDash && operand === "--") { afterDoubleDash = true; continue; }
    if (!isStaticPathOperand(operand)) continue;
    const candidate = resolve(effectiveDir, operand);
    if (afterDoubleDash || existsSync(candidate)) out.push(candidate);
  }
  return out;
}

function recordSelfKnownPath(
  absPath: string,
  selfKnownAgents: string[],
  selfKnownContracts: string[],
): void {
  const base = basename(absPath);
  const isAgent = NESTED_AGENTS_NAME_SET.has(base);
  const isContract = REPO_CONTRACT_NAME_SET.has(base);
  if (!isAgent && !isContract) return;
  const real = safeRealpath(absPath);
  if (!real) return;
  if (isAgent) selfKnownAgents.push(real);
  if (isContract) selfKnownContracts.push(real);
}

function extractBashAccessedPaths(command: string, cwd: string): {
  readonly paths: string[];
  readonly selfKnownAgents: string[];
  readonly selfKnownContracts: string[];
  readonly hasNonListAccess: boolean;
} {
  const paths: string[] = [];
  const selfKnownAgents: string[] = [];
  const selfKnownContracts: string[] = [];
  let hasNonListAccess = false;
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
    if (head.bin === "git") {
      const gitPaths = extractGitInspectPaths(head.args, activeDir);
      if (gitPaths.length > 0) {
        paths.push(...gitPaths);
        hasNonListAccess = true;
      }
      continue;
    }
    if (!BASH_INSPECTION_BINS.has(head.bin)) continue;
    const operands = extractInspectionOperands(head.bin, head.args, activeDir);
    paths.push(...operands);
    if (!BASH_LIST_ONLY_BINS.has(head.bin)) hasNonListAccess = true;
    if (BASH_READ_FILE_BINS.has(head.bin)) {
      for (const operand of operands) recordSelfKnownPath(operand, selfKnownAgents, selfKnownContracts);
    }
  }
  return { paths, selfKnownAgents, selfKnownContracts, hasNonListAccess };
}

function isOnlyRootDirPaths(paths: readonly string[], cwd: string): boolean {
  const canonicalRoot = safeRealpath(cwd) ?? resolve(cwd);
  for (const p of paths) {
    const real = safeRealpath(p) ?? resolve(p);
    if (real !== canonicalRoot) return false;
  }
  return true;
}

function extractLensAccessedPaths(rec: Record<string, unknown>, cwd: string): string[] {
  const out: string[] = [];
  const pushRaw = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("-")) return;
    out.push(isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed));
  };
  pushRaw(rec.path);
  if (Array.isArray(rec.files)) {
    for (const file of rec.files) pushRaw(file);
  }
  if (typeof rec.target === "string") {
    const sepIdx = rec.target.indexOf("::");
    if (sepIdx > 0) pushRaw(rec.target.slice(0, sepIdx));
  }
  return out;
}

export interface AccessedToolPaths {
  readonly accessedPaths: string[];
  readonly selfKnownAgentsPaths: string[];
  readonly selfKnownContractPaths: string[];
  readonly bareRootListing: boolean;
}

function extractFileToolAccessPaths(
  toolName: string,
  rec: Record<string, unknown>,
  cwd: string,
): AccessedToolPaths {
  const accessedPaths: string[] = [];
  const selfKnownAgentsPaths: string[] = [];
  const selfKnownContractPaths: string[] = [];
  const isDirect = FILE_DIRECT_TOOLS.has(toolName);
  for (const key of ["path", "file_path", "dir", "directory"] as const) {
    const val = rec[key];
    if (typeof val !== "string" || !val.trim()) continue;
    const abs = isAbsolute(val.trim()) ? resolve(val.trim()) : resolve(cwd, val.trim());
    accessedPaths.push(abs);
    if (isDirect) {
      recordSelfKnownPath(abs, selfKnownAgentsPaths, selfKnownContractPaths);
    } else if (NESTED_AGENTS_NAME_SET.has(basename(abs))) {
      const real = safeRealpath(abs);
      if (real) selfKnownAgentsPaths.push(real);
    }
  }
  const bareRootListing =
    (toolName === "ls" || toolName === "find") &&
    (accessedPaths.length === 0 || isOnlyRootDirPaths(accessedPaths, cwd));
  return { accessedPaths, selfKnownAgentsPaths, selfKnownContractPaths, bareRootListing };
}

/**
 * Extracts workspace paths accessed by a completed tool event, canonical paths
 * of directly read/edited `AGENTS.md`/`CLAUDE.md` and `REVIEW.md`/`CONTRACT.md`
 * files, and whether the call was solely a bare root directory listing.
 */
export function extractAccessedPathsFromToolEvent(args: {
  readonly toolName: string;
  readonly input: unknown;
  readonly cwd: string;
}): AccessedToolPaths {
  if (!args.input || typeof args.input !== "object") {
    return {
      accessedPaths: [],
      selfKnownAgentsPaths: [],
      selfKnownContractPaths: [],
      bareRootListing: args.toolName === "ls" || args.toolName === "find",
    };
  }
  const rec = args.input as Record<string, unknown>;

  if (FILE_ACCESS_TOOLS.has(args.toolName)) {
    return extractFileToolAccessPaths(args.toolName, rec, args.cwd);
  }
  if (args.toolName === BATCH_EDIT_TOOL_NAME) {
    const accessedPaths: string[] = [];
    const selfKnownAgentsPaths: string[] = [];
    const selfKnownContractPaths: string[] = [];
    for (const rawPath of extractBatchEditFilePaths(rec)) {
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(args.cwd, trimmed);
      accessedPaths.push(abs);
      recordSelfKnownPath(abs, selfKnownAgentsPaths, selfKnownContractPaths);
    }
    return { accessedPaths, selfKnownAgentsPaths, selfKnownContractPaths, bareRootListing: false };
  }
  if (args.toolName === "lens") {
    return {
      accessedPaths: extractLensAccessedPaths(rec, args.cwd),
      selfKnownAgentsPaths: [],
      selfKnownContractPaths: [],
      bareRootListing: false,
    };
  }
  if ((args.toolName === "bash" || args.toolName === "powershell") && typeof rec.command === "string") {
    const bash = extractBashAccessedPaths(rec.command, args.cwd);
    return {
      accessedPaths: bash.paths,
      selfKnownAgentsPaths: bash.selfKnownAgents,
      selfKnownContractPaths: bash.selfKnownContracts,
      bareRootListing: !bash.hasNonListAccess && isOnlyRootDirPaths(bash.paths, args.cwd),
    };
  }
  return { accessedPaths: [], selfKnownAgentsPaths: [], selfKnownContractPaths: [], bareRootListing: false };
}
