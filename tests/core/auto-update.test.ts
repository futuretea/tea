import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { runUpdateCommand } from "../../src/cli/update.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  AUTO_UPDATE_ERROR_RETRY_MS,
  AUTO_UPDATE_INTERVAL_MS,
  checkForTeaUpdate,
  detectTeaInstallKind,
  formatManualUpdateHint,
  isAutoUpdateDisabledByEnv,
  isNewerSemver,
  persistAutoUpdateConfig,
  readAutoUpdateState,
  resolveRegistryLatestUrl,
  resolveTeaUpdateInvocation,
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

describe("update check core logic, install-kind detection, config layering, /autoupdate, and tea update", () => {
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

  it("respects env kill-switches, 24h success throttle, 1h error retry backoff, and in-process dedupe", async () => {
    const teaHome = makeTempDir("tea-autoupdate-");
    const cleanEnv: NodeJS.ProcessEnv = {};
    expect(isAutoUpdateDisabledByEnv(cleanEnv)).toBe(false);
    expect(isAutoUpdateDisabledByEnv({ TEA_NO_AUTO_UPDATE: "1" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ CI: "true" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ VITEST: "true" })).toBe(true);

    let fetchCalls = 0;
    const nowRef = { value: 1_700_000_000_000 };

    // Disabled by config
    const disabled = await checkForTeaUpdate({
      teaHome,
      enabled: false,
      env: cleanEnv,
      currentVersion: "0.13.0",
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.14.0";
      },
    });
    expect(disabled.status).toBe("disabled");
    expect(fetchCalls).toBe(0);

    // Transient fetch error records lastErrorAt (1h backoff) without clobbering lastCheckedAt
    const errRes = await checkForTeaUpdate({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.13.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        throw new Error("network timeout");
      },
    });
    expect(errRes).toEqual({ status: "error", currentVersion: "0.13.0", error: "network timeout" });
    expect(readAutoUpdateState(teaHome).lastCheckedAt).toBeUndefined();
    expect(readAutoUpdateState(teaHome).lastErrorAt).toBe(nowRef.value);

    // Within 1h error retry window -> throttled
    nowRef.value += 10 * 60_000;
    const errThrottled = await checkForTeaUpdate({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.13.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.14.0";
      },
    });
    expect(errThrottled.status).toBe("skipped_throttle");
    expect(fetchCalls).toBe(1);

    // After 1h error backoff -> retries and succeeds, clearing lastError/lastErrorAt
    nowRef.value += AUTO_UPDATE_ERROR_RETRY_MS + 1;
    const avail = await checkForTeaUpdate({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.13.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.14.0";
      },
    });
    expect(avail).toEqual({
      status: "update_available",
      currentVersion: "0.13.0",
      latestVersion: "0.14.0",
      installKind: "npm-global",
      manualCommand: "npm install -g @futuretea/tea@0.14.0",
    });
    expect(fetchCalls).toBe(2);
    const savedState = readAutoUpdateState(teaHome);
    expect(savedState.latestVersion).toBe("0.14.0");
    expect(savedState.lastError).toBeUndefined();
    expect(savedState.lastErrorAt).toBeUndefined();

    // Within 24h success window -> throttled, still carries cached latestVersion
    nowRef.value += 60_000;
    const throttled = await checkForTeaUpdate({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.13.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.14.0";
      },
    });
    expect(throttled).toEqual({ status: "skipped_throttle", currentVersion: "0.13.0", latestVersion: "0.14.0" });
    expect(fetchCalls).toBe(2);

    // After 24h when already on latest -> up_to_date
    nowRef.value += AUTO_UPDATE_INTERVAL_MS + 1;
    const upToDate = await checkForTeaUpdate({
      teaHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.14.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => {
        fetchCalls += 1;
        return "0.14.0";
      },
    });
    expect(upToDate).toEqual({ status: "up_to_date", currentVersion: "0.14.0", latestVersion: "0.14.0" });
    expect(fetchCalls).toBe(3);

    // Concurrent checks for the same teaHome deduplicate fetch calls
    const concHome = makeTempDir("tea-au-conc-");
    let concFetches = 0;
    const [r1, r2] = await Promise.all([
      checkForTeaUpdate({
        teaHome: concHome,
        enabled: true,
        env: cleanEnv,
        currentVersion: "0.13.0",
        installKind: "pnpm-global",
        fetchLatestVersion: async () => {
          concFetches += 1;
          await new Promise((r) => setTimeout(r, 15));
          return "0.14.1";
        },
      }),
      checkForTeaUpdate({
        teaHome: concHome,
        enabled: true,
        env: cleanEnv,
        currentVersion: "0.13.0",
        installKind: "pnpm-global",
        fetchLatestVersion: async () => {
          concFetches += 1;
          return "0.14.1";
        },
      }),
    ]);
    expect(concFetches).toBe(1);
    expect(r1.status).toBe("update_available");
    expect(r2.status).toBe("update_available");

    // Symlink refusal on update-state.json protects outside target from writes
    const symStateHome = makeTempDir("tea-au-state-sym-");
    const stateOutside = join(makeTempDir("tea-au-state-out-"), "outside.json");
    writeFileSync(stateOutside, '{"keep":"state"}\n', "utf8");
    symlinkSync(stateOutside, join(symStateHome, "update-state.json"));
    const symCheckRes = await checkForTeaUpdate({
      teaHome: symStateHome,
      enabled: true,
      env: cleanEnv,
      currentVersion: "0.13.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => "0.14.0",
    });
    expect(symCheckRes.status).toBe("update_available");
    expect(readFileSync(stateOutside, "utf8")).toBe('{"keep":"state"}\n');
    expect(readAutoUpdateState(symStateHome)).toEqual({});

    // Error persistence redacts secrets, strips terminal escapes, and bounds length before disk write
    const secHome = makeTempDir("tea-au-sec-");
    const secret = `sk-ant-api03-${"K".repeat(32)}`;
    const secErr = await checkForTeaUpdate({
      teaHome: secHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.13.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => {
        throw new Error(`bad ${secret} \x1b]0;pwn\x07\u202e ${"x".repeat(400)}`);
      },
    });
    expect(secErr.status).toBe("error");
    const persistedRaw = readFileSync(join(secHome, "update-state.json"), "utf8");
    expect(persistedRaw).not.toContain(secret);
    expect(persistedRaw).toContain("[REDACTED:");
    expect(persistedRaw).not.toContain("\x1b]");
    expect(persistedRaw).not.toContain("\u202e");
    expect(readAutoUpdateState(secHome).lastError!.length).toBeLessThanOrEqual(243);

    // Out-of-range and future timestamps (clock skew) do not crash or permanently lock throttling
    const skewHome = makeTempDir("tea-au-skew-");
    writeFileSync(
      join(skewHome, "update-state.json"),
      JSON.stringify({ lastCheckedAt: nowRef.value + 3_600_000, lastErrorAt: 1e20, latestVersion: "0.13.0" }),
      "utf8",
    );
    expect(readAutoUpdateState(skewHome).lastErrorAt).toBeUndefined();
    const skewCheck = await checkForTeaUpdate({
      teaHome: skewHome,
      enabled: true,
      env: cleanEnv,
      now: () => nowRef.value,
      currentVersion: "0.13.0",
      installKind: "npm-global",
      fetchLatestVersion: async () => "0.14.0",
    });
    expect(skewCheck.status).toBe("update_available");
  });

  it("classifies npm-global, pnpm-global, npx, project-local, and local-checkout installs accurately", () => {
    const fsRoot = makeTempDir("tea-au-install-kind-");
    const npmGlobalDir = join(fsRoot, "prefix", "lib", "node_modules", "@futuretea", "tea", "dist");
    const pnpmGlobalDir = join(fsRoot, "Library", "pnpm", "global", "5", ".pnpm", "@futuretea+tea@0.13.0", "node_modules", "@futuretea", "tea", "dist");
    const customPnpmHome = join(fsRoot, "custom-pm");
    const pnpmHomeGlobalDir = join(customPnpmHome, "global", "5", ".pnpm", "@futuretea+tea@0.13.0", "node_modules", "@futuretea", "tea", "dist");
    const npxDir = join(fsRoot, "_npx", "abc", "node_modules", "@futuretea", "tea", "dist");
    const projectRoot = join(fsRoot, "my-app");
    const projectLocalDir = join(projectRoot, "node_modules", "@futuretea", "tea", "dist");
    const projectPnpmDir = join(projectRoot, "node_modules", ".pnpm", "@futuretea+tea@0.13.0", "node_modules", "@futuretea", "tea", "dist");
    const checkoutDir = join(fsRoot, "tea-repo", "dist");

    for (const d of [npmGlobalDir, pnpmGlobalDir, pnpmHomeGlobalDir, npxDir, projectLocalDir, projectPnpmDir, checkoutDir]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(projectRoot, "package.json"), '{"name":"my-app"}\n', "utf8");

    expect(detectTeaInstallKind(npmGlobalDir, {})).toBe("npm-global");
    expect(detectTeaInstallKind(pnpmGlobalDir, {})).toBe("pnpm-global");
    expect(detectTeaInstallKind(pnpmHomeGlobalDir, { PNPM_HOME: customPnpmHome })).toBe("pnpm-global");
    expect(detectTeaInstallKind(npxDir, {})).toBe("npx");
    expect(detectTeaInstallKind(projectLocalDir, {})).toBe("project-local");
    expect(detectTeaInstallKind(projectPnpmDir, {})).toBe("project-local");
    expect(detectTeaInstallKind(checkoutDir, {})).toBe("local-checkout");

    expect(formatManualUpdateHint("0.14.0", "npm-global")).toBe("npm install -g @futuretea/tea@0.14.0");
    expect(formatManualUpdateHint("0.14.0", "pnpm-global")).toBe("pnpm add -g @futuretea/tea@0.14.0");
    expect(formatManualUpdateHint("0.14.0", "npx")).toBe("npx @futuretea/tea@0.14.0");
    expect(formatManualUpdateHint("0.14.0", "project-local")).toBe("npm install @futuretea/tea@0.14.0");
    expect(formatManualUpdateHint("0.14.0", "local-checkout")).toBe("git pull && pnpm build");
  });

  it("honors validated https npm_config_registry and falls back to registry.npmjs.org on insecure or malformed values", () => {
    expect(resolveRegistryLatestUrl({})).toBe("https://registry.npmjs.org/%40futuretea%2Ftea/latest");
    expect(resolveRegistryLatestUrl({ npm_config_registry: "https://registry.npmmirror.com/" })).toBe(
      "https://registry.npmmirror.com/%40futuretea%2Ftea/latest",
    );
    expect(resolveRegistryLatestUrl({ npm_config_registry: "https://mirror.example.com/npm/" })).toBe(
      "https://mirror.example.com/npm/%40futuretea%2Ftea/latest",
    );
    expect(resolveRegistryLatestUrl({ npm_config_registry: "http://insecure.example.com" })).toBe(
      "https://registry.npmjs.org/%40futuretea%2Ftea/latest",
    );
    expect(resolveRegistryLatestUrl({ npm_config_registry: "https://user:pass@mirror.example.com" })).toBe(
      "https://registry.npmjs.org/%40futuretea%2Ftea/latest",
    );
    expect(resolveRegistryLatestUrl({ npm_config_registry: "not a url" })).toBe(
      "https://registry.npmjs.org/%40futuretea%2Ftea/latest",
    );
  });

  it("resolves sibling npm on POSIX, shell-free npm-cli.js/pnpm on Windows, and returns null for non-global installs", () => {
    // POSIX prefers sibling npm next to active Node execPath (prevents nvm/PATH prefix mismatch)
    const posixBin = makeTempDir("tea-au-posix-");
    const fakeNode = join(posixBin, "node");
    const siblingNpm = join(posixBin, "npm");
    writeFileSync(fakeNode, "", "utf8");
    writeFileSync(siblingNpm, "", "utf8");
    expect(
      resolveTeaUpdateInvocation("0.14.0", {
        installKind: "npm-global",
        platform: "darwin",
        execPath: fakeNode,
      }),
    ).toEqual({
      command: siblingNpm,
      args: ["install", "-g", "@futuretea/tea@0.14.0"],
      manager: "npm",
    });

    // POSIX falls back to bare npm when sibling is absent
    const emptyPosix = makeTempDir("tea-au-posix-empty-");
    expect(
      resolveTeaUpdateInvocation("0.14.0", {
        installKind: "npm-global",
        platform: "linux",
        execPath: join(emptyPosix, "node"),
      }),
    ).toEqual({
      command: "npm",
      args: ["install", "-g", "@futuretea/tea@0.14.0"],
      manager: "npm",
    });

    // POSIX pnpm-global invokes pnpm add -g
    expect(
      resolveTeaUpdateInvocation("0.14.0", {
        installKind: "pnpm-global",
        platform: "darwin",
      }),
    ).toEqual({
      command: "pnpm",
      args: ["add", "-g", "@futuretea/tea@0.14.0"],
      manager: "pnpm",
    });

    // Invalid semver or non-global install returns null
    expect(resolveTeaUpdateInvocation("0.14.0-beta.1", { installKind: "npm-global", platform: "darwin" })).toBeNull();
    expect(resolveTeaUpdateInvocation("0.14.0", { installKind: "local-checkout", platform: "darwin" })).toBeNull();
    expect(resolveTeaUpdateInvocation("0.14.0", { installKind: "project-local", platform: "darwin" })).toBeNull();
    expect(resolveTeaUpdateInvocation("0.14.0", { installKind: "npx", platform: "darwin" })).toBeNull();

    // Windows npm-global resolves sibling npm-cli.js (never npm.cmd)
    const fakeWinRoot = makeTempDir("tea-au-win-");
    const fakeNodeExe = join(fakeWinRoot, "node.exe");
    const fakeNpmCli = join(fakeWinRoot, "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(join(fakeWinRoot, "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(fakeNodeExe, "", "utf8");
    writeFileSync(fakeNpmCli, "", "utf8");
    expect(
      resolveTeaUpdateInvocation("0.14.0", {
        installKind: "npm-global",
        platform: "win32",
        execPath: fakeNodeExe,
        env: {},
      }),
    ).toEqual({
      command: fakeNodeExe,
      args: [fakeNpmCli, "install", "-g", "@futuretea/tea@0.14.0"],
      manager: "npm",
    });

    // Windows pnpm-global resolves PNPM_HOME/pnpm.exe or npm_execpath pnpm.cjs
    const fakePnpmHome = makeTempDir("tea-au-win-pnpm-");
    const fakePnpmExe = join(fakePnpmHome, "pnpm.exe");
    writeFileSync(fakePnpmExe, "", "utf8");
    expect(
      resolveTeaUpdateInvocation("0.14.0", {
        installKind: "pnpm-global",
        platform: "win32",
        execPath: fakeNodeExe,
        env: { PNPM_HOME: fakePnpmHome },
      }),
    ).toEqual({
      command: fakePnpmExe,
      args: ["add", "-g", "@futuretea/tea@0.14.0"],
      manager: "pnpm",
    });
    expect(
      resolveTeaUpdateInvocation("0.14.0", {
        installKind: "npm-global",
        platform: "win32",
        execPath: join(emptyPosix, "node.exe"),
        env: {},
      }),
    ).toBeNull();
  });

  it("strips autoUpdate and models from Layer 4 project config and refuses symlink/corrupt tea.local.json writes", async () => {
    const teaHome = makeTempDir("tea-au-layer-home-");
    const repo = makeTempDir("tea-au-layer-repo-");
    const env: NodeJS.ProcessEnv = { TEA_HOME: teaHome };

    expect(resolveEffectiveConfig(teaHome, repo, env).effective.autoUpdate.enabled).toBe(true);

    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ autoUpdate: { enabled: false } }), "utf8");
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.autoUpdate.enabled).toBe(false);
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ autoUpdate: { enabled: true } }), "utf8");
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.autoUpdate.enabled).toBe(true);

    const dotTea = join(repo, ".tea");
    writeFileSync(join(teaHome, "tea.local.json"), "{}\n", "utf8");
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

  it("registers /autoupdate command and never shows stale downgrade notice when current version is newer", async () => {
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
    expect(notices.at(-1)?.msg).toContain("Update notifications disabled");

    await cmd!.handler("on", ctx);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")).autoUpdate).toEqual({ enabled: true });

    // Stale older latestVersion in update-state.json must NOT trigger "update available" or "pending restart"
    writeFileSync(
      join(teaHome, "update-state.json"),
      JSON.stringify({ lastCheckedAt: Date.now(), latestVersion: "0.0.1" }),
      "utf8",
    );
    await cmd!.handler("status", ctx);
    const staleStatus = notices.at(-1)?.msg ?? "";
    expect(staleStatus).toContain("Update check: OFF (disabled by env)");
    expect(staleStatus).not.toContain("update available");
    expect(staleStatus).not.toContain("pending restart");

    // Newer latestVersion in update-state.json DOES show update available + checked timestamp
    writeFileSync(
      join(teaHome, "update-state.json"),
      JSON.stringify({ lastCheckedAt: Date.now(), latestVersion: "99.0.0" }),
      "utf8",
    );
    await cmd!.handler("status", ctx);
    expect(notices.at(-1)?.msg).toContain("update available -> v99.0.0");
    expect(notices.at(-1)?.msg).toContain("checked ");

    // Out-of-range lastCheckedAt in update-state.json must not crash /autoupdate status
    writeFileSync(
      join(teaHome, "update-state.json"),
      JSON.stringify({ lastCheckedAt: 1e20, latestVersion: "99.0.0" }),
      "utf8",
    );
    await cmd!.handler("status", ctx);
    expect(notices.at(-1)?.msg).toContain("update available -> v99.0.0");
    expect(notices.at(-1)?.msg).not.toContain("checked ");
  });

  it("handles explicit tea update CLI (--help, --check, --force, global install, local refusal, errors)", async () => {
    const teaHome = makeTempDir("tea-cli-update-");
    const cwd = makeTempDir("tea-cli-update-cwd-");
    const env: NodeJS.ProcessEnv = { TEA_HOME: teaHome };

    const runWith = async (argv: string[], overrides: Parameters<typeof runUpdateCommand>[3]) => {
      let out = "";
      let err = "";
      const code = await runUpdateCommand(argv, cwd, env, {
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
        ...overrides,
      });
      return { code, out, err };
    };

    // --help
    const helpRes = await runWith(["--help"], {});
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("Usage: tea update");

    // Unknown option
    const badArg = await runWith(["--bogus"], {});
    expect(badArg.code).toBe(1);
    expect(badArg.err).toContain("unknown option");

    // --check when update is available never runs installer
    let installCalls = 0;
    const checkAvail = await runWith(["--check"], {
      detectInstallKind: () => "npm-global",
      checkUpdate: async () => ({
        status: "update_available",
        currentVersion: "0.13.0",
        latestVersion: "0.14.0",
        installKind: "npm-global",
        manualCommand: "npm install -g @futuretea/tea@0.14.0",
      }),
      runInstaller: async () => {
        installCalls += 1;
        return 0;
      },
    });
    expect(checkAvail.code).toBe(0);
    expect(checkAvail.out).toContain("v0.13.0 -> v0.14.0");
    expect(checkAvail.out).toContain("tea update");
    expect(installCalls).toBe(0);

    // Up to date without --force skips installer
    const upToDate = await runWith([], {
      detectInstallKind: () => "npm-global",
      checkUpdate: async () => ({ status: "up_to_date", currentVersion: "0.14.0", latestVersion: "0.14.0" }),
      runInstaller: async () => {
        installCalls += 1;
        return 0;
      },
    });
    expect(upToDate.code).toBe(0);
    expect(upToDate.out).toContain("already up to date");
    expect(installCalls).toBe(0);

    // --force reinstalls even when up to date
    const forced = await runWith(["--force"], {
      detectInstallKind: () => "pnpm-global",
      checkUpdate: async () => ({ status: "up_to_date", currentVersion: "0.14.0", latestVersion: "0.14.0" }),
      resolveInvocation: (v) => ({ command: "pnpm", args: ["add", "-g", `@futuretea/tea@${v}`], manager: "pnpm" }),
      runInstaller: async (inv) => {
        installCalls += 1;
        expect(inv.manager).toBe("pnpm");
        return 0;
      },
    });
    expect(forced.code).toBe(0);
    expect(forced.out).toContain("updated @futuretea/tea to v0.14.0");
    expect(installCalls).toBe(1);

    // Local checkout refuses automatic install and prints manual command
    const localRefuse = await runWith([], {
      detectInstallKind: () => "local-checkout",
      checkUpdate: async () => ({
        status: "update_available",
        currentVersion: "0.13.0",
        latestVersion: "0.14.0",
        installKind: "local-checkout",
        manualCommand: "git pull && pnpm build",
      }),
      resolveInvocation: () => null,
    });
    expect(localRefuse.code).toBe(1);
    expect(localRefuse.err).toContain("local checkout");
    expect(localRefuse.err).toContain("git pull && pnpm build");

    // --check when up to date and when non-global (local-checkout) prints accurate hints
    const checkUpToDate = await runWith(["--check"], {
      detectInstallKind: () => "npm-global",
      checkUpdate: async () => ({ status: "up_to_date", currentVersion: "0.14.0", latestVersion: "0.14.0" }),
    });
    expect(checkUpToDate.code).toBe(0);
    expect(checkUpToDate.out).toContain("is up to date");

    const checkLocalAvail = await runWith(["--check"], {
      detectInstallKind: () => "local-checkout",
      checkUpdate: async () => ({
        status: "update_available",
        currentVersion: "0.13.0",
        latestVersion: "0.14.0",
        installKind: "local-checkout",
        manualCommand: "git pull && pnpm build",
      }),
    });
    expect(checkLocalAvail.code).toBe(0);
    expect(checkLocalAvail.out).toContain("git pull && pnpm build");

    // Non-zero installer exit code propagates cleanly
    const failedInstall = await runWith([], {
      detectInstallKind: () => "npm-global",
      checkUpdate: async () => ({
        status: "update_available",
        currentVersion: "0.13.0",
        latestVersion: "0.14.0",
        installKind: "npm-global",
        manualCommand: "npm install -g @futuretea/tea@0.14.0",
      }),
      resolveInvocation: (v) => ({ command: "npm", args: ["install", "-g", `@futuretea/tea@${v}`], manager: "npm" }),
      runInstaller: async () => 42,
    });
    expect(failedInstall.code).toBe(42);
    expect(failedInstall.err).toContain("exited with code 42");

    // Fetch error redacts secrets, strips terminal escapes, and exits 1
    const secret = `sk-ant-api03-${"Z".repeat(32)}`;
    const errRes = await runWith([], {
      detectInstallKind: () => "npm-global",
      checkUpdate: async () => ({
        status: "error",
        currentVersion: "0.13.0",
        error: `boom ${secret}\x1b]0;pwn\x07\u202e`,
      }),
    });
    expect(errRes.code).toBe(1);
    expect(errRes.err).not.toContain(secret);
    expect(errRes.err).toContain("[REDACTED:");
    expect(errRes.err).not.toContain("\x1b]");
    expect(errRes.err).not.toContain("\u202e");
  });
});
