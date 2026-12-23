import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BgProcessManager,
  MAX_BG_LOG_BYTES,
  MAX_BG_LOG_LINES,
  MAX_RUNNING_BG_TASKS,
  sanitizeBgLogLine,
} from "../../src/core/tui/bg-process-manager.js";

const activeManagers: BgProcessManager[] = [];
const tempDirs: string[] = [];

function createManager(): BgProcessManager {
  const m = new BgProcessManager();
  activeManagers.push(m);
  return m;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

afterEach(() => {
  while (activeManagers.length > 0) {
    activeManagers.pop()?.forceKillAllSync();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("BgProcessManager", () => {
  it("strips ANSI/OSC/C0/C1/bidi sequences and redacts high-confidence secrets", () => {
    const fakeToken = ["ghp_", "a".repeat(36)].join("");
    const raw = `\x1b[31merr\x1b[0m \x1b]8;;https://evil.test\x07link\x1b]8;;\x07 \u009b31m\u202ehi\u2066 token=${fakeToken}`;
    const clean = sanitizeBgLogLine(raw);
    expect(clean).not.toContain("\x1b");
    expect(clean).not.toContain("\u009b");
    expect(clean).not.toContain("\u202e");
    expect(clean).not.toContain("\u2066");
    expect(clean).not.toContain(fakeToken);
    expect(clean).toContain("err");
    expect(clean).toContain("[REDACTED:secret/github-token]");
  });

  it("redacts multi-line PEM private key bodies across log lines without leaking base64 material", async () => {
    const cwd = makeTempDir("tea-bg-pem-");
    const manager = createManager();
    const begin = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const body1 = "MIIEowIBAAKCAQEA1234567890abcdefSECRETBODYLINE1";
    const body2 = "9876543210fedcbaSECRETBODYLINE2==";
    const end = ["-----END ", "RSA PRIVATE KEY-----"].join("");
    const script = `console.log(${JSON.stringify(begin)}); console.log(${JSON.stringify(body1)}); console.log(${JSON.stringify(body2)}); console.log(${JSON.stringify(end)}); console.log('after-key');`;
    const task = manager.start({
      command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
      cwd,
    });
    await waitFor(() => manager.get(task.id)?.status === "exited");
    const joined = (manager.getLogs(task.id)?.lines ?? []).join("\n");
    expect(joined).toContain("[REDACTED:secret/pem-private-key]");
    expect(joined).not.toContain("SECRETBODYLINE1");
    expect(joined).not.toContain("SECRETBODYLINE2");
    expect(joined).toContain("after-key");
  });

  it("preserves multi-byte UTF-8 characters split across pipe write chunks", async () => {
    const cwd = makeTempDir("tea-bg-utf8-");
    const manager = createManager();
    const script =
      "const b = Buffer.from('你好世界\\n', 'utf8'); process.stdout.write(b.subarray(0, 2)); setTimeout(() => { process.stdout.write(b.subarray(2)); }, 30);";
    const task = manager.start({
      command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
      cwd,
    });
    await waitFor(() => manager.get(task.id)?.status === "exited");
    const lines = manager.getLogs(task.id)?.lines ?? [];
    expect(lines).toContain("你好世界");
    expect(lines.join("")).not.toContain("\ufffd");
  });

  it("starts a managed process, captures stdout/stderr, and marks exit 0 as exited", async () => {
    const cwd = makeTempDir("tea-bg-ok-");
    const manager = createManager();
    const task = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "console.log('line-1'); console.error('line-2');"`,
      cwd,
      label: "demo worker",
    });
    expect(task.id).toBe("sh-1");
    expect(task.label).toBe("demo worker");

    await waitFor(() => manager.get(task.id)?.status === "exited");
    const logs = manager.getLogs(task.id, 10);
    expect(logs?.task.exitCode).toBe(0);
    expect(logs?.lines).toContain("line-1");
    expect(logs?.lines).toContain("line-2");
    expect(manager.runningCount()).toBe(0);
  });

  it("marks non-zero exit as failed and enforces ring buffer bounds", async () => {
    const cwd = makeTempDir("tea-bg-fail-");
    const manager = createManager();
    const total = MAX_BG_LOG_LINES + 40;
    const task = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "for (let i = 1; i <= ${total}; i++) console.log('row-' + i); process.exitCode = 2;"`,
      cwd,
    });

    await waitFor(() => manager.get(task.id)?.status === "failed");
    const logs = manager.getLogs(task.id);
    expect(logs?.task.exitCode).toBe(2);
    expect(logs?.lines.length).toBe(MAX_BG_LOG_LINES);
    expect(logs?.task.droppedLines).toBe(40);
    expect(logs?.lines.at(-1)).toBe(`row-${total}`);
  });

  it("stops a running process group cleanly and clears completed tasks", async () => {
    const cwd = makeTempDir("tea-bg-stop-");
    const manager = createManager();
    const task = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "console.log('ready'); setInterval(() => {}, 1000);"`,
      cwd,
      label: "dev server",
    });

    await waitFor(() => (manager.getLogs(task.id)?.lines.length ?? 0) >= 1);
    expect(manager.runningCount()).toBe(1);
    expect(manager.stop(task.id)).toBe(true);
    await waitFor(() => manager.get(task.id)?.status === "stopped");
    expect(manager.runningCount()).toBe(0);
    expect(manager.stop(task.id)).toBe(false);

    const removed = manager.clearCompleted();
    expect(removed).toBe(1);
    expect(manager.list()).toEqual([]);
  });

  it("rejects empty command, invalid cwd, and exceeding MAX_RUNNING_BG_TASKS", () => {
    const cwd = makeTempDir("tea-bg-cap-");
    const manager = createManager();

    expect(() => manager.start({ command: "   ", cwd })).toThrow(/empty/i);
    expect(() => manager.start({ command: "echo hi", cwd: join(cwd, "missing-dir") })).toThrow(/does not exist/i);
    expect(() => manager.start({ command: "echo hi", cwd: `${cwd}\0evil` })).toThrow(/NUL/i);

    for (let i = 0; i < MAX_RUNNING_BG_TASKS; i += 1) {
      manager.start({
        command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000);"`,
        cwd,
      });
    }
    expect(manager.runningCount()).toBe(MAX_RUNNING_BG_TASKS);
    expect(() =>
      manager.start({
        command: `${JSON.stringify(process.execPath)} -e "console.log('extra')"`,
        cwd,
      }),
    ).toThrow(/Maximum concurrent background tasks reached/);
  });

  it("enforces MAX_BG_LOG_BYTES eviction, splits >16KiB partial lines, flushes non-newline tail with redaction, and escalates SIGTERM to SIGKILL", async () => {
    const cwd = makeTempDir("tea-bg-bounds-");
    const manager = createManager();

    // 1) Byte-budget eviction under MAX_BG_LOG_LINES (40 lines x 10 KiB = 400 KiB > 256 KiB)
    const byteTask = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "const p='x'.repeat(10240); for (let i=0;i<40;i++) console.log(i+':'+p);"`,
      cwd,
    });
    await waitFor(() => manager.get(byteTask.id)?.status === "exited");
    const byteLogs = manager.getLogs(byteTask.id);
    expect(byteLogs!.task.droppedLines).toBeGreaterThan(0);
    expect(byteLogs!.lines.length).toBeLessThan(40);
    const retainedBytes = byteLogs!.lines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0);
    expect(retainedBytes).toBeLessThanOrEqual(MAX_BG_LOG_BYTES);

    // 2) >16 KiB partial chunk without newline splits cleanly + non-newline tail flushes & redacts secrets on exit
    const secret = `sk-ant-api03-${"A".repeat(32)}`;
    const tailTask = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('a'.repeat(18000) + ' tail-token=' + '${secret}');"`,
      cwd,
    });
    await waitFor(() => manager.get(tailTask.id)?.status === "exited");
    const tailLogs = manager.getLogs(tailTask.id);
    expect(tailLogs!.lines.length).toBeGreaterThanOrEqual(2);
    const joinedTail = tailLogs!.lines.join("\n");
    expect(joinedTail).toContain("tail-token=");
    expect(joinedTail).not.toContain(secret);
    expect(joinedTail).toContain("[REDACTED:");

    // 3) Child trapping SIGTERM is escalated to SIGKILL after grace timeout
    const stubborn = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "process.on('SIGTERM', () => {}); console.log('trapped'); setInterval(() => {}, 1000);"`,
      cwd,
      label: "stubborn-worker",
    });
    await waitFor(() => (manager.getLogs(stubborn.id)?.lines ?? []).includes("trapped"));
    expect(manager.stop(stubborn.id)).toBe(true);
    await waitFor(() => manager.get(stubborn.id)?.status === "stopped", 6000);
    expect(manager.get(stubborn.id)?.signal).toBe("SIGKILL");
  }, 12_000);

  it("preserves chronological order, tail slicing, and byte eviction across multiple full ring-buffer wrap-arounds", async () => {
    const cwd = makeTempDir("tea-bg-ring-");
    const manager = createManager();
    const total = MAX_BG_LOG_LINES * 2 + 37;
    const task = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "for (let i = 1; i <= ${total}; i++) console.log('seq-' + i);"`,
      cwd,
    });

    await waitFor(() => manager.get(task.id)?.status === "exited");
    const all = manager.getLogs(task.id);
    expect(all?.task.droppedLines).toBe(total - MAX_BG_LOG_LINES);
    expect(all?.lines.length).toBe(MAX_BG_LOG_LINES);
    expect(all?.lines[0]).toBe(`seq-${total - MAX_BG_LOG_LINES + 1}`);
    expect(all?.lines[Math.floor(MAX_BG_LOG_LINES / 2)]).toBe(`seq-${total - MAX_BG_LOG_LINES + 1 + Math.floor(MAX_BG_LOG_LINES / 2)}`);
    expect(all?.lines.at(-1)).toBe(`seq-${total}`);

    // Tail slicing across wrap boundary: tail = 1, 5, MAX, and > MAX
    expect(manager.getLogs(task.id, 1)?.lines).toEqual([`seq-${total}`]);
    expect(manager.getLogs(task.id, 5)?.lines).toEqual([
      `seq-${total - 4}`,
      `seq-${total - 3}`,
      `seq-${total - 2}`,
      `seq-${total - 1}`,
      `seq-${total}`,
    ]);
    expect(manager.getLogs(task.id, MAX_BG_LOG_LINES + 50)?.lines).toEqual(all?.lines);
  });

  it("enforces MAX_BG_LOG_BYTES and 16 KiB chunking even on large newline-terminated single lines (P1-10)", async () => {
    const cwd = makeTempDir("tea-bg-huge-line-");
    const manager = createManager();
    // Emit a single 60 KiB newline-terminated line in one write (stays in `parts` without hitting `remainder`)
    const task = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('Z'.repeat(60000) + '\\n');"`,
      cwd,
    });
    await waitFor(() => manager.get(task.id)?.status === "exited");
    const logs = manager.getLogs(task.id);
    expect(logs).not.toBeNull();
    // Every stored line must be chunked to <= 16 KiB so a single huge line cannot bypass MAX_BG_LOG_BYTES
    expect(logs!.lines.every((l) => Buffer.byteLength(l, "utf8") <= 16 * 1024)).toBe(true);
    expect(logs!.lines.length).toBeGreaterThanOrEqual(4);
    const retainedBytes = logs!.lines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0);
    expect(retainedBytes).toBeLessThanOrEqual(MAX_BG_LOG_BYTES);

    // Direct large chunk (> MAX_BG_LOG_BYTES with trailing newline) must never exceed MAX_BG_LOG_BYTES even when it is the only line
    const directTask = manager.start({
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 200)"`,
      cwd,
    });
    (manager as unknown as { appendLogChunk: (t: unknown, s: "stdout", c: string) => void }).appendLogChunk(
      (manager as unknown as { tasks: Map<string, unknown> }).tasks.get(directTask.id),
      "stdout",
      `${"Q".repeat(MAX_BG_LOG_BYTES + 64 * 1024)}\n`,
    );
    const directLogs = manager.getLogs(directTask.id);
    const directBytes = directLogs!.lines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0);
    expect(directBytes).toBeLessThanOrEqual(MAX_BG_LOG_BYTES);
    manager.stop(directTask.id);
  });
});
