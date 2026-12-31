const TEA_GLOBAL_VALUE_FLAGS = new Set(["--agent-dir"]);
const TEA_LENS_GLOBAL_VALUE_FLAGS = new Set(["-C", "--root", "--format"]);
const TEA_LENS_GLOBAL_VALUE_PREFIXES = ["--root=", "--format="];
const TEA_LENS_GLOBAL_BOOL_FLAGS = new Set(["--json", "--allow-workspace-bins"]);
const HELP_OR_VERSION_FLAGS = new Set(["-h", "--help", "-V", "--version"]);

const READONLY_TOP_SUBCOMMANDS = new Set(["help", "outline", "inspect", "impact", "doctor"]);
const READONLY_DAEMON_SUBCOMMANDS = new Set(["status", "logs", "endpoint"]);

function normalizeBinName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.exe$/, "");
}

function extractTeaLensInvocationArgs(head: { readonly bin: string; readonly args: readonly string[] }): readonly string[] | null {
  const bin = normalizeBinName(head.bin);
  if (bin === "tea-lens") return head.args;
  if (bin !== "tea") return null;

  for (let i = 0; i < head.args.length; i += 1) {
    const arg = head.args[i] ?? "";
    if (arg === "--") return null;
    if (TEA_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--agent-dir=")) continue;
    if (arg.startsWith("-")) continue;
    return arg === "lens" ? head.args.slice(i + 1) : null;
  }
  return null;
}

function parseLeadingSubcommands(args: readonly string[]): {
  readonly positionals: string[];
  readonly restAfterFirst: readonly string[];
  readonly unknownLeadingFlag: boolean;
  readonly sawHelpOrVersion: boolean;
} {
  const positionals: string[] = [];
  let restAfterFirst: readonly string[] = [];
  let sawHelpOrVersion = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (HELP_OR_VERSION_FLAGS.has(arg)) {
      sawHelpOrVersion = true;
      continue;
    }
    if (TEA_LENS_GLOBAL_BOOL_FLAGS.has(arg)) continue;
    if (TEA_LENS_GLOBAL_VALUE_PREFIXES.some((p) => arg.startsWith(p))) continue;
    if (arg.startsWith("-C") && arg.length > 2) continue;
    if (TEA_LENS_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { positionals, restAfterFirst, unknownLeadingFlag: true, sawHelpOrVersion };
    }
    positionals.push(arg.toLowerCase());
    if (positionals.length === 1) {
      restAfterFirst = args.slice(i + 1);
      if (positionals[0] !== "daemon") break;
    } else if (positionals.length >= 2) {
      break;
    }
  }
  return { positionals, restAfterFirst, unknownLeadingFlag: false, sawHelpOrVersion };
}

function hasFlag(args: readonly string[], exact: string): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === exact) return true;
  }
  return false;
}

function hasHelpOrVersion(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (HELP_OR_VERSION_FLAGS.has(arg)) return true;
  }
  return false;
}

/**
 * Returns true when a shell command head invokes `tea-lens` / `tea lens` in a mode that
 * mutates workspace files on disk (`rename --apply`, or unrecognized leading flags fail-closed).
 * Wired into `isShellMutatingCommand` so `before_settle` gates and read-only blocks always trigger.
 */
export function isLensCliMutatingHead(head: { readonly bin: string; readonly args: readonly string[] }): boolean {
  const lensArgs = extractTeaLensInvocationArgs(head);
  if (!lensArgs) return false;
  const parsed = parseLeadingSubcommands(lensArgs);
  if (parsed.sawHelpOrVersion) return false;
  if (parsed.unknownLeadingFlag) return true;
  const sub = parsed.positionals[0];
  if (!sub) return false;
  if (sub === "rename") {
    if (hasHelpOrVersion(parsed.restAfterFirst)) return false;
    return hasFlag(parsed.restAfterFirst, "--apply");
  }
  return false;
}

/**
 * Fail-closed read-only policy for `tea-lens` / `tea lens` CLI invocations under `/readonly`,
 * `/plan`, `/btw-readonly`, and `readonly-shell` subagents.
 * Allows read-only queries (`outline`, `inspect`, `impact`, `check` without `--reset-baseline`,
 * `doctor`, `daemon status|logs|endpoint`, and `rename` dry-run without `--apply`).
 */
export function isLensCliReadonlyBlockedHead(head: { readonly bin: string; readonly args: readonly string[] }): boolean {
  const lensArgs = extractTeaLensInvocationArgs(head);
  if (!lensArgs) return false;
  const parsed = parseLeadingSubcommands(lensArgs);
  if (parsed.sawHelpOrVersion) return false;
  if (parsed.unknownLeadingFlag) return true;
  const sub = parsed.positionals[0];
  if (!sub) return false;
  if (hasHelpOrVersion(parsed.restAfterFirst)) return false;
  if (READONLY_TOP_SUBCOMMANDS.has(sub)) return false;
  if (sub === "check") return hasFlag(parsed.restAfterFirst, "--reset-baseline");
  if (sub === "rename") return hasFlag(parsed.restAfterFirst, "--apply");
  if (sub === "daemon") {
    const action = parsed.positionals[1];
    return !action || !READONLY_DAEMON_SUBCOMMANDS.has(action);
  }
  return true;
}

/** Returns true when a native `lens` tool call requests mutating disk edits (`rename` with `apply: true`). */
export function isMutatingLensToolCall(toolName: string, input: Record<string, unknown> | undefined): boolean {
  return toolName === "lens" && input?.action === "rename" && input?.apply === true;
}

/** Returns true when a native `lens` tool call requests native project compilers (`check` with `workspace: true`). */
export function isWorkspaceCompilerLensToolCall(toolName: string, input: Record<string, unknown> | undefined): boolean {
  return toolName === "lens" && input?.action === "check" && input?.workspace === true;
}

/** Extracts the file path portion of a `lens` rename target (`file[:line]::Symbol`) if present. */
export function extractLensRenameTargetFile(input: Record<string, unknown> | undefined): string {
  const raw = typeof input?.target === "string" ? input.target.trim() : "";
  if (!raw) return "";
  const sepIdx = raw.indexOf("::");
  if (sepIdx <= 0) return "";
  const filePart = raw.slice(0, sepIdx).trim();
  const lineMatch = /^(.+):\d+$/.exec(filePart);
  return lineMatch ? lineMatch[1]! : filePart;
}
