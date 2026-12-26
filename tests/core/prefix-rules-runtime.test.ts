import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBtwSideSession } from "../../src/core/btw/side-session.js";
import type { CommandPrefixRule, GuardrailsConfig } from "../../src/core/config-schema.js";
import { BgProcessManager } from "../../src/core/tui/bg-process-manager.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import {
  TEA_INTERACTION_REQUEST_EVENT,
  TEA_INTERACTION_RESPOND_EVENT,
  type TeaInteractionRequestEnvelope,
  registerInteractionBridgeExtension,
} from "../../src/extensions/session/interaction-bridge.js";
import { registerBgTasksExtension } from "../../src/extensions/tui/bg-tasks-ext.js";

const SYNTHETIC_SECRET = ["sk-proj-", "abcdefghijklmnopqrstuvwxyz1234567890ABCDEF"].join("");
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

function makeGuardConfig(overrides: Partial<GuardrailsConfig> = {}): GuardrailsConfig {
  return {
    readonly: false,
    gitWriteAuth: false,
    secretDrop: true,
    protectWorkflowState: true,
    protectedPaths: [],
    prefixRules: [],
    ...overrides,
  };
}

describe("Slice 3 runtime: guard-gate-ext, interaction bridge, pre_commit, background_task, and /btw", () => {
  it("enforces interactive/bridge confirm, non-TUI fail-closed, deny terminate, secret redaction, and chained git+prompt ordering", async () => {
    const teaHome = makeTempDir("tea-pr-ext-home-");
    const repo = makeTempDir("tea-pr-ext-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: {
          gitWriteAuth: true,
          prefixRules: [
            { id: "deny-rm", pattern: ["rm", "-rf"], decision: "deny", justification: "Forbidden." },
            { id: "prompt-docker", pattern: ["docker", "push"], decision: "prompt", justification: "Confirm registry push." },
          ],
        },
        gates: [],
      }),
      "utf8",
    );

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const bus = new Map<string, Set<(payload: unknown) => void>>();
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const set = bus.get(name) ?? new Set();
          set.add(fn);
          bus.set(name, set);
          return () => set.delete(fn);
        },
        emit(name: string, payload: unknown) {
          for (const fn of bus.get(name) ?? []) fn(payload);
        },
      },
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      appendEntry: vi.fn(),
    } as unknown as ExtensionAPI;

    const interactionBridge = registerInteractionBridgeExtension(pi);
    registerGuardGateExtension(pi, { ...process.env, TEA_HOME: teaHome }, { interactionBridge });

    const callTool = async (command: string, ctx: ExtensionContext) => {
      let res: unknown;
      for (const fn of handlers.get("tool_call") ?? []) {
        res = await fn({ toolCallId: "tc-1", toolName: "bash", input: { command } }, ctx);
      }
      return res as { block?: boolean; reason?: string; terminate?: boolean } | undefined;
    };

    const nonTuiCtx = { cwd: repo, hasUI: false, ui: {} } as unknown as ExtensionContext;

    // 1. Deny blocks with terminate: true
    const denyRes = await callTool("rm -rf /tmp/x", nonTuiCtx);
    expect(denyRes?.block).toBe(true);
    expect(denyRes?.terminate).toBe(true);
    expect(denyRes?.reason).toContain("[guard-prefix-rule-deny]");

    // 2. Prompt fails closed in non-TUI unclaimed mode (without terminate)
    const unclaimedRes = await callTool("docker push img:1", nonTuiCtx);
    expect(unclaimedRes?.block).toBe(true);
    expect(unclaimedRes?.terminate).toBeUndefined();
    expect(unclaimedRes?.reason).toContain("[guard-prefix-rule-prompt]");

    // 3. Chained git commit + docker push in TUI requires BOTH confirms
    const confirmTitles: string[] = [];
    const tuiApproveFirstDenySecond = {
      cwd: repo,
      hasUI: true,
      ui: {
        setStatus: vi.fn(),
        notify: vi.fn(),
        confirm: vi.fn(async (title: string) => {
          confirmTitles.push(title);
          return confirmTitles.length === 1;
        }),
      },
    } as unknown as ExtensionContext;

    const chainedDenied = await callTool("git commit -m ok && docker push img:1", tuiApproveFirstDenySecond);
    expect(confirmTitles).toEqual(["Authorize Git write operation?", "Authorize shell command?"]);
    expect(chainedDenied?.block).toBe(true);
    expect(chainedDenied?.reason).toContain("[guard-prefix-rule-prompt]");

    // 4. External interaction bridge can claim & approve category: "prefix-rule-prompt" with secrets redacted
    const seenRequests: TeaInteractionRequestEnvelope["request"][] = [];
    const unsub = pi.events.on(TEA_INTERACTION_REQUEST_EVENT, (raw) => {
      const env = raw as TeaInteractionRequestEnvelope;
      seenRequests.push(env.request);
      if (env.request.kind === "confirm" && env.request.category === "prefix-rule-prompt" && env.claim("ext-1")) {
        queueMicrotask(() => {
          pi.events.emit(TEA_INTERACTION_RESPOND_EVENT, {
            requestId: env.request.requestId,
            kind: "approved",
          });
        });
      }
    });
    const approvedViaBridge = await callTool(`docker push img:1 --token=${SYNTHETIC_SECRET}`, nonTuiCtx);
    unsub();
    expect(approvedViaBridge).toBeUndefined();
    const confirmReq = seenRequests.find((r) => r.kind === "confirm" && r.category === "prefix-rule-prompt");
    expect(confirmReq).toBeDefined();
    if (confirmReq?.kind === "confirm") {
      expect(confirmReq.message).not.toContain("sk-proj-");
      expect(confirmReq.command).not.toContain("sk-proj-");
    }

    // 5. Local TUI confirm message also redacts secrets in matched prefix path
    let seenTuiMessage = "";
    const tuiRedactionCtx = {
      cwd: repo,
      hasUI: true,
      ui: {
        setStatus: vi.fn(),
        notify: vi.fn(),
        confirm: vi.fn(async (_title: string, msg: string) => {
          seenTuiMessage = msg;
          return true;
        }),
      },
    } as unknown as ExtensionContext;
    await callTool(`/tmp/${SYNTHETIC_SECRET}/docker push img:1`, tuiRedactionCtx);
    expect(seenTuiMessage).not.toContain("sk-proj-");
  });

  it("enforces pre_commit ordering across once-token, gitWriteAuth:false prompt, and pendingBlockedCommit auto-resume", async () => {
    const teaHome = makeTempDir("tea-pr-precommit-home-");
    const repo = makeTempDir("tea-pr-precommit-repo-");
    const gateScript = "process.exit(require('node:fs').existsSync('allow-gate') ? 0 : 1)";
    const writeConfig = (gitWriteAuth: boolean, prefixRules: unknown[]) =>
      writeFileSync(
        join(teaHome, "tea.config.json"),
        JSON.stringify({
          guardrails: { gitWriteAuth, prefixRules },
          gates: [
            {
              id: "check-precommit",
              triggers: ["pre_commit"],
              command: [process.execPath, "-e", gateScript],
              requiresTrust: false,
            },
          ],
        }),
        "utf8",
      );

    const makeHarness = () => {
      const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
      const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
      const pi = {
        on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
          commands.set(name, def);
        },
        registerMessageRenderer: vi.fn(),
        appendEntry: vi.fn(),
        sendUserMessage: vi.fn(),
      } as unknown as ExtensionAPI;
      registerGuardGateExtension(pi, { ...process.env, TEA_HOME: teaHome });
      return { handlers, commands };
    };

    const callTool = async (
      handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>,
      command: string,
      ctx: ExtensionContext,
    ) => {
      let res: unknown;
      for (const fn of handlers.get("tool_call") ?? []) {
        res = await fn({ toolCallId: "tc-pc", toolName: "bash", input: { command } }, ctx);
      }
      return res as { block?: boolean; reason?: string } | undefined;
    };

    // (a) gitWriteAuth: true + /git-allow --once + docker push prompt: once-token survives failing pre_commit and consumes on pass
    writeConfig(true, [{ id: "prompt-docker", pattern: ["docker", "push"], decision: "prompt" }]);
    const h1 = makeHarness();
    const titles1: string[] = [];
    const tuiCtx1 = {
      cwd: repo,
      hasUI: true,
      sessionManager: { getBranch: () => [] },
      ui: {
        setStatus: vi.fn(),
        setWorkingMessage: vi.fn(),
        notify: vi.fn(),
        confirm: vi.fn(async (title: string) => {
          titles1.push(title);
          return true;
        }),
      },
    } as unknown as ExtensionContext;
    await h1.commands.get("git-allow")!.handler("--once", tuiCtx1);
    const blocked1 = await callTool(h1.handlers, "git commit -m ok && docker push img:1", tuiCtx1);
    expect(blocked1?.block).toBe(true);
    expect(blocked1?.reason).toContain("[pre_commit gate blocked]");
    expect(titles1).toEqual(["Authorize shell command?"]);

    // Make gate pass -> retry re-prompts docker push, uses preserved once-token (no git prompt), then consumes once-token
    writeFileSync(join(repo, "allow-gate"), "ok", "utf8");
    const passed1 = await callTool(h1.handlers, "git commit -m ok && docker push img:1", tuiCtx1);
    expect(passed1).toBeUndefined();
    expect(titles1).toEqual(["Authorize shell command?", "Authorize shell command?"]);
    await callTool(h1.handlers, "git push origin main", tuiCtx1);
    expect(titles1.at(-1)).toBe("Authorize Git write operation?");

    // (b) gitWriteAuth: false + ["git", "commit"] prompt still executes pre_commit gate after approval
    rmSync(join(repo, "allow-gate"), { force: true });
    writeConfig(false, [{ id: "prompt-commit", pattern: ["git", "commit"], decision: "prompt" }]);
    const h2 = makeHarness();
    const blocked2 = await callTool(h2.handlers, "git commit -m ok", tuiCtx1);
    expect(blocked2?.block).toBe(true);
    expect(blocked2?.reason).toContain("[pre_commit gate blocked]");

    // (c) pendingBlockedCommit auto-resume reuses preserved git confirm but STILL enforces prefix prompt
    writeConfig(true, [{ id: "prompt-docker", pattern: ["docker", "push"], decision: "prompt" }]);
    const h3 = makeHarness();
    const titles3: string[] = [];
    const tuiCtx3 = {
      cwd: repo,
      hasUI: true,
      sessionManager: { getBranch: () => [] },
      ui: {
        setStatus: vi.fn(),
        setWorkingMessage: vi.fn(),
        notify: vi.fn(),
        confirm: vi.fn(async (title: string) => {
          titles3.push(title);
          return titles3.length < 3; // approve git+docker on attempt 1, deny docker on auto-resume
        }),
      },
    } as unknown as ExtensionContext;
    const blocked3 = await callTool(h3.handlers, "git commit -m ok && docker push img:1", tuiCtx3);
    expect(blocked3?.reason).toContain("[pre_commit gate blocked]");
    expect(titles3).toEqual(["Authorize Git write operation?", "Authorize shell command?"]);
    await h3.commands.get("gate")!.handler('bypass --once "hotfix" --trigger pre_commit', tuiCtx3);
    for (const fn of h3.handlers.get("before_agent_start") ?? []) fn({}, tuiCtx3);
    const resumed3 = await callTool(h3.handlers, "git commit -m ok && docker push img:1", tuiCtx3);
    expect(titles3).toEqual(["Authorize Git write operation?", "Authorize shell command?", "Authorize shell command?"]);
    expect(resumed3?.block).toBe(true);
    expect(resumed3?.reason).toContain("[guard-prefix-rule-prompt]");
  });

  it("fails closed on prefixRules prompt rules inside background_task and /btw side sessions", async () => {
    const teaHome = makeTempDir("tea-pr-bgbtw-home-");
    const repo = makeTempDir("tea-pr-bgbtw-repo-");
    const promptRule: CommandPrefixRule = {
      id: "prompt-docker",
      pattern: ["docker", "push"],
      decision: "prompt",
      sourceLayer: "shared",
    };
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ guardrails: { prefixRules: [promptRule] } }), "utf8");

    // 1. background_task start fails closed on prompt rule
    const mgr = new BgProcessManager();
    try {
      let bgTool: { execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }> } | undefined;
      const bgPi = {
        on: vi.fn(),
        registerTool(def: unknown) {
          bgTool = def as typeof bgTool;
        },
        registerCommand: vi.fn(),
        registerMessageRenderer: vi.fn(),
      } as unknown as ExtensionAPI;
      registerBgTasksExtension(bgPi, { ...process.env, TEA_HOME: teaHome }, mgr);
      const bgCtx = {
        cwd: repo,
        hasUI: false,
        sessionManager: { getBranch: () => [] },
        ui: { notify: vi.fn() },
      } as unknown as ExtensionContext;
      await expect(
        bgTool!.execute("bg-1", { action: "start", command: "docker push img:1" }, undefined, undefined, bgCtx),
      ).rejects.toThrow("[guard-prefix-rule-prompt]");
    } finally {
      mgr.stopAll();
    }

    // 2. /btw contextual side session fails closed on prompt rule with exact [guard-prefix-rule-prompt] tool result
    const runtime = await ModelRuntime.create({
      authPath: join(teaHome, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const model = runtime.getModels()[0]!;
    await runtime.setRuntimeApiKey(model.provider, "test-offline-key-0000");
    let turn = 0;
    let seenToolResultText = "";
    const streamFn = (_m: unknown, context?: { messages?: Array<{ role?: string; content?: Array<{ text?: string }> }> }) => {
      turn += 1;
      if (turn === 2 && context?.messages) {
        for (const m of context.messages) {
          if (m.role === "toolResult") {
            seenToolResultText += (m.content ?? []).map((b) => b.text ?? "").join("\n");
          }
        }
      }
      const msg = turn === 1
        ? {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc-btw-1", name: "bash", arguments: { command: "docker push img:1" } }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            timestamp: Date.now(),
          }
        : {
            role: "assistant",
            content: [{ type: "text", text: "blocked" }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...msg, content: [] } };
          yield { type: "done", reason: msg.stopReason, message: msg };
        },
        result: async () => msg,
      };
    };

    const btwToolEnds: Array<{ toolName: string; isError?: boolean }> = [];
    const btw = await createBtwSideSession({
      cwd: repo,
      agentDir: teaHome,
      mode: "contextual",
      guardrails: makeGuardConfig({ prefixRules: [promptRule] }),
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      streamFn,
      onEvent: (ev) => {
        if (ev.kind === "tool" && ev.tool?.kind === "tool_end") {
          btwToolEnds.push({ toolName: ev.tool.toolName, isError: ev.tool.isError });
        }
      },
    });
    try {
      await btw.ask("push docker image");
    } finally {
      btw.dispose();
    }
    expect(btwToolEnds.some((e) => e.toolName === "bash" && e.isError === true)).toBe(true);
    expect(seenToolResultText).toContain("[guard-prefix-rule-prompt]");
  });
});
