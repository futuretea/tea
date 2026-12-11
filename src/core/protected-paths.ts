import { realpathSync } from "node:fs";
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
  "truncate",
  "sponge",
  "set-content",
  "add-content",
  "out-file",
  "remove-item",
  "move-item",
  "copy-item",
]);

const COMMAND_WRAPPER_BINS = new Set(["env", "command", "sudo", "exec", "nohup"]);
const SHELL_RUNNER_BINS = new Set(["sh", "bash", "zsh", "dash", "ksh", "pwsh", "powershell"]);
const POSIX_SHELL_VALUE_FLAGS = new Set(["-o", "+o"]);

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
  while (j < segment.length && !/[\s"'`;&|<>]/.test(segment[j] ?? "")) {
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

export function extractRedirectionTargets(segment: string): string[] {
  const targets: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== ">") continue;

    const afterOp = consumeRedirOperator(segment, i);
    if (afterOp === null) {
      i += 1;
      continue;
    }
    const { target, nextIdx } = readRedirToken(segment, afterOp);
    if (target && !target.startsWith("&")) targets.push(target);
    i = Math.max(i, nextIdx - 1);
  }
  return targets;
}

export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle) {
      // Extract $(...) and backtick subshell bodies (executable in both unquoted and double-quoted POSIX shell)
      if (ch === "$" && next === "(") {
        let depth = 1;
        let j = i + 2;
        let sub = "";
        while (j < command.length && depth > 0) {
          const sc = command[j] ?? "";
          if (sc === "(") depth += 1;
          else if (sc === ")") depth -= 1;
          if (depth > 0) sub += sc;
          j += 1;
        }
        if (sub.trim()) {
          for (const inner of splitShellSegments(sub)) segments.push(inner);
        }
        current += command.slice(i, j);
        i = j - 1;
        continue;
      }
      if (ch === "`") {
        const end = command.indexOf("`", i + 1);
        if (end > i) {
          const sub = command.slice(i + 1, end);
          for (const inner of splitShellSegments(sub)) segments.push(inner);
          current += command.slice(i, end + 1);
          i = end;
          continue;
        }
      }
    }

    if (!inSingle && !inDouble) {
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        pushCurrent();
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
        pushCurrent();
        continue;
      }
    }

    current += ch;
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

function canonicalizePathBestEffort(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    const parent = dirname(filePath);
    if (parent && parent !== filePath) {
      try {
        return join(realpathSync(parent), basename(filePath));
      } catch {
        return filePath;
      }
    }
    return filePath;
  }
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function parseCommandHead(segment: string): { bin: string; args: string[] } | null {
  const tokens = tokenizeSegment(segment);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const base = basename(tok).toLowerCase();
    if (COMMAND_WRAPPER_BINS.has(base)) {
      idx += 1;
      while (idx < tokens.length && (tokens[idx]?.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? ""))) {
        idx += 1;
      }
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

export function extractNestedShellCommand(bin: string, args: string[]): string | null {
  if (!SHELL_RUNNER_BINS.has(bin)) return null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--" || (!arg.startsWith("-") && !arg.startsWith("+"))) break;
    if (POSIX_SHELL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (isShellCommandFlag(bin, arg)) return args[i + 1] ?? null;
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

export function isProtectedSegmentWriter(head: { bin: string; args: string[] }): boolean {
  const { bin, args } = head;

  if (DIRECT_WRITER_BINS.has(bin)) return true;
  if (bin === "git") return isGitFileMutation(args);
  if (bin === "dd") return args.some((a) => a.startsWith("of="));

  if (bin === "sed") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "--in-place" || arg.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(arg)) return true;
    }
    return false;
  }
  if (bin === "awk" || bin === "gawk") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";
      if (a === "--") break;
      if (a === "-iinplace" || ((a === "-i" || a === "--include") && args[i + 1] === "inplace")) return true;
    }
    return false;
  }
  if (bin === "perl") {
    for (const arg of args) {
      if (arg === "--") break;
      if (!arg.startsWith("-")) break;
      if (arg === "--in-place" || arg.startsWith("--in-place=") || /^-[A-Za-z]*[ieE]/.test(arg)) return true;
    }
    return false;
  }
  if (bin === "node") {
    for (const arg of args) {
      if (arg === "--") break;
      if (!arg.startsWith("-")) break;
      if (arg === "-e" || arg === "-p" || arg === "--eval" || arg === "--print" || arg.startsWith("--eval=") || arg.startsWith("--print=")) {
        return true;
      }
    }
    return false;
  }
  if (bin === "python" || bin === "python3") {
    for (const arg of args) {
      if (arg === "--") break;
      if (!arg.startsWith("-")) break;
      if (arg === "-c" || arg.startsWith("-c")) return true;
    }
    return false;
  }
  if (bin === "ruby") {
    for (const arg of args) {
      if (arg === "--") break;
      if (!arg.startsWith("-")) break;
      if (/^-[A-Za-z]*[ei]/.test(arg)) return true;
    }
    return false;
  }
  return false;
}

export function matchesProtectedPath(rawPath: string, rule: ProtectedPathRule, cwd?: string): boolean {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return false;
  const posix = toPosixPath(cleaned);
  if (minimatch(posix, rule.glob, { dot: true })) return true;

  if (cwd) {
    const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
    if (minimatch(toPosixPath(abs), rule.glob, { dot: true })) return true;
    const rel = toPosixPath(relative(cwd, abs));
    if (rel && !rel.startsWith("..") && minimatch(rel, rule.glob, { dot: true })) return true;

    const canonicalCwd = canonicalizePathBestEffort(cwd);
    const canonicalAbs = canonicalizePathBestEffort(abs);
    if (minimatch(toPosixPath(canonicalAbs), rule.glob, { dot: true })) return true;
    const canonicalRel = toPosixPath(relative(canonicalCwd, canonicalAbs));
    if (canonicalRel && !canonicalRel.startsWith("..") && minimatch(canonicalRel, rule.glob, { dot: true })) {
      return true;
    }
  }
  return false;
}

export function findProtectedPathHitForFile(
  rawPath: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
): ProtectedPathRule | null {
  for (const rule of rules) {
    if (matchesProtectedPath(rawPath, rule, cwd)) return rule;
  }
  return null;
}

export function findProtectedPathHitInCommand(
  command: string,
  rules: ReadonlyArray<ProtectedPathRule>,
  cwd?: string,
  depth = 0,
): ProtectedPathRule | null {
  if (rules.length === 0 || depth > 3) return null;
  for (const segment of splitShellSegments(command)) {
    // 1. Check quote-aware redirection targets (>, >>, >|, 1>, 2>, &>, >&file; excludes >&fd and /dev/null)
    for (const target of extractRedirectionTargets(segment)) {
      if (target !== "/dev/null") {
        const hit = findProtectedPathHitForFile(target, rules, cwd);
        if (hit) return hit;
      }
    }

    const head = parseCommandHead(segment);
    if (!head) continue;

    // 2. Recursively inspect nested shell invocations (sh/bash/zsh -c, pwsh -Command)
    const nestedCmd = extractNestedShellCommand(head.bin, head.args);
    if (nestedCmd) {
      const nestedHit = findProtectedPathHitInCommand(nestedCmd, rules, cwd, depth + 1);
      if (nestedHit) return nestedHit;
      continue;
    }

    // 3. Check command-position writer/deleter/inline-eval against path-like fragments in this segment
    if (!isProtectedSegmentWriter(head)) {
      continue;
    }
    const candidates = segment.match(/[^\s"'`(),;]+/g) ?? [];
    for (const rawCandidate of candidates) {
      const eqIdx = rawCandidate.indexOf("=");
      const candidate = eqIdx >= 0 ? rawCandidate.slice(eqIdx + 1) : rawCandidate;
      if (!candidate) continue;
      const hit = findProtectedPathHitForFile(candidate, rules, cwd);
      if (hit) return hit;
    }
  }
  return null;
}

export function formatProtectedPathBlockReason(rule: ProtectedPathRule): string {
  const base = `[guard-protected-paths] Direct write/delete to protected path matching "${rule.glob}" is not allowed.`;
  return rule.reason ? `${base} ${rule.reason}` : base;
}
