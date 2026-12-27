import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { runTeaMcpCommand } from "../../src/cli/mcp-command.js";
import { resolveBundledToolBinary } from "../../src/core/config/bundled-tools.js";
import { ensureTeaMcpSession } from "../../src/core/config/mcp/bridge-cli.js";
import { loadNativeMcpConfig } from "../../src/core/config/mcp/config.js";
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
