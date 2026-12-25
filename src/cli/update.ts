import { spawn } from "node:child_process";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import {
  type PackageManagerInvocation,
  type TeaInstallKind,
  type UpdateCheckOutcome,
  checkForTeaUpdate,
  detectTeaInstallKind,
  formatManualUpdateHint,
  resolveTeaUpdateInvocation,
} from "../core/config/auto-update.js";
import { scrubSubprocessEnv } from "../core/guard/subprocess-env.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../core/guard/secret-redact.js";

const CLI_FETCH_TIMEOUT_MS = 10_000;

const TEA_UPDATE_HELP = [
  "Usage: tea update [options]",
  "",
  "Check for and install the latest stable @futuretea/tea release.",
  "",
  "Options:",
  "  --check     Check npm for a newer version without installing",
  "  --force     Reinstall the latest stable version even if already up to date",
  "  -h, --help  Show this help",
  "",
  "Notes:",
  "  - Updates @futuretea/tea (including its bundled Pi runtime) using the matching",
  "    global package manager (npm sibling of active Node, or pnpm).",
  "  - Local checkouts, npx runs, and project-local installs are never overwritten",
  "    automatically; tea update prints the manual command instead.",
].join("\n");

export interface UpdateCommandDeps {
  readonly checkUpdate?: (options: {
    teaHome: string;
    enabled: boolean;
    env: NodeJS.ProcessEnv;
    force: boolean;
    timeoutMs: number;
    installKind: TeaInstallKind;
  }) => Promise<UpdateCheckOutcome>;
  readonly detectInstallKind?: (env: NodeJS.ProcessEnv) => TeaInstallKind;
  readonly resolveInvocation?: (
    version: string,
    installKind: TeaInstallKind,
    env: NodeJS.ProcessEnv,
  ) => PackageManagerInvocation | null;
  readonly runInstaller?: (
    invocation: PackageManagerInvocation,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<number>;
  readonly writeOut?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
}

function defaultRunInstaller(
  invocation: PackageManagerInvocation,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  return new Promise<number>((resolveCode) => {
    const child = spawn(invocation.command, [...invocation.args], {
      cwd,
      env: scrubSubprocessEnv(env),
      stdio: "inherit",
      shell: false,
    });

    const forwardSigInt = () => child.kill("SIGINT");
    const forwardSigTerm = () => child.kill("SIGTERM");
    process.on("SIGINT", forwardSigInt);
    process.on("SIGTERM", forwardSigTerm);

    const cleanup = () => {
      process.off("SIGINT", forwardSigInt);
      process.off("SIGTERM", forwardSigTerm);
    };

    child.on("error", (err) => {
      cleanup();
      process.stderr.write(`[tea] failed to run ${invocation.manager} (${invocation.command}): ${err.message}\n`);
      resolveCode(1);
    });

    child.on("close", (code, signal) => {
      cleanup();
      if (typeof code === "number") {
        resolveCode(code);
        return;
      }
      if (signal === "SIGINT") {
        resolveCode(130);
        return;
      }
      if (signal === "SIGTERM") {
        resolveCode(143);
        return;
      }
      resolveCode(1);
    });
  });
}

function describeInstallKind(installKind: TeaInstallKind): string {
  switch (installKind) {
    case "npm-global":
      return "global npm install";
    case "pnpm-global":
      return "global pnpm install";
    case "npx":
      return "npx ephemeral run";
    case "project-local":
      return "project-local install";
    case "local-checkout":
      return "local checkout";
  }
}

type ParsedUpdateArgs =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly unknownArg: string }
  | { readonly kind: "run"; readonly checkOnly: boolean; readonly force: boolean };

function parseUpdateArgs(argv: readonly string[]): ParsedUpdateArgs {
  let checkOnly = false;
  let force = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--check") {
      checkOnly = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    return { kind: "error", unknownArg: arg };
  }
  return { kind: "run", checkOnly, force };
}

function writeCheckOnlyOutcome(
  outcome: Extract<UpdateCheckOutcome, { status: "up_to_date" | "update_available" }>,
  installKind: TeaInstallKind,
  writeOut: (text: string) => void,
): number {
  if (outcome.status === "update_available") {
    const upgradeCmd =
      installKind === "npm-global" || installKind === "pnpm-global" ? "tea update" : outcome.manualCommand;
    writeOut(
      `Update available: @futuretea/tea v${outcome.currentVersion} -> v${outcome.latestVersion}\n` +
        `Run '${upgradeCmd}' to upgrade.\n`,
    );
  } else {
    writeOut(`@futuretea/tea v${outcome.currentVersion} is up to date.\n`);
  }
  return 0;
}

interface ResolvedUpdateDeps {
  readonly checkUpdate: NonNullable<UpdateCommandDeps["checkUpdate"]>;
  readonly detectInstallKind: NonNullable<UpdateCommandDeps["detectInstallKind"]>;
  readonly resolveInvocation: NonNullable<UpdateCommandDeps["resolveInvocation"]>;
  readonly runInstaller: NonNullable<UpdateCommandDeps["runInstaller"]>;
  readonly writeOut: NonNullable<UpdateCommandDeps["writeOut"]>;
  readonly writeErr: NonNullable<UpdateCommandDeps["writeErr"]>;
}

function resolveUpdateDeps(deps: UpdateCommandDeps): ResolvedUpdateDeps {
  return {
    checkUpdate: deps.checkUpdate ?? checkForTeaUpdate,
    detectInstallKind: deps.detectInstallKind ?? ((e) => detectTeaInstallKind(undefined, e)),
    resolveInvocation:
      deps.resolveInvocation ??
      ((v, kind, e) => resolveTeaUpdateInvocation(v, { installKind: kind, env: e })),
    runInstaller: deps.runInstaller ?? defaultRunInstaller,
    writeOut: deps.writeOut ?? ((text) => process.stdout.write(text)),
    writeErr: deps.writeErr ?? ((text) => process.stderr.write(text)),
  };
}

async function executeResolvedUpdate(params: {
  currentVersion: string;
  targetVersion: string;
  installKind: TeaInstallKind;
  cwd: string;
  env: NodeJS.ProcessEnv;
  resolved: ResolvedUpdateDeps;
}): Promise<number> {
  const { currentVersion, targetVersion, installKind, cwd, env, resolved } = params;
  const invocation = resolved.resolveInvocation(targetVersion, installKind, env);
  if (!invocation) {
    resolved.writeErr(
      `[tea] cannot run automatic install for ${describeInstallKind(installKind)}.\n` +
        `Run manually: ${formatManualUpdateHint(targetVersion, installKind)}\n`,
    );
    return 1;
  }

  resolved.writeOut(
    `[tea] updating @futuretea/tea v${currentVersion} -> v${targetVersion} via ${invocation.manager}...\n`,
  );
  const code = await resolved.runInstaller(invocation, cwd, env);
  if (code !== 0) {
    resolved.writeErr(`[tea] update failed (${invocation.manager} exited with code ${code}).\n`);
    return code;
  }
  resolved.writeOut(`[tea] updated @futuretea/tea to v${targetVersion}.\n`);
  return 0;
}

export async function runUpdateCommand(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: UpdateCommandDeps = {},
): Promise<number> {
  const resolved = resolveUpdateDeps(deps);
  const parsed = parseUpdateArgs(argv);
  if (parsed.kind === "help") {
    resolved.writeOut(`${TEA_UPDATE_HELP}\n`);
    return 0;
  }
  if (parsed.kind === "error") {
    resolved.writeErr(`[tea] unknown option for 'tea update': ${parsed.unknownArg}\nRun 'tea update --help' for usage.\n`);
    return 1;
  }

  const teaHome = resolveTeaHome(env);
  const installKind = resolved.detectInstallKind(env);
  const outcome = await resolved.checkUpdate({
    teaHome,
    enabled: true,
    env,
    force: true,
    timeoutMs: CLI_FETCH_TIMEOUT_MS,
    installKind,
  });

  if (outcome.status === "error") {
    const safeError = sanitizeTerminalInlineText(redactHighConfidenceSecrets(outcome.error).text);
    resolved.writeErr(`[tea] update check failed: ${safeError}\n`);
    return 1;
  }
  if (outcome.status !== "up_to_date" && outcome.status !== "update_available") {
    resolved.writeErr(`[tea] update check did not complete (${outcome.status}).\n`);
    return 1;
  }
  if (parsed.checkOnly) {
    return writeCheckOnlyOutcome(outcome, installKind, resolved.writeOut);
  }
  if (outcome.status === "up_to_date" && !parsed.force) {
    resolved.writeOut(`@futuretea/tea v${outcome.currentVersion} is already up to date.\n`);
    return 0;
  }

  return await executeResolvedUpdate({
    currentVersion: outcome.currentVersion,
    targetVersion: outcome.latestVersion,
    installKind,
    cwd,
    env,
    resolved,
  });
}
