import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../guard/secret-redact.js";

export const MAX_RUNNING_BG_TASKS = 8;
export const MAX_HISTORY_BG_TASKS = 20;
export const MAX_BG_LOG_LINES = 500;
export const MAX_BG_LOG_BYTES = 256 * 1024;
export const BG_KILL_GRACE_MS = 2000;

const MAX_BG_PARTIAL_CHARS = 16 * 1024;
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BODY_OR_HEADER_RE = /^(?:[ \t]*|[A-Za-z0-9-]+:[^\r\n]*|[A-Za-z0-9+/= \t]+)$/;
const SHARED_MANAGER_SYMBOL = Symbol.for("tea.bgProcessManager.v1");
const EXIT_HOOK_SYMBOL = Symbol.for("tea.bgProcessManagerExitHook.v1");

export type BgTaskStatus = "running" | "exited" | "stopped" | "failed";

export interface BgTaskRecord {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly cwd: string;
  readonly pid: number | null;
  readonly status: BgTaskStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly lineCount: number;
  readonly droppedLines: number;
}

export interface BgTaskEvent {
  readonly kind: "started" | "output" | "exited" | "stopped" | "cleared";
  readonly task?: BgTaskRecord;
}

interface InternalBgTask {
  id: string;
  label: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: BgTaskStatus;
  startedAt: number;
  endedAt?: number;
  exitCode: number | null;
  signal: string | null;
  stopRequested: boolean;
  logs: string[];
  logByteLens: number[];
  logHead: number;
  logCount: number;
  logBytes: number;
  droppedLines: number;
  stdoutPartial: string;
  stderrPartial: string;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  stdoutInPem: boolean;
  stderrInPem: boolean;
  child: ChildProcess | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

function stripUnsafeTerminalText(raw: string): string {
  return sanitizeTerminalInlineText(raw, {
    newlineReplacement: "",
    tabReplacement: "  ",
    collapseWhitespace: false,
    trim: false,
  });
}

export function sanitizeBgLogLine(raw: string): string {
  const clean = stripUnsafeTerminalText(raw);
  return clean ? redactHighConfidenceSecrets(clean).text : "";
}

function redactStreamLogLine(rawLine: string, inPem: boolean): { emitLine: string | null; nextInPem: boolean } {
  const clean = stripUnsafeTerminalText(rawLine);
  if (inPem) {
    const endMatch = PEM_END_RE.exec(clean);
    if (endMatch) {
      const trailing = clean.slice(endMatch.index + endMatch[0].length).trim();
      return {
        emitLine: trailing ? redactHighConfidenceSecrets(trailing).text : null,
        nextInPem: false,
      };
    }
    if (PEM_BODY_OR_HEADER_RE.test(clean)) {
      return { emitLine: null, nextInPem: true };
    }
    return {
      emitLine: clean ? redactHighConfidenceSecrets(clean).text : "",
      nextInPem: false,
    };
  }
  const hasBegin = PEM_BEGIN_RE.test(clean);
  const nextInPem = hasBegin && !PEM_END_RE.test(clean);
  return {
    emitLine: clean ? redactHighConfidenceSecrets(clean).text : "",
    nextInPem,
  };
}

export function formatBgTaskLabel(raw: string, maxChars = 60): string {
  const single = sanitizeBgLogLine(raw).replace(/\s+/g, " ").trim();
  if (!single) return "background task";
  return single.length > maxChars ? `${single.slice(0, maxChars - 3)}...` : single;
}

function resolveShellCommand(command: string): { shell: string; args: string[] } {
  if (process.platform === "win32") {
    return { shell: "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  const shell = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  return { shell, args: ["-c", command] };
}

export function resolveBgTargetCwd(rawCwd: string | undefined, baseCwd: string): string {
  if (!rawCwd || !rawCwd.trim()) return baseCwd;
  if (rawCwd.includes("\0")) throw new Error("Invalid working directory (contains NUL byte).");
  const resolved = isAbsolute(rawCwd) ? rawCwd : resolve(baseCwd, rawCwd);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  return resolved;
}

function invokeListenerSafe(listener: (event: BgTaskEvent) => void, event: BgTaskEvent): boolean {
  try {
    listener(event);
    return true;
  } catch {
    return false;
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

function toPublicRecord(task: InternalBgTask): BgTaskRecord {
  return {
    id: task.id,
    label: task.label,
    command: task.command,
    cwd: task.cwd,
    pid: task.pid,
    status: task.status,
    startedAt: task.startedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    exitCode: task.exitCode,
    signal: task.signal,
    lineCount: task.logCount,
    droppedLines: task.droppedLines,
  };
}

export class BgProcessManager {
  private readonly tasks = new Map<string, InternalBgTask>();
  private readonly listeners = new Set<(event: BgTaskEvent) => void>();
  private seq = 0;

  subscribe(listener: (event: BgTaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: BgTaskEvent): void {
    for (const listener of [...this.listeners]) {
      invokeListenerSafe(listener, event);
    }
  }

  runningCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "running") count += 1;
    }
    return count;
  }

  list(): BgTaskRecord[] {
    const running: BgTaskRecord[] = [];
    const finished: BgTaskRecord[] = [];
    for (const task of this.tasks.values()) {
      if (task.status === "running") running.push(toPublicRecord(task));
      else finished.push(toPublicRecord(task));
    }
    running.sort((a, b) => b.startedAt - a.startedAt);
    finished.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
    return [...running, ...finished];
  }

  get(rawId: string): BgTaskRecord | undefined {
    const task = this.tasks.get(rawId.trim().replace(/^#/, ""));
    return task ? toPublicRecord(task) : undefined;
  }

  getLogs(rawId: string, tailLines = MAX_BG_LOG_LINES): { task: BgTaskRecord; lines: string[] } | undefined {
    const task = this.tasks.get(rawId.trim().replace(/^#/, ""));
    if (!task) return undefined;
    const requested = Math.max(1, Math.min(MAX_BG_LOG_LINES, Math.floor(tailLines)));
    const count = Math.min(task.logCount, requested);
    const lines = new Array<string>(count);
    const start = (task.logHead + task.logCount - count) % MAX_BG_LOG_LINES;
    for (let i = 0; i < count; i += 1) {
      lines[i] = task.logs[(start + i) % MAX_BG_LOG_LINES]!;
    }
    return { task: toPublicRecord(task), lines };
  }

  getIncrementalLogs(rawId: string, cursorLine?: number, maxLines = 80, overlapCount = 8) {
    const task = this.tasks.get(rawId.trim().replace(/^#/, ""));
    if (!task) return undefined;
    const limit = Math.max(1, Math.min(MAX_BG_LOG_LINES, Math.floor(maxLines)));
    const firstAvail = task.droppedLines;
    const totalLines = firstAvail + task.logCount;
    const readSlice = (fromAbs: number, toAbs: number): string[] => {
      const s = Math.max(firstAvail, Math.min(fromAbs, totalLines));
      const e = Math.max(s, Math.min(toAbs, totalLines));
      const out = new Array<string>(e - s);
      for (let i = 0; i < out.length; i += 1) out[i] = task.logs[(task.logHead + (s - firstAvail) + i) % MAX_BG_LOG_LINES]!;
      return out;
    };
    if (cursorLine === undefined || !Number.isFinite(cursorLine) || cursorLine < 0) {
      return { task: toPublicRecord(task), overlapLines: [] as string[], newLines: readSlice(totalLines - limit, totalLines), omittedLines: 0, nextCursor: totalLines, usedCursor: false };
    }
    const cur = Math.floor(cursorLine);
    const omittedByRing = Math.max(0, firstAvail - cur);
    const newStart = Math.max(firstAvail, Math.min(cur, totalLines));
    const availNew = totalLines - newStart;
    const truncNew = Math.max(0, availNew - limit);
    const newLines = readSlice(totalLines - Math.min(availNew, limit), totalLines);
    const overlapLines = newLines.length > 0 && omittedByRing === 0 && truncNew === 0
      ? readSlice(newStart - Math.max(0, overlapCount), newStart)
      : [];
    return { task: toPublicRecord(task), overlapLines, newLines, omittedLines: omittedByRing + truncNew, nextCursor: totalLines, usedCursor: true };
  }

  start(params: {
    command: string;
    cwd: string;
    baseCwd?: string;
    label?: string;
    env?: NodeJS.ProcessEnv;
  }): BgTaskRecord {
    const command = params.command.trim();
    if (!command) throw new Error("Background command cannot be empty.");
    if (this.runningCount() >= MAX_RUNNING_BG_TASKS) {
      throw new Error(`Maximum concurrent background tasks reached (${MAX_RUNNING_BG_TASKS}). Stop an existing task via /tasks first.`);
    }
    const cwd = resolveBgTargetCwd(params.cwd, params.baseCwd ?? params.cwd);
    const id = `sh-${++this.seq}`;
    const label = formatBgTaskLabel(params.label?.trim() || command);
    const { shell, args } = resolveShellCommand(command);
    const child = spawn(shell, args, {
      cwd,
      detached: process.platform !== "win32",
      env: params.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const task: InternalBgTask = {
      id,
      label,
      command: sanitizeBgLogLine(command),
      cwd,
      pid: child.pid ?? null,
      status: "running",
      startedAt: Date.now(),
      exitCode: null,
      signal: null,
      stopRequested: false,
      logs: new Array<string>(MAX_BG_LOG_LINES),
      logByteLens: new Array<number>(MAX_BG_LOG_LINES).fill(0),
      logHead: 0,
      logCount: 0,
      logBytes: 0,
      droppedLines: 0,
      stdoutPartial: "",
      stderrPartial: "",
      stdoutDecoder: new StringDecoder("utf8"),
      stderrDecoder: new StringDecoder("utf8"),
      stdoutInPem: false,
      stderrInPem: false,
      child,
      killTimer: null,
    };
    this.tasks.set(id, task);
    this.attachChildListeners(task, child);
    const record = toPublicRecord(task);
    this.emit({ kind: "started", task: record });
    return record;
  }

  stop(rawId: string): boolean {
    const task = this.tasks.get(rawId.trim().replace(/^#/, ""));
    if (!task || task.status !== "running") return false;
    task.stopRequested = true;
    const pid = task.pid;
    if (pid !== null) {
      signalProcessGroup(pid, "SIGTERM");
      if (!task.killTimer) {
        task.killTimer = setTimeout(() => {
          if (task.status === "running" && task.pid !== null) {
            signalProcessGroup(task.pid, "SIGKILL");
          }
        }, BG_KILL_GRACE_MS);
        task.killTimer.unref?.();
      }
    } else {
      task.child?.kill("SIGTERM");
    }
    return true;
  }

  stopAll(): void {
    for (const task of this.tasks.values()) {
      if (task.status === "running") this.stop(task.id);
    }
  }

  forceKillAllSync(): void {
    for (const task of this.tasks.values()) {
      if (task.killTimer) {
        clearTimeout(task.killTimer);
        task.killTimer = null;
      }
      if (task.status === "running") {
        task.stopRequested = true;
        if (task.pid !== null) signalProcessGroup(task.pid, "SIGKILL");
        else task.child?.kill("SIGKILL");
        task.child?.stdout?.destroy();
        task.child?.stderr?.destroy();
      }
    }
  }

  clearCompleted(): number {
    let removed = 0;
    for (const [id, task] of [...this.tasks.entries()]) {
      if (task.status !== "running") {
        this.tasks.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.emit({ kind: "cleared" });
    return removed;
  }

  private appendLogChunk(task: InternalBgTask, stream: "stdout" | "stderr", chunk: Buffer | string): void {
    const decoder = stream === "stdout" ? task.stdoutDecoder : task.stderrDecoder;
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (!text) return;
    const combined = (stream === "stdout" ? task.stdoutPartial : task.stderrPartial) + text;
    const parts = combined.split(/\r?\n/);
    let remainder = parts.pop() ?? "";
    while (remainder.length > MAX_BG_PARTIAL_CHARS) {
      parts.push(remainder.slice(0, MAX_BG_PARTIAL_CHARS));
      remainder = remainder.slice(MAX_BG_PARTIAL_CHARS);
    }
    if (stream === "stdout") task.stdoutPartial = remainder;
    else task.stderrPartial = remainder;

    let added = false;
    for (const rawLine of parts) {
      if (rawLine.length <= MAX_BG_PARTIAL_CHARS) {
        if (this.pushStreamLine(task, stream, rawLine)) added = true;
        continue;
      }
      for (let offset = 0; offset < rawLine.length; offset += MAX_BG_PARTIAL_CHARS) {
        if (this.pushStreamLine(task, stream, rawLine.slice(offset, offset + MAX_BG_PARTIAL_CHARS))) added = true;
      }
    }
    if (added) this.emit({ kind: "output", task: toPublicRecord(task) });
  }

  private pushStreamLine(task: InternalBgTask, stream: "stdout" | "stderr", rawLine: string): boolean {
    const inPem = stream === "stdout" ? task.stdoutInPem : task.stderrInPem;
    const { emitLine, nextInPem } = redactStreamLogLine(rawLine, inPem);
    if (stream === "stdout") task.stdoutInPem = nextInPem;
    else task.stderrInPem = nextInPem;
    if (emitLine === null) return false;
    this.appendRedactedLine(task, emitLine);
    return true;
  }

  private appendRedactedLine(task: InternalBgTask, clean: string): void {
    const maxLineBytes = MAX_BG_LOG_BYTES - 1;
    let stored = clean;
    let bytes = Buffer.byteLength(stored, "utf8") + 1;
    if (bytes > MAX_BG_LOG_BYTES) {
      stored = Buffer.from(stored, "utf8").subarray(0, maxLineBytes).toString("utf8");
      bytes = Buffer.byteLength(stored, "utf8") + 1;
    }
    if (task.logCount >= MAX_BG_LOG_LINES) {
      task.logBytes = Math.max(0, task.logBytes - task.logByteLens[task.logHead]!);
      task.logHead = (task.logHead + 1) % MAX_BG_LOG_LINES;
      task.logCount -= 1;
      task.droppedLines += 1;
    }
    const writeIdx = (task.logHead + task.logCount) % MAX_BG_LOG_LINES;
    task.logs[writeIdx] = stored;
    task.logByteLens[writeIdx] = bytes;
    task.logCount += 1;
    task.logBytes += bytes;
    while (task.logBytes > MAX_BG_LOG_BYTES && task.logCount > 1) {
      task.logBytes = Math.max(0, task.logBytes - task.logByteLens[task.logHead]!);
      task.logs[task.logHead] = "";
      task.logHead = (task.logHead + 1) % MAX_BG_LOG_LINES;
      task.logCount -= 1;
      task.droppedLines += 1;
    }
  }

  private attachChildListeners(task: InternalBgTask, child: ChildProcess): void {
    child.stdout?.on("data", (chunk: Buffer) => this.appendLogChunk(task, "stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.appendLogChunk(task, "stderr", chunk));

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null, errMessage?: string) => {
      if (task.status !== "running") return;
      if (task.killTimer) {
        clearTimeout(task.killTimer);
        task.killTimer = null;
      }
      const stdoutTail = task.stdoutPartial + task.stdoutDecoder.end();
      task.stdoutPartial = "";
      if (stdoutTail) this.pushStreamLine(task, "stdout", stdoutTail);

      const stderrTail = task.stderrPartial + task.stderrDecoder.end();
      task.stderrPartial = "";
      if (stderrTail) this.pushStreamLine(task, "stderr", stderrTail);

      if (errMessage) this.appendRedactedLine(task, sanitizeBgLogLine(`[spawn error] ${errMessage}`));
      task.exitCode = exitCode;
      task.signal = signal;
      task.endedAt = Date.now();
      task.child = null;
      task.status = task.stopRequested
        ? "stopped"
        : errMessage || (exitCode !== null && exitCode !== 0) || signal !== null
          ? "failed"
          : "exited";
      this.pruneCompletedHistory();
      this.emit({ kind: task.stopRequested ? "stopped" : "exited", task: toPublicRecord(task) });
    };

    child.on("error", (err) => finalize(null, null, err.message));
    child.on("close", (code, sig) => finalize(code, sig));
  }

  private pruneCompletedHistory(): void {
    const completed = [...this.tasks.values()]
      .filter((t) => t.status !== "running")
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
    for (const stale of completed.slice(MAX_HISTORY_BG_TASKS)) {
      this.tasks.delete(stale.id);
    }
  }
}

export function formatIncrementalBgLogsBody(res: { readonly overlapLines: readonly string[]; readonly newLines: readonly string[]; readonly omittedLines: number; readonly usedCursor: boolean }): string {
  if (!res.usedCursor) return res.newLines.length > 0 ? res.newLines.join("\n") : "(no output captured yet)";
  if (res.newLines.length === 0 && res.omittedLines === 0) return "(no new output since last check)";
  const sections: string[] = [];
  if (res.overlapLines.length > 0) sections.push(`[previous_context]\n${res.overlapLines.join("\n")}`);
  if (res.omittedLines > 0) sections.push(`[... ${res.omittedLines} earlier unread line(s) omitted ...]`);
  if (res.newLines.length > 0) sections.push(`[new_output]\n${res.newLines.join("\n")}`);
  return sections.join("\n\n");
}

export function getSharedBgProcessManager(): BgProcessManager {
  const g = globalThis as Record<symbol, unknown>;
  let manager = g[SHARED_MANAGER_SYMBOL] as BgProcessManager | undefined;
  if (!manager) {
    manager = new BgProcessManager();
    g[SHARED_MANAGER_SYMBOL] = manager;
  }
  if (!g[EXIT_HOOK_SYMBOL]) {
    g[EXIT_HOOK_SYMBOL] = true;
    process.once("exit", () => {
      (g[SHARED_MANAGER_SYMBOL] as BgProcessManager | undefined)?.forceKillAllSync();
    });
  }
  return manager;
}
