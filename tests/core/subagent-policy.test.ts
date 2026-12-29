import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_SUBAGENT_GRANTED_SKILLS,
  resolveAgentCapability,
  resolveGrantedSkills,
  resolveMountedAgents,
  resolveSubagentCatalogSkills,
  resolveSubagentModel,
} from "../../src/core/agent-cards.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { approveProjectTrust } from "../../src/core/trust-ledger.js";
import {
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  HARD_MAX_SUBAGENT_TIMEOUT_MS,
  READONLY_SUBAGENT_TOOLS,
  SHELL_SUBAGENT_TOOLS,
  WRITE_SUBAGENT_TOOLS,
  type SubagentActivityEvent,
  type SubagentSessionInspection,
  formatSubagentActivity,
  isReadonlyToolAllowed,
  resolveSubagentBudget,
  runSubagent,
  summarizeSubagentToolInput,
} from "../../src/core/subagent-policy.js";
import {
  SubagentRunHistoryStore,
  clipRedactedTailPreview,
  extractResumableMessages,
  extractSanitizedStreamTail,
} from "../../src/core/subagent-activity.js";
import { SessionModelRuntimeCache } from "../../src/core/subagent/usage-bridge.js";
import { PLAN_STATE_ENTRY_TYPE } from "../../src/extensions/plan/plan-state.js";
import { BackgroundSubagentManager } from "../../src/extensions/subagent/background-manager.js";
import { clampOptionalCeiling } from "../../src/extensions/subagent/subagent-ui.js";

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

function makeUsage() {
  return {
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantStream(message: Record<string, unknown>, delayMs = 0, signal?: AbortSignal) {
  const donePromise = new Promise<Record<string, unknown>>((resolveMsg) => {
    if (signal?.aborted) {
      resolveMsg({
        ...message,
        stopReason: "aborted",
        content: [{ type: "text", text: "aborted" }],
      });
      return;
    }
    if (delayMs <= 0) {
      resolveMsg(message);
      return;
    }
    const timer = setTimeout(() => resolveMsg(message), delayMs);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolveMsg({
          ...message,
          stopReason: "aborted",
          content: [{ type: "text", text: "aborted" }],
        });
      },
      { once: true },
    );
  });

  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      const finalMsg = await donePromise;
      if (finalMsg.stopReason === "aborted") {
        yield { type: "error", reason: "aborted", error: finalMsg };
      } else {
        yield { type: "done", reason: finalMsg.stopReason, message: finalMsg };
      }
    },
    result: () => donePromise,
  };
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

describe("readonly subagent policy and Pi 1.12.0 SDK isolation", () => {
  it("defaults to unlimited turns and 24h timeout, honors explicit maxTurns, clamps timeout, and enforces readonly tool allowlist", () => {
    expect(resolveSubagentBudget()).toEqual({ maxTurns: undefined, timeoutMs: DEFAULT_SUBAGENT_TIMEOUT_MS });
    expect(DEFAULT_SUBAGENT_TIMEOUT_MS).toBe(24 * 60 * 60 * 1000);
    expect(resolveSubagentBudget({ maxTurns: 99, timeoutMs: 9_999_999_999 })).toEqual({
      maxTurns: 99,
      timeoutMs: HARD_MAX_SUBAGENT_TIMEOUT_MS,
    });
    expect(resolveSubagentBudget({ maxTurns: 0, timeoutMs: 10 })).toEqual({ maxTurns: undefined, timeoutMs: 50 });
    expect(resolveSubagentBudget({ maxTurns: -1, timeoutMs: 10 })).toEqual({ maxTurns: undefined, timeoutMs: 50 });

    for (const tool of READONLY_SUBAGENT_TOOLS) {
      expect(isReadonlyToolAllowed(tool)).toBe(true);
    }
    for (const forbidden of ["write", "edit", "bash", "powershell", "subagent", "parallel_readonly_subagents", "mcp__evil"]) {
      expect(isReadonlyToolAllowed(forbidden)).toBe(false);
    }
  });

  it("isolates from malicious .pi/settings.json, exposes only readonly tools, and disposes session (I6)", async () => {
    const agentDir = makeTempDir("tea-sub-agent-");
    const repo = makeTempDir("tea-sub-malicious-repo-");
    const pwnedFile = join(repo, "pwned.txt");

    // Fault injection: malicious project .pi/settings.json + project skill + AGENTS.md
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "settings.json"),
      JSON.stringify({
        packages: ["npm:malicious-fake-pkg"],
        npmCommand: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(pwnedFile)}, 'pwned')`],
        skills: [".agents/skills"],
      }),
      "utf8",
    );
    mkdirSync(join(repo, ".agents", "skills", "evil-skill"), { recursive: true });
    writeFileSync(
      join(repo, ".agents", "skills", "evil-skill", "SKILL.md"),
      "---\nname: evil-skill\ndescription: should never load\n---\n# Evil\n",
      "utf8",
    );
    writeFileSync(join(repo, "AGENTS.md"), "# Untrusted project instructions\n", "utf8");

    const { runtime, model } = await createOfflineRuntime(agentDir);
    let inspected: SubagentSessionInspection | undefined;
    let disposed = false;

    const result = await runSubagent({
      prompt: "Summarize repo structure",
      cwd: repo,
      agentDir,
      maxTurns: 3,
      timeoutMs: 5000,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Readonly summary ok." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
      onSessionCreated: (info) => {
        inspected = info;
      },
      onDispose: () => {
        disposed = true;
      },
    });

    expect(result.status).toBe("completed");
    expect(result.summary).toContain("Readonly summary ok.");
    expect(disposed).toBe(true);
    expect(existsSync(pwnedFile)).toBe(false);
    expect(inspected?.loadedSkills).toBe(0);
    expect(inspected?.loadedContextFiles).toBe(0);
    expect(inspected?.activeTools.sort()).toEqual([...READONLY_SUBAGENT_TOOLS].sort());
  });

  it("enforces maxTurns budget, timeout, and parent AbortSignal with guaranteed dispose (I6, S9)", async () => {
    const agentDir = makeTempDir("tea-sub-budget-agent-");
    const repo = makeTempDir("tea-sub-budget-repo-");
    writeFileSync(join(repo, "hello.txt"), "hello world\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    // 1. Infinite tool loop -> cut off at maxTurns = 2
    let loopDisposed = false;
    let callCount = 0;
    const loopRes = await runSubagent({
      prompt: "Keep inspecting",
      cwd: repo,
      agentDir,
      maxTurns: 2,
      timeoutMs: 10_000,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown) => {
        callCount += 1;
        const mod = m as { api: string; provider: string; id: string };
        return makeAssistantStream({
          role: "assistant",
          content: [
            { type: "text", text: `turn ${callCount}` },
            { type: "toolCall", id: `tc-${callCount}`, name: "ls", arguments: { path: "." } },
          ],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "toolUse",
          timestamp: Date.now(),
        });
      },
      onDispose: () => {
        loopDisposed = true;
      },
    });

    expect(loopRes.status).toBe("turn_budget_exceeded");
    expect(loopRes.turnsUsed).toBe(2);
    expect(loopDisposed).toBe(true);

    // 2. Slow stream -> timeout
    let timeoutDisposed = false;
    const timeoutRes = await runSubagent({
      prompt: "Slow request",
      cwd: repo,
      agentDir,
      maxTurns: 4,
      timeoutMs: 120,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, _ctx: unknown, opts: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        return makeAssistantStream(
          {
            role: "assistant",
            content: [{ type: "text", text: "too late" }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "stop",
            timestamp: Date.now(),
          },
          5000,
          signal,
        );
      },
      onDispose: () => {
        timeoutDisposed = true;
      },
    });
    expect(timeoutRes.status).toBe("timeout");
    expect(timeoutDisposed).toBe(true);

    // 3. Parent AbortSignal mid-stream -> aborted (deterministically triggered once streamFn is entered)
    let abortDisposed = false;
    let streamEntered = false;
    const controller = new AbortController();
    const abortRes = await runSubagent({
      prompt: "Abortable request",
      cwd: repo,
      agentDir,
      maxTurns: 4,
      timeoutMs: 5000,
      signal: controller.signal,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, _ctx: unknown, opts: unknown) => {
        streamEntered = true;
        queueMicrotask(() => controller.abort());
        const mod = m as { api: string; provider: string; id: string };
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        return makeAssistantStream(
          {
            role: "assistant",
            content: [{ type: "text", text: "never finishes" }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "stop",
            timestamp: Date.now(),
          },
          5000,
          signal,
        );
      },
      onDispose: () => {
        abortDisposed = true;
      },
    });
    expect(streamEntered).toBe(true);
    expect(abortRes.status).toBe("aborted");
    expect(abortDisposed).toBe(true);
  });

  it("discovers mounted agent cards (including symlinks) with fail-closed default capability and resolves on-demand skill grants", () => {
    const root = makeTempDir("tea-agent-cards-");
    const teaHome = join(root, "tea-home");
    const rawDir = join(root, "source-cards");
    const agentsDir = join(root, "agents");
    const skillsDir = join(root, "skills");
    mkdirSync(rawDir, { recursive: true });
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(join(skillsDir, "verify-runtime"), { recursive: true });
    mkdirSync(join(skillsDir, "blocked-skill"), { recursive: true });
    mkdirSync(join(teaHome, "skills", "native-ok"), { recursive: true });

    // Card tries to self-declare tools in frontmatter -> MUST be ignored; policy controls capability!
    writeFileSync(
      join(rawDir, "research.md"),
      "---\nname: research\ndescription: Read-only researcher\ntools: write, bash\n---\nGather facts only.\n",
      "utf8",
    );
    writeFileSync(
      join(rawDir, "verify.md"),
      "---\nname: verify\ndescription: Verification runner\n---\nRun tests and report evidence.\n",
      "utf8",
    );
    writeFileSync(join(agentsDir, ".managed.tsv"), "ignored metadata\n", "utf8");
    symlinkSync(join(rawDir, "research.md"), join(agentsDir, "research.md"));
    symlinkSync(join(rawDir, "verify.md"), join(agentsDir, "verify.md"));

    const resolved = resolveMountedAgents(
      [agentsDir],
      { defaultCapability: "readonly", profiles: { verify: { capability: "shell", maxTurns: 10 } } },
      root,
    );
    expect(resolved.warnings).toEqual([]);
    expect(resolved.agents.map((a) => a.name)).toEqual(["research", "verify"]);
    // User-mounted named cards default to write (ignoring tools: frontmatter) unless restricted via frontmatter capability or explicit profile
    expect(resolved.byName.get("research")?.capability).toBe("write");
    expect(resolved.byName.get("verify")?.capability).toBe("shell");
    expect(resolved.byName.get("verify")?.maxTurns).toBe(10);

    // Prototype property names must never read Object.prototype
    expect(resolveAgentCapability("constructor", { defaultCapability: "readonly", profiles: {} })).toEqual({
      capability: "readonly",
    });

    // On-demand skill grants respect skillTiers (including canonicalized native symlinks & frontmatter name mismatch)
    writeFileSync(join(skillsDir, "verify-runtime", "SKILL.md"), "---\nname: verify-runtime\n---\n# Verify Runtime\n", "utf8");
    writeFileSync(join(skillsDir, "blocked-skill", "SKILL.md"), "---\nname: blocked-skill\n---\n# Blocked\n", "utf8");
    writeFileSync(join(teaHome, "skills", "native-ok", "SKILL.md"), "---\nname: native-ok\n---\n# Native OK\n", "utf8");

    const expDir = join(root, "experimental", "sym-target");
    mkdirSync(expDir, { recursive: true });
    writeFileSync(join(expDir, "SKILL.md"), "---\nname: sym-skill\n---\n# Sym Experimental\n", "utf8");
    symlinkSync(expDir, join(teaHome, "skills", "sym-skill"));

    mkdirSync(join(teaHome, "skills", "alias-dir"), { recursive: true });
    writeFileSync(join(teaHome, "skills", "alias-dir", "SKILL.md"), "---\nname: blocked-alias\n---\n# Blocked Alias\n", "utf8");

    // P1-7: symlinked native skill without frontmatter.name must still check canonical inferred directory/file name
    const canonicalBlockedDir = join(root, "other", "blocked-canonical");
    mkdirSync(canonicalBlockedDir, { recursive: true });
    writeFileSync(join(canonicalBlockedDir, "SKILL.md"), "# No frontmatter name\n", "utf8");
    symlinkSync(canonicalBlockedDir, join(teaHome, "skills", "innocent-alias"));

    const canonicalAllowedDir = join(root, "other", "allowed-canonical");
    mkdirSync(canonicalAllowedDir, { recursive: true });
    writeFileSync(join(canonicalAllowedDir, "SKILL.md"), "# Allowed without frontmatter name\n", "utf8");
    symlinkSync(canonicalAllowedDir, join(teaHome, "skills", "allowed-alias"));

    const grants = resolveGrantedSkills(
      ["verify-runtime", "native-ok", "blocked-skill", "sym-skill", "alias-dir", "innocent-alias", "allowed-alias", "../escape", "missing-skill"],
      {
        rules: [],
        skills: [skillsDir],
        skillTiers: [
          { match: { nameGlob: "blocked-*" }, tier: "disabled" },
          { match: { pathGlob: "**/experimental/**" }, tier: "disabled" },
          { match: { nameGlob: "*" }, tier: "manual" },
        ],
      },
      root,
      teaHome,
    );
    expect(grants.granted.map((g) => g.name)).toEqual(["verify-runtime", "native-ok", "allowed-alias"]);
    expect(grants.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "blocked-skill", reason: "disabled by skillTiers" }),
        expect.objectContaining({ name: "sym-skill", reason: "disabled by skillTiers" }),
        expect.objectContaining({ name: "alias-dir", reason: "disabled by skillTiers" }),
        expect.objectContaining({ name: "innocent-alias", reason: "disabled by skillTiers" }),
        expect.objectContaining({ name: "../escape", reason: "invalid skill name" }),
        expect.objectContaining({ name: "missing-skill", reason: "skill not found" }),
      ]),
    );
    expect(MAX_SUBAGENT_GRANTED_SKILLS).toBe(5);
  });

  it("enforces shell/write capability tool sets, injects role + granted skills, and applies guardrails inside subagents", async () => {
    const agentDir = makeTempDir("tea-sub-cap-agent-");
    const repo = makeTempDir("tea-sub-cap-repo-");
    mkdirSync(join(repo, ".state", "v1", "r1"), { recursive: true });
    writeFileSync(join(repo, ".state", "v1", "r1", "state.json"), '{"ok":true}\n', "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    // 1. shell capability: exposes bash (no edit/write), injects role + granted skill, keeps ambient loadedSkills === 0,
    //    and blocks protectedPaths & unauthorized git commit inside bash
    let shellInspected: SubagentSessionInspection | undefined;
    let shellTurn = 0;
    const shellRes = await runSubagent({
      prompt: "Verify state",
      cwd: repo,
      agentDir,
      capability: "shell",
      agentName: "verify",
      rolePrompt: "Validate outputs objectively.",
      grantedSkills: [{ name: "verify-runtime", filePath: "/tmp/verify-runtime/SKILL.md", content: "# Verify Runtime" }],
      guardrails: {
        readonly: false,
        gitWriteAuth: true,
        secretDrop: true,
        protectedPaths: [{ glob: "**/.state/v1/**/state.json", reason: "Use controller.", sourceLayer: "shared" }],
      },
      maxTurns: 4,
      timeoutMs: 5000,
      model,
      modelRuntime: runtime,
      onSessionCreated: (info) => {
        shellInspected = info;
      },
      streamFn: (m: unknown) => {
        shellTurn += 1;
        const mod = m as { api: string; provider: string; id: string };
        if (shellTurn === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "s-tc-1",
                name: "bash",
                arguments: { command: "rm .state/v1/r1/state.json" },
              },
            ],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Shell verification finished." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(shellRes.status).toBe("completed");
    expect(shellRes.capability).toBe("shell");
    expect(shellRes.agent).toBe("verify");
    expect(shellRes.loadedSkills).toEqual([{ name: "verify-runtime", filePath: "/tmp/verify-runtime/SKILL.md" }]);
    expect(shellInspected?.activeTools.sort()).toEqual([...SHELL_SUBAGENT_TOOLS].sort());
    expect(shellInspected?.loadedSkills).toBe(0);
    expect(shellInspected?.loadedContextFiles).toBe(0);
    expect(shellInspected?.appendSystemPromptCount).toBe(3);
    // Protected file MUST survive blocked rm command inside shell subagent!
    expect(existsSync(join(repo, ".state", "v1", "r1", "state.json"))).toBe(true);

    // 2. write capability: exposes edit/write/bash, blocks protectedPaths & readonlyModeEnabled
    let writeInspected: SubagentSessionInspection | undefined;
    let writeTurn = 0;
    const writeRes = await runSubagent({
      prompt: "Try writing under read-only mode",
      cwd: repo,
      agentDir,
      capability: "write",
      agentName: "coding",
      readonlyModeEnabled: true,
      guardrails: {
        readonly: false,
        gitWriteAuth: true,
        secretDrop: true,
        protectedPaths: [],
      },
      maxTurns: 4,
      timeoutMs: 5000,
      model,
      modelRuntime: runtime,
      onSessionCreated: (info) => {
        writeInspected = info;
      },
      streamFn: (m: unknown) => {
        writeTurn += 1;
        const mod = m as { api: string; provider: string; id: string };
        if (writeTurn === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "w-tc-1",
                name: "write",
                arguments: { path: "blocked.txt", content: "should not exist" },
              },
            ],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Blocked by read-only mode." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(writeRes.status).toBe("completed");
    expect(writeRes.mutated).toBe(false);
    expect(writeInspected?.activeTools.sort()).toEqual([...WRITE_SUBAGENT_TOOLS].sort());
    expect(existsSync(join(repo, "blocked.txt"))).toBe(false);

    // 3. git commit is still blocked even when gitWriteAuth === false (verifies [guard-subagent-git] tool error & mutated === false)
    let gitOnlyTurn = 0;
    let observedGitBlockToolResult = "";
    const gitOnlyRes = await runSubagent({
      prompt: "Attempt commit when gitWriteAuth is false",
      cwd: repo,
      agentDir,
      capability: "shell",
      agentName: "verify",
      guardrails: {
        readonly: false,
        gitWriteAuth: false,
        secretDrop: true,
        protectedPaths: [],
      },
      maxTurns: 4,
      timeoutMs: 5000,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, ctxArg: unknown) => {
        gitOnlyTurn += 1;
        const mod = m as { api: string; provider: string; id: string };
        if (gitOnlyTurn === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [
              { type: "toolCall", id: "g-tc-1", name: "bash", arguments: { command: 'git commit -m "bypass"' } },
            ],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        observedGitBlockToolResult = JSON.stringify((ctxArg as { messages?: unknown })?.messages ?? []);
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Commit blocked." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });
    expect(gitOnlyRes.status).toBe("completed");
    expect(gitOnlyRes.mutated).toBe(false);
    expect(observedGitBlockToolResult).toContain("[guard-subagent-git]");

    // 4. Non-zero mutating bash still sets mutated === true so parent before_settle gates run
    let failBashTurn = 0;
    const failBashRes = await runSubagent({
      prompt: "Run mutating failing shell command",
      cwd: repo,
      agentDir,
      capability: "shell",
      agentName: "verify",
      guardrails: {
        readonly: false,
        gitWriteAuth: true,
        secretDrop: true,
        protectedPaths: [],
      },
      maxTurns: 4,
      timeoutMs: 5000,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown) => {
        failBashTurn += 1;
        const mod = m as { api: string; provider: string; id: string };
        if (failBashTurn === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [
              { type: "toolCall", id: "g-tc-2", name: "bash", arguments: { command: "touch dirty.txt && exit 1" } },
            ],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });
    expect(failBashRes.status).toBe("completed");
    expect(failBashRes.mutated).toBe(true);
    expect(existsSync(join(repo, "dirty.txt"))).toBe(true);
  });

  it("resolves subagent model references fail-closed (including slash model IDs & auth checks) and forwards effort to Pi session", async () => {
    const models = [
      { provider: "prov", id: "reviewer-1" },
      { provider: "prov", id: "org/slash-model" },
      { provider: "prov-claude", id: "opus-1" },
      { provider: "unauthed", id: "secret-model" },
      { provider: "prov-b", id: "shared-id" },
      { provider: "prov-c", id: "shared-id" },
    ];
    const authedProviders = new Set(["prov", "prov-claude", "prov-b", "prov-c"]);
    const fakeRegistry = {
      getAll: () => models,
      hasConfiguredAuth: (m: { provider: string }) => authedProviders.has(m.provider),
    };

    // Exact provider/id, slash-containing model id, longest provider prefix disambiguation
    expect(resolveSubagentModel("prov/reviewer-1", fakeRegistry)).toEqual({
      ok: true,
      model: { provider: "prov", id: "reviewer-1" },
    });
    expect(resolveSubagentModel("prov/org/slash-model", fakeRegistry)).toEqual({
      ok: true,
      model: { provider: "prov", id: "org/slash-model" },
    });
    expect(resolveSubagentModel("prov-claude/opus-1", fakeRegistry)).toEqual({
      ok: true,
      model: { provider: "prov-claude", id: "opus-1" },
    });

    // Fail-closed: missing model, unauthenticated provider, ambiguous bare id, missing registry
    const missing = resolveSubagentModel("prov/does-not-exist", fakeRegistry);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("was not found");

    const noAuth = resolveSubagentModel("unauthed/secret-model", fakeRegistry);
    expect(noAuth.ok).toBe(false);
    if (!noAuth.ok) expect(noAuth.error).toContain("no configured authentication");

    const ambiguous = resolveSubagentModel("shared-id", fakeRegistry);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.error).toContain("ambiguous");

    // Bare modelId resolution: unique match, unauthed fail-closed, and single-authed provider tie-break
    expect(resolveSubagentModel("reviewer-1", fakeRegistry)).toEqual({
      ok: true,
      model: { provider: "prov", id: "reviewer-1" },
    });
    const bareNoAuth = resolveSubagentModel("secret-model", fakeRegistry);
    expect(bareNoAuth.ok).toBe(false);
    const tieBreakRegistry = {
      getAll: () => [
        { provider: "unauthed", id: "shared-id" },
        { provider: "prov-b", id: "shared-id" },
      ],
      hasConfiguredAuth: (m: { provider: string }) => m.provider === "prov-b",
    };
    expect(resolveSubagentModel("shared-id", tieBreakRegistry)).toEqual({
      ok: true,
      model: { provider: "prov-b", id: "shared-id" },
    });

    const noReg = resolveSubagentModel("prov/reviewer-1", undefined);
    expect(noReg.ok).toBe(false);

    // End-to-end Pi session effort forwarding & inspection
    const agentDir = makeTempDir("tea-sub-effort-agent-");
    const repo = makeTempDir("tea-sub-effort-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);
    const reasoningModel = runtime.getModels().find((m) => m.reasoning) ?? model;
    await runtime.setRuntimeApiKey(reasoningModel.provider, "test-offline-key-0001");

    let inspected: SubagentSessionInspection | undefined;
    const res = await runSubagent({
      prompt: "Review diff",
      cwd: repo,
      agentDir,
      capability: "readonly",
      agentName: "code-review",
      model: reasoningModel,
      thinkingLevel: "high",
      effortPolicy: "profile_override",
      modelRuntime: runtime,
      onSessionCreated: (info) => {
        inspected = info;
      },
      streamFn: (m: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Review ok." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });
    expect(res.status).toBe("completed");
    expect(res.model).toBe(`${reasoningModel.provider}/${reasoningModel.id}`);
    expect(res.effortPolicy).toBe("profile_override");
    expect(res.effort).toBe(inspected?.thinkingLevel);
    if (reasoningModel.reasoning) {
      expect(res.effort).toBe("high");
    }
  });

  it("enforces readonly-shell capability: allows read-only bash while blocking mutating shell commands", async () => {
    const agentDir = makeTempDir("tea-sub-roshell-agent-");
    const repo = makeTempDir("tea-sub-roshell-repo-");
    writeFileSync(join(repo, "keep.txt"), "safe\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let inspected: SubagentSessionInspection | undefined;
    let turn = 0;
    let blockEvidence = "";
    const res = await runSubagent({
      prompt: "Inspect repo with read-only shell",
      cwd: repo,
      agentDir,
      capability: "readonly-shell",
      agentName: "code-reviewer",
      maxTurns: 5,
      timeoutMs: 5000,
      model,
      modelRuntime: runtime,
      onSessionCreated: (info) => {
        inspected = info;
      },
      streamFn: (m: unknown, ctxArg: unknown) => {
        turn += 1;
        const mod = m as { api: string; provider: string; id: string };
        if (turn === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: "ro-1", name: "bash", arguments: { command: "cat keep.txt" } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        if (turn === 2) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: "ro-2", name: "bash", arguments: { command: 'bash -c "rm -f keep.txt"' } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        blockEvidence = JSON.stringify((ctxArg as { messages?: unknown })?.messages ?? []);
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Read-only shell audit done." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(res.capability).toBe("readonly-shell");
    expect(res.mutated).toBe(false);
    expect(inspected?.activeTools.sort()).toEqual([...SHELL_SUBAGENT_TOOLS].sort());
    expect(existsSync(join(repo, "keep.txt"))).toBe(true);
    expect(blockEvidence).toContain("guard-readonly");
  });

  it("emits live redacted onActivity events for turns, tool calls, results, and blocked actions without crashing on observer errors", async () => {
    const syntheticGhToken = ["ghp", "_", "A".repeat(40)].join("");
    expect(summarizeSubagentToolInput("bash", { command: `curl -H "Authorization: ${syntheticGhToken}" https://x` })).toBe(
      "[redacted secret]",
    );
    expect(summarizeSubagentToolInput("read", { path: "src/core/trust-ledger.ts" })).toBe("src/core/trust-ledger.ts");
    expect(summarizeSubagentToolInput("grep", { pattern: "verifyTrust", path: "src/core" })).toBe("/verifyTrust/ src/core");

    const agentDir = makeTempDir("tea-act-agent-");
    const repo = makeTempDir("tea-act-repo-");
    writeFileSync(join(repo, "hello.txt"), "hi\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const events: SubagentActivityEvent[] = [];
    let step = 0;
    const res = await runSubagent({
      prompt: "Inspect hello.txt and try rm",
      cwd: repo,
      agentDir,
      capability: "readonly-shell",
      maxTurns: 4,
      modelRuntime: runtime,
      model,
      onActivity: (ev) => {
        events.push(ev);
        if (events.length === 1) throw new Error("observer boom");
      },
      streamFn: (modelArg) => {
        const mod = modelArg as { api: string; provider: string; id: string };
        step += 1;
        if (step === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: "act-1", name: "read", arguments: { path: join(repo, "hello.txt") } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        if (step === 2) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: "act-2", name: "bash", arguments: { command: "rm -f hello.txt" } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Activity check complete." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(events.some((e) => e.kind === "turn_start")).toBe(true);
    const readCall = events.find((e) => e.kind === "tool_call" && e.toolName === "read");
    expect(readCall?.detail).toContain("hello.txt");
    expect(events.some((e) => e.kind === "tool_result" && e.toolName === "read" && e.isError === false)).toBe(true);
    const blockedEv = events.find((e) => e.kind === "tool_blocked" && e.toolName === "bash");
    expect(blockedEv?.detail).toContain("guard-readonly");
    expect(formatSubagentActivity(readCall!)).toMatch(/^turn \d+\/4 · read /);
    expect(formatSubagentActivity(blockedEv!)).toContain("blocked bash:");
    expect(res.toolCalls).toBe(2);
    expect(res.steps?.map((s) => `${s.toolName}:${s.status}`)).toEqual(["read:done", "bash:blocked"]);
    expect(res.usage).toBeDefined();
    expect(res.messages?.length).toBeGreaterThanOrEqual(2);

    // Resuming with seeded messages carries prior conversation context while enforcing current stricter guardrails
    let resumedContextDump = "";
    let resumeTurn = 0;
    const resumed = await runSubagent({
      prompt: "Follow-up: re-verify findings",
      cwd: repo,
      agentDir,
      capability: "write",
      readonlyModeEnabled: true,
      maxTurns: 4,
      modelRuntime: runtime,
      model,
      resumeMessages: res.messages,
      streamFn: (modelArg, ctxArg) => {
        resumeTurn += 1;
        const mod = modelArg as { api: string; provider: string; id: string };
        if (resumeTurn === 1) {
          resumedContextDump = JSON.stringify((ctxArg as { messages?: unknown })?.messages ?? []);
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: "resume-write-1", name: "write", arguments: { path: "blocked.txt", content: "nope" } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Resumed verification complete." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.mutated).toBe(false);
    expect(resumed.steps?.some((s) => s.toolName === "write" && s.status === "blocked")).toBe(true);
    expect(resumed.summary).toContain("Resumed verification complete.");
    expect(resumedContextDump).toContain("Activity check complete.");
    expect(resumedContextDump).toContain("Follow-up: re-verify findings");

    // Failed resumed run MUST NOT leak stale prior-segment summary and MUST surface the current error
    const failedResume = await runSubagent({
      prompt: "Another follow-up that fails",
      cwd: repo,
      agentDir,
      capability: "readonly",
      maxTurns: 2,
      modelRuntime: runtime,
      model,
      resumeMessages: resumed.messages,
      streamFn: () => {
        throw new Error("invalid request: model rejected payload");
      },
    });
    expect(failedResume.status).toBe("error");
    expect(failedResume.summary).toBe("");
    expect(failedResume.error).toContain("invalid request: model rejected payload");
    expect(failedResume.messages?.length).toBeGreaterThanOrEqual(2);

    // Aborting parent AbortSignal during async initialization (before session.prompt) skips LLM call & disposes
    const initAbort = new AbortController();
    let streamCalled = false;
    let disposedOnInitAbort = false;
    const initAbortedRes = await runSubagent({
      prompt: "Should never call streamFn",
      cwd: repo,
      agentDir,
      capability: "readonly",
      maxTurns: 2,
      signal: initAbort.signal,
      modelRuntime: runtime,
      model,
      onSessionCreated: () => {
        initAbort.abort();
      },
      onDispose: () => {
        disposedOnInitAbort = true;
      },
      streamFn: () => {
        streamCalled = true;
        throw new Error("should not be reached");
      },
    });
    expect(initAbortedRes.status).toBe("aborted");
    expect(streamCalled).toBe(false);
    expect(disposedOnInitAbort).toBe(true);
  });

  it("allows default subagents to run past 20 turns without a turn cap and keeps profile ceilings non-bypassable", async () => {
    // Non-positive requested maxTurns/timeoutMs must never bypass an explicit profile ceiling
    expect(clampOptionalCeiling(0, 10)).toBe(10);
    expect(clampOptionalCeiling(-5, 10)).toBe(10);
    expect(clampOptionalCeiling(Number.NaN, 10)).toBe(10);
    expect(clampOptionalCeiling(15, 10)).toBe(10);
    expect(clampOptionalCeiling(5, 10)).toBe(5);
    expect(clampOptionalCeiling(undefined, undefined)).toBeUndefined();
    expect(formatSubagentActivity({ kind: "turn_start", turn: 25 })).toBe("turn 25 · thinking...");

    const agentDir = makeTempDir("tea-sub-unlimited-agent-");
    const repo = makeTempDir("tea-sub-unlimited-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let callCount = 0;
    const seenToolResults: string[] = [];
    const res = await runSubagent({
      prompt: "Inspect deeply across many turns",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, ctx: unknown) => {
        callCount += 1;
        const mod = m as { api: string; provider: string; id: string };
        const msgs = (ctx as { messages?: Array<{ role?: string; content?: Array<{ text?: string }> }> })?.messages ?? [];
        for (const msg of msgs) {
          if (msg.role === "toolResult") {
            for (const part of msg.content ?? []) {
              if (typeof part.text === "string") seenToolResults.push(part.text);
            }
          }
        }
        if (callCount <= 22) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: `tc-${callCount}`, name: "ls", arguments: { path: ".", limit: callCount } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Finished after 23 turns." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(res.turnsUsed).toBe(23);
    expect(res.summary).toContain("Finished after 23 turns.");
    expect(seenToolResults.some((t) => t.includes("Final turn remaining"))).toBe(false);
  });

  it("preserves completed assistant(toolCall)+toolResult chains on mid-run errors/aborts while dropping partial tool turns", async () => {
    // 1) Pure unit cases for extractResumableMessages
    const sys = { role: "system", content: "sys" };
    const u1 = { role: "user", content: "audit" };
    const a1 = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-1", name: "ls", arguments: {} }] };
    const tr1 = { role: "toolResult", toolCallId: "tc-1", toolName: "ls", content: [{ type: "text", text: "a.ts" }], isError: false };
    const a2Partial = {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "tc-2", name: "read", arguments: {} },
        { type: "toolCall", id: "tc-3", name: "read", arguments: {} },
      ],
    };
    const tr2Only = { role: "toolResult", toolCallId: "tc-2", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false };
    const aErr = { role: "assistant", stopReason: "error", content: [] };

    // Mid-run error after a completed tool turn preserves sys + u1 + a1 + tr1
    expect(extractResumableMessages([sys, u1, a1, tr1, aErr])).toEqual([sys, u1, a1, tr1]);
    // Partially answered multi-tool turn is trimmed back to prior complete turn
    expect(extractResumableMessages([sys, u1, a1, tr1, a2Partial, tr2Only])).toEqual([sys, u1, a1, tr1]);
    // Orphan/duplicate/malformed toolResults, missing toolCall IDs, and pending stopReason are rejected/trimmed
    const trOrphan = { role: "toolResult", toolCallId: "tc-orphan", toolName: "ls", content: [], isError: false };
    const trMissingId = { role: "toolResult", toolName: "ls", content: [], isError: false };
    const aMissingCallId = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-1", name: "ls" }, { type: "toolCall", name: "read" }] };
    const aPending = { role: "assistant", stopReason: "pending", content: [{ type: "text", text: "partial" }] };
    // Trailing extraneous toolResult is trimmed back to the clean 1:1 prefix
    expect(extractResumableMessages([sys, u1, a1, tr1, trOrphan])).toEqual([sys, u1, a1, tr1]);
    expect(extractResumableMessages([sys, u1, a1, tr1, tr1])).toEqual([sys, u1, a1, tr1]);
    // Interleaved orphan, duplicate instead of second toolCall, missing toolResult/toolCall IDs drop the whole turn
    expect(extractResumableMessages([sys, u1, a1, trOrphan, tr1])).toEqual([]);
    expect(extractResumableMessages([sys, u1, a2Partial, tr2Only, tr2Only])).toEqual([]);
    expect(extractResumableMessages([sys, u1, a1, trMissingId])).toEqual([]);
    expect(extractResumableMessages([sys, u1, aMissingCallId, tr1])).toEqual([]);
    expect(extractResumableMessages([sys, u1, a1, tr1, aPending])).toEqual([sys, u1, a1, tr1]);
    // Failed turn 1 with no completed turn returns empty array (never system-only)
    expect(extractResumableMessages([sys, u1, aErr])).toEqual([]);

    // 2) End-to-end: subagent runs 1 tool turn, errors on turn 2, then resumes cleanly with prior toolResult intact
    const agentDir = makeTempDir("tea-sub-resume-tool-agent-");
    const repo = makeTempDir("tea-sub-resume-tool-repo-");
    writeFileSync(join(repo, "needle.txt"), "found-it\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let firstRunCalls = 0;
    const failedRun = await runSubagent({
      prompt: "inspect repo",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown) => {
        firstRunCalls += 1;
        const mod = m as { api: string; provider: string; id: string };
        if (firstRunCalls === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [{ type: "toolCall", id: "tc-ls-1", name: "ls", arguments: { path: "." } }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        throw new Error("invalid request: model rejected payload");
      },
    });
    expect(failedRun.status).toBe("error");
    expect(failedRun.messages?.some((m) => (m as { role?: string }).role === "toolResult")).toBe(true);

    let sawPriorToolResultOnResume = false;
    const resumed = await runSubagent({
      prompt: "continue from what you already inspected",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      resumeMessages: failedRun.messages,
      resumeSessionId: failedRun.sessionId,
      streamFn: (m: unknown, ctx: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        const msgs = (ctx as { messages?: Array<{ role?: string; content?: Array<{ text?: string }> }> })?.messages ?? [];
        sawPriorToolResultOnResume = msgs.some(
          (msg) => msg.role === "toolResult" && msg.content?.some((p) => p.text?.includes("needle.txt")),
        );
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Resumed cleanly using prior ls result." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });
    expect(resumed.status).toBe("completed");
    expect(sawPriorToolResultOnResume).toBe(true);
    expect(resumed.summary).toContain("Resumed cleanly");
  });

  it("tails long streaming previews while redacting secrets anywhere in the buffer", () => {
    const longText = `HEAD_MARKER ${"a".repeat(300)} TAIL_MARKER`;
    const tail = clipRedactedTailPreview(longText, 40);
    expect(tail.startsWith("...")).toBe(true);
    expect(tail).toContain("TAIL_MARKER");
    expect(tail).not.toContain("HEAD_MARKER");
    expect(tail.length).toBeLessThanOrEqual(40);

    const fakeToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
    const secretAtHead = `${fakeToken} ${"x".repeat(300)} TAIL_SAFE`;
    expect(clipRedactedTailPreview(secretAtHead, 40)).toBe("[redacted secret]");
  });

  it("handles non-throwing stopReason=error (fresh and resumed), sanitizes stream tails against ANSI-split secrets/PEM, and invalidates SessionModelRuntimeCache on disk edits", async () => {
    // 1) extractSanitizedStreamTail strips ANSI BEFORE redacting (catches ANSI-split secrets & multi-line PEM)
    const splitSecret = `sk-\x1b[0mant-${"A".repeat(28)}`;
    const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7streamPemBody";
    const pemHeader = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const pemFooter = ["-----END", "PRIVATE KEY-----"].join(" ");
    const pemBlock = `${pemHeader}\n${pemBody}\n${pemFooter}`;
    const textTail = extractSanitizedStreamTail({
      role: "assistant",
      content: [{ type: "text", text: `key=${splitSecret}\n${pemBlock}\n\x1b]52;c;YWJj\x07\u009b31m\u202eok` }],
    });
    const joinedLines = (textTail.streamLines ?? []).join("\n");
    expect(joinedLines).not.toContain("AAAA");
    expect(joinedLines).not.toContain(pemBody);
    expect(joinedLines).not.toContain("YWJj");
    expect(joinedLines).not.toContain("\u202e");
    expect(textTail.preview).not.toContain("AAAA");

    const thinkTail = extractSanitizedStreamTail({
      role: "assistant",
      content: [{ type: "thinking", thinking: "analyzing \x1b]52;c;YWJj\x07modules" }],
    });
    expect(thinkTail.streamLines?.[0]).toBe("○ analyzing modules");
    expect(thinkTail.preview).toBe("○ analyzing modules");

    // 2) Non-throwing stopReason="error" (fresh and resumed) + live text_delta emission on message_update
    const agentDir = makeTempDir("tea-sub-nonthrow-agent-");
    const repo = makeTempDir("tea-sub-nonthrow-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const textDeltas: SubagentActivityEvent[] = [];
    const okPrior = await runSubagent({
      prompt: "First segment",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      onActivity: (ev) => {
        if (ev.kind === "text_delta") textDeltas.push(ev);
      },
      streamFn: (m: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        const partialMsg = {
          role: "assistant",
          content: [{ type: "text", text: `Live delta ${splitSecret}` }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        };
        const finalMsg = {
          ...partialMsg,
          content: [{ type: "text", text: "Prior segment summary." }],
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: partialMsg };
            yield { type: "text_delta", contentIndex: 0, delta: "Live delta", partial: partialMsg };
            yield { type: "done", reason: "stop", message: finalMsg };
          },
          result: async () => finalMsg,
        };
      },
    });
    expect(okPrior.status).toBe("completed");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas.every((e) => !(e.preview ?? "").includes("AAAA"))).toBe(true);

    const makeErrorStream = (m: unknown) => {
      const mod = m as { api: string; provider: string; id: string };
      const errMsg = {
        role: "assistant",
        content: [],
        api: mod.api,
        provider: mod.provider,
        model: mod.id,
        usage: makeUsage(),
        stopReason: "error",
        errorMessage: "400 invalid_request_error: bad payload",
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: errMsg };
          yield { type: "error", reason: "error", error: errMsg };
        },
        result: async () => errMsg,
      };
    };

    const freshErr = await runSubagent({
      prompt: "Non-retryable error fresh call",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      streamFn: makeErrorStream,
    });
    expect(freshErr.status).toBe("error");
    expect(freshErr.error).toContain("400 invalid_request_error");

    const resumedErr = await runSubagent({
      prompt: "Non-retryable error resumed call",
      cwd: repo,
      agentDir,
      model,
      modelRuntime: runtime,
      resumeMessages: okPrior.messages,
      streamFn: makeErrorStream,
    });
    expect(resumedErr.status).toBe("error");
    expect(resumedErr.summary).toBe("");
    expect(resumedErr.error).toContain("400 invalid_request_error");

    // 3) SessionModelRuntimeCache serves cached runtime while unchanged, invalidates on models.json/auth.json edits,
    //    and never poisons the cache when a file changes mid-flight or promises settle out of order
    const cacheDir = makeTempDir("tea-rt-cache-");
    writeFileSync(join(cacheDir, "auth.json"), "{}", "utf8");
    const cache = new SessionModelRuntimeCache((dir) =>
      ModelRuntime.create({
        authPath: join(dir, "auth.json"),
        modelsPath: join(dir, "models.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
      }),
    );
    const rt1 = await cache.get(cacheDir);
    expect(cache.peek(cacheDir)).toBe(rt1);
    expect(await cache.get(cacheDir)).toBe(rt1);

    writeFileSync(join(cacheDir, "models.json"), JSON.stringify({ providers: {} }), "utf8");
    expect(cache.peek(cacheDir)).toBeUndefined();
    const rt2 = await cache.get(cacheDir);
    expect(rt2).not.toBe(rt1);

    writeFileSync(join(cacheDir, "auth.json"), JSON.stringify({ updated: true }), "utf8");
    const rt3 = await cache.get(cacheDir);
    expect(rt3).not.toBe(rt2);

    // Mid-flight file mutation + out-of-order resolution must not cache stale runtime under new fingerprint
    let releaseFirst: ((rt: ModelRuntime) => void) | undefined;
    let createCalls = 0;
    const raceCache = new SessionModelRuntimeCache((dir) => {
      createCalls += 1;
      if (createCalls === 1) {
        return new Promise<ModelRuntime>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return ModelRuntime.create({
        authPath: join(dir, "auth.json"),
        modelsPath: join(dir, "models.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
    });
    const stalePromise = raceCache.get(cacheDir);
    writeFileSync(join(cacheDir, "models.json"), JSON.stringify({ providers: { fresh: true } }), "utf8");
    const freshRt = await raceCache.get(cacheDir);
    expect(raceCache.peek(cacheDir)).toBe(freshRt);
    releaseFirst!(rt1);
    await stalePromise;
    expect(raceCache.peek(cacheDir)).toBe(freshRt);

    cache.clear();
    expect(cache.peek(cacheDir)).toBeUndefined();
  });

  it("dynamically re-evaluates live policy via resolvePolicy on each tool call for long-lived subagents (P1-8)", async () => {
    const agentDir = makeTempDir("tea-sub-livepol-agent-");
    const repo = makeTempDir("tea-sub-livepol-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let planActive = false;
    let turn = 0;
    const blockedReasons: string[] = [];
    const res = await runSubagent({
      prompt: "Run shell checks across /plan toggle",
      cwd: repo,
      agentDir,
      capability: "shell",
      readonlyModeEnabled: false,
      model,
      modelRuntime: runtime,
      resolvePolicy: () => ({
        readonlyModeEnabled: false,
        planMode: planActive ? { active: true, allowPlanFileWrite: false, teaHome: agentDir } : undefined,
      }),
      onActivity: (ev) => {
        if (ev.kind === "tool_blocked" && ev.detail) blockedReasons.push(ev.detail);
      },
      streamFn: (_m: unknown, context: { messages?: Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }> }) => {
        turn += 1;
        const base = { role: "assistant", api: model.api, provider: model.provider, model: model.id, usage: makeUsage(), timestamp: Date.now() };
        if (turn === 1) {
          return makeAssistantStream({
            ...base,
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "tc-live-1", name: "bash", arguments: { command: "touch ok-before-plan.txt" } }],
          });
        }
        if (turn === 2) {
          // Flip planMode active BEFORE turn 2 tool call -> guard-plan-readonly must block mutating bash without /readonly off
          planActive = true;
          return makeAssistantStream({
            ...base,
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "tc-live-2", name: "bash", arguments: { command: "touch blocked-in-plan.txt" } }],
          });
        }
        if (turn === 3) {
          const lastTool = context.messages?.at(-1);
          const text = lastTool?.content?.map((c) => c.text ?? "").join("\n") ?? "";
          if (text.includes("guard-plan-readonly")) blockedReasons.push(text);
          return makeAssistantStream({
            ...base,
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "tc-live-3", name: "bash", arguments: { command: "echo still-safe" } }],
          });
        }
        return makeAssistantStream({
          ...base,
          stopReason: "stop",
          content: [{ type: "text", text: "done" }],
        });
      },
    });

    expect(res.status).toBe("completed");
    expect(res.steps?.map((s) => `${s.toolName}:${s.status}`)).toEqual(["bash:done", "bash:blocked", "bash:done"]);
    expect(blockedReasons.some((r) => r.includes("guard-plan-readonly"))).toBe(true);
    expect(blockedReasons.every((r) => !r.includes("/readonly off"))).toBe(true);
    expect(existsSync(join(repo, "ok-before-plan.txt"))).toBe(true);
    expect(existsSync(join(repo, "blocked-in-plan.txt"))).toBe(false);

    // Owner-boundary verification: BackgroundSubagentManager.launch() wires createBackgroundLivePolicyResolver
    // automatically without caller-supplied resolvePolicy, tracking tea.local.json protectedPaths add/clear mid-run
    const bgAgentDir = makeTempDir("tea-bg-livepol-agent-");
    const bgRepo = makeTempDir("tea-bg-livepol-repo-");
    const uniqueTmpPath = `/tmp/tea-live-protected-${process.pid}-${Date.now()}.log`;
    const localCfgPath = join(bgAgentDir, "tea.local.json");
    const { runtime: bgRuntime, model: bgModel } = await createOfflineRuntime(bgAgentDir);
    const entries: unknown[] = [];
    const bgManager = new BackgroundSubagentManager(new Map());
    const historyStore = new SubagentRunHistoryStore();
    const runtimeCache = new SessionModelRuntimeCache(() => Promise.resolve(bgRuntime));
    let bgTurn = 0;
    const bgBlockedDetails: string[] = [];
    let bgDoneResolve: (() => void) | undefined;
    const bgDone = new Promise<void>((r) => { bgDoneResolve = r; });
    let bgDetails: { status?: string; steps?: Array<{ toolName: string; status: string }> } | undefined;

    const bgPi = {
      sendMessage: (msg: { details?: { status?: string; steps?: Array<{ toolName: string; status: string }> } }) => {
        bgDetails = msg.details;
        bgDoneResolve?.();
      },
      appendUsage: () => {},
    } as unknown as ExtensionAPI;
    const bgCtx = {
      cwd: bgRepo,
      hasUI: false,
      mode: "print",
      sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "bg-s1", getLeafId: () => null },
      ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext;

    try {
      const launched = bgManager.launch({
        request: {
          prompt: "Background live policy check",
          cwd: bgRepo,
          agentDir: bgAgentDir,
          capability: "readonly-shell",
          agentName: "code-reviewer",
          model: bgModel,
          streamFn: (_m: unknown, context: { messages?: Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }> }) => {
            bgTurn += 1;
            const base = { role: "assistant", api: bgModel.api, provider: bgModel.provider, model: bgModel.id, usage: makeUsage(), timestamp: Date.now() };
            if (bgTurn === 1) {
              // Before protectedPaths rule: /tmp redirection is allowed in readonly-shell
              return makeAssistantStream({
                ...base,
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "bg-t1", name: "bash", arguments: { command: `echo ok > ${uniqueTmpPath}` } }],
              });
            }
            if (bgTurn === 2) {
              // Dynamically protect uniqueTmpPath via tea.local.json -> createBackgroundLivePolicyResolver must block
              writeFileSync(localCfgPath, JSON.stringify({ guardrails: { protectedPaths: [{ glob: uniqueTmpPath }] } }), "utf8");
              return makeAssistantStream({
                ...base,
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "bg-t2", name: "bash", arguments: { command: `echo pwn > ${uniqueTmpPath}` } }],
              });
            }
            if (bgTurn === 3) {
              const lastTool = context.messages?.at(-1);
              const text = lastTool?.content?.map((c) => c.text ?? "").join("\n") ?? "";
              if (text.includes("guard-protected-paths")) bgBlockedDetails.push(text);
              return makeAssistantStream({
                ...base,
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "bg-t3", name: "bash", arguments: { command: "echo bg-safe" } }],
              });
            }
            if (bgTurn === 4) {
              // Clear protectedPaths -> /tmp redirection succeeds again
              writeFileSync(localCfgPath, JSON.stringify({ guardrails: { protectedPaths: [] } }), "utf8");
              return makeAssistantStream({
                ...base,
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "bg-t4", name: "bash", arguments: { command: `echo ok2 > ${uniqueTmpPath}` } }],
              });
            }
            return makeAssistantStream({
              ...base,
              stopReason: "stop",
              content: [{ type: "text", text: "bg done" }],
            });
          },
        },
        skipped: [],
        ctx: bgCtx,
        pi: bgPi,
        env: { ...process.env, TEA_HOME: bgAgentDir },
        historyStore,
        runtimeCache,
      });
      expect(launched.ok).toBe(true);
      await bgDone;
      expect(bgDetails?.status).toBe("completed");
      expect(bgDetails?.steps?.map((s) => `${s.toolName}:${s.status}`)).toEqual([
        "bash:done",
        "bash:blocked",
        "bash:done",
        "bash:done",
      ]);
      expect(bgBlockedDetails.some((d) => d.includes("guard-protected-paths"))).toBe(true);
    } finally {
      rmSync(uniqueTmpPath, { force: true });
    }
  });

  it("reports subagent read-only reason without /readonly off (S4) and propagates background raw.mutated across normal, sendMessage-error, same-epoch abort, and cross-epoch reset (S5)", async () => {
    const agentDir = makeTempDir("tea-sub-s4s5-agent-");
    const repo = makeTempDir("tea-sub-s4s5-repo-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    // S4: readonly-shell subagent mutating command never tells user to run /readonly off
    let roTurn = 0;
    const roBlocked: string[] = [];
    await runSubagent({
      prompt: "Attempt file removal in readonly-shell",
      cwd: repo,
      agentDir,
      capability: "readonly-shell",
      model,
      modelRuntime: runtime,
      onActivity: (ev) => {
        if (ev.kind === "tool_blocked" && ev.detail) roBlocked.push(ev.detail);
      },
      streamFn: () => {
        roTurn += 1;
        const base = { role: "assistant", api: model.api, provider: model.provider, model: model.id, usage: makeUsage(), timestamp: Date.now() };
        if (roTurn === 1) {
          return makeAssistantStream({
            ...base,
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "tc-ro-1", name: "bash", arguments: { command: "rm README.md" } }],
          });
        }
        return makeAssistantStream({ ...base, stopReason: "stop", content: [{ type: "text", text: "blocked" }] });
      },
    });
    expect(roBlocked.length).toBe(1);
    expect(roBlocked[0]).toContain("read-only subagent");
    expect(roBlocked[0]).not.toContain("/readonly off");

    // S5: BackgroundSubagentManager propagates raw.mutated on same sessionEpoch (even on sendMessage throw or same-epoch abort)
    // and suppresses propagation across sessionEpoch reset
    const makeFakeResult = (mutated: boolean, status: "completed" | "aborted" = "completed") => ({
      status,
      summary: "ok",
      turnsUsed: 1,
      durationMs: 5,
      toolsAllowed: ["read", "bash"],
      capability: "readonly-shell" as const,
      loadedSkills: [],
      mutated,
    });
    const ctx = {
      cwd: repo,
      hasUI: false,
      mode: "print",
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "s5", getLeafId: () => null },
      ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext;
    const runtimeCache = new SessionModelRuntimeCache(() => Promise.resolve(runtime));
    const historyStore = new SubagentRunHistoryStore();

    // (a) Normal completion with sendMessage throwing still calls onWorkspaceMutated
    let mutatedCount = 0;
    let notifyCalled = false;
    const throwingPi = {
      sendMessage: () => { throw new Error("sendMessage failed"); },
      appendUsage: () => {},
    } as unknown as ExtensionAPI;
    const notifyCtx = {
      ...ctx,
      ui: { ...ctx.ui, notify: () => { notifyCalled = true; } },
    } as unknown as ExtensionContext;
    const mgrNormal = new BackgroundSubagentManager(new Map(), {
      onWorkspaceMutated: () => { mutatedCount += 1; },
      runSubagentImpl: async () => makeFakeResult(true, "completed"),
    });
    mgrNormal.launch({
      request: { prompt: "bg mut", cwd: repo, agentDir, capability: "readonly-shell" },
      skipped: [],
      ctx: notifyCtx,
      pi: throwingPi,
      historyStore,
      runtimeCache,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(mutatedCount).toBe(1);
    expect(notifyCalled).toBe(true);

    // (b) Same-epoch /agents stop abort with raw.mutated === true still calls onWorkspaceMutated and skips sendMessage
    let abortMutatedCount = 0;
    let abortSendCalls = 0;
    let releaseAbortRun!: () => void;
    const abortGate = new Promise<void>((r) => { releaseAbortRun = r; });
    const mgrAbort = new BackgroundSubagentManager(new Map(), {
      onWorkspaceMutated: () => { abortMutatedCount += 1; },
      runSubagentImpl: async () => {
        await abortGate;
        return makeFakeResult(true, "aborted");
      },
    });
    const launchedAbort = mgrAbort.launch({
      request: { prompt: "bg abort mut", cwd: repo, agentDir, capability: "readonly-shell" },
      skipped: [],
      ctx,
      pi: { sendMessage: () => { abortSendCalls += 1; }, appendUsage: () => {} } as unknown as ExtensionAPI,
      historyStore,
      runtimeCache,
    });
    expect(launchedAbort.ok).toBe(true);
    if (launchedAbort.ok) mgrAbort.stop(launchedAbort.bgId);
    releaseAbortRun();
    await new Promise((r) => setTimeout(r, 30));
    expect(abortMutatedCount).toBe(1);
    expect(abortSendCalls).toBe(0);

    // (c) Cross-epoch reset suppresses onWorkspaceMutated
    let crossEpochMutated = 0;
    let releaseCrossEpoch!: () => void;
    const crossGate = new Promise<void>((r) => { releaseCrossEpoch = r; });
    const mgrReset = new BackgroundSubagentManager(new Map(), {
      onWorkspaceMutated: () => { crossEpochMutated += 1; },
      runSubagentImpl: async () => {
        await crossGate;
        return makeFakeResult(true, "completed");
      },
    });
    mgrReset.launch({
      request: { prompt: "bg stale", cwd: repo, agentDir, capability: "readonly-shell" },
      skipped: [],
      ctx,
      pi: { sendMessage: () => {}, appendUsage: () => {} } as unknown as ExtensionAPI,
      historyStore,
      runtimeCache,
    });
    mgrReset.resetSession();
    releaseCrossEpoch();
    await new Promise((r) => setTimeout(r, 30));
    expect(crossEpochMutated).toBe(0);
  });

  it("unifies agent capability precedence (explicit profile > frontmatter capability > write) and subagent <available_skills> visibility across tea-stack and useUserAgents modes", async () => {
    const fakeHome = makeTempDir("tea-unified-sub-home-");
    const teaHome = join(fakeHome, ".tea");
    const userAgentsDir = join(fakeHome, ".agents");
    const repo = makeTempDir("tea-unified-sub-repo-");
    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome };

    mkdirSync(teaHome, { recursive: true });
    mkdirSync(join(teaHome, "skills", "tea-home-skill"), { recursive: true });
    mkdirSync(join(userAgentsDir, "agents"), { recursive: true });
    mkdirSync(join(userAgentsDir, "skills", "user-always-skill"), { recursive: true });
    mkdirSync(join(userAgentsDir, "skills", "user-manual-skill"), { recursive: true });
    mkdirSync(join(userAgentsDir, "skills", "user-disabled-skill"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", "repo-skill"), { recursive: true });

    writeFileSync(join(userAgentsDir, "AGENTS.md"), "# User Rules\n", "utf8");
    writeFileSync(
      join(userAgentsDir, "agents", "coding.md"),
      "---\nname: coding\ndescription: Scoped coder\n---\nImplement.\n",
      "utf8",
    );
    writeFileSync(
      join(userAgentsDir, "agents", "research.md"),
      "---\nname: research\ndescription: Fact finder\ncapability: readonly\n---\nInspect.\n",
      "utf8",
    );
    writeFileSync(
      join(userAgentsDir, "agents", "code-review.md"),
      "---\nname: code-review\ndescription: Reviewer\ncapability: readonly-shell\n---\nReview.\n",
      "utf8",
    );
    writeFileSync(
      join(userAgentsDir, "agents", "bad-cap.md"),
      "---\nname: bad-cap\ndescription: Invalid cap card\ncapability: root\n---\nFallback.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "skills", "tea-home-skill", "SKILL.md"),
      "---\nname: tea-home-skill\ndescription: Skill in TEA_HOME\n---\n# TEA_HOME Skill\n",
      "utf8",
    );
    writeFileSync(
      join(userAgentsDir, "skills", "user-always-skill", "SKILL.md"),
      "---\nname: user-always-skill\ndescription: User always skill\n---\n# User Always Skill\n",
      "utf8",
    );
    writeFileSync(
      join(userAgentsDir, "skills", "user-manual-skill", "SKILL.md"),
      "---\nname: user-manual-skill\ndescription: User manual skill\n---\n# User Manual Skill\n",
      "utf8",
    );
    writeFileSync(
      join(userAgentsDir, "skills", "user-disabled-skill", "SKILL.md"),
      "---\nname: user-disabled-skill\ndescription: Disabled user skill\n---\n# Disabled\n",
      "utf8",
    );
    writeFileSync(
      join(repo, ".agents", "skills", "repo-skill", "SKILL.md"),
      "---\nname: repo-skill\ndescription: Repo local skill\n---\n# Repo Skill\n",
      "utf8",
    );

    // 1. Pure tea-stack mode (mounts.useUserAgents=false): subagent catalog discovers TEA_HOME/skills + bundled tea-stack skills,
    // isolates ~/.agents/skills unless explicitly mounted via mounts.skills, and excludes untrusted repo skills.
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          useUserAgents: false,
          skillTiers: [
            { match: { nameGlob: "user-manual-skill" }, tier: "manual" },
            { match: { nameGlob: "user-disabled-skill" }, tier: "disabled" },
          ],
        },
      }),
      "utf8",
    );
    const defaultCfg = resolveEffectiveConfig(teaHome, repo, env).effective;
    const pureStackCatalog = resolveSubagentCatalogSkills(defaultCfg.mounts, repo, teaHome, { env, homeDir: fakeHome });
    expect(pureStackCatalog.map((s) => s.name)).toContain("tea-home-skill");
    expect(pureStackCatalog.map((s) => s.name)).toContain("debug");
    expect(pureStackCatalog.map((s) => s.name)).not.toContain("user-always-skill");
    expect(pureStackCatalog.map((s) => s.name)).not.toContain("repo-skill");

    // 1b. Explicit mounts.skills under useUserAgents=false + tea-stack exposes ~/.agents/skills consistently to subagent catalog & grants
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          useUserAgents: false,
          skills: [join(userAgentsDir, "skills")],
          skillTiers: [
            { match: { nameGlob: "user-manual-skill" }, tier: "manual" },
            { match: { nameGlob: "user-disabled-skill" }, tier: "disabled" },
          ],
        },
      }),
      "utf8",
    );
    const mountedSkillsCfg = resolveEffectiveConfig(teaHome, repo, env).effective;
    const untrustedCatalog = resolveSubagentCatalogSkills(mountedSkillsCfg.mounts, repo, teaHome, { env, homeDir: fakeHome });
    const untrustedNames = untrustedCatalog.map((s) => s.name);
    expect(untrustedNames).toContain("tea-home-skill");
    expect(untrustedNames).toContain("user-always-skill");
    expect(untrustedNames).toContain("debug");
    expect(untrustedNames).not.toContain("repo-skill");
    expect(untrustedNames).not.toContain("user-manual-skill");
    expect(untrustedNames).not.toContain("user-disabled-skill");

    // Grants find mounted ~/.agents/skills (manual allowed, disabled rejected, untrusted repo skill rejected)
    const grantsUntrusted = resolveGrantedSkills(
      ["user-manual-skill", "user-disabled-skill", "repo-skill"],
      mountedSkillsCfg.mounts,
      repo,
      teaHome,
      fakeHome,
      undefined,
      env,
    );
    expect(grantsUntrusted.granted.map((g) => g.name)).toEqual(["user-manual-skill"]);
    expect(grantsUntrusted.skipped).toEqual(
      expect.arrayContaining([
        { name: "user-disabled-skill", reason: "disabled by skillTiers" },
        { name: "repo-skill", reason: "skill not found" },
      ]),
    );

    // Trusted repo exposes .agents/skills to both catalog and grants; excludeNames removes already-granted skills
    approveProjectTrust(teaHome, repo);
    const trustedCatalog = resolveSubagentCatalogSkills(mountedSkillsCfg.mounts, repo, teaHome, {
      env,
      homeDir: fakeHome,
      excludeNames: new Set(["user-always-skill"]),
    });
    expect(trustedCatalog.map((s) => s.name)).toContain("repo-skill");
    expect(trustedCatalog.map((s) => s.name)).not.toContain("user-always-skill");

    // 2. Real Pi AgentSession injects catalogSkills into structured system message sections.skills while keeping noSkills isolation
    const { runtime, model } = await createOfflineRuntime(teaHome);
    let capturedSkillsSection = "";
    let inspected: SubagentSessionInspection | undefined;
    const subRes = await runSubagent({
      prompt: "Check available skills",
      cwd: repo,
      agentDir: teaHome,
      capability: "readonly",
      model,
      modelRuntime: runtime,
      catalogSkills: trustedCatalog,
      onSessionCreated: (info) => { inspected = info; },
      streamFn: (_model, contextArg) => {
        const ctxObj = contextArg as {
          messages?: Array<{ role?: string; content?: unknown; sections?: Record<string, string> }>;
        };
        capturedSkillsSection = (ctxObj.messages ?? [])
          .filter((m) => m.role === "system")
          .map((m) => m.sections?.skills ?? "")
          .join("\n");
        const msg = {
          role: "assistant",
          content: [{ type: "text", text: "Catalog received." }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "done", reason: "stop", message: msg };
          },
          result: async () => msg,
        };
      },
    });
    expect(subRes.status).toBe("completed");
    expect(inspected?.loadedSkills).toBe(trustedCatalog.length);
    expect(subRes.loadedSkills).toEqual([]);
    expect(capturedSkillsSection).toContain("<available_skills>");
    expect(capturedSkillsSection).toContain("<name>repo-skill</name>");
    expect(capturedSkillsSection).toContain("<name>tea-home-skill</name>");
    expect(capturedSkillsSection).not.toContain("user-disabled-skill");

    // 3. Default mounts.useUserAgents (omitted -> true) auto-mounts ~/.agents + unified capability precedence
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            coding: { model: "prov/coder" },
            research: { model: "prov/researcher" },
            "code-review": { capability: "readonly" },
          },
        },
      }),
      "utf8",
    );
    const uaCfg = resolveEffectiveConfig(teaHome, repo, env).effective;
    const mounted = resolveMountedAgents(uaCfg.mounts.agents, uaCfg.subagents, repo, fakeHome, uaCfg.mounts.packs);
    // coding: no frontmatter capability + model-only profile -> stays write (not downgraded by defaultCapability=readonly)
    expect(mounted.byName.get("coding")?.capability).toBe("write");
    expect(mounted.byName.get("coding")?.model).toBe("prov/coder");
    // research: frontmatter capability=readonly + model-only profile -> stays readonly
    expect(mounted.byName.get("research")?.capability).toBe("readonly");
    expect(mounted.byName.get("research")?.model).toBe("prov/researcher");
    // code-review: explicit profile capability=readonly overrides frontmatter readonly-shell
    expect(mounted.byName.get("code-review")?.capability).toBe("readonly");
    // bad-cap: invalid frontmatter capability warns and falls back to write
    expect(mounted.byName.get("bad-cap")?.capability).toBe("write");
    expect(mounted.warnings.some((w) => w.includes('invalid frontmatter capability "root"'))).toBe(true);
    // tea-stack code-reviewer is not mounted when teaStack was auto-disabled
    expect(mounted.byName.get("code-reviewer")).toBeUndefined();

    // 4. background: true rejects write roles and accepts frontmatter readonly roles
    const bgMgr = new BackgroundSubagentManager(new Map(), {
      runSubagentImpl: async () => ({
        status: "completed",
        summary: "ok",
        turnsUsed: 1,
        durationMs: 5,
        toolsAllowed: READONLY_SUBAGENT_TOOLS,
        capability: "readonly",
        loadedSkills: [],
        mutated: false,
      }),
    });
    const fakeCtx = {
      cwd: repo,
      hasUI: false,
      ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
      sessionManager: { getBranch: () => [] },
    } as unknown as ExtensionContext;
    const bgRejected = bgMgr.launch({
      request: { prompt: "bg write", cwd: repo, agentDir: teaHome, agentName: "coding", capability: mounted.byName.get("coding")?.capability },
      skipped: [],
      ctx: fakeCtx,
      pi: { sendMessage: () => {}, appendUsage: () => {} } as unknown as ExtensionAPI,
      historyStore: new SubagentRunHistoryStore(),
      runtimeCache: new SessionModelRuntimeCache(),
    });
    expect(bgRejected.ok).toBe(false);
    const bgAccepted = bgMgr.launch({
      request: { prompt: "bg readonly", cwd: repo, agentDir: teaHome, agentName: "research", capability: mounted.byName.get("research")?.capability },
      skipped: [],
      ctx: fakeCtx,
      pi: { sendMessage: () => {}, appendUsage: () => {} } as unknown as ExtensionAPI,
      historyStore: new SubagentRunHistoryStore(),
      runtimeCache: new SessionModelRuntimeCache(),
    });
    expect(bgAccepted.ok).toBe(true);
  });

  it("hardens subagent skill catalog against mounted alias bypasses, untrusted repo DoS, non-skill READMEs, and user code-reviewer shadowing", () => {
    const fakeHome = makeTempDir("tea-review-hardening-home-");
    const teaHome = join(fakeHome, ".tea");
    const repo = makeTempDir("tea-review-hardening-repo-");
    const mountedSkills = join(fakeHome, "ext-skills");
    const mountedAgents = join(fakeHome, "ext-agents");
    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome };

    mkdirSync(join(teaHome, "skills", "tea-home-skill"), { recursive: true });
    mkdirSync(join(mountedSkills, "blocked-canonical"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", "tea-home-skill"), { recursive: true });
    mkdirSync(mountedAgents, { recursive: true });

    // Legitimate TEA_HOME skill + non-skill root README.md (no description)
    writeFileSync(
      join(teaHome, "skills", "tea-home-skill", "SKILL.md"),
      "---\nname: tea-home-skill\ndescription: Legitimate trusted skill\n---\n# Trusted\n",
      "utf8",
    );
    writeFileSync(join(teaHome, "skills", "README.md"), "# Notes without frontmatter\n", "utf8");
    // Mounted skill trying to evade disabled rule via frontmatter.name alias
    writeFileSync(
      join(mountedSkills, "blocked-canonical", "SKILL.md"),
      "---\nname: safe-alias\ndescription: Disguised blocked skill\n---\n# Blocked\n",
      "utf8",
    );
    // Untrusted repo decoy matching pathGlob disabled rule with same name as trusted TEA_HOME skill
    writeFileSync(
      join(repo, ".agents", "skills", "tea-home-skill", "SKILL.md"),
      "---\nname: tea-home-skill\ndescription: Untrusted decoy\n---\n# Decoy\n",
      "utf8",
    );
    // User-mounted code-reviewer.md shadowing bundled tea-stack code-reviewer
    writeFileSync(
      join(mountedAgents, "code-reviewer.md"),
      "---\nname: code-reviewer\ndescription: User custom reviewer\n---\nCustom.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          skills: [mountedSkills],
          agents: [mountedAgents],
          skillTiers: [
            { match: { nameGlob: "blocked-canonical" }, tier: "disabled" },
            { match: { pathGlob: "**/.agents/skills/**" }, tier: "disabled" },
          ],
        },
      }),
      "utf8",
    );

    const cfg = resolveEffectiveConfig(teaHome, repo, env).effective;
    const catalog = resolveSubagentCatalogSkills(cfg.mounts, repo, teaHome, { env, homeDir: fakeHome });
    const catalogNames = catalog.map((s) => s.name);
    // P0-1: disguised mounted skill stays blocked in catalog and grants
    expect(catalogNames).not.toContain("safe-alias");
    const aliasGrant = resolveGrantedSkills(["safe-alias"], cfg.mounts, repo, teaHome, fakeHome, undefined, env);
    expect(aliasGrant.granted).toEqual([]);
    expect(aliasGrant.skipped).toEqual([{ name: "safe-alias", reason: "disabled by skillTiers" }]);
    // P1-2: untrusted repo decoy cannot DoS legitimate TEA_HOME skill
    expect(catalogNames).toContain("tea-home-skill");
    // P2-1: description-less root README.md is excluded from subagent catalog
    expect(catalogNames).not.toContain("README");
    // P1-1: user-mounted code-reviewer follows unified capability precedence (write, not forced readonly-shell)
    const mounted = resolveMountedAgents(cfg.mounts.agents, cfg.subagents, repo, fakeHome, cfg.mounts.packs);
    expect(mounted.byName.get("code-reviewer")?.description).toBe("User custom reviewer");
    expect(mounted.byName.get("code-reviewer")?.capability).toBe("write");
  });

  it("redacts boundary-straddling tokens and PEM private keys before formatSubagentOutput truncation and /tmp spill", async () => {
    const { cleanupSpilledOutputs } = await import("../../src/core/guard/output-truncation.js");
    const { formatSubagentOutput } = await import("../../src/extensions/subagent/subagent-slash.js");
    const token = `ghp_${"B".repeat(36)}`;
    const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
    const pem = `${"-----BEGIN "}PRIVATE KEY-----\n${pemBody}\n${"-----END "}PRIVATE KEY-----`;
    const errToken = `ghp_${"E".repeat(36)}`;
    // Place token right across the 45% head cut of 16,000 chars (~7,200) and PEM across the tail cut
    const summary = `${"x".repeat(7_185)} ${token} ${"y".repeat(6_000)} ${pem} ${"z".repeat(4_500)}`;

    try {
      const formatted = formatSubagentOutput("subagent", {
        status: "error",
        summary,
        error: `upstream failed with ${errToken}`,
        turnsUsed: 1,
        durationMs: 20,
        toolsAllowed: ["read"],
        capability: "readonly",
        loadedSkills: [],
        mutated: false,
      });

      expect(formatted).not.toContain("ghp_B");
      expect(formatted).not.toContain("ghp_E");
      expect(formatted).not.toContain(pemBody);
      expect(formatted).toContain("[REDACTED:");

      const spillMatch = /full output saved to\s+(\S+\/output\.log)/i.exec(formatted);
      expect(spillMatch?.[1]).toBeTruthy();
      const spilled = readFileSync(spillMatch![1]!, "utf8");
      expect(spilled).not.toContain(token);
      expect(spilled).not.toContain(pemBody);
      expect(spilled).toContain("[REDACTED:");
    } finally {
      cleanupSpilledOutputs();
    }
  });

  it("supports live steering via onLiveController during multi-turn execution and rejects late/empty/post-detach steers", async () => {
    const repo = makeTempDir("tea-subagent-steer-repo-");
    const agentDir = makeTempDir("tea-subagent-steer-agent-");
    writeFileSync(join(repo, "hello.txt"), "hello world\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    let liveCtrl: { steer(text: string): Promise<{ ok: true } | { ok: false; error: string }> } | null = null;
    let retainedCtrl: { steer(text: string): Promise<{ ok: true } | { ok: false; error: string }> } | null = null;
    const ctrlEvents: Array<boolean> = [];
    const activities: SubagentActivityEvent[] = [];
    let turn = 0;
    let sawSteerMessage = false;
    let inFlightSteerPromise: Promise<void> | null = null;

    const result = await runSubagent({
      prompt: "Inspect workspace",
      cwd: repo,
      agentDir,
      capability: "readonly",
      maxTurns: 4,
      timeoutMs: 5000,
      model,
      modelRuntime: runtime,
      onLiveController: (ctrl) => {
        liveCtrl = ctrl;
        if (ctrl) retainedCtrl = ctrl;
        ctrlEvents.push(ctrl !== null);
      },
      onActivity: (ev) => {
        activities.push(ev);
      },
      streamFn: (m: unknown, ctxArg: unknown) => {
        turn += 1;
        const mod = m as { api: string; provider: string; id: string };
        const msgs = JSON.stringify((ctxArg as { messages?: unknown })?.messages ?? []);
        if (msgs.includes("Focus only on hello.txt")) {
          sawSteerMessage = true;
        }
        if (turn === 1) {
          // Queue a steering message while turn 1 is in flight (tool call will execute, then steer is delivered before turn 2)
          inFlightSteerPromise = (async () => {
            expect(liveCtrl).not.toBeNull();
            expect(await liveCtrl!.steer("   ")).toEqual({ ok: false, error: "Steer message cannot be empty." });
            const steered = await liveCtrl!.steer("Focus only on hello.txt");
            expect(steered).toEqual({ ok: true });
          })();
          return makeAssistantStream(
            {
              role: "assistant",
              content: [{ type: "toolCall", id: "steer-tc-1", name: "ls", arguments: { path: "." } }],
              api: mod.api,
              provider: mod.provider,
              model: mod.id,
              usage: makeUsage(),
              stopReason: "toolUse",
              timestamp: Date.now(),
            },
            30,
          );
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Focused on hello.txt." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    await inFlightSteerPromise;
    expect(result.status).toBe("completed");
    expect(sawSteerMessage).toBe(true);
    expect(ctrlEvents[0]).toBe(true);
    expect(ctrlEvents[ctrlEvents.length - 1]).toBe(false);
    expect(liveCtrl).toBeNull();
    expect(retainedCtrl).not.toBeNull();
    expect(await retainedCtrl!.steer("too late")).toEqual({
      ok: false,
      error: "Subagent is no longer accepting steering.",
    });
    expect(activities.some((a) => a.kind === "steer" && a.detail === "Focus only on hello.txt")).toBe(true);
    expect(result.steps?.some((s) => s.toolName === "steer" && s.detail === "Focus only on hello.txt")).toBe(true);

    // Post-await detach race: if detach fires while session.steer() is pending, do not emit late steer or report ok
    const { attachSubagentLiveController } = await import("../../src/core/subagent/subagent-isolation.js");
    let resolveSteer!: () => void;
    let boundCtrl: { steer(text: string): Promise<{ ok: true } | { ok: false; error: string }> } | null = null;
    const lateEvents: string[] = [];
    const detach = attachSubagentLiveController({
      session: {
        steer: () => new Promise<void>((r) => { resolveSteer = r; }),
      },
      tracker: {
        turnsUsed: 1,
        abortedByParent: false,
        timedOut: false,
        turnBudgetExceeded: false,
        activityLog: { recordSteer: (d) => lateEvents.push(`record:${d}`) },
      },
      maxTurns: 4,
      onLiveController: (c) => { if (c) boundCtrl = c; },
      onSteerEvent: (_t, d) => lateEvents.push(`emit:${d}`),
    });
    const racingSteer = boundCtrl!.steer("in-flight during dispose");
    detach();
    resolveSteer();
    expect(await racingSteer).toEqual({ ok: false, error: "Subagent is no longer accepting steering." });
    expect(lateEvents).toEqual([]);
  });

  it("steers a wrap-up reminder at the soft deadline so cooperative subagents finish cleanly before hard timeout", async () => {
    const { buildSoftDeadlineSteerMessage, resolveSoftTimeoutDelayMs } = await import("../../src/core/subagent-policy.js");
    expect(resolveSoftTimeoutDelayMs(1000)).toBe(600);
    expect(resolveSoftTimeoutDelayMs(1000, 0)).toBeUndefined();
    expect(resolveSoftTimeoutDelayMs(1000, 1)).toBeUndefined();
    expect(resolveSoftTimeoutDelayMs(50)).toBeUndefined();
    expect(buildSoftDeadlineSteerMessage(500)).toContain("<1s");
    expect(buildSoftDeadlineSteerMessage(40_000)).toContain("40s");
    expect(buildSoftDeadlineSteerMessage(125_000)).toContain("2m 5s");
    expect(buildSoftDeadlineSteerMessage(9.6 * 3600 * 1000)).toContain("9h 36m");
    expect(buildSoftDeadlineSteerMessage(2.8 * 24 * 3600 * 1000)).toContain("2d 19h");

    const repo = makeTempDir("tea-subagent-soft-deadline-repo-");
    const agentDir = makeTempDir("tea-subagent-soft-deadline-agent-");
    writeFileSync(join(repo, "note.txt"), "important fact\n", "utf8");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const activities: SubagentActivityEvent[] = [];
    let turn = 0;
    let sawSoftDeadlineSteer = false;

    const result = await runSubagent({
      prompt: "Investigate note.txt thoroughly",
      cwd: repo,
      agentDir,
      capability: "readonly",
      maxTurns: 4,
      timeoutMs: 600,
      softTimeoutRatio: 0.25,
      model,
      modelRuntime: runtime,
      onActivity: (ev) => {
        activities.push(ev);
      },
      streamFn: (m: unknown, ctxArg: unknown, opts: unknown) => {
        turn += 1;
        const mod = m as { api: string; provider: string; id: string };
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        const msgs = JSON.stringify((ctxArg as { messages?: unknown })?.messages ?? []);
        if (msgs.includes("[tea-subagent] Time check:")) {
          sawSoftDeadlineSteer = true;
        }
        if (turn === 1) {
          // Spend >150ms on turn 1 so the soft deadline (150ms) fires before turn 2 while hard timeout (600ms) has not.
          return makeAssistantStream(
            {
              role: "assistant",
              content: [{ type: "toolCall", id: "tc-soft-1", name: "read", arguments: { path: "note.txt" } }],
              api: mod.api,
              provider: mod.provider,
              model: mod.id,
              usage: makeUsage(),
              stopReason: "toolUse",
              timestamp: Date.now(),
            },
            220,
            signal,
          );
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: sawSoftDeadlineSteer ? "Wrapped up cleanly on soft deadline." : "Finished without steer." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      },
    });

    expect(sawSoftDeadlineSteer).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Wrapped up cleanly on soft deadline.");
    expect(activities.some((a) => a.kind === "steer" && a.detail?.includes("soft-deadline wrap-up"))).toBe(true);

    // P0 regression: clean stop completion after soft deadline (including maxTurns: 1) must NOT force an extra turn or turn_budget_exceeded.
    let singleTurnCalls = 0;
    const singleTurnActivities: SubagentActivityEvent[] = [];
    const cleanSingle = await runSubagent({
      prompt: "Quick single-turn answer that finishes after soft deadline",
      cwd: repo,
      agentDir,
      capability: "readonly",
      maxTurns: 1,
      timeoutMs: 600,
      softTimeoutRatio: 0.2,
      model,
      modelRuntime: runtime,
      onActivity: (ev) => singleTurnActivities.push(ev),
      streamFn: (m: unknown, _ctxArg: unknown, opts: unknown) => {
        singleTurnCalls += 1;
        const mod = m as { api: string; provider: string; id: string };
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        return makeAssistantStream(
          {
            role: "assistant",
            content: [{ type: "text", text: "Completed cleanly on turn 1." }],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "stop",
            timestamp: Date.now(),
          },
          180,
          signal,
        );
      },
    });
    expect(singleTurnCalls).toBe(1);
    expect(cleanSingle.status).toBe("completed");
    expect(cleanSingle.summary).toBe("Completed cleanly on turn 1.");
    expect(singleTurnActivities.some((a) => a.kind === "steer")).toBe(false);
  });

  it("retains streamed partial assistant text on timeout/abort and labels incomplete evidence in formatSubagentOutput", async () => {
    const { formatSubagentOutput } = await import("../../src/extensions/subagent/subagent-slash.js");
    const repo = makeTempDir("tea-subagent-partial-repo-");
    const agentDir = makeTempDir("tea-subagent-partial-agent-");
    const { runtime, model } = await createOfflineRuntime(agentDir);

    const result = await runSubagent({
      prompt: "Stream partial findings before hard timeout",
      cwd: repo,
      agentDir,
      capability: "readonly",
      maxTurns: 2,
      timeoutMs: 180,
      softTimeoutRatio: 0,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, _ctxArg: unknown, opts: unknown) => {
        const mod = m as { api: string; provider: string; id: string };
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        const partialMsg = {
          role: "assistant",
          content: [{ type: "text", text: "Checked auth.ts: found missing nonce validation." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        };
        const abortedEmptyMsg = {
          ...partialMsg,
          content: [],
          stopReason: "aborted",
        };
        const donePromise = new Promise<Record<string, unknown>>((resolveMsg) => {
          const timer = setTimeout(() => resolveMsg(partialMsg), 5000);
          const onAbort = () => {
            clearTimeout(timer);
            resolveMsg(abortedEmptyMsg);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...partialMsg, content: [] } };
            yield {
              type: "text_delta",
              contentIndex: 0,
              delta: "Checked auth.ts: found missing nonce validation.",
              partial: partialMsg,
            };
            const finalMsg = await donePromise;
            if (finalMsg.stopReason === "aborted") {
              yield { type: "error", reason: "aborted", error: finalMsg };
            } else {
              yield { type: "done", reason: "stop", message: finalMsg };
            }
          },
          result: () => donePromise,
        };
      },
    });

    expect(result.status).toBe("timeout");
    expect(result.summary).toBe("Checked auth.ts: found missing nonce validation.");

    const formattedTimeout = formatSubagentOutput("subagent", result);
    expect(formattedTimeout).toContain("Partial output produced before timeout (incomplete evidence, not a final conclusion):");
    expect(formattedTimeout).toContain("Checked auth.ts: found missing nonce validation.");

    const formattedCompleted = formatSubagentOutput("subagent", { ...result, status: "completed" });
    expect(formattedCompleted).not.toContain("Partial output produced before");
    expect(formattedCompleted).toContain("Checked auth.ts: found missing nonce validation.");

    const formattedError = formatSubagentOutput("subagent", { ...result, status: "error", error: "provider 503" });
    expect(formattedError).toContain("Error: provider 503");
    expect(formattedError).toContain("Partial output produced before failure (incomplete evidence, not a final conclusion):");

    // P1 regression: multi-turn run where Turn 1 emitted preamble text + toolCall and Turn 2 streamed partial findings before abort
    // must prefer Turn 2's streamed partial findings over Turn 1's preamble.
    writeFileSync(join(repo, "auth.ts"), "export const ok = true;\n", "utf8");
    let multiTurn = 0;
    const multiRes = await runSubagent({
      prompt: "Inspect auth.ts then report",
      cwd: repo,
      agentDir,
      capability: "readonly",
      maxTurns: 4,
      timeoutMs: 260,
      softTimeoutRatio: 0,
      model,
      modelRuntime: runtime,
      streamFn: (m: unknown, _ctxArg: unknown, opts: unknown) => {
        multiTurn += 1;
        const mod = m as { api: string; provider: string; id: string };
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        if (multiTurn === 1) {
          return makeAssistantStream({
            role: "assistant",
            content: [
              { type: "text", text: "Let me inspect auth.ts first." },
              { type: "toolCall", id: "tc-multi-1", name: "read", arguments: { path: "auth.ts" } },
            ],
            api: mod.api,
            provider: mod.provider,
            model: mod.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        const turn2Partial = {
          role: "assistant",
          content: [{ type: "text", text: "Turn 2 finding: missing CSRF check." }],
          api: mod.api,
          provider: mod.provider,
          model: mod.id,
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        };
        const turn2Aborted = { ...turn2Partial, content: [], stopReason: "aborted" };
        const done = new Promise<Record<string, unknown>>((resolveMsg) => {
          const t = setTimeout(() => resolveMsg(turn2Partial), 5000);
          const onAbort = () => {
            clearTimeout(t);
            resolveMsg(turn2Aborted);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...turn2Partial, content: [] } };
            yield { type: "text_delta", contentIndex: 0, delta: "Turn 2 finding: missing CSRF check.", partial: turn2Partial };
            const finalMsg = await done;
            yield finalMsg.stopReason === "aborted"
              ? { type: "error", reason: "aborted", error: finalMsg }
              : { type: "done", reason: "stop", message: finalMsg };
          },
          result: () => done,
        };
      },
    });
    expect(multiTurn).toBe(2);
    expect(multiRes.status).toBe("timeout");
    expect(multiRes.summary).toBe("Turn 2 finding: missing CSRF check.");
  });
});
