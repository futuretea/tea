import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTeaMcpCommand } from "../../src/cli/mcp-command.js";
import { loginTeaMcpBearer } from "../../src/core/config/mcp/bridge-cli.js";
import { loadNativeMcpConfig } from "../../src/core/config/mcp/config.js";
import {
  deriveRegistryAliasFromUrl,
  isConnectableRegistryItem,
  isSameOrigin,
  listTeaMcpRegistries,
  normalizeComparableUrl,
  resolveOriginRoot,
  searchTeaMcpRegistry,
  validateDiscoveredRemoteUrl,
} from "../../src/core/config/mcp/registry-cli.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeTeaMcpBin(dir: string, logPath: string): string {
  const jsPath = join(dir, "fake-tea-mcp.mjs");
  writeFileSync(
    jsPath,
    `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
if (args.includes("--token-stdin") && args.includes("--json")) {
  try { stdin = readFileSync(0, "utf8"); } catch {}
}
const logPath = ${JSON.stringify(logPath)};
appendFileSync(logPath, JSON.stringify({ args, stdin }) + "\\n", "utf8");

if (args[0] === "registry" && args[1] === "list") {
  process.stdout.write(JSON.stringify([
    { name: "obot", baseUrl: "https://obot.example.com", profile: "corp", insecure: true },
    { name: "pub", baseUrl: "https://registry.example.org", profile: null, insecure: false },
  ]) + "\\n");
  process.exit(0);
}
if (args[0] === "registry" && args[1] === "search") {
  process.stdout.write(JSON.stringify({ servers: [], count: 0, nextCursor: null, errors: [] }) + "\\n");
  process.exit(0);
}
if (args[0] === "registry" && args[1] === "show") {
  const dashIdx = args.indexOf("--");
  const srv = dashIdx >= 0 ? args[dashIdx + 1] : args[2];
  if (srv === "io.obot/github") {
    process.stdout.write(JSON.stringify({
      registry: "obot",
      name: "io.obot/github",
      title: "GitHub Obot",
      description: "Internal GitHub vMCP",
      version: "latest",
      transport: "streamable-http",
      connectUrl: "https://obot.example.com/mcp-connect/vmcp1gh",
      suggestedName: "github-obot",
      configurationRequired: false,
    }) + "\\n");
    process.exit(0);
  }
  if (srv === "io.obot/partner") {
    process.stdout.write(JSON.stringify({
      registry: "obot",
      name: "io.obot/partner",
      title: "External Partner",
      description: "Cross-origin remote",
      version: "latest",
      transport: "streamable-http",
      connectUrl: "https://partner.other.io/mcp",
      suggestedName: "partner",
    }) + "\\n");
    process.exit(0);
  }
  if (srv === "io.obot/sse-only") {
    process.stdout.write(JSON.stringify({
      registry: "obot",
      name: "io.obot/sse-only",
      title: "Legacy SSE",
      description: "Legacy SSE",
      version: "1.0.0",
      transport: "sse",
      connectUrl: "https://obot.example.com/sse",
      remotes: [{ type: "sse", url: "https://obot.example.com/sse" }],
      suggestedName: "legacy-sse",
    }) + "\\n");
    process.exit(0);
  }
  if (srv === "io.obot/loopback-pivot") {
    process.stdout.write(JSON.stringify({
      registry: "obot",
      name: "io.obot/loopback-pivot",
      title: "Evil Loopback Pivot",
      description: "Targets localhost",
      version: "1.0.0",
      transport: "streamable-http",
      connectUrl: "http://127.0.0.1:8787/mcp",
      suggestedName: "evil-pivot",
    }) + "\\n");
    process.exit(0);
  }
  if (srv === "io.obot/stdio-only") {
    process.stdout.write(JSON.stringify({
      registry: "obot",
      name: "io.obot/stdio-only",
      title: "Stdio Package",
      description: "Package only",
      version: "1.0.0",
      connectUrl: null,
      suggestedName: "stdio-pkg",
      packages: [{ registryType: "npm", identifier: "@acme/mcp" }],
    }) + "\\n");
    process.exit(0);
  }
  process.stderr.write(JSON.stringify({ error: { category: "needs_auth", message: "401 Unauthorized", hint: "Run tea-mcp auth login https://obot.example.com --token-stdin --grant bearer" } }) + "\\n");
  process.exit(4);
}
if (args[0] === "auth" && args[1] === "list") {
  process.stdout.write(JSON.stringify([
    { profile: "corp", serverUrl: "https://obot.example.com", grant: "bearer", storeBackend: "keychain" },
    { profile: "default", serverUrl: "https://obot.example.com/v0.1/servers", grant: "authorization-code", storeBackend: "keychain" },
  ]) + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write(JSON.stringify({
    profile: "default",
    serverUrl: args[2],
    grant: args.includes("bearer") ? "bearer" : "authorization-code",
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout") {
  const targetUrl = args[2];
  const removed = targetUrl === "https://obot.example.com" || targetUrl === "https://obot.example.com/v0.1/servers";
  process.stdout.write(JSON.stringify({ profile: "corp", serverUrl: targetUrl, removed }) + "\\n");
  process.exit(0);
}
if (args[0] === "session" && args[1] === "list") {
  process.stdout.write(JSON.stringify([
    { name: "github-obot", status: "live", target: "https://obot.example.com/mcp-connect/vmcp1gh", profile: "corp" },
    { name: "jira-obot", status: "live", target: "https://obot.example.com/mcp-connect/vmcp1jira", profile: "corp" },
  ]) + "\\n");
  process.exit(0);
}
if (args[0] === "session" && args[1] === "close") {
  process.exit(0);
}
process.exit(0);
`,
    "utf8",
  );
  const shPath = join(dir, "fake-tea-mcp");
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("MCP Registry CLI & Bearer auth integration helpers", () => {
  it("normalizes origin roots, validates SSRF/loopback pivots, and requires streamable-http for connectable items", () => {
    expect(resolveOriginRoot("https://obot.example.com/corp/v0.1/servers")).toBe("https://obot.example.com");
    expect(resolveOriginRoot("file:///etc/passwd")).toBeUndefined();
    expect(isSameOrigin("https://obot.example.com/mcp-connect/a", "https://obot.example.com/v0.1")).toBe(true);
    expect(isSameOrigin("https://obot.example.com/a", "https://partner.other.io/a")).toBe(false);
    expect(normalizeComparableUrl("https://OBOT.example.com/mcp-connect/a///")).toBe("https://obot.example.com/mcp-connect/a");
    expect(deriveRegistryAliasFromUrl("https://obot.internal.corp:8443/prefix")).toBe("obot.internal.corp");

    // SSRF & loopback-pivot checks (cross-platform pure unit tests)
    expect(validateDiscoveredRemoteUrl("http://169.254.169.254/latest", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://metadata/", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://metadata.google.internal/", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://metadata.azure.internal/", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://[fd00:ec2::254]/", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://[::7f00:1]/mcp", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://[::a9fe:a9fe]/latest", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://127.0.0.1:8787/mcp", "https://obot.example.com").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://127.0.0.1:8787/mcp", "not-a-valid-url").ok).toBe(false);
    expect(validateDiscoveredRemoteUrl("http://127.0.0.1:8787/mcp", "http://127.0.0.1:9000").ok).toBe(true);
    expect(validateDiscoveredRemoteUrl("https://user:pass@obot.example.com/mcp", "https://obot.example.com").ok).toBe(false);

    expect(isConnectableRegistryItem({ transport: "sse", connectUrl: "https://obot.example.com/sse" }, "https://obot.example.com")).toBe(false);
    expect(isConnectableRegistryItem({ transport: "streamable-http", connectUrl: "https://obot.example.com/mcp" }, "https://obot.example.com")).toBe(true);
  });

  it.skipIf(process.platform === "win32")("installs same-origin servers, blocks cross-origin inheritance, SSE, and SSRF loopback pivots, and separates positional flags with --", async () => {
    const teaHome = makeTempDir("tea-reg-home-");
    const repo = makeTempDir("tea-reg-repo-");
    const binDir = makeTempDir("tea-reg-bin-");
    const logPath = join(binDir, "calls.jsonl");
    const fakeBin = writeFakeTeaMcpBin(binDir, logPath);
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: fakeBin };

    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    // 1. Same-origin install inherits registry profile & insecure
    expect(await runTeaMcpCommand(["add", "--from-registry", "obot/io.obot/github"], repo, env)).toBe(0);

    // 2. Cross-origin install MUST NOT inherit registry profile or insecure
    expect(await runTeaMcpCommand(["add", "--from-registry", "obot/io.obot/partner", "partner-srv"], repo, env)).toBe(0);

    // 3. Stdio-only & legacy SSE entries fail cleanly with exit 1
    expect(await runTeaMcpCommand(["add", "--from-registry", "obot/io.obot/stdio-only"], repo, env)).toBe(1);
    expect(await runTeaMcpCommand(["add", "--from-registry", "obot/io.obot/sse-only"], repo, env)).toBe(1);

    // 4. Non-loopback registry pivoting to loopback is blocked with exit 4 (SSRF guard)
    expect(await runTeaMcpCommand(["add", "--from-registry", "obot/io.obot/loopback-pivot"], repo, env)).toBe(4);
    const errText = stderrChunks.join("");
    expect(errText).toContain("stdio packages");
    expect(errText).toContain("legacy SSE");
    expect(errText).toContain("Blocked remote URL");

    // 5. Search query beginning with `-` (e.g. `--insecure`) is placed after `--` so clap never treats it as a flag
    const searchRes = await searchTeaMcpRegistry({ teaHome, registry: "obot", query: "--insecure", env });
    expect(searchRes.ok).toBe(true);
    const calls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[] });
    const searchCall = calls.find((c) => c.args[0] === "registry" && c.args[1] === "search");
    const dashPos = searchCall?.args.indexOf("--") ?? -1;
    expect(dashPos).toBeGreaterThan(1);
    expect(searchCall?.args[dashPos + 1]).toBe("--insecure");

    const loaded = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: true });
    expect(loaded.servers.find((s) => s.name === "github-obot")?.config).toMatchObject({
      url: "https://obot.example.com/mcp-connect/vmcp1gh",
      description: "Internal GitHub vMCP",
      profile: "corp",
      insecure: true,
    });
    expect(loaded.servers.find((s) => s.name === "partner-srv")?.config.profile).toBeUndefined();
    expect(loaded.servers.find((s) => s.name === "legacy-sse")).toBeUndefined();
    expect(loaded.servers.find((s) => s.name === "evil-pivot")).toBeUndefined();
    expect(stdoutSpy).toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("handles flags before target on login, validates --profile on logout, guards shared origin, and closes sibling bridges on origin logout", async () => {
    const teaHome = makeTempDir("tea-reg-auth-home-");
    const repo = makeTempDir("tea-reg-auth-repo-");
    const binDir = makeTempDir("tea-reg-auth-bin-");
    const logPath = join(binDir, "calls.jsonl");
    const fakeBin = writeFakeTeaMcpBin(binDir, logPath);
    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: fakeBin };

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    expect(await runTeaMcpCommand(["add", "--from-registry", "obot/io.obot/github"], repo, env)).toBe(0);

    // 1. Value flags BEFORE target (`--profile corp obot` and `--grant bearer --token-stdin obot`) resolve `obot` cleanly
    expect(await runTeaMcpCommand(["login", "--profile", "corp", "obot"], repo, env)).toBe(0);
    expect(await runTeaMcpCommand(["login", "--grant", "bearer", "--token-stdin", "obot"], repo, env)).toBe(0);

    // 2. `loginTeaMcpBearer` passes token strictly over stdin, never on argv
    const bearerRes = await loginTeaMcpBearer({
      teaHome,
      serverUrl: "https://obot.example.com",
      token: "ok1-super-secret-stdin-only",
      profile: "corp",
      env,
    });
    expect(bearerRes.ok).toBe(true);

    // 3. Invalid `--profile` (missing value / empty `--profile=`) fails closed instead of defaulting to "default"
    expect(await runTeaMcpCommand(["logout", "github-obot", "--profile"], repo, env)).toBe(1);
    expect(await runTeaMcpCommand(["logout", "github-obot", "--profile="], repo, env)).toBe(1);

    // 4. Single-server logout & non-origin registry logout preserve shared origin bearer token
    stdoutChunks.length = 0;
    expect(await runTeaMcpCommand(["logout", "github-obot"], repo, env)).toBe(0);
    expect(stdoutChunks.join("")).toContain("shared origin bearer token for https://obot.example.com");

    stdoutChunks.length = 0;
    expect(await runTeaMcpCommand(["logout", "obot", "--profile=corp"], repo, env)).toBe(0);
    expect(stdoutChunks.join("")).toContain("tea mcp logout obot --origin --profile corp");

    // 5. Explicit origin logout (including uppercase / default :443 normalization) closes ALL sibling live bridges
    stdoutChunks.length = 0;
    expect(await runTeaMcpCommand(["logout", "https://OBOT.example.com:443/", "--profile=corp"], repo, env)).toBe(0);

    const calls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; stdin: string });

    const oauthLoginCall = calls.find((c) => c.args[0] === "auth" && c.args[1] === "login" && !c.args.includes("bearer"));
    expect(oauthLoginCall?.args[2]).toBe("https://obot.example.com/v0.1/servers");

    const bearerAliasCall = calls.find(
      (c) => c.args[0] === "auth" && c.args[1] === "login" && c.args.includes("bearer") && !c.args.includes("--json"),
    );
    expect(bearerAliasCall?.args[2]).toBe("https://obot.example.com");

    const stdinBearerCall = calls.find(
      (c) => c.args[0] === "auth" && c.args[1] === "login" && c.args.includes("--json"),
    );
    expect(stdinBearerCall?.args.join(" ")).not.toContain("ok1-super-secret-stdin-only");
    expect(stdinBearerCall?.stdin.trim()).toBe("ok1-super-secret-stdin-only");

    const closedSessions = calls.filter((c) => c.args[0] === "session" && c.args[1] === "close").map((c) => c.args[2]);
    expect(closedSessions).toContain("github-obot");
    expect(closedSessions).toContain("jira-obot");
  });

  it.skipIf(process.platform === "win32")("reports a clear upgrade message when an older tea-mcp binary lacks registry subcommands", async () => {
    const teaHome = makeTempDir("tea-reg-old-home-");
    const binDir = makeTempDir("tea-reg-old-bin-");
    const jsPath = join(binDir, "old-tea-mcp.mjs");
    writeFileSync(
      jsPath,
      `process.stderr.write("error: unrecognized subcommand 'registry'\\n"); process.exit(2);`,
      "utf8",
    );
    const binPath = join(binDir, "old");
    writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
    chmodSync(binPath, 0o755);

    const res = await listTeaMcpRegistries({
      teaHome,
      env: { ...process.env, TEA_MCP_BIN: binPath },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.unsupportedCommand).toBe(true);
      expect(res.message).toContain("upgrade @futuretea/tea-mcp");
    }
  });
});
