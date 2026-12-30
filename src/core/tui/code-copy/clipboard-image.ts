import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertToPng } from "@earendil-works/pi-coding-agent";
import { writeBinaryFileExclusive } from "../../fs-atomic.js";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import {
  MAX_IMAGE_COPY_BYTES,
  type SupportedImageMime,
  detectImageMimeFromBytes,
  shortImageMimeLabel,
} from "./image-io.js";

const DEFAULT_CLIPBOARD_TIMEOUT_MS = 5000;
const WSLPATH_TIMEOUT_MS = 1500;

export interface ClipboardImageInput {
  readonly bytes: Uint8Array;
  readonly mimeType?: string;
}

export type ImageCopyFn = (input: ClipboardImageInput) => Promise<void> | void;

export interface ClipboardCommandOptions {
  readonly input?: Uint8Array | string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly detached?: boolean;
}

export type ClipboardCommandRunner = (
  command: string,
  args: readonly string[],
  options?: ClipboardCommandOptions,
) => Promise<Buffer | undefined>;

export interface CopyImageClipboardOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly isWsl?: boolean;
  readonly convertToPngFn?: (base64Data: string, mimeType: string) => Promise<{ data: string; mimeType: string } | null>;
  readonly runCommand?: ClipboardCommandRunner;
  readonly tempRootDir?: string;
}

function defaultRunClipboardCommand(
  command: string,
  args: readonly string[],
  options?: ClipboardCommandOptions,
): Promise<Buffer | undefined> {
  return new Promise((resolveDone) => {
    const captureStdout = options?.input === undefined;
    const child = spawn(command, args, {
      stdio: ["pipe", captureStdout ? "pipe" : "ignore", "ignore"],
      cwd: process.platform === "win32" ? tmpdir() : "/",
      env: options?.env ?? scrubSubprocessEnv(process.env),
      detached: options?.detached ?? process.platform !== "win32",
      windowsHide: true,
      shell: false,
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (res: Buffer | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone(res);
    };
    const abort = () => {
      try {
        child.kill("SIGKILL");
      } catch (err) {
        void err;
      }
      child.stdout?.destroy();
      child.stdin?.destroy();
      finish(undefined);
    };
    const timer = setTimeout(abort, options?.timeoutMs ?? DEFAULT_CLIPBOARD_TIMEOUT_MS);
    timer.unref?.();
    child.on("error", () => finish(undefined));
    child.on("close", (code) => {
      if (!settled) finish(code === 0 ? Buffer.concat(chunks, total) : undefined);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > 1024 * 1024) abort();
      else chunks.push(chunk);
    });
    child.stdin?.on("error", () => {});
    if (options?.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

function detectWsl(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

function isWayland(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland";
}

async function withTempImageFile<T>(
  bytes: Uint8Array,
  ext: string,
  tempRootDir: string | undefined,
  fn: (filePath: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tempRootDir ?? tmpdir(), "tea-img-clip-"));
  const filePath = join(dir, `clip.${ext}`);
  try {
    writeBinaryFileExclusive(filePath, bytes, 0o600);
    return await fn(filePath);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  }
}

async function normalizeClipboardPayload(
  bytes: Uint8Array,
  detectedMime: SupportedImageMime,
  convertFn: (base64Data: string, mimeType: string) => Promise<{ data: string; mimeType: string } | null>,
): Promise<{ readonly bytes: Uint8Array; readonly mimeType: SupportedImageMime }> {
  if (detectedMime === "image/png") return { bytes, mimeType: "image/png" };
  try {
    const converted = await convertFn(Buffer.from(bytes).toString("base64"), detectedMime);
    if (converted?.data) {
      const pngBytes = Buffer.from(converted.data, "base64");
      if (pngBytes.length <= MAX_IMAGE_COPY_BYTES && detectImageMimeFromBytes(pngBytes) === "image/png") {
        return { bytes: pngBytes, mimeType: "image/png" };
      }
    }
  } catch (err) {
    void err;
  }
  return { bytes, mimeType: detectedMime };
}

async function copyImageDarwin(
  bytes: Uint8Array,
  mimeType: SupportedImageMime,
  env: NodeJS.ProcessEnv,
  runCommand: ClipboardCommandRunner,
  tempRootDir?: string,
): Promise<void> {
  const appleClass =
    mimeType === "image/png"
      ? "«class PNGf»"
      : mimeType === "image/jpeg"
        ? "JPEG picture"
        : null;
  if (!appleClass) {
    throw new Error(`Could not convert ${mimeType} to PNG for the macOS clipboard.`);
  }
  const ok = await withTempImageFile(bytes, shortImageMimeLabel(mimeType), tempRootDir, async (filePath) => {
    const res = await runCommand(
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        `set the clipboard to (read (POSIX file (item 1 of argv)) as ${appleClass})`,
        "-e",
        "end run",
        "--",
        filePath,
      ],
      { env: scrubSubprocessEnv(env), timeoutMs: DEFAULT_CLIPBOARD_TIMEOUT_MS, detached: false },
    );
    return res !== undefined;
  });
  if (!ok) {
    throw new Error("Image clipboard unavailable: `osascript` failed to write image to the macOS clipboard.");
  }
}

const WINDOWS_SET_IMAGE_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "$bytes = [System.IO.File]::ReadAllBytes($env:TEA_CLIP_IMAGE_PATH)",
  "$ms = New-Object System.IO.MemoryStream(,$bytes)",
  "try {",
  "  $img = [System.Drawing.Image]::FromStream($ms)",
  "  try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }",
  "} finally { $ms.Dispose() }",
].join("; ");

async function copyImageWin32(
  bytes: Uint8Array,
  mimeType: SupportedImageMime,
  env: NodeJS.ProcessEnv,
  runCommand: ClipboardCommandRunner,
  tempRootDir?: string,
): Promise<void> {
  if (mimeType === "image/webp") {
    throw new Error("Could not convert image/webp to PNG for the Windows clipboard.");
  }
  const ok = await withTempImageFile(bytes, shortImageMimeLabel(mimeType), tempRootDir, async (filePath) => {
    const res = await runCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_SET_IMAGE_SCRIPT],
      {
        env: { ...scrubSubprocessEnv(env), TEA_CLIP_IMAGE_PATH: filePath },
        timeoutMs: DEFAULT_CLIPBOARD_TIMEOUT_MS,
        detached: false,
      },
    );
    return res !== undefined;
  });
  if (!ok) {
    throw new Error("Image clipboard unavailable: PowerShell failed to write image to the Windows clipboard.");
  }
}

async function copyImageWsl(
  bytes: Uint8Array,
  mimeType: SupportedImageMime,
  env: NodeJS.ProcessEnv,
  runCommand: ClipboardCommandRunner,
  tempRootDir?: string,
): Promise<boolean> {
  if (mimeType === "image/webp") return false;
  return withTempImageFile(bytes, shortImageMimeLabel(mimeType), tempRootDir, async (filePath) => {
    const winPathBuf = await runCommand("wslpath", ["-w", filePath], {
      env: scrubSubprocessEnv(env),
      timeoutMs: WSLPATH_TIMEOUT_MS,
      detached: false,
    });
    const winPath = winPathBuf?.toString("utf8").trim();
    if (!winPath || /[\0\r\n]/.test(winPath)) return false;
    const winPathB64 = Buffer.from(winPath, "utf8").toString("base64");
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "Add-Type -AssemblyName System.Drawing",
      `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${winPathB64}'))`,
      "$bytes = [System.IO.File]::ReadAllBytes($p)",
      "$ms = New-Object System.IO.MemoryStream(,$bytes)",
      "try {",
      "  $img = [System.Drawing.Image]::FromStream($ms)",
      "  try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }",
      "} finally { $ms.Dispose() }",
    ].join("; ");
    const res = await runCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      { env: scrubSubprocessEnv(env), timeoutMs: DEFAULT_CLIPBOARD_TIMEOUT_MS, detached: false },
    );
    return res !== undefined;
  });
}

async function copyImageLinux(
  bytes: Uint8Array,
  mimeType: SupportedImageMime,
  env: NodeJS.ProcessEnv,
  wsl: boolean,
  runCommand: ClipboardCommandRunner,
  tempRootDir?: string,
): Promise<void> {
  const scrubbedEnv = scrubSubprocessEnv(env);
  const wayland = isWayland(env);
  if (wayland) {
    const res = await runCommand("wl-copy", ["--type", mimeType], {
      input: bytes,
      env: scrubbedEnv,
      timeoutMs: DEFAULT_CLIPBOARD_TIMEOUT_MS,
      detached: true,
    });
    if (res !== undefined) return;
  }
  if (env.DISPLAY) {
    const res = await runCommand("xclip", ["-selection", "clipboard", "-t", mimeType, "-i"], {
      input: bytes,
      env: scrubbedEnv,
      timeoutMs: DEFAULT_CLIPBOARD_TIMEOUT_MS,
      detached: true,
    });
    if (res !== undefined) return;
  }
  if (wsl) {
    if (await copyImageWsl(bytes, mimeType, env, runCommand, tempRootDir)) return;
    throw new Error("Image clipboard unavailable: install `wl-clipboard`/`xclip` or check Windows PowerShell interop.");
  }
  if (wayland) {
    throw new Error("Image clipboard unavailable: install `wl-clipboard` (`wl-copy`) or check Wayland access.");
  }
  if (env.DISPLAY) {
    throw new Error("Image clipboard unavailable: install `xclip` or check X11 access.");
  }
  throw new Error("Image clipboard unavailable in headless/remote session (OSC 52 only supports text, not images).");
}

/**
 * Copies a raster image (`png`, `jpeg`, `gif`, `webp`, `bmp`) to the OS system clipboard,
 * normalizing non-PNG inputs to PNG via Pi's bundled Photon transcoder when available.
 */
export async function copyImageToClipboard(
  input: ClipboardImageInput,
  options?: CopyImageClipboardOptions,
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const runCommand = options?.runCommand ?? defaultRunClipboardCommand;
  const convertFn = options?.convertToPngFn ?? convertToPng;

  if (!input.bytes || input.bytes.length === 0) {
    throw new Error("Cannot copy empty image.");
  }
  if (input.bytes.length > MAX_IMAGE_COPY_BYTES) {
    throw new Error(`Image exceeds ${Math.round(MAX_IMAGE_COPY_BYTES / (1024 * 1024))} MiB clipboard limit.`);
  }
  const detectedMime = detectImageMimeFromBytes(input.bytes);
  if (!detectedMime) {
    throw new Error("Unsupported or invalid image data.");
  }
  if (env.TERMUX_VERSION) {
    throw new Error("Image clipboard copy is not supported in Termux.");
  }

  const normalized = await normalizeClipboardPayload(input.bytes, detectedMime, convertFn);
  if (platform === "darwin") {
    await copyImageDarwin(normalized.bytes, normalized.mimeType, env, runCommand, options?.tempRootDir);
    return;
  }
  if (platform === "win32") {
    await copyImageWin32(normalized.bytes, normalized.mimeType, env, runCommand, options?.tempRootDir);
    return;
  }
  if (platform === "linux") {
    const wsl = options?.isWsl ?? detectWsl(platform, env);
    await copyImageLinux(normalized.bytes, normalized.mimeType, env, wsl, runCommand, options?.tempRootDir);
    return;
  }
  throw new Error(`Image clipboard copy is not supported on platform "${platform}".`);
}
