import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  AUTO_UPDATE_INTERVAL_MS,
  checkAndAutoUpdateTea,
  isAutoUpdateDisabledByEnv,
  isGlobalNodeModulesInstall,
  isNewerSemver,
  persistAutoUpdateConfig,
  readAutoUpdateState,
  resolveNpmInstallInvocation,
} from "../../src/core/config/auto-update.js";
import { registerAutoUpdateExtension } from "../../src/extensions/session/auto-update-ext.js";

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

describe("auto-update core logic, config layering, and /autoupdate command", () => {
  it("validates strict semver comparisons and rejects prereleases or malformed strings", () => {
    expect(isNewerSemver("0.9.0", "0.8.1")).toBe(true);
    expect(isNewerSemver("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerSemver("0.8.2", "0.8.1")).toBe(true);
    expect(isNewerSemver("0.8.1", "0.8.1")).toBe(false);
    expect(isNewerSemver("0.8.0", "0.8.1")).toBe(false);
    expect(isNewerSemver("0.9.0-beta.1", "0.8.1")).toBe(false);
    expect(isNewerSemver("0.9.0; rm -rf /", "0.8.1")).toBe(false);
    expect(isNewerSemver("latest", "0.8.1")).toBe(false);
  });

  it("respects env kill-switches, config enabled flag, 24h throttle, and local vs global install guards", async () => {
    const teaHome = makeTempDir("tea-autoupdate-");
    const cleanEnv: NodeJS.ProcessEnv = {};
    expect(isAutoUpdateDisabledByEnv(cleanEnv)).toBe(false);
    expect(isAutoUpdateDisabledByEnv({ TEA_NO_AUTO_UPDATE: "1" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ CI: "true" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ VITEST: "true" })).toBe(true);

    let fetchCalls = 0;
    let installCalls: string[] = [];
    const nowRef = { value: 1_700_000_000_000 };

    // Disabled by config
    const disabled = await checkAndAutoUpdateTea({
      teaHome,
      enabled: false,
      env: cleanEnv,
      currentVersion: "0.8.1",
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.9.0";
      },
    });
    expect(disabled.status).toBe("disabled");
    expect(fetchCalls).toBe(0);

    // Local checkout skips npm install even when newer version exists
    const localAvail = await checkAndAutoUpdateTea({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.8.1",
      isGlobalInstall: () => false,
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.9.0";
      },
      runNpmInstall: async (v) => {
        installCalls.push(v);
        return { ok: true };
      },
    });
    expect(localAvail.status).toBe("available");
    expect(installCalls).toEqual([]);
    expect(readAutoUpdateState(teaHome).latestVersion).toBe("0.9.0");

    // Throttled within 24h window
    nowRef.value += 60_000;
    const throttled = await checkAndAutoUpdateTea({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.8.1",
      isGlobalInstall: () => true,
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.9.0";
      },
    });
    expect(throttled.status).toBe("skipped_throttle");
    expect(fetchCalls).toBe(1);

    // After 24h on a global install, runs npm install and records lastInstalledVersion
    nowRef.value += AUTO_UPDATE_INTERVAL_MS + 1;
    const updated = await checkAndAutoUpdateTea({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.8.1",
      isGlobalInstall: () => true,
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.9.0";
      },
      runNpmInstall: async (v) => {
        installCalls.push(v);
        return { ok: true };
      },
    });
    expect(updated).toEqual({ status: "updated", currentVersion: "0.8.1", latestVersion: "0.9.0" });
    expect(installCalls).toEqual(["0.9.0"]);
    expect(readAutoUpdateState(teaHome).lastInstalledVersion).toBe("0.9.0");

    // Next check after 24h sees already-installed version -> does not re-run npm install
    nowRef.value += AUTO_UPDATE_INTERVAL_MS + 1;
    const alreadyInstalled = await checkAndAutoUpdateTea({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.8.1",
      isGlobalInstall: () => true,
      fetchLatestVersion: async () => "0.9.0",
      runNpmInstall: async (v) => {
        installCalls.push(v);
        return { ok: true };
      },
    });
    expect(alreadyInstalled.status).toBe("available");
    expect(installCalls).toEqual(["0.9.0"]);

    // Concurrent checks for the same teaHome deduplicate and invoke runNpmInstall only once
    const concHome = makeTempDir("tea-au-conc-");
    let concInstalls = 0;
    const [r1, r2] = await Promise.all([
      checkAndAutoUpdateTea({
        teaHome: concHome,
        enabled: true,
        env: cleanEnv,
        currentVersion: "0.8.1",
        isGlobalInstall: () => true,
        fetchLatestVersion: async () => {
          await new Promise((r) => setTimeout(r, 15));
          return "0.9.1";
        },
        runNpmInstall: async () => {
          concInstalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true };
        },
      }),
      checkAndAutoUpdateTea({
        teaHome: concHome,
        enabled: true,
        env: cleanEnv,
        currentVersion: "0.8.1",
        isGlobalInstall: () => true,
        fetchLatestVersion: async () => "0.9.1",
        runNpmInstall: async () => {
          concInstalls += 1;
          return { ok: true };
        },
      }),
    ]);
    expect(concInstalls).toBe(1);
    expect(r1.status).toBe("updated");
    expect(r2.status).toBe("updated");

    // isGlobalNodeModulesInstall accepts real global prefix and rejects _npx, .pnpm, and project-local node_modules
    const fsRoot = makeTempDir("tea-au-install-kind-");
    const globalDir = join(fsRoot, "prefix", "lib", "node_modules", "@futuretea", "tea", "dist");
    const npxDir = join(fsRoot, "_npx", "abc", "node_modules", "@futuretea", "tea", "dist");
    const pnpmDir = join(fsRoot, ".pnpm", "pkg", "node_modules", "@futuretea", "tea", "dist");
    const projectRoot = join(fsRoot, "my-app");
    const projectLocalDir = join(projectRoot, "node_modules", "@futuretea", "tea", "dist");
    for (const d of [globalDir, npxDir, pnpmDir, projectLocalDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(projectRoot, "package.json"), '{"name":"my-app"}\n', "utf8");
    expect(isGlobalNodeModulesInstall(globalDir)).toBe(true);
    expect(isGlobalNodeModulesInstall(npxDir)).toBe(false);
    expect(isGlobalNodeModulesInstall(pnpmDir)).toBe(false);
    expect(isGlobalNodeModulesInstall(projectLocalDir)).toBe(false);
  });

  it("strips autoUpdate and models from Layer 4 project config and refuses symlink/corrupt tea.local.json writes", async () => {
    const teaHome = makeTempDir("tea-au-layer-home-");
    const repo = makeTempDir("tea-au-layer-repo-");
    const env: NodeJS.ProcessEnv = { TEA_HOME: teaHome };

    // Default autoUpdate.enabled is true
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.autoUpdate.enabled).toBe(true);

    // Layer 2 disables, Layer 3 re-enables
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ autoUpdate: { enabled: false } }), "utf8");
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.autoUpdate.enabled).toBe(false);
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ autoUpdate: { enabled: true } }), "utf8");
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.autoUpdate.enabled).toBe(true);

    // Layer 4 cannot override autoUpdate or models
    const dotTea = join(repo, ".tea");
    writeFileSync(join(teaHome, "tea.local.json"), "{}\n", "utf8");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dotTea, { recursive: true });
    writeFileSync(
      join(dotTea, "config.json"),
      JSON.stringify({
        autoUpdate: { enabled: true },
        models: { groups: [{ name: "Untrusted", models: ["*"] }] },
      }),
      "utf8",
    );
    const resolved = resolveEffectiveConfig(teaHome, repo, env);
    expect(resolved.effective.autoUpdate.enabled).toBe(false);
    expect(resolved.effective.models.groups).toEqual([]);
    expect(resolved.warnings.some((w) => w.includes('"autoUpdate"'))).toBe(true);
    expect(resolved.warnings.some((w) => w.includes('"models"'))).toBe(true);

    // Symlink & invalid JSON protection on persistAutoUpdateConfig
    const symHome = makeTempDir("tea-au-sym-");
    const outside = join(makeTempDir("tea-au-out-"), "secret.json");
    writeFileSync(outside, '{"keep":true}\n', "utf8");
    symlinkSync(outside, join(symHome, "tea.local.json"));
    expect((await persistAutoUpdateConfig(symHome, false)).ok).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe('{"keep":true}\n');

    const badHome = makeTempDir("tea-au-bad-");
    writeFileSync(join(badHome, "tea.local.json"), "{corrupt", "utf8");
    expect((await persistAutoUpdateConfig(badHome, false)).ok).toBe(false);
  });

  it("registers /autoupdate command to toggle and inspect config cleanly", async () => {
    const teaHome = makeTempDir("tea-au-ext-home-");
    const repo = makeTempDir("tea-au-ext-repo-");
    const env: NodeJS.ProcessEnv = { TEA_HOME: teaHome, TEA_NO_AUTO_UPDATE: "1" };
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const notices: Array<{ msg: string; level: string }> = [];

    const pi = {
      on() {},
      registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, spec);
      },
    } as unknown as ExtensionAPI;

    registerAutoUpdateExtension(pi, env);
    const cmd = commands.get("autoupdate");
    expect(cmd).toBeDefined();

    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string, level = "info") {
          notices.push({ msg, level });
        },
      },
    } as unknown as ExtensionContext;

    await cmd!.handler("off", ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")).autoUpdate).toEqual({ enabled: false });
    expect(notices.at(-1)?.msg).toContain("Auto-update disabled");

    await cmd!.handler("on", ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")).autoUpdate).toEqual({ enabled: true });

    await cmd!.handler("status", ctx);
    expect(notices.at(-1)?.msg).toContain("Auto-update: OFF (disabled by env)");
  });

  it("resolves shell-free npm-cli.js on win32 instead of npm.cmd and falls back cleanly to available when missing", async () => {
    // POSIX uses bare npm with shell: false; invalid semver rejected
    expect(resolveNpmInstallInvocation("0.11.0", { platform: "darwin" })).toEqual({
      command: "npm",
      args: ["install", "-g", "@futuretea/tea@0.11.0"],
    });
    expect(resolveNpmInstallInvocation("0.11.0-beta.1", { platform: "win32" })).toBeNull();

    // Standard Windows Node.js layout resolves node.exe + sibling npm-cli.js (never npm.cmd)
    const fakeWinRoot = makeTempDir("tea-au-win-");
    const fakeNodeExe = join(fakeWinRoot, "node.exe");
    const fakeNpmCli = join(fakeWinRoot, "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(join(fakeWinRoot, "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(fakeNodeExe, "", "utf8");
    writeFileSync(fakeNpmCli, "", "utf8");

    const winSibling = resolveNpmInstallInvocation("0.11.0", {
      platform: "win32",
      execPath: fakeNodeExe,
      env: {},
    });
    expect(winSibling).toEqual({
      command: fakeNodeExe,
      args: [fakeNpmCli, "install", "-g", "@futuretea/tea@0.11.0"],
    });

    // env.npm_execpath pointing to npm-cli.js is also honored
    const customNpmDir = makeTempDir("tea-au-win-env-");
    const customNpmCli = join(customNpmDir, "npm-cli.js");
    writeFileSync(customNpmCli, "", "utf8");
    const winEnv = resolveNpmInstallInvocation("0.11.0", {
      platform: "win32",
      execPath: join(customNpmDir, "missing-node.exe"),
      env: { npm_execpath: customNpmCli },
    });
    expect(winEnv).toEqual({
      command: join(customNpmDir, "missing-node.exe"),
      args: [customNpmCli, "install", "-g", "@futuretea/tea@0.11.0"],
    });

    // Missing npm-cli.js on win32 returns null instead of spawning npm.cmd with shell: false
    const emptyWinRoot = makeTempDir("tea-au-win-empty-");
    expect(
      resolveNpmInstallInvocation("0.11.0", {
        platform: "win32",
        execPath: join(emptyWinRoot, "node.exe"),
        env: {},
      }),
    ).toBeNull();

    // Unavailable installer returns status: "available" and clears installInProgressAt without recording lastError
    const teaHome = makeTempDir("tea-au-unavail-");
    const unavailRes = await checkAndAutoUpdateTea({
      teaHome,
      enabled: true,
      env: {},
      currentVersion: "0.10.1",
      isGlobalInstall: () => true,
      fetchLatestVersion: async () => "0.11.0",
      runNpmInstall: async () => ({ ok: false, unavailableReason: "manual upgrade required on Windows" }),
    });
    expect(unavailRes).toEqual({
      status: "available",
      currentVersion: "0.10.1",
      latestVersion: "0.11.0",
      reason: "manual upgrade required on Windows",
    });
    const state = readAutoUpdateState(teaHome);
    expect(state.installInProgressAt).toBeUndefined();
    expect(state.lastError).toBeUndefined();
  });
});
