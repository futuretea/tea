import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTeaMcpCommand } from "../../src/cli/mcp-command.js";
import {
  resolveGlobalMcpConfigPath,
  resolveProjectMcpConfigPath,
} from "../../src/core/config/mcp/config.js";
import { approveProjectTrust } from "../../src/core/trust-ledger.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeLifecycleMockTeaMcp(dir: string, statePath: string): string {
  const jsPath = join(dir, "mock-lifecycle-tea-mcp.mjs");
  writeFileSync(
    jsPath,
    `import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, "utf8"));

if (state.failAllWithClapNoPrompt && process.env.TEA_MCP_NO_PROMPT === "1") {
  process.stderr.write("error: invalid value '1' for '--no-prompt'\\n  [possible values: true, false]\\n");
  process.exit(2);
}

if (args[0] === "session" && args[1] === "list") {
  if (state.sessionListError) {
    process.stderr.write(JSON.stringify({ error: { category: "runtime", message: state.sessionListError } }) + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(state.sessions ?? []) + "\\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "list") {
  if (state.authListError) {
    process.stderr.write(JSON.stringify({ error: { category: "runtime", message: state.authListError } }) + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(state.profiles ?? []) + "\\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write(JSON.stringify({ profile: "default", serverUrl: args[2] ?? "", grant: "oauth" }) + "\\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "logout") {
  state.logoutCalls.push(args);
  writeFileSync(statePath, JSON.stringify(state), "utf8");
  process.stdout.write(JSON.stringify({ removed: true }) + "\\n");
  process.exit(0);
}

if (args[0] === "session" && args[1] === "ensure") {
  let raw = "";
  try { raw = readFileSync(0, "utf8"); } catch {}
  const input = JSON.parse(raw || "{}");
  state.ensureCalls.push(input.name);
  writeFileSync(statePath, JSON.stringify(state), "utf8");
  if (state.ensureMode === "needs_auth") {
    process.stderr.write(JSON.stringify({
      error: { category: "needs_auth", message: "Sign-in required for " + input.name, hint: "tea mcp login " + input.name }
    }) + "\\n");
    process.exit(4);
  }
  if (state.ensureMode === "timeout") {
    process.stderr.write(JSON.stringify({
      error: { category: "bridge_timeout", message: "Timed out waiting for bridge startup (last phase: upstream_connect)" }
    }) + "\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    status: "connected",
    name: input.name,
    protocolVersion: "2025-11-25",
    authGrant: "bearer",
    authServerUrl: input.url ?? null,
    authExpiresAt: "2099-01-01T00:00:00Z",
    metadata: { hasResources: false },
  }) + "\\n");
  process.exit(0);
}

if (args[0] === "session" && args[1] === "close") {
  const sessionName = args[2];
  state.closeCalls.push(sessionName);
  writeFileSync(statePath, JSON.stringify(state), "utf8");
  process.stdout.write(JSON.stringify({ closed: true }) + "\\n");
  process.exit(0);
}

process.exit(0);
`,
    "utf8",
  );
  const shPath = join(dir, "mock-lifecycle-tea-mcp");
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

async function captureCliRun(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write);
  try {
    const code = await runTeaMcpCommand(args, cwd, env);
    return { code, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")("tea mcp CLI lifecycle, unified status, and non-silent error handling", () => {
  it("never misreports stopped when tea-mcp fails (e.g. TEA_MCP_NO_PROMPT=1 clap failure): exits non-zero and reports unknown", async () => {
    const teaHome = makeTempDir("tea-cli-err-home-");
    const repo = makeTempDir("tea-cli-err-repo-");
    const binDir = makeTempDir("tea-cli-err-bin-");
    const statePath = join(binDir, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        failAllWithClapNoPrompt: true,
        invocations: [],
        ensureCalls: [],
        closeCalls: [],
        logoutCalls: [],
      }),
      "utf8",
    );
    const mockBin = writeLifecycleMockTeaMcp(binDir, statePath);
    writeFileSync(
      resolveGlobalMcpConfigPath(teaHome),
      JSON.stringify({ mcpServers: { siem: { url: "https://obot.example.com/mcp-connect/vmcp1siem" } } }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TEA_HOME: teaHome,
      TEA_MCP_BIN: mockBin,
      TEA_MCP_NO_PROMPT: "1",
    };

    const jsonRes = await captureCliRun(["list", "--json"], repo, env);
    expect(jsonRes.code).toBe(1);
    expect(jsonRes.stderr).toContain("--no-prompt");
    const payload = JSON.parse(jsonRes.stdout) as {
      servers: Array<{ name: string; status: string; bridgeStatus: string; authStatus: string }>;
      errors: string[];
    };
    expect(payload.errors.length).toBeGreaterThan(0);
    expect(payload.servers[0]).toMatchObject({
      name: "siem",
      status: "unknown",
      bridgeStatus: "unknown",
      authStatus: "unknown",
    });

    const plainRes = await captureCliRun(["list"], repo, env);
    expect(plainRes.code).toBe(1);
    expect(plainRes.stdout).toContain("[unknown]");
    expect(plainRes.stdout).not.toContain("[stopped]");
  });

  it("surfaces post-login bridge ensure failures from tea mcp login instead of swallowing them", async () => {
    const teaHome = makeTempDir("tea-cli-login-home-");
    const repo = makeTempDir("tea-cli-login-repo-");
    const binDir = makeTempDir("tea-cli-login-bin-");
    const statePath = join(binDir, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        ensureMode: "timeout",
        invocations: [],
        ensureCalls: [],
        closeCalls: [],
        logoutCalls: [],
      }),
      "utf8",
    );
    const mockBin = writeLifecycleMockTeaMcp(binDir, statePath);
    writeFileSync(
      resolveGlobalMcpConfigPath(teaHome),
      JSON.stringify({ mcpServers: { siem: { url: "https://obot.example.com/mcp-connect/vmcp1siem" } } }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: mockBin };

    const res = await captureCliRun(["login", "siem"], repo, env);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("connecting bridge failed");
    expect(res.stderr).toContain("upstream_connect");
  });

  it("supports enable, disable (protecting shared global bridge on trusted project override), reconnect, and uninstall (keeping credentials)", async () => {
    const teaHome = makeTempDir("tea-cli-life-home-");
    const repo = makeTempDir("tea-cli-life-repo-");
    const binDir = makeTempDir("tea-cli-life-bin-");
    approveProjectTrust(teaHome, repo);

    const statePath = join(binDir, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        ensureMode: "ok",
        sessions: [
          { name: "siem", status: "live", target: "https://obot.example.com/mcp-connect/vmcp1siem" },
          { name: "pubdocs", status: "live", target: "https://public.example.com/mcp" },
        ],
        profiles: [
          {
            profile: "default",
            serverUrl: "https://obot.example.com/mcp-connect/vmcp1siem",
            grant: "bearer",
            expiresAt: "2099-01-01T00:00:00Z",
          },
        ],
        invocations: [],
        ensureCalls: [],
        closeCalls: [],
        logoutCalls: [],
      }),
      "utf8",
    );
    const mockBin = writeLifecycleMockTeaMcp(binDir, statePath);
    writeFileSync(
      resolveGlobalMcpConfigPath(teaHome),
      JSON.stringify({
        mcpServers: {
          siem: { url: "https://obot.example.com/mcp-connect/vmcp1siem" },
          shared: { url: "https://obot.example.com/mcp-connect/vmcp1shared" },
          pubdocs: { url: "https://public.example.com/mcp" },
        },
      }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: mockBin };

    // 1. Unified list reports connected + authorized + expiry, and connected public HTTP as not-applicable (never sign-in required)
    const listed = await captureCliRun(["list", "--json"], repo, env);
    expect(listed.code).toBe(0);
    const listJson = JSON.parse(listed.stdout) as {
      servers: Array<{ name: string; status: string; bridgeStatus: string; authStatus: string; authExpiresAt?: string }>;
    };
    expect(listJson.servers.find((s) => s.name === "siem")).toMatchObject({
      name: "siem",
      status: "connected",
      bridgeStatus: "live",
      authStatus: "authorized",
      authExpiresAt: "2099-01-01T00:00:00Z",
    });
    expect(listJson.servers.find((s) => s.name === "pubdocs")).toMatchObject({
      name: "pubdocs",
      status: "connected",
      bridgeStatus: "live",
      authStatus: "not-applicable",
    });
    const plainList = await captureCliRun(["list"], repo, env);
    expect(plainList.code).toBe(0);
    const pubLine = plainList.stdout.split("\n").find((l) => l.startsWith("pubdocs "));
    expect(pubLine).toContain("[connected]");
    expect(pubLine).not.toContain("sign-in required");

    // 2. Trusted project-only disable (-l) writes .pi/mcp.json override WITHOUT closing shared global bridge
    const projDisable = await captureCliRun(["disable", "shared", "-l"], repo, env);
    expect(projDisable.code).toBe(0);
    expect(projDisable.stdout).toContain("shared global bridge left running");
    const projCfg = JSON.parse(readFileSync(resolveProjectMcpConfigPath(repo), "utf8")) as {
      mcpServers: Record<string, { enabled?: boolean }>;
    };
    expect(projCfg.mcpServers.shared?.enabled).toBe(false);
    let st = JSON.parse(readFileSync(statePath, "utf8")) as { closeCalls: string[]; ensureCalls: string[]; logoutCalls: string[][] };
    expect(st.closeCalls).toEqual([]);

    // 3. Re-enable in project reconnects via ensure
    const projEnable = await captureCliRun(["enable", "shared", "-l"], repo, env);
    expect(projEnable.code).toBe(0);
    expect(projEnable.stdout).toContain('Enabled MCP server "shared" (connected');

    // 4. Reconnect explicit server and project-scoped reconnect (-l only touches project entries)
    const reconn = await captureCliRun(["reconnect", "siem"], repo, env);
    expect(reconn.code).toBe(0);
    expect(reconn.stdout).toContain('Reconnected MCP server "siem" (connected');
    const localReconn = await captureCliRun(["reconnect", "-l"], repo, env);
    expect(localReconn.code).toBe(0);
    expect(localReconn.stdout).toContain('Reconnected MCP server "shared"');
    expect(localReconn.stdout).not.toContain('Reconnected MCP server "siem"');

    // 5. Global disable closes bridge
    const globalDisable = await captureCliRun(["disable", "siem"], repo, env);
    expect(globalDisable.code).toBe(0);
    st = JSON.parse(readFileSync(statePath, "utf8")) as { closeCalls: string[]; ensureCalls: string[]; logoutCalls: string[][] };
    expect(st.closeCalls).toContain("siem");

    // 6. Enable when server needs auth returns exit 4 and actionable login hint
    writeFileSync(statePath, JSON.stringify({ ...st, ensureMode: "needs_auth", invocations: [] }), "utf8");
    const authEnable = await captureCliRun(["enable", "siem"], repo, env);
    expect(authEnable.code).toBe(4);
    expect(authEnable.stderr).toContain("tea mcp login siem");

    // 7. Uninstall removes config, closes bridge, keeps Keychain credentials and prints exact URL logout hint (zero auth logout calls!)
    const uninst = await captureCliRun(["uninstall", "siem"], repo, env);
    expect(uninst.code).toBe(0);
    expect(uninst.stdout).toContain("Keychain credentials kept");
    expect(uninst.stdout).toContain("tea mcp logout https://obot.example.com/mcp-connect/vmcp1siem");
    const globalAfter = JSON.parse(readFileSync(resolveGlobalMcpConfigPath(teaHome), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(globalAfter.mcpServers.siem).toBeUndefined();
    st = JSON.parse(readFileSync(statePath, "utf8")) as { closeCalls: string[]; ensureCalls: string[]; logoutCalls: string[][] };
    expect(st.logoutCalls).toEqual([]);

    // 8. Empty plain `tea mcp list` still surfaces untrusted .pi/mcp.json warnings to stderr
    const untrustedHome = makeTempDir("tea-cli-warn-home-");
    const untrustedRepo = makeTempDir("tea-cli-warn-repo-");
    mkdirSync(join(untrustedRepo, ".pi"), { recursive: true });
    writeFileSync(
      resolveProjectMcpConfigPath(untrustedRepo),
      JSON.stringify({ mcpServers: { localOnly: { command: "echo" } } }),
      "utf8",
    );
    const emptyStatePath = join(binDir, "empty-state.json");
    writeFileSync(emptyStatePath, JSON.stringify({ sessions: [], profiles: [], invocations: [], ensureCalls: [], closeCalls: [], logoutCalls: [] }), "utf8");
    const emptyMockBin = writeLifecycleMockTeaMcp(binDir, emptyStatePath);
    const warnList = await captureCliRun(["list"], untrustedRepo, {
      ...process.env,
      TEA_HOME: untrustedHome,
      TEA_MCP_BIN: emptyMockBin,
    });
    expect(warnList.code).toBe(0);
    expect(warnList.stdout).toContain("No MCP servers configured");
    expect(warnList.stderr).toContain("warning:");
    expect(warnList.stderr).toContain("not trusted");
  });
});
