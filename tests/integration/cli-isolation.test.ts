import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DefaultResourceLoader, type RpcResponse, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPiChildEnv,
  formatTeaResumeCommand,
  resolveBundledGoalExtensionEntry,
  resolveBuiltinExtensionEntries,
  shouldInjectBuiltinExtension,
} from "../../src/cli/pi-runner.js";
import { isTeaMcpBridgeCapable } from "../../src/core/config/mcp/session-key.js";

const CLI_ENTRY = resolve("dist/cli/main.js");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("tea CLI isolation, Pi 1.12.0 passthrough, init, doctor, and trust", () => {
  it("correctly decides when to inject -e vs passthrough Pi built-in management subcommands (Seam #1)", () => {
    expect(shouldInjectBuiltinExtension([])).toBe(true);
    expect(shouldInjectBuiltinExtension(["--version"])).toBe(true);
    expect(shouldInjectBuiltinExtension(["-p", "hello"])).toBe(true);
    expect(shouldInjectBuiltinExtension(["auth", "--help"])).toBe(false);
    expect(shouldInjectBuiltinExtension(["--agent-dir", "/tmp/x", "auth", "login"])).toBe(false);
    expect(shouldInjectBuiltinExtension(["--agent-dir=/tmp/x", "config"])).toBe(false);
    expect(shouldInjectBuiltinExtension(["mcp", "list"])).toBe(false);
    expect(shouldInjectBuiltinExtension(["update", "--help"])).toBe(false);
    expect(shouldInjectBuiltinExtension(["--agent-dir", "/tmp/x", "update"])).toBe(false);
    expect(shouldInjectBuiltinExtension(["install", "npm:foo"])).toBe(false);
  });

  it.each([
    { scenario: "default", owner: resolve("dist/extensions/index.js") },
    { scenario: "disabled", owner: "builtin:mcp" },
    { scenario: "missing bridge", owner: "builtin:mcp" },
    { scenario: "second probe would fail", owner: resolve("dist/extensions/index.js") },
    { scenario: "relative TEA_CONFIG", owner: "builtin:mcp" },
    { scenario: "symlinked cwd", owner: "builtin:mcp" },
    { scenario: "flag-like agent dir", owner: resolve("dist/extensions/index.js") },
  ])("starts bundled Pi with one /mcp command and no replacement warning ($scenario)", ({ scenario, owner }) => {
    const home = makeTempDir("tea-cli-mcp-");
    const teaHome = join(home, ".tea");
    const env: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, TEA_HOME: teaHome, PATH: process.env.PATH, TEA_NO_AUTO_UPDATE: "1",
    };
    const rpc = ["--offline", "--no-session", "--mode", "rpc"];
    let args = [CLI_ENTRY, ...rpc];
    const disabled = JSON.stringify({ bundledExtensions: { teaMcp: false } });
    if (scenario === "disabled") {
      mkdirSync(teaHome);
      writeFileSync(join(teaHome, "tea.local.json"), disabled);
    } else if (scenario === "missing bridge") {
      env.TEA_MCP_BIN = join(home, "missing-tea-mcp");
    } else if (scenario === "second probe would fail") {
      env.TEA_MCP_BIN = join(home, "tea-mcp");
      writeFileSync(env.TEA_MCP_BIN, "#!/bin/sh\nmkdir probed\n", { mode: 0o755 });
    } else if (scenario === "flag-like agent dir") {
      args = [CLI_ENTRY, "--agent-dir", "-v", ...rpc];
    } else if (scenario === "relative TEA_CONFIG" || scenario === "symlinked cwd") {
      const target = join(home, "target");
      const physical = join(home, "physical", "repo");
      if (scenario === "symlinked cwd") {
        mkdirSync(physical, { recursive: true });
        symlinkSync(physical, target, "dir");
        env.TEA_CONFIG = "../profile.json";
      } else {
        mkdirSync(target);
        env.TEA_CONFIG = "profile.json";
      }
      writeFileSync(resolve(realpathSync(target), env.TEA_CONFIG), disabled);
      const script = `import { runCli } from ${JSON.stringify(pathToFileURL(CLI_ENTRY).href)};
        process.exitCode = await runCli(${JSON.stringify(rpc)}, { cwd: "target" });`;
      args = ["--input-type=module", "-e", script];
    }
    const result = spawnSync(process.execPath, args, {
      cwd: home,
      env,
      input: '{"type":"get_commands"}\n',
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.status, result.stderr).toBe(0);
    if (scenario === "second probe would fail") expect(existsSync(join(home, "probed"))).toBe(true);
    const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as RpcResponse);
    const mcpPaths = responses.flatMap((r) => r.command === "get_commands" && r.success
      ? r.data.commands.filter((cmd) => cmd.name === "mcp").map((cmd) => cmd.sourceInfo.path)
      : []);
    expect(mcpPaths).toEqual([owner]);
    expect(result.stderr).not.toContain("builtin:mcp");
  });

  it("probes a bare MCP executable in the current launch PATH", () => {
    const home = makeTempDir("tea-cli-mcp-path-");
    const empty = makeTempDir("tea-cli-empty-");
    const bin = "test-mcp-probe";
    writeFileSync(join(home, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(isTeaMcpBridgeCapable({ TEA_MCP_BIN: bin, PATH: home })).toBe(true);
    expect(isTeaMcpBridgeCapable({ TEA_MCP_BIN: bin, PATH: empty })).toBe(false);
  });

  it("suppresses Pi self-update prompt by default only for bundled Pi and honors explicit overrides", () => {
    const bundledDefault = buildPiChildEnv("/tmp/tea-home", "bundled", { PATH: "/usr/bin" });
    expect(bundledDefault.PI_CODING_AGENT_DIR).toBe("/tmp/tea-home");
    expect(bundledDefault.TEA_HOME).toBe("/tmp/tea-home");
    expect(bundledDefault.PI_SKIP_VERSION_CHECK).toBe("1");

    const bundledOptIn = buildPiChildEnv("/tmp/tea-home", "bundled", {
      PATH: "/usr/bin",
      PI_SKIP_VERSION_CHECK: "",
    });
    expect(bundledOptIn.PI_SKIP_VERSION_CHECK).toBe("");

    const externalOverride = buildPiChildEnv("/tmp/tea-home", "TEA_PI_BIN", { PATH: "/usr/bin" });
    expect(externalOverride.PI_SKIP_VERSION_CHECK).toBeUndefined();
  });

  it("isolates TEA_HOME from ~/.pi/agent, prints Tea and Pi versions on --version/-v, and passes through auth --help to Pi 1.12.0 (S1, I2)", () => {
    const fakeHome = makeTempDir("tea-cli-home-");
    const teaHome = join(fakeHome, "isolated-tea-profile");
    const legacyPiDir = join(fakeHome, ".pi", "agent");
    mkdirSync(legacyPiDir, { recursive: true });
    writeFileSync(join(legacyPiDir, "auth.json"), JSON.stringify({ provider: "legacy-only-do-not-read" }), "utf8");

    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome };
    const teaVersion = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version;

    const verRes = spawnSync(process.execPath, [CLI_ENTRY, "--version"], { env, encoding: "utf8", timeout: 15_000 });
    expect(verRes.status).toBe(0);
    expect(verRes.stdout.trim()).toBe(`tea ${teaVersion} (pi 1.12.0)`);
    expect(existsSync(teaHome)).toBe(false);

    const shortVerRes = spawnSync(process.execPath, [CLI_ENTRY, "-v"], { env, encoding: "utf8", timeout: 15_000 });
    expect(shortVerRes.status).toBe(0);
    expect(shortVerRes.stdout.trim()).toBe(`tea ${teaVersion} (pi 1.12.0)`);

    const customPiBin = join(fakeHome, "fake-pi.mjs");
    writeFileSync(customPiBin, "#!/usr/bin/env node\nconsole.log('9.9.9-custom');\n", "utf8");
    chmodSync(customPiBin, 0o755);
    const customVerRes = spawnSync(process.execPath, [CLI_ENTRY, "--version"], {
      env: { ...env, TEA_PI_BIN: customPiBin },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(customVerRes.status).toBe(0);
    expect(customVerRes.stdout.trim()).toBe(`tea ${teaVersion} (pi 9.9.9-custom)`);

    const brokenPiVerRes = spawnSync(process.execPath, [CLI_ENTRY, "--version"], {
      env: { ...env, TEA_PI_BIN: join(fakeHome, "missing-pi") },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(brokenPiVerRes.status).toBe(0);
    expect(brokenPiVerRes.stdout.trim()).toBe(`tea ${teaVersion} (pi unknown)`);

    const updateHelpRes = spawnSync(process.execPath, [CLI_ENTRY, "update", "--help"], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(updateHelpRes.status).toBe(0);
    expect(updateHelpRes.stdout).toContain("Usage: tea update");

    const mainHelpRes = spawnSync(process.execPath, [CLI_ENTRY, "--help"], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(mainHelpRes.status).toBe(0);
    expect(mainHelpRes.stdout).toContain("/html <file>");
    expect(mainHelpRes.stdout).toContain("TEA_HTML_VIEW_CHROME_BIN");

    // Prototype property names (e.g. hasOwnProperty) must pass through to Pi, never crash CLI dispatch
    const protoEchoPi = join(fakeHome, "proto-echo-pi.mjs");
    writeFileSync(protoEchoPi, "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");
    chmodSync(protoEchoPi, 0o755);
    const protoRes = spawnSync(process.execPath, [CLI_ENTRY, "hasOwnProperty"], {
      env: { ...env, TEA_PI_BIN: protoEchoPi },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(protoRes.status).toBe(0);
    expect(protoRes.stdout).toContain("hasOwnProperty");

    const authHelpRes = spawnSync(process.execPath, [CLI_ENTRY, "auth", "--help"], { env, encoding: "utf8", timeout: 15_000 });
    expect(authHelpRes.status).toBe(0);
    expect(`${authHelpRes.stdout}\n${authHelpRes.stderr}`).toMatch(/auth/i);

    const doctorRes = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--json"], { env, encoding: "utf8", timeout: 15_000 });
    expect(doctorRes.status).toBe(0);
    const report = JSON.parse(doctorRes.stdout) as {
      ok: boolean;
      pi: { version: string };
      profile: { teaHome: string; authConfigured: boolean };
    };
    expect(report.ok).toBe(true);
    expect(report.pi.version).toMatch(/1\.12\.0/);
    expect(report.profile.teaHome).toBe(teaHome);
    expect(report.profile.authConfigured).toBe(false);
    expect(existsSync(join(teaHome, "auth.json"))).toBe(false);

    const legacyPiBin = join(fakeHome, "legacy-pi.mjs");
    writeFileSync(legacyPiBin, "#!/usr/bin/env node\nconsole.log('1.9.1');\n", "utf8");
    chmodSync(legacyPiBin, 0o755);
    const legacyDoctorRes = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--json"], {
      env: { ...env, TEA_PI_BIN: legacyPiBin },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(legacyDoctorRes.status).toBe(1);
    const legacyReport = JSON.parse(legacyDoctorRes.stdout) as { ok: boolean; pi: { version: string; ok: boolean } };
    expect(legacyReport.ok).toBe(false);
    expect(legacyReport.pi.ok).toBe(false);
    expect(legacyReport.pi.version).toBe("1.9.1");
  });

  it("refuses silent auth import on non-interactive tea init and copies with 0600 on --import-pi-auth (S2, I2)", () => {
    const fakeHome = makeTempDir("tea-init-home-");
    const teaHome = join(fakeHome, "tea-profile");
    const legacyPiDir = join(fakeHome, ".pi", "agent");
    const legacyAuthPath = join(legacyPiDir, "auth.json");
    mkdirSync(legacyPiDir, { recursive: true });
    const legacyContent = JSON.stringify({ synthetic: "explicit-import-test" });
    writeFileSync(legacyAuthPath, legacyContent, "utf8");

    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome };

    // 1. Non-interactive init must NOT import legacy auth
    const initNoImport = spawnSync(process.execPath, [CLI_ENTRY, "init"], { env, encoding: "utf8", timeout: 10_000 });
    expect(initNoImport.status).toBe(0);
    expect(initNoImport.stdout).toContain("--import-pi-auth");
    expect(existsSync(join(teaHome, "auth.json"))).toBe(false);

    // 2. Explicit --import-pi-auth copies with 0600 and leaves legacy file untouched
    const initImport = spawnSync(process.execPath, [CLI_ENTRY, "init", "--import-pi-auth"], {
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(initImport.status).toBe(0);
    const importedPath = join(teaHome, "auth.json");
    expect(existsSync(importedPath)).toBe(true);
    expect(readFileSync(importedPath, "utf8")).toBe(legacyContent);
    expect(statSync(importedPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(legacyAuthPath, "utf8")).toBe(legacyContent);
  });

  it("supports TEA_PI_BIN override and tea trust approve/list/revoke CLI (S8, Seam #1)", () => {
    const fakeHome = makeTempDir("tea-bin-home-");
    const teaHome = join(fakeHome, "tea-profile");
    const repo = makeTempDir("tea-bin-repo-");

    // Fake Pi bin that echoes PI_CODING_AGENT_DIR and argv
    const fakePi = join(fakeHome, "fake-pi.mjs");
    writeFileSync(
      fakePi,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ agentDir: process.env.PI_CODING_AGENT_DIR, argv: process.argv.slice(2) }));\n`,
      "utf8",
    );
    chmodSync(fakePi, 0o755);

    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome, TEA_PI_BIN: fakePi };

    // Session args get -e <tea-ext> (includes built-in /plan & /btw) and -e <@narumitw/pi-goal>
    const sessionRun = spawnSync(process.execPath, [CLI_ENTRY, "-p", "hi"], { cwd: repo, env, encoding: "utf8" });
    expect(sessionRun.status).toBe(0);
    const sessionOut = JSON.parse(sessionRun.stdout) as { agentDir: string; argv: string[] };
    expect(sessionOut.agentDir).toBe(teaHome);
    expect(sessionOut.argv[0]).toBe("-e");
    expect(sessionOut.argv[1]).toMatch(/dist\/extensions\/index\.js$/);
    expect(sessionOut.argv[2]).toBe("-e");
    expect(sessionOut.argv[3]).toMatch(/@narumitw\/pi-goal\/dist\/index\.ts$/);
    expect(sessionOut.argv[4]).toBe("--theme");
    expect(sessionOut.argv[5]).toMatch(/themes$/);
    expect(sessionOut.argv.slice(6)).toEqual(["-p", "hi"]);

    // Explicit --no-themes skips bundled --theme injection
    const noThemesRun = spawnSync(process.execPath, [CLI_ENTRY, "--no-themes", "-p", "hi"], { cwd: repo, env, encoding: "utf8" });
    expect(noThemesRun.status).toBe(0);
    const noThemesOut = JSON.parse(noThemesRun.stdout) as { argv: string[] };
    expect(noThemesOut.argv).not.toContain("--theme");

    // Built-in subcommand skips -e
    const authRun = spawnSync(process.execPath, [CLI_ENTRY, "auth", "status"], { cwd: repo, env, encoding: "utf8" });
    expect(authRun.status).toBe(0);
    const authOut = JSON.parse(authRun.stdout) as { agentDir: string; argv: string[] };
    expect(authOut.agentDir).toBe(teaHome);
    expect(authOut.argv).toEqual(["auth", "status"]);

    // tea trust list (pending) -> approve -> list (trusted) -> revoke for repo-scoped project gate
    const gateScript = join(repo, "sample-gate.mjs");
    writeFileSync(gateScript, `process.exit(0);\n`, "utf8");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        gates: [{ id: "sample-gate", command: [process.execPath, "./sample-gate.mjs"], triggers: ["pre_commit"], onMissing: "block" }],
      }),
      "utf8",
    );

    const pendingRes = spawnSync(process.execPath, [CLI_ENTRY, "trust", "list"], { cwd: repo, env, encoding: "utf8" });
    expect(pendingRes.status).toBe(0);
    expect(pendingRes.stdout).toContain("[pending] untrusted");
    expect(pendingRes.stdout).toContain("sample-gate");

    const approveRes = spawnSync(process.execPath, [CLI_ENTRY, "trust", "approve"], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
    expect(approveRes.status).toBe(0);
    expect(approveRes.stdout).toContain("Approved project:");

    const listRes = spawnSync(process.execPath, [CLI_ENTRY, "trust", "list"], { cwd: repo, env, encoding: "utf8" });
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain(`[trusted] ${realpathSync(repo)}`);
    expect(listRes.stdout).not.toContain("[pending]");

    const revokeRes = spawnSync(process.execPath, [CLI_ENTRY, "trust", "revoke"], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
    expect(revokeRes.status).toBe(0);
    expect(revokeRes.stdout).toContain("Revoked project trust");

    const helpRes = spawnSync(process.execPath, [CLI_ENTRY, "--help"], { cwd: repo, env, encoding: "utf8" });
    expect(helpRes.status).toBe(0);
    for (const cmd of [
      "/route [status|pin <primary|economy|auto>|explain]",
      "/advisor",
      "/web [status|on|off|auto|provider <auto|deepseek|kimi|glm>]",
      "/todo",
      "/ref",
      "/novel [<path> | list]",
      "/snake",
      "/suggestions [on|manual|off|status|model]",
      "TEA_PROMPT_SUGGESTIONS",
    ]) {
      expect(helpRes.stdout).toContain(cmd);
    }

    const extraArgRes = spawnSync(process.execPath, [CLI_ENTRY, "trust", "approve", repo, "extra"], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
    expect(extraArgRes.status).toBe(1);
    expect(extraArgRes.stderr).toContain("Usage: tea trust");
  });

  it("loads Tea built-in (including native /plan & /btw) and @narumitw/pi-goal extensions cleanly together in Pi 1.12.0 without errors", async () => {
    const goalEntry = resolveBundledGoalExtensionEntry();
    expect(goalEntry).toBeDefined();
    expect(goalEntry).toMatch(/@narumitw\/pi-goal\/dist\/index\.ts$/);

    const teaHome = makeTempDir("tea-bundled-load-home-");
    const repo = makeTempDir("tea-bundled-load-repo-");
    const settingsManager = SettingsManager.inMemory(
      { packages: [], extensions: [], skills: [], prompts: [], themes: [] },
      { projectTrusted: false },
    );
    const loader = new DefaultResourceLoader({
      cwd: repo,
      agentDir: teaHome,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: resolveBuiltinExtensionEntries().map((p) =>
        p.endsWith("src/extensions/index.js") ? resolve("dist/extensions/index.js") : p,
      ),
    });
    await loader.reload();

    const loaded = loader.getExtensions();
    expect(loaded.errors).toEqual([]);
    const commandNames = new Set(loaded.extensions.flatMap((ext) => [...ext.commands.keys()]));
    expect(commandNames.has("btw")).toBe(true);
    expect(commandNames.has("btw:ask")).toBe(false);
    expect(commandNames.has("btw:tangent")).toBe(false);
    expect(commandNames.has("side")).toBe(false);
    expect(commandNames.has("subagent-model")).toBe(false);
    expect(commandNames.has("subagent-effort")).toBe(false);
    expect(commandNames.has("plan")).toBe(true);
    expect(commandNames.has("goal")).toBe(true);
    expect(commandNames.has("clear")).toBe(true);
    expect(commandNames.has("effort")).toBe(true);
    expect(commandNames.has("readonly")).toBe(true);
    expect(commandNames.has("gate")).toBe(true);
    expect(commandNames.has("git-allow")).toBe(true);
    expect(commandNames.has("agents")).toBe(true);
    expect(commandNames.has("subagent")).toBe(false);
    expect(commandNames.has("autoupdate")).toBe(true);
    expect(commandNames.has("footer")).toBe(true);

    // Reload a second time to verify idempotent reload with zero errors
    await loader.reload();
    const reloaded = loader.getExtensions();
    expect(reloaded.errors).toEqual([]);
    const reloadedCommands = new Set(reloaded.extensions.flatMap((ext) => [...ext.commands.keys()]));
    expect(reloadedCommands.has("btw")).toBe(true);
    expect(reloadedCommands.has("btw:ask")).toBe(false);
    expect(reloadedCommands.has("plan")).toBe(true);
    expect(reloadedCommands.has("goal")).toBe(true);
    expect(reloadedCommands.has("clear")).toBe(true);
    expect(reloadedCommands.has("refresh")).toBe(true);
    expect(reloadedCommands.has("readonly")).toBe(true);
    expect(reloadedCommands.has("agents")).toBe(true);
    expect(reloadedCommands.has("subagent")).toBe(false);
    expect(reloadedCommands.has("autoupdate")).toBe(true);
    expect(reloadedCommands.has("effort")).toBe(true);
    expect(reloadedCommands.has("tools")).toBe(true);
    expect(reloadedCommands.has("footer")).toBe(true);
  });

  it("provides zero-side-effect --help, rejects unknown flags, handles empty {} auth.json, and renders plain tea doctor + exit 1 on corrupt trust", () => {
    const fakeHome = makeTempDir("tea-help-home-");
    const untouchedTeaHome = join(fakeHome, "never-created-tea-home");
    const envUntouched = { ...process.env, HOME: fakeHome, TEA_HOME: untouchedTeaHome };

    // 1. All --help invocations exit 0 to stdout with zero filesystem writes
    for (const argv of [["--help"], ["init", "--help"], ["doctor", "--help"], ["trust", "--help"], ["trust", "approve", "--help"]]) {
      const res = spawnSync(process.execPath, [CLI_ENTRY, ...argv], { env: envUntouched, encoding: "utf8", timeout: 10_000 });
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/Usage:/);
      expect(existsSync(untouchedTeaHome)).toBe(false);
    }

    // Unknown flags on init/doctor exit 1 without mutating disk
    const badInit = spawnSync(process.execPath, [CLI_ENTRY, "init", "--import-auth"], { env: envUntouched, encoding: "utf8" });
    expect(badInit.status).toBe(1);
    expect(badInit.stderr).toContain("Unknown option");
    expect(existsSync(untouchedTeaHome)).toBe(false);

    const badDoctor = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--bad-flag"], { env: envUntouched, encoding: "utf8" });
    expect(badDoctor.status).toBe(1);
    expect(badDoctor.stderr).toContain("Unknown option");

    // 2. tea init prints executable login hint and rejects --import-pi-auth when legacy auth is absent
    const teaHome = join(fakeHome, "active-tea-home");
    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome };
    const initFresh = spawnSync(process.execPath, [CLI_ENTRY, "init"], { env, encoding: "utf8" });
    expect(initFresh.status).toBe(0);
    expect(initFresh.stdout).toContain("tea auth login <provider>");
    expect(initFresh.stdout).toContain("/login");

    const missingImport = spawnSync(process.execPath, [CLI_ENTRY, "init", "--import-pi-auth"], { env, encoding: "utf8" });
    expect(missingImport.status).toBe(1);
    expect(missingImport.stderr).toContain("file not found");

    // 3. Empty {} auth.json (created by failed `pi auth login`) is treated as missing by doctor and overwritable by --import-pi-auth
    writeFileSync(join(teaHome, "auth.json"), "{}", "utf8");
    const plainDoctor = spawnSync(process.execPath, [CLI_ENTRY, "doctor"], { env, encoding: "utf8", timeout: 15_000 });
    expect(plainDoctor.status).toBe(0);
    expect(plainDoctor.stdout).toContain("tea doctor (OK)");
    expect(plainDoctor.stdout).toContain("auth=missing");
    expect(plainDoctor.stdout).toContain("Config sources:");
    expect(plainDoctor.stdout).toContain("Guardrails: readonly=off");
    expect(plainDoctor.stdout).toContain("> next:");

    const legacyPiDir = join(fakeHome, ".pi", "agent");
    mkdirSync(legacyPiDir, { recursive: true });
    writeFileSync(join(legacyPiDir, "auth.json"), JSON.stringify({ demoProvider: { type: "api_key", key: "ok" } }), "utf8");
    const importOverEmpty = spawnSync(process.execPath, [CLI_ENTRY, "init", "--import-pi-auth"], { env, encoding: "utf8" });
    expect(importOverEmpty.status).toBe(0);
    expect(importOverEmpty.stdout).toContain("Imported auth.json");

    // 4. Corrupt trust.json causes plain tea doctor and --json to exit 1 with CORRUPT (fail-closed)
    writeFileSync(join(teaHome, "trust.json"), "{corrupt-json", "utf8");
    const corruptText = spawnSync(process.execPath, [CLI_ENTRY, "doctor"], { env, encoding: "utf8", timeout: 15_000 });
    expect(corruptText.status).toBe(1);
    expect(corruptText.stdout).toContain("ISSUES DETECTED");
    expect(corruptText.stdout).toContain("CORRUPT (fail-closed)");

    const corruptJson = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--json"], { env, encoding: "utf8", timeout: 15_000 });
    expect(corruptJson.status).toBe(1);
    expect((JSON.parse(corruptJson.stdout) as { ok: boolean }).ok).toBe(false);
  });

  it("formats copyable tea --session resume commands for default and custom TEA_HOME/session-dir", () => {
    expect(
      formatTeaResumeCommand(
        { sessionTarget: "01a26a13-7e26-7795-9f4e-f95c308100b5" },
        { teaHome: "/tmp/home/.tea", defaultTeaHome: "/tmp/home/.tea" },
      ),
    ).toBe("tea --session 01a26a13-7e26-7795-9f4e-f95c308100b5");

    expect(
      formatTeaResumeCommand(
        { sessionTarget: "01a26a13-7e26-7795-9f4e-f95c308100b5", customSessionDir: "/tmp/my sessions" },
        { teaHome: "/tmp/custom tea", defaultTeaHome: "/tmp/home/.tea" },
      ),
    ).toBe("TEA_HOME='/tmp/custom tea' tea --session-dir '/tmp/my sessions' --session 01a26a13-7e26-7795-9f4e-f95c308100b5");
  });

  it("auto-prefers ~/.agents by default on tea init / doctor and cleans stale settings.json exclusions", () => {
    const fakeHome = makeTempDir("tea-init-ua-home-");
    const teaHome = join(fakeHome, ".tea");
    const userAgentsDir = join(fakeHome, ".agents");
    mkdirSync(join(userAgentsDir, "agents"), { recursive: true });
    mkdirSync(join(userAgentsDir, "skills", "my-skill"), { recursive: true });
    writeFileSync(join(userAgentsDir, "AGENTS.md"), "# User Rules\n", "utf8");
    writeFileSync(join(userAgentsDir, "agents", "coding.md"), "---\nname: coding\ndescription: Coder\n---\nCode.\n", "utf8");
    writeFileSync(join(userAgentsDir, "skills", "my-skill", "SKILL.md"), "---\nname: my-skill\ndescription: Skill\n---\nBody.\n", "utf8");
    mkdirSync(teaHome, { recursive: true });
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({ skills: ["!**/.agents/skills/**"] }), "utf8");

    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome };
    const initRes = spawnSync(process.execPath, [CLI_ENTRY, "init"], { env, encoding: "utf8" });
    expect(initRes.status).toBe(0);
    const syncedSettings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as { skills?: string[] };
    expect(syncedSettings.skills).toBeUndefined();

    const docRes = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--json"], { env, encoding: "utf8", timeout: 15_000 });
    expect(docRes.status).toBe(0);
    const doc = JSON.parse(docRes.stdout) as {
      ok: boolean;
      bundledExtensions: { teaStack: boolean; teaMcp: boolean; teaGuard: boolean };
      mounts: { rulesCount: number; agents: Array<{ name: string; capability: string }> };
    };
    expect(doc.ok).toBe(true);
    expect(doc.bundledExtensions.teaStack).toBe(false);
    expect(doc.bundledExtensions.teaMcp).toBe(true);
    expect(doc.bundledExtensions.teaGuard).toBe(true);
    expect(doc.mounts.rulesCount).toBe(1);
    expect(doc.mounts.agents).toEqual([expect.objectContaining({ name: "coding", capability: "write" })]);
  });
});
