import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { verifyProjectTrust } from "../../trust-ledger.js";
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
  ".py",
  ".pyi",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".sc",
  ".swift",
  ".php",
  ".phtml",
  ".rb",
  ".rake",
  ".cs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".c++",
  ".hpp",
  ".hh",
  ".hxx",
  ".h++",
  ".ipp",
  ".tpp",
  ".inl",
  ".lua",
]);

const WORKSPACE_MARKERS = [
  "go.mod",
  "go.work",
  "Cargo.toml",
  "tsconfig.json",
  "jsconfig.json",
  "pyproject.toml",
  "pyrightconfig.json",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "Pipfile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "build.sbt",
  "build.sc",
  "Package.swift",
  "composer.json",
  "phpstan.neon",
  "phpstan.neon.dist",
  "psalm.xml",
  "Gemfile",
  "Rakefile",
  ".ruby-version",
  "Directory.Build.props",
  "global.json",
  "compile_commands.json",
  "CMakeLists.txt",
  "meson.build",
  ".clangd",
  "compile_flags.txt",
  ".luarc.json",
  ".luarc.jsonc",
  ".luacheckrc",
  "stylua.toml",
  ".busted",
] as const;

const WORKSPACE_MARKER_FILE_EXTENSIONS = new Set([".csproj", ".sln", ".slnx", ".gemspec", ".rockspec"]);
const WORKSPACE_MARKER_DIR_EXTENSIONS = new Set([".xcodeproj", ".xcworkspace"]);

const SCAN_SUBDIRS = ["src", "lib", "pkg", "cmd", "app", "packages", "include", "Sources", "lua"] as const;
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

function dirHasSupportedSourceFile(dir: string, includeRootMarkers = false): boolean {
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
    const ext = extname(entry.name).toLowerCase();
    if (entry.isFile() && (SUPPORTED_EXTENSIONS.has(ext) || (includeRootMarkers && WORKSPACE_MARKER_FILE_EXTENSIONS.has(ext)))) {
      return true;
    }
    if (includeRootMarkers && entry.isDirectory() && WORKSPACE_MARKER_DIR_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true strictly when `cwd` is explicitly approved in `<TEA_HOME>/trust.json`.
 * Used to pass per-request `allow_workspace_bins` to `tea-lens` without ever enabling
 * untrusted repositories to execute `node_modules/.bin/*` in a shared daemon.
 */
export function isLensWorkspaceBinsTrusted(teaHome: string, cwd: string): boolean {
  if (!teaHome || !cwd) return false;
  return verifyProjectTrust(teaHome, cwd).status === "trusted";
}

function parseExplicitRootArg(args: readonly string[]): { readonly valid: boolean; readonly root?: string } {
  let root: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    let value: string | undefined;
    if (arg === "-C" || arg === "--root") {
      if (i + 1 >= args.length || args[i + 1] === "--") return { valid: false };
      value = args[i + 1];
      i += 1;
    } else if (arg.startsWith("--root=")) {
      value = arg.slice("--root=".length);
    } else if (arg.startsWith("-C") && arg.length > 2) {
      value = arg.slice(2);
    } else {
      continue;
    }
    if (!value || !value.trim() || root !== undefined) return { valid: false };
    root = value.trim();
  }
  return { valid: true, root };
}

function shouldSkipWorkspaceBinsFlag(args: readonly string[]): boolean {
  if (args.length === 0 || args[0] === "help") return true;
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "-h" ||
      arg === "--help" ||
      arg === "-V" ||
      arg === "--version" ||
      arg === "__serve" ||
      arg === "--allow-workspace-bins" ||
      arg.startsWith("--allow-workspace-bins=")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Prepends `--allow-workspace-bins` to `tea lens` CLI arguments strictly when the effective
 * target workspace (honoring `-C` / `--root` before `--`, failing closed on malformed or repeated
 * root flags) is approved in `<TEA_HOME>/trust.json`.
 */
export function resolveTeaLensCliArgsWithTrust(
  args: readonly string[],
  teaHome: string,
  cwd: string,
): readonly string[] {
  if (shouldSkipWorkspaceBinsFlag(args)) return args;
  const parsed = parseExplicitRootArg(args);
  if (!parsed.valid) return args;
  const targetDir = parsed.root ? resolve(cwd, parsed.root) : cwd;
  return isLensWorkspaceBinsTrusted(teaHome, targetDir) ? ["--allow-workspace-bins", ...args] : args;
}

function walkWorkspaceUpToGit(cwd: string, predicate: (dir: string) => boolean): boolean {
  if (!cwd) return false;
  let cur = resolve(cwd);
  for (let depth = 0; depth < 6; depth += 1) {
    if (predicate(cur)) return true;
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function dirHasTsLspBin(binDir: string): boolean {
  const candidates =
    process.platform === "win32"
      ? ["tsgo.exe", "tsgo.cmd", "typescript-language-server.cmd", "typescript-language-server.exe"]
      : ["tsgo", "typescript-language-server"];
  return candidates.some((name) => existsSync(join(binDir, name)));
}

/**
 * Checks whether a project-local TypeScript LSP binary exists in `<dir>/node_modules/.bin`
 * (bounded to the nearest `.git` workspace root, at most 6 ancestor levels).
 */
export function hasLocalTsWorkspaceLspBin(cwd: string): boolean {
  return walkWorkspaceUpToGit(cwd, (dir) => dirHasTsLspBin(join(dir, "node_modules", ".bin")));
}

function dirHasPythonLspBin(binDir: string): boolean {
  const candidates =
    process.platform === "win32"
      ? ["basedpyright-langserver.exe", "basedpyright-langserver.cmd", "pyright-langserver.cmd", "pyright-langserver.exe"]
      : ["basedpyright-langserver", "pyright-langserver"];
  return candidates.some((name) => existsSync(join(binDir, name)));
}

/**
 * Checks whether a project-local Python LSP binary exists in `<dir>/.venv/{bin|Scripts}`
 * or `<dir>/venv/{bin|Scripts}` (bounded to the nearest `.git` root, at most 6 ancestor levels).
 */
export function hasLocalPythonWorkspaceLspBin(cwd: string): boolean {
  const sub = process.platform === "win32" ? "Scripts" : "bin";
  return walkWorkspaceUpToGit(
    cwd,
    (dir) => dirHasPythonLspBin(join(dir, ".venv", sub)) || dirHasPythonLspBin(join(dir, "venv", sub)),
  );
}

function dirHasPhpLspBin(binDir: string): boolean {
  const candidates =
    process.platform === "win32"
      ? ["intelephense.cmd", "intelephense.exe", "phpactor.bat", "phpactor.cmd", "phpactor.exe", "phpactor"]
      : ["intelephense", "phpactor"];
  return candidates.some((name) => existsSync(join(binDir, name)));
}

/**
 * Checks whether a project-local PHP LSP binary exists in `<dir>/vendor/bin`
 * (bounded to the nearest `.git` workspace root, at most 6 ancestor levels).
 */
export function hasLocalPhpWorkspaceLspBin(cwd: string): boolean {
  return walkWorkspaceUpToGit(cwd, (dir) => dirHasPhpLspBin(join(dir, "vendor", "bin")));
}

/**
 * Fast bounded check (< 2ms, zero subprocesses) for whether `cwd` contains a supported
 * Go/TS/JS/Rust/Python/Java/Kotlin/Scala/Swift/PHP/Ruby/C#/C/C++/Lua codebase.
 * Used once at `session_start` to decide static activation of the native `lens` tool (0 tokens in non-code repos).
 */
export function detectSupportedLensWorkspace(cwd: string): boolean {
  if (!cwd) return false;
  for (const marker of WORKSPACE_MARKERS) {
    if (existsSync(join(cwd, marker))) return true;
  }
  if (dirHasSupportedSourceFile(cwd, true)) return true;
  for (const sub of SCAN_SUBDIRS) {
    if (dirHasSupportedSourceFile(join(cwd, sub))) return true;
  }
  return false;
}
