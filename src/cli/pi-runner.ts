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
    if (arg === "--agent-dir") {
      i += 2;
      continue;
    }
    if (arg.startsWith("--agent-dir=")) {
      i += 1;
      continue;
    }
    return arg;
  }
  return undefined;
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
  const injectExt = shouldInjectBuiltinExtension(userArgs);
  const bundled = injectExt
    ? (syncResult.bundledExtensions ?? resolveEffectiveConfig(teaHome, cwd, env).effective.bundledExtensions)
    : undefined;
  const childEnv = buildPiChildEnv(teaHome, piExec.source, env, bundled);
  const extArgs = await resolvePiExtensionArgs(piExec.source, bundled, childEnv, cwd, userArgs);
  const themeArgs = resolveBundledThemeArgs(injectExt, userArgs);
  const finalArgs = [...piExec.prefixArgs, ...extArgs, ...themeArgs, ...userArgs];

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
