#!/usr/bin/env node
/**
 * POSIX python3 PTY + @xterm/headless interactive TUI driver for @futuretea/tea.
 * Zero new npm dependencies; communicates keystrokes, synced resize (term.resize
 * + TIOCSWINSZ/SIGWINCH), and process-group teardown over isolated JSON channels.
 */

import { spawn, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import xterm from "@xterm/headless";

const { Terminal } = xterm;

const STRAY_ANSI_RE = /\x1b\[|\x1b\]|\[\?2026[hl]/;
const RUNTIME_ERROR_RE = /Extension error \(|\b(?:TypeError|ReferenceError|SyntaxError):|FATAL ERROR/;

const PY_BRIDGE = `
import base64, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

cols, rows = int(sys.argv[1]), int(sys.argv[2])
cmd = sys.argv[3:]
master, slave = pty.openpty()

def set_size(r, c):
  fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

set_size(rows, cols)
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True, start_new_session=True)
os.close(slave)
pgid = proc.pid
sys.stderr.write(json.dumps({"event": "started", "pgid": pgid}) + "\\n")
sys.stderr.flush()

stop_flag = False

def pg_alive(g):
  try:
    os.killpg(g, 0)
    return True
  except OSError:
    return False

def terminate_group():
  if not pg_alive(pgid):
    return
  try:
    os.killpg(pgid, signal.SIGTERM)
  except OSError:
    return
  deadline = time.monotonic() + 0.4
  while time.monotonic() < deadline:
    proc.poll()
    if not pg_alive(pgid):
      return
    time.sleep(0.03)
  try:
    os.killpg(pgid, signal.SIGKILL)
  except OSError:
    pass
  try:
    proc.wait(timeout=0.5)
  except Exception:
    pass

def on_signal(_signum, _frame):
  global stop_flag
  stop_flag = True

signal.signal(signal.SIGTERM, on_signal)
signal.signal(signal.SIGHUP, on_signal)

buf = b""
try:
  while not stop_flag:
    ready, _, _ = select.select([master, sys.stdin.fileno()], [], [], 0.05)
    if master in ready:
      try:
        data = os.read(master, 8192)
        if not data:
          break
        os.write(sys.stdout.fileno(), data)
      except OSError:
        break
    if sys.stdin.fileno() in ready:
      chunk = os.read(sys.stdin.fileno(), 4096)
      if not chunk:
        break
      buf += chunk
      while b"\\n" in buf:
        line, buf = buf.split(b"\\n", 1)
        if not line.strip():
          continue
        msg = json.loads(line.decode("utf-8"))
        op = msg.get("op")
        if op == "input":
          try:
            os.write(master, base64.b64decode(msg["b64"]))
          except OSError:
            stop_flag = True
            break
        elif op == "resize":
          set_size(int(msg["rows"]), int(msg["cols"]))
          try:
            os.killpg(pgid, signal.SIGWINCH)
          except OSError:
            pass
        elif op == "close":
          stop_flag = True
          break
    if proc.poll() is not None:
      drain_until = time.monotonic() + 0.15
      while time.monotonic() < drain_until:
        r2, _, _ = select.select([master], [], [], 0.03)
        if not r2:
          break
        try:
          d2 = os.read(master, 8192)
          if not d2:
            break
          os.write(sys.stdout.fileno(), d2)
        except OSError:
          break
      break
finally:
  try:
    os.close(master)
  except OSError:
    pass
  terminate_group()

code = proc.poll()
sys.exit(0 if code is None else code)
`;

export function checkPythonPtyAvailable() {
  if (process.platform === "win32") {
    return { ok: false, reason: "POSIX python3 pty is not supported on Windows" };
  }
  const probe = spawnSync("python3", ["-c", "import pty,termios,fcntl"], {
    encoding: "utf8",
    shell: false,
    timeout: 5000,
  });
  if (probe.error || probe.status !== 0) {
    return {
      ok: false,
      reason: `python3 pty check failed: ${probe.error?.message ?? probe.stderr?.trim() ?? `exit ${probe.status}`}`,
    };
  }
  return { ok: true };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isProcessGroupAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function flushTerminal(term) {
  await new Promise((r) => term.write("", r));
}

function readViewportFrame(term, label) {
  const buf = term.buffer.active;
  const lines = [];
  const wrappedRows = [];
  let maxRenderedWidth = 0;

  for (let y = 0; y < term.rows; y += 1) {
    const line = buf.getLine(buf.viewportY + y);
    if (!line) {
      lines.push("");
      continue;
    }
    if (line.isWrapped) wrappedRows.push(y);
    let rowWidth = 0;
    for (let x = 0; x < term.cols; x += 1) {
      const cell = line.getCell(x);
      if (!cell) continue;
      const chars = cell.getChars();
      if (chars && chars.trim().length > 0) {
        const w = Math.max(1, cell.getWidth());
        rowWidth = Math.max(rowWidth, x + w);
      }
    }
    if (rowWidth > maxRenderedWidth) maxRenderedWidth = rowWidth;
    lines.push(line.translateToString(true));
  }

  return {
    label,
    cols: term.cols,
    rows: term.rows,
    bufferType: buf.type,
    lines,
    maxRenderedWidth,
    wrappedRows,
  };
}

function checkFrameOracles(frame) {
  const problems = [];
  if (frame.wrappedRows.length > 0) {
    problems.push({
      code: "wrapped_overflow",
      label: frame.label,
      detail: `Unexpected line wrap at viewport row(s) ${frame.wrappedRows.join(", ")} (cols=${frame.cols})`,
    });
  }
  for (let i = 0; i < frame.lines.length; i += 1) {
    const line = frame.lines[i] ?? "";
    if (STRAY_ANSI_RE.test(line)) {
      problems.push({
        code: "stray_ansi_escape",
        label: frame.label,
        detail: `Stray literal ANSI/control sequence at row ${i}: ${line.slice(0, 100)}`,
      });
      break;
    }
  }
  for (let i = 0; i < frame.lines.length; i += 1) {
    const line = frame.lines[i] ?? "";
    if (RUNTIME_ERROR_RE.test(line)) {
      problems.push({
        code: "extension_or_runtime_error",
        label: frame.label,
        detail: `Runtime/extension error visible at row ${i}: ${line.slice(0, 120)}`,
      });
      break;
    }
  }
  return problems;
}

function matchesStepCondition(text, step) {
  if (step.notMatch) {
    const forbidden = step.regex ? new RegExp(step.notMatch) : null;
    if (forbidden ? forbidden.test(text) : text.includes(step.notMatch)) return false;
  }
  if (!step.match) return true;
  if (step.regex) return new RegExp(step.match).test(text);
  return text.includes(step.match);
}

function tryKill(target, signal) {
  try {
    process.kill(target, signal);
  } catch (err) {
    void err;
  }
}

function tryKillChild(child, signal) {
  try {
    child.kill(signal);
  } catch (err) {
    void err;
  }
}

async function teardownPtyChild(state) {
  if (state.cleaned) return;
  state.cleaned = true;
  try {
    if (!state.closed && state.child.stdin.writable) {
      state.child.stdin.write(`${JSON.stringify({ op: "close" })}\n`);
    }
    state.child.stdin.end();
  } catch (err) {
    void err;
  }
  await Promise.race([state.closedPromise, sleep(650)]);
  if (!state.closed) tryKillChild(state.child, "SIGTERM");
  if (isProcessGroupAlive(state.childPgid)) {
    tryKill(-state.childPgid, "SIGTERM");
    await sleep(400);
    if (isProcessGroupAlive(state.childPgid)) {
      tryKill(-state.childPgid, "SIGKILL");
    }
  }
  if (!state.closed) {
    tryKillChild(state.child, "SIGKILL");
    await Promise.race([state.closedPromise, sleep(300)]);
  }
}

async function runWaitStep(step, state, deadline) {
  const stepDeadline = Math.min(deadline, Date.now() + (step.timeoutMs ?? 5000));
  while (Date.now() < stepDeadline) {
    await flushTerminal(state.term);
    const snap = readViewportFrame(state.term, "_wait");
    if (matchesStepCondition(snap.lines.join("\n"), step)) return true;
    if (state.closed) break;
    await sleep(50);
  }
  if (Date.now() >= deadline) {
    state.timedOut = true;
    return false;
  }
  await flushTerminal(state.term);
  const snap = readViewportFrame(state.term, `wait-timeout-${step.match ?? "cond"}`);
  state.frames.push(snap);
  state.oracleProblems.push({
    code: "wait_condition_timeout",
    label: snap.label,
    detail: `Timed out waiting for match=${JSON.stringify(step.match)} notMatch=${JSON.stringify(step.notMatch)}`,
  });
  return false;
}

async function executePtyStep(step, state, deadline) {
  const remaining = Math.max(0, deadline - Date.now());
  if (remaining <= 0) {
    state.timedOut = true;
    return false;
  }
  if (step.op === "input") {
    state.sendControl({ op: "input", b64: Buffer.from(step.data, "utf8").toString("base64") });
    return true;
  }
  if (step.op === "sleep") {
    await sleep(Math.min(step.ms ?? 100, remaining));
    return true;
  }
  if (step.op === "resize") {
    await flushTerminal(state.term);
    state.term.resize(step.cols, step.rows);
    state.sendControl({ op: "resize", cols: step.cols, rows: step.rows });
    return true;
  }
  if (step.op === "capture") {
    await flushTerminal(state.term);
    const frame = readViewportFrame(state.term, step.label ?? `frame-${state.frames.length + 1}`);
    if (step.cells) {
      const buf = state.term.buffer.active;
      frame.cells = step.cells.map(({ x, y }) => {
        const cell = buf.getLine(buf.viewportY + y)?.getCell(x);
        return { fg: cell?.isFgRGB() ? cell.getFgColor() : null, inverse: Boolean(cell?.isInverse()) };
      });
    }
    state.frames.push(frame);
    state.oracleProblems.push(...checkFrameOracles(frame));
    return true;
  }
  if (step.op === "wait") return runWaitStep(step, state, deadline);
  if (step.op === "waitExit") {
    await Promise.race([state.closedPromise, sleep(Math.min(step.timeoutMs ?? 5000, remaining))]);
    if (!state.closed) {
      state.timedOut = true;
      return false;
    }
  }
  return true;
}

function attachBridgeListeners(state) {
  state.child.stdout.on("data", (chunk) => {
    state.term.write(chunk);
  });
  let stderrBuf = "";
  state.child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    const lines = stderrBuf.split("\n");
    stderrBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.event === "started" && typeof parsed.pgid === "number") {
          state.childPgid = parsed.pgid;
        }
      } catch (err) {
        void err;
      }
    }
  });
  state.child.on("close", (code) => {
    state.exitCode = code;
    state.closed = true;
    state.resolveClosed();
  });
}

export async function runPtySession(options) {
  const avail = checkPythonPtyAvailable();
  if (!avail.ok) throw new Error(avail.reason);
  const { cmd, args = [], cwd = process.cwd(), env = process.env, cols = 100, rows = 30, timeoutMs = 20_000, steps = [] } =
    options;
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 200 });
  const child = spawn("python3", ["-u", "-c", PY_BRIDGE, String(cols), String(rows), cmd, ...args], {
    cwd,
    env: { ...env, TERM: env.TERM || "xterm-256color" },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  let resolveClosed = () => {};
  const closedPromise = new Promise((r) => {
    resolveClosed = r;
  });
  const state = {
    term,
    child,
    frames: [],
    oracleProblems: [],
    childPgid: null,
    exitCode: null,
    timedOut: false,
    closed: false,
    cleaned: false,
    closedPromise,
    resolveClosed,
    sendControl: (obj) => {
      if (!state.closed && child.stdin.writable) child.stdin.write(`${JSON.stringify(obj)}\n`);
    },
  };
  attachBridgeListeners(state);

  const onHostSignal = () => {
    void teardownPtyChild(state);
  };
  process.once("SIGINT", onHostSignal);
  process.once("SIGTERM", onHostSignal);

  const deadline = Date.now() + timeoutMs;
  try {
    for (const step of steps) {
      const ok = await executePtyStep(step, state, deadline);
      if (!ok) break;
    }
  } finally {
    process.off("SIGINT", onHostSignal);
    process.off("SIGTERM", onHostSignal);
    await teardownPtyChild(state);
    term.dispose();
  }
  return {
    exitCode: state.exitCode,
    timedOut: state.timedOut,
    childPgid: state.childPgid,
    frames: state.frames,
    oracleProblems: state.oracleProblems,
  };
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectCliRun()) {
  const argv = process.argv.slice(2);
  let specFile;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--spec-file" && i + 1 < argv.length) specFile = resolve(argv[++i]);
  }
  if (!specFile) {
    process.stderr.write("[pty-tui] Missing --spec-file <path>\n");
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(specFile, "utf8"));
  runPtySession(spec)
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`[pty-tui] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
