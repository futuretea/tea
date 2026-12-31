import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";

const PTY_TUI_SCRIPT = resolve(process.cwd(), "scripts/self-improve/pty-tui.mjs");
const SANDBOX_EVAL_SCRIPT = resolve(process.cwd(), "scripts/self-improve/sandbox-eval.mjs");
const DIST_TEA_CLI = resolve(process.cwd(), "dist/cli/main.js");
const tempDirs: string[] = [];

interface PtyFrame {
  label: string;
  cols: number;
  rows: number;
  bufferType: string;
  lines: string[];
  maxRenderedWidth: number;
  wrappedRows: number[];
  cells?: Array<{ fg: number | null; inverse: boolean }>;
}

interface PtyRunResult {
  exitCode: number | null;
  timedOut: boolean;
  childPgid: number | null;
  frames: PtyFrame[];
  oracleProblems: Array<{ code: string; label: string; detail: string }>;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runPtySpec(spec: Record<string, unknown>, timeoutMs = 20_000): PtyRunResult {
  const dir = makeTempDir("tea-pty-spec-");
  const specPath = join(dir, "spec.json");
  writeFileSync(specPath, JSON.stringify(spec), "utf8");
  const res = spawnSync(process.execPath, [PTY_TUI_SCRIPT, "--spec-file", specPath, "--json"], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  expect(res.status, `stderr=${res.stderr} stdout=${res.stdout}`).toBe(0);
  return JSON.parse(res.stdout) as PtyRunResult;
}

// Both the startup wordmark and the seven-row scenes use Braille. Start scene checks
// after the one-shot transition, even if startup notices scrolled the logo out of view.
const sceneStartupSteps = [
  { op: "wait", match: "╶", timeoutMs: 8000 },
  { op: "sleep", ms: 1200 },
  { op: "wait", regex: true, notMatch: "[\u2801-\u28ff]" },
];

function composerSteps(draft: string, continuation: string) {
  const wideCursor = { x: 3 + visibleWidth(draft), y: 25 };
  const narrowCursor = { x: 3 + visibleWidth(continuation), y: 17 };
  return [
    { op: "wait", match: "╶", timeoutMs: 8000 },
    // End the bracketed paste before Enter so the paste guard never treats it as a newline.
    { op: "input", data: "\x1b[200~/readonly on\x1b[201~" },
    { op: "wait", match: "> /readonly on" },
    { op: "input", data: "\r" },
    { op: "wait", match: "[READONLY]" },
    { op: "input", data: draft },
    { op: "wait", match: draft },
    { op: "capture", label: "wide", cells: [wideCursor] },
    { op: "resize", cols: 60, rows: 20 },
    { op: "wait", match: "╶" + "─".repeat(56) + "╴" },
    { op: "capture", label: "narrow", cells: [narrowCursor] },
    { op: "resize", cols: 120, rows: 28 },
    { op: "wait", match: "╶" + "─".repeat(116) + "╴" },
    { op: "wait", match: draft },
    { op: "capture", label: "restored", cells: [wideCursor] },
    { op: "input", data: "\x15/model " },
    { op: "wait", match: "Command · /model [query]" },
    { op: "capture", label: "command", cells: [{ x: 1, y: 25 }] },
    { op: "resize", cols: 60, rows: 20 },
    { op: "wait", match: "╶" + "─".repeat(56) + "╴" },
    { op: "capture", label: "command-narrow" },
    { op: "input", data: "\x15!git status" },
    { op: "wait", match: "> !git status" },
    { op: "capture", label: "shell", cells: [{ x: 1, y: 17 }, { x: 1, y: 15 }] },
    { op: "input", data: "\x15" },
    { op: "wait", notMatch: "!git status" },
    { op: "input", data: "\x04" },
    { op: "waitExit", timeoutMs: 4000 },
  ];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pty-tui POSIX python3 + xterm/headless driver", () => {
  it("handles interactive input, synced term.resize + SIGWINCH, and burst buffer flushing cleanly", () => {
    const dir = makeTempDir("tea-pty-echo-");
    const stubPath = join(dir, "stub-tty.mjs");
    writeFileSync(
      stubPath,
      [
        'process.stdin.setRawMode?.(true);',
        'process.stdin.resume();',
        'const show = () => process.stdout.write(`\\x1b[2J\\x1b[HREADY ${process.stdout.columns}x${process.stdout.rows}\\r\\n> `);',
        'show();',
        'process.on("SIGWINCH", () => process.stdout.write(`\\r\\nRESIZED ${process.stdout.columns}x${process.stdout.rows}\\r\\n`));',
        'process.stdin.on("data", (buf) => {',
        '  const s = buf.toString("utf8");',
        '  if (s.includes("b")) {',
        '    for (let i = 0; i < 40; i++) process.stdout.write(`BURST-${i}\\r\\n`);',
        '    process.stdout.write("BURST-END\\r\\n");',
        '  } else if (s.includes("q")) {',
        '    process.exit(0);',
        '  }',
        '});',
      ].join("\n"),
      "utf8",
    );

    const result = runPtySpec({
      cmd: process.execPath,
      args: [stubPath],
      cwd: dir,
      cols: 90,
      rows: 24,
      timeoutMs: 10_000,
      steps: [
        { op: "wait", match: "READY 90x24", timeoutMs: 4000 },
        { op: "capture", label: "boot" },
        { op: "resize", cols: 64, rows: 18 },
        { op: "wait", match: "RESIZED 64x18", timeoutMs: 4000 },
        { op: "capture", label: "resized" },
        { op: "input", data: "b" },
        { op: "wait", match: "BURST-END", timeoutMs: 4000 },
        { op: "capture", label: "burst" },
        { op: "input", data: "q" },
        { op: "waitExit", timeoutMs: 4000 },
      ],
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.childPgid).toBeGreaterThan(0);
    expect(result.oracleProblems).toEqual([]);
    const resized = result.frames.find((f) => f.label === "resized");
    expect(resized?.cols).toBe(64);
    expect(resized?.rows).toBe(18);
    expect(resized?.lines.join("\n")).toContain("RESIZED 64x18");
    const burst = result.frames.find((f) => f.label === "burst");
    expect(burst?.lines.join("\n")).toContain("BURST-END");
  });

  it("detects wrappedRows overflow after synced resize and stray literal ANSI escape fragments", () => {
    const dir = makeTempDir("tea-pty-oracle-");
    const stubPath = join(dir, "stub-bad-tty.mjs");
    writeFileSync(
      stubPath,
      [
        'process.stdout.write("A".repeat(85) + "\\r\\n");',
        'process.stdout.write("BAD [?2026h ESCAPE\\r\\nDONE\\r\\n");',
        "setTimeout(() => process.exit(0), 200);",
      ].join("\n"),
      "utf8",
    );

    const result = runPtySpec({
      cmd: process.execPath,
      args: [stubPath],
      cwd: dir,
      cols: 60,
      rows: 20,
      timeoutMs: 8000,
      steps: [
        { op: "wait", match: "DONE", timeoutMs: 4000 },
        { op: "capture", label: "bad" },
        { op: "waitExit", timeoutMs: 4000 },
      ],
    });

    expect(result.oracleProblems.some((p) => p.code === "wrapped_overflow")).toBe(true);
    expect(result.oracleProblems.some((p) => p.code === "stray_ansi_escape")).toBe(true);
  });

  it("terminates entire PTY process group via PGID on timeout even when child and grandchild ignore SIGTERM", () => {
    const dir = makeTempDir("tea-pty-killpg-");
    const pidFile = join(dir, "pids.json");
    const stubPath = join(dir, "stub-hang.mjs");
    writeFileSync(
      stubPath,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        'const grand = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }));`,
        'process.stdout.write("HANGING\\r\\n");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const result = runPtySpec({
      cmd: process.execPath,
      args: [stubPath],
      cwd: dir,
      cols: 80,
      rows: 24,
      timeoutMs: 1400,
      steps: [
        { op: "wait", match: "HANGING", timeoutMs: 3000 },
        { op: "wait", match: "NEVER_APPEARS", timeoutMs: 5000 },
      ],
    });

    expect(result.timedOut).toBe(true);
    expect(existsSync(pidFile)).toBe(true);
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grand: number };
    expect(isPidAlive(pids.child)).toBe(false);
    expect(isPidAlive(pids.grand)).toBe(false);
  });

  it.each([
    { baseTheme: "tea-dark", emberDimFg: 0x999497 },
    { baseTheme: "tea-light", emberDimFg: 0x746061 },
  ])("switches /ride in the real TUI without changing the saved automatic pair ($baseTheme)", ({ baseTheme, emberDimFg }) => {
    const home = makeTempDir("tea-ride-pty-");
    const teaHome = join(home, ".tea");
    mkdirSync(teaHome);
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({ autocompleteMaxVisible: 15 }));
    const command = (text: string) => [
      { op: "input", data: "\x1b[200~" + text + "\x1b[201~" },
      { op: "wait", match: "> " + text },
      { op: "input", data: "\r" },
    ];
    const capture = (label: string) => ({ op: "capture", label, cells: [{ x: 1, y: 25 }] });
    const result = runPtySpec({
      cmd: process.execPath, cwd: home, cols: 100, rows: 28,
      args: [DIST_TEA_CLI, "--offline", "--no-session", "--no-mcp", "--no-approve", "--use-theme", baseTheme],
      env: {
        HOME: home, USERPROFILE: home, TEA_HOME: teaHome, PATH: process.env.PATH,
        TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8", TEA_NO_AUTO_UPDATE: "1", PI_SKIP_VERSION_CHECK: "1",
      },
      steps: [
        ...sceneStartupSteps, capture("normal"),
        ...command("/readonly on"), { op: "wait", match: "[READONLY]" },
        ...command("/ride"), { op: "wait", match: "IDLE" }, capture("riding"),
        ...command("/settings"), { op: "wait", match: "Type to search" }, capture("settings"),
        { op: "input", data: "\x1b" }, { op: "wait", match: "IDLE" }, capture("editor"),
        { op: "resize", cols: 80, rows: 24 }, { op: "wait", match: "╶" + "─".repeat(76) + "╴" },
        { op: "input", data: "/" }, { op: "wait", match: "(1/" },
        { op: "input", data: "\x1b[A" }, { op: "wait", regex: true, match: "\\((\\d+)/\\1\\)" }, capture("menu"),
        { op: "input", data: "\x1b" }, { op: "wait", match: "IDLE" }, { op: "input", data: "\x15" },
        { op: "resize", cols: 60, rows: 18 }, { op: "wait", match: "╶" + "─".repeat(56) + "╴" }, capture("small"),
        { op: "resize", cols: 100, rows: 28 }, { op: "wait", match: "IDLE" }, capture("wide"),
        ...command("/ride off"), { op: "wait", match: "Ride: off." }, capture("restored"),
        { op: "input", data: "\x04" }, { op: "waitExit", timeoutMs: 4000 },
      ],
    }, 25_000);
    expect(result.oracleProblems).toEqual([]);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    const [normal, riding, settings, editor, menu, small, wide, restored] = result.frames;
    expect(result.frames.map(f => f.lines.filter(l => /[\u2801-\u28ff]/u.test(l)).length)).toEqual([0, 7, 0, 7, 0, 0, 7, 0]);
    expect(menu!.lines.at(-1)).toContain("[READONLY]");
    expect(menu!.lines.at(-3)).toMatch(/→ \S+/u);
    expect(settings!.lines.join("\n")).toContain("escape/ctrl+c to cancel");
    expect(editor!.cells).toEqual(riding!.cells);
    expect(riding!.lines.at(-3)?.trim()).toBe(">");
    expect(small!.lines.at(-3)?.trim()).toBe(">");
    expect(riding!.cells?.[0]?.fg).toBe(emberDimFg);
    expect(wide!.cells).toEqual(riding!.cells);
    expect(restored!.cells).toEqual(normal!.cells);
    expect(JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")).theme).toBe("tea-light/tea-dark");
  });

  it.each(["tea-light", "tea-dark"])("switches /dive and /ride in place and keeps the composer usable (%s)", theme => {
    const home = makeTempDir("tea-dive-pty-");
    const command = (text: string) => [
      { op: "input", data: "\x1b[200~" + text + "\x1b[201~" },
      { op: "wait", match: "> " + text },
      { op: "input", data: "\r" },
    ];
    const result = runPtySpec({
      cmd: process.execPath, cwd: home, cols: 100, rows: 28,
      args: [DIST_TEA_CLI, "--offline", "--no-session", "--no-mcp", "--no-approve", "--use-theme", theme],
      env: {
        HOME: home, USERPROFILE: home, TEA_HOME: join(home, ".tea"), PATH: process.env.PATH,
        TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8", TEA_NO_AUTO_UPDATE: "1", PI_SKIP_VERSION_CHECK: "1",
      },
      steps: [
        ...sceneStartupSteps,
        ...command("/ride"), { op: "wait", match: "IDLE" },
        ...command("/dive"), { op: "wait", match: "Dive: on", notMatch: "IDLE" },
        { op: "capture", label: "sea", cells: [{ x: 1, y: 25 }] },
        { op: "input", data: "a" }, { op: "wait", match: "> a" }, { op: "capture", label: "typing" },
        { op: "input", data: "\x15" }, ...command("/dive off"), { op: "wait", match: "Dive: off." },
        { op: "capture", label: "off" }, { op: "input", data: "\x04" }, { op: "waitExit", timeoutMs: 4000 },
      ],
    }, 25_000);
    expect(result.oracleProblems).toEqual([]);
    expect(result.exitCode).toBe(0);
    const [sea, typing, off] = result.frames;
    expect(sea!.cells![0]!.fg).toBe(theme === "tea-light" ? 0x5e6667 : 0x96a4ae);
    expect(sea!.lines.join("\n")).toContain(theme === "tea-light" ? "⣿⣿⣿⣿" : "⢠⣾");
    expect(typing!.lines.at(-3)?.trimEnd()).toBe(" > a");
    expect(off!.lines.join("\n")).not.toMatch(/[\u2801-\u28ff]/u);
  });

  it.each(["tea-dark", "tea-light"])("preserves the offline composer across 120 → 60 → 120 columns (%s)", (theme) => {
    const home = makeTempDir("tea-composer-");
    const cwd = join(home, "tea");
    mkdirSync(cwd);
    const firstLine = "请检查终端界面在分屏和恢复窗口宽度之后中文输入与光标位置";
    const continuation = "是否保持正确";
    const draft = firstLine + continuation;
    const steps = composerSteps(draft, continuation);
    const result = runPtySpec({
      cmd: process.execPath, cwd, cols: 120, rows: 28, steps, timeoutMs: 20_000,
      args: [DIST_TEA_CLI, "--offline", "--no-session", "--no-mcp", "--no-approve", "--use-theme", theme],
      env: {
        HOME: home, USERPROFILE: home, TEA_HOME: join(home, ".tea"), PATH: process.env.PATH,
        TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8", TEA_NO_AUTO_UPDATE: "1", PI_SKIP_VERSION_CHECK: "1",
      },
    }, 25_000);
    expect(result.oracleProblems).toEqual([]);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.frames.map((f) => f.cols)).toEqual([120, 60, 120, 120, 60, 60]);
    for (const frame of result.frames) expect(frame.lines.at(-1), frame.label).toContain("[READONLY]");
    // Ignore only right padding; the prompt and continuation indents are significant.
    const [wide, narrow, restored, command, smallCommand, shell] = result.frames.map((frame) => ({
      ...frame, lines: frame.lines.map((line) => line.trimEnd()),
    }));
    expect(wide!.lines.at(-3)).toBe(" > " + draft);
    expect(narrow!.lines.slice(-4, -2)).toEqual([" > " + firstLine, "   " + continuation]);
    // Compare prompt, bottom border, footer, and top border across resize; -4 is the live Power Mode particle sky row.
    expect(restored!.lines.slice(-3)).toEqual(wide!.lines.slice(-3));
    expect(restored!.lines.at(-5)).toBe(wide!.lines.at(-5));
    for (const frame of result.frames.slice(0, 3)) expect(frame.cells?.[0]?.inverse, frame.label).toBe(true);
    for (const frame of [command!, smallCommand!]) {
      expect(frame.lines.at(-3)).toBe(" > /model");
      expect(frame.lines.at(-6)).toMatch(/Command · \/model \[query\] +Enter run · Tab complete$/);
    }
    expect(shell!.lines.at(-3)).toBe(" > !git status");
    expect(shell!.lines.at(-6)).toMatch(/Shell +Enter run · !! no context$/);
    const palette = JSON.parse(readFileSync(resolve("themes", theme + ".json"), "utf8"));
    const ink = (role: string) => Number.parseInt(palette.vars[palette.colors[role]].slice(1), 16);
    expect(command!.cells?.[0]?.fg).toBe(ink("accent"));
    expect(shell!.cells?.map((cell) => cell.fg)).toEqual([ink("warning"), ink("warning")]);
  });

  it("suppresses Pi startup changelog, shows Tea upgrade notes once, and opens Tea /changelog panel in the real TUI", () => {
    const home = makeTempDir("tea-changelog-pty-");
    const teaHome = join(home, ".tea");
    mkdirSync(teaHome);
    // Simulate upgrading from an older Tea + older Pi release
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({ lastChangelogVersion: "0.1.0" }), "utf8");
    writeFileSync(join(teaHome, "update-state.json"), JSON.stringify({ lastChangelogVersion: "0.20.0" }), "utf8");

    const result = runPtySpec({
      cmd: process.execPath,
      cwd: home,
      cols: 100,
      rows: 40,
      args: [DIST_TEA_CLI, "--offline", "--no-session", "--no-mcp", "--no-approve", "--use-theme", "tea-light"],
      env: {
        HOME: home, USERPROFILE: home, TEA_HOME: teaHome, PATH: process.env.PATH,
        TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8", TEA_NO_AUTO_UPDATE: "1", PI_SKIP_VERSION_CHECK: "1",
      },
      steps: [
        { op: "wait", match: "What's New in Tea", timeoutMs: 8000 },
        { op: "capture", label: "startup" },
        { op: "input", data: "\x1b[200~/changelog\x1b[201~" },
        { op: "wait", match: "> /changelog" },
        { op: "input", data: "\r" },
        { op: "wait", match: "Tea Changelog" },
        { op: "capture", label: "panel" },
        { op: "input", data: "\x1b" },
        { op: "wait", notMatch: "Tea Changelog" },
        { op: "input", data: "\x04" },
        { op: "waitExit", timeoutMs: 4000 },
      ],
    }, 25_000);

    expect(result.oracleProblems).toEqual([]);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);

    const currentVersion = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version;

    const startupText = result.frames.find((f) => f.label === "startup")?.lines.join("\n") ?? "";
    expect(startupText).toContain(`What's New in Tea (v0.20.0 → v${currentVersion})`);
    expect(startupText).not.toContain("Updated to v1.");
    expect(startupText).not.toMatch(/^\s*What's New\s*$/m);

    const panelText = result.frames.find((f) => f.label === "panel")?.lines.join("\n") ?? "";
    expect(panelText).toContain("Tea Changelog");
    expect(panelText).toMatch(/v\d+\.\d+\.\d+/);

    expect(JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")).lastChangelogVersion).toBe("999999.0.0");
    expect(JSON.parse(readFileSync(join(teaHome, "update-state.json"), "utf8")).lastChangelogVersion).toBe(currentVersion);
  });

  it("runs offline S-TUI-01 against real built tea CLI under blank HOME with zero credentials", () => {
    if (!existsSync(DIST_TEA_CLI)) return;
    const outDir = makeTempDir("tea-tui-offline-out-");
    const missingAuthHome = join(outDir, "does-not-exist-tea-home");
    mkdirSync(outDir, { recursive: true });

    const res = spawnSync(
      process.execPath,
      [
        SANDBOX_EVAL_SCRIPT,
        "--tea-bin",
        DIST_TEA_CLI,
        "--scenarios",
        "S-TUI-01",
        "--auth-source-home",
        missingAuthHome,
        "--output-dir",
        outDir,
        "--json",
      ],
      { encoding: "utf8", timeout: 25_000 },
    );

    expect(res.status, `stderr=${res.stderr} stdout=${res.stdout}`).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      passed: number;
      confirmedFailed: number;
      results: Array<{ id: string; status: string; oracleProblems: unknown[]; framesPath?: string }>;
    };
    expect(parsed.ok, JSON.stringify(parsed, null, 2)).toBe(true);
    expect(parsed.passed).toBe(1);
    expect(parsed.confirmedFailed).toBe(0);
    const item = parsed.results[0];
    expect(item?.id).toBe("S-TUI-01");
    expect(item?.status).toBe("pass");
    expect(item?.oracleProblems).toEqual([]);
    expect(item?.framesPath && existsSync(item.framesPath)).toBe(true);
  });
});
