const TEA_GLOBAL_VALUE_FLAGS = new Set(["--agent-dir"]);

// Verified against `tea-mcp --help` (clap global options).
const TEA_MCP_GLOBAL_VALUE_FLAGS = new Set([
  "-s",
  "--session",
  "--fields",
  "--timeout",
  "--max-chars",
  "--color",
  "--credential-store",
]);

const TEA_MCP_GLOBAL_BOOL_FLAGS = new Set([
  "--json",
  "--no-prompt",
  "--insecure",
  "-v",
  "--verbose",
]);

const HELP_OR_VERSION_FLAGS = new Set(["-h", "--help", "-V", "--version"]);

const READONLY_SINGLE_SUBCOMMANDS = new Set(["help", "list", "ls", "grep"]);

const READONLY_TWO_LEVEL_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  session: new Set(["list", "ls", "show", "ping", "logs"]),
  tool: new Set(["list", "ls", "get", "schema", "info"]),
  resource: new Set(["list", "ls", "templates", "read", "complete"]),
  prompt: new Set(["list", "ls", "get", "complete"]),
  auth: new Set(["list", "ls", "status"]),
  registry: new Set(["list", "ls", "search", "show"]),
  config: new Set(["list", "show", "path", "validate"]),
};

const READONLY_THREE_LEVEL_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  "auth:provider": new Set(["list", "ls", "show"]),
};

const KNOWN_VALUE_PREFIXES = [
  "--session=",
  "--fields=",
  "--timeout=",
  "--max-chars=",
  "--color=",
  "--credential-store=",
];

function normalizeBinName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.exe$/, "");
}

function extractTeaMcpInvocationArgs(head: { readonly bin: string; readonly args: readonly string[] }): readonly string[] | null {
  const bin = normalizeBinName(head.bin);
  if (bin === "tea-mcp") return head.args;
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
    return arg === "mcp" ? head.args.slice(i + 1) : null;
  }
  return null;
}

function hasFileOutputFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (arg === "-o" || arg === "--output" || arg.startsWith("--output=")) return true;
    // Matches short option bundles or attached values containing `o` (e.g. `-ofile`, `-vo`).
    if (!arg.startsWith("--") && /^-[A-Za-z]*o/.test(arg)) return true;
  }
  return false;
}

function isKnownGlobalOptionWithAttachedValue(arg: string): boolean {
  if (KNOWN_VALUE_PREFIXES.some((prefix) => arg.startsWith(prefix))) return true;
  // Attached short `-s<session>` or bundled `-vs<session>`
  return !arg.startsWith("--") && /^-[v]*s.+/.test(arg);
}

function isKnownGlobalBoolCluster(arg: string): boolean {
  if (TEA_MCP_GLOBAL_BOOL_FLAGS.has(arg)) return true;
  return !arg.startsWith("--") && /^-[v]+$/.test(arg);
}

function isKnownGlobalValueFlag(arg: string): boolean {
  return TEA_MCP_GLOBAL_VALUE_FLAGS.has(arg) || (!arg.startsWith("--") && /^-[v]+s$/.test(arg));
}

function hasResolvedCommandPositionals(positionals: readonly string[]): boolean {
  if (positionals.length === 1) return READONLY_SINGLE_SUBCOMMANDS.has(positionals[0]!);
  if (positionals.length === 2) {
    const threeLevelKey = `${positionals[0]}:${positionals[1]}`;
    return !Object.hasOwn(READONLY_THREE_LEVEL_SUBCOMMANDS, threeLevelKey);
  }
  return positionals.length >= 3;
}

function extractLeadingPositionals(args: readonly string[]): {
  readonly positionals: string[];
  readonly unknownFlagBeforeCommand: boolean;
  readonly sawHelpOrVersion: boolean;
} {
  const positionals: string[] = [];
  let sawHelpOrVersion = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (HELP_OR_VERSION_FLAGS.has(arg)) { sawHelpOrVersion = true; continue; }
    if (isKnownGlobalBoolCluster(arg) || isKnownGlobalOptionWithAttachedValue(arg)) continue;
    if (isKnownGlobalValueFlag(arg)) { i += 1; continue; }
    if (arg.startsWith("-")) {
      // Fail closed on any unrecognized option before subcommand/action resolution so
      // value flags can never shift their argument into a positional command slot.
      return { positionals, unknownFlagBeforeCommand: true, sawHelpOrVersion };
    }
    positionals.push(arg.toLowerCase());
    if (hasResolvedCommandPositionals(positionals)) break;
  }
  return { positionals, unknownFlagBeforeCommand: false, sawHelpOrVersion };
}

/**
 * Fail-closed read-only shell classifier for `tea-mcp` and `tea mcp` commands.
 * Used ONLY by read-only guards (`/readonly`, `/plan`, `/btw-readonly`, `readonly-shell`
 * subagents) — intentionally NOT wired into `isShellMutatingCommand` so normal writable
 * turns calling `tea-mcp tool call` do not trigger local workspace `before_settle` gates.
 */
export function isMcpCliReadonlyBlockedHead(head: {
  readonly bin: string;
  readonly args: readonly string[];
}): boolean {
  const mcpArgs = extractTeaMcpInvocationArgs(head);
  if (mcpArgs === null) return false;
  if (mcpArgs.length === 0) return false;
  if (hasFileOutputFlag(mcpArgs)) return true;

  const { positionals, unknownFlagBeforeCommand, sawHelpOrVersion } = extractLeadingPositionals(mcpArgs);
  if (unknownFlagBeforeCommand) return true;
  const sub = positionals[0];
  if (!sub) return false;
  if (READONLY_SINGLE_SUBCOMMANDS.has(sub)) return false;

  const allowedActions = READONLY_TWO_LEVEL_SUBCOMMANDS[sub];
  if (!allowedActions) return true;

  const action = positionals[1];
  if (!action) return !sawHelpOrVersion;
  if (allowedActions.has(action)) return false;

  const allowedThird = READONLY_THREE_LEVEL_SUBCOMMANDS[`${sub}:${action}`];
  if (!allowedThird) return true;
  const subAction = positionals[2];
  if (!subAction) return !sawHelpOrVersion;
  return !allowedThird.has(subAction);
}
