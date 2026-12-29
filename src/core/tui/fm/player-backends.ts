import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { MACOS_AVFOUNDATION_JXA_SCRIPT, WINDOWS_POWERSHELL_PLAYER_SCRIPT } from "./player-scripts.js";
import type { FmBackendInfo, FmBackendKind, FmPlaybackStatus } from "./types.js";

const KILL_GRACE_MS = 1200;
const MAX_STDOUT_BUF_CHARS = 16 * 1024;
const MAX_STDERR_TAIL_CHARS = 300;

export type BinaryLookupFn = (name: string) => string | null;

export interface FmDriverCallbacks {
  readonly onStateChange: (status: FmPlaybackStatus, error?: string) => void;
  readonly onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface FmBackendDriver {
  readonly info: FmBackendInfo;
  play(url: string, volume: number, muted: boolean): void;
  pause(): void;
  resume(): void;
  setVolume(volume: number, muted: boolean): void;
  stop(): void;
  dispose(): void;
  forceDisposeSync(): void;
}

export type DetectBackendResult =
  | { readonly ok: true; readonly backend: FmBackendInfo }
  | { readonly ok: false; readonly reason: string };

const BACKEND_META: Readonly<Record<FmBackendKind, Omit<FmBackendInfo, "command">>> = {
  avfoundation: { kind: "avfoundation", label: "macOS AVFoundation", supportsLiveVolume: true, supportsLivePause: true },
  powershell: { kind: "powershell", label: "Windows MediaPlayer", supportsLiveVolume: true, supportsLivePause: true },
  mpv: { kind: "mpv", label: "mpv", supportsLiveVolume: false, supportsLivePause: false },
  ffplay: { kind: "ffplay", label: "ffplay", supportsLiveVolume: false, supportsLivePause: false },
  cvlc: { kind: "cvlc", label: "VLC", supportsLiveVolume: false, supportsLivePause: false },
  "gst-play": { kind: "gst-play", label: "GStreamer", supportsLiveVolume: false, supportsLivePause: false },
  mpg123: { kind: "mpg123", label: "mpg123", supportsLiveVolume: false, supportsLivePause: false },
};

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  if (!existsSync(filePath)) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function createPathBinaryLookup(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): BinaryLookupFn {
  const pathRaw = env.PATH ?? env.Path ?? "";
  const dirs = pathRaw.split(delimiter).filter(Boolean);
  const exts = platform === "win32"
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];

  return (name: string): string | null => {
    if (name.includes("/") || name.includes("\\")) {
      return isExecutableFile(name, platform) ? name : null;
    }
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
        if (isExecutableFile(candidate, platform)) return candidate;
      }
    }
    return null;
  };
}

function inferKindFromCommand(commandPath: string): FmBackendKind | null {
  const base = basename(commandPath).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  if (base === "osascript") return "avfoundation";
  if (base === "powershell" || base === "pwsh") return "powershell";
  if (base === "mpv") return "mpv";
  if (base === "ffplay") return "ffplay";
  if (base === "cvlc" || base === "vlc") return "cvlc";
  if (base === "gst-play-1.0" || base === "gst-play") return "gst-play";
  if (base === "mpg123") return "mpg123";
  return null;
}

function parseExplicitKind(raw: string | undefined): FmBackendKind | null {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "avfoundation" || normalized === "macos") return "avfoundation";
  if (normalized === "powershell" || normalized === "windows") return "powershell";
  if (normalized === "mpv") return "mpv";
  if (normalized === "ffplay") return "ffplay";
  if (normalized === "cvlc" || normalized === "vlc") return "cvlc";
  if (normalized === "gst-play" || normalized === "gst-play-1.0" || normalized === "gstreamer") return "gst-play";
  if (normalized === "mpg123") return "mpg123";
  return null;
}

function lookupCommandForKind(kind: FmBackendKind, platform: NodeJS.Platform, lookup: BinaryLookupFn): string | null {
  switch (kind) {
    case "avfoundation":
      return platform === "darwin" ? lookup("/usr/bin/osascript") ?? lookup("osascript") : null;
    case "powershell":
      return platform === "win32" ? lookup("powershell.exe") ?? lookup("powershell") ?? lookup("pwsh.exe") : null;
    case "mpv":
      return lookup("mpv");
    case "ffplay":
      return lookup("ffplay");
    case "cvlc":
      return lookup("cvlc") ?? lookup("vlc");
    case "gst-play":
      return lookup("gst-play-1.0");
    case "mpg123":
      return lookup("mpg123");
  }
}

function missingBackendHint(platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return "No audio player available (macOS osascript unavailable). Install mpv: brew install mpv";
  }
  if (platform === "win32") {
    return "No audio player available. Install mpv (winget install mpv.net) or ensure powershell.exe is on PATH.";
  }
  return "No audio player found (checked mpv, ffplay, cvlc, gst-play-1.0, mpg123). Install one, e.g. sudo apt install mpv";
}

/**
 * Resolves the active cross-platform FM audio backend:
 * - macOS: built-in AVFoundation (osascript) -> mpv -> ffplay -> cvlc -> mpg123
 * - Windows: mpv -> ffplay -> cvlc -> built-in PowerShell MediaPlayer
 * - Linux/other: mpv -> ffplay -> cvlc -> gst-play-1.0 -> mpg123
 */
export function detectFmBackend(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookupBin?: BinaryLookupFn,
): DetectBackendResult {
  const lookup = lookupBin ?? createPathBinaryLookup(env, platform);
  const explicitKindRaw = env.TEA_FM_PLAYER?.trim();
  const explicitBinRaw = env.TEA_FM_PLAYER_BIN?.trim();

  if (explicitKindRaw) {
    const kind = parseExplicitKind(explicitKindRaw);
    if (!kind) {
      return {
        ok: false,
        reason: `Unsupported TEA_FM_PLAYER="${sanitizeTerminalInlineText(explicitKindRaw)}". Use avfoundation, powershell, mpv, ffplay, cvlc, gst-play, or mpg123.`,
      };
    }
    const cmd = explicitBinRaw ? lookup(explicitBinRaw) : lookupCommandForKind(kind, platform, lookup);
    if (!cmd) {
      return { ok: false, reason: `Configured TEA_FM_PLAYER="${kind}" binary was not found.` };
    }
    return { ok: true, backend: { ...BACKEND_META[kind], command: cmd } };
  }

  if (explicitBinRaw) {
    const resolved = lookup(explicitBinRaw);
    if (!resolved) {
      return { ok: false, reason: `Configured TEA_FM_PLAYER_BIN="${sanitizeTerminalInlineText(explicitBinRaw)}" is not executable.` };
    }
    const inferred = inferKindFromCommand(resolved);
    if (!inferred) {
      return { ok: false, reason: `Cannot infer player kind from TEA_FM_PLAYER_BIN="${sanitizeTerminalInlineText(explicitBinRaw)}". Also set TEA_FM_PLAYER.` };
    }
    return { ok: true, backend: { ...BACKEND_META[inferred], command: resolved } };
  }

  const order: readonly FmBackendKind[] =
    platform === "darwin"
      ? ["avfoundation", "mpv", "ffplay", "cvlc", "mpg123"]
      : platform === "win32"
        ? ["mpv", "ffplay", "cvlc", "powershell"]
        : ["mpv", "ffplay", "cvlc", "gst-play", "mpg123"];

  for (const kind of order) {
    const cmd = lookupCommandForKind(kind, platform, lookup);
    if (cmd) return { ok: true, backend: { ...BACKEND_META[kind], command: cmd } };
  }
  return { ok: false, reason: missingBackendHint(platform) };
}

function tryKillChild(child: ChildProcess, signal: NodeJS.Signals): boolean {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

function terminateChildWithGrace(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.killed) return;
  if (!tryKillChild(child, "SIGTERM")) return;
  const timer = setTimeout(() => {
    if (child.exitCode === null) tryKillChild(child, "SIGKILL");
  }, KILL_GRACE_MS);
  timer.unref?.();
}

function forceKillChildSync(child: ChildProcess | null): void {
  if (!child) return;
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (child.exitCode === null && !child.killed) {
    tryKillChild(child, "SIGKILL");
  }
}

function toNormalizedVolume(volume: number, muted: boolean): number {
  if (muted) return 0;
  return Math.max(0, Math.min(1, volume / 100));
}

class PersistentIpcDriver implements FmBackendDriver {
  readonly info: FmBackendInfo;
  private readonly callbacks: FmDriverCallbacks;
  private readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  private stdoutBuf = "";
  private stderrTail = "";
  private stdinClosed = false;
  private disposed = false;

  constructor(info: FmBackendInfo, callbacks: FmDriverCallbacks, env: NodeJS.ProcessEnv) {
    this.info = info;
    this.callbacks = callbacks;
    this.env = env;
  }

  private ensureSpawned(): boolean {
    if (this.disposed) return false;
    if (this.child && this.child.exitCode === null) return true;
    const args = this.info.kind === "avfoundation"
      ? ["-l", "JavaScript", "-e", MACOS_AVFOUNDATION_JXA_SCRIPT]
      : ["-STA", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_POWERSHELL_PLAYER_SCRIPT];

    const child = spawn(this.info.command, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: scrubSubprocessEnv(this.env),
    });
    this.child = child;
    this.stdoutBuf = "";
    this.stderrTail = "";
    this.stdinClosed = false;

    child.stdin?.on("error", () => {
      this.stdinClosed = true;
    });
    child.stdout?.on("data", (chunk: Buffer) => this.consumeStdout(chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-MAX_STDERR_TAIL_CHARS);
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.callbacks.onStateChange("error", sanitizeTerminalInlineText(err.message) || "Audio backend error.");
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.disposed) return;
      if (code && code !== 0) {
        const detail = sanitizeTerminalInlineText(this.stderrTail) || `${this.info.label} exited with code ${code}.`;
        this.callbacks.onStateChange("error", detail);
      }
      this.callbacks.onExit(code, signal);
    });
    return true;
  }

  private consumeStdout(text: string): void {
    this.stdoutBuf += text;
    let idx = this.stdoutBuf.indexOf("\n");
    while (idx !== -1) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      this.handleProtocolLine(line);
      idx = this.stdoutBuf.indexOf("\n");
    }
    if (this.stdoutBuf.length > MAX_STDOUT_BUF_CHARS) {
      this.stdoutBuf = this.stdoutBuf.slice(-MAX_STDOUT_BUF_CHARS);
    }
  }

  private handleProtocolLine(line: string): void {
    if (!line) return;
    let parsed: { type?: unknown; status?: unknown; error?: unknown };
    try {
      parsed = JSON.parse(line) as { type?: unknown; status?: unknown; error?: unknown };
    } catch {
      return;
    }
    if (parsed.type !== "state") return;
    const status = parsed.status;
    if (
      status === "buffering" ||
      status === "playing" ||
      status === "paused" ||
      status === "stopped" ||
      status === "error"
    ) {
      const errMsg = typeof parsed.error === "string" ? sanitizeTerminalInlineText(parsed.error) : undefined;
      this.callbacks.onStateChange(status, errMsg);
    }
  }

  private sendCommand(payload: Record<string, unknown>): boolean {
    if (this.stdinClosed || !this.child?.stdin || this.child.stdin.destroyed) return false;
    try {
      return this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      this.stdinClosed = true;
      return false;
    }
  }

  play(url: string, volume: number, muted: boolean): void {
    if (!this.ensureSpawned()) return;
    this.sendCommand({ op: "play", url, volume: toNormalizedVolume(volume, muted) });
  }

  pause(): void {
    this.sendCommand({ op: "pause" });
  }

  resume(): void {
    this.sendCommand({ op: "resume" });
  }

  setVolume(volume: number, muted: boolean): void {
    this.sendCommand({ op: "volume", volume: toNormalizedVolume(volume, muted) });
  }

  stop(): void {
    this.sendCommand({ op: "stop" });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    if (!child) return;
    if (!this.stdinClosed && child.stdin && !child.stdin.destroyed) {
      try {
        child.stdin.write('{"op":"quit"}\n');
        child.stdin.end();
      } catch {
        terminateChildWithGrace(child);
        return;
      }
    }
    terminateChildWithGrace(child);
  }

  forceDisposeSync(): void {
    this.disposed = true;
    const child = this.child;
    this.child = null;
    forceKillChildSync(child);
  }
}

export function buildSubprocessPlayerArgs(
  kind: Exclude<FmBackendKind, "avfoundation" | "powershell">,
  url: string,
  volume: number,
  muted: boolean,
): readonly string[] {
  const effectiveVol = muted ? 0 : Math.max(0, Math.min(100, Math.round(volume)));
  switch (kind) {
    case "mpv":
      return ["--no-video", "--no-terminal", "--really-quiet", `--volume=${effectiveVol}`, "--", url];
    case "ffplay":
      return ["-nodisp", "-autoexit", "-loglevel", "error", "-volume", String(effectiveVol), "-i", url];
    case "cvlc":
      return ["--intf", "dummy", "--no-video", "--play-and-exit", "--quiet", "--gain", (effectiveVol / 100).toFixed(2), "--", url];
    case "gst-play":
      return ["--no-interactive", "--quiet", `--volume=${(effectiveVol / 100).toFixed(2)}`, "--", url];
    case "mpg123":
      return ["-q", "-f", String(Math.round((effectiveVol / 100) * 32768)), "--", url];
  }
}

class SubprocessPlayerDriver implements FmBackendDriver {
  readonly info: FmBackendInfo;
  private readonly callbacks: FmDriverCallbacks;
  private readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  private currentUrl: string | null = null;
  private currentVolume = 70;
  private currentMuted = false;
  private paused = false;
  private stopRequested = false;

  constructor(info: FmBackendInfo, callbacks: FmDriverCallbacks, env: NodeJS.ProcessEnv) {
    this.info = info;
    this.callbacks = callbacks;
    this.env = env;
  }

  play(url: string, volume: number, muted: boolean): void {
    this.currentUrl = url;
    this.currentVolume = volume;
    this.currentMuted = muted;
    this.paused = false;
    this.spawnForCurrent();
  }

  private spawnForCurrent(): void {
    this.killCurrent();
    if (!this.currentUrl) return;
    const kind = this.info.kind as Exclude<FmBackendKind, "avfoundation" | "powershell">;
    const args = buildSubprocessPlayerArgs(kind, this.currentUrl, this.currentVolume, this.currentMuted);
    this.stopRequested = false;
    const child = spawn(this.info.command, [...args], {
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
      env: scrubSubprocessEnv(this.env),
    });
    this.child = child;
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-MAX_STDERR_TAIL_CHARS);
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.callbacks.onStateChange("error", sanitizeTerminalInlineText(err.message) || "Audio player failed.");
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopRequested) return;
      if (code && code !== 0) {
        const detail = sanitizeTerminalInlineText(stderrTail) || `${this.info.label} exited with code ${code}.`;
        this.callbacks.onStateChange("error", detail);
      }
      this.callbacks.onExit(code, signal);
    });
    this.callbacks.onStateChange("playing");
  }

  pause(): void {
    if (!this.currentUrl || this.paused) return;
    this.paused = true;
    this.killCurrent();
    this.callbacks.onStateChange("paused");
  }

  resume(): void {
    if (!this.currentUrl || !this.paused) return;
    this.paused = false;
    this.spawnForCurrent();
  }

  setVolume(volume: number, muted: boolean): void {
    this.currentVolume = volume;
    this.currentMuted = muted;
    if (this.currentUrl && !this.paused && this.child) {
      this.spawnForCurrent();
    }
  }

  stop(): void {
    this.currentUrl = null;
    this.paused = false;
    this.killCurrent();
    this.callbacks.onStateChange("stopped");
  }

  dispose(): void {
    this.stop();
  }

  forceDisposeSync(): void {
    this.currentUrl = null;
    this.paused = false;
    this.stopRequested = true;
    const child = this.child;
    this.child = null;
    forceKillChildSync(child);
  }

  private killCurrent(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    this.stopRequested = true;
    terminateChildWithGrace(child);
  }
}

export function createFmBackendDriver(
  info: FmBackendInfo,
  callbacks: FmDriverCallbacks,
  env: NodeJS.ProcessEnv = process.env,
): FmBackendDriver {
  if (info.kind === "avfoundation" || info.kind === "powershell") {
    return new PersistentIpcDriver(info, callbacks, env);
  }
  return new SubprocessPlayerDriver(info, callbacks, env);
}
