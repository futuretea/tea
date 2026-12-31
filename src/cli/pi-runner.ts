import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEffectiveConfig, syncGlobalPiSettings } from "../core/config-layers.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import {
  type BundledExtensionsConfig,
  TEA_RESUME_HINT_FILE_ENV,
  type TeaResumeHintPayload,
} from "../core/config-schema.js";
import { withBundledToolsPath } from "../core/config/bundled-tools.js";
import { resolveTeaLensChildEnv } from "../core/config/lens/env.js";
import { prepareTeaMcpLaunch, resolveTeaMcpChildEnv } from "../core/config/mcp/session-key.js";
import { resolveBundledThemePaths, resolveBundledThemesDir } from "../core/config/bundled-themes.js";
import {
  listConfiguredTeamProfiles,
  parseTeaRouteIdFromRef,
  resolveActiveTeamProfile,
} from "../core/config/routing/team-config.js";
import type { TeamConfig } from "../core/config-schema.js";

const requireFromHere = createRequire(import.meta.url);
let cachedBundledPiPackageDir: string | undefined;

function resolveBundledPiPackageDir(): string {
  if (cachedBundledPiPackageDir) return cachedBundledPiPackageDir;
  const entryPath = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  let dir = dirname(entryPath);
  while (true) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
        if (parsed.name === "@earendil-works/pi-coding-agent") {
          cachedBundledPiPackageDir = dir;
          return dir;
        }
      } catch (err) {
        void err;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Unable to locate bundled @earendil-works/pi-coding-agent package directory");
}

export function readBundledPiVersion(): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(resolveBundledPiPackageDir(), "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

export const PI_BUILTIN_SUBCOMMANDS = new Set<string>([
  "auth",
  "config",
  "mcp",
  "install",
  "remove",
  "uninstall",
  "update",
  "list",
]);

export interface ResolvedPiExecutable {
  command: string;
  prefixArgs: string[];
  source: "TEA_PI_BIN" | "bundled";
  displayPath: string;
}

export function extractLeadingSubcommand(userArgs: readonly string[]): string | undefined {
  let i = 0;
  while (i < userArgs.length) {
    const arg = userArgs[i];
    if (!arg) break;
    if (arg === "--agent-dir" || arg === "--team") {
      i += 2;
      continue;
    }
    if (arg.startsWith("--agent-dir=") || arg.startsWith("--team=")) {
      i += 1;
      continue;
    }
    return arg;
  }
  return undefined;
}

export interface ParsedTeaTeamStartupFlags {
  readonly ok: true;
  readonly cliTeam?: string;
  readonly envTeam?: string;
  readonly hasExplicitModel: boolean;
  readonly hasExplicitThinking: boolean;
  readonly hasSessionTarget: boolean;
  readonly hasHelpFlag: boolean;
}

const MODEL_VALUE_FLAGS = new Set(["--model", "--provider", "--models"]);
const MODEL_PREFIXES = ["--model=", "--provider=", "--models="];
const SESSION_BOOL_FLAGS = new Set(["-c", "--continue", "-r", "--resume"]);
const SESSION_VALUE_FLAGS = new Set(["--session", "--session-id", "--fork"]);
const SESSION_PREFIXES = ["--session=", "--session-id=", "--fork="];
const PI_OTHER_VALUE_FLAGS = new Set([
  "--append-system-prompt",
  "--system-prompt",
  "--name",
  "-n",
  "--mode",
  "--api-key",
  "--session-dir",
  "--agent-dir",
  "--tools",
  "-t",
  "--exclude-tools",
  "-xt",
  "--extension",
  "-e",
  "--skill",
  "--prompt-template",
  "--theme",
  "--use-theme",
  "--tui-mode",
  "--export",
]);

function hasAnyPrefix(arg: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => arg.startsWith(p));
}

function readNextFlagValue(
  userArgs: readonly string[],
  index: number,
  flagName: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const next = userArgs[index + 1];
  if (!next || next.startsWith("-")) {
    return { ok: false, error: `${flagName} requires a team profile name (e.g. tea --team codex).` };
  }
  return { ok: true, value: next.trim() };
}

interface StartupFlagScanState {
  cliTeam?: string;
  hasExplicitModel: boolean;
  hasExplicitThinking: boolean;
  hasSessionTarget: boolean;
  hasHelpFlag: boolean;
}

function classifyNonTeamStartupFlag(arg: string, state: StartupFlagScanState): number {
  if (arg === "--help" || arg === "-h") { state.hasHelpFlag = true; return 0; }
  if (MODEL_VALUE_FLAGS.has(arg)) { state.hasExplicitModel = true; return 1; }
  if (hasAnyPrefix(arg, MODEL_PREFIXES)) { state.hasExplicitModel = true; return 0; }
  if (arg === "--thinking") { state.hasExplicitThinking = true; return 1; }
  if (arg.startsWith("--thinking=")) { state.hasExplicitThinking = true; return 0; }
  if (SESSION_BOOL_FLAGS.has(arg)) { state.hasSessionTarget = true; return 0; }
  if (SESSION_VALUE_FLAGS.has(arg)) { state.hasSessionTarget = true; return 1; }
  if (hasAnyPrefix(arg, SESSION_PREFIXES)) { state.hasSessionTarget = true; return 0; }
  return PI_OTHER_VALUE_FLAGS.has(arg) ? 1 : 0;
}

export function parseTeaTeamStartupFlags(
  userArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedTeaTeamStartupFlags | { readonly ok: false; readonly error: string } {
  const state: StartupFlagScanState = {
    hasExplicitModel: false,
    hasExplicitThinking: false,
    hasSessionTarget: false,
    hasHelpFlag: false,
  };

  for (let i = 0; i < userArgs.length; i += 1) {
    const arg = userArgs[i]!;
    if (arg === "--") break;
    if (arg === "--team") {
      const val = readNextFlagValue(userArgs, i, "--team");
      if (!val.ok) return val;
      state.cliTeam = val.value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--team=")) {
      const value = arg.slice("--team=".length).trim();
      if (!value) return { ok: false, error: "--team requires a non-empty team profile name (e.g. tea --team=codex)." };
      state.cliTeam = value;
      continue;
    }
    i += classifyNonTeamStartupFlag(arg, state);
  }

  const envTeam = env.TEA_TEAM?.trim() || undefined;
  return { ok: true, ...state, envTeam };
}

function buildTeamLeaderLaunchArgs(
  resolved: ReturnType<typeof resolveActiveTeamProfile>,
  parsed: ParsedTeaTeamStartupFlags,
): { readonly extraPiArgs: string[]; readonly extraEnv: Record<string, string> } {
  const extraPiArgs: string[] = [];
  const extraEnv: Record<string, string> = {};
  if (parsed.hasSessionTarget && !parsed.cliTeam) {
    extraEnv.TEA_TEAM_RESUMED_SESSION = "1";
  }
  if (parsed.hasExplicitModel) {
    extraEnv.TEA_TEAM_MODEL_EXPLICIT = "1";
    return { extraPiArgs, extraEnv };
  }
  const leader = resolved.slots.leader;
  if (!parsed.hasSessionTarget && leader?.model) {
    extraPiArgs.push("--model", leader.model);
    if (leader.effort && !parseTeaRouteIdFromRef(leader.model) && !parsed.hasExplicitThinking) {
      extraPiArgs.push("--thinking", leader.effort);
    }
  }
  return { extraPiArgs, extraEnv };
}

export function resolveTeaTeamLaunchArgs(args: {
  readonly userArgs: readonly string[];
  readonly teamConfig: TeamConfig;
  readonly env: NodeJS.ProcessEnv;
}):
  | { readonly ok: true; readonly extraPiArgs: string[]; readonly extraEnv: Record<string, string> }
  | { readonly ok: false; readonly error: string } {
  const parsed = parseTeaTeamStartupFlags(args.userArgs, args.env);
  if (!parsed.ok) return parsed;
  if (parsed.hasHelpFlag) return { ok: true, extraPiArgs: [], extraEnv: {} };
  const requested = parsed.cliTeam ?? parsed.envTeam;
  if (!requested) return { ok: true, extraPiArgs: [], extraEnv: {} };

  const scope = parsed.cliTeam ? "cli" : "env";
  const resolved = resolveActiveTeamProfile(args.teamConfig, { teamId: requested, scope });
  if (resolved.missingRequestedId) {
    const available = listConfiguredTeamProfiles(args.teamConfig).map((t) => t.key).join(", ") || "none";
    const sourceLabel = parsed.cliTeam ? `--team "${requested}"` : `TEA_TEAM="${requested}"`;
    return {
      ok: false,
      error: `Unknown team ${sourceLabel}. Configured teams: ${available} (configure team.profiles in tea.config.json or via /team).`,
    };
  }
  return { ok: true, ...buildTeamLeaderLaunchArgs(resolved, parsed) };
}

export function shouldInjectBuiltinExtension(userArgs: readonly string[]): boolean {
  const first = extractLeadingSubcommand(userArgs);
  return !(first !== undefined && PI_BUILTIN_SUBCOMMANDS.has(first));
}

export function resolvePiExecutable(env: NodeJS.ProcessEnv = process.env): ResolvedPiExecutable {
  const override = env.TEA_PI_BIN?.trim();
  if (override) {
    return {
      command: override,
      prefixArgs: [],
      source: "TEA_PI_BIN",
      displayPath: override,
    };
  }
  const cliJsPath = join(resolveBundledPiPackageDir(), "dist", "bundle", "cli.js");
  return {
    command: process.execPath,
    prefixArgs: [cliJsPath],
    source: "bundled",
    displayPath: cliJsPath,
  };
}

export function resolveBuiltinExtensionEntry(): string {
  return fileURLToPath(new URL("../extensions/index.js", import.meta.url));
}

function resolveBundledPackageEntry(pkgName: string): string | undefined {
  try {
    const pkgJsonPath = requireFromHere.resolve(`${pkgName}/package.json`);
    const entry = join(dirname(pkgJsonPath), "dist", "index.ts");
    return existsSync(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

export function resolveBundledGoalExtensionEntry(): string | undefined {
  return resolveBundledPackageEntry("@narumitw/pi-goal");
}

export function resolveBuiltinExtensionEntries(
  bundled: Partial<BundledExtensionsConfig> = { goal: true },
): string[] {
  const entries = [resolveBuiltinExtensionEntry()];
  if (bundled.goal !== false) {
    const goalEntry = resolveBundledGoalExtensionEntry();
    if (goalEntry) entries.push(goalEntry);
  }
  return entries;
}

export function buildPiChildEnv(
  teaHome: string,
  piSource: ResolvedPiExecutable["source"],
  env: NodeJS.ProcessEnv = process.env,
  bundled: Partial<BundledExtensionsConfig> = { teaMcp: true, teaGuard: true, teaMemory: true, teaWorkflow: true, teaLens: true },
): NodeJS.ProcessEnv {
  const baseEnv = withBundledToolsPath(env, bundled);
  const mcpScoped = bundled.teaMcp === false ? baseEnv : resolveTeaMcpChildEnv(teaHome, baseEnv);
  const lensScoped = bundled.teaLens === false ? mcpScoped : resolveTeaLensChildEnv(teaHome, mcpScoped);
  const childEnv: NodeJS.ProcessEnv = {
    ...lensScoped,
    PI_CODING_AGENT_DIR: teaHome,
    TEA_HOME: teaHome,
  };
  if (piSource === "bundled" && env.PI_SKIP_VERSION_CHECK === undefined) {
    childEnv.PI_SKIP_VERSION_CHECK = "1";
  }
  return childEnv;
}

function quoteShellArg(value: string): string {
  if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatTeaResumeCommand(
  payload: TeaResumeHintPayload,
  options: { teaHome: string; defaultTeaHome: string },
): string {
  const parts: string[] = [];
  if (resolve(options.teaHome) !== resolve(options.defaultTeaHome)) {
    parts.push(`TEA_HOME=${quoteShellArg(options.teaHome)}`);
  }
  parts.push("tea");
  if (payload.customSessionDir) {
    parts.push("--session-dir", quoteShellArg(payload.customSessionDir));
  }
  parts.push("--session", quoteShellArg(payload.sessionTarget));
  return parts.join(" ");
}

function createResumeHintSlot(enabled: boolean): { dir?: string; file?: string } {
  if (!enabled) return {};
  try {
    const dir = mkdtempSync(join(tmpdir(), "tea-resume-"));
    return { dir, file: join(dir, "resume.json") };
  } catch {
    return {};
  }
}

function readAndCleanupResumeHint(slot: { dir?: string; file?: string }): TeaResumeHintPayload | undefined {
  try {
    if (!slot.file || !existsSync(slot.file)) return undefined;
    const parsed = JSON.parse(readFileSync(slot.file, "utf8")) as Partial<TeaResumeHintPayload>;
    if (typeof parsed.sessionTarget !== "string" || !parsed.sessionTarget.trim()) return undefined;
    return {
      sessionTarget: parsed.sessionTarget,
      ...(typeof parsed.customSessionDir === "string" && parsed.customSessionDir.trim()
        ? { customSessionDir: parsed.customSessionDir }
        : {}),
    };
  } catch {
    return undefined;
  } finally {
    if (slot.dir) {
      rmSync(slot.dir, { recursive: true, force: true });
    }
  }
}

function resolveBundledThemeArgs(injectExt: boolean, userArgs: readonly string[]): string[] {
  if (!injectExt || userArgs.includes("--no-themes")) return [];
  return resolveBundledThemePaths().length > 0 ? ["--theme", resolveBundledThemesDir()] : [];
}

async function piExitsBeforeExtensions(userArgs: readonly string[]): Promise<boolean> {
  if (!userArgs.some((arg) => arg === "--export" || arg === "--version" || arg === "-v")) return false;
  // Pi strips --agent-dir pairs only before the first --, then parses the full remaining argv.
  const options = [...userArgs];
  for (let i = 0; i < options.length && options[i] !== "--";) {
    if (options[i] === "--agent-dir") options.splice(i, 2);
    else i++;
  }
  const { parseArgs } = await import("@earendil-works/pi-coding-agent");
  const parsed = parseArgs(options);
  return Boolean(parsed.export || parsed.version);
}

async function resolvePiExtensionArgs(
  source: ResolvedPiExecutable["source"],
  bundled: BundledExtensionsConfig | undefined,
  childEnv: NodeJS.ProcessEnv,
  cwd: string,
  userArgs: readonly string[],
): Promise<string[]> {
  if (!bundled) return [];
  const args = resolveBuiltinExtensionEntries(bundled).flatMap((entry) => ["-e", entry]);
  if (source !== "bundled" || await piExitsBeforeExtensions(userArgs)) return args;

  // Use the physical cwd Pi sees after chdir, without changing unrelated settings sync.
  const config = childEnv.TEA_CONFIG?.trim();
  let mcpConfig = bundled;
  if (config && !isAbsolute(config) && cwd !== process.cwd()) {
    let piCwd: string;
    try {
      piCwd = realpathSync.native(cwd);
    } catch {
      // Leave the decision to the extension; spawn reports an unusable cwd.
      return args;
    }
    const env = { ...childEnv, TEA_CONFIG: resolve(piCwd, config) };
    mcpConfig = resolveEffectiveConfig(resolveTeaHome(env), piCwd, env).effective.bundledExtensions;
  }
  if (prepareTeaMcpLaunch(mcpConfig, childEnv, cwd)) args.push("--no-mcp");
  return args;
}

async function prepareLaunchSetup(params: {
  readonly teaHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly userArgs: readonly string[];
  readonly piSource: ResolvedPiExecutable["source"];
  readonly syncBundled?: BundledExtensionsConfig;
}): Promise<
  | { readonly ok: true; readonly injectExt: boolean; readonly childEnv: NodeJS.ProcessEnv; readonly finalArgs: string[] }
  | { readonly ok: false; readonly error: string }
> {
  const { teaHome, cwd, env, userArgs, piSource, syncBundled } = params;
  const injectExt = shouldInjectBuiltinExtension(userArgs);
  const effectiveForLaunch = injectExt ? resolveEffectiveConfig(teaHome, cwd, env).effective : undefined;
  const bundled = injectExt ? (syncBundled ?? effectiveForLaunch?.bundledExtensions) : undefined;
  const skipTeamValidation = !injectExt || await piExitsBeforeExtensions(userArgs);
  const teamLaunch = !skipTeamValidation && effectiveForLaunch
    ? resolveTeaTeamLaunchArgs({ userArgs, teamConfig: effectiveForLaunch.team, env })
    : { ok: true as const, extraPiArgs: [], extraEnv: {} };
  if (!teamLaunch.ok) return teamLaunch;

  const childEnv = {
    ...buildPiChildEnv(teaHome, piSource, env, bundled),
    ...teamLaunch.extraEnv,
  };
  const extArgs = await resolvePiExtensionArgs(piSource, bundled, childEnv, cwd, userArgs);
  const themeArgs = resolveBundledThemeArgs(injectExt, userArgs);
  const finalArgs = [...extArgs, ...themeArgs, ...teamLaunch.extraPiArgs, ...userArgs];
  return { ok: true, injectExt, childEnv, finalArgs };
}

export async function runPiPassthrough(
  userArgs: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const teaHome = resolveTeaHome(env);
  const defaultTeaHome = resolveTeaHome({ HOME: env.HOME, USERPROFILE: env.USERPROFILE });

  const syncResult = await syncGlobalPiSettings(teaHome, env);
  for (const warn of syncResult.warnings) {
    process.stderr.write(`[tea] warning: ${warn}\n`);
  }

  const piExec = resolvePiExecutable(env);
  const launch = await prepareLaunchSetup({
    teaHome, cwd, env, userArgs, piSource: piExec.source, syncBundled: syncResult.bundledExtensions,
  });
  if (!launch.ok) {
    process.stderr.write(`[tea] error: ${launch.error}\n`);
    return 1;
  }

  const { injectExt, childEnv } = launch;
  const finalArgs = [...piExec.prefixArgs, ...launch.finalArgs];

  const resumeSlot = createResumeHintSlot(injectExt && Boolean(process.stdout.isTTY));
  if (resumeSlot.file) {
    childEnv[TEA_RESUME_HINT_FILE_ENV] = resumeSlot.file;
  }

  return await new Promise<number>((resolveCode) => {
    const child = spawn(piExec.command, finalArgs, {
      cwd,
      env: childEnv,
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
      readAndCleanupResumeHint(resumeSlot);
      process.stderr.write(`[tea] failed to launch Pi (${piExec.displayPath}): ${err.message}\n`);
      resolveCode(1);
    });

    child.on("close", (code, signal) => {
      cleanup();
      const resumeHint = readAndCleanupResumeHint(resumeSlot);
      if (code === 0 && resumeHint && process.stdout.isTTY) {
        const resumeCmd = formatTeaResumeCommand(resumeHint, { teaHome, defaultTeaHome });
        process.stdout.write(`\x1b[2mResume with Tea:\x1b[0m\n${resumeCmd}\n`);
      }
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
