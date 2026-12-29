import { type ChildProcess, spawn } from "node:child_process";
import { basename } from "node:path";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type BinaryLookupFn, createPathBinaryLookup } from "../fm/player-backends.js";
import { PcmCaptureBuffer, type PcmCaptureStats, VOICE_SAMPLE_RATE } from "./pcm-wav.js";

const KILL_GRACE_MS = 1_200;
const STOP_WAIT_TIMEOUT_MS = 2_000;
const MAX_STDERR_TAIL_CHARS = 300;

export type VoiceRecorderKind = "sox" | "ffmpeg" | "pw-record" | "arecord";

export interface VoiceRecorderBackendInfo {
  readonly kind: VoiceRecorderKind;
  readonly label: string;
  readonly command: string;
}

export type DetectVoiceRecorderResult =
  | { readonly ok: true; readonly backend: VoiceRecorderBackendInfo }
  | { readonly ok: false; readonly reason: string; readonly installHint: string };

export interface VoiceRecordingResult {
  readonly wavBuffer: Buffer;
  readonly stats: PcmCaptureStats;
}

export interface VoiceRecorderCallbacks {
  readonly onProgress?: (stats: PcmCaptureStats) => void;
  readonly onMaxDurationReached?: () => void;
  readonly onError?: (message: string) => void;
}

const RECORDER_META: Readonly<Record<VoiceRecorderKind, Omit<VoiceRecorderBackendInfo, "command">>> = {
  sox: { kind: "sox", label: "SoX (rec)" },
  ffmpeg: { kind: "ffmpeg", label: "FFmpeg" },
  "pw-record": { kind: "pw-record", label: "PipeWire (pw-record)" },
  arecord: { kind: "arecord", label: "ALSA (arecord)" },
};

function parseExplicitKind(raw: string | undefined): VoiceRecorderKind | null {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "sox" || norm === "rec") return "sox";
  if (norm === "ffmpeg") return "ffmpeg";
  if (norm === "pw-record" || norm === "pipewire") return "pw-record";
  if (norm === "arecord" || norm === "alsa") return "arecord";
  return null;
}

function inferKindFromCommand(commandPath: string): VoiceRecorderKind | null {
  const base = basename(commandPath).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  if (base === "rec" || base === "sox") return "sox";
  if (base === "ffmpeg") return "ffmpeg";
  if (base === "pw-record") return "pw-record";
  if (base === "arecord") return "arecord";
  return null;
}

function lookupCommandForKind(kind: VoiceRecorderKind, lookup: BinaryLookupFn): string | null {
  switch (kind) {
    case "sox":
      return lookup("rec");
    case "ffmpeg":
      return lookup("ffmpeg");
    case "pw-record":
      return lookup("pw-record");
    case "arecord":
      return lookup("arecord");
  }
}

export function missingRecorderInstallHint(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "brew install sox  (or: brew install ffmpeg)";
  if (platform === "win32") return "winget install Gyan.FFmpeg";
  return "sudo apt install sox  (or pipewire / alsa-utils / ffmpeg)";
}

export function detectVoiceRecorderBackend(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookupBin?: BinaryLookupFn,
): DetectVoiceRecorderResult {
  const lookup = lookupBin ?? createPathBinaryLookup(env, platform);
  const installHint = missingRecorderInstallHint(platform);
  const explicitKindRaw = env.TEA_VOICE_RECORDER?.trim();
  const explicitBinRaw = env.TEA_VOICE_RECORDER_BIN?.trim();

  if (explicitKindRaw) {
    const kind = parseExplicitKind(explicitKindRaw);
    if (!kind) {
      return {
        ok: false,
        reason: `Unsupported TEA_VOICE_RECORDER="${sanitizeTerminalInlineText(explicitKindRaw)}". Use sox, ffmpeg, pw-record, or arecord.`,
        installHint,
      };
    }
    const cmd = explicitBinRaw ? lookup(explicitBinRaw) : lookupCommandForKind(kind, lookup);
    if (!cmd) {
      return { ok: false, reason: `Configured TEA_VOICE_RECORDER="${kind}" binary was not found.`, installHint };
    }
    return { ok: true, backend: { ...RECORDER_META[kind], command: cmd } };
  }

  if (explicitBinRaw) {
    const resolved = lookup(explicitBinRaw);
    if (!resolved) {
      return {
        ok: false,
        reason: `Configured TEA_VOICE_RECORDER_BIN="${sanitizeTerminalInlineText(explicitBinRaw)}" is not executable.`,
        installHint,
      };
    }
    const inferred = inferKindFromCommand(resolved);
    if (!inferred) {
      return {
        ok: false,
        reason: `Cannot infer recorder kind from TEA_VOICE_RECORDER_BIN="${sanitizeTerminalInlineText(explicitBinRaw)}". Also set TEA_VOICE_RECORDER.`,
        installHint,
      };
    }
    return { ok: true, backend: { ...RECORDER_META[inferred], command: resolved } };
  }

  const order: readonly VoiceRecorderKind[] =
    platform === "darwin"
      ? ["sox", "ffmpeg"]
      : platform === "win32"
        ? ["ffmpeg"]
        : ["pw-record", "arecord", "sox", "ffmpeg"];

  for (const kind of order) {
    const cmd = lookupCommandForKind(kind, lookup);
    if (cmd) return { ok: true, backend: { ...RECORDER_META[kind], command: cmd } };
  }
  return {
    ok: false,
    reason: `No audio recorder found. Install one: ${installHint}`,
    installHint,
  };
}

function isDirectSoxExecutable(commandPath?: string): boolean {
  if (!commandPath) return false;
  return basename(commandPath).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "") === "sox";
}

export function buildVoiceRecorderArgs(
  kind: VoiceRecorderKind,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  commandPath?: string,
): readonly string[] {
  const rate = String(VOICE_SAMPLE_RATE);
  const device = env.TEA_VOICE_INPUT_DEVICE?.trim();
  switch (kind) {
    case "sox": {
      const inputArgs = isDirectSoxExecutable(commandPath) ? ["-d"] : [];
      return ["-q", ...inputArgs, "-t", "raw", "-b", "16", "-e", "signed-integer", "-c", "1", "-r", rate, "-"];
    }
    case "pw-record":
      return ["--format=s16", `--rate=${rate}`, "--channels=1", ...(device ? ["--target", device] : []), "-"];
    case "arecord":
      return ["-q", "-f", "S16_LE", "-r", rate, "-c", "1", "-t", "raw", ...(device ? ["-D", device] : [])];
    case "ffmpeg": {
      if (platform === "darwin") {
        return ["-loglevel", "error", "-f", "avfoundation", "-i", device || ":default", "-ac", "1", "-ar", rate, "-f", "s16le", "pipe:1"];
      }
      if (platform === "win32") {
        return ["-loglevel", "error", "-f", "dshow", "-i", device || "audio=default", "-ac", "1", "-ar", rate, "-f", "s16le", "pipe:1"];
      }
      return ["-loglevel", "error", "-f", "pulse", "-i", device || "default", "-ac", "1", "-ar", rate, "-f", "s16le", "pipe:1"];
    }
  }
}

export function buildVoiceRecorderEnv(
  kind: VoiceRecorderKind,
  env: NodeJS.ProcessEnv = process.env,
  extraScrubKeys?: readonly (string | undefined)[],
): NodeJS.ProcessEnv {
  const scrubbed = scrubSubprocessEnv(env, extraScrubKeys);
  const device = env.TEA_VOICE_INPUT_DEVICE?.trim();
  if (kind === "sox" && device) scrubbed.AUDIODEV = device;
  return scrubbed;
}

function tryKill(child: ChildProcess, signal: NodeJS.Signals): boolean {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

export class VoiceRecorderSession {
  readonly backend: VoiceRecorderBackendInfo;
  private readonly buffer: PcmCaptureBuffer;
  private readonly callbacks: VoiceRecorderCallbacks;
  private readonly spawnChild: () => ChildProcess;
  private child: ChildProcess | null = null;
  private stderrTail = "";
  private stopped = false;
  private cancelled = false;
  private maxReachedNotified = false;
  private exitResolvers: Array<() => void> = [];

  constructor(args: {
    readonly backend: VoiceRecorderBackendInfo;
    readonly maxSeconds: number;
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly extraScrubEnvKeys?: readonly (string | undefined)[];
    readonly callbacks?: VoiceRecorderCallbacks;
    readonly spawnOverride?: (cmd: string, argv: readonly string[]) => ChildProcess;
  }) {
    this.backend = args.backend;
    this.buffer = new PcmCaptureBuffer(args.maxSeconds);
    this.callbacks = args.callbacks ?? {};
    const platform = args.platform ?? process.platform;
    const env = args.env ?? process.env;
    const argv = buildVoiceRecorderArgs(args.backend.kind, platform, env, args.backend.command);
    const childEnv = buildVoiceRecorderEnv(args.backend.kind, env, args.extraScrubEnvKeys);
    this.spawnChild = () =>
      args.spawnOverride
        ? args.spawnOverride(args.backend.command, argv)
        : spawn(args.backend.command, [...argv], {
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
            env: childEnv,
          });
  }

  start(): void {
    if (this.child || this.stopped || this.cancelled) return;
    let child: ChildProcess;
    try {
      child = this.spawnChild();
    } catch (err) {
      const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err));
      this.callbacks.onError?.(msg || "Audio recorder failed to start.");
      return;
    }
    this.child = child;
    this.stderrTail = "";
    this.attachChildListeners(child);
  }

  private attachChildListeners(child: ChildProcess): void {
    child.stdout?.on("data", (chunk: Buffer) => this.handleStdoutChunk(child, chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-MAX_STDERR_TAIL_CHARS);
    });
    child.on("error", (err) => this.handleChildError(child, err));
    // Wait for "close" rather than "exit" so trailing PCM frames finish draining from stdout.
    child.on("close", (code, signal) => this.handleChildClose(child, code, signal));
  }

  private handleStdoutChunk(child: ChildProcess, chunk: Buffer): void {
    if (this.cancelled || this.child !== child) return;
    const res = this.buffer.push(chunk);
    if (res.levelUpdated) this.callbacks.onProgress?.(this.buffer.getStats());
    if (res.truncated && !this.maxReachedNotified) {
      this.maxReachedNotified = true;
      this.callbacks.onMaxDurationReached?.();
    }
  }

  private handleChildError(child: ChildProcess, err: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.resolveExitWaiters();
    if (!this.stopped && !this.cancelled) {
      this.callbacks.onError?.(sanitizeTerminalInlineText(err.message) || "Audio recorder failed to start.");
    }
  }

  private handleChildClose(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.resolveExitWaiters();
    if (this.stopped || this.cancelled) return;
    const fallback = signal
      ? `${this.backend.label} terminated unexpectedly (${signal}).`
      : code && code !== 0
        ? `${this.backend.label} exited with code ${code}.`
        : `${this.backend.label} stopped unexpectedly.`;
    const detail = sanitizeTerminalInlineText(this.stderrTail) || fallback;
    this.callbacks.onError?.(detail);
  }

  getStats(): PcmCaptureStats {
    return this.buffer.getStats();
  }

  async stop(): Promise<VoiceRecordingResult> {
    this.stopped = true;
    await this.terminateAndWait();
    const stats = this.buffer.getStats();
    const wavBuffer = this.buffer.toWavBuffer();
    this.buffer.clear();
    return { wavBuffer, stats };
  }

  cancel(): void {
    this.cancelled = true;
    this.stopped = true;
    const child = this.child;
    this.child = null;
    this.buffer.clear();
    if (!child) return;
    if (child.exitCode === null && !child.killed) {
      tryKill(child, "SIGTERM");
      const timer = setTimeout(() => {
        if (child.exitCode === null) tryKill(child, "SIGKILL");
      }, KILL_GRACE_MS);
      timer.unref?.();
    }
    this.resolveExitWaiters();
  }

  forceKillSync(): void {
    this.cancelled = true;
    this.stopped = true;
    const child = this.child;
    this.child = null;
    this.buffer.clear();
    if (!child) return;
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (child.exitCode === null && !child.killed) tryKill(child, "SIGKILL");
    this.resolveExitWaiters();
  }

  private resolveExitWaiters(): void {
    const waiters = this.exitResolvers.splice(0);
    for (const resolve of waiters) resolve();
  }

  private terminateAndWait(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        clearTimeout(hardTimer);
        resolve();
      };
      this.exitResolvers.push(done);
      // SIGINT allows rec/ffmpeg/arecord to flush trailing PCM frames cleanly.
      if (!tryKill(child, "SIGINT")) tryKill(child, "SIGTERM");
      const graceTimer = setTimeout(() => {
        if (child.exitCode === null) tryKill(child, "SIGKILL");
      }, KILL_GRACE_MS);
      graceTimer.unref?.();
      const hardTimer = setTimeout(done, STOP_WAIT_TIMEOUT_MS);
      hardTimer.unref?.();
    });
  }
}
