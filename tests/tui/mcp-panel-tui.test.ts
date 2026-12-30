import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FooterThemeAdapter } from "../../src/core/tui/tui-primitives.js";
import type { ManagedMcpServer, TeaMcpBridgeManager } from "../../src/extensions/session/mcp/bridge-manager.js";
import { TeaMcpPanel } from "../../src/extensions/session/mcp/panel-host.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const PLAIN_THEME: FooterThemeAdapter = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function writeMockRegistryTeaMcpBin(dir: string, statePath: string): string {
  const jsPath = join(dir, "mock-tea-mcp.mjs");
  writeFileSync(
    jsPath,
    `import { readFileSync, writeFileSync } from "node:fs";
function main() {
const args = process.argv.slice(2);
let stdin = "";
if (args.includes("--token-stdin")) {
  try { stdin = readFileSync(0, "utf8"); } catch {}
}
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, "utf8"));

if (args[0] === "registry" && args[1] === "list") {
  process.stdout.write(JSON.stringify(state.registries) + "\\n");
  process.exit(0);
}
if (args[0] === "registry" && args[1] === "search") {
  if (!state.authed) {
    process.stderr.write(JSON.stringify({
      error: {
        category: "needs_auth",
        message: "MCP Registry requires authentication.",
        hint: "Run tea-mcp auth login https://obot.example.com --token-stdin --grant bearer",
      }
    }) + "\\n");
    process.exit(4);
  }
  process.stdout.write(JSON.stringify({
    servers: state.servers,
    count: state.servers.length,
    nextCursor: null,
    errors: [],
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "registry" && args[1] === "show") {
  const dashIdx = args.indexOf("--");
  const srvName = dashIdx >= 0 ? args[dashIdx + 1] : args[2];
  const found = state.servers.find((s) => s.name === srvName);
  if (!found) {
    process.stderr.write(JSON.stringify({ error: { category: "not_found", message: "not found" } }) + "\\n");
    process.exit(5);
  }
  const dnsBlocked = Array.isArray(state.dnsBlockedNames) && state.dnsBlockedNames.includes(srvName);
  process.stdout.write(JSON.stringify({
    ...found,
    connectUrl: dnsBlocked ? null : found.connectUrl,
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "provider" && args[2] === "list") {
  process.stdout.write(JSON.stringify(state.providers ?? []) + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login" && args.includes("exec")) {
  process.stderr.write(JSON.stringify({
    event: "device_code",
    verificationUri: "https://obot.example.com/oauth2/start?rd=%2Fauth%2Fdevice-code",
    userCode: "OBOT-4242",
    expiresIn: 300,
  }) + "\\n");
  setTimeout(() => {
    const dashIdx = args.indexOf("--");
    const serverUrl = dashIdx >= 0 ? args[dashIdx + 1] : args[2];
    state.authed = true;
    state.lastExecArgs = args;
    writeFileSync(statePath, JSON.stringify(state), "utf8");
    process.stdout.write(JSON.stringify({ profile: "default", serverUrl, grant: "exec", provider: "obot" }) + "\\n");
    process.exit(0);
  }, 120);
  return;
}
if (args[0] === "auth" && args[1] === "login" && args.includes("bearer")) {
  state.authed = true;
  state.lastBearerArgs = args;
  state.lastBearerStdin = stdin.trim();
  writeFileSync(statePath, JSON.stringify(state), "utf8");
  process.stdout.write(JSON.stringify({ profile: "default", serverUrl: args[2], grant: "bearer" }) + "\\n");
  process.exit(0);
}
process.exit(0);
}
main();
`,
    "utf8",
  );
  const shPath = join(dir, "mock-tea-mcp");
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

async function waitForRenderCondition(
  panel: TeaMcpPanel,
  predicate: (text: string) => boolean,
  timeoutMs = 10_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rendered = panel.render(100).join("\n");
    if (predicate(rendered)) return rendered;
    await new Promise((r) => setTimeout(r, 25));
  }
  return panel.render(100).join("\n");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("TeaMcpPanel dual-mode auth, shared-origin logout confirm, and lazy Registry Catalog", () => {
  it("refuses to target servers[0] when opened with an unknown initialServer", () => {
    const teaHome = makeTempDir("tea-panel-missing-");
    const servers: ManagedMcpServer[] = [
      {
        entry: { name: "prod-db", config: { url: "https://prod.example.com/mcp" }, source: join(teaHome, "mcp.json"), scope: "global" },
        sessionName: "prod-db",
        state: "connected",
        tools: [],
        hasResources: false,
      },
    ];
    const startOAuthSignIn = vi.fn();
    const manager = {
      getServers: () => servers,
      getConfigWarnings: () => [],
      getConfigErrors: () => [],
      getProjectConfigPath: () => undefined,
      getEnv: () => process.env,
      subscribe: () => () => {},
      startOAuthSignIn,
    } as unknown as TeaMcpBridgeManager;
    const tui = { requestRender: vi.fn(), terminal: { rows: 30 } };
    const panel = new TeaMcpPanel(manager, tui, PLAIN_THEME, teaHome, vi.fn(), {
      initialMode: "auth",
      initialServer: "typo-server",
    });
    try {
      const rendered = panel.render(100).join("\n");
      expect(rendered).toContain('MCP server "typo-server" not found');
      expect(rendered).not.toContain("Sign in: prod-db");
      expect(startOAuthSignIn).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("renders auth provenance + sanitized hint in detail view, strips control chars from masked bearer input, and confirms shared-origin logout", async () => {
    const teaHome = makeTempDir("tea-panel-home-");
    const binDir = makeTempDir("tea-panel-bin-");
    const statePath = join(binDir, "state.json");
    writeFileSync(statePath, JSON.stringify({ registries: [], servers: [], authed: false }), "utf8");
    const mockBin = writeMockRegistryTeaMcpBin(binDir, statePath);

    const servers: ManagedMcpServer[] = [
      {
        entry: {
          name: "obot-gh",
          config: { url: "https://obot.example.com/mcp-connect/vmcp1gh", profile: "default" },
          source: join(teaHome, "mcp.json"),
          scope: "global",
        },
        sessionName: "obot-gh",
        state: "connected",
        authGrant: "bearer",
        authServerUrl: "https://obot.example.com",
        authOriginFallback: true,
        hint: "Use \x1b]0;evil\x07/mcp to manage \u202eauth",
        tools: [],
        hasResources: false,
      },
    ];

    const signOut = vi.fn().mockResolvedValue({
      ok: false,
      sharedOrigin: { origin: "https://obot.example.com", profile: "default" },
    });
    const signOutOrigin = vi.fn().mockResolvedValue(undefined);
    const reconnect = vi.fn().mockResolvedValue(undefined);

    const manager = {
      getServers: () => servers,
      getConfigWarnings: () => [],
      getConfigErrors: () => [],
      getProjectConfigPath: () => undefined,
      getEnv: () => ({ ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: mockBin }),
      subscribe: () => () => {},
      signOut,
      signOutOrigin,
      reconnect,
      installServerFromCatalog: vi.fn(),
      startOAuthSignIn: vi.fn(),
      readLogs: vi.fn(),
      setEnabled: vi.fn(),
      setExposure: vi.fn(),
    } as unknown as TeaMcpBridgeManager;

    const tui = { requestRender: vi.fn(), terminal: { rows: 30 } };
    const panel = new TeaMcpPanel(manager, tui, PLAIN_THEME, teaHome, vi.fn(), {
      initialMode: "detail",
      initialServer: "obot-gh",
    });

    try {
      const detailText = panel.render(100).join("\n");
      expect(detailText).toContain("Auth: bearer (shared https://obot.example.com)");
      expect(detailText).toContain("Hint:");
      expect(detailText).not.toContain("\x1b]0;");
      expect(detailText).not.toContain("\u202e");

      // Open chooser -> Bearer -> control chars (Ctrl+A / Ctrl+W) must be stripped, never appended
      panel.handleInput("l");
      panel.handleInput("2");
      const secretToken = "ok1-never-echo-plaintext-9999";
      panel.handleInput("\x01");
      panel.handleInput(`\x1b[200~${secretToken}\x1b[201~`);
      panel.handleInput("\x17");
      const bearerView = panel.render(100).join("\n");
      expect(bearerView).toContain("[x] Share across origin → https://obot.example.com");
      expect(bearerView).toContain(`(${secretToken.length} chars)`);
      expect(bearerView).not.toContain(secretToken);

      panel.handleInput("\r");
      await waitForRenderCondition(panel, (t) => t.includes("Signed in and connected"));
      const stateAfterLogin = JSON.parse(readFileSync(statePath, "utf8")) as {
        lastBearerArgs?: string[];
        lastBearerStdin?: string;
      };
      expect(stateAfterLogin.lastBearerArgs?.[2]).toBe("https://obot.example.com");
      expect(stateAfterLogin.lastBearerStdin).toBe(secretToken);
      expect(reconnect).toHaveBeenCalledWith("obot-gh");

      panel.handleInput("o");
      const confirmView = await waitForRenderCondition(panel, (t) =>
        t.includes("uses a shared origin bearer token"),
      );
      expect(confirmView).toContain("https://obot.example.com");
      panel.handleInput("n");
      expect(signOutOrigin).not.toHaveBeenCalled();

      panel.handleInput("o");
      await waitForRenderCondition(panel, (t) => t.includes("uses a shared origin bearer token"));
      panel.handleInput("y");
      await waitForRenderCondition(panel, (t) => t.includes("Signed out shared origin"));
      expect(signOutOrigin).toHaveBeenCalledWith("https://obot.example.com", "default");
    } finally {
      panel.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("loads Registry Catalog lazily, blocks SSRF loopback pivots & SSE, handles needs_auth -> Bearer login -> refresh, and installs hot into mcp.json", async () => {
    const teaHome = makeTempDir("tea-cat-home-");
    const binDir = makeTempDir("tea-cat-bin-");
    const statePath = join(binDir, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        authed: false,
        dnsBlockedNames: ["io.obot/dns-rebind"],
        registries: [{ name: "obot", baseUrl: "https://obot.example.com", profile: null, insecure: false }],
        servers: [
          {
            registry: "obot",
            name: "io.obot/jira",
            title: "Jira \x1b[31mCloud\x1b[0m",
            description: "Issue tracker",
            version: "latest",
            transport: "streamable-http",
            connectUrl: "https://obot.example.com/mcp-connect/vmcp1jira",
            suggestedName: "jira-cloud",
          },
          {
            registry: "obot",
            name: "io.obot/dns-rebind",
            title: "DNS Rebind IMDS",
            description: "Passes search static check, blocked by show DNS check",
            version: "1.0.0",
            transport: "streamable-http",
            connectUrl: "http://127.0.0.1.nip.io/mcp",
            suggestedName: "dns-rebind",
          },
          {
            registry: "obot",
            name: "io.obot/sse",
            title: "Legacy SSE",
            description: "SSE only",
            version: "1.0.0",
            transport: "sse",
            connectUrl: "https://obot.example.com/sse",
            suggestedName: "legacy-sse",
          },
          {
            registry: "obot",
            name: "io.obot/pivot",
            title: "Loopback Pivot",
            description: "Malicious remote",
            version: "1.0.0",
            transport: "streamable-http",
            connectUrl: "http://127.0.0.1:8787/mcp",
            suggestedName: "evil-pivot",
          },
        ],
      }),
      "utf8",
    );
    const mockBin = writeMockRegistryTeaMcpBin(binDir, statePath);

    const servers: ManagedMcpServer[] = [];
    const installServerFromCatalog = vi.fn(async (params: { name: string; config: { url: string }; scope: "global" | "project" }) => {
      servers.push({
        entry: { name: params.name, config: params.config, source: join(teaHome, "mcp.json"), scope: params.scope },
        sessionName: params.name,
        state: "connecting",
        tools: [],
        hasResources: false,
      });
      return undefined;
    });

    const manager = {
      getServers: () => servers,
      getConfigWarnings: () => [],
      getConfigErrors: () => [],
      getProjectConfigPath: () => undefined,
      getEnv: () => ({ ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: mockBin }),
      subscribe: () => () => {},
      installServerFromCatalog,
      reconnect: vi.fn(),
      signOut: vi.fn(),
      signOutOrigin: vi.fn(),
      startOAuthSignIn: vi.fn(),
      readLogs: vi.fn(),
      setEnabled: vi.fn(),
      setExposure: vi.fn(),
    } as unknown as TeaMcpBridgeManager;

    const tui = { requestRender: vi.fn(), terminal: { rows: 30 } };
    const panel = new TeaMcpPanel(manager, tui, PLAIN_THEME, teaHome, vi.fn());

    try {
      expect(panel.render(100).join("\n")).toContain("Press c to browse/add an MCP Registry");

      panel.handleInput("c");
      const authPrompt = await waitForRenderCondition(panel, (t) => t.includes('Press l to sign in to "obot"'));
      expect(authPrompt).toContain("OAuth 2.1 or API Key");

      panel.handleInput("l");
      panel.handleInput("2");
      panel.handleInput("ok1-obot-catalog-key");
      panel.handleInput("\r");

      const catalogText = await waitForRenderCondition(panel, (t) => t.includes("Jira Cloud"));
      expect(catalogText).toContain("[available]");
      expect(catalogText).toContain("[unsupported]");
      expect(catalogText).toContain("[blocked]");
      expect(catalogText).toContain("Target: https://obot.example.com/mcp-connect/vmcp1jira");
      expect(catalogText).not.toContain("\x1b[31m");

      // Navigating down to DNS-rebind (fails show DNS validation), SSE, and Loopback Pivot refuses to install them
      panel.handleInput("j");
      panel.handleInput("\r");
      await waitForRenderCondition(panel, (t) => t.includes("blocked after DNS/remote check"));
      panel.handleInput("j");
      panel.handleInput("\r");
      panel.handleInput("j");
      panel.handleInput("\r");
      expect(installServerFromCatalog).not.toHaveBeenCalled();

      // Navigate back to Jira Cloud; project install (`P`) is gated out when project is untrusted
      panel.handleInput("g");
      panel.handleInput("P");
      expect(installServerFromCatalog).not.toHaveBeenCalled();

      panel.handleInput("\r");
      const afterInstall = await waitForRenderCondition(panel, (t) => t.includes("[installed]"));
      expect(afterInstall).toContain("[installed]");
      expect(installServerFromCatalog).toHaveBeenCalledWith({
        name: "jira-cloud",
        config: {
          url: "https://obot.example.com/mcp-connect/vmcp1jira",
          description: "Issue tracker",
        },
        scope: "global",
      });
    } finally {
      panel.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("recommends bound Exec Credential Provider for private Registry, renders inline Device-Code view, and keeps installed vMCP independent", async () => {
    const teaHome = makeTempDir("tea-panel-exec-home-");
    const binDir = makeTempDir("tea-panel-exec-bin-");
    const statePath = join(teaHome, "mock-state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        authed: false,
        providers: [
          {
            name: "obot",
            command: "/usr/local/bin/tea-mcp-cred-obot",
            args: [],
            env: {},
            config: {},
            timeoutSecs: 30,
            loginTimeoutSecs: 300,
          },
        ],
        registries: [
          {
            name: "obot",
            baseUrl: "https://obot.example.com",
            profile: null,
            credentialProvider: "obot",
            insecure: false,
          },
        ],
        servers: [
          {
            registry: "obot",
            name: "io.obot/vmcp1github",
            title: "GitHub",
            description: "GitHub vMCP",
            version: "latest",
            transport: "streamable-http",
            connectUrl: "https://obot.example.com/mcp-connect/vmcp1github",
            suggestedName: "github",
          },
        ],
      }),
      "utf8",
    );
    const mockBin = writeMockRegistryTeaMcpBin(binDir, statePath);
    const installServerFromCatalog = vi.fn(async () => undefined);
    const manager = {
      getServers: () => [],
      getConfigWarnings: () => [],
      getConfigErrors: () => [],
      getProjectConfigPath: () => undefined,
      getEnv: () => ({ ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: mockBin }),
      subscribe: () => () => {},
      installServerFromCatalog,
      reconnect: vi.fn(),
      signOut: vi.fn(),
      signOutOrigin: vi.fn(),
      startOAuthSignIn: vi.fn(),
      readLogs: vi.fn(),
      setEnabled: vi.fn(),
      setExposure: vi.fn(),
    } as unknown as TeaMcpBridgeManager;

    const tui = { requestRender: vi.fn(), terminal: { rows: 30 } };
    const panel = new TeaMcpPanel(manager, tui, PLAIN_THEME, teaHome, vi.fn(), { initialMode: "catalog" });

    try {
      const authPrompt = await waitForRenderCondition(panel, (t) => t.includes('provider "obot"'));
      expect(authPrompt).toContain('Press l to sign in to "obot"');

      // Open chooser -> bound provider "obot" is option 1 (recommended)
      panel.handleInput("l");
      const chooser = await waitForRenderCondition(panel, (t) => t.includes("External Provider: obot (recommended)"));
      expect(chooser).toContain("1. External Provider: obot (recommended)");
      expect(chooser).toContain("2. OAuth 2.1");
      expect(chooser).toContain("3. Bearer / API Key");

      // Press Enter -> launches Exec Provider inline Device-Code view
      panel.handleInput("\r");
      const deviceCodeView = await waitForRenderCondition(panel, (t) => t.includes("OBOT-4242"));
      expect(deviceCodeView).toContain("One-time code: OBOT-4242");
      expect(deviceCodeView).toContain("https://obot.example.com/oauth2/start");

      // After login completes, catalog auto-refreshes and shows GitHub vMCP
      const catalogReady = await waitForRenderCondition(panel, (t) => t.includes("GitHub") && t.includes("[available]"));
      expect(catalogReady).toContain("GitHub");

      // Installing vMCP must NOT propagate registry's `credentialProvider`
      panel.handleInput("\r");
      await waitForRenderCondition(panel, () => installServerFromCatalog.mock.calls.length > 0);
      expect(installServerFromCatalog).toHaveBeenCalledWith({
        name: "github",
        config: {
          url: "https://obot.example.com/mcp-connect/vmcp1github",
          description: "GitHub vMCP",
        },
        scope: "global",
      });
    } finally {
      panel.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("guides auth automatically when a catalog-installed vMCP settles into needs-auth, connects with tools, and supports uninstall distinct from logout", async () => {
    const teaHome = makeTempDir("tea-panel-guide-home-");
    const binDir = makeTempDir("tea-panel-guide-bin-");
    const statePath = join(binDir, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        authed: true,
        registries: [{ name: "obot", baseUrl: "https://obot.example.com", profile: null, insecure: false }],
        servers: [
          {
            registry: "obot",
            name: "io.obot/vmcp1siem",
            title: "SIEM",
            description: "Security events vMCP",
            version: "latest",
            transport: "streamable-http",
            connectUrl: "https://obot.example.com/mcp-connect/vmcp1siem",
            suggestedName: "siem",
          },
          {
            registry: "obot",
            name: "io.obot/vmcp1broken",
            title: "Broken Server",
            description: "Fails to connect",
            version: "latest",
            transport: "streamable-http",
            connectUrl: "https://obot.example.com/mcp-connect/vmcp1broken",
            suggestedName: "broken",
          },
        ],
      }),
      "utf8",
    );
    const mockBin = writeMockRegistryTeaMcpBin(binDir, statePath);

    const servers: ManagedMcpServer[] = [
      {
        entry: { name: "ext-srv", config: { command: "echo" }, source: "ext.ts", scope: "extension" },
        sessionName: "ext-srv",
        state: "connected",
        tools: [],
        hasResources: false,
      },
    ];
    const listeners = new Set<() => void>();
    const emit = () => { for (const fn of listeners) fn(); };

    const installServerFromCatalog = vi.fn(async (params: { name: string; config: { url: string }; scope: "global" | "project" }) => {
      const created: ManagedMcpServer = {
        entry: { name: params.name, config: params.config, source: join(teaHome, "mcp.json"), scope: params.scope },
        sessionName: params.name,
        state: "connecting",
        tools: [],
        hasResources: false,
      };
      created.ready = new Promise<void>((resolveReady) => {
        setTimeout(() => {
          if (params.name === "siem") {
            created.state = "needs-auth";
            created.error = "HTTP 401 unauthorized";
          } else {
            created.state = "failed";
            created.error = "upstream connection refused";
          }
          emit();
          resolveReady();
        }, 30);
      });
      servers.push(created);
      emit();
      return undefined;
    });

    const reconnect = vi.fn(async (name: string) => {
      const srv = servers.find((s) => s.entry.name === name);
      if (!srv) return "not found";
      srv.state = "connected";
      srv.error = undefined;
      srv.tools = Array.from({ length: 9 }, (_, i) => ({
        name: `siem_query_${i + 1}`,
        description: `Query ${i + 1}`,
        inputSchema: { type: "object", properties: {} },
      }));
      emit();
      return undefined;
    });

    const uninstallServer = vi.fn(async (name: string) => {
      const idx = servers.findIndex((s) => s.entry.name === name);
      if (idx < 0) return { ok: false as const, error: "not found" };
      const removed = servers[idx]!;
      servers.splice(idx, 1);
      emit();
      return {
        ok: true as const,
        removedPath: removed.entry.source,
        bridgeClosed: true,
        isHttp: "url" in removed.entry.config,
      };
    });

    const manager = {
      getServers: () => servers,
      getConfigWarnings: () => [],
      getConfigErrors: () => [],
      getProbeErrors: () => [],
      getProjectConfigPath: () => undefined,
      getEnv: () => ({ ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: mockBin }),
      subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      installServerFromCatalog,
      reconnect,
      uninstallServer,
      signOut: vi.fn(),
      signOutOrigin: vi.fn(),
      startOAuthSignIn: vi.fn(),
      readLogs: vi.fn(),
      setEnabled: vi.fn(),
      setExposure: vi.fn(),
    } as unknown as TeaMcpBridgeManager;

    const tui = { requestRender: vi.fn(), terminal: { rows: 30 } };
    const panel = new TeaMcpPanel(manager, tui, PLAIN_THEME, teaHome, vi.fn(), { initialMode: "catalog" });

    try {
      await waitForRenderCondition(panel, (t) => t.includes("SIEM") && t.includes("[available]"));

      // 1. Install SIEM -> settles into needs-auth -> automatically opens guided Sign-In chooser!
      panel.handleInput("\r");
      const guidedAuth = await waitForRenderCondition(panel, (t) =>
        t.includes("Sign in: siem") && t.includes("sign-in required"),
      );
      expect(guidedAuth).toContain("MCP Sign-In Method");

      // Choose Bearer (2), submit token -> reconnects -> Detail view shows [connected] + 9 tools!
      panel.handleInput("2");
      panel.handleInput("ok1-siem-vmcp-token");
      panel.handleInput("\r");
      const connectedDetail = await waitForRenderCondition(panel, (t) =>
        t.includes("Signed in and connected") && t.includes("9 tools ready"),
      );
      expect(connectedDetail).toContain("siem [connected]");
      expect(connectedDetail).toContain("Tools (9):");

      // 2. Back to List -> Catalog -> install Broken Server -> settles into failed -> shows failure in Detail view
      panel.handleInput("b");
      panel.handleInput("c");
      const catalogWithSiEm = await waitForRenderCondition(panel, (t) => t.includes("[installed] [connected]"));
      expect(catalogWithSiEm).toContain("[installed] [connected]");
      panel.handleInput("j");
      panel.handleInput("\r");
      const failedDetail = await waitForRenderCondition(panel, (t) =>
        t.includes("connection failed: upstream connection refused"),
      );
      expect(failedDetail).toContain("broken [failed]");

      // 3. Uninstall broken via `x` -> cancel (`n`) does NOT uninstall -> confirm (`y`) uninstalls and states Keychain kept
      panel.handleInput("x");
      const confirmText = await waitForRenderCondition(panel, (t) => t.includes("Confirm Uninstall MCP Server"));
      expect(confirmText).toContain("OS Keychain credentials are kept");
      panel.handleInput("n");
      expect(uninstallServer).not.toHaveBeenCalled();

      panel.handleInput("x");
      await waitForRenderCondition(panel, (t) => t.includes("Confirm Uninstall MCP Server"));
      panel.handleInput("y");
      const afterUninstall = await waitForRenderCondition(panel, (t) =>
        t.includes('Uninstalled "broken" (Keychain credentials kept)'),
      );
      expect(afterUninstall).not.toContain("broken [failed]");
      expect(uninstallServer).toHaveBeenCalledWith("broken");

      // 4. Attempting `x` on an extension-registered server refuses cleanly
      panel.handleInput("g");
      panel.handleInput("x");
      const refusedExt = panel.render(100).join("\n");
      expect(refusedExt).toContain("extension-registered and cannot be uninstalled");
    } finally {
      panel.dispose();
    }
  });
});
