#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VERSION as PI_BUNDLED_VERSION } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../core/config-layers.js";
import { readInstalledTeaVersion } from "../core/config/auto-update.js";
import { runBundledToolCommand } from "./bundled-tool.js";
import { runDoctorCommand } from "./doctor.js";
import { runInitCommand } from "./init.js";
import { buildPiChildEnv, resolvePiExecutable, runPiPassthrough } from "./pi-runner.js";
import { runTrustCommand } from "./trust.js";
import { runUpdateCommand } from "./update.js";

const TEA_MAIN_HELP = [
  "Usage: tea [command] [options]",
  "",
  "Tea CLI commands:",
  "  tea init [--import-pi-auth]             Initialize isolated profile (~/.tea)",
  "  tea doctor [--json] [--install-herdr]   Verify Node, Pi, profile, mounts, gates, and trust, or install Herdr's Pi integration",
  "  tea trust <list|approve|revoke> [path]  Manage project trust for repo gates",
  "  tea update [--check] [--force]          Check for or install the latest @futuretea/tea release",
  "  tea mcp [args...]                       Run bundled tea-mcp CLI client",
  "  tea guard [args...]                     Run bundled tea-guard architecture & entropy gate CLI",
  "  tea workflow [args...]                  Run bundled tea-workflow declarative control-plane CLI",
  "  tea --version, -v                       Show Tea and Pi runtime versions",
  "  tea [pi-args...]                        Launch Pi with Tea extensions (Pi passthrough)",
  "",
  "In-session slash commands (core):",
  "  /clear                                  Start a new session (alias for /new)",
  "  /rewind  (or double-Esc when empty)     Rewind conversation and/or workspace checkpoint",
  "  /btw [ask|new|tangent|inject|summarize|clear]  Guarded side chat (Ctrl+\\ to toggle)",
  "",
  "In-session slash commands (tasks & orchestration):",
  "  /tasks [list|logs|stop|run]             Inspect and control managed background processes",
  "  /agents [dashboard|bg|@role|model|effort|resume|stop|list]  Subagents & role overrides",
  "  /wf [list|show|new|save|run|answer|amend|stop|resume]      TWL workflows & run dashboard",
  "  /plan, /goal                            Structured plan mode & autonomous goal loop",
  "",
  "In-session slash commands (guardrails & view):",
  "  /readonly [on|off|status]               Toggle session read-only guardrail",
  "  /effort [<level>|status]                Switch main session reasoning effort",
  "  /tools [compact|expanded|default|copy|status]  Toggle tool timeline/cards, save defaults, or copy output",
  "  /code [number|all]                      Preview and copy Markdown code blocks from assistant replies",
  "  /footer [compact|detailed|on|off|status]  Toggle compact vs detailed footer & turn telemetry",
  "  /suggestions [on|off|status]            Toggle next-message ghost-text suggestions",
  "  /autoupdate [on|off|status|check]       Toggle or run @futuretea/tea update notifications",
  "  /git-allow, /gate                       Authorize one Git write or run external gates",
  "",
  "Environment variables:",
  "  TEA_HOME          Override profile directory (default ~/.tea)",
  "  TEA_CONFIG        Override shared config file (<TEA_HOME>/tea.config.json)",
  "  TEA_PI_BIN        Override bundled Pi executable path",
  "  TEA_MCP_BIN       Override bundled tea-mcp executable path",
  "  TEA_GUARD_BIN     Override bundled tea-guard executable path",
  "  TEA_WORKFLOW_BIN  Override bundled tea-workflow executable path",
  "  TEA_NO_AUTO_UPDATE Set to 1 to disable startup update check notifications",
  "",
  "Run 'tea <command> --help' for command options, or 'tea auth --help' for Pi auth commands.",
].join("\n");

function resolvePiVersionForCli(cwd: string, env: NodeJS.ProcessEnv): string | null {
  const piExec = resolvePiExecutable(env);
  if (piExec.source === "bundled") {
    return PI_BUNDLED_VERSION;
  }
  const teaHome = resolveTeaHome(env);
  const probe = spawnSync(piExec.command, [...piExec.prefixArgs, "--version"], {
    cwd,
    env: buildPiChildEnv(teaHome, piExec.source, env),
    shell: false,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (probe.status !== 0) return null;
  const firstLine = probe.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ?? null;
}

export function formatTeaVersionLine(cwd: string, env: NodeJS.ProcessEnv): string {
  const teaVersion = readInstalledTeaVersion();
  const piVersion = resolvePiVersionForCli(cwd, env);
  return `tea ${teaVersion} (pi ${piVersion ?? "unknown"})`;
}

type SubcommandHandler = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<number>;

const TEA_SUBCOMMAND_HANDLERS = new Map<string, SubcommandHandler>([
  ["init", (args, _cwd, env) => runInitCommand(args, env)],
  ["doctor", (args, cwd, env) => runDoctorCommand(args, cwd, env)],
  ["trust", (args, cwd, env) => runTrustCommand(args, cwd, env)],
  ["update", (args, cwd, env) => runUpdateCommand(args, cwd, env)],
  ["mcp", (args, cwd, env) => runBundledToolCommand("tea-mcp", args, cwd, env)],
  ["guard", (args, cwd, env) => runBundledToolCommand("tea-guard", args, cwd, env)],
  ["workflow", (args, cwd, env) => runBundledToolCommand("tea-workflow", args, cwd, env)],
]);

export async function runCli(
  argv: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const cmd = argv[0];

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(`${TEA_MAIN_HELP}\n`);
    return 0;
  }
  if (argv.length === 1 && (cmd === "--version" || cmd === "-v")) {
    process.stdout.write(`${formatTeaVersionLine(cwd, env)}\n`);
    return 0;
  }
  const handler = cmd ? TEA_SUBCOMMAND_HANDLERS.get(cmd) : undefined;
  if (handler) {
    return await handler(argv.slice(1), cwd, env);
  }
  return await runPiPassthrough(argv, { cwd, env });
}

function isDirectCliInvocation(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      process.stderr.write(`[tea] fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
