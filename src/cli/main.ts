#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TEA_MAIN_HELP = [
  "Usage: tea [command] [options]",
  "",
  "Tea CLI commands:",
  "  tea init [--import-pi-auth]             Initialize isolated profile (~/.tea)",
  "  tea doctor [--json] [--install-herdr]   Verify Node, Pi, profile, mounts, models, web search, gates, and trust",
  "  tea trust <list|approve|revoke> [path]  Manage project trust for repo gates",
  "  tea update [--check] [--force]          Check for or install the latest @futuretea/tea release",
  "  tea mcp [args...]                       Manage MCP servers (mcp.json + Keychain) & run tea-mcp CLI",
  "  tea guard [args...]                     Run bundled tea-guard architecture & entropy gate CLI",
  "  tea memory [args...]                    Run bundled tea-memory local semantic memory CLI",
  "  tea workflow [args...]                  Run bundled tea-workflow declarative control-plane CLI",
  "  tea lens [args...]                      Run bundled tea-lens symbol-first code intelligence CLI",
  "  tea --version, -v                       Show Tea and Pi runtime versions",
  "  tea [pi-args...]                        Launch Pi with Tea extensions (supports --team <name>)",
  "",
  "In-session slash commands (core):",
  "  /clear                                  Start a new session (alias for /new)",
  "  /rewind  (or double-Esc when empty)     Rewind conversation and/or workspace checkpoint",
  "  /btw [ask|clear|new|tangent|inject|summarize|exit]  Guarded side chat (Ctrl+\\ to toggle)",
  "  /ref [query]                            Browse and reference past sessions",
  "  /memory [search|add|list|last|pause|resume|status|sleep|doctor]  Local cross-session semantic memory",
  "  /lens [status|warm|reload|doctor|pause|resume]  Code intelligence daemon & post-edit delta diagnostics",
  "  /todo                                   Inspect and manage session task checklist",
  "  /novel [<path> | list]                  Read local .txt novels with chapter TOC & saved progress",
  "  /fm [play|pause|stop|next|vol|search|add|status]  Listen to internet FM radio in the background",
  "  /snake                                  Play Snake inside an inline TUI panel",
  "",
  "In-session slash commands (models, routing & web):",
  "  /team [use|list|default|create|delete|reset|status|set|clear]  Switch or configure pre-configured model teams",
  "  /effort [<level>|status]                Switch main session reasoning effort",
  "  /route [status|pin <primary|economy|auto>|explain]  Control smart model routing",
  "  /advisor [on|off|ask|status|reset|<model>]          Configure or consult the model advisor",
  "  /web [status|on|off|auto|provider <auto|deepseek|kimi|glm>]  Manage built-in web_search and web_fetch tools",
  "",
  "In-session slash commands (tasks & orchestration):",
  "  /tasks [list|logs|stop|run]             Inspect and control managed background processes",
  "  /agents [dashboard|bg|@role|model|effort|resume|stop|list]  Subagents & role overrides",
  "  /wf [list|show|new|save|run|answer|amend|stop|resume]      TWL workflows & run dashboard",
  "  /plan, /goal                            Structured plan mode & autonomous goal loop",
  "",
  "In-session slash commands (guardrails & view):",
  "  /readonly [on|off|status]               Toggle session read-only guardrail",
  "  /tools [compact|expanded|default|copy|status]  Toggle tool timeline/cards, save defaults, or copy output",
  "  /code [number|all]                      Preview and copy Markdown code blocks from assistant replies",
  "  /html <file>                            Open and interact with a workspace HTML file in a native WebView window",
  "  /footer [compact|detailed|on|off|status]  Toggle compact vs detailed footer & turn telemetry",
  "  /suggestions [on|manual|off|status|model]  Toggle or configure next-message ghost-text suggestions",
  "  /autoupdate [on|off|status|check]       Toggle or run @futuretea/tea update notifications",
  "  /git-allow, /gate                       Authorize one Git write or run external gates",
  "",
  "Environment variables:",
  "  TEA_HOME          Override profile directory (default ~/.tea)",
  "  TEA_CONFIG        Override shared config file (<TEA_HOME>/tea.config.json)",
  "  TEA_TEAM          Default pre-configured team profile for new sessions (overridden by --team)",
  "  TEA_PI_BIN        Override bundled Pi executable path",
  "  TEA_MCP_BIN       Override bundled tea-mcp executable path",
  "  TEA_GUARD_BIN     Override bundled tea-guard executable path",
  "  TEA_MEMORY_BIN    Override bundled tea-memory executable path",
  "  TEA_MEMORY_HOME   Override tea-memory data directory (default ~/.tea-memory)",
  "  TEA_WORKFLOW_BIN  Override bundled tea-workflow executable path",
  "  TEA_LENS_BIN      Override bundled tea-lens executable path",
  "  TEA_LENS_HOME     Override tea-lens daemon state directory",
  "  TEA_HTML_BIN      Override tea-html native WebView executable path for /html and html_view",
  "  TEA_FM_PLAYER     Override /fm audio backend (avfoundation|powershell|mpv|ffplay|cvlc|gst-play|mpg123)",
  "  TEA_FM_PLAYER_BIN Override /fm audio player executable path",
  "  TEA_VOICE_RECORDER Override /voice audio recorder (sox|ffmpeg|pw-record|arecord)",
  "  TEA_VOICE_RECORDER_BIN Override /voice audio recorder executable path",
  "  TEA_VOICE_INPUT_DEVICE Override /voice microphone input device name",
  "  TEA_NO_AUTO_UPDATE Set to 1 to disable startup update check notifications",
  "  TEA_PROMPT_SUGGESTIONS Override prompt suggestions mode (on|manual|off)",
  "",
  "Run 'tea <command> --help' for command options, or 'tea auth --help' for Pi auth commands.",
].join("\n");

async function resolvePiVersionForCli(cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const { buildPiChildEnv, readBundledPiVersion, resolvePiExecutable } = await import("./pi-runner.js");
  const piExec = resolvePiExecutable(env);
  if (piExec.source === "bundled") {
    return readBundledPiVersion();
  }
  const { resolveTeaHome } = await import("../core/config/paths/tea-paths.js");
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

export async function formatTeaVersionLine(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const [{ readInstalledTeaVersion }, piVersion] = await Promise.all([
    import("../core/config/auto-update.js"),
    resolvePiVersionForCli(cwd, env),
  ]);
  const teaVersion = readInstalledTeaVersion();
  return `tea ${teaVersion} (pi ${piVersion ?? "unknown"})`;
}

type SubcommandHandler = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<number>;

const TEA_SUBCOMMAND_HANDLERS = new Map<string, SubcommandHandler>([
  ["init", async (args, _cwd, env) => (await import("./init.js")).runInitCommand(args, env)],
  ["doctor", async (args, cwd, env) => (await import("./doctor.js")).runDoctorCommand(args, cwd, env)],
  ["trust", async (args, cwd, env) => (await import("./trust.js")).runTrustCommand(args, cwd, env)],
  ["update", async (args, cwd, env) => (await import("./update.js")).runUpdateCommand(args, cwd, env)],
  ["mcp", async (args, cwd, env) => (await import("./mcp-command.js")).runTeaMcpCommand(args, cwd, env)],
  ["guard", async (args, cwd, env) => (await import("./bundled-tool.js")).runBundledToolCommand("tea-guard", args, cwd, env)],
  ["memory", async (args, cwd, env) => (await import("./bundled-tool.js")).runBundledToolCommand("tea-memory", args, cwd, env)],
  ["workflow", async (args, cwd, env) => (await import("./bundled-tool.js")).runBundledToolCommand("tea-workflow", args, cwd, env)],
  ["lens", async (args, cwd, env) => {
    const [{ resolveTeaHome }, { resolveTeaLensChildEnv, resolveTeaLensCliArgsWithTrust }, { runBundledToolCommand }] = await Promise.all([
      import("../core/config/paths/tea-paths.js"),
      import("../core/config/lens/env.js"),
      import("./bundled-tool.js"),
    ]);
    const teaHome = resolveTeaHome(env);
    const forwardedArgs = resolveTeaLensCliArgsWithTrust(args, teaHome, cwd);
    return await runBundledToolCommand("tea-lens", forwardedArgs, cwd, resolveTeaLensChildEnv(teaHome, env));
  }],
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
    process.stdout.write(`${await formatTeaVersionLine(cwd, env)}\n`);
    return 0;
  }
  const handler = cmd ? TEA_SUBCOMMAND_HANDLERS.get(cmd) : undefined;
  if (handler) {
    return await handler(argv.slice(1), cwd, env);
  }
  const { runPiPassthrough } = await import("./pi-runner.js");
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
