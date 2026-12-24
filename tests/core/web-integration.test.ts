import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReport, buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { createBtwSideSession } from "../../src/core/btw/side-session.js";
import { createDefaultWebConfig } from "../../src/core/config/web/config.js";
import {
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  createActiveWebToolsForChildSession,
} from "../../src/core/config/web/tools.js";
import { evaluateToolCallGuardrail } from "../../src/core/guardrails.js";
import { summarizeSubagentToolInput } from "../../src/core/subagent-activity.js";
import { runSubagent } from "../../src/core/subagent-policy.js";
import {
  classifyToolCategory,
  extractToolTargetLabel,
  formatGroupedToolBulletLine,
} from "../../src/extensions/tui/tool-timeline-format.js";
import { formatToolWorkingLabel } from "../../src/extensions/working-status-ext.js";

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

async function createOfflineRuntime(agentDir: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = runtime.getModels()[0];
  if (!model) throw new Error("Expected at least one builtin model in Pi ModelRuntime");
  await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
  return { runtime, model };
}

function makeOfflineStreamFn(reply = "done") {
  return (modelArg: unknown) => {
    const mod = (modelArg ?? {}) as { api?: string; provider?: string; id?: string };
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: reply }],
      api: mod.api ?? "openai-completions",
      provider: mod.provider ?? "deepseek",
      model: mod.id ?? "deepseek-chat",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "done", reason: "stop", message: msg };
      },
      result: async () => msg,
    };
  };
}

describe("web tools cross-module integration", () => {
  it("allows web_search and web_fetch under /readonly and /plan mode via readOnlyHint", () => {
    const guardrails = { readonly: true, gitWriteAuth: false, secretDrop: true, protectedPaths: [] };
    const searchDecision = evaluateToolCallGuardrail(
      {
        toolName: WEB_SEARCH_TOOL_NAME,
        input: { query: "tea docs" },
        toolAnnotations: { readOnlyHint: true },
      },
      guardrails,
      {
        readonlyModeEnabled: true,
        gitWriteAuthorizedOnce: false,
        planMode: { active: true, allowPlanFileWrite: false },
      },
    );
    expect(searchDecision.action).toBe("allow");

    const fetchDecision = evaluateToolCallGuardrail(
      {
        toolName: WEB_FETCH_TOOL_NAME,
        input: { url: "https://example.com" },
        toolAnnotations: { readOnlyHint: true },
      },
      guardrails,
      {
        readonlyModeEnabled: true,
        gitWriteAuthorizedOnce: false,
        planMode: { active: true, allowPlanFileWrite: false },
      },
    );
    expect(fetchDecision.action).toBe("allow");
  });

  it("injects web_search and web_fetch into readonly subagent and /btw ask only when active", async () => {
    const teaHome = makeTempDir("tea-web-child-home-");
    const cwd = makeTempDir("tea-web-child-cwd-");
    const activeTools = createActiveWebToolsForChildSession({
      config: createDefaultWebConfig(),
      env: { DEEPSEEK_API_KEY: "ds-key" },
    });
    expect(activeTools.map((t) => t.name)).toEqual([WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME]);

    const inactiveTools = createActiveWebToolsForChildSession({
      config: createDefaultWebConfig(),
      env: {},
    });
    expect(inactiveTools).toEqual([]);

    const { runtime, model } = await createOfflineRuntime(teaHome);

    let seenSubagentTools: string[] = [];
    const subRes = await runSubagent({
      prompt: "inspect",
      cwd,
      agentDir: teaHome,
      capability: "readonly",
      model,
      modelRuntime: runtime,
      extraReadonlyTools: activeTools,
      streamFn: makeOfflineStreamFn("subagent ok"),
      onSessionCreated: (info) => {
        seenSubagentTools = info.activeTools;
      },
    });
    expect(subRes.status).toBe("completed");
    expect(subRes.mutated).toBe(false);
    expect(seenSubagentTools).toContain(WEB_SEARCH_TOOL_NAME);
    expect(seenSubagentTools).toContain(WEB_FETCH_TOOL_NAME);

    const btwActive = await createBtwSideSession({
      cwd,
      agentDir: teaHome,
      mode: "readonly",
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      extraReadonlyTools: activeTools,
      streamFn: makeOfflineStreamFn("btw ok"),
    });
    expect(btwActive.getActiveToolNames()).toContain(WEB_SEARCH_TOOL_NAME);
    expect(btwActive.getActiveToolNames()).toContain(WEB_FETCH_TOOL_NAME);
    btwActive.dispose();

    const btwInactive = await createBtwSideSession({
      cwd,
      agentDir: teaHome,
      mode: "readonly",
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn: makeOfflineStreamFn("btw ok"),
    });
    expect(btwInactive.getActiveToolNames()).not.toContain(WEB_SEARCH_TOOL_NAME);
    btwInactive.dispose();
  });

  it("reports doctor webCheck accurately and avoids duplicate blockingIssues on web config errors", async () => {
    const teaHome = makeTempDir("tea-web-doc-home-");
    const cwd = makeTempDir("tea-web-doc-cwd-");
    const cleanEnv: NodeJS.ProcessEnv = { TEA_HOME: teaHome, PATH: process.env.PATH };

    const syncEmpty = buildDoctorReport(cwd, cleanEnv);
    expect(syncEmpty.webCheck.status).toBe("unconfigured");
    expect(syncEmpty.webCheck.ok).toBe(true);

    const asyncActive = await buildDoctorReportAsync(cwd, { ...cleanEnv, DEEPSEEK_API_KEY: "ds-123" });
    expect(asyncActive.webCheck.status).toBe("active");
    expect(asyncActive.webCheck.provider).toBe("deepseek");

    // Explicit enabled=true without credentials blocks in async doctor
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ web: { enabled: true, provider: "deepseek" } }),
    );
    const asyncMissingKey = await buildDoctorReportAsync(cwd, cleanEnv);
    expect(asyncMissingKey.webCheck.status).toBe("error");
    expect(asyncMissingKey.webCheck.ok).toBe(false);
    expect(asyncMissingKey.blockingIssues.some((i) => i.startsWith("Web search:"))).toBe(true);

    // Invalid web config error must appear once in blockingIssues (via config.errors), not duplicated
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ web: { provider: "invalid-vendor" } }),
    );
    const asyncInvalidCfg = await buildDoctorReportAsync(cwd, cleanEnv);
    expect(asyncInvalidCfg.webCheck.status).toBe("error");
    expect(asyncInvalidCfg.webCheck.fromConfigError).toBe(true);
    const webIssues = asyncInvalidCfg.blockingIssues.filter((i) => i.includes("web.provider"));
    expect(webIssues).toHaveLength(1);

    // Doctor with models.json present but NO auth.json must stay strictly read-only (never create auth.json or models-store.json)
    const roHome = makeTempDir("tea-web-doc-ro-");
    writeFileSync(join(roHome, "models.json"), JSON.stringify({ providers: {} }));
    const roReport = await buildDoctorReportAsync(cwd, { TEA_HOME: roHome, PATH: process.env.PATH });
    expect(roReport.webCheck.status).toBe("unconfigured");
    expect(existsSync(join(roHome, "auth.json"))).toBe(false);
    expect(existsSync(join(roHome, "models-store.json"))).toBe(false);
  });

  it("preserves parent regional piProviderId (moonshotai-cn) and parent registry inside child sessions", async () => {
    const requestedUrls: string[] = [];
    class RegionalRegistry {
      getAll() {
        return [
          { provider: "moonshotai", id: "kimi-k2.6", baseUrl: "https://api.moonshot.ai/v1" },
          { provider: "moonshotai-cn", id: "kimi-k2.6", baseUrl: "https://api.moonshot.cn/v1" },
        ];
      }
      getProviderAuthStatus(provider: string) {
        if (provider === "moonshotai" || provider === "moonshotai-cn") {
          return { configured: true, source: "stored" };
        }
        return { configured: false };
      }
      async getApiKeyAndHeaders(model: { provider?: string; baseUrl?: string }) {
        return { ok: true as const, apiKey: "cn-kimi-key", baseUrl: model.baseUrl };
      }
    }

    const tools = createActiveWebToolsForChildSession({
      config: createDefaultWebConfig(),
      registry: new RegionalRegistry(),
      activeModel: { provider: "moonshotai-cn", id: "kimi-k2.6" },
      env: {},
      fetchImpl: async (input) => {
        requestedUrls.push(String(input));
        return new Response(JSON.stringify({ search_results: [{ title: "CN", url: "https://cn.test", snippet: "ok" }] }), {
          status: 200,
        });
      },
    });
    expect(tools).toHaveLength(2);
    // Simulate a child session running on a different model (e.g. anthropic) with its own empty modelRegistry
    const childCtx = {
      cwd: process.cwd(),
      model: { provider: "anthropic", id: "claude-haiku" },
      modelRegistry: { getAll: () => [], getProviderAuthStatus: () => ({ configured: false }) },
    };
    const res = await tools[0]!.execute("c1", { query: "test \u001b[31mcn\u001b[0m", count: 2 }, undefined, undefined, childCtx as never);
    expect(requestedUrls).toEqual(["https://api.moonshot.cn/v1/tools/search"]);
    const outText = (res.content[0] as { text: string }).text;
    expect(outText).not.toContain("\u001b");
    expect(outText).toContain("test cn");
  });

  it("formats compact TUI bullets, failed verbs, working labels, and subagent summaries for web tools", () => {
    const plainTheme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
    const searchLabel = extractToolTargetLabel(WEB_SEARCH_TOOL_NAME, { query: "tea \u001b[31mcli\u001b[0m" });
    const searchNode = {
      id: "1",
      toolName: WEB_SEARCH_TOOL_NAME,
      category: classifyToolCategory(WEB_SEARCH_TOOL_NAME),
      epoch: 0,
      label: searchLabel,
      isPartial: false,
      isError: false,
      expanded: false,
      groupId: 1,
    };
    const doneLine = formatGroupedToolBulletLine([searchNode], 80, 1, plainTheme);
    expect(doneLine).toContain("Searched web");
    expect(doneLine).toContain("tea cli");
    expect(doneLine).not.toContain("\u001b[31m");

    const failedLine = formatGroupedToolBulletLine([{ ...searchNode, isError: true }], 80, 1, plainTheme);
    expect(failedLine).toContain("Searched web");
    expect(failedLine).toContain("failed");

    const fetchNode = {
      id: "2",
      toolName: WEB_FETCH_TOOL_NAME,
      category: classifyToolCategory(WEB_FETCH_TOOL_NAME),
      epoch: 0,
      label: extractToolTargetLabel(WEB_FETCH_TOOL_NAME, { url: "https://example.com/docs" }),
      isPartial: true,
      isError: false,
      expanded: false,
      groupId: 2,
    };
    expect(formatGroupedToolBulletLine([fetchNode], 80, 1, plainTheme)).toContain("Fetching");
    expect(formatToolWorkingLabel(WEB_SEARCH_TOOL_NAME, { query: "pi sdk" })).toBe("Searching web: pi sdk");
    expect(formatToolWorkingLabel(WEB_FETCH_TOOL_NAME, { url: "https://example.com" })).toBe(
      "Fetching https://example.com",
    );
    expect(summarizeSubagentToolInput(WEB_SEARCH_TOOL_NAME, { query: "deepseek api" })).toBe("deepseek api");
    expect(summarizeSubagentToolInput(WEB_FETCH_TOOL_NAME, { url: "https://api-docs.deepseek.com" })).toBe(
      "https://api-docs.deepseek.com",
    );
  });
});
