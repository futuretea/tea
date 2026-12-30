import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDoctorCommand } from "../../src/cli/doctor.js";
import { runCli } from "../../src/cli/main.js";
import {
  installHerdrPiIntegration,
  type HerdrSpawnSyncFn,
} from "../../src/cli/herdr-integration.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureIo() {
  let out = "";
  let err = "";
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as never);
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    err += String(chunk);
    return true;
  }) as never);
  return {
    out: () => out,
    err: () => err,
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

function installFakeHerdrOnPath(mode?: string): { env: NodeJS.ProcessEnv; captureFile: string; binDir: string } {
  const root = makeTempDir("tea-fake-herdr-");
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "herdr");
  const script = [
    "#!/bin/sh",
    'printf "%s\\n" "$*" > "$CAPTURE_FILE"',
    'printf "%s\\n" "$PI_CODING_AGENT_DIR" >> "$CAPTURE_FILE"',
    'if [ "$FAKE_HERDR_MODE" = "fail" ]; then echo "fake install failure" >&2; exit 3; fi',
    'if [ "$FAKE_HERDR_MODE" != "no-file" ]; then',
    '  mkdir -p "$PI_CODING_AGENT_DIR/extensions"',
    '  printf "// HERDR_INTEGRATION_ID=pi\\n// HERDR_INTEGRATION_VERSION=9\\n" > "$PI_CODING_AGENT_DIR/extensions/herdr-agent-state.ts"',
    "fi",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  const captureFile = join(root, "capture.txt");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
    CAPTURE_FILE: captureFile,
    FAKE_HERDR_MODE: mode ?? "",
  };
  delete env.HERDR_BIN_PATH;
  return { env, captureFile, binDir };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("installHerdrPiIntegration", () => {
  it("passes fixed args with forced PI_CODING_AGENT_DIR/TEA_HOME and sanitized env, preferring HERDR_BIN_PATH", () => {
    const teaHome = join(makeTempDir("tea-install-home-"), "nested-home");
    const cwd = makeTempDir("tea-install-cwd-");
    const fakeBin = join(makeTempDir("tea-custom-bin-"), "herdr-custom");
    const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv; shell: boolean; timeout: number; cwd: string }> = [];
    const spawnSyncFn: HerdrSpawnSyncFn = (command, args, options) => {
      calls.push({ command, args, env: options.env, shell: options.shell, timeout: options.timeout, cwd: options.cwd });
      const target = join(teaHome, "extensions", "herdr-agent-state.ts");
      mkdirSync(join(teaHome, "extensions"), { recursive: true });
      writeFileSync(target, "// HERDR_INTEGRATION_ID=pi\n");
      return { status: 0, stdout: "ok\n", stderr: "" };
    };
    const res = installHerdrPiIntegration({
      teaHome,
      cwd,
      env: {
        PI_CODING_AGENT_DIR: join(cwd, "wrong-pi"),
        TEA_HOME: join(cwd, "wrong-tea"),
        HERDR_BIN_PATH: fakeBin,
        OPENAI_API_KEY: "dummy-value-for-scrub-test",
        PATH: process.env.PATH,
      },
      spawnSyncFn,
    });
    expect(res).toEqual({
      ok: true,
      path: join(teaHome, "extensions", "herdr-agent-state.ts"),
      command: fakeBin,
      args: ["integration", "install", "pi"],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["integration", "install", "pi"]);
    expect(calls[0]!.shell).toBe(false);
    expect(calls[0]!.timeout).toBe(15_000);
    expect(calls[0]!.cwd).toBe(cwd);
    expect(calls[0]!.env.PI_CODING_AGENT_DIR).toBe(teaHome);
    expect(calls[0]!.env.TEA_HOME).toBe(teaHome);
    expect(calls[0]!.env.OPENAI_API_KEY).toBeUndefined();
  });

  it("falls back to herdr on PATH when HERDR_BIN_PATH is unset", () => {
    const teaHome = join(makeTempDir("tea-install-home2-"), "h");
    const cwd = makeTempDir("tea-install-cwd2-");
    let seenCommand = "";
    const res = installHerdrPiIntegration({
      teaHome,
      cwd,
      env: { PATH: process.env.PATH },
      spawnSyncFn: (command, _args, _opts) => {
        seenCommand = command;
        mkdirSync(join(teaHome, "extensions"), { recursive: true });
        writeFileSync(join(teaHome, "extensions", "herdr-agent-state.ts"), "// HERDR_INTEGRATION_ID=pi\n");
        return { status: 0 };
      },
    });
    expect(res.ok).toBe(true);
    expect(seenCommand).toBe("herdr");
  });

  it("refuses symlinked target or extensions directory before spawning and leaves victims untouched", () => {
    const teaHome = makeTempDir("tea-symlink-home-");
    const outside = makeTempDir("tea-symlink-outside-");
    const victim = join(outside, "victim.ts");
    writeFileSync(victim, "untouched-content");

    mkdirSync(join(teaHome, "extensions"), { recursive: true });
    symlinkSync(victim, join(teaHome, "extensions", "herdr-agent-state.ts"));
    const spy = vi.fn();
    const r1 = installHerdrPiIntegration({ teaHome, cwd: teaHome, env: {}, spawnSyncFn: spy as unknown as HerdrSpawnSyncFn });
    expect(r1.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(readFileSync(victim, "utf8")).toBe("untouched-content");

    const teaHome2 = makeTempDir("tea-symlink-home2-");
    symlinkSync(outside, join(teaHome2, "extensions"));
    const r2 = installHerdrPiIntegration({ teaHome: teaHome2, cwd: teaHome2, env: {}, spawnSyncFn: spy as unknown as HerdrSpawnSyncFn });
    expect(r2.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(lstatSync(join(teaHome2, "extensions")).isSymbolicLink()).toBe(true);
  });

  it("fails closed on non-zero exit, spawn error, and exit-0-without-valid-marker file", () => {
    const baseHome = makeTempDir("tea-fail-home-");
    const rNonZero = installHerdrPiIntegration({
      teaHome: join(baseHome, "h1"),
      cwd: baseHome,
      env: {},
      spawnSyncFn: () => ({ status: 3, stderr: "official install failed detail\n" }),
    });
    expect(rNonZero.ok).toBe(false);
    if (!rNonZero.ok) expect(rNonZero.error).toContain("official install failed detail");

    const rEnoent = installHerdrPiIntegration({
      teaHome: join(baseHome, "h2"),
      cwd: baseHome,
      env: {},
      spawnSyncFn: () => ({ status: null, error: Object.assign(new Error("spawn herdr ENOENT"), { code: "ENOENT" }) }),
    });
    expect(rEnoent.ok).toBe(false);
    if (!rEnoent.ok) expect(rEnoent.error).toContain("ENOENT");

    const noFileHome = join(baseHome, "h3");
    const rNoFile = installHerdrPiIntegration({
      teaHome: noFileHome,
      cwd: baseHome,
      env: {},
      spawnSyncFn: () => ({ status: 0 }),
    });
    expect(rNoFile.ok).toBe(false);

    const badMarkerHome = join(baseHome, "h4");
    const rBadMarker = installHerdrPiIntegration({
      teaHome: badMarkerHome,
      cwd: baseHome,
      env: {},
      spawnSyncFn: () => {
        mkdirSync(join(badMarkerHome, "extensions"), { recursive: true });
        writeFileSync(join(badMarkerHome, "extensions", "herdr-agent-state.ts"), "// unrelated file\n");
        return { status: 0 };
      },
    });
    expect(rBadMarker.ok).toBe(false);

    const postSymlinkHome = join(baseHome, "h5");
    const outsideFile = join(baseHome, "outside-marker.ts");
    writeFileSync(outsideFile, "// HERDR_INTEGRATION_ID=pi\n");
    const rPostLink = installHerdrPiIntegration({
      teaHome: postSymlinkHome,
      cwd: baseHome,
      env: {},
      spawnSyncFn: () => {
        mkdirSync(join(postSymlinkHome, "extensions"), { recursive: true });
        symlinkSync(outsideFile, join(postSymlinkHome, "extensions", "herdr-agent-state.ts"));
        return { status: 0 };
      },
    });
    expect(rPostLink.ok).toBe(false);
  });

  it("redacts unterminated PEM blocks in stderr before collapsing newlines", () => {
    const beginLine = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const bodyLine1 = "ABCDEFGHabcdefgh123456";
    const bodyLine2 = "abcdefghABCDEFGH654321";
    const stderr = [beginLine, bodyLine1, bodyLine2, ""].join("\n");
    const res = installHerdrPiIntegration({
      teaHome: makeTempDir("tea-pem-home-"),
      cwd: makeTempDir("tea-pem-cwd-"),
      env: {},
      spawnSyncFn: () => ({ status: 1, stderr }),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).not.toContain(bodyLine1);
      expect(res.error).not.toContain(bodyLine2);
      expect(res.error.length).toBeLessThan(800);
    }
  });

  it("strips control characters and bounds length in spawn error message paths", () => {
    const longMsg = ["line1", "bad-token-text", "Z".repeat(600)].join("\u0007");
    const r = installHerdrPiIntegration({
      teaHome: makeTempDir("tea-spawn-err-home-"),
      cwd: makeTempDir("tea-spawn-err-cwd-"),
      env: {},
      spawnSyncFn: () => ({ status: null, error: new Error(longMsg) }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).not.toContain("\u0007");
      expect(r.error.length).toBeLessThan(800);
    }
  });

  it("redacts secrets from error summaries and bounds length", () => {
    const fakeSecret = ["sk", "ant", "api03", "Z".repeat(48)].join("-");
    const res = installHerdrPiIntegration({
      teaHome: makeTempDir("tea-err-clean-"),
      cwd: makeTempDir("tea-err-cwd-"),
      env: {},
      spawnSyncFn: () => ({ status: 1, stderr: `${fakeSecret}\n${"x".repeat(900)}` }),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).not.toContain(fakeSecret);
      expect(res.error.length).toBeLessThan(800);
    }
  });
});

describe("tea doctor --install-herdr CLI wiring", () => {
  it("runs real child spawn against a local fake herdr binary and forces temp teaHome", async () => {
    const { env, captureFile } = installFakeHerdrOnPath();
    const teaHome = join(makeTempDir("tea-real-spawn-home-"), "actual");
    const wrongPiDir = join(makeTempDir("tea-wrong-pi-"), "wrong");
    env.TEA_HOME = teaHome;
    env.PI_CODING_AGENT_DIR = wrongPiDir;
    const existingCwd = makeTempDir("tea-spawn-existing-cwd-");

    const io = captureIo();
    let code: number;
    try {
      code = await runDoctorCommand(["--install-herdr"], existingCwd, env);
    } finally {
      io.restore();
    }
    expect(code, io.err()).toBe(0);
    expect(io.out()).toContain("Installed Herdr Pi integration:");
    expect(io.out()).toContain(join(teaHome, "extensions", "herdr-agent-state.ts"));
    expect(existsSync(join(teaHome, "extensions", "herdr-agent-state.ts"))).toBe(true);
    expect(existsSync(join(wrongPiDir, "extensions", "herdr-agent-state.ts"))).toBe(false);
    const lines = readFileSync(captureFile, "utf8").trim().split("\n");
    expect(lines[0]).toBe("integration install pi");
    expect(lines[1]).toBe(teaHome);
  });

  it("routes through runCli and reports non-zero with clear errors on failure modes", async () => {
    const fake = installFakeHerdrOnPath("fail");
    const teaHome = makeTempDir("tea-cli-fail-home-");
    fake.env.TEA_HOME = teaHome;

    const ioFail = captureIo();
    let failCode: number;
    try {
      failCode = await runCli(["doctor", "--install-herdr"], { cwd: teaHome, env: fake.env });
    } finally {
      ioFail.restore();
    }
    expect(failCode).toBe(1);
    expect(ioFail.out()).not.toContain("Installed Herdr Pi integration:");
    expect(ioFail.err()).toContain("fake install failure");

    fake.env.FAKE_HERDR_MODE = "no-file";
    const ioNoFile = captureIo();
    let nfCode: number;
    try {
      nfCode = await runDoctorCommand(["--install-herdr"], teaHome, fake.env);
    } finally {
      ioNoFile.restore();
    }
    expect(nfCode).toBe(1);

    const emptyBin = makeTempDir("tea-empty-path-");
    const ioMissing = captureIo();
    let missingCode: number;
    try {
      missingCode = await runDoctorCommand(["--install-herdr"], teaHome, { ...fake.env, PATH: emptyBin, HERDR_BIN_PATH: "" });
    } finally {
      ioMissing.restore();
    }
    expect(missingCode).toBe(1);
    expect(ioMissing.err().toLowerCase()).toContain("herdr");
  });

  it("rejects --install-herdr with --json, documents the flag in --help, and leaves normal doctor report shape unchanged", async () => {
    const ioConflict = captureIo();
    let conflictCode: number;
    try {
      conflictCode = await runDoctorCommand(["--install-herdr", "--json"], process.cwd(), process.env);
    } finally {
      ioConflict.restore();
    }
    expect(conflictCode).toBe(1);
    expect(ioConflict.err()).toContain("--install-herdr");

    const ioHelp = captureIo();
    try {
      await runDoctorCommand(["--help"], process.cwd(), process.env);
    } finally {
      ioHelp.restore();
    }
    expect(ioHelp.out()).toContain("--install-herdr");
    expect(ioHelp.out()).toContain("--json");

    const teaHome = makeTempDir("tea-normal-doctor-home-");
    const ioJson = captureIo();
    try {
      await runDoctorCommand(["--json"], process.cwd(), { ...process.env, TEA_HOME: teaHome });
    } finally {
      ioJson.restore();
    }
    const report = JSON.parse(ioJson.out()) as Record<string, unknown>;
    expect(Object.keys(report).sort()).toEqual([
      "advisorModelChecks",
      "blockingIssues",
      "bundledExtensions",
      "bundledTools",
      "config",
      "gates",
      "guardrails",
      "mcp",
      "mounts",
      "node",
      "ok",
      "pi",
      "profile",
      "promptSuggestion",
      "routingModelChecks",
      "subagentModelChecks",
      "translateCheck",
      "trustLedger",
      "voiceCheck",
      "webCheck",
    ].sort());
  }, 20_000);
});
