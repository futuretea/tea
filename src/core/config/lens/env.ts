import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";
import { resolveBundledToolBinary, withBundledToolsPath } from "../bundled-tools.js";
import { resolveTeaHome } from "../paths/tea-paths.js";

export type TeaLensBinarySource = "env" | "bundled-native" | "path";

export interface ResolvedTeaLensExecutable {
  readonly command: string;
  readonly source: TeaLensBinarySource;
}

const SUPPORTED_EXTENSIONS = new Set([
  ".go",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".rs",
]);

const WORKSPACE_MARKERS = [
  "go.mod",
  "go.work",
  "Cargo.toml",
  "tsconfig.json",
  "jsconfig.json",
] as const;

const SCAN_SUBDIRS = ["src", "lib", "pkg", "cmd", "app", "packages"] as const;
const MAX_DIR_ENTRIES_SCAN = 128;

export function isSupportedLensFilePath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  return SUPPORTED_EXTENSIONS.has(extname(trimmed).toLowerCase());
}

/**
 * Resolves child environment for invoking `tea-lens`:
 * - Explicit `TEA_LENS_HOME` is always honored.
 * - Default `TEA_HOME` (`~/.tea`) leaves `TEA_LENS_HOME` unset so `tea` shares
 *   one warm LSP daemon with standalone terminal `tea-lens` sessions.
 * - Non-default custom `TEA_HOME` profiles (e.g. isolated profiles or tests)
 *   scope `TEA_LENS_HOME` to `<TEA_HOME>/lens-state`.
 */
export function resolveTeaLensChildEnv(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const withPath = withBundledToolsPath(env, {
    teaMcp: false,
    teaGuard: false,
    teaMemory: false,
    teaWorkflow: false,
    teaLens: true,
  });
  if (env.TEA_LENS_HOME?.trim()) return withPath;
  const effectiveHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const defaultTeaHome = resolveTeaHome({}, effectiveHome);
  if (resolve(teaHome) === resolve(defaultTeaHome)) {
    return withPath;
  }
  return {
    ...withPath,
    TEA_LENS_HOME: join(teaHome, "lens-state"),
  };
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinaryOnPath(binName: string, env: NodeJS.ProcessEnv): string | undefined {
  let rawPath = "";
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      rawPath = env[key] ?? "";
      break;
    }
  }
  if (!rawPath) return undefined;
  const names = process.platform === "win32" ? [`${binName}.exe`, binName] : [binName];
  for (const dir of rawPath.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = join(trimmed, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveTeaLensExecutable(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTeaLensExecutable | undefined {
  const bundled = resolveBundledToolBinary("tea-lens", env);
  if (bundled) {
    if (bundled.source === "env" && !isExecutableFile(bundled.command)) {
      const onPath = findBinaryOnPath(bundled.command, env);
      return onPath ? { command: onPath, source: "env" } : undefined;
    }
    return { command: bundled.command, source: bundled.source };
  }
  const onPath = findBinaryOnPath("tea-lens", env);
  return onPath ? { command: onPath, source: "path" } : undefined;
}

function dirHasSupportedSourceFile(dir: string): boolean {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  const limit = Math.min(entries.length, MAX_DIR_ENTRIES_SCAN);
  for (let i = 0; i < limit; i += 1) {
    const entry = entries[i]!;
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && isSupportedLensFilePath(entry.name)) {
      return true;
    }
  }
  return false;
}

/**
 * Fast bounded check (< 2ms, zero subprocesses) for whether `cwd` contains a Go/TS/JS/Rust codebase.
 * Used once at `session_start` to decide static activation of the native `lens` tool (0 tokens in non-code repos).
 */
export function detectSupportedLensWorkspace(cwd: string): boolean {
  if (!cwd) return false;
  for (const marker of WORKSPACE_MARKERS) {
    if (existsSync(join(cwd, marker))) return true;
  }
  if (dirHasSupportedSourceFile(cwd)) return true;
  for (const sub of SCAN_SUBDIRS) {
    if (dirHasSupportedSourceFile(join(cwd, sub))) return true;
  }
  return false;
}
