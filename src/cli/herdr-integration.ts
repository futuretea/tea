import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { redactHighConfidenceSecrets } from "../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { scrubSubprocessEnv } from "../core/guard/subprocess-env.js";

const HERDR_INTEGRATION_DIR_NAME = "extensions";
const HERDR_PI_EXTENSION_FILE_NAME = "herdr-agent-state.ts";
const HERDR_PI_MARKER = "HERDR_INTEGRATION_ID=pi";
const INSTALL_TIMEOUT_MS = 15_000;
const STDERR_SNIPPET_MAX_CHARS = 500;

export interface HerdrInstallResultOk {
  ok: true;
  path: string;
  command: string;
  args: string[];
}

export interface HerdrInstallResultErr {
  ok: false;
  error: string;
}

export type HerdrInstallResult = HerdrInstallResultOk | HerdrInstallResultErr;

export interface HerdrSpawnResult {
  status: number | null;
  signal?: string | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: Error;
}

export type HerdrSpawnSyncFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: false;
    encoding: "utf8";
    timeout: number;
    stdio: ["ignore", "pipe", "pipe"];
  },
) => HerdrSpawnResult;

const defaultSpawnSync: HerdrSpawnSyncFn = (command, args, options) =>
  spawnSync(command, [...args], options);

function precheckPathNoSymlink(
  targetPath: string,
  expected: "dir" | "file",
): string | null {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return `Cannot inspect path before Herdr integration install: ${targetPath} (${err instanceof Error ? err.message : String(err)})`;
  }
  if (info.isSymbolicLink()) {
    return `Refusing to install Herdr integration through symbolic link: ${targetPath}`;
  }
  if (expected === "dir" && !info.isDirectory()) {
    return `Expected directory path before Herdr integration install: ${targetPath}`;
  }
  if (expected === "file" && !info.isFile()) {
    return `Expected regular file path before Herdr integration install: ${targetPath}`;
  }
  return null;
}

function hasValidInstalledMarker(filePath: string): boolean {
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink() || !info.isFile() || info.size === 0) return false;
    const len = Math.min(info.size, 4096);
    const buf = Buffer.alloc(len);
    const fd = openSync(filePath, "r");
    try {
      const read = readSync(fd, buf, 0, len, 0);
      return buf.toString("utf8", 0, read).includes(HERDR_PI_MARKER);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function sanitizeErrorText(raw: string): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  return sanitizeTerminalInlineText(redacted, { controlReplacement: " " }).slice(0, STDERR_SNIPPET_MAX_CHARS);
}

function cleanCommandLabel(command: string): string {
  return sanitizeTerminalInlineText(command, {
    newlineReplacement: "",
    tabReplacement: "",
    collapseWhitespace: false,
    trim: false,
  });
}

function formatStderrSnippet(raw: string | Buffer | null | undefined): string {
  if (raw == null) return "";
  return sanitizeErrorText(String(raw));
}

function precheckInstallPaths(dirPath: string, targetPath: string): string | null {
  const dirErr = precheckPathNoSymlink(dirPath, "dir");
  if (dirErr) return dirErr;
  return precheckPathNoSymlink(targetPath, "file");
}

function formatSpawnFailure(result: HerdrSpawnResult, command: string): string | null {
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code ?? "spawn error";
    return `Failed to run Herdr (${cleanCommandLabel(command)}, ${code}): ${sanitizeErrorText(result.error.message)}. Install Herdr or set HERDR_BIN_PATH.`;
  }
  if (result.status !== 0) {
    const stderr = formatStderrSnippet(result.stderr);
    const tag = result.signal ? `signal ${result.signal}` : `exit ${result.status ?? "null"}`;
    return `herdr integration install pi failed (${tag})${stderr ? `: ${stderr}` : ""}`;
  }
  return null;
}

export function installHerdrPiIntegration(options: {
  teaHome: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  spawnSyncFn?: HerdrSpawnSyncFn;
}): HerdrInstallResult {
  const teaHome = options.teaHome;
  const cwd = options.cwd;
  const env = options.env ?? process.env;
  const dirPath = join(teaHome, HERDR_INTEGRATION_DIR_NAME);
  const targetPath = join(dirPath, HERDR_PI_EXTENSION_FILE_NAME);

  const precheckErr = precheckInstallPaths(dirPath, targetPath);
  if (precheckErr) return { ok: false, error: precheckErr };

  const overrideBin = typeof env.HERDR_BIN_PATH === "string" ? env.HERDR_BIN_PATH.trim() : "";
  const command = overrideBin || "herdr";
  const args = ["integration", "install", "pi"];
  const spawnFn = options.spawnSyncFn ?? defaultSpawnSync;

  let result: HerdrSpawnResult;
  try {
    result = spawnFn(command, args, {
      cwd,
      env: {
        ...scrubSubprocessEnv(env),
        PI_CODING_AGENT_DIR: teaHome,
        TEA_HOME: teaHome,
      },
      shell: false,
      encoding: "utf8",
      timeout: INSTALL_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err));
    return { ok: false, error: `Failed to launch Herdr (${cleanCommandLabel(command)}): ${msg}` };
  }

  const spawnFailure = formatSpawnFailure(result, command);
  if (spawnFailure) return { ok: false, error: spawnFailure };
  if (!hasValidInstalledMarker(targetPath)) {
    return {
      ok: false,
      error: `Herdr exited 0 but official pi integration file with ${HERDR_PI_MARKER} was not found at ${targetPath}`,
    };
  }

  return { ok: true, path: targetPath, command, args };
}
