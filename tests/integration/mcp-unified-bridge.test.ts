import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { runTeaMcpCommand } from "../../src/cli/mcp-command.js";
import { resolveBundledToolBinary } from "../../src/core/config/bundled-tools.js";
import { ensureTeaMcpSession, loginTeaMcpBearer } from "../../src/core/config/mcp/bridge-cli.js";
import { loadNativeMcpConfig } from "../../src/core/config/mcp/config.js";
import { startTeaMcpExecLogin } from "../../src/core/config/mcp/provider-cli.js";
import { searchTeaMcpRegistry } from "../../src/core/config/mcp/registry-cli.js";
import { buildEnsureInputFromEntry, resolveTeaMcpChildEnv } from "../../src/core/config/mcp/session-key.js";
import { registerTeaMcpExtension } from "../../src/extensions/session/mcp/index.js";

const tempDirs: string[] = [];
const spillFiles: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolveCapableTeaMcpBin(): { bin: string; needsEnvOverride: boolean } | undefined {
  const candidates: Array<{ bin: string; needsEnvOverride: boolean }> = [];
  if (process.env.TEA_MCP_BIN?.trim()) {
    candidates.push({ bin: process.env.TEA_MCP_BIN.trim(), needsEnvOverride: true });
  }
  const bundled = resolveBundledToolBinary("tea-mcp", process.env);
  if (bundled && bundled.prefixArgs.length === 0) {
    candidates.push({ bin: bundled.command, needsEnvOverride: false });
  }
  const siblingRelease = resolve("..", "tea-mcp", "target", "release", process.platform === "win32" ? "tea-mcp.exe" : "tea-mcp");
  if (existsSync(siblingRelease)) {
    candidates.push({ bin: siblingRelease, needsEnvOverride: true });
  }

  for (const candidate of candidates) {
    const probe = spawnSync(candidate.bin, ["session", "ensure", "--help"], { encoding: "utf8", timeout: 5_000 });
    if (probe.status === 0) return candidate;
  }
  return undefined;
}

function resolveRegistryCapableTeaMcpBin(): { bin: string; needsEnvOverride: boolean } | undefined {
  const candidates: Array<{ bin: string; needsEnvOverride: boolean }> = [];
  if (process.env.TEA_MCP_BIN?.trim()) {
    candidates.push({ bin: process.env.TEA_MCP_BIN.trim(), needsEnvOverride: true });
  }
  const bundled = resolveBundledToolBinary("tea-mcp", process.env);
  if (bundled && bundled.prefixArgs.length === 0) {
    candidates.push({ bin: bundled.command, needsEnvOverride: false });
  }
  const siblingRelease = resolve("..", "tea-mcp", "target", "release", process.platform === "win32" ? "tea-mcp.exe" : "tea-mcp");
  if (existsSync(siblingRelease)) {
    candidates.push({ bin: siblingRelease, needsEnvOverride: true });
  }
  for (const candidate of candidates) {
    const probe = spawnSync(candidate.bin, ["registry", "--help"], { encoding: "utf8", timeout: 5_000 });
    if (probe.status === 0) return candidate;
  }
  return undefined;
}

function resolveObotExecCapableBins(): { teaMcpBin: string; obotPluginBin: string } | undefined {
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const dirs = [
    resolve("..", "tea-mcp", "target", "release"),
    resolve("..", "tea-mcp", "target", "debug"),
  ];
  for (const dir of dirs) {
    const teaMcpBin = join(dir, `tea-mcp${exeSuffix}`);
    const obotPluginBin = join(dir, `tea-mcp-cred-obot${exeSuffix}`);
    if (!existsSync(teaMcpBin) || !existsSync(obotPluginBin)) continue;
    const probe = spawnSync(teaMcpBin, ["auth", "provider", "--help"], { encoding: "utf8", timeout: 5_000 });
    if (probe.status === 0) return { teaMcpBin, obotPluginBin };
  }
  return undefined;
}

function writeMockStdioMcpServer(dir: string): string {
  const scriptPath = join(dir, "mock-mcp-server.mjs");
  writeFileSync(
    scriptPath,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-stdio", version: "1.0.0" },
        instructions: "Mock MCP server instructions",
      },
    });
    return;
  }
  if (req.method === "notifications/initialized") return;
  if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo input text",
            inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
            annotations: { readOnlyHint: true },
          },
          {
            name: "big_output",
            description: "Return >20KB output",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      },
    });
    return;
  }
  if (req.method === "tools/call") {
    const name = req.params?.name;
    if (name === "echo") {
      const text = "echo:" + String(req.params?.arguments?.msg ?? "");
      send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text }], structuredContent: { echoed: text } } });
      return;
    }
    if (name === "big_output") {
      const big = "HEAD-" + "x".repeat(25_000) + "-TAIL";
      send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: big }] } });
      return;
    }
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown tool" } });
  }
});
`,
    "utf8",
  );
  return scriptPath;
}

function createMockPi() {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const tools = new Map<string, ToolDefinition<any, any>>();
  const activeTools = new Set<string>(["read", "bash"]);
  // Simulate Pi built-in codemode tool with reachesTools: true
  tools.set("codemode", { name: "codemode", reachesTools: true } as unknown as ToolDefinition<any, any>);

  const pi = {
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, def);
    },
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(def: ToolDefinition<any, any>) {
      tools.set(def.name, def);
    },
    getAllTools() {
      return [...tools.values()];
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next: string[]) {
      activeTools.clear();
      for (const name of next) activeTools.add(name);
    },
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: unknown, ctx: ExtensionContext): Promise<void> {
    for (const fn of handlers.get(event) ?? []) {
      await fn(payload, ctx);
    }
  }

  return { pi, commands, tools, activeTools, emit };
}

afterEach(() => {
  while (spillFiles.length > 0) {
    const f = spillFiles.pop();
    if (f && existsSync(f)) rmSync(f, { force: true });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const capableBin = resolveCapableTeaMcpBin();

describe.skipIf(!capableBin)("cross-repo unified MCP bridge E2E (tea <-> tea-mcp)", () => {
  it("shares mcp.json, persistent bridge across /reload, codemode registration, 20KB spill, and standalone tea mcp tool call", async () => {
    const teaHome = makeTempDir("tea-e2e-mcp-home-");
    const repo = makeTempDir("tea-e2e-mcp-repo-");
    const mockScript = writeMockStdioMcpServer(repo);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TEA_HOME: teaHome,
      ...(capableBin!.needsEnvOverride ? { TEA_MCP_BIN: capableBin!.bin } : {}),
    };
    if (!capableBin!.needsEnvOverride) {
      delete env.TEA_MCP_BIN;
    }

    try {
      // 1. Add stdio MCP server via unified `tea mcp add`
      const addCode = await runTeaMcpCommand(
        ["add", "demo", "--cwd", repo, "--", process.execPath, mockScript],
        repo,
        env,
      );
      expect(addCode).toBe(0);

      // 2. Register Tea MCP extension -> replaces Pi built-in /mcp synchronously
      const firstPi = createMockPi();
      const firstExt = registerTeaMcpExtension(firstPi.pi, env);
      expect(firstExt.active).toBe(true);
      expect(firstPi.commands.has("mcp")).toBe(true);

      const mockCtx = {
        cwd: repo,
        hasUI: false,
        ui: { notify: () => {} },
      } as unknown as ExtensionContext;
      const mockToolCtx = mockCtx as unknown as ExtensionToolContext;

      await firstPi.emit("session_start", {}, mockCtx);
      await firstExt.manager!.waitForAllEnabled(15_000);

      // Verify prompt section, codemode auto-activation, and tool metadata
      const promptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
      await firstPi.emit("before_agent_start", promptEvent, mockCtx);
      expect(promptEvent.systemPromptOptions.sections.mcp_servers).toContain("mcp__demo (codemode)");
      expect(firstPi.activeTools.has("codemode")).toBe(true);

      const echoTool = firstPi.tools.get("mcp__demo__echo");
      expect(echoTool).toBeDefined();
      // Pi 1.9.1 maps codemode -> deferred so createCodemodeSection lists only the namespace
      expect(echoTool?.exposure).toBe("deferred");
      expect((echoTool?.namespace as { name?: string })?.name).toBe("mcp__demo");
      expect((echoTool?.annotations as { readOnlyHint?: boolean })?.readOnlyHint).toBe(true);

      // When sections.codemode already exists, connected namespaces are not duplicated into sections.mcp_servers
      const withCodemodePrompt = {
        systemPromptOptions: { sections: { codemode: "namespaces: mcp__demo" } as Record<string, string | undefined> },
      };
      await firstPi.emit("before_agent_start", withCodemodePrompt, mockCtx);
      expect(withCodemodePrompt.systemPromptOptions.sections.mcp_servers).toBeUndefined();

      // Execute tool over persistent stdio-attached bridge
      const echoRes = (await echoTool!.execute("c1", { msg: "hello-bridge" }, undefined, undefined, mockToolCtx)) as {
        content: Array<{ type: string; text?: string }>;
        structuredContent?: { structuredContent?: { echoed?: string } };
      };
      expect(echoRes.content[0]?.text).toBe("echo:hello-bridge");

      // Execute >20KB output tool -> verify truncation + 0600 temp spill file
      const bigTool = firstPi.tools.get("mcp__demo__big_output");
      const bigRes = (await bigTool!.execute("c2", {}, undefined, undefined, mockToolCtx)) as {
        content: Array<{ type: string; text?: string }>;
        details?: { fullOutputPath?: string };
      };
      expect(bigRes.content[0]?.text).toContain("full output saved to");
      expect(bigRes.details?.fullOutputPath).toBeDefined();
      if (bigRes.details?.fullOutputPath) {
        spillFiles.push(bigRes.details.fullOutputPath);
        expect(readFileSync(bigRes.details.fullOutputPath, "utf8")).toContain("HEAD-");
        if (process.platform !== "win32") {
          expect(statSync(bigRes.details.fullOutputPath).mode & 0o777).toBe(0o600);
        }
      }

      // 3. Simulate /reload: shutdown closes attach pipe ONLY, leaving detached bridge alive!
      await firstPi.emit("session_shutdown", {}, mockCtx);

      // Verify ensureTeaMcpSession reports reused: true on the live detached bridge
      const loaded = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: true });
      const { sessionName, input } = buildEnsureInputFromEntry(loaded.servers[0]!, repo, env);
      const ensured = await ensureTeaMcpSession({ teaHome, input, env });
      expect(ensured.ok).toBe(true);
      if (ensured.ok) expect(ensured.status).toBe("reused");

      // 4. Standalone `tea-mcp` CLI hits the EXACT SAME live bridge!
      const cliEnv = resolveTeaMcpChildEnv(teaHome, env);
      const cliCall = spawnSync(
        capableBin!.bin,
        ["tool", "call", "-s", sessionName, "echo", "msg:=from-standalone-cli", "--json"],
        { cwd: repo, env: cliEnv, encoding: "utf8", timeout: 10_000 },
      );
      expect(cliCall.status).toBe(0);
      expect(cliCall.stdout).toContain("echo:from-standalone-cli");

      // 5. Fresh Pi instance after /reload re-attaches cleanly
      const secondPi = createMockPi();
      const secondExt = registerTeaMcpExtension(secondPi.pi, env);
      await secondPi.emit("session_start", {}, mockCtx);
      await secondExt.manager!.waitForAllEnabled(15_000);
      const echoTool2 = secondPi.tools.get("mcp__demo__echo");
      const echoRes2 = (await echoTool2!.execute("c3", { msg: "after-reload" }, undefined, undefined, mockToolCtx)) as {
        content: Array<{ type: string; text?: string }>;
      };
      expect(echoRes2.content[0]?.text).toBe("echo:after-reload");
      await secondPi.emit("session_shutdown", {}, mockCtx);
    } finally {
      // Always clean up detached bridge via `tea mcp remove demo`
      await runTeaMcpCommand(["remove", "demo"], repo, env);
    }
  }, 30_000);
});

const registryCapableBin = resolveRegistryCapableTeaMcpBin();

describe.skipIf(!registryCapableBin)("cross-repo Obot Registry & same-origin Bearer E2E (tea <-> tea-mcp)", () => {
  it("discovers via Mock Obot Registry, authenticates via origin-root Bearer vault, installs into mcp.json, executes tool, and protects shared-origin logout", async () => {
    const expectedToken = "ok1-cross-repo-obot-e2e";
    let baseUrl = "";
    const server = createServer((req, res) => {
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const urlPath = (req.url ?? "").split("?")[0] ?? "";
      if (req.method === "GET" && urlPath === "/v0.1/servers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "local.localhost/vmcp1tickets",
                  title: "Obot Tickets",
                  description: "Internal ticketing vMCP",
                  version: "latest",
                  remotes: [{ type: "streamable-http", url: `${baseUrl}/mcp-connect/vmcp1tickets` }],
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && urlPath.startsWith("/v0.1/servers/") && urlPath.endsWith("/versions/latest")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            server: {
              name: "local.localhost/vmcp1tickets",
              title: "Obot Tickets",
              description: "Internal ticketing vMCP",
              version: "latest",
              remotes: [{ type: "streamable-http", url: `${baseUrl}/mcp-connect/vmcp1tickets` }],
            },
          }),
        );
        return;
      }
      if (urlPath === "/mcp-connect/vmcp1tickets") {
        if (req.method === "GET") {
          res.writeHead(405, { Allow: "POST, DELETE" });
          res.end();
          return;
        }
        if (req.method === "DELETE") {
          res.writeHead(200);
          res.end();
          return;
        }
        if (req.method === "POST") {
          let body = "";
          req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
          req.on("end", () => {
            const rpc = JSON.parse(body || "{}") as { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
            if (rpc.method === "initialize") {
              res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "obot-e2e-sess" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    protocolVersion: "2025-11-25",
                    capabilities: { tools: {} },
                    serverInfo: { name: "mock-obot-tickets", version: "1.0.0" },
                  },
                }),
              );
              return;
            }
            if (rpc.method === "notifications/initialized") {
              res.writeHead(202);
              res.end();
              return;
            }
            if (rpc.method === "tools/list") {
              res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "obot-e2e-sess" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    tools: [
                      {
                        name: "lookup_ticket",
                        description: "Look up an internal ticket",
                        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
                        annotations: { readOnlyHint: true },
                      },
                    ],
                  },
                }),
              );
              return;
            }
            if (rpc.method === "tools/call") {
              const id = String(rpc.params?.arguments?.id ?? "");
              res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "obot-e2e-sess" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: `ticket:${id}` }] },
                }),
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: -32601, message: `Method not found: ${rpc.method ?? ""}` },
              }),
            );
          });
          return;
        }
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const teaHome = makeTempDir("tea-obot-e2e-home-");
    const repo = makeTempDir("tea-obot-e2e-repo-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TEA_HOME: teaHome,
      TEA_MCP_CREDENTIAL_STORE: "encrypted-file",
      TEA_MCP_STORE_PASSPHRASE: "tea-cross-repo-e2e-pass",
      ...(registryCapableBin!.needsEnvOverride ? { TEA_MCP_BIN: registryCapableBin!.bin } : {}),
    };
    if (!registryCapableBin!.needsEnvOverride) {
      delete env.TEA_MCP_BIN;
    }

    try {
      // 1. Add Obot registry via unified `tea mcp registry add`
      expect(await runTeaMcpCommand(["registry", "add", "obot", baseUrl], repo, env)).toBe(0);

      // 2. Unauthenticated search fails cleanly with `needsAuth: true`
      const unauth = await searchTeaMcpRegistry({ teaHome, registry: "obot", env });
      expect(unauth.ok).toBe(false);
      if (!unauth.ok) expect(unauth.needsAuth).toBe(true);

      // 3. Store Bearer API key at origin root via stdin
      const login = await loginTeaMcpBearer({ teaHome, serverUrl: baseUrl, token: expectedToken, env });
      expect(login.ok).toBe(true);

      // 4. Search succeeds and `tea mcp add --from-registry` installs into mcp.json
      const found = await searchTeaMcpRegistry({ teaHome, registry: "obot", env });
      expect(found.ok).toBe(true);
      if (found.ok) expect(found.servers[0]?.suggestedName).toBe("obot-tickets");

      expect(await runTeaMcpCommand(["add", "--from-registry", "obot/local.localhost/vmcp1tickets"], repo, env)).toBe(0);

      // 5. TeaMcpBridgeManager connects via origin-root Bearer fallback, tracks provenance, and runs tool
      const pi = createMockPi();
      const ext = registerTeaMcpExtension(pi.pi, env);
      expect(ext.active).toBe(true);
      const mockCtx = { cwd: repo, hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext;
      await pi.emit("session_start", {}, mockCtx);
      await ext.manager!.waitForAllEnabled(15_000);

      const managed = ext.manager!.findServer("obot-tickets");
      expect(managed?.state, managed?.error ?? "no error").toBe("connected");
      expect(managed?.authGrant).toBe("bearer");
      expect(managed?.authServerUrl).toBe(baseUrl);
      expect(managed?.authOriginFallback).toBe(true);

      const tool = pi.tools.get("mcp__obot_tickets__lookup_ticket");
      expect(tool).toBeDefined();
      const callRes = (await tool!.execute("c1", { id: "TEA-42" }, undefined, undefined, mockCtx as unknown as ExtensionToolContext)) as {
        content: Array<{ type: string; text?: string }>;
      };
      expect(callRes.content[0]?.text).toBe("ticket:TEA-42");

      // 6. Single-server signOut refuses to silently revoke shared origin Bearer token
      const signOutRes = await ext.manager!.signOut("obot-tickets");
      expect(signOutRes.ok).toBe(false);
      expect(signOutRes.sharedOrigin).toEqual({ origin: baseUrl, profile: "default" });

      // Explicit origin sign-out disconnects and marks server `needs-auth`
      expect(await ext.manager!.signOutOrigin(baseUrl, "default")).toBeUndefined();
      expect(ext.manager!.findServer("obot-tickets")?.state).toBe("needs-auth");

      await pi.emit("session_shutdown", {}, mockCtx);
    } finally {
      await runTeaMcpCommand(["remove", "obot-tickets"], repo, env);
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 30_000);

  const obotExecBins = resolveObotExecCapableBins();

  it.skipIf(!obotExecBins)(
    "runs end-to-end private Obot Registry device-code login via tea-mcp-cred-obot with independent vMCP authorization",
    async () => {
      interface IssuedKey {
        canAccessAPI: boolean;
        mcpServerIds: string[];
      }
      const pending = new Map<string, { code: string; scopes: { canAccessAPI?: boolean; mcpServerIds?: string[] }; token?: string }>();
      const issued = new Map<string, IssuedKey>();
      let seq = 0;
      let baseUrl = "";

      const approveDeviceCode = (code: string) => {
        for (const entry of pending.values()) {
          if (entry.code === code) {
            const tok = `ok1-cross-repo-${++seq}-secret`;
            entry.token = tok;
            issued.set(tok, {
              canAccessAPI: Boolean(entry.scopes.canAccessAPI),
              mcpServerIds: Array.isArray(entry.scopes.mcpServerIds) ? entry.scopes.mcpServerIds : [],
            });
            return tok;
          }
        }
        throw new Error(`device code not found: ${code}`);
      };

      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const bearer = (req.headers.authorization ?? "").startsWith("Bearer ")
          ? (req.headers.authorization ?? "").slice(7)
          : "";

        if (req.method === "GET" && url.pathname === "/api/auth-providers") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ items: [{ id: "github", name: "GitHub", namespace: "default", configured: true }] }));
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/token-request") {
          let body = "";
          req.on("data", (c) => { body += String(c); });
          req.on("end", () => {
            const parsed = JSON.parse(body || "{}") as { scopes?: { canAccessAPI?: boolean; mcpServerIds?: string[] } };
            const id = `tr-${++seq}`;
            const code = `TEA-${String(seq).padStart(4, "0")}`;
            pending.set(id, { code, scopes: parsed.scopes ?? {} });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id, "token-path": `${baseUrl}/oauth2/start?rd=%2Fauth%2Fdevice-code`, "device-code": code }));
          });
          return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/api/token-request/")) {
          const id = url.pathname.slice("/api/token-request/".length);
          const entry = pending.get(id);
          if (!entry) { res.writeHead(404); res.end("{}"); return; }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ token: entry.token ?? "", expiresAt: new Date(Date.now() + 3600_000).toISOString() }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/me") {
          if (!issued.has(bearer)) { res.writeHead(401); res.end("unauthorized"); return; }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ email: "tea-e2e@obot.example.com" }));
          return;
        }
        const entryJson = {
          server: {
            name: "local.localhost/vmcp1tickets",
            title: "Obot Tickets",
            description: "Ticket vMCP",
            version: "latest",
            remotes: [{ type: "streamable-http", url: `${baseUrl}/mcp-connect/vmcp1tickets` }],
          },
          _meta: { "io.modelcontextprotocol.registry/official": { isLatest: true, status: "active" } },
        };
        if (req.method === "GET" && (url.pathname === "/v0.1/servers" || url.pathname === "/v0.1/servers/local.localhost%2Fvmcp1tickets/versions/latest")) {
          const key = issued.get(bearer);
          if (!key?.canAccessAPI) { res.writeHead(401); res.end("unauthorized"); return; }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            url.pathname === "/v0.1/servers"
              ? JSON.stringify({ servers: [entryJson], metadata: { count: 1 } })
              : JSON.stringify(entryJson),
          );
          return;
        }
        if (url.pathname === "/mcp-connect/vmcp1tickets") {
          const key = issued.get(bearer);
          if (!key?.mcpServerIds.includes("vmcp1tickets")) {
            res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="vMCP"' });
            res.end("unauthorized");
            return;
          }
          if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
          if (req.method === "GET") { res.writeHead(405); res.end(); return; }
          if (req.method === "POST") {
            let raw = "";
            req.on("data", (c) => { raw += String(c); });
            req.on("end", () => {
              const rpc = JSON.parse(raw) as { id?: unknown; method?: string; params?: { arguments?: { id?: string } } };
              if (rpc.id === undefined) { res.writeHead(202); res.end(); return; }
              if (rpc.method === "initialize") {
                res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "obot-exec-sess" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "obot-tickets", version: "1.0.0" } },
                }));
                return;
              }
              if (rpc.method === "tools/list") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { tools: [{ name: "lookup_ticket", description: "Look up ticket", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } }] },
                }));
                return;
              }
              if (rpc.method === "tools/call") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: `ticket:${String(rpc.params?.arguments?.id ?? "")}` }] },
                }));
                return;
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  error: { code: -32601, message: `Method not found: ${rpc.method ?? ""}` },
                }),
              );
            });
            return;
          }
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const teaHome = makeTempDir("tea-obot-exec-home-");
      const repo = makeTempDir("tea-obot-exec-repo-");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TEA_HOME: teaHome,
        TEA_MCP_BIN: obotExecBins!.teaMcpBin,
        TEA_MCP_CREDENTIAL_STORE: "encrypted-file",
        TEA_MCP_STORE_PASSPHRASE: "tea-obot-exec-e2e-pass",
      };
      delete env.CI;

      try {
        // 1. Register standalone Obot plugin & private Registry via `tea mcp`
        expect(
          await runTeaMcpCommand(
            ["auth", "provider", "add", "obot", "--command", obotExecBins!.obotPluginBin, "--config-json", '{"pollIntervalMs":50}'],
            repo,
            env,
          ),
        ).toBe(0);
        expect(await runTeaMcpCommand(["registry", "add", "obot", baseUrl, "--provider", "obot"], repo, env)).toBe(0);

        // 2. Unauthenticated search fails closed with needsAuth
        const unauth = await searchTeaMcpRegistry({ teaHome, registry: "obot", env });
        expect(unauth.ok).toBe(false);
        if (!unauth.ok) expect(unauth.needsAuth).toBe(true);

        // 3. Device-code login for Registry via `startTeaMcpExecLogin`
        let regDeviceCode = "";
        const regLogin = startTeaMcpExecLogin({
          teaHome,
          serverUrl: `${baseUrl}/v0.1/servers`,
          provider: "obot",
          env,
          onProgress: (evt) => {
            if (evt.event === "device_code" && !regDeviceCode) {
              regDeviceCode = evt.userCode;
              approveDeviceCode(evt.userCode);
            }
          },
        });
        const regRes = await regLogin.done;
        expect(regRes.ok).toBe(true);
        expect(regDeviceCode).toMatch(/^TEA-/);

        // 4. Discover & install vMCP (must NOT inherit `credentialProvider`)
        const found = await searchTeaMcpRegistry({ teaHome, registry: "obot", env });
        expect(found.ok).toBe(true);
        expect(await runTeaMcpCommand(["add", "--from-registry", "obot/local.localhost/vmcp1tickets"], repo, env)).toBe(0);
        const cfgLoaded = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: false });
        const installed = cfgLoaded.servers.find((s) => s.name === "obot-tickets");
        expect(installed && "url" in installed.config ? installed.config.credentialProvider : undefined).toBeUndefined();

        // 5. TeaMcpBridgeManager tries to connect vMCP -> independent auth boundary -> `needs-auth`!
        const pi = createMockPi();
        const ext = registerTeaMcpExtension(pi.pi, env);
        const mockCtx = { cwd: repo, hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext;
        await pi.emit("session_start", {}, mockCtx);
        await ext.manager!.waitForAllEnabled(15_000);
        expect(ext.manager!.findServer("obot-tickets")?.state).toBe("needs-auth");

        // 6. Independently sign in vMCP with least-privilege Obot exec scope (`mcpServerIds: ["vmcp1tickets"]`)
        const vmcpLogin = startTeaMcpExecLogin({
          teaHome,
          serverUrl: `${baseUrl}/mcp-connect/vmcp1tickets`,
          provider: "obot",
          env,
          onProgress: (evt) => {
            if (evt.event === "device_code") approveDeviceCode(evt.userCode);
          },
        });
        expect((await vmcpLogin.done).ok).toBe(true);

        expect(await ext.manager!.reconnect("obot-tickets")).toBeUndefined();
        const managed = ext.manager!.findServer("obot-tickets");
        expect(managed?.state).toBe("connected");
        expect(managed?.authGrant).toBe("exec");
        expect(managed?.authProvider).toBe("obot");

        // 7. Log out Registry -> Registry becomes needsAuth, while vMCP tool call STILL succeeds!
        expect(await runTeaMcpCommand(["logout", "obot"], repo, env)).toBe(0);
        const regAfterLogout = await searchTeaMcpRegistry({ teaHome, registry: "obot", env });
        expect(regAfterLogout.ok).toBe(false);
        if (!regAfterLogout.ok) expect(regAfterLogout.needsAuth).toBe(true);

        const tool = pi.tools.get("mcp__obot_tickets__lookup_ticket");
        const callRes = (await tool!.execute("c2", { id: "TEA-99" }, undefined, undefined, mockCtx as unknown as ExtensionToolContext)) as {
          content: Array<{ type: string; text?: string }>;
        };
        expect(callRes.content[0]?.text).toBe("ticket:TEA-99");

        // 8. Sign out vMCP directly (exact-path exec logout, no false shared-origin prompt)
        const vmcpSignOut = await ext.manager!.signOut("obot-tickets");
        expect(vmcpSignOut.ok).toBe(true);
        expect(ext.manager!.findServer("obot-tickets")?.state).toBe("needs-auth");

        await pi.emit("session_shutdown", {}, mockCtx);
      } finally {
        await runTeaMcpCommand(["remove", "obot-tickets"], repo, env);
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
    },
    30_000,
  );
});
