import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Minimatch } from "minimatch";
import type { ProtectedPathRule } from "./config-schema.js";
import { hasAnsiCNulEscape } from "./guard/shell/shell-safety.js";
import {
  COMMAND_WRAPPER_BINS,
  GIT_GLOBAL_VALUE_FLAGS,
  collectWriterPathCandidates,
  extractFindExecCommands,
  extractGitSubcommand,
  extractNestedShellCommand,
  extractRedirectionTargets,
  parseCommandHead,
  splitShellSegments,
  tokenizeSegment,
} from "./guard/shell-parser.js";
import { hasUnsafeShellChars } from "./guard/terminal-sanitize.js";

export {
  COMMAND_WRAPPER_BINS,
  GIT_GLOBAL_VALUE_FLAGS,
  extractFindExecCommands,
  extractGitSubcommand,
  extractNestedShellCommand,
  extractRedirectionTargets,
  parseCommandHead,
  splitShellSegments,
  tokenizeSegment,
};

const DIRECT_WRITER_BINS = new Set([
  "rm",
  "unlink",
  "mv",
  "cp",
  "install",
  "ln",
  "tee",
  "touch",
  "truncate",
  "sponge",
  "set-content",
  "add-content",
  "out-file",
  "remove-item",
  "move-item",
  "copy-item",
]);

const DIR_MUTATOR_BINS = new Set(["rm", "rmdir", "mv", "remove-item", "move-item"]);

const NESTED_DEPTH_FAIL_CLOSED_RULE: ProtectedPathRule = {
  glob: "<nested-shell-depth-limit>",
  reason: "Nested shell depth limit exceeded while protectedPaths are active.",
  sourceLayer: "default",
};

const DANGLING_SYMLINK_FAIL_CLOSED_RULE: ProtectedPathRule = {
  glob: "<dangling-symlink>",
  reason: "Refusing path traversing a dangling or cyclic symlink while protectedPaths are active.",
  sourceLayer: "default",
};

const UNSAFE_SHELL_CONTROL_FAIL_CLOSED_RULE: ProtectedPathRule = {
  glob: "<unsafe-shell-controls>",
  reason: "Refusing shell command containing unsafe control, BiDi, or NUL characters while protectedPaths are active.",
  sourceLayer: "default",
};

export interface ShellWriteMatchContext {
  readonly kind: "redirection" | "writer_arg";
  readonly checkDir: boolean;
}

export function canonicalizePathBestEffort(filePath: string, depth = 0): string {
  if (depth > 16) return filePath;
  try {
    return realpathSync(filePath);
  } catch (err) {
    void err;
  }
  const suffix: string[] = [];
  let cur = resolve(filePath);
  while (true) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        const target = resolve(dirname(cur), readlinkSync(cur));
        return canonicalizePathBestEffort(suffix.length > 0 ? join(target, ...suffix) : target, depth + 1);
      }
      const real = realpathSync(cur);
      return suffix.length > 0 ? join(real, ...suffix) : real;
    } catch (err) {
      void err;
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) return filePath;
    suffix.unshift(basename(cur));
    cur = parent;
  }
}

/**
 * Returns true when `filePath` (or any existing ancestor prefix) is a dangling or
 * cyclic symlink whose target cannot be resolved with `realpathSync`.
 * Non-existent regular paths (ENOENT on lstat) return false.
 */
export function hasDanglingSymlinkInChain(filePath: string): boolean {
  let cur = resolve(filePath);
  for (let i = 0; i < 64; i += 1) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        try {
          realpathSync(cur);
        } catch {
          return true;
        }
      }
      return false;
    } catch (err) {
      void err;
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) return false;
    cur = parent;
  }
  return true;
}

function toPosixPath(p: string): string {
  return p.normalize("NFC").replace(/\\/g, "/").replace(/^\.\//, "");
}

function isGitFileMutation(args: string[]): boolean {
  const parsed = extractGitSubcommand(args);
  return parsed?.subcommand === "rm" || parsed?.subcommand === "mv";
}

function isSedInplaceWriter(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--expression=") || arg.startsWith("--file=")) continue;
    if (/^-[A-HJ-Za-dg-hj-z]*[ef]$/.test(arg)) {
      i += 1;
      continue;
    }
    if (/^(?:--in-place(?:=|$)|-[A-Za-dg-z]*[iI])/.test(arg)) return true;
  }
  return false;
}

function hasCommandWriterSegment(command: string, depth: number): boolean {
  if (depth > 3) return true;
  for (const seg of splitShellSegments(command)) {
    if (extractRedirectionTargets(seg).some((t) => t !== "/dev/null")) return true;
    const head = parseCommandHead(seg);
    if (!head) continue;
    const nested = extractNestedShellCommand(head.bin, head.args);
    if (nested) {
      if (hasCommandWriterSegment(nested, depth + 1)) return true;
      continue;
    }
    if (isExplicitFileWriterHead(head, depth + 1)) return true;
  }
  return false;
}

function isFindWriter(args: string[], depth: number): boolean {
  if (args.includes("-delete")) return true;
  for (const execCmd of extractFindExecCommands(args)) {
    if (hasCommandWriterSegment(execCmd, depth + 1)) return true;
  }
  return false;
}

export function isExplicitFileWriterHead(head: { bin: string; args: string[] }, depth = 0): boolean {
  if (depth > 3) return true;
  if (DIRECT_WRITER_BINS.has(head.bin)) return true;
  if (head.bin === "git") return isGitFileMutation(head.args);
  if (head.bin === "find") return isFindWriter(head.args, depth);
  if (head.bin === "dd") return head.args.some((a) => a.startsWith("of="));
  if (head.bin === "sed") return isSedInplaceWriter(head.args);
  return false;
}

export function isDirectoryMutatorHead(head: { bin: string; args: string[] }): boolean {
  if (DIR_MUTATOR_BINS.has(head.bin)) return true;
  if (head.bin === "find") return isFindWriter(head.args, 0);
  if (head.bin === "git") return isGitFileMutation(head.args);
  return false;
}

const MAX_MINIMATCH_CACHE = 512;
const dotMinimatchCache = new Map<string, Minimatch>();

function getCompiledDotMinimatch(glob: string): Minimatch {
  const normalizedGlob = glob.normalize("NFC");
  let cached = dotMinimatchCache.get(normalizedGlob);
  if (cached) return cached;
  cached = new Minimatch(normalizedGlob, { dot: true });
  if (dotMinimatchCache.size >= MAX_MINIMATCH_CACHE) {
    const oldest = dotMinimatchCache.keys().next().value;
    if (oldest !== undefined) dotMinimatchCache.delete(oldest);
  }
  dotMinimatchCache.set(normalizedGlob, cached);
  return cached;
}

function matchesPathRelativeToBase(abs: string, canonicalAbs: string, mm: Minimatch, base: string): boolean {
  const rel = toPosixPath(relative(base, abs));
  if (rel && !rel.startsWith("..") && mm.match(rel)) return true;
  const canonicalRel = toPosixPath(relative(canonicalizePathBestEffort(base), canonicalAbs));
  return Boolean(canonicalRel && !canonicalRel.startsWith("..") && mm.match(canonicalRel));
}

export function matchesProtectedPath(
  rawPath: string,
  rule: ProtectedPathRule,
  cwd?: string,
  matchBaseCwd?: string,
): boolean {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return false;
  const mm = getCompiledDotMinimatch(rule.glob);
  if (mm.match(toPosixPath(cleaned))) return true;
  if (!cwd) return false;
  const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
  if (hasDanglingSymlinkInChain(abs)) return true;
  const canonicalAbs = canonicalizePathBestEffort(abs);
  if (mm.match(toPosixPath(abs))) return true;
  if (mm.match(toPosixPath(canonicalAbs))) return true;
  if (matchesPathRelativeToBase(abs, canonicalAbs, mm, cwd)) return true;
  return Boolean(matchBaseCwd && matchBaseCwd !== cwd && matchesPathRelativeToBase(abs, canonicalAbs, mm, matchBaseCwd));
}

export interface ProtectedPathFileMatcher {
  match(rawPath: string, precomputedCanonicalAbs?: string): ProtectedPathRule | null;
}

interface CompiledProtectedRule {
  readonly rule: ProtectedPathRule;
  readonly matcher: Minimatch;
}

function collectCandidateRelativePaths(
  abs: string,
  canonicalAbs: string,
  base: string,
  canonicalBase: string,
  out: string[],
): void {
  const rel = toPosixPath(relative(base, abs));
  if (rel && !rel.startsWith("..")) out.push(rel);
  const canonicalRel = toPosixPath(relative(canonicalBase, canonicalAbs));
  if (canonicalRel && !canonicalRel.startsWith("..") && canonicalRel !== rel) out.push(canonicalRel);
}

function matchesCompiledRule(
  mm: Minimatch,
  posixCleaned: string,
  posixAbs: string | null,
  posixCanonicalAbs: string | null,
  relPaths: readonly string[],
): boolean {
  if (mm.match(posixCleaned)) return true;
  if (posixAbs && mm.match(posixAbs)) return true;
  if (posixCanonicalAbs && mm.match(posixCanonicalAbs)) return true;
  for (const rel of relPaths) {
    if (mm.match(rel)) return true;
  }
  return false;
}

interface MatcherBaseContext {
  readonly cwd?: string;
  readonly canonicalCwd?: string;
  readonly matchBaseCwd?: string;
  readonly canonicalMatchBase?: string;
}

function buildMatcherBaseContext(cwd?: string, matchBaseCwd?: string): MatcherBaseContext {
  if (!cwd) return {};
  const canonicalCwd = canonicalizePathBestEffort(cwd);
  if (!matchBaseCwd || matchBaseCwd === cwd) return { cwd, canonicalCwd };
  return { cwd, canonicalCwd, matchBaseCwd, canonicalMatchBase: canonicalizePathBestEffort(matchBaseCwd) };
}

function resolveCandidateForms(cleaned: string, base: MatcherBaseContext, precomputedCanonicalAbs?: string) {
  const posixCleaned = toPosixPath(cleaned);
  if (!base.cwd || !base.canonicalCwd) {
    return { posixCleaned, posixAbs: null, posixCanonicalAbs: null, relPaths: [] as string[] };
  }
  const abs = isAbsolute(cleaned) ? cleaned : resolve(base.cwd, cleaned);
  const canonicalAbs = precomputedCanonicalAbs ?? canonicalizePathBestEffort(abs);
  const relPaths: string[] = [];
  collectCandidateRelativePaths(abs, canonicalAbs, base.cwd, base.canonicalCwd, relPaths);
  if (base.matchBaseCwd && base.canonicalMatchBase) {
    collectCandidateRelativePaths(abs, canonicalAbs, base.matchBaseCwd, base.canonicalMatchBase, relPaths);
  }
  return { posixCleaned, posixAbs: toPosixPath(abs), posixCanonicalAbs: toPosixPath(canonicalAbs), relPaths };
}

export function createProtectedPathFileMatcher(
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  matchBaseCwd?: string,
): ProtectedPathFileMatcher {
  if (rules.length === 0) return { match: () => null };
  const compiled: CompiledProtectedRule[] = rules.map((rule) => ({
    rule,
    matcher: getCompiledDotMinimatch(rule.glob),
  }));
  const base = buildMatcherBaseContext(cwd, matchBaseCwd);

  return {
    match(rawPath: string, precomputedCanonicalAbs?: string): ProtectedPathRule | null {
      const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
      if (!cleaned) return null;
      if (base.cwd) {
        const abs = isAbsolute(cleaned) ? cleaned : resolve(base.cwd, cleaned);
        if (hasDanglingSymlinkInChain(abs)) return DANGLING_SYMLINK_FAIL_CLOSED_RULE;
      }
      const forms = resolveCandidateForms(cleaned, base, precomputedCanonicalAbs);
      for (const entry of compiled) {
        if (matchesCompiledRule(entry.matcher, forms.posixCleaned, forms.posixAbs, forms.posixCanonicalAbs, forms.relPaths)) {
          return entry.rule;
        }
      }
      return null;
    },
  };
}

export function findProtectedPathHitForFile(
  rawPath: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  matchBaseCwd?: string,
): ProtectedPathRule | null {
  if (rules.length === 0) return null;
  if (cwd) {
    const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
    if (cleaned) {
      const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
      if (hasDanglingSymlinkInChain(abs)) return DANGLING_SYMLINK_FAIL_CLOSED_RULE;
    }
  }
  if (rules.length === 1) {
    const only = rules[0]!;
    return matchesProtectedPath(rawPath, only, cwd, matchBaseCwd) ? only : null;
  }
  return createProtectedPathFileMatcher(rules, cwd, matchBaseCwd).match(rawPath);
}

function extractRuleStaticPrefix(glob: string): string | null {
  const parts = toPosixPath(glob).split("/").filter(Boolean);
  const staticParts: string[] = [];
  for (const part of parts) {
    if (/[*?[\]{}!]/.test(part)) break;
    staticParts.push(part);
  }
  return staticParts.length > 0 ? staticParts.join("/") : null;
}

function isDirPrefixAncestor(dirRel: string, rulePrefix: string): boolean {
  const norm = dirRel.replace(/\/+$/, "");
  if (!norm || norm === "." || norm.startsWith("..")) return false;
  return rulePrefix === norm || rulePrefix.startsWith(`${norm}/`);
}

function collectDirectoryRelPaths(abs: string | undefined, canonicalAbs: string | undefined, base: MatcherBaseContext): string[] {
  const dirRels: string[] = [];
  if (!abs || !canonicalAbs || !base.cwd || !base.canonicalCwd) return dirRels;
  collectCandidateRelativePaths(abs, canonicalAbs, base.cwd, base.canonicalCwd, dirRels);
  if (base.matchBaseCwd && base.canonicalMatchBase) {
    collectCandidateRelativePaths(abs, canonicalAbs, base.matchBaseCwd, base.canonicalMatchBase, dirRels);
  }
  return dirRels;
}

function matchesProtectedDirectoryFast(
  cleaned: string,
  abs: string | undefined,
  canonicalAbs: string | undefined,
  fileMatcher: ProtectedPathFileMatcher,
  compiledDirs: ReadonlyArray<{ readonly rule: ProtectedPathRule; readonly prefix: string | null }>,
  base: MatcherBaseContext,
): ProtectedPathRule | null {
  if (!cleaned || cleaned.startsWith("-")) return null;
  const probeCanonical = canonicalAbs ? `${canonicalAbs}/__tea_dir_probe__` : undefined;
  const probeHit = fileMatcher.match(`${cleaned}/__tea_dir_probe__`, probeCanonical);
  if (probeHit) return probeHit;

  const posixCleaned = toPosixPath(cleaned);
  const dirRels = collectDirectoryRelPaths(abs, canonicalAbs, base);
  for (const { rule, prefix } of compiledDirs) {
    if (!prefix) continue;
    if (isDirPrefixAncestor(posixCleaned, prefix) || dirRels.some((rel) => isDirPrefixAncestor(rel, prefix))) return rule;
  }
  return null;
}

function findSegmentWriteTargetHit<T>(
  segment: string,
  matchCandidate: (candidate: string, ctx: ShellWriteMatchContext) => T | null,
  onDepthLimit: () => T,
  depth: number,
  onUnsafeChars?: () => T,
): T | null {
  for (const target of extractRedirectionTargets(segment)) {
    if (target === "/dev/null") continue;
    const hit = matchCandidate(target, { kind: "redirection", checkDir: false });
    if (hit !== null) return hit;
  }
  const head = parseCommandHead(segment);
  if (!head) return null;
  const nestedCmd = extractNestedShellCommand(head.bin, head.args);
  if (nestedCmd) {
    return findShellWriteTargetHit(nestedCmd, matchCandidate, onDepthLimit, depth + 1, onUnsafeChars);
  }
  if (head.bin === "find") {
    for (const execCmd of extractFindExecCommands(head.args)) {
      const execHit = findShellWriteTargetHit(execCmd, matchCandidate, onDepthLimit, depth + 1, onUnsafeChars);
      if (execHit !== null) return execHit;
    }
  }
  if (!isExplicitFileWriterHead(head, depth)) return null;
  const checkDir = isDirectoryMutatorHead(head);
  for (const candidate of collectWriterPathCandidates(segment)) {
    const hit = matchCandidate(candidate, { kind: "writer_arg", checkDir });
    if (hit !== null) return hit;
  }
  return null;
}

export function findShellWriteTargetHit<T>(
  command: string,
  matchCandidate: (candidate: string, ctx: ShellWriteMatchContext) => T | null,
  onDepthLimit: () => T,
  depth = 0,
  onUnsafeChars?: () => T,
): T | null {
  if (depth > 3) return onDepthLimit();
  if (onUnsafeChars && (hasUnsafeShellChars(command) || hasAnsiCNulEscape(command))) {
    return onUnsafeChars();
  }
  for (const segment of splitShellSegments(command)) {
    const hit = findSegmentWriteTargetHit(segment, matchCandidate, onDepthLimit, depth, onUnsafeChars);
    if (hit !== null) return hit;
  }
  return null;
}

export function findProtectedPathHitInCommand(
  command: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  depth = 0,
  matchBaseCwd?: string,
): ProtectedPathRule | null {
  if (rules.length === 0) return null;
  const effectivePolicyBase = matchBaseCwd ?? cwd;
  const fileMatcher = createProtectedPathFileMatcher(rules, cwd, effectivePolicyBase);
  const base = buildMatcherBaseContext(cwd, effectivePolicyBase);
  const compiledDirs = rules.map((rule) => ({ rule, prefix: extractRuleStaticPrefix(rule.glob) }));
  return findShellWriteTargetHit(
    command,
    (candidate, ctx) => {
      const cleaned = candidate.trim().replace(/^["']|["']$/g, "");
      if (!cleaned) return null;
      const abs = cwd ? (isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned)) : undefined;
      const canonicalAbs = abs ? canonicalizePathBestEffort(abs) : undefined;
      const direct = fileMatcher.match(cleaned, canonicalAbs);
      if (direct) return direct;
      if (!ctx.checkDir) return null;
      const dirCleaned = cleaned.replace(/\/+$/, "");
      return matchesProtectedDirectoryFast(dirCleaned, abs, canonicalAbs, fileMatcher, compiledDirs, base);
    },
    () => NESTED_DEPTH_FAIL_CLOSED_RULE,
    depth,
    () => UNSAFE_SHELL_CONTROL_FAIL_CLOSED_RULE,
  );
}

export function formatProtectedPathBlockReason(rule: ProtectedPathRule): string {
  const base = `[guard-protected-paths] Direct write/delete to protected path matching "${rule.glob}" is not allowed.`;
  return rule.reason ? `${base} ${rule.reason}` : base;
}
