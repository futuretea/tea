import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createBtwSideSession } from "../../src/core/btw/side-session.js";
import type { TeaLensClient } from "../../src/core/config/lens/client.js";
import {
  LENS_TOOL_NAME,
  createActiveLensToolForChildSession,
  resolveLensToolModeForCapability,
} from "../../src/core/config/lens/tools.js";
import { isWorkspaceCompilerLensToolCall } from "../../src/core/guard/shell/tea-lens-guard.js";
import { runParallelReadonlySubagents } from "../../src/core/subagent-parallel.js";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  runSubagent,
  summarizeSubagentToolInput,
} from "../../src/core/subagent-policy.js";
import { createInitialSubagentTracker, createSubagentPolicyExtension } from "../../src/core/subagent/policy-hooks.js";
import { SubagentRunHistoryStore } from "../../src/core/subagent/run-history.js";
import { didToolResultMutateWorkspace } from "../../src/extensions/guard/guard-commands.js";
import { PLAN_STATE_ENTRY_TYPE } from "../../src/extensions/plan/plan-state.js";
import { type TeaLensRuntimeHandle, registerTeaLensExtension } from "../../src/extensions/session/lens/index.js";
import { buildSubagentLensAttachment } from "../../src/extensions/session/lens/tool.js";
import {
  buildParallelTaskSpecs,
  loadSubagentRuntimeContext,
  prepareSubagentRequest,
} from "../../src/extensions/subagent/subagent-request.js";
import { resolveConfiguredSubagentInput } from "../../src/extensions/subagent/subagent-runner.js";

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

function makeFakeLensBinary(dir: string): string {
  const bin = join(dir, process.platform === "win32" ? "fake-lens.cmd" : "fake-lens");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return bin;
}

function makeCodeRepo(prefix: string): string {
  const repo = makeTempDir(prefix);
  writeFileSync(join(repo, "tsconfig.json"), "{}");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "app.ts"), "export function oldFn() { return 1; }\n");
  writeFileSync(join(repo, "README.md"), "# docs\n");
  return repo;
}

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

function makeUsage() {
  return {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeScriptedStreamFn(
  turns: Array<{
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  }>,
  seenMessages?: unknown[][],
) {
  let turnIdx = 0;
  return (modelArg: unknown, contextArg?: unknown) => {
    const msgs = (contextArg as { messages?: unknown[] } | undefined)?.messages;
    if (seenMessages && Array.isArray(msgs)) seenMessages.push([...msgs]);
    const spec = turns[Math.min(turnIdx, turns.length - 1)] ?? { text: "done" };
    turnIdx += 1;
    const mod = (modelArg ?? {}) as { api?: string; provider?: string; id?: string };
    const content: unknown[] = [];
    if (spec.text) content.push({ type: "text", text: spec.text });
    for (const tc of spec.toolCalls ?? []) {
      content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
    }
    const msg = {
      role: "assistant",
      content,
      api: mod.api ?? "openai-completions",
      provider: mod.provider ?? "deepseek",
      model: mod.id ?? "deepseek-chat",
      usage: makeUsage(),
      stopReason: spec.toolCalls?.length ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "done", reason: msg.stopReason, message: msg };
      },
      result: async () => msg,
    };
  };
}

function createMockLensClient(options?: { readonly nextIntroduced?: () => number }) {
  const calls: Array<{ op: string; cwd: string; args: Record<string, unknown> }> = [];
  const client = {
    async outline(cwd: string, params: Record<string, unknown>) {
      calls.push({ op: "outline", cwd, args: params });
      return {
        schema_version: 1,
        command: "outline",
        workspace: cwd,
        confidence: "exact",
        backend: "tree-sitter",
        elapsed_ms: 2,
        data: { total_files: 1, files: [{ file: "src/app.ts", language: "typescript", total_lines: 1, items: [] }] },
      };
    },
    async inspect(cwd: string, params: Record<string, unknown>) {
      calls.push({ op: "inspect", cwd, args: params });
      return {
        schema_version: 1,
        command: "inspect",
        workspace: cwd,
        confidence: "exact",
        backend: "tsgo",
        elapsed_ms: 3,
        data: { symbol: "oldFn", definition: { file: "src/app.ts", line: 1, col: 17 }, reference_count: 1 },
      };
    },
    async impact(cwd: string, params: Record<string, unknown>) {
      calls.push({ op: "impact", cwd, args: params });
      return {
        schema_version: 1,
        command: "impact",
        workspace: cwd,
        confidence: "exact",
        backend: "tsgo",
        elapsed_ms: 3,
        data: { symbol: "oldFn", total_hits: 1 },
      };
    },
    async check(cwd: string, params: Record<string, unknown>) {
      calls.push({ op: "check", cwd, args: params });
      const count = options?.nextIntroduced ? options.nextIntroduced() : 0;
      return {
        schema_version: 1,
        command: "check",
        workspace: cwd,
        confidence: "exact",
        backend: "tsgo",
        elapsed_ms: 4,
        data: {
          mode: params.workspace_mode ? "workspace" : "delta",
          checked_files: (params.files as string[] | undefined) ?? ["src/app.ts"],
          deferred: false,
          error_count: count,
          warning_count: 0,
          remaining_total: count,
          introduced:
            count > 0
              ? [{ file: "src/app.ts", line: 1, col: 1, severity: "error", code: "TS2322", message: "Type mismatch" }]
              : [],
          resolved: [],
          remaining: [],
        },
      };
    },
    async rename(cwd: string, params: Record<string, unknown>) {
      calls.push({ op: "rename", cwd, args: params });
      const applied = Boolean(params.apply);
      return {
        schema_version: 1,
        command: "rename",
        workspace: cwd,
        confidence: "exact",
        backend: "tsgo",
        elapsed_ms: 5,
        data: {
          old_name: "oldFn",
          new_name: String(params.new_name ?? "newFn"),
          applied,
          plan_hash: "a".repeat(64),
          total_files: 1,
          total_edits: 1,
          files: [{ file: "src/app.ts", edits: 1, samples: ["L1: oldFn -> newFn"] }],
          mutated_files: applied ? ["src/app.ts"] : [],
        },
      };
    },
  } as unknown as TeaLensClient;
  return { client, calls };
}

function makeParentCtx(cwd: string, model: unknown, branchEntries: unknown[] = []): ExtensionContext {
  return {
    cwd,
    model,
    thinkingLevel: "off",
    hasUI: false,
    sessionManager: {
      getSessionId: () => "sess-main",
      getBranch: () => branchEntries,
      getEntries: () => branchEntries,
    },
    modelRegistry: { getAll: () => (model ? [model] : []) },
  } as unknown as ExtensionContext;
}

function extractToolResultTexts(messages: readonly unknown[]): string[] {
  const texts: string[] = [];
  for (const msg of messages) {
    const rec = msg as { role?: unknown; content?: unknown };
    if (rec?.role !== "toolResult" || !Array.isArray(rec.content)) continue;
    for (const part of rec.content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string") texts.push(text);
      }
    }
  }
  return texts;
}

describe("subagent tea-lens capability scoping, guardrails, and post-edit diagnostics", () => {
  it("removes lens from shared subagent exclusion lists while keeping /btw side sessions excluded", async () => {
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).not.toContain(LENS_TOOL_NAME);
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).not.toContain(LENS_TOOL_NAME);
    expect(resolveLensToolModeForCapability("readonly")).toBe("readonly");
    expect(resolveLensToolModeForCapability("readonly-shell")).toBe("readonly-shell");
    expect(resolveLensToolModeForCapability("shell")).toBe("readonly-shell");
    expect(resolveLensToolModeForCapability("write")).toBe("full");

    expect(isWorkspaceCompilerLensToolCall("lens", { action: "check", workspace: true })).toBe(true);
    expect(isWorkspaceCompilerLensToolCall("lens", { action: "check", workspace: false })).toBe(false);
    expect(isWorkspaceCompilerLensToolCall("lens", { action: "outline", workspace: true })).toBe(false);

    const teaHome = makeTempDir("tea-btw-lens-home-");
    const repo = makeCodeRepo("tea-btw-lens-repo-");
    const { runtime, model } = await createOfflineRuntime(teaHome);

    for (const mode of ["readonly", "contextual"] as const) {
      const btw = await createBtwSideSession({
        cwd: repo,
        agentDir: teaHome,
        mode,
        guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
        readonlyModeEnabled: false,
        model,
        modelRuntime: runtime,
        streamFn: makeScriptedStreamFn([{ text: "ok" }]),
      });
      expect(btw.getActiveToolNames()).not.toContain(LENS_TOOL_NAME);
      btw.dispose();
    }
  });

  it("injects zero lens tools in non-code workspaces, when teaLens is disabled, or when binary is missing", () => {
    const teaHome = makeTempDir("tea-lens-zero-home-");
    const docsRepo = makeTempDir("tea-lens-zero-docs-");
    writeFileSync(join(docsRepo, "README.md"), "# docs only\n");
    const codeRepo = makeCodeRepo("tea-lens-zero-code-");
    const fakeBin = makeFakeLensBinary(teaHome);

    expect(
      createActiveLensToolForChildSession({
        teaHome,
        cwd: docsRepo,
        capability: "readonly",
        enabled: true,
        env: { TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin },
        getProtectedGlobs: () => [],
      }),
    ).toBeNull();

    expect(
      createActiveLensToolForChildSession({
        teaHome,
        cwd: codeRepo,
        capability: "write",
        enabled: false,
        env: { TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin },
        getProtectedGlobs: () => [],
      }),
    ).toBeNull();

    expect(
      createActiveLensToolForChildSession({
        teaHome,
        cwd: codeRepo,
        capability: "readonly",
        enabled: true,
        env: { TEA_HOME: teaHome, TEA_LENS_BIN: join(teaHome, "nonexistent-lens"), PATH: "" },
        getProtectedGlobs: () => [],
      }),
    ).toBeNull();
  });

  it("enforces readonly subagent lens bounds: allows reads/dry-run, blocks rename(apply=true) and check(workspace=true)", async () => {
    const teaHome = makeTempDir("tea-lens-ro-home-");
    const repo = makeCodeRepo("tea-lens-ro-repo-");
    const fakeBin = makeFakeLensBinary(teaHome);
    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    const { runtime, model } = await createOfflineRuntime(teaHome);
    const mock = createMockLensClient();
    const lensHandle: TeaLensRuntimeHandle = { getClient: () => mock.client, isPaused: () => false };

    const runtimeCtx = loadSubagentRuntimeContext(repo, env);
    const prepared = prepareSubagentRequest({
      task: { prompt: "Inspect oldFn" },
      mode: "configured",
      teaHome,
      effective: runtimeCtx.effective,
      configErrors: runtimeCtx.configErrors,
      mounted: runtimeCtx.mounted,
      readonlyModeEnabled: false,
      ctx: makeParentCtx(repo, model),
      env,
      lensHandle,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.request.capability).toBe("readonly");
    expect(prepared.request.extraTools).toBeUndefined();
    expect(prepared.request.onPostEditToolResult).toBeUndefined();

    const lensTool = prepared.request.extraReadonlyTools?.find((t) => t.name === LENS_TOOL_NAME);
    expect(lensTool).toBeDefined();
    expect(lensTool?.executionMode).toBe("parallel");
    expect(lensTool?.annotations?.readOnlyHint).toBe(true);
    const schemaProps = Object.keys((lensTool?.parameters as { properties?: Record<string, unknown> })?.properties ?? {});
    expect(schemaProps).not.toContain("apply");
    expect(schemaProps).not.toContain("force");
    expect(schemaProps).not.toContain("expected_plan_hash");
    expect(schemaProps).not.toContain("workspace");

    // Defense-in-depth at tool execute layer too.
    const directMutate = await lensTool!.execute(
      "t-direct-1",
      { action: "rename", target: "src/app.ts::oldFn", new_name: "newFn", apply: true },
      undefined,
      undefined,
      makeParentCtx(repo, model) as never,
    );
    expect((directMutate as { isError?: boolean }).isError).toBe(true);
    const directWorkspace = await lensTool!.execute(
      "t-direct-2",
      { action: "check", workspace: true },
      undefined,
      undefined,
      makeParentCtx(repo, model) as never,
    );
    expect((directWorkspace as { isError?: boolean }).isError).toBe(true);
    expect(mock.calls).toHaveLength(0);

    // Run real isolated Pi SDK subagent attempting read, rename(apply=true), and check(workspace=true).
    let activeTools: string[] = [];
    const seenMessages: unknown[][] = [];
    const blockedEvents: string[] = [];
    const result = await runSubagent({
      ...prepared.request,
      modelRuntime: runtime,
      onSessionCreated: (info) => {
        activeTools = info.activeTools;
      },
      onActivity: (ev) => {
        if (ev.kind === "tool_blocked") blockedEvents.push(`${ev.toolName}:${ev.detail ?? ""}`);
      },
      streamFn: makeScriptedStreamFn(
        [
          {
            toolCalls: [
              { id: "tc-1", name: "lens", arguments: { action: "inspect", target: "src/app.ts::oldFn" } },
              { id: "tc-2", name: "lens", arguments: { action: "rename", target: "src/app.ts::oldFn", new_name: "x", apply: true } },
              { id: "tc-3", name: "lens", arguments: { action: "check", workspace: true } },
            ],
          },
          { text: "readonly inspection complete" },
        ],
        seenMessages,
      ),
    });

    expect(result.status).toBe("completed");
    expect(result.mutated).toBe(false);
    expect(activeTools).toContain(LENS_TOOL_NAME);
    expect(mock.calls.map((c) => c.op)).toEqual(["inspect"]);
    expect(blockedEvents.some((e) => e.includes("rename (apply=true)"))).toBe(true);
    expect(blockedEvents.some((e) => e.includes("workspace=true"))).toBe(true);
    const toolTexts = extractToolResultTexts(seenMessages.at(-1) ?? []);
    expect(toolTexts.some((t) => t.includes("lens inspect"))).toBe(true);
  });

  it("allows workspace check in readonly-shell/shell subagents while still blocking rename(apply=true)", async () => {
    const teaHome = makeTempDir("tea-lens-roshell-home-");
    const repo = makeCodeRepo("tea-lens-roshell-repo-");
    const fakeBin = makeFakeLensBinary(teaHome);
    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    const { runtime, model } = await createOfflineRuntime(teaHome);
    const mock = createMockLensClient();
    const lensHandle: TeaLensRuntimeHandle = { getClient: () => mock.client, isPaused: () => false };

    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "shell-checker.md"), "---\nname: shell-checker\ncapability: shell\n---\nCheck builds.\n");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ mounts: { agents: [agentsDir] } }),
    );

    const runtimeCtx = loadSubagentRuntimeContext(repo, env);
    const prepared = prepareSubagentRequest({
      task: { agent: "shell-checker", prompt: "Check workspace" },
      mode: "configured",
      teaHome,
      effective: runtimeCtx.effective,
      configErrors: runtimeCtx.configErrors,
      mounted: runtimeCtx.mounted,
      readonlyModeEnabled: false,
      ctx: makeParentCtx(repo, model),
      env,
      lensHandle,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.request.capability).toBe("shell");

    const lensTool = prepared.request.extraReadonlyTools?.find((t) => t.name === LENS_TOOL_NAME);
    expect(lensTool?.executionMode).toBe("parallel");
    const schemaProps = Object.keys((lensTool?.parameters as { properties?: Record<string, unknown> })?.properties ?? {});
    expect(schemaProps).toContain("workspace");
    expect(schemaProps).not.toContain("apply");

    const blockedEvents: string[] = [];
    const res = await runSubagent({
      ...prepared.request,
      modelRuntime: runtime,
      onActivity: (ev) => {
        if (ev.kind === "tool_blocked") blockedEvents.push(`${ev.toolName}:${ev.detail ?? ""}`);
      },
      streamFn: makeScriptedStreamFn([
        {
          toolCalls: [
            { id: "tc-1", name: "lens", arguments: { action: "check", workspace: true } },
            { id: "tc-2", name: "lens", arguments: { action: "rename", target: "src/app.ts::oldFn", new_name: "newFn", apply: true } },
          ],
        },
        { text: "shell check done" },
      ]),
    });

    expect(res.status).toBe("completed");
    expect(res.mutated).toBe(false);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.op).toBe("check");
    expect(mock.calls[0]?.args.workspace_mode).toBe(true);
    expect(blockedEvents.some((e) => e.includes("rename (apply=true)"))).toBe(true);
  });

  it("grants write subagents full lens (propagating mutation + protectedPaths) and isolated post-edit diagnostics respecting /lens pause", async () => {
    const teaHome = makeTempDir("tea-lens-write-home-");
    const repo = makeCodeRepo("tea-lens-write-repo-");
    const fakeBin = makeFakeLensBinary(teaHome);
    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    const { runtime, model } = await createOfflineRuntime(teaHome);

    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "coder.md"), "---\nname: coder\ncapability: write\n---\nImplement changes.\n");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { agents: [agentsDir] },
        guardrails: { protectedPaths: [{ glob: "secrets/**", reason: "Protected secrets" }] },
      }),
    );

    let introducedCount = 1;
    let paused = false;
    const mock = createMockLensClient({ nextIntroduced: () => introducedCount });
    const lensHandle: TeaLensRuntimeHandle = { getClient: () => mock.client, isPaused: () => paused };
    const runtimeCtx = loadSubagentRuntimeContext(repo, env);

    // 1. Write subagent applies lens rename -> forwards forbid_globs & sets result.mutated = true.
    const prepRename = prepareSubagentRequest({
      task: { agent: "coder", prompt: "Rename oldFn" },
      mode: "configured",
      teaHome,
      effective: runtimeCtx.effective,
      configErrors: runtimeCtx.configErrors,
      mounted: runtimeCtx.mounted,
      readonlyModeEnabled: false,
      ctx: makeParentCtx(repo, model),
      env,
      lensHandle,
    });
    expect(prepRename.ok).toBe(true);
    if (!prepRename.ok) return;
    expect(prepRename.request.extraTools?.map((t) => t.name)).toEqual([LENS_TOOL_NAME]);
    expect(prepRename.request.onPostEditToolResult).toBeTypeOf("function");

    const renameRes = await runSubagent({
      ...prepRename.request,
      modelRuntime: runtime,
      streamFn: makeScriptedStreamFn([
        {
          toolCalls: [
            {
              id: "tc-ren",
              name: "lens",
              arguments: {
                action: "rename",
                target: "src/app.ts::oldFn",
                new_name: "newFn",
                apply: true,
                expected_plan_hash: "a".repeat(64),
              },
            },
          ],
        },
        { text: "renamed" },
      ]),
    });
    expect(renameRes.status).toBe("completed");
    expect(renameRes.mutated).toBe(true);
    const renameCall = mock.calls.find((c) => c.op === "rename");
    expect(renameCall?.args.apply).toBe(true);
    expect(renameCall?.args.forbid_globs).toEqual(["secrets/**"]);

    // 2. Write subagent under parent /readonly blocks rename(apply=true) & does not mutate.
    mock.calls.length = 0;
    const prepReadonly = prepareSubagentRequest({
      task: { agent: "coder", prompt: "Rename while readonly" },
      mode: "configured",
      teaHome,
      effective: runtimeCtx.effective,
      configErrors: runtimeCtx.configErrors,
      mounted: runtimeCtx.mounted,
      readonlyModeEnabled: true,
      ctx: makeParentCtx(repo, model),
      env,
      lensHandle,
    });
    expect(prepReadonly.ok).toBe(true);
    if (!prepReadonly.ok) return;
    const roRes = await runSubagent({
      ...prepReadonly.request,
      modelRuntime: runtime,
      streamFn: makeScriptedStreamFn([
        {
          toolCalls: [
            { id: "tc-ro-ren", name: "lens", arguments: { action: "rename", target: "src/app.ts::oldFn", new_name: "x", apply: true } },
          ],
        },
        { text: "blocked" },
      ]),
    });
    expect(roRes.mutated).toBe(false);
    expect(mock.calls).toHaveLength(0);

    // 3. Write subagent editing a TS file triggers silent post-edit delta diagnostics with child sessionId (not sess-main),
    //    skips non-code files (README.md), and honors /lens pause.
    mock.calls.length = 0;
    const seenMessages: unknown[][] = [];
    const editRes = await runSubagent({
      ...prepRename.request,
      modelRuntime: runtime,
      streamFn: makeScriptedStreamFn(
        [
          {
            toolCalls: [
              { id: "tc-e1", name: "edit", arguments: { path: "src/app.ts", oldText: "return 1;", newText: "return 'bad';" } },
              { id: "tc-e2", name: "write", arguments: { path: "README.md", content: "# updated\n" } },
            ],
          },
          { text: "edited" },
        ],
        seenMessages,
      ),
    });
    expect(editRes.status).toBe("completed");
    expect(editRes.mutated).toBe(true);
    const checkCalls = mock.calls.filter((c) => c.op === "check");
    expect(checkCalls).toHaveLength(1);
    expect(checkCalls[0]?.args.delta).toBe(true);
    expect(checkCalls[0]?.args.quiet_when_clean).toBe(true);
    expect(checkCalls[0]?.args.autostart).toBe(false);
    expect(checkCalls[0]?.args.session_id).toBe(editRes.sessionId);
    expect(checkCalls[0]?.args.session_id).not.toBe("sess-main");
    const texts = extractToolResultTexts(seenMessages.at(-1) ?? []);
    expect(texts.some((t) => t.includes("<tea-lens-diagnostics") && t.includes("TS2322"))).toBe(true);

    // 4. Clean edit (0 introduced) adds zero diagnostic noise; paused skips check entirely.
    mock.calls.length = 0;
    introducedCount = 0;
    const cleanMessages: unknown[][] = [];
    await runSubagent({
      ...prepRename.request,
      modelRuntime: runtime,
      streamFn: makeScriptedStreamFn(
        [
          { toolCalls: [{ id: "tc-e3", name: "edit", arguments: { path: "src/app.ts", oldText: "return 'bad';", newText: "return 2;" } }] },
          { text: "clean" },
        ],
        cleanMessages,
      ),
    });
    expect(mock.calls.filter((c) => c.op === "check")).toHaveLength(1);
    expect(extractToolResultTexts(cleanMessages.at(-1) ?? []).some((t) => t.includes("<tea-lens-diagnostics"))).toBe(false);

    mock.calls.length = 0;
    paused = true;
    await runSubagent({
      ...prepRename.request,
      modelRuntime: runtime,
      streamFn: makeScriptedStreamFn([
        { toolCalls: [{ id: "tc-e4", name: "edit", arguments: { path: "src/app.ts", oldText: "return 2;", newText: "return 3;" } }] },
        { text: "paused" },
      ]),
    });
    expect(mock.calls.filter((c) => c.op === "check")).toHaveLength(0);
  });

  it("clamps parallel_readonly_subagents and resume capabilityCeiling ahead of lens tool assembly and formats lens activity", async () => {
    const teaHome = makeTempDir("tea-lens-par-home-");
    const repo = makeCodeRepo("tea-lens-par-repo-");
    const fakeBin = makeFakeLensBinary(teaHome);
    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    const { model } = await createOfflineRuntime(teaHome);

    const agentsDir = join(teaHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "coder.md"), "---\nname: coder\ncapability: write\n---\nCoder.\n");
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ mounts: { agents: [agentsDir] } }));

    const mock = createMockLensClient();
    const lensHandle: TeaLensRuntimeHandle = { getClient: () => mock.client, isPaused: () => false };
    const parentCtx = makeParentCtx(repo, model);

    // Parallel readonly subagents clamp write -> readonly-shell and attach read-only lens (no extraTools / post-edit).
    const built = buildParallelTaskSpecs(
      [
        { id: "a", prompt: "outline" },
        { id: "b", agent: "coder", prompt: "check" },
      ],
      parentCtx,
      env,
      undefined,
      lensHandle,
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.specs[0]?.request.capability).toBe("readonly");
    expect(built.specs[1]?.request.capability).toBe("readonly-shell");
    expect(built.specs[0]?.request.extraReadonlyTools?.map((t) => t.name)).toContain(LENS_TOOL_NAME);
    expect(built.specs[1]?.request.extraReadonlyTools?.map((t) => t.name)).toContain(LENS_TOOL_NAME);
    expect(built.specs[1]?.request.extraTools).toBeUndefined();
    expect(built.specs[1]?.request.onPostEditToolResult).toBeUndefined();

    // Resuming a prior readonly run even when role card is now write must clamp capabilityCeiling BEFORE lens assembly.
    const history = new SubagentRunHistoryStore();
    const prior = history.record({
      role: "coder",
      agent: "coder",
      capability: "readonly",
      cwd: repo,
      prompt: "prior readonly run",
      summary: "ok",
      status: "completed",
      turnsUsed: 1,
      durationMs: 10,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      steps: [],
      mutated: false,
      completedAt: Date.now(),
      messages: [{ role: "user", content: "hi" }],
      sessionId: "child-prior-1",
    });
    const resumed = resolveConfiguredSubagentInput({
      task: { resume: prior.id, prompt: "continue" },
      mode: "configured",
      toolLabel: "subagent",
      historyStore: history,
      ctx: parentCtx,
      env,
      lensHandle,
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.request.capability).toBe("readonly");
    expect(resumed.request.extraTools).toBeUndefined();
    expect(resumed.request.onPostEditToolResult).toBeUndefined();
    const resumedLens = resumed.request.extraReadonlyTools?.find((t) => t.name === LENS_TOOL_NAME);
    expect(resumedLens?.executionMode).toBe("parallel");
    const resumedProps = Object.keys((resumedLens?.parameters as { properties?: Record<string, unknown> })?.properties ?? {});
    expect(resumedProps).not.toContain("apply");
    expect(resumedProps).not.toContain("workspace");

    // Activity summaries for lens tool calls (with secret redaction).
    const fakeSecret = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
    expect(summarizeSubagentToolInput("lens", { action: "inspect", target: "src/app.ts::oldFn" })).toBe("inspect src/app.ts::oldFn");
    expect(summarizeSubagentToolInput("lens", { action: "outline", path: "src/" })).toBe("outline src/");
    expect(summarizeSubagentToolInput("lens", { action: "check", workspace: true })).toBe("check --workspace");
    expect(summarizeSubagentToolInput("lens", { action: "rename", target: "src/app.ts::oldFn", new_name: "newFn" })).toBe(
      "rename src/app.ts::oldFn -> newFn",
    );
    expect(summarizeSubagentToolInput("lens", { action: "inspect", target: `token=${fakeSecret}` })).toBe("[redacted secret]");
  });

  it("strips extraTools and onPostEditToolResult on non-write runSubagent / runParallelReadonlySubagents and filters excludedTools", async () => {
    const teaHome = makeTempDir("tea-lens-core-strip-home-");
    const repo = makeCodeRepo("tea-lens-core-strip-repo-");
    const { runtime, model } = await createOfflineRuntime(teaHome);

    const makeDummyTool = (name: string) =>
      defineTool({
        name,
        label: name,
        description: `dummy ${name}`,
        parameters: Type.Object({}),
        defaultActive: true,
        async execute() {
          return { content: [{ type: "text" as const, text: "ok" }], details: {} };
        },
      });

    let postEditCalls = 0;
    const onPostEdit = async () => {
      postEditCalls += 1;
      return "<tea-lens-diagnostics>x</tea-lens-diagnostics>";
    };

    for (const capability of ["readonly", "readonly-shell", "shell"] as const) {
      let seenActive: string[] = [];
      const res = await runSubagent({
        prompt: "inspect",
        cwd: repo,
        agentDir: teaHome,
        capability,
        model,
        modelRuntime: runtime,
        extraTools: [makeDummyTool("custom_mutator"), makeDummyTool(LENS_TOOL_NAME)],
        extraReadonlyTools: [makeDummyTool("subagent"), makeDummyTool("mcp__evil"), makeDummyTool("write")],
        onPostEditToolResult: onPostEdit,
        onSessionCreated: (info) => {
          seenActive = info.activeTools;
        },
        streamFn: makeScriptedStreamFn([{ text: "ok" }]),
      });
      expect(res.status).toBe("completed");
      expect(seenActive).not.toContain("custom_mutator");
      expect(seenActive).not.toContain(LENS_TOOL_NAME);
      expect(seenActive).not.toContain("subagent");
      expect(seenActive).not.toContain("mcp__evil");
      expect(seenActive).not.toContain("write");
      expect(res.toolsAllowed).not.toContain("custom_mutator");
      expect(res.toolsAllowed).not.toContain("subagent");
      expect(res.toolsAllowed).not.toContain("mcp__evil");
      expect(res.toolsAllowed).not.toContain("write");
    }

    // runParallelReadonlySubagents also clears extraTools / onPostEditToolResult when clamping a write request.
    let parallelSeenActive: string[] = [];
    const suite = await runParallelReadonlySubagents({
      tasks: [
        {
          id: "clamped-write",
          request: {
            prompt: "parallel check",
            cwd: repo,
            agentDir: teaHome,
            capability: "write",
            model,
            modelRuntime: runtime,
            extraTools: [makeDummyTool("custom_mutator"), makeDummyTool(LENS_TOOL_NAME)],
            onPostEditToolResult: onPostEdit,
            onSessionCreated: (info) => {
              parallelSeenActive = info.activeTools;
            },
            streamFn: makeScriptedStreamFn([{ text: "done" }]),
          },
        },
      ],
    });
    expect(suite.completed).toBe(1);
    expect(parallelSeenActive).not.toContain("custom_mutator");
    expect(parallelSeenActive).not.toContain(LENS_TOOL_NAME);
    expect(suite.results[0]?.result.toolsAllowed).not.toContain("custom_mutator");
    expect(postEditCalls).toBe(0);
  });

  it("enforces explicit teaHome in checkWritePermission, blocks /plan and protectedPaths target, and uses strict boolean apply", async () => {
    const explicitTeaHome = makeTempDir("tea-lens-explicit-home-");
    const envTeaHome = makeTempDir("tea-lens-env-home-");
    const repo = makeCodeRepo("tea-lens-perm-repo-");
    const fakeBin = makeFakeLensBinary(explicitTeaHome);
    // Point env.TEA_HOME at a different profile that leaves readonly=false and disables plan.
    writeFileSync(
      join(envTeaHome, "tea.config.json"),
      JSON.stringify({ guardrails: { readonly: false }, bundledExtensions: { plan: false } }),
    );
    // Explicit teaHome enables guardrails.readonly=true.
    writeFileSync(
      join(explicitTeaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: { readonly: true, protectedPaths: [{ glob: "secrets/**", reason: "Secrets" }] },
        bundledExtensions: { plan: true },
      }),
    );

    const env = { ...process.env, TEA_HOME: envTeaHome, TEA_LENS_BIN: fakeBin };
    const { runtime, model } = await createOfflineRuntime(explicitTeaHome);
    const mock = createMockLensClient();
    const { effective } = loadSubagentRuntimeContext(repo, { ...env, TEA_HOME: explicitTeaHome });

    // 1. Direct buildSubagentLensAttachment with explicit teaHome respects explicitTeaHome's guardrails.readonly.
    const attachment = buildSubagentLensAttachment({
      teaHome: explicitTeaHome,
      cwd: repo,
      capability: "write",
      effective,
      readonlyModeEnabled: false,
      planMode: undefined,
      parentCtx: makeParentCtx(repo, model),
      env,
      getClient: () => mock.client,
      isPaused: () => false,
    });
    const fullLens = attachment.extraTools?.[0];
    expect(fullLens).toBeDefined();
    const roDenied = await fullLens!.execute(
      "tc-explicit-ro",
      { action: "rename", target: "src/app.ts::oldFn", new_name: "newFn", apply: true },
      undefined,
      undefined,
      makeParentCtx(repo, model) as never,
    );
    expect((roDenied as { isError?: boolean }).isError).toBe(true);
    expect(((roDenied as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "")).toContain("guard-readonly");
    expect(mock.calls).toHaveLength(0);

    // 2. Flip explicitTeaHome to readonly=false with plan=true and active planning branch entry -> still blocked via explicitTeaHome.
    writeFileSync(
      join(explicitTeaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: { readonly: false, protectedPaths: [{ glob: "secrets/**", reason: "Secrets" }] },
        bundledExtensions: { plan: true },
      }),
    );
    const planEntries = [{ type: "custom", customType: PLAN_STATE_ENTRY_TYPE, data: { phase: "planning", planId: "plan-1234" } }];
    const planAttachment = buildSubagentLensAttachment({
      teaHome: explicitTeaHome,
      cwd: repo,
      capability: "write",
      effective,
      readonlyModeEnabled: false,
      planMode: undefined,
      parentCtx: makeParentCtx(repo, model, planEntries),
      env,
      getClient: () => mock.client,
      isPaused: () => false,
    });
    const planDenied = await planAttachment.extraTools![0]!.execute(
      "tc-explicit-plan",
      { action: "rename", target: "src/app.ts::oldFn", new_name: "newFn", apply: true },
      undefined,
      undefined,
      makeParentCtx(repo, model) as never,
    );
    expect((planDenied as { isError?: boolean }).isError).toBe(true);
    expect(((planDenied as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "")).toContain("guard-plan-readonly");
    expect(mock.calls).toHaveLength(0);

    // 3. Strict boolean apply: non-boolean truthy "true" must NOT trigger apply=true on IPC.
    const cleanAttachment = buildSubagentLensAttachment({
      teaHome: explicitTeaHome,
      cwd: repo,
      capability: "write",
      effective,
      readonlyModeEnabled: false,
      planMode: undefined,
      parentCtx: makeParentCtx(repo, model),
      env,
      getClient: () => mock.client,
      isPaused: () => false,
    });
    const coercedRes = await cleanAttachment.extraTools![0]!.execute(
      "tc-str-apply",
      { action: "rename", target: "src/app.ts::oldFn", new_name: "newFn", apply: "true" as unknown as boolean },
      undefined,
      undefined,
      makeParentCtx(repo, model) as never,
    );
    expect((coercedRes as { details?: { mutated?: unknown } }).details?.mutated).toBeUndefined();
    expect(mock.calls.at(-1)?.args.apply).toBe(false);

    // 4. Write subagent under /plan and protectedPaths target blocks lens rename(apply=true) in tool_call before IPC.
    mock.calls.length = 0;
    const blocked: string[] = [];
    const writeRes = await runSubagent({
      prompt: "try blocked renames",
      cwd: repo,
      agentDir: explicitTeaHome,
      capability: "write",
      guardrails: {
        readonly: false,
        gitWriteAuth: false,
        secretDrop: true,
        protectedPaths: [{ glob: "secrets/**", reason: "Secrets", sourceLayer: "shared" }],
      },
      planMode: { active: true, allowPlanFileWrite: false, teaHome: explicitTeaHome },
      model,
      modelRuntime: runtime,
      extraTools: cleanAttachment.extraTools,
      onActivity: (ev) => {
        if (ev.kind === "tool_blocked") blocked.push(ev.detail ?? "");
      },
      streamFn: makeScriptedStreamFn([
        { toolCalls: [{ id: "tc-p1", name: "lens", arguments: { action: "rename", target: "src/app.ts::oldFn", new_name: "x", apply: true } }] },
        { text: "plan blocked" },
      ]),
    });
    expect(writeRes.mutated).toBe(false);
    expect(mock.calls).toHaveLength(0);
    expect(blocked.some((b) => b.includes("guard-plan-readonly"))).toBe(true);

    const protBlocked: string[] = [];
    const protRes = await runSubagent({
      prompt: "try protected rename",
      cwd: repo,
      agentDir: explicitTeaHome,
      capability: "write",
      guardrails: {
        readonly: false,
        gitWriteAuth: false,
        secretDrop: true,
        protectedPaths: [{ glob: "secrets/**", reason: "Secrets", sourceLayer: "shared" }],
      },
      model,
      modelRuntime: runtime,
      extraTools: cleanAttachment.extraTools,
      onActivity: (ev) => {
        if (ev.kind === "tool_blocked") protBlocked.push(ev.detail ?? "");
      },
      streamFn: makeScriptedStreamFn([
        { toolCalls: [{ id: "tc-p2", name: "lens", arguments: { action: "rename", target: "secrets/keys.ts::KEY", new_name: "K2", apply: true } }] },
        { text: "prot blocked" },
      ]),
    });
    expect(protRes.mutated).toBe(false);
    expect(mock.calls).toHaveLength(0);
    expect(protBlocked.some((b) => b.includes("guard-protected-paths"))).toBe(true);
  });

  it("propagates lens mutation across abort to parent before_settle, preserves resume sessionId & structuredContent, keeps /btw tangent/seeded excluded, and resets TeaLensRuntimeHandle", async () => {
    const teaHome = makeTempDir("tea-lens-life-home-");
    const repo = makeCodeRepo("tea-lens-life-repo-");
    const docsRepo = makeTempDir("tea-lens-life-docs-");
    writeFileSync(join(docsRepo, "README.md"), "# docs\n");
    const fakeBin = makeFakeLensBinary(teaHome);
    const env = { ...process.env, TEA_HOME: teaHome, TEA_LENS_BIN: fakeBin };
    const { runtime, model } = await createOfflineRuntime(teaHome);

    // 1. Lazy getClient is never called in non-code workspaces.
    let clientFactoryCalls = 0;
    const { effective } = loadSubagentRuntimeContext(docsRepo, env);
    const docsAtt = buildSubagentLensAttachment({
      teaHome,
      cwd: docsRepo,
      capability: "readonly",
      effective,
      readonlyModeEnabled: false,
      planMode: undefined,
      parentCtx: makeParentCtx(docsRepo, model),
      env,
      getClient: () => {
        clientFactoryCalls += 1;
        return createMockLensClient().client;
      },
      isPaused: () => false,
    });
    expect(docsAtt.readonlyLensTool).toBeUndefined();
    expect(clientFactoryCalls).toBe(0);

    // 2. Write subagent mutates via lens(rename, apply=true) then hits abort on next turn -> mutated=true & parent before_settle sees it.
    const mock = createMockLensClient({ nextIntroduced: () => 1 });
    const codeAtt = buildSubagentLensAttachment({
      teaHome,
      cwd: repo,
      capability: "write",
      effective: loadSubagentRuntimeContext(repo, env).effective,
      readonlyModeEnabled: false,
      planMode: undefined,
      parentCtx: makeParentCtx(repo, model),
      env,
      getClient: () => mock.client,
      isPaused: () => false,
    });
    const abortCtrl = new AbortController();
    let streamTurn = 0;
    const abortedAfterMutate = await runSubagent({
      prompt: "rename then abort",
      cwd: repo,
      agentDir: teaHome,
      capability: "write",
      model,
      modelRuntime: runtime,
      extraTools: codeAtt.extraTools,
      onPostEditToolResult: codeAtt.onPostEditToolResult,
      signal: abortCtrl.signal,
      streamFn: (modelArg: unknown) => {
        streamTurn += 1;
        if (streamTurn === 2) abortCtrl.abort();
        return makeScriptedStreamFn([
          { toolCalls: [{ id: "tc-m1", name: "lens", arguments: { action: "rename", target: "src/app.ts::oldFn", new_name: "newFn", apply: true } }] },
          { text: "unreachable" },
        ])(modelArg);
      },
    });
    expect(abortedAfterMutate.status).toBe("aborted");
    expect(abortedAfterMutate.mutated).toBe(true);
    expect(
      didToolResultMutateWorkspace(
        {} as ExtensionAPI,
        { toolName: "subagent", isError: true, details: abortedAfterMutate },
        repo,
        env,
      ),
    ).toBe(true);

    // 3. Resume reuses child sessionId across both lens(check) and post-edit diagnostics.
    mock.calls.length = 0;
    const resumedRun = await runSubagent({
      prompt: "check and edit on resumed session",
      cwd: repo,
      agentDir: teaHome,
      capability: "write",
      model,
      modelRuntime: runtime,
      extraTools: codeAtt.extraTools,
      onPostEditToolResult: codeAtt.onPostEditToolResult,
      resumeSessionId: "child-resume-sess-42",
      resumeMessages: [
        { role: "user", content: "initial" },
        { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
      ],
      streamFn: makeScriptedStreamFn([
        {
          toolCalls: [
            { id: "tc-r1", name: "lens", arguments: { action: "check", files: ["src/app.ts"], delta: true } },
            { id: "tc-r2", name: "edit", arguments: { path: "src/app.ts", oldText: "return 1;", newText: "return 2;" } },
          ],
        },
        { text: "resumed done" },
      ]),
    });
    expect(resumedRun.status).toBe("completed");
    const checkSessionIds = mock.calls.filter((c) => c.op === "check").map((c) => c.args.session_id);
    expect(checkSessionIds).toEqual(["child-resume-sess-42", "child-resume-sess-42"]);

    // 4. Policy extension tool_result preserves structuredContent and safely catches synchronous post-edit throws.
    const hooks = new Map<string, (ev: any, ctx?: any) => any>();
    const fakePi = { on: (name: string, fn: (ev: any, ctx?: any) => any) => hooks.set(name, fn) } as unknown as ExtensionAPI;
    const tracker = createInitialSubagentTracker(Date.now() + 60_000);
    const ext = createSubagentPolicyExtension(
      {
        prompt: "edit",
        cwd: repo,
        agentDir: teaHome,
        capability: "write",
        onPostEditToolResult: async () => "<tea-lens-diagnostics>TS1</tea-lens-diagnostics>",
      },
      "write",
      new Set(["edit", "lens"]),
      { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      undefined,
      tracker,
      () => {},
    );
    ext(fakePi);
    const toolResultFn = hooks.get("tool_result")!;
    const preserved = await toolResultFn(
      {
        toolCallId: "tc-s1",
        toolName: "edit",
        input: { path: "src/app.ts" },
        isError: false,
        content: [{ type: "text", text: "edited" }],
        structuredContent: { ok: true, lineCount: 1 },
      },
      { sessionManager: { getSessionId: () => "child-s1" } },
    );
    expect(preserved.structuredContent).toEqual({ ok: true, lineCount: 1 });
    expect(preserved.content[1]?.text).toContain("<tea-lens-diagnostics>TS1");

    // Sync throw in onPostEditToolResult must not bypass budget notices.
    const hooksThrow = new Map<string, (ev: any, ctx?: any) => any>();
    const fakePiThrow = { on: (name: string, fn: (ev: any, ctx?: any) => any) => hooksThrow.set(name, fn) } as unknown as ExtensionAPI;
    const trackerThrow = createInitialSubagentTracker(Date.now() + 60_000);
    createSubagentPolicyExtension(
      {
        prompt: "edit",
        cwd: repo,
        agentDir: teaHome,
        capability: "write",
        onPostEditToolResult: () => {
          throw new Error("sync boom");
        },
      },
      "write",
      new Set(["edit"]),
      { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      2,
      trackerThrow,
      () => {},
    )(fakePiThrow);
    const afterSyncThrow = await hooksThrow.get("tool_result")!(
      { toolCallId: "tc-s2", toolName: "edit", input: { path: "src/app.ts" }, isError: false, content: [{ type: "text", text: "ok" }] },
      { sessionManager: { getSessionId: () => "child-s2" } },
    );
    expect(afterSyncThrow.content.some((p: { text?: string }) => p.text?.includes("Final turn remaining"))).toBe(true);

    // 5. /btw tangent mode & seeded parent-system-prefix mode reject lens tool calls.
    const btwTangent = await createBtwSideSession({
      cwd: repo,
      agentDir: teaHome,
      mode: "tangent",
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn: makeScriptedStreamFn([{ text: "ok" }]),
    });
    expect(btwTangent.getActiveToolNames()).not.toContain(LENS_TOOL_NAME);
    btwTangent.dispose();

    const btwSeededMsgs: unknown[][] = [];
    const btwSeeded = await createBtwSideSession({
      cwd: repo,
      agentDir: teaHome,
      mode: "contextual",
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [] },
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      mainEntries: [
        { type: "message", id: "e1", parentId: null, message: { role: "system", content: "parent system with lens tool", timestamp: 1 } },
        { type: "message", id: "e2", parentId: "e1", message: { role: "user", content: "hi", timestamp: 2 } },
        { type: "message", id: "e3", parentId: "e2", message: { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop", timestamp: 3 } },
      ],
      mainLeafId: "e3",
      streamFn: makeScriptedStreamFn(
        [
          { toolCalls: [{ id: "tc-btw-lens", name: "lens", arguments: { action: "outline", path: "src" } }] },
          { text: "lens blocked in btw" },
        ],
        btwSeededMsgs,
      ),
    });
    await btwSeeded.ask("try lens");
    expect(btwSeeded.getActiveToolNames()).not.toContain(LENS_TOOL_NAME);
    const btwResults = extractToolResultTexts(btwSeededMsgs.at(-1) ?? []);
    expect(btwResults.some((t) => /not permitted|not found|unavailable/i.test(t))).toBe(true);
    btwSeeded.dispose();

    // 6. TeaLensRuntimeHandle swaps client on session_start (/reload) and resets paused on session_shutdown & session_start.
    const extHooks = new Map<string, Array<(ev: any, ctx: any) => any>>();
    const extCmds = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    let clientSeq = 0;
    const extPi = {
      on: (name: string, fn: (ev: any, ctx: any) => any) => {
        const list = extHooks.get(name) ?? [];
        list.push(fn);
        extHooks.set(name, list);
      },
      registerTool: () => {},
      registerCommand: (name: string, def: any) => extCmds.set(name, def),
      getActiveTools: () => ["read", "edit"],
      setActiveTools: () => {},
    } as unknown as ExtensionAPI;
    const handle = registerTeaLensExtension(extPi, env, {
      clientFactory: () =>
        ({
          id: ++clientSeq,
          warm: async () => ({ workspace: repo, started: [], skipped_missing_lsp: [] }),
        }) as unknown as TeaLensClient,
    });
    const fakeUiCtx = {
      cwd: repo,
      hasUI: true,
      sessionManager: { getSessionId: () => "s-life", getBranch: () => [] },
      ui: { notify: () => {}, setStatus: () => {} },
    };
    const initialClient = handle.getClient();
    for (const fn of extHooks.get("session_start") ?? []) await fn({}, fakeUiCtx);
    const reloadedClient = handle.getClient();
    expect(reloadedClient).not.toBe(initialClient);
    await extCmds.get("lens")!.handler("pause", fakeUiCtx);
    expect(handle.isPaused()).toBe(true);
    for (const fn of extHooks.get("session_shutdown") ?? []) await fn({}, fakeUiCtx);
    expect(handle.isPaused()).toBe(false);
    await extCmds.get("lens")!.handler("pause", fakeUiCtx);
    expect(handle.isPaused()).toBe(true);
    for (const fn of extHooks.get("session_start") ?? []) await fn({}, fakeUiCtx);
    expect(handle.isPaused()).toBe(false);
    expect(handle.getClient()).not.toBe(reloadedClient);
  });
});
