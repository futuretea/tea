import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Minimatch } from "minimatch";
import type { ProtectedPathRule } from "./config-layers.js";
import {
  COMMAND_WRAPPER_BINS,
  GIT_GLOBAL_VALUE_FLAGS,
  applyCdSegment,
  collectWriterPathCandidates,
  extractFindExecCommands,
  extractGitSubcommand,
  extractNestedShellCommand,
  extractRedirectionTargets,
  extractWrapperChdir,
  isSedCommandMutating,
  parseCommandHead,
  splitShellSegments,
  splitShellSteps,
  tokenizeSegment,
} from "./guard/shell-parser.js";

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

function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isGitFileMutation(args: string[]): boolean {
  const parsed = extractGitSubcommand(args);
  return parsed?.subcommand === "rm" || parsed?.subcommand === "mv";
}

function hasFlagBeforeStop(
  args: string[],
  stopAtPositional: boolean,
  matcher: (arg: string) => boolean,
  valueFlags?: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (matcher(arg)) return true;
    if (valueFlags?.has(arg)) {
      i += 1;
      continue;
    }
    if (stopAtPositional && !arg.startsWith("-")) break;
  }
  return false;
}

const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file"]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "-m", "-Q"]);
const RUBY_VALUE_FLAGS = new Set(["-r", "-I", "-C", "-E", "-F", "-K", "-x"]);
const PERL_VALUE_FLAGS = new Set(["-I", "-M", "-m", "-x"]);
const VERSIONED_PYTHON_BIN_RE = /^python\d+(?:\.\d+)*$/;

function isAwkInplaceWriter(args: string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if (a === "-iinplace" || a === "--include=inplace" || ((a === "-i" || a === "--include") && args[i + 1] === "inplace")) {
      return true;
    }
  }
  return false;
}

function isNodeEvalFlag(arg: string): boolean {
  return (
    arg === "-e" ||
    arg === "-p" ||
    arg === "--eval" ||
    arg === "--print" ||
    arg.startsWith("--eval=") ||
    arg.startsWith("--print=")
  );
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
    if (isProtectedSegmentWriter(head, depth + 1)) return true;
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

const WRITER_PREDICATES: ReadonlyMap<string, (args: string[], depth: number) => boolean> = new Map<
  string,
  (args: string[], depth: number) => boolean
>([
  ["git", isGitFileMutation],
  ["find", isFindWriter],
  ["dd", (args) => args.some((a) => a.startsWith("of="))],
  ["sed", isSedCommandMutating],
  ["awk", isAwkInplaceWriter],
  ["gawk", isAwkInplaceWriter],
  [
    "perl",
    (args) =>
      hasFlagBeforeStop(
        args,
        true,
        (arg) => arg === "--in-place" || arg.startsWith("--in-place=") || /^-[A-Za-z]*[ieE]/.test(arg),
        PERL_VALUE_FLAGS,
      ),
  ],
  ["node", (args) => hasFlagBeforeStop(args, true, isNodeEvalFlag, NODE_VALUE_FLAGS)],
  ["python", (args) => hasFlagBeforeStop(args, true, (arg) => arg.startsWith("-c"), PYTHON_VALUE_FLAGS)],
  ["python3", (args) => hasFlagBeforeStop(args, true, (arg) => arg.startsWith("-c"), PYTHON_VALUE_FLAGS)],
  ["ruby", (args) => hasFlagBeforeStop(args, true, (arg) => /^-[A-Za-z]*[ei]/.test(arg), RUBY_VALUE_FLAGS)],
]);

export function isProtectedSegmentWriter(head: { bin: string; args: string[] }, depth = 0): boolean {
  if (depth > 3) return true;
  if (DIRECT_WRITER_BINS.has(head.bin)) return true;
  const predicate = WRITER_PREDICATES.get(head.bin);
  if (predicate) return predicate(head.args, depth);
  if (VERSIONED_PYTHON_BIN_RE.test(head.bin)) {
    return hasFlagBeforeStop(head.args, true, (arg) => arg.startsWith("-c"), PYTHON_VALUE_FLAGS);
  }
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
  let cached = dotMinimatchCache.get(glob);
  if (cached) return cached;
  cached = new Minimatch(glob, { dot: true });
  if (dotMinimatchCache.size >= MAX_MINIMATCH_CACHE) {
    const oldest = dotMinimatchCache.keys().next().value;
    if (oldest !== undefined) dotMinimatchCache.delete(oldest);
  }
  dotMinimatchCache.set(glob, cached);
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

function matchesProtectedDirectory(
  rawDir: string,
  rule: ProtectedPathRule,
  cwd?: string,
  matchBaseCwd?: string,
): boolean {
  const cleaned = rawDir.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  if (!cleaned || cleaned.startsWith("-")) return false;
  if (matchesProtectedPath(`${cleaned}/__tea_dir_probe__`, rule, cwd, matchBaseCwd)) return true;

  const prefix = extractRuleStaticPrefix(rule.glob);
  if (!prefix) return false;
  if (isDirPrefixAncestor(toPosixPath(cleaned), prefix)) return true;
  if (!cwd) return false;
  const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
  const canonicalAbs = canonicalizePathBestEffort(abs);
  for (const base of matchBaseCwd && matchBaseCwd !== cwd ? [cwd, matchBaseCwd] : [cwd]) {
    if (isDirPrefixAncestor(toPosixPath(relative(base, abs)), prefix)) return true;
    if (isDirPrefixAncestor(toPosixPath(relative(canonicalizePathBestEffort(base), canonicalAbs)), prefix)) return true;
  }
  return false;
}

function matchesDynamicCwdCandidate(candidate: string, rule: ProtectedPathRule): boolean {
  if (!candidate || candidate.startsWith("-") || isAbsolute(candidate)) return false;
  const posixCand = toPosixPath(candidate).replace(/\/+$/, "");
  const posixGlob = toPosixPath(rule.glob);
  if (getCompiledDotMinimatch(posixGlob).match(posixCand)) return true;
  const globBase = basename(posixGlob);
  if (!/[*?[\]{}]/.test(globBase) && basename(posixCand) === globBase) return true;
  return false;
}

function matchCandidateAgainstRules(
  candidate: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  fileMatcher: ProtectedPathFileMatcher,
  cwd: string | undefined,
  matchBaseCwd: string | undefined,
  options: { checkDir: boolean; dynamicCwd: boolean },
): ProtectedPathRule | null {
  const direct = fileMatcher.match(candidate);
  if (direct) return direct;
  for (const rule of rules) {
    if (options.checkDir && matchesProtectedDirectory(candidate, rule, cwd, matchBaseCwd)) return rule;
    if (options.dynamicCwd && matchesDynamicCwdCandidate(candidate, rule)) return rule;
  }
  return null;
}

function findRedirectionProtectedHit(
  segment: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  getFileMatcher: (targetCwd: string | undefined) => ProtectedPathFileMatcher,
  cwd: string | undefined,
  matchBaseCwd: string | undefined,
  dynamicCwd: boolean,
): ProtectedPathRule | null {
  const targets = extractRedirectionTargets(segment).filter((target) => target !== "/dev/null");
  if (targets.length === 0) return null;
  const fileMatcher = getFileMatcher(cwd);
  for (const target of targets) {
    const hit = matchCandidateAgainstRules(target, rules, fileMatcher, cwd, matchBaseCwd, { checkDir: false, dynamicCwd });
    if (hit) return hit;
  }
  return null;
}

function findWriterCandidateProtectedHit(
  segment: string,
  head: { bin: string; args: string[] },
  rules: ReadonlyArray<ProtectedPathRule>,
  getFileMatcher: (targetCwd: string | undefined) => ProtectedPathFileMatcher,
  cwd: string | undefined,
  matchBaseCwd: string | undefined,
  dynamicCwd: boolean,
): ProtectedPathRule | null {
  const candidates = collectWriterPathCandidates(segment);
  if (candidates.length === 0) return null;
  const checkDir = isDirectoryMutatorHead(head);
  const fileMatcher = getFileMatcher(cwd);
  for (const candidate of candidates) {
    const hit = matchCandidateAgainstRules(candidate, rules, fileMatcher, cwd, matchBaseCwd, { checkDir, dynamicCwd });
    if (hit) return hit;
  }
  return null;
}

function findProtectedPathHitInSegment(
  segment: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  getFileMatcher: (targetCwd: string | undefined) => ProtectedPathFileMatcher,
  segCwd: string | undefined,
  depth: number,
  matchBaseCwd: string | undefined,
  dynamicCwd: boolean,
): { hit: ProtectedPathRule | null; head: { bin: string; args: string[]; wrappedInSubprocess?: boolean } | null } {
  const head = parseCommandHead(segment);
  if (!head) return { hit: null, head: null };
  const nestedCmd = extractNestedShellCommand(head.bin, head.args);
  if (nestedCmd) {
    return { hit: findProtectedPathHitInCommand(nestedCmd, rules, segCwd, depth + 1, matchBaseCwd, dynamicCwd), head };
  }
  if (head.bin === "find") {
    for (const execCmd of extractFindExecCommands(head.args)) {
      const execHit = findProtectedPathHitInCommand(execCmd, rules, segCwd, depth + 1, matchBaseCwd, dynamicCwd);
      if (execHit) return { hit: execHit, head };
    }
  }
  if (!isProtectedSegmentWriter(head, depth)) return { hit: null, head };
  return { hit: findWriterCandidateProtectedHit(segment, head, rules, getFileMatcher, segCwd, matchBaseCwd, dynamicCwd), head };
}

function createCwdFileMatcherLookup(
  rules: ReadonlyArray<ProtectedPathRule>,
  effectivePolicyBase: string | undefined,
): (targetCwd: string | undefined) => ProtectedPathFileMatcher {
  const matcherByCwd = new Map<string, ProtectedPathFileMatcher>();
  return (targetCwd: string | undefined): ProtectedPathFileMatcher => {
    const key = targetCwd ?? "";
    let cached = matcherByCwd.get(key);
    if (!cached) {
      cached = createProtectedPathFileMatcher(rules, targetCwd, effectivePolicyBase);
      matcherByCwd.set(key, cached);
    }
    return cached;
  };
}

export function findProtectedPathHitInCommand(
  command: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  depth = 0,
  matchBaseCwd?: string,
  inheritedDynamicCwd = false,
): ProtectedPathRule | null {
  if (rules.length === 0) return null;
  if (depth > 3) return NESTED_DEPTH_FAIL_CLOSED_RULE;

  let currentCwd = cwd;
  let dynamicCwd = inheritedDynamicCwd;
  const dirStack: string[] = [];
  const effectivePolicyBase = matchBaseCwd ?? cwd;
  const getFileMatcher = createCwdFileMatcherLookup(rules, effectivePolicyBase);

  for (const step of splitShellSteps(command)) {
    if (step.kind === "subshell") {
      const subHit = findProtectedPathHitInCommand(
        step.raw,
        rules,
        currentCwd,
        depth + 1,
        effectivePolicyBase,
        dynamicCwd,
      );
      if (subHit) return subHit;
      continue;
    }
    const segment = step.text;
    const redirHit = findRedirectionProtectedHit(segment, rules, getFileMatcher, currentCwd, effectivePolicyBase, dynamicCwd);
    if (redirHit) return redirHit;

    const chdir = currentCwd ? extractWrapperChdir(segment, currentCwd) : { cwd: undefined, dynamic: false };
    const segCwd = chdir.cwd;
    const segDynamic = dynamicCwd || chdir.dynamic;

    const { hit, head } = findProtectedPathHitInSegment(
      segment,
      rules,
      getFileMatcher,
      segCwd,
      depth,
      effectivePolicyBase,
      segDynamic,
    );
    if (hit) return hit;

    if (head && currentCwd) {
      const cdUpdate = applyCdSegment(head, currentCwd, dirStack);
      if (cdUpdate) {
        currentCwd = cdUpdate.cwd;
        dynamicCwd = dynamicCwd || cdUpdate.dynamic;
      }
    }
  }
  return null;
}

export function formatProtectedPathBlockReason(rule: ProtectedPathRule): string {
  const base = `[guard-protected-paths] Direct write/delete to protected path matching "${rule.glob}" is not allowed.`;
  return rule.reason ? `${base} ${rule.reason}` : base;
}
