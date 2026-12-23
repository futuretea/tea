import { basename, isAbsolute, resolve } from "node:path";
import {
  type ShellStep,
  cleanCandidateToken,
  collectWriterPathCandidates as collectBaseWriterPathCandidates,
  extractRedirectionTargets,
  splitShellSegments,
  splitShellSteps,
  tokenizeSegment,
} from "./shell-lexer.js";
import { extractSedWriterTargets, isSedCommandMutating } from "./shell-sed.js";

export {
  type ShellStep,
  cleanCandidateToken,
  extractRedirectionTargets,
  isSedCommandMutating,
  splitShellSegments,
  splitShellSteps,
  tokenizeSegment,
};

export const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

export const COMMAND_WRAPPER_BINS = new Set([
  "env",
  "command",
  "builtin",
  "sudo",
  "exec",
  "nohup",
  "nice",
  "time",
  "timeout",
  "xargs",
]);

const COMPOUND_CONTROL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "coproc",
]);

const SHELL_RUNNER_BINS = new Set(["sh", "bash", "zsh", "dash", "ksh", "pwsh", "powershell"]);
const POSIX_SHELL_VALUE_FLAGS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

const WRAPPER_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["sudo", new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U", "--user", "--group", "--chdir", "--prompt"])],
  ["env", new Set(["-u", "-C", "--unset", "--chdir"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["exec", new Set(["-a"])],
  ["timeout", new Set(["-k", "-s", "--kill-after", "--signal"])],
  [
    "xargs",
    new Set([
      "-I", "-L", "-l", "-n", "-P", "-s", "-E", "-e", "-d", "-a", "-R",
      "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars", "--eof", "--delimiter", "--arg-file",
    ]),
  ],
]);

const SUBPROCESS_WRAPPER_BINS = new Set(["env", "sudo", "exec", "nohup", "nice", "timeout", "xargs"]);

function skipLeadingRedirToken(tokens: string[], idx: number): number {
  const tok = tokens[idx] ?? "";
  if (/^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:>>?|>\||<|<>|&>>?|>&|<&)$/.test(tok)) return idx + 2;
  if (/^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:>>?|>\||<|&>>?|>&|<&).+/.test(tok)) return idx + 1;
  return idx;
}

function isEnvSplitFlag(tok: string): boolean {
  if (tok === "-S" || tok === "--split-string" || tok.startsWith("--split-string=")) return true;
  return /^-[A-Za-z]*S/.test(tok);
}

function hasEnvSplitInFlags(tokens: readonly string[], start: number): boolean {
  const valueFlags = WRAPPER_VALUE_FLAGS.get("env");
  let idx = start;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (tok === "--") return false;
    if (isEnvSplitFlag(tok)) return true;
    if (valueFlags?.has(tok)) { idx += 2; continue; }
    if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    return false;
  }
  return false;
}

function isCommandLookupFlags(tokens: readonly string[], start: number): boolean {
  for (let i = start; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (tok === "--" || !tok.startsWith("-") || tok === "-") return false;
    if (/^-[A-Za-z]*[vV][A-Za-z]*$/.test(tok)) return true;
  }
  return false;
}

function skipWrapperOptions(wrapper: string, tokens: string[], start: number): number {
  const valueFlags = WRAPPER_VALUE_FLAGS.get(wrapper);
  let idx = start;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (tok === "--") { idx += 1; break; }
    if (valueFlags?.has(tok)) { idx += 2; continue; }
    if (tok.startsWith("-") || (wrapper === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok))) {
      idx += 1;
      continue;
    }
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

export function parseCommandHead(segment: string): { bin: string; args: string[]; wrappedInSubprocess?: boolean } | null {
  const tokens = tokenizeSegment(segment);
  let idx = 0;
  let wrappedInSubprocess = false;
  while (idx < tokens.length) {
    const afterGroup = stripLeadingGroupPrefix(tokens, idx);
    if (afterGroup !== null) { idx = afterGroup; continue; }
    const tok = tokens[idx] ?? "";
    if (COMPOUND_CONTROL_KEYWORDS.has(tok)) { idx += 1; continue; }
    const afterRedir = skipLeadingRedirToken(tokens, idx);
    if (afterRedir !== idx) { idx = afterRedir; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    const base = basename(tok).toLowerCase();
    if (base === "env" && hasEnvSplitInFlags(tokens, idx + 1)) break;
    if (base === "command" && isCommandLookupFlags(tokens, idx + 1)) break;
    if (COMMAND_WRAPPER_BINS.has(base)) {
      if (SUBPROCESS_WRAPPER_BINS.has(base)) wrappedInSubprocess = true;
      idx = skipWrapperOptions(base, tokens, idx + 1);
      continue;
    }
    break;
  }
  const rawBin = tokens[idx];
  if (!rawBin) return null;
  return {
    bin: basename(rawBin).toLowerCase(),
    args: tokens.slice(idx + 1),
    ...(wrappedInSubprocess ? { wrappedInSubprocess: true } : {}),
  };
}

function isShellCommandFlag(bin: string, arg: string): boolean {
  if (bin === "pwsh" || bin === "powershell") {
    const lower = arg.toLowerCase();
    return lower === "-c" || lower === "-command";
  }
  return /^-[A-Za-z]*c[A-Za-z]*$/.test(arg);
}

function quotePosixArg(arg: string): string {
  if (!arg) return "''";
  return /[\s"'`\\$&|;<>()#]/.test(arg) ? `'${arg.replace(/'/g, "'\\''")}'` : arg;
}

function appendTrailingArgs(base: string, trailing: readonly string[]): string {
  if (trailing.length === 0) return base;
  return `${base} ${trailing.map(quotePosixArg).join(" ")}`;
}

function matchEnvSplitArg(args: readonly string[], i: number): string | null | undefined {
  const arg = args[i] ?? "";
  if (arg === "-S" || arg === "--split-string") {
    const payload = args[i + 1];
    return payload ? `env ${appendTrailingArgs(payload, args.slice(i + 2))}` : null;
  }
  if (arg.startsWith("--split-string=")) {
    const payload = arg.slice("--split-string=".length);
    return payload ? `env ${appendTrailingArgs(payload, args.slice(i + 1))}` : null;
  }
  const shortSplit = /^-[A-Za-z]*S(.*)$/.exec(arg);
  if (!shortSplit) return undefined;
  const payload = shortSplit[1] || args[i + 1];
  const tailStart = shortSplit[1] ? i + 1 : i + 2;
  return payload ? `env ${appendTrailingArgs(payload, args.slice(tailStart))}` : null;
}

function extractEnvSplitCommand(args: string[]): string | null {
  const valueFlags = WRAPPER_VALUE_FLAGS.get("env");
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") return null;
    const matched = matchEnvSplitArg(args, i);
    if (matched !== undefined) return matched;
    if (valueFlags?.has(arg)) { i += 1; continue; }
    if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
    return null;
  }
  return null;
}

function extractEvalCommand(args: readonly string[]): string | null {
  const start = args[0] === "--" ? 1 : 0;
  const joined = args.slice(start).join(" ").trim();
  return joined || null;
}

const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

export function extractFindExecCommands(args: readonly string[]): string[] {
  const cmds: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!FIND_EXEC_FLAGS.has(args[i] ?? "")) continue;
    const parts: string[] = [];
    for (let j = i + 1; j < args.length; j += 1) {
      const tok = args[j] ?? "";
      if (tok === ";" || tok === "+") { i = j; break; }
      parts.push(tok);
      if (j === args.length - 1) i = j;
    }
    if (parts.length > 0) {
      cmds.push(parts.map(quotePosixArg).join(" "));
    }
  }
  return cmds;
}

const POWERSHELL_VALUE_FLAGS = new Set([
  "-executionpolicy",
  "-ep",
  "-inputformat",
  "-if",
  "-outputformat",
  "-of",
  "-windowstyle",
  "-w",
  "-workingdirectory",
  "-wd",
  "-configurationname",
  "-config",
  "-settingsfile",
]);

function joinPowerShellCommandArgs(parts: readonly string[]): string | null {
  const joined = parts.join(" ").trim();
  return joined || null;
}

function extractPowerShellCommand(args: readonly string[]): string | null {
  let sawCommandFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") return sawCommandFlag ? joinPowerShellCommandArgs(args.slice(i + 1)) : null;
    if (sawCommandFlag) return joinPowerShellCommandArgs(args.slice(i));
    const lower = arg.toLowerCase();
    if (lower === "-c" || lower === "-command") { sawCommandFlag = true; continue; }
    if (POWERSHELL_VALUE_FLAGS.has(lower)) { i += 1; continue; }
    if (arg.startsWith("-") || arg.startsWith("+")) continue;
    return null;
  }
  return null;
}

function extractPosixShellCommand(bin: string, args: readonly string[]): string | null {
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

export function extractNestedShellCommand(bin: string, args: string[]): string | null {
  if (bin === "env") return extractEnvSplitCommand(args);
  if (bin === "eval") return extractEvalCommand(args);
  if (bin === "pwsh" || bin === "powershell") return extractPowerShellCommand(args);
  if (!SHELL_RUNNER_BINS.has(bin)) return null;
  return extractPosixShellCommand(bin, args);
}

export function extractGitSubcommand(args: string[]): { subcommand: string; rest: string[] } | null {
  let i = 0;
  while (i < args.length) {
    const tok = args[i] ?? "";
    if (tok === "--") { i += 1; break; }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) { i += 2; continue; }
    if (tok.startsWith("-")) { i += 1; continue; }
    return { subcommand: tok, rest: args.slice(i + 1) };
  }
  return null;
}

function resolveChdirValue(dirVal: string, baseCwd: string): { cwd: string; dynamic: boolean } {
  if (!dirVal || dirVal.startsWith("~") || /[$`]/.test(dirVal)) return { cwd: baseCwd, dynamic: true };
  return { cwd: isAbsolute(dirVal) ? resolve(dirVal) : resolve(baseCwd, dirVal), dynamic: false };
}

function scanWrapperChdirArg(
  tokens: readonly string[],
  start: number,
  wrapper: "env" | "sudo",
): string | undefined {
  const chdirFlag = wrapper === "env" ? "-C" : "-D";
  const valueFlags = WRAPPER_VALUE_FLAGS.get(wrapper);
  for (let j = start; j < tokens.length; j += 1) {
    const arg = tokens[j] ?? "";
    if (arg === "--") break;
    if ((arg === chdirFlag || arg === "--chdir") && tokens[j + 1]) return tokens[j + 1];
    if (arg.startsWith("--chdir=")) return arg.slice("--chdir=".length);
    if (arg.startsWith(chdirFlag) && arg.length > chdirFlag.length) return arg.slice(chdirFlag.length);
    if (valueFlags?.has(arg)) { j += 1; continue; }
    if (arg.startsWith("-") || (wrapper === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))) continue;
    break;
  }
  return undefined;
}

function applyWrapperChdirToken(
  base: string,
  tokens: readonly string[],
  idx: number,
  state: { cwd: string; dynamic: boolean },
): void {
  if (base !== "env" && base !== "sudo") return;
  const found = scanWrapperChdirArg(tokens, idx + 1, base);
  if (found === undefined) return;
  const next = resolveChdirValue(found, state.cwd);
  state.cwd = next.cwd;
  state.dynamic = state.dynamic || next.dynamic;
}

export function extractWrapperChdir(segment: string, baseCwd: string): { cwd: string; dynamic: boolean } {
  const tokens = tokenizeSegment(segment);
  const state = { cwd: baseCwd, dynamic: false };
  let idx = 0;
  while (idx < tokens.length) {
    const afterGroup = stripLeadingGroupPrefix(tokens, idx);
    if (afterGroup !== null) { idx = afterGroup; continue; }
    const tok = tokens[idx] ?? "";
    if (COMPOUND_CONTROL_KEYWORDS.has(tok) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    const base = basename(tok).toLowerCase();
    applyWrapperChdirToken(base, tokens, idx, state);
    if ((base === "env" && hasEnvSplitInFlags(tokens, idx + 1)) || (base === "command" && isCommandLookupFlags(tokens, idx + 1))) {
      break;
    }
    if (!COMMAND_WRAPPER_BINS.has(base)) break;
    idx = skipWrapperOptions(base, tokens, idx + 1);
  }
  return state;
}

function applyPopdSegment(
  args: readonly string[],
  currentCwd: string,
  dirStack?: string[],
): { cwd: string; dynamic: boolean } {
  const hasNumericOffset = args.some((a) => /^[+-]\d+$/.test(a));
  if (!hasNumericOffset && dirStack && dirStack.length > 0) {
    return { cwd: dirStack.pop()!, dynamic: false };
  }
  return { cwd: currentCwd, dynamic: true };
}

export function applyCdSegment(
  head: { bin: string; args: string[]; wrappedInSubprocess?: boolean },
  currentCwd: string,
  dirStack?: string[],
): { cwd: string; dynamic: boolean } | null {
  if (head.wrappedInSubprocess) return null;
  if (head.bin === "popd") return applyPopdSegment(head.args, currentCwd, dirStack);
  if (head.bin !== "cd" && head.bin !== "pushd") return null;
  let target: string | undefined;
  let stopFlags = false;
  for (const arg of head.args) {
    if (!stopFlags && arg === "--") { stopFlags = true; continue; }
    if (!stopFlags && arg.startsWith("-") && arg !== "-") continue;
    target = cleanCandidateToken(arg);
    break;
  }
  if (!target || target === "-") return { cwd: currentCwd, dynamic: true };
  const resolved = resolveChdirValue(target, currentCwd);
  if (head.bin === "pushd" && dirStack) dirStack.push(currentCwd);
  return resolved;
}

export function collectWriterPathCandidates(segment: string): string[] {
  const base = collectBaseWriterPathCandidates(segment);
  const head = parseCommandHead(segment);
  if (head?.bin !== "sed") return base;
  const targets = extractSedWriterTargets(head.args);
  return targets.length > 0 ? Array.from(new Set([...base, ...targets])) : base;
}
