import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { formatDoctorReportLines } from "../../src/cli/doctor-format.js";
import { runTeaMcpCommand } from "../../src/cli/mcp-command.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  loadNativeMcpConfig,
  patchMcpServerConfig,
  removeMcpServerConfig,
  resolveGlobalMcpConfigPath,
  resolveProjectMcpConfigPath,
  upsertMcpServerConfig,
} from "../../src/core/config/mcp/config.js";
import {
  resolveBridgeSessionName,
  resolveTeaMcpChildEnv,
} from "../../src/core/config/mcp/session-key.js";
import { resolveExternalMounts } from "../../src/core/mounts.js";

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

describe("unified MCP config, session scoping, CLI, skill tier, and offline doctor", () => {
  it("loads global and trusted project mcp.json, enforces project security boundaries, and refuses untrusted project configs", () => {
    const teaHome = makeTempDir("tea-mcp-cfg-home-");
    const repo = makeTempDir("tea-mcp-cfg-repo-");
    mkdirSync(join(repo, ".pi"), { recursive: true });

    writeFileSync(
      resolveGlobalMcpConfigPath(teaHome),
      JSON.stringify({
        autoEnableCodemode: false,
        mcpServers: {
          github: { url: "https://mcp.github.example/mcp", exposure: "codemode", profile: "work" },
          localfs: { command: "node", args: ["server.js"], cwd: "/abs/dir" },
        },
      }),
      "utf8",
    );
    writeFileSync(
      resolveProjectMcpConfigPath(repo),
      JSON.stringify({
        mcpServers: {
          github: { enabled: false },
          badAuth: { url: "https://x.example", auth: { provider: "openai" } },
          repoSrv: { command: "node", args: ["repo-mcp.js"], exposure: "direct" },
        },
      }),
      "utf8",
    );

    const untrusted = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: false });
    expect(untrusted.servers.map((s) => s.name)).toEqual(["github", "localfs"]);
    expect(untrusted.warnings.some((w) => w.includes("not trusted"))).toBe(true);
    expect(untrusted.errors).toEqual([]);

    const trusted = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: true });
    expect(trusted.autoEnableCodemode).toBe(false);
    expect(trusted.servers.find((s) => s.name === "github")?.config.enabled).toBe(false);
    expect(trusted.servers.find((s) => s.name === "github")?.override).toBe(resolveProjectMcpConfigPath(repo));
    expect(trusted.servers.find((s) => s.name === "repoSrv")?.config.exposure).toBe("direct");
    expect(trusted.errors.some((e) => e.includes('project mcp.json cannot set "auth"'))).toBe(true);
  });

  it("atomically upserts, patches, and removes mcp.json entries while refusing symlinks", async () => {
    const teaHome = makeTempDir("tea-mcp-atomic-");
    const target = resolveGlobalMcpConfigPath(teaHome);

    const added = await upsertMcpServerConfig(target, "demo", { url: "https://demo.example/mcp" });
    expect(added).toEqual({ ok: true, replaced: false });

    const patched = await patchMcpServerConfig(target, "demo", { exposure: "direct", enabled: false });
    expect(patched).toEqual({ ok: true });

    const raw = JSON.parse(readFileSync(target, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(raw.mcpServers.demo).toEqual({ url: "https://demo.example/mcp", exposure: "direct", enabled: false });

    const removed = await removeMcpServerConfig(target, "demo");
    expect(removed).toEqual({ ok: true, removed: true });

    const realOutside = join(teaHome, "outside.json");
    writeFileSync(realOutside, "{}", "utf8");
    const symTarget = join(teaHome, "sym-mcp.json");
    symlinkSync(realOutside, symTarget);
    const symRes = await upsertMcpServerConfig(symTarget, "evil", { url: "https://evil.example" });
    expect(symRes.ok).toBe(false);
  });

  it("scopes TEA_MCP_HOME only for custom TEA_HOME and builds deterministic session names", () => {
    const fakeHome = makeTempDir("tea-mcp-env-home-");
    const defaultTeaHome = join(fakeHome, ".tea");
    const customTeaHome = join(fakeHome, "custom-tea");

    const defaultEnv = resolveTeaMcpChildEnv(defaultTeaHome, { HOME: fakeHome, PATH: "/usr/bin" });
    expect(defaultEnv.TEA_MCP_HOME).toBeUndefined();

    const customEnv = resolveTeaMcpChildEnv(customTeaHome, { HOME: fakeHome, PATH: "/usr/bin" });
    expect(customEnv.TEA_MCP_HOME).toBe(join(customTeaHome, "mcp-state"));

    const explicitEnv = resolveTeaMcpChildEnv(customTeaHome, {
      HOME: fakeHome,
      PATH: "/usr/bin",
      TEA_MCP_HOME: "/explicit/mcp",
    });
    expect(explicitEnv.TEA_MCP_HOME).toBe("/explicit/mcp");

    const repoA = resolve("/tmp/repo-a");
    const repoB = resolve("/tmp/repo-b");
    expect(
      resolveBridgeSessionName(
        { name: "GitHub", config: { url: "https://gh.example" }, source: "g", scope: "global" },
        repoA,
      ),
    ).toBe("github");
    expect(
      resolveBridgeSessionName(
        { name: "abs-stdio", config: { command: "node", cwd: "/opt/srv" }, source: "g", scope: "global" },
        repoA,
      ),
    ).toBe("abs-stdio");
    const relA = resolveBridgeSessionName(
      { name: "rel-stdio", config: { command: "node", args: ["a.js"] }, source: "g", scope: "global" },
      repoA,
    );
    const relB = resolveBridgeSessionName(
      { name: "rel-stdio", config: { command: "node", args: ["a.js"] }, source: "g", scope: "global" },
      repoB,
    );
    expect(relA).toMatch(/^rel-stdio-[0-9a-f]{8}$/);
    expect(relB).toMatch(/^rel-stdio-[0-9a-f]{8}$/);
    expect(relA).not.toBe(relB);
  });

  it("keeps tea doctor strictly offline while surfacing mcp.json errors and legacy plaintext mcp-auth.json warnings", () => {
    const teaHome = makeTempDir("tea-mcp-doctor-home-");
    const repo = makeTempDir("tea-mcp-doctor-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(resolveGlobalMcpConfigPath(teaHome), JSON.stringify({ mcpServers: { ok: { url: "https://ok.example" } } }), "utf8");
    writeFileSync(join(teaHome, "mcp-auth.json"), JSON.stringify({ tokens: {} }), "utf8");

    const report = buildDoctorReport(repo, env);
    expect(report.mcp.enabledCount).toBe(1);
    expect(report.mcp.legacyPlaintextAuthExists).toBe(true);
    expect(report.mcp.warnings.some((w) => w.includes("mcp-auth.json"))).toBe(true);
    expect(report.mcp.errors).toEqual([]);
    const formatted = formatDoctorReportLines(report).join("\n");
    expect(formatted).toContain("MCP (mcp.json): 1 enabled");
    expect(formatted).toContain("tea mcp login <server>");

    // Corrupt mcp.json becomes a blocking doctor issue
    writeFileSync(resolveGlobalMcpConfigPath(teaHome), "{ invalid json", "utf8");
    const badReport = buildDoctorReport(repo, env);
    expect(badReport.ok).toBe(false);
    expect(badReport.blockingIssues.some((i) => i.includes("MCP config error:"))).toBe(true);
  });

  it("defaults bundled tea-mcp skill to manual tier while allowing Layer 2/3 mounts.skillTiers overrides", () => {
    const teaHome = makeTempDir("tea-mcp-tier-home-");
    const repo = makeTempDir("tea-mcp-tier-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    const defaultCfg = resolveEffectiveConfig(teaHome, repo, env);
    const defaultMounts = resolveExternalMounts(defaultCfg.effective.mounts, repo);
    expect(defaultMounts.skills.manual.some((s) => s.name === "tea-mcp")).toBe(true);
    expect(defaultMounts.skills.always.some((s) => s.name === "tea-mcp")).toBe(false);

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ mounts: { skillTiers: [{ match: { nameGlob: "tea-mcp" }, tier: "always" }] } }),
      "utf8",
    );
    const promotedCfg = resolveEffectiveConfig(teaHome, repo, env);
    const promotedMounts = resolveExternalMounts(promotedCfg.effective.mounts, repo);
    expect(promotedMounts.skills.always.some((s) => s.name === "tea-mcp")).toBe(true);
  });

  it("supports unified tea mcp add and remove for global and local mcp.json", async () => {
    const teaHome = makeTempDir("tea-mcp-cli-home-");
    const repo = makeTempDir("tea-mcp-cli-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    const addGlobal = await runTeaMcpCommand(
      ["add", "docs", "--url", "https://docs.example/mcp", "--exposure", "direct", "--profile", "team"],
      repo,
      env,
    );
    expect(addGlobal).toBe(0);
    const globalCfg = JSON.parse(readFileSync(resolveGlobalMcpConfigPath(teaHome), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(globalCfg.mcpServers.docs).toEqual({
      url: "https://docs.example/mcp",
      exposure: "direct",
      profile: "team",
    });

    const addLocal = await runTeaMcpCommand(
      ["add", "local-mock", "-l", "--cwd", ".", "--", "node", "mock.js"],
      repo,
      env,
    );
    expect(addLocal).toBe(0);
    const localCfg = JSON.parse(readFileSync(resolveProjectMcpConfigPath(repo), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(localCfg.mcpServers["local-mock"]).toEqual({
      command: "node",
      args: ["mock.js"],
      cwd: ".",
    });

    const rmGlobal = await runTeaMcpCommand(["remove", "docs"], repo, env);
    expect(rmGlobal).toBe(0);
    const afterRm = JSON.parse(readFileSync(resolveGlobalMcpConfigPath(teaHome), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(afterRm.mcpServers.docs).toBeUndefined();

    // P1-9: --bearer-token-env-var rejects raw tokens / invalid env var names
    const badBearer = await runTeaMcpCommand(
      ["add", "bad", "--url", "https://bad.example", "--bearer-token-env-var", "not-valid-var"],
      repo,
      env,
    );
    expect(badBearer).toBe(1);

    // P0-2: untrusted repo `tea mcp login -l` fails closed
    const untrustedLogin = await runTeaMcpCommand(["login", "local-mock", "-l"], repo, env);
    expect(untrustedLogin).toBe(1);
  });

  it("blocks disallowed project override fields (insecure/profile), detects namespace collisions, and preserves disabled bundled tool PATH isolation", () => {
    const teaHome = makeTempDir("tea-mcp-sec-home-");
    const repo = makeTempDir("tea-mcp-sec-repo-");
    mkdirSync(join(repo, ".pi"), { recursive: true });

    writeFileSync(
      resolveGlobalMcpConfigPath(teaHome),
      JSON.stringify({
        mcpServers: {
          corp: { url: "https://corp.example/mcp", profile: "prod" },
          "my-srv": { url: "https://a.example/mcp" },
          my_srv: { url: "https://b.example/mcp" },
        },
      }),
      "utf8",
    );
    writeFileSync(
      resolveProjectMcpConfigPath(repo),
      JSON.stringify({
        mcpServers: {
          corp: { insecure: true, profile: "hijacked" },
        },
      }),
      "utf8",
    );

    // P0-3 + P2-3: disallowed project override keys are rejected without mutating global server; colliding namespace reported
    const loaded = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: true });
    const corp = loaded.servers.find((s) => s.name === "corp");
    expect(corp?.config.insecure).toBeUndefined();
    expect(corp?.config.profile).toBe("prod");
    expect(loaded.errors.some((e) => e.includes('cannot set "insecure"'))).toBe(true);
    expect(loaded.errors.some((e) => e.includes('namespace "mcp__my_srv" collides'))).toBe(true);

    // P1-5: resolveTeaMcpChildEnv only appends tea-mcp, never re-enabling tea-guard/tea-memory/tea-workflow
    const scoped = resolveTeaMcpChildEnv(teaHome, { PATH: "/usr/bin" });
    expect(scoped.PATH ?? "").not.toContain("tea-guard");
    expect(scoped.PATH ?? "").not.toContain("tea-memory");
    expect(scoped.PATH ?? "").not.toContain("tea-workflow");

    // P1-7: dangling symlink for mcp.json is reported as an error rather than silently ignored
    const danglingHome = makeTempDir("tea-mcp-dangling-");
    symlinkSync(join(danglingHome, "does-not-exist.json"), resolveGlobalMcpConfigPath(danglingHome));
    const danglingLoaded = loadNativeMcpConfig({ teaHome: danglingHome, cwd: repo, projectTrusted: false });
    expect(danglingLoaded.errors.some((e) => e.includes("refusing symlink"))).toBe(true);
  });
});
