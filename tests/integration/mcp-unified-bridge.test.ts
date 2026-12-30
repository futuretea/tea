import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  PendingNamespace,
  ToolDefinition,
  ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { runTeaMcpCommand } from "../../src/cli/mcp-command.js";
import { resolveBundledToolBinary } from "../../src/core/config/bundled-tools.js";
import {
  ensureTeaMcpSession,
  loginTeaMcpBearer,
  queryTeaMcpAuthProfiles,
  queryTeaMcpSessions,
} from "../../src/core/config/mcp/bridge-cli.js";
import { loadNativeMcpConfig } from "../../src/core/config/mcp/config.js";
import { startTeaMcpExecLogin } from "../../src/core/config/mcp/provider-cli.js";
import { searchTeaMcpRegistry } from "../../src/core/config/mcp/registry-cli.js";
import { buildEnsureInputFromEntry, resolveTeaMcpChildEnv } from "../../src/core/config/mcp/session-key.js";
import type { FooterThemeAdapter } from "../../src/core/tui/tui-primitives.js";
import { registerTeaMcpExtension } from "../../src/extensions/session/mcp/index.js";
import { TeaMcpPanel } from "../../src/extensions/session/mcp/panel-host.js";
import {
  type ManagedMcpServer,
  createMcpToolRegistryState,
  registerManagedPendingNamespace,
} from "../../src/extensions/session/mcp/tool-adapter.js";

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

function resolveLifecycleTeaMcpBin(): { readonly bin: string; readonly supportsBoolishNoPrompt: boolean } | undefined {
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const explicit = process.env.TEA_MCP_BIN?.trim();
  const candidates: string[] = explicit
    ? [explicit]
    : [
        resolve("..", "tea-mcp", "target", "debug", `tea-mcp${exeSuffix}`),
        resolve("..", "tea-mcp", "target", "release", `tea-mcp${exeSuffix}`),
      ];
  if (!explicit) {
    const bundled = resolveBundledToolBinary("tea-mcp", process.env);
    if (bundled && bundled.prefixArgs.length === 0) candidates.push(bundled.command);
  }

  const probeHome = mkdtempSync(join(tmpdir(), "tea-mcp-probe-"));
  try {
    let fallback: { readonly bin: string; readonly supportsBoolishNoPrompt: boolean } | undefined;
    for (const bin of candidates) {
      if (!existsSync(bin)) continue;
      // Probe a real subcommand (not --version, which short-circuits before parsing env flags in clap).
      const boolishProbe = spawnSync(bin, ["session", "list", "--json"], {
        env: { ...process.env, TEA_MCP_HOME: probeHome, TEA_MCP_NO_PROMPT: "1" },
        encoding: "utf8",
        timeout: 5_000,
      });
      if (boolishProbe.status === 0) {
        return { bin, supportsBoolishNoPrompt: true };
      }
      if (!fallback) {
        const regProbe = spawnSync(bin, ["registry", "--help"], { encoding: "utf8", timeout: 5_000 });
        if (regProbe.status === 0) {
          fallback = { bin, supportsBoolishNoPrompt: false };
        }
      }
    }
    return fallback;
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

async function waitForPanelText(
  panel: TeaMcpPanel,
  predicate: (rendered: string) => boolean,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = panel.render(110).join("\n");
    if (predicate(text)) return text;
    await new Promise((r) => setTimeout(r, 30));
  }
  return panel.render(110).join("\n");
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
  const pendingNamespaces = new Map<string, PendingNamespace>();
  const registeredPendingNames: string[] = [];
  // Simulate Pi 1.12.0 built-in codemode (reachesTools: () => []) and tool_search (reachesTools: () => "all")
  tools.set("codemode", { name: "codemode", reachesTools: () => [] } as unknown as ToolDefinition<any, any>);
  tools.set("tool_search", { name: "tool_search", reachesTools: () => "all" } as unknown as ToolDefinition<any, any>);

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
    registerPendingNamespace(namespace: ToolNamespace, ready: Promise<void>) {
      registeredPendingNames.push(namespace.name);
      const entry: PendingNamespace = { namespace, ready: ready.then(() => undefined) };
      pendingNamespaces.set(namespace.name, entry);
      const end = () => {
        if (pendingNamespaces.get(namespace.name) === entry) pendingNamespaces.delete(namespace.name);
      };
      entry.ready.then(end, end);
    },
    getPendingNamespaces() {
      return [...pendingNamespaces.values()];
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

  return { pi, commands, tools, activeTools, pendingNamespaces, registeredPendingNames, emit };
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

describe("Pi 1.12.0 codemode pending namespace registration", () => {
  it("declares pending namespaces for connecting indirect servers and rejects with failure or sign-in reason", async () => {
    const mock = createMockPi();
    const state = createMcpToolRegistryState();

    // 1. Connecting codemode server registers a pending namespace and resolves once connected
    let finishConnect!: () => void;
    const okAttempt = new Promise<void>((resolvePromise) => { finishConnect = resolvePromise; });
    const okServer: ManagedMcpServer = {
      entry: { name: "docs", config: { command: "echo", exposure: "codemode" }, source: "mcp.json", scope: "global" },
      sessionName: "s-docs",
      state: "connecting",
      tools: [],
      hasResources: false,
    };
    registerManagedPendingNamespace(mock.pi, state, okServer, okAttempt);
    expect(mock.pi.getPendingNamespaces().map((p) => p.namespace.name)).toEqual(["mcp__docs"]);
    const okReady = mock.pi.getPendingNamespaces()[0]!.ready;
    okServer.state = "connected";
    finishConnect();
    await expect(okReady).resolves.toBeUndefined();
    expect(mock.pi.getPendingNamespaces()).toEqual([]);

    // 2. Failed or needs-auth connection rejects pending namespace with actionable guidance
    let finishAuth!: () => void;
    const authAttempt = new Promise<void>((resolvePromise) => { finishAuth = resolvePromise; });
    const authServer: ManagedMcpServer = {
      entry: { name: "linear", config: { url: "https://mcp.linear.app", exposure: "codemode" }, source: "mcp.json", scope: "global" },
      sessionName: "s-linear",
      state: "connecting",
      tools: [],
      hasResources: false,
    };
    registerManagedPendingNamespace(mock.pi, state, authServer, authAttempt);
    const authReady = mock.pi.getPendingNamespaces()[0]!.ready;
    authServer.state = "needs-auth";
    finishAuth();
    await expect(authReady).rejects.toThrow("/mcp login linear");

    let finishFail!: () => void;
    const failAttempt = new Promise<void>((resolvePromise) => { finishFail = resolvePromise; });
    const failServer: ManagedMcpServer = {
      entry: { name: "broken", config: { command: "false", exposure: "deferred" }, source: "mcp.json", scope: "global" },
      sessionName: "s-broken",
      state: "connecting",
      tools: [],
      hasResources: false,
    };
    registerManagedPendingNamespace(mock.pi, state, failServer, failAttempt);
    const failReady = mock.pi.getPendingNamespaces()[0]!.ready;
    failServer.state = "failed";
    failServer.error = "connection refused\nstack line 2";
    finishFail();
    await expect(failReady).rejects.toThrow("connection refused");

    // 3. Empty/ANSI server.error sanitizes and falls back to "unknown error"; superseded attempts chain to reconnect
    let finishSanitized!: () => void;
    const sanitizedAttempt = new Promise<void>((resolvePromise) => { finishSanitized = resolvePromise; });
    const sanitizedServer: ManagedMcpServer = {
      entry: { name: "ansi", config: { command: "false", exposure: "codemode" }, source: "mcp.json", scope: "global" },
      sessionName: "s-ansi",
      state: "connecting",
      tools: [],
      hasResources: false,
    };
    registerManagedPendingNamespace(mock.pi, state, sanitizedServer, sanitizedAttempt);
    const sanitizedReady = mock.pi.getPendingNamespaces()[0]!.ready;
    sanitizedServer.state = "failed";
    sanitizedServer.error = "\x1b[31mboom\x1b[0m";
    finishSanitized();
    await expect(sanitizedReady).rejects.toThrow(/^boom$/);

    let finishEmpty!: () => void;
    const emptyAttempt = new Promise<void>((resolvePromise) => { finishEmpty = resolvePromise; });
    const emptyServer: ManagedMcpServer = {
      entry: { name: "emptyerr", config: { command: "false", exposure: "codemode" }, source: "mcp.json", scope: "global" },
      sessionName: "s-emptyerr",
      state: "connecting",
      tools: [],
      hasResources: false,
    };
    registerManagedPendingNamespace(mock.pi, state, emptyServer, emptyAttempt);
    const emptyReady = mock.pi.getPendingNamespaces()[0]!.ready;
    emptyServer.state = "failed";
    emptyServer.error = "";
    finishEmpty();
    await expect(emptyReady).rejects.toThrow("unknown error");

    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const firstAttempt = new Promise<void>((resolvePromise) => { finishFirst = resolvePromise; });
    const secondAttempt = new Promise<void>((resolvePromise) => { finishSecond = resolvePromise; });
    const token1 = Symbol("a1");
    const token2 = Symbol("a2");
    const reconnServer: ManagedMcpServer = {
      entry: { name: "reconn", config: { command: "echo", exposure: "codemode" }, source: "mcp.json", scope: "global" },
      sessionName: "s-reconn",
      state: "connecting",
      tools: [],
      hasResources: false,
      attempt: token1,
      ready: firstAttempt,
    };
    registerManagedPendingNamespace(mock.pi, state, reconnServer, firstAttempt, token1);
    const firstPending = mock.pi.getPendingNamespaces()[0]!.ready;
    reconnServer.attempt = token2;
    reconnServer.ready = secondAttempt;
    registerManagedPendingNamespace(mock.pi, state, reconnServer, secondAttempt, token2);
    let firstSettled = false;
    void firstPending.then(() => { firstSettled = true; }, () => { firstSettled = true; });
    finishFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(firstSettled).toBe(false);
    reconnServer.state = "connected";
    finishSecond();
    await expect(firstPending).resolves.toBeUndefined();

    // 4. Direct-only servers do not register as pending namespaces
    const directServer: ManagedMcpServer = {
      entry: { name: "direct-only", config: { command: "echo", exposure: "direct" }, source: "mcp.json", scope: "global" },
      sessionName: "s-direct",
      state: "connecting",
      tools: [],
      hasResources: false,
    };
    registerManagedPendingNamespace(mock.pi, state, directServer, Promise.resolve());
    expect(mock.registeredPendingNames).not.toContain("mcp__direct_only");
  });

  it("deduplicates pending namespaces in before_agent_start, skips codemode wait, and aborts pending connect on disable", async () => {
    const teaHome = makeTempDir("tea-pending-abort-home-");
    const repo = makeTempDir("tea-pending-abort-repo-");
    const slowBin = join(teaHome, "slow-tea-mcp.mjs");
    writeFileSync(
      slowBin,
      `#!/usr/bin/env node
if (process.argv.includes("--help") || process.argv.includes("--version")) {
  console.log("tea-mcp 0.2.0");
  process.exit(0);
}
// Hang session ensure until killed by per-attempt AbortSignal.
setInterval(() => {}, 60_000);
`,
      "utf8",
    );
    chmodSync(slowBin, 0o755);
    writeFileSync(
      join(teaHome, "mcp.json"),
      JSON.stringify({ mcpServers: { slow: { command: "echo", exposure: "codemode" } } }, null, 2),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = { ...process.env, TEA_HOME: teaHome, TEA_MCP_BIN: slowBin };
    const mock = createMockPi();
    const { active, manager } = registerTeaMcpExtension(mock.pi, env);
    expect(active).toBe(true);
    expect(manager).toBeDefined();
    try {
      const ctx = { cwd: repo, hasUI: false } as unknown as ExtensionContext;
      await mock.emit("session_start", {}, ctx);
      // Wait for startSession to spawn the background connect attempt
      await new Promise((r) => setTimeout(r, 80));
      const pending = mock.pi.getPendingNamespaces();
      expect(pending.map((p) => p.namespace.name)).toEqual(["mcp__slow"]);
      const pendingReady = pending[0]!.ready;

      // before_agent_start excludes still-connecting pending namespaces from sections.mcp_servers when codemode is present
      const sections: Record<string, string | undefined> = { codemode: "enabled" };
      await mock.emit("before_agent_start", { systemPromptOptions: { sections } }, ctx);
      expect(sections.mcp_servers).toBeUndefined();

      // codemode tool_call (reachesTools: () => []) does NOT block on slow connecting server
      const codemodeStart = Date.now();
      await mock.emit("tool_call", { toolName: "codemode", input: { code: "return 1;" } }, ctx);
      expect(Date.now() - codemodeStart).toBeLessThan(1_000);

      // tool_search tool_call (reachesTools: () => "all") DOES wait until cancelled by AbortSignal
      const toolSearchAbort = new AbortController();
      let toolSearchDone = false;
      const toolSearchPromise = mock
        .emit("tool_call", { toolName: "tool_search", input: { query: "slow" } }, { ...ctx, signal: toolSearchAbort.signal })
        .then(() => { toolSearchDone = true; });
      await new Promise((r) => setTimeout(r, 40));
      expect(toolSearchDone).toBe(false);
      toolSearchAbort.abort();
      await toolSearchPromise;
      expect(toolSearchDone).toBe(true);

      // Disabling a connecting server immediately aborts its in-flight ensure and rejects/removes the pending namespace
      const disableStart = Date.now();
      const err = await manager!.setEnabled("slow", false);
      expect(err).toBeUndefined();
      await expect(pendingReady).rejects.toThrow("server is disabled");
      expect(Date.now() - disableStart).toBeLessThan(3_000);
      expect(mock.pi.getPendingNamespaces()).toEqual([]);
    } finally {
      await manager!.shutdown();
    }
  });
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
      // Connecting codemode server registers a pending namespace before connection settles
      expect(firstPi.registeredPendingNames).toContain("mcp__demo");
      await firstExt.manager!.waitForAllEnabled(15_000);
      expect(firstPi.pi.getPendingNamespaces()).toEqual([]);

      // Verify prompt section, codemode auto-activation, and tool metadata
      const promptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
      await firstPi.emit("before_agent_start", promptEvent, mockCtx);
      expect(promptEvent.systemPromptOptions.sections.mcp_servers).toContain("mcp__demo (codemode)");
      expect(firstPi.activeTools.has("codemode")).toBe(true);

      const echoTool = firstPi.tools.get("mcp__demo__echo");
      expect(echoTool).toBeDefined();
      // Pi 1.12.0 maps codemode -> deferred so createCodemodeSection lists only the namespace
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

  const lifecycleTarget = resolveLifecycleTeaMcpBin();

  it.skipIf(!lifecycleTarget || process.platform === "win32")(
    "completes full closed-loop lifecycle across tea & tea-mcp without manual CLI, restart, or /reload: Catalog install -> guided auth -> 9 tools -> external CLI sync -> disable/enable/logout/uninstall + TEA_MCP_NO_PROMPT",
    async () => {
      const registryToken = "ok1-reg-only-token-isolated";
      const vmcpToken = "ok1-siem-vmcp-only-token";
      let baseUrl = "";
      const siemTools = Array.from({ length: 9 }, (_, i) => ({
        name: `siem_query_${i + 1}`,
        description: `Read-only SIEM query ${i + 1}`,
        inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        annotations: { readOnlyHint: true },
      }));

      const server = createServer((req, res) => {
        const urlPath = (req.url ?? "").split("?")[0] ?? "";
        const auth = req.headers.authorization ?? "";
        const entryJson = {
          server: {
            name: "local.localhost/vmcp1siem",
            title: "SIEM",
            description: "Security log analytics vMCP",
            version: "latest",
            remotes: [{ type: "streamable-http", url: `${baseUrl}/mcp-connect/vmcp1siem` }],
          },
        };
        if (req.method === "GET" && (urlPath === "/v0.1/servers" || urlPath.startsWith("/v0.1/servers/"))) {
          if (auth !== `Bearer ${registryToken}`) {
            res.writeHead(401, { "Content-Type": "text/plain" });
            res.end("registry unauthorized");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(urlPath === "/v0.1/servers" ? JSON.stringify({ servers: [entryJson] }) : JSON.stringify(entryJson));
          return;
        }
        if (urlPath === "/mcp-connect/vmcp1siem") {
          // Strict least-privilege isolation: registry token MUST NOT unlock standalone vMCP!
          if (auth !== `Bearer ${vmcpToken}`) {
            res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="SIEM-vMCP"' });
            res.end("vmcp unauthorized");
            return;
          }
          if (req.method === "GET") { res.writeHead(405, { Allow: "POST, DELETE" }); res.end(); return; }
          if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
          if (req.method === "POST") {
            let body = "";
            req.on("data", (c) => { body += String(c); });
            req.on("end", () => {
              const rpc = JSON.parse(body || "{}") as {
                id?: unknown;
                method?: string;
                params?: { name?: string; arguments?: { q?: string } };
              };
              if (rpc.id === undefined) { res.writeHead(202); res.end(); return; }
              if (rpc.method === "initialize") {
                res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "siem-e2e-sess" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    protocolVersion: "2025-11-25",
                    capabilities: { tools: {} },
                    serverInfo: { name: "mock-siem-vmcp", version: "1.0.0" },
                  },
                }));
                return;
              }
              if (rpc.method === "tools/list") {
                res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "siem-e2e-sess" });
                res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: siemTools } }));
                return;
              }
              if (rpc.method === "tools/call") {
                res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "siem-e2e-sess" });
                res.end(JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: `${rpc.params?.name ?? ""}:${rpc.params?.arguments?.q ?? ""}` }] },
                }));
                return;
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "unknown method" } }));
            });
            return;
          }
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const teaHome = makeTempDir("tea-closed-loop-home-");
      const repo = makeTempDir("tea-closed-loop-repo-");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TEA_HOME: teaHome,
        TEA_MCP_BIN: lifecycleTarget!.bin,
        TEA_MCP_CREDENTIAL_STORE: "encrypted-file",
        TEA_MCP_STORE_PASSPHRASE: "tea-closed-loop-e2e-pass",
        TEA_MCP_NO_PROMPT: lifecycleTarget!.supportsBoolishNoPrompt ? "1" : "true",
      };
      delete env.CI;

      const plainTheme: FooterThemeAdapter = { fg: (_c, text) => text, bold: (text) => text };
      const pi = createMockPi();
      const ext = registerTeaMcpExtension(pi.pi, env);
      expect(ext.active).toBe(true);
      const manager = ext.manager!;
      const notifications: string[] = [];
      const mockCtx = {
        cwd: repo,
        hasUI: false,
        ui: { notify: (msg: string) => { notifications.push(msg); } },
      } as unknown as ExtensionContext;
      const mockToolCtx = mockCtx as unknown as ExtensionToolContext;

      try {
        // 1. Register Obot Registry and store Registry-only credential at exact registry endpoint
        expect(await runTeaMcpCommand(["registry", "add", "obot", baseUrl], repo, env)).toBe(0);
        const regLogin = await loginTeaMcpBearer({
          teaHome,
          serverUrl: `${baseUrl}/v0.1/servers`,
          token: registryToken,
          env,
        });
        expect(regLogin.ok).toBe(true);

        // Start Tea session (zero servers configured initially)
        await pi.emit("session_start", {}, mockCtx);

        // 2. Open /mcp Catalog TUI -> install SIEM vMCP -> auto-connect hits 401 -> guided Auth opens -> exact-URL Bearer login -> 9 tools register IMMEDIATELY!
        const tui = { requestRender: () => {}, terminal: { rows: 30 } };
        const panel = new TeaMcpPanel(manager, tui, plainTheme, teaHome, () => {}, { initialMode: "catalog" });
        try {
          await waitForPanelText(panel, (t) => t.includes("SIEM") && t.includes("[available]"));
          panel.handleInput("\r");

          // Guided auth opens automatically because Registry token does NOT unlock standalone vMCP!
          const guided = await waitForPanelText(panel, (t) => t.includes("Sign in: siem") && t.includes("sign-in required"));
          expect(guided).toContain("MCP Sign-In Method");
          expect(manager.findServer("siem")?.state).toBe("needs-auth");

          // Choose Bearer (2), press Tab to toggle to Exact URL only (not shared origin!), enter vMCP token and press Enter
          panel.handleInput("2");
          panel.handleInput("\t");
          const exactView = panel.render(110).join("\n");
          expect(exactView).toContain("[ ] Exact URL only");
          panel.handleInput(vmcpToken);
          panel.handleInput("\r");

          const afterSignIn = await waitForPanelText(panel, (t) =>
            t.includes("Signed in and connected") && t.includes("9 tools ready"),
          );
          expect(afterSignIn).toContain("siem [connected]");
        } finally {
          panel.dispose();
        }

        // Verify ALL 9 tools are immediately registered & callable in Pi WITHOUT restart or /reload!
        const registeredSiemTools = [...pi.tools.values()].filter(
          (t) => t.name.startsWith("mcp__siem__") && t.exposure !== "hidden",
        );
        expect(registeredSiemTools).toHaveLength(9);

        const sections1: Record<string, string | undefined> = {};
        await pi.emit("before_agent_start", { systemPromptOptions: { sections: sections1 } }, mockCtx);
        expect(sections1.mcp_servers).toContain("mcp__siem (codemode)");
        expect(pi.activeTools.has("codemode")).toBe(true);

        const call1 = (await pi.tools.get("mcp__siem__siem_query_1")!.execute(
          "c1",
          { q: "alert-1" },
          undefined,
          undefined,
          mockToolCtx,
        )) as { content: Array<{ type: string; text?: string }> };
        expect(call1.content[0]?.text).toBe("siem_query_1:alert-1");

        // 3. Verify TEA_MCP_NO_PROMPT works cleanly through full `tea mcp list --json` -> real `tea-mcp` binary (real connected status!)
        const listOut = spawnSync(
          lifecycleTarget!.bin,
          ["session", "list", "--json"],
          { env: resolveTeaMcpChildEnv(teaHome, env), encoding: "utf8", timeout: 10_000 },
        );
        expect(listOut.status).toBe(0);
        expect(listOut.stdout).toContain('"live"');
        let cliListStdout = "";
        const origWrite = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: unknown) => { cliListStdout += String(chunk); return true; }) as typeof process.stdout.write;
        let cliListCode = -1;
        try {
          cliListCode = await runTeaMcpCommand(["list", "--json"], repo, env);
        } finally {
          process.stdout.write = origWrite;
        }
        expect(cliListCode).toBe(0);
        const cliListPayload = JSON.parse(cliListStdout) as {
          servers: Array<{ name: string; status: string; bridgeStatus: string; authStatus: string }>;
          errors: string[];
        };
        expect(cliListPayload.errors).toEqual([]);
        expect(cliListPayload.servers.find((s) => s.name === "siem")).toMatchObject({
          status: "connected",
          bridgeStatus: "live",
          authStatus: "authorized",
        });

        // 4. Simulate Feedback #4: Running Agent is stuck in `needs-auth` (0 tools), then user logs in & connects via CLI externally
        const signedOut = await manager.signOut("siem");
        expect(signedOut.ok).toBe(true);
        expect(manager.findServer("siem")?.state).toBe("needs-auth");
        expect([...pi.tools.values()].filter((t) => t.name.startsWith("mcp__siem__") && t.exposure !== "hidden")).toHaveLength(0);

        // External CLI logs in and ensures live bridge (simulating separate terminal CLI)
        const cliReLogin = await loginTeaMcpBearer({
          teaHome,
          serverUrl: `${baseUrl}/mcp-connect/vmcp1siem`,
          token: vmcpToken,
          env,
        });
        expect(cliReLogin.ok).toBe(true);
        const loadedCfg = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: false });
        const siemEntry = loadedCfg.servers.find((s) => s.name === "siem")!;
        const ensuredExternal = await ensureTeaMcpSession({
          teaHome,
          input: buildEnsureInputFromEntry(siemEntry, repo, env).input,
          env,
        });
        expect(ensuredExternal.ok).toBe(true);

        // Running Agent starts next turn (codemode already generated its prompt before reconciliation -> sections.codemode has no mcp__siem yet!)
        const sectionsReconciled: Record<string, string | undefined> = { codemode: "namespaces: (none)" };
        await pi.emit("before_agent_start", { systemPromptOptions: { sections: sectionsReconciled } }, mockCtx);
        // Zero manual /mcp reconnect, zero restart, zero /reload -> all 9 tools are automatically back & announced on THIS turn!
        expect(manager.findServer("siem")?.state).toBe("connected");
        expect([...pi.tools.values()].filter((t) => t.name.startsWith("mcp__siem__") && t.exposure !== "hidden")).toHaveLength(9);
        expect(sectionsReconciled.mcp_servers).toContain("mcp__siem (codemode)");

        const call2 = (await pi.tools.get("mcp__siem__siem_query_9")!.execute(
          "c2",
          { q: "after-cli-sync" },
          undefined,
          undefined,
          mockToolCtx,
        )) as { content: Array<{ type: string; text?: string }> };
        expect(call2.content[0]?.text).toBe("siem_query_9:after-cli-sync");

        // 5. Full slash lifecycle: /mcp disable -> /mcp enable -> /mcp logout -> re-auth -> /mcp TUI uninstall (x -> y)
        const mcpCmd = pi.commands.get("mcp")!;
        await mcpCmd.handler("disable siem", mockCtx);
        expect(manager.findServer("siem")?.state).toBe("disabled");
        expect([...pi.tools.values()].filter((t) => t.name.startsWith("mcp__siem__") && t.exposure !== "hidden")).toHaveLength(0);

        await mcpCmd.handler("enable siem", mockCtx);
        expect(manager.findServer("siem")?.state).toBe("connected");
        expect([...pi.tools.values()].filter((t) => t.name.startsWith("mcp__siem__") && t.exposure !== "hidden")).toHaveLength(9);

        await mcpCmd.handler("logout siem", mockCtx);
        expect(manager.findServer("siem")?.state).toBe("needs-auth");
        // mcp.json still retains the server entry on logout!
        expect(loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: false }).servers.some((s) => s.name === "siem")).toBe(true);

        // Re-login & reconnect before testing TUI uninstall
        expect((await loginTeaMcpBearer({ teaHome, serverUrl: `${baseUrl}/mcp-connect/vmcp1siem`, token: vmcpToken, env })).ok).toBe(true);
        expect(await manager.reconnect("siem")).toBeUndefined();
        expect(manager.findServer("siem")?.state).toBe("connected");

        // Uninstall via /mcp TUI (`x` -> `y`): removes mcp.json, stops bridge, hides all 9 tools, KEEPS Keychain credentials!
        const panel2 = new TeaMcpPanel(manager, tui, plainTheme, teaHome, () => {}, { initialMode: "list" });
        try {
          panel2.handleInput("x");
          await waitForPanelText(panel2, (t) => t.includes("Confirm Uninstall MCP Server"));
          panel2.handleInput("y");
          await waitForPanelText(panel2, (t) => t.includes('Uninstalled "siem" (Keychain credentials kept)'));
        } finally {
          panel2.dispose();
        }

        expect(manager.findServer("siem")).toBeUndefined();
        expect(loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: false }).servers.some((s) => s.name === "siem")).toBe(false);
        expect([...pi.tools.values()].filter((t) => t.name.startsWith("mcp__siem__") && t.exposure !== "hidden")).toHaveLength(0);

        // Bridge is closed AND Keychain credentials are preserved (distinct from logout!)
        const sessAfterUninstall = await queryTeaMcpSessions({ teaHome, env });
        expect(sessAfterUninstall.ok).toBe(true);
        if (sessAfterUninstall.ok) {
          expect(sessAfterUninstall.sessions.some((s) => s.name === "siem" && s.status === "live")).toBe(false);
        }
        const profilesAfterUninstall = await queryTeaMcpAuthProfiles({ teaHome, env });
        expect(profilesAfterUninstall.ok).toBe(true);
        if (profilesAfterUninstall.ok) {
          expect(profilesAfterUninstall.profiles.some((p) => p.serverUrl === `${baseUrl}/mcp-connect/vmcp1siem`)).toBe(true);
        }

        // Agent prompt no longer advertises removed server without restart or /reload
        const sectionsAfterUninstall: Record<string, string | undefined> = {};
        await pi.emit("before_agent_start", { systemPromptOptions: { sections: sectionsAfterUninstall } }, mockCtx);
        expect(sectionsAfterUninstall.mcp_servers).toBeUndefined();

        await pi.emit("session_shutdown", {}, mockCtx);
      } finally {
        await runTeaMcpCommand(["remove", "siem"], repo, env).catch(() => undefined);
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
    },
    45_000,
  );
});
