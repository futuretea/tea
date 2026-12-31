import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { resolveOptionalNativeToolBinary } from "../../config/bundled-tools.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

export const HTML_VIEW_BIN_ENV = "TEA_HTML_BIN";
const DOCTOR_PROBE_TIMEOUT_MS = 5_000;
const MAX_DOCTOR_REASON_CHARS = 500;

export type TeaHtmlBinarySource = "env" | "bundled-native" | "path";

export type TeaHtmlDetectResult =
  | { readonly ok: true; readonly executablePath: string; readonly source: TeaHtmlBinarySource }
  | { readonly ok: false; readonly message: string };

export interface TeaHtmlDoctorReport {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly ready: boolean;
  readonly display_available: boolean;
  readonly webview_version?: string;
  readonly reason?: string;
}

export interface TeaHtmlDetectOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly isExecutableFile?: (candidate: string) => boolean;
  readonly resolveBundled?: () => string | undefined;
}

function defaultIsExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform === "win32") return true;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function formatDoctorDetail(raw: string): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  const inline = sanitizeTerminalInlineText(redacted).trim();
  if (inline.length <= MAX_DOCTOR_REASON_CHARS) return inline;
  return `${inline.slice(0, MAX_DOCTOR_REASON_CHARS - 1)}…`;
}

function findWindowsGlobalNativeBinary(
  dir: string,
  binName: string,
  checkExec: (candidate: string) => boolean,
): string | undefined {
  const candidates = [
    join(dir, "node_modules", "@futuretea", "tea-html-win32-x64-msvc", "bin", `${binName}.exe`),
    join(
      dir,
      "node_modules",
      "@futuretea",
      "tea-html",
      "node_modules",
      "@futuretea",
      "tea-html-win32-x64-msvc",
      "bin",
      `${binName}.exe`,
    ),
  ];
  for (const candidate of candidates) {
    if (checkExec(candidate)) return candidate;
  }
  return undefined;
}

function findBinaryOnPath(
  binName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  checkExec: (candidate: string) => boolean,
): string | undefined {
  let rawPath = "";
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      rawPath = env[key] ?? "";
      break;
    }
  }
  if (!rawPath) return undefined;
  const pathSep = platform === "win32" ? ";" : delimiter;
  for (const dir of rawPath.split(pathSep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    if (platform === "win32") {
      const exe = join(trimmed, `${binName}.exe`);
      if (checkExec(exe)) return exe;
      // Global `npm i -g @futuretea/tea-html` writes `tea-html.cmd` + a POSIX `tea-html` shim.
      // Never select the extensionless POSIX shim under `shell: false`; resolve the native .exe instead.
      const nativeFromNpm = findWindowsGlobalNativeBinary(trimmed, binName, checkExec);
      if (nativeFromNpm) return nativeFromNpm;
      continue;
    }
    const candidate = join(trimmed, binName);
    if (checkExec(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolves the `tea-html` native WebView helper executable:
 * 1. Explicit `TEA_HTML_BIN` override (fails closed if missing or non-executable).
 * 2. Bundled optional `@futuretea/tea-html-<platform>` package binary.
 * 3. `tea-html` executable discovered on `PATH`.
 */
export function resolveTeaHtmlExecutable(options: TeaHtmlDetectOptions = {}): TeaHtmlDetectResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const checkExec = options.isExecutableFile ?? ((p: string) => defaultIsExecutableFile(p, platform));

  const override = env[HTML_VIEW_BIN_ENV]?.trim();
  if (override) {
    if (checkExec(override)) {
      return { ok: true, executablePath: override, source: "env" };
    }
    return {
      ok: false,
      message: `${HTML_VIEW_BIN_ENV} points to a missing or non-executable binary: ${sanitizeTerminalInlineText(override)}`,
    };
  }

  const bundled = (options.resolveBundled ?? (() => resolveOptionalNativeToolBinary("tea-html")))();
  if (bundled && checkExec(bundled)) {
    return { ok: true, executablePath: bundled, source: "bundled-native" };
  }

  const onPath = findBinaryOnPath("tea-html", env, platform, checkExec);
  if (onPath) {
    return { ok: true, executablePath: onPath, source: "path" };
  }

  return {
    ok: false,
    message:
      "tea-html native WebView helper not found. Install @futuretea/tea-html (`npm i -g @futuretea/tea-html`) or set TEA_HTML_BIN to the tea-html binary path.",
  };
}

const doctorProbeCache = new Map<string, TeaHtmlDoctorReport>();

function doctorCacheKey(executablePath: string, env: NodeJS.ProcessEnv): string {
  return [
    executablePath,
    env.DISPLAY ?? "",
    env.WAYLAND_DISPLAY ?? "",
    env.SSH_CONNECTION ?? "",
    env.SSH_TTY ?? "",
  ].join("\0");
}

export function clearTeaHtmlDoctorCache(): void {
  doctorProbeCache.clear();
}

export function probeTeaHtmlDoctor(
  executablePath: string,
  env: NodeJS.ProcessEnv = process.env,
): TeaHtmlDoctorReport {
  const key = doctorCacheKey(executablePath, env);
  const cached = doctorProbeCache.get(key);
  if (cached) return cached;

  const probe = spawnSync(executablePath, ["doctor", "--json"], {
    shell: false,
    env: scrubSubprocessEnv(env),
    encoding: "utf8",
    timeout: DOCTOR_PROBE_TIMEOUT_MS,
  });

  if (probe.error || probe.status !== 0) {
    const detail = formatDoctorDetail(probe.error?.message || probe.stderr || `exit ${probe.status ?? "null"}`);
    return {
      version: "unknown",
      platform: process.platform,
      arch: process.arch,
      ready: false,
      display_available: false,
      reason: `Failed to run tea-html doctor: ${detail}`,
    };
  }

  try {
    const parsed = JSON.parse(probe.stdout.trim()) as Partial<TeaHtmlDoctorReport>;
    const report: TeaHtmlDoctorReport = {
      version: typeof parsed.version === "string" ? parsed.version : "unknown",
      platform: typeof parsed.platform === "string" ? parsed.platform : process.platform,
      arch: typeof parsed.arch === "string" ? parsed.arch : process.arch,
      ready: parsed.ready === true,
      display_available: parsed.display_available === true,
      ...(typeof parsed.webview_version === "string" ? { webview_version: parsed.webview_version } : {}),
      ...(typeof parsed.reason === "string" ? { reason: formatDoctorDetail(parsed.reason) } : {}),
    };
    if (report.ready) {
      doctorProbeCache.set(key, report);
    }
    return report;
  } catch {
    return {
      version: "unknown",
      platform: process.platform,
      arch: process.arch,
      ready: false,
      display_available: false,
      reason: "tea-html doctor returned invalid JSON.",
    };
  }
}
