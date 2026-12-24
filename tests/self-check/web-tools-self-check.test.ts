import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { WebAuthStatusLike, WebModelLike, WebModelRegistryLike } from "../../src/core/config/web/auth.js";
import type { WebFetchImpl } from "../../src/core/config/web/providers.js";
import { WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME, validateFetchTargetUrl } from "../../src/core/config/web/tools.js";
import { registerWebToolsExtension } from "../../src/extensions/web-tools-ext.js";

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

class StubRegistry implements WebModelRegistryLike {
  constructor(
    private readonly statuses: Record<string, WebAuthStatusLike>,
    private readonly keys: Record<string, string>,
  ) {}

  getAll(): readonly WebModelLike[] {
    return Object.keys(this.statuses).map((provider) => ({ provider, id: `${provider}-model` }));
  }

  getProviderAuthStatus(provider: string): WebAuthStatusLike {
    return this.statuses[provider] ?? { configured: false };
  }

  async getApiKeyForProvider(provider: string): Promise<string | undefined> {
    return this.keys[provider];
  }
}

function createHarness(options: {
  teaHome: string;
  env?: NodeJS.ProcessEnv;
  withActiveToolsApi?: boolean;
  registry?: WebModelRegistryLike;
  fetchImpl?: WebFetchImpl;
}) {
  const env: NodeJS.ProcessEnv = { TEA_HOME: options.teaHome, ...options.env };
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const notifications: Array<{ message: string; level: string }> = [];
  let activeTools = ["read", "bash", "edit", "write"];

  const pi: Record<string, unknown> = {
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, spec);
    },
  };
  if (options.withActiveToolsApi !== false) {
    pi.getActiveTools = () => [...activeTools];
    pi.setActiveTools = (next: string[]) => {
      activeTools = [...next];
    };
  }

  registerWebToolsExtension(pi as unknown as ExtensionAPI, env, { fetchImpl: options.fetchImpl });

  const makeCtx = (cwd: string): ExtensionContext =>
    ({
      cwd,
      hasUI: true,
      mode: "tui",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      modelRegistry: options.registry,
      ui: {
        notify(message: string, level = "info") {
          notifications.push({ message, level });
        },
      },
    }) as unknown as ExtensionContext;

  return {
    tools,
    commands,
    notifications,
    getActiveTools: () => [...activeTools],
    async emit(event: string, payload: unknown, ctx: ExtensionContext) {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, ctx);
      }
    },
    async runCommand(name: string, args: string, ctx: ExtensionContext) {
      const cmd = commands.get(name);
      if (!cmd) throw new Error(`Missing command ${name}`);
      await cmd.handler(args, ctx);
    },
    makeCtx,
  };
}

describe("web tools extension & /web command", () => {
  it("validates fetch target URLs strictly (rejects non-http(s), credentials, control chars)", () => {
    expect(validateFetchTargetUrl("https://example.com/docs?q=1")).toEqual({
      ok: true,
      url: "https://example.com/docs?q=1",
    });
    expect(validateFetchTargetUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateFetchTargetUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateFetchTargetUrl("https://user:pass@example.com").ok).toBe(false);
    expect(validateFetchTargetUrl("https://example.com/\u001b[31m").ok).toBe(false);
  });

  it("keeps web_search and web_fetch inactive with zero warnings when unconfigured, and tolerates minimal mock harnesses", async () => {
    const teaHome = makeTempDir("tea-web-ext-empty-");
    const cwd = makeTempDir("tea-web-cwd-empty-");

    const h = createHarness({ teaHome, env: {} });
    const searchTool = h.tools.get(WEB_SEARCH_TOOL_NAME);
    const fetchTool = h.tools.get(WEB_FETCH_TOOL_NAME);
    expect(searchTool).toBeDefined();
    expect(fetchTool).toBeDefined();
    expect(searchTool?.defaultActive).toBe(false);
    expect(fetchTool?.defaultActive).toBe(false);
    expect(searchTool?.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(searchTool?.executionMode).toBe("parallel");

    await h.emit("session_start", {}, h.makeCtx(cwd));
    expect(h.getActiveTools()).not.toContain(WEB_SEARCH_TOOL_NAME);
    expect(h.getActiveTools()).not.toContain(WEB_FETCH_TOOL_NAME);
    expect(h.notifications).toEqual([]);

    // Minimal mock harness lacking getActiveTools/setActiveTools/modelRegistry must not throw
    const minimal = createHarness({ teaHome, env: {}, withActiveToolsApi: false, registry: undefined });
    await expect(minimal.emit("session_start", {}, minimal.makeCtx(cwd))).resolves.toBeUndefined();
  });

  it("auto-activates on configured credentials, executes search/fetch, and supports /web off|on|provider idempotently", async () => {
    const teaHome = makeTempDir("tea-web-ext-active-");
    const cwd = makeTempDir("tea-web-cwd-active-");
    const fetchImpl: WebFetchImpl = async (input) => {
      if (String(input).endsWith("/v1/tools/search")) {
        return new Response(
          JSON.stringify({
            results: [{ title: "Tea Docs", url: "https://example.com/tea", summary: "Summary text" }],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ title: "Tea Docs", content: "# Tea\nHello world" }),
        { status: 200 },
      );
    };

    const h = createHarness({
      teaHome,
      env: { DEEPSEEK_API_KEY: ["ds", "test", "key"].join("-") },
      fetchImpl,
    });
    const ctx = h.makeCtx(cwd);

    await h.emit("session_start", {}, ctx);
    expect(h.getActiveTools()).toContain(WEB_SEARCH_TOOL_NAME);
    expect(h.getActiveTools()).toContain(WEB_FETCH_TOOL_NAME);

    // Idempotent on repeated session_start (/reload)
    await h.emit("session_start", {}, ctx);
    expect(h.getActiveTools().filter((n) => n === WEB_SEARCH_TOOL_NAME)).toHaveLength(1);

    // Execute web_search and web_fetch
    const searchRes = await h.tools.get(WEB_SEARCH_TOOL_NAME)!.execute(
      "call-1",
      { query: "tea cli", count: 3 },
      undefined,
      undefined,
      ctx as never,
    );
    expect(searchRes.content[0]).toMatchObject({ type: "text" });
    const searchText = (searchRes.content[0] as { text: string }).text;
    expect(searchText).toContain("Tea Docs");
    expect(searchText).toContain("https://example.com/tea");
    expect(JSON.stringify(searchRes.details)).not.toContain("ds-test-key");

    const fetchRes = await h.tools.get(WEB_FETCH_TOOL_NAME)!.execute(
      "call-2",
      { url: "https://example.com/tea", maxChars: 2000 },
      undefined,
      undefined,
      ctx as never,
    );
    expect((fetchRes.content[0] as { text: string }).text).toContain("Hello world");

    // Toggle off via /web off -> persists to tea.local.json and removes tools immediately
    await h.runCommand("web", "off", ctx);
    expect(h.getActiveTools()).not.toContain(WEB_SEARCH_TOOL_NAME);
    expect(JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8"))).toEqual({
      web: { enabled: false },
    });

    // Toggle back on via /web on
    await h.runCommand("web", "on", ctx);
    expect(h.getActiveTools()).toContain(WEB_SEARCH_TOOL_NAME);
  });

  it("emits a clear startup warning and keeps tools inactive when explicitly enabled without credentials", async () => {
    const teaHome = makeTempDir("tea-web-ext-err-");
    const cwd = makeTempDir("tea-web-cwd-err-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ web: { enabled: true, provider: "deepseek" } }),
    );
    const registry = new StubRegistry({}, {});
    const h = createHarness({ teaHome, env: {}, registry });
    await h.emit("session_start", {}, h.makeCtx(cwd));

    expect(h.getActiveTools()).not.toContain(WEB_SEARCH_TOOL_NAME);
    expect(h.notifications.some((n) => n.level === "warning" && n.message.includes("deepseek"))).toBe(true);
    expect(h.notifications.some((n) => n.message.includes("[web] [web]"))).toBe(false);
  });

  it("allows /web provider auto in Layer 3 to clear a Layer 2 web.provider override", async () => {
    const teaHome = makeTempDir("tea-web-ext-l2clear-");
    const cwd = makeTempDir("tea-web-cwd-l2clear-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ web: { provider: "kimi" } }),
    );
    const h = createHarness({ teaHome, env: { DEEPSEEK_API_KEY: "ds-key-123" } });
    const ctx = h.makeCtx(cwd);

    // Initially Layer 2 forces kimi (missing key) -> error and inactive
    await h.emit("session_start", {}, ctx);
    expect(h.getActiveTools()).not.toContain(WEB_SEARCH_TOOL_NAME);

    // Running /web provider auto writes explicit null to Layer 3 and falls back to DeepSeek auto-activation
    await h.runCommand("web", "provider auto", ctx);
    expect(h.getActiveTools()).toContain(WEB_SEARCH_TOOL_NAME);
    expect(h.notifications.at(-1)?.message).toContain("provider=deepseek");
  });
});
