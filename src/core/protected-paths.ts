import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { minimatch } from "minimatch";
import type { ProtectedPathRule } from "./config-layers.js";

export const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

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

export const COMMAND_WRAPPER_BINS = new Set(["env", "command", "sudo", "exec", "nohup", "nice", "time", "timeout"]);
const SHELL_RUNNER_BINS = new Set(["sh", "bash", "zsh", "dash", "ksh", "pwsh", "powershell"]);
const POSIX_SHELL_VALUE_FLAGS = new Set(["-o", "+o", "--rcfile", "--init-file"]);

const WRAPPER_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["sudo", new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U", "--user", "--group", "--chdir", "--prompt"])],
  ["env", new Set(["-u", "-C", "--unset", "--chdir"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["exec", new Set(["-a"])],
  ["timeout", new Set(["-k", "-s", "--kill-after", "--signal"])],
]);

const NESTED_DEPTH_FAIL_CLOSED_RULE: ProtectedPathRule = {
  glob: "<nested-shell-depth-limit>",
  reason: "Nested shell depth limit exceeded while protectedPaths are active.",
  sourceLayer: "default",
};

function readQuotedRedirToken(segment: string, start: number, quote: string): { target: string; nextIdx: number } {
  let out = "";
  let j = start + 1;
  while (j < segment.length && segment[j] !== quote) {
    if (quote === '"' && segment[j] === "\\" && j + 1 < segment.length) j += 1;
    out += segment[j] ?? "";
    j += 1;
  }
  return { target: out, nextIdx: segment[j] === quote ? j + 1 : j };
}

function readRedirToken(segment: string, start: number): { target: string; nextIdx: number } {
  let j = start;
  while (j < segment.length && (segment[j] === " " || segment[j] === "\t")) j += 1;
  const first = segment[j] ?? "";
  if (!first) return { target: "", nextIdx: j };
  if (first === "'" || first === '"') return readQuotedRedirToken(segment, j, first);

  let out = "";
  while (j < segment.length && !/[\s"'`;&|<>)}]/.test(segment[j] ?? "")) {
    out += segment[j] ?? "";
    j += 1;
  }
  return { target: out, nextIdx: j };
}

function consumeRedirOperator(segment: string, gtIndex: number): number | null {
  const next = segment[gtIndex + 1] ?? "";
  if (next === ">" || next === "|") return gtIndex + 2;
  if (next === "&") {
    const afterAmp = segment.slice(gtIndex + 2).trimStart();
    return /^(?:\d|-)/.test(afterAmp) ? null : gtIndex + 2;
  }
  return gtIndex + 1;
}

interface RedirScanState {
  quote: "'" | '"' | null;
  escaped: boolean;
}

function advanceRedirScanMeta(ch: string, state: RedirScanState): boolean {
  if (state.escaped) { state.escaped = false; return true; }
  if (ch === "\\" && state.quote !== "'") { state.escaped = true; return true; }
  if (state.quote) { if (ch === state.quote) state.quote = null; return true; }
  if (ch === "'" || ch === '"') { state.quote = ch; return true; }
  return false;
}

function isClosingDoubleBracketAt(text: string, i: number): boolean {
  if (text[i] !== "]" || text[i + 1] !== "]") return false;
  const prev = text[i - 1] ?? "";
  const after = text[i + 2] ?? "";
  return /\s/.test(prev) && (!after || /[\s;&|<>#)]/.test(after));
}

function stripLeadingDoubleBracketBody(segment: string): string {
  const trimmed = segment.trimStart();
  if (!/^(\[\[)(?:\s|$)/.test(trimmed)) return segment;

  const state: RedirScanState = { quote: null, escaped: false };
  for (let i = 2; i < trimmed.length; i += 1) {
    if (advanceRedirScanMeta(trimmed[i] ?? "", state)) continue;
    if (isClosingDoubleBracketAt(trimmed, i)) {
      return trimmed.slice(i + 2);
    }
  }
  return segment;
}

export function extractRedirectionTargets(segment: string): string[] {
  const scannable = stripLeadingDoubleBracketBody(segment);
  const targets: string[] = [];
  const state: RedirScanState = { quote: null, escaped: false };

  for (let i = 0; i < scannable.length; i += 1) {
    const ch = scannable[i] ?? "";
    if (advanceRedirScanMeta(ch, state)) continue;
    if (ch === "#" && (i === 0 || /\s/.test(scannable[i - 1] ?? ""))) break;
    if (ch !== ">") continue;

    const afterOp = consumeRedirOperator(scannable, i);
    if (afterOp === null) { i += 1; continue; }
    const { target, nextIdx } = readRedirToken(scannable, afterOp);
    if (target && !target.startsWith("&")) targets.push(target);
    i = Math.max(i, nextIdx - 1);
  }
  return targets;
}

interface SegmentScanState {
  current: string;
  inSingle: boolean;
  inDouble: boolean;
  escaped: boolean;
}

function consumeQuoteOrEscape(ch: string, state: SegmentScanState): boolean {
  if (state.escaped) {
    state.current += ch;
    state.escaped = false;
    return true;
  }
  if (ch === "\\" && !state.inSingle) {
    state.current += ch;
    state.escaped = true;
    return true;
  }
  if (ch === "'" && !state.inDouble) {
    state.inSingle = !state.inSingle;
    state.current += ch;
    return true;
  }
  if (ch === '"' && !state.inSingle) {
    state.inDouble = !state.inDouble;
    state.current += ch;
    return true;
  }
  return false;
}

function consumeDollarSubshell(command: string, start: number): { end: number; raw: string; inner: string[] } {
  let depth = 1;
  let j = start + 2;
  const subState: SegmentScanState = { current: "", inSingle: false, inDouble: false, escaped: false };
  while (j < command.length && depth > 0) {
    const sc = command[j] ?? "";
    j += 1;
    if (consumeQuoteOrEscape(sc, subState)) continue;
    if (!subState.inSingle && !subState.inDouble) {
      if (sc === "(") depth += 1;
      else if (sc === ")") depth -= 1;
    }
    if (depth > 0) subState.current += sc;
  }
  const inner = subState.current.trim() ? splitShellSegments(subState.current) : [];
  return { end: j - 1, raw: command.slice(start, j), inner };
}

function consumeBacktickSubshell(command: string, start: number): { end: number; raw: string; inner: string[] } | null {
  const end = command.indexOf("`", start + 1);
  if (end <= start) return null;
  const sub = command.slice(start + 1, end);
  return { end, raw: command.slice(start, end + 1), inner: splitShellSegments(sub) };
}

function consumeSubshell(command: string, start: number): { end: number; raw: string; inner: string[] } | null {
  const ch = command[start] ?? "";
  if (ch === "$" && (command[start + 1] ?? "") === "(") {
    return consumeDollarSubshell(command, start);
  }
  if (ch === "`") {
    return consumeBacktickSubshell(command, start);
  }
  return null;
}

function matchSegmentDelimiter(prev: string, ch: string, next: string): number {
  if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) return 2;
  if (ch === ";" || ch === "\n" || ch === "\r") return 1;
  // Pipe '|' separator (exclude '>|' noclobber redirection).
  if (ch === "|" && prev !== ">") return 1;
  // Single '&' background separator (exclude redirections like '>&', '&>', '2>&1', '<&').
  if (ch === "&" && prev !== ">" && prev !== "<" && next !== ">") return 1;
  return 0;
}

export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  const state: SegmentScanState = { current: "", inSingle: false, inDouble: false, escaped: false };

  const pushCurrent = () => {
    const trimmed = state.current.trim();
    if (trimmed) segments.push(trimmed);
    state.current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (consumeQuoteOrEscape(ch, state)) continue;

    if (!state.inSingle) {
      // Extract $(...) and backtick subshell bodies (executable in both unquoted and double-quoted POSIX shell)
      const sub = consumeSubshell(command, i);
      if (sub) {
        segments.push(...sub.inner);
        state.current += sub.raw;
        i = sub.end;
        continue;
      }
    }

    if (!state.inSingle && !state.inDouble) {
      const prev = i > 0 ? (command[i - 1] ?? "") : "";
      const delimLen = matchSegmentDelimiter(prev, ch, next);
      if (delimLen > 0) {
        pushCurrent();
        i += delimLen - 1;
        continue;
      }
    }

    state.current += ch;
  }
  pushCurrent();
  return segments;
}

export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(segment)) !== null) {
    const token = match[1] !== undefined
      ? match[1].replace(/\\(["\\$`])/g, "$1")
      : (match[2] ?? match[3] ?? "");
    tokens.push(token);
  }
  return tokens;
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

function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function skipLeadingRedirToken(tokens: string[], idx: number): number {
  const tok = tokens[idx] ?? "";
  if (/^(?:\d+)?(?:>>?|>\||<|<>|&>>?|>&|<&)$/.test(tok)) return idx + 2;
  if (/^(?:\d+)?(?:>>?|>\||<|&>>?|>&|<&).+/.test(tok)) return idx + 1;
  return idx;
}

function skipWrapperOptions(wrapper: string, tokens: string[], start: number): number {
  const valueFlags = WRAPPER_VALUE_FLAGS.get(wrapper);
  let idx = start;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (tok === "--") { idx += 1; break; }
    if (valueFlags?.has(tok)) { idx += 2; continue; }
    if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    break;
  }
  if (wrapper === "timeout" && idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[idx] ?? "")) {
    idx += 1;
  }
  return idx;
}

function stripLeadingGroupPrefix(tokens: string[], idx: number): number | null {
  const tok = tokens[idx] ?? "";
  if (tok === "(" || tok === "{" || tok === "!") return idx + 1;
  if (tok.startsWith("(") || tok.startsWith("{")) {
    tokens[idx] = tok.replace(/^[({]+/, "");
    return tokens[idx] ? null : idx + 1;
  }
  return null;
}

export function parseCommandHead(segment: string): { bin: string; args: string[] } | null {
  const tokens = tokenizeSegment(segment);
  let idx = 0;
  while (idx < tokens.length) {
    const afterGroup = stripLeadingGroupPrefix(tokens, idx);
    if (afterGroup !== null) { idx = afterGroup; continue; }
    const tok = tokens[idx] ?? "";
    const afterRedir = skipLeadingRedirToken(tokens, idx);
    if (afterRedir !== idx) { idx = afterRedir; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    const base = basename(tok).toLowerCase();
    if (base === "env" && (tokens[idx + 1] === "-S" || tokens[idx + 1] === "--split-string" || tokens[idx + 1]?.startsWith("--split-string="))) {
      break;
    }
    if (COMMAND_WRAPPER_BINS.has(base)) {
      idx = skipWrapperOptions(base, tokens, idx + 1);
      continue;
    }
    break;
  }
  const rawBin = tokens[idx];
  if (!rawBin) return null;
  return { bin: basename(rawBin).toLowerCase(), args: tokens.slice(idx + 1) };
}

function isShellCommandFlag(bin: string, arg: string): boolean {
  if (bin === "pwsh" || bin === "powershell") {
    const lower = arg.toLowerCase();
    return lower === "-c" || lower === "-command";
  }
  return /^-[A-Za-z]*c[A-Za-z]*$/.test(arg);
}

function extractEnvSplitCommand(args: string[]): string | null {
  const first = args[0] ?? "";
  if (first === "-S" || first === "--split-string") return args[1] ?? null;
  if (first.startsWith("--split-string=")) return first.slice("--split-string=".length) || null;
  return null;
}

export function extractNestedShellCommand(bin: string, args: string[]): string | null {
  if (bin === "env") return extractEnvSplitCommand(args);
  if (!SHELL_RUNNER_BINS.has(bin)) return null;
  let sawCommandFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") return sawCommandFlag ? (args[i + 1] ?? null) : null;
    if (POSIX_SHELL_VALUE_FLAGS.has(arg)) { i += 1; continue; }
    if (isShellCommandFlag(bin, arg)) { sawCommandFlag = true; continue; }
    if (arg.startsWith("-") || arg.startsWith("+")) continue;
    return sawCommandFlag ? arg : null;
  }
  return null;
}

export function extractGitSubcommand(args: string[]): { subcommand: string; rest: string[] } | null {
  let i = 0;
  while (i < args.length) {
    const tok = args[i] ?? "";
    if (tok === "--") {
      i += 1;
      break;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      i += 1;
      continue;
    }
    return { subcommand: tok, rest: args.slice(i + 1) };
  }
  return null;
}

function isGitFileMutation(args: string[]): boolean {
  const parsed = extractGitSubcommand(args);
  return parsed?.subcommand === "rm" || parsed?.subcommand === "mv";
}

function hasFlagBeforeStop(
  args: string[],
  stopAtPositional: boolean,
  matcher: (arg: string) => boolean,
): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (stopAtPositional && !arg.startsWith("-")) break;
    if (matcher(arg)) return true;
  }
  return false;
}

function isAwkInplaceWriter(args: string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if (a === "-iinplace" || ((a === "-i" || a === "--include") && args[i + 1] === "inplace")) return true;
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

const WRITER_PREDICATES: ReadonlyMap<string, (args: string[]) => boolean> = new Map<
  string,
  (args: string[]) => boolean
>([
  ["git", isGitFileMutation],
  ["find", (args) => args.includes("-delete")],
  ["dd", (args) => args.some((a) => a.startsWith("of="))],
  [
    "sed",
    (args) =>
      hasFlagBeforeStop(
        args,
        false,
        (arg) => arg === "--in-place" || arg.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(arg),
      ),
  ],
  ["awk", isAwkInplaceWriter],
  ["gawk", isAwkInplaceWriter],
  [
    "perl",
    (args) =>
      hasFlagBeforeStop(
        args,
        true,
        (arg) => arg === "--in-place" || arg.startsWith("--in-place=") || /^-[A-Za-z]*[ieE]/.test(arg),
      ),
  ],
  ["node", (args) => hasFlagBeforeStop(args, true, isNodeEvalFlag)],
  ["python", (args) => hasFlagBeforeStop(args, true, (arg) => arg.startsWith("-c"))],
  ["python3", (args) => hasFlagBeforeStop(args, true, (arg) => arg.startsWith("-c"))],
  ["ruby", (args) => hasFlagBeforeStop(args, true, (arg) => /^-[A-Za-z]*[ei]/.test(arg))],
]);

export function isProtectedSegmentWriter(head: { bin: string; args: string[] }): boolean {
  if (DIRECT_WRITER_BINS.has(head.bin)) return true;
  const predicate = WRITER_PREDICATES.get(head.bin);
  return predicate ? predicate(head.args) : false;
}

function matchesPathRelativeToBase(abs: string, canonicalAbs: string, glob: string, base: string): boolean {
  const rel = toPosixPath(relative(base, abs));
  if (rel && !rel.startsWith("..") && minimatch(rel, glob, { dot: true })) return true;
  const canonicalRel = toPosixPath(relative(canonicalizePathBestEffort(base), canonicalAbs));
  return Boolean(canonicalRel && !canonicalRel.startsWith("..") && minimatch(canonicalRel, glob, { dot: true }));
}

export function matchesProtectedPath(
  rawPath: string,
  rule: ProtectedPathRule,
  cwd?: string,
  matchBaseCwd?: string,
): boolean {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return false;
  if (minimatch(toPosixPath(cleaned), rule.glob, { dot: true })) return true;
  if (!cwd) return false;
  const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
  const canonicalAbs = canonicalizePathBestEffort(abs);
  if (minimatch(toPosixPath(abs), rule.glob, { dot: true })) return true;
  if (minimatch(toPosixPath(canonicalAbs), rule.glob, { dot: true })) return true;
  if (matchesPathRelativeToBase(abs, canonicalAbs, rule.glob, cwd)) return true;
  return Boolean(matchBaseCwd && matchBaseCwd !== cwd && matchesPathRelativeToBase(abs, canonicalAbs, rule.glob, matchBaseCwd));
}

export function findProtectedPathHitForFile(
  rawPath: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  matchBaseCwd?: string,
): ProtectedPathRule | null {
  for (const rule of rules) {
    if (matchesProtectedPath(rawPath, rule, cwd, matchBaseCwd)) return rule;
  }
  return null;
}

function findRedirectionProtectedHit(
  segment: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  matchBaseCwd?: string,
): ProtectedPathRule | null {
  for (const target of extractRedirectionTargets(segment)) {
    if (target === "/dev/null") continue;
    const hit = findProtectedPathHitForFile(target, rules, cwd, matchBaseCwd);
    if (hit) return hit;
  }
  return null;
}

function findWriterCandidateProtectedHit(
  segment: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  matchBaseCwd?: string,
): ProtectedPathRule | null {
  const candidates = segment.match(/[^\s"'`(),;]+/g) ?? [];
  for (const rawCandidate of candidates) {
    const eqIdx = rawCandidate.indexOf("=");
    const candidate = eqIdx >= 0 ? rawCandidate.slice(eqIdx + 1) : rawCandidate;
    if (!candidate) continue;
    const hit = findProtectedPathHitForFile(candidate, rules, cwd, matchBaseCwd);
    if (hit) return hit;
  }
  return null;
}

function findProtectedPathHitInSegment(
  segment: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd: string | undefined,
  depth: number,
  matchBaseCwd?: string,
): ProtectedPathRule | null {
  const redirHit = findRedirectionProtectedHit(segment, rules, cwd, matchBaseCwd);
  if (redirHit) return redirHit;
  const head = parseCommandHead(segment);
  if (!head) return null;
  const nestedCmd = extractNestedShellCommand(head.bin, head.args);
  if (nestedCmd) return findProtectedPathHitInCommand(nestedCmd, rules, cwd, depth + 1, matchBaseCwd);
  if (!isProtectedSegmentWriter(head)) return null;
  return findWriterCandidateProtectedHit(segment, rules, cwd, matchBaseCwd);
}

export function findProtectedPathHitInCommand(
  command: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  depth = 0,
  matchBaseCwd?: string,
): ProtectedPathRule | null {
  if (rules.length === 0) return null;
  if (depth > 3) return NESTED_DEPTH_FAIL_CLOSED_RULE;
  for (const segment of splitShellSegments(command)) {
    const hit = findProtectedPathHitInSegment(segment, rules, cwd, depth, matchBaseCwd);
    if (hit) return hit;
  }
  return null;
}

export function formatProtectedPathBlockReason(rule: ProtectedPathRule): string {
  const base = `[guard-protected-paths] Direct write/delete to protected path matching "${rule.glob}" is not allowed.`;
  return rule.reason ? `${base} ${rule.reason}` : base;
}
