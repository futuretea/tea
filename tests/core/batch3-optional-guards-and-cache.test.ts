import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultResourceLoader, type ExtensionAPI, type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBundledToolCommand } from "../../src/cli/bundled-tool.js";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { runCli } from "../../src/cli/main.js";
import { resolveMountedAgents } from "../../src/core/agent-cards.js";
import { resolveEffectiveConfig, syncGlobalPiSettings } from "../../src/core/config-layers.js";
import { USER_AGENTS_SKILLS_EXCLUDE_PATTERN, resolveBundledPackDir } from "../../src/core/config/bundled-packs.js";
import { resolveBundledToolBinary, withBundledToolsPath } from "../../src/core/config/bundled-tools.js";
import { clearEffectiveConfigCache, resolveEffectiveConfigCached } from "../../src/core/config/config-cache.js";
import { runSingleGate } from "../../src/core/gate-engine.js";
import { FileReadLedger } from "../../src/core/guard/read-ledger.js";
import { RunawayLoopGuard } from "../../src/core/guard/runaway-guard.js";
import { estimateSkillPromptTokens, resolveExternalMounts } from "../../src/core/mounts.js";
import { redactHighConfidenceSecrets } from "../../src/core/guardrails.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { registerMountsExtension } from "../../src/extensions/mounts-ext.js";
import { prepareSubagentRequest } from "../../src/extensions/subagent/subagent-request.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakePi() {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const pi = {
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand() {},
    registerTool() {},
    registerMessageRenderer() {},
    appendEntry() {},
    getAllTools: () => [],
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

function createFakeCtx(cwd: string, notifications: Array<{ text: string; level: string }> = []): ExtensionContext {
  return {
    cwd,
    hasUI: true,
    mode: "tui",
    thinkingLevel: "medium",
    ui: {
      setStatus: () => {},
      notify: (text: string, level: string) => notifications.push({ text, level }),
      confirm: async () => false,
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
      getBranch: () => [],
      getSessionId: () => "sess-b3",
    },
  } as unknown as ExtensionContext;
}

afterEach(() => {
  clearEffectiveConfigCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 3 core primitives: FileReadLedger, RunawayLoopGuard, config cache", () => {
  it("tracks read/write freshness, detects blind/stale overwrites, and bounds LRU entries", () => {
    const repo = makeTempDir("tea-b3-ledger-");
    const target = join(repo, "app.ts");
    const ledger = new FileReadLedger();

    // New file creation is always allowed
    expect(ledger.checkBeforeWrite("new-file.ts", repo)).toEqual({ status: "ok" });

    // Unread existing file is flagged as unread
    writeFileSync(target, "const a = 1;\n", "utf8");
    expect(ledger.checkBeforeWrite("app.ts", repo).status).toBe("unread");

    // Recording a read allows subsequent write
    ledger.recordRead("app.ts", repo);
    expect(ledger.checkBeforeWrite("./app.ts", repo)).toEqual({ status: "ok" });

    // External modification on disk marks the snapshot stale
    writeFileSync(target, "const a = 222;\n", "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(target, future, future);
    expect(ledger.checkBeforeWrite(target, repo).status).toBe("stale");

    // Re-recording restores freshness
    ledger.recordRead(target, repo);
    expect(ledger.checkBeforeWrite(target, repo)).toEqual({ status: "ok" });

    ledger.clear();
    expect(ledger.checkBeforeWrite(target, repo).status).toBe("unread");
  });

  it("detects repeated identical tool calls and consecutive tool errors without throwing on exotic inputs", () => {
    const guard = new RunawayLoopGuard();

    expect(guard.observe({ toolName: "grep", input: { b: 2, a: 1 }, isError: false }, 3)).toBeNull();
    expect(guard.observe({ toolName: "grep", input: { a: 1, b: 2 }, isError: false }, 3)).toBeNull();
    const repeatHint = guard.observe({ toolName: "grep", input: { a: 1, b: 2 }, isError: false }, 3);
    expect(repeatHint).toContain("<tea-runaway-hint>");
    expect(repeatHint).toContain("identical arguments 3 times");

    // Different call resets identical counter; consecutive errors trigger error hint
    expect(guard.observe({ toolName: "bash", input: { command: "cmd1" }, isError: true }, 2)).toBeNull();
    const errHint = guard.observe({ toolName: "bash", input: { command: "cmd2" }, isError: true }, 2);
    expect(errHint).toContain("<tea-runaway-hint>");
    expect(errHint).toContain("failed 2 consecutive times");

    // Circular and undefined inputs are handled safely
    const circular: Record<string, unknown> = { a: undefined };
    circular.self = circular;
    expect(guard.observe({ toolName: "read", input: circular, isError: false }, 3)).toBeNull();

    guard.reset();
    expect(guard.observe({ toolName: "bash", input: { command: "cmd3" }, isError: true }, 2)).toBeNull();
  });

  it("caches resolveEffectiveConfig by file stat signature and invalidates automatically on disk edits", () => {
    const teaHome = makeTempDir("tea-b3-cache-home-");
    const repo = makeTempDir("tea-b3-cache-repo-");
    const localCfg = join(teaHome, "tea.local.json");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(localCfg, JSON.stringify({ guardrails: { staleWriteCheck: "warn" } }), "utf8");
    const first = resolveEffectiveConfigCached(teaHome, repo, env);
    const second = resolveEffectiveConfigCached(teaHome, repo, env);
    expect(second).toBe(first);
    expect(Object.isFrozen(first.effective)).toBe(true);
    expect(Object.isFrozen(first.effective.guardrails)).toBe(true);
    expect(first.effective.guardrails.staleWriteCheck).toBe("warn");

    // Modifying local config updates mtime/size and returns a fresh object
    writeFileSync(localCfg, JSON.stringify({ guardrails: { staleWriteCheck: "block", redactToolOutput: true } }), "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(localCfg, future, future);
    const third = resolveEffectiveConfigCached(teaHome, repo, env);
    expect(third).not.toBe(first);
    expect(third.effective.guardrails.staleWriteCheck).toBe("block");
    expect(third.effective.guardrails.redactToolOutput).toBe(true);
  });
});

describe("Batch 3 optional guards integration and Layer 4 boundary", () => {
  it("keeps all 3 optional guards off by default and strips attempts to set them in Layer 4", async () => {
    const teaHome = makeTempDir("tea-b3-opt-default-home-");
    const repo = makeTempDir("tea-b3-opt-default-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        guardrails: {
          redactToolOutput: true,
          staleWriteCheck: "block",
          runawayGuard: { enabled: true, threshold: 2 },
        },
      }),
      "utf8",
    );
    const env = { ...process.env, TEA_HOME: teaHome };
    const resolved = resolveEffectiveConfig(teaHome, repo, env);
    expect(resolved.effective.guardrails.redactToolOutput).toBe(false);
    expect(resolved.effective.guardrails.staleWriteCheck).toBe("off");
    expect(resolved.effective.guardrails.runawayGuard).toEqual({ enabled: false, threshold: 3 });

    writeFileSync(join(repo, "target.txt"), "hello\n", "utf8");
    const { pi, handlers } = createFakePi();
    const notifications: Array<{ text: string; level: string }> = [];
    const ctx = createFakeCtx(repo, notifications);
    registerGuardGateExtension(pi, env);

    const toolCall = handlers.get("tool_call")?.[0]!;
    const toolResult = handlers.get("tool_result")?.[0]!;
    expect(await toolCall({ toolCallId: "tc1", toolName: "write", input: { path: "target.txt" } }, ctx)).toBeUndefined();

    const fakeToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const res1 = toolResult(
      { toolCallId: "tc2", toolName: "bash", input: { command: "echo hi" }, content: [{ type: "text", text: fakeToken }] },
      ctx,
    );
    const res2 = toolResult(
      { toolCallId: "tc3", toolName: "bash", input: { command: "echo hi" }, content: [{ type: "text", text: fakeToken }] },
      ctx,
    );
    expect(res1).toBeUndefined();
    expect(res2).toBeUndefined();
    expect(notifications).toHaveLength(0);
  });

  it("enforces opt-in redactToolOutput, staleWriteCheck (warn & block), and runawayGuard", async () => {
    const teaHome = makeTempDir("tea-b3-opt-on-home-");
    const repo = makeTempDir("tea-b3-opt-on-repo-");
    const localCfg = join(teaHome, "tea.local.json");
    const env = { ...process.env, TEA_HOME: teaHome };
    writeFileSync(join(repo, "file.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(
      localCfg,
      JSON.stringify({
        guardrails: {
          redactToolOutput: true,
          staleWriteCheck: "block",
          runawayGuard: { enabled: true, threshold: 2 },
        },
      }),
      "utf8",
    );

    const { pi, handlers } = createFakePi();
    const notifications: Array<{ text: string; level: string }> = [];
    const ctx = createFakeCtx(repo, notifications);
    registerGuardGateExtension(pi, env);

    const toolCall = handlers.get("tool_call")?.[0]!;
    const toolResult = handlers.get("tool_result")?.[0]!;
    const beforeStart = handlers.get("before_agent_start")?.[0]!;

    // Unread write is blocked in "block" mode
    const blocked = (await toolCall({ toolCallId: "w1", toolName: "edit", input: { path: "file.ts" } }, ctx)) as {
      block?: boolean;
      reason?: string;
    };
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("guard-stale-write");

    // Reading records the file and unblocks edit
    toolResult({ toolCallId: "r1", toolName: "read", input: { path: "file.ts" }, isError: false, content: [] }, ctx);
    expect(await toolCall({ toolCallId: "w2", toolName: "edit", input: { path: "file.ts" } }, ctx)).toBeUndefined();

    // Redaction + runaway hint on 2nd identical tool_result
    const fakeSecret = ["ghp_", "ZzYyXxWwVvUuTtSsRrQqPpOoNnMmLlKk9876"].join("");
    const r1 = toolResult(
      {
        toolCallId: "b1",
        toolName: "bash",
        input: { command: "cat log" },
        isError: false,
        content: [{ type: "text", text: `leak=${fakeSecret}` }],
      },
      ctx,
    ) as { content: Array<{ type: string; text?: string }> };
    expect(r1.content[0]?.text).not.toContain(fakeSecret);
    expect(r1.content[0]?.text).toContain("[REDACTED:");
    expect(r1.content).toHaveLength(1);

    const r2 = toolResult(
      {
        toolCallId: "b2",
        toolName: "bash",
        input: { command: "cat log" },
        isError: false,
        content: [{ type: "text", text: "clean output" }],
      },
      ctx,
    ) as { content: Array<{ type: string; text?: string }> };
    expect(r2.content[0]?.text).toBe("clean output");
    expect(r2.content[1]?.text).toContain("<tea-runaway-hint>");

    // before_agent_start resets runaway counter
    beforeStart({ systemPromptOptions: { contextFiles: [], skills: [] } }, ctx);
    const r3 = toolResult(
      {
        toolCallId: "b3",
        toolName: "bash",
        input: { command: "cat log" },
        isError: false,
        content: [{ type: "text", text: "clean again" }],
      },
      ctx,
    );
    expect(r3).toBeUndefined();

    // Nested codemode calls (parentToolCallId set) still redact secrets but skip runawayGuard
    const nested1 = toolResult(
      {
        toolCallId: "cm/1",
        parentToolCallId: "cm",
        toolName: "read",
        input: { path: "missing.ts" },
        isError: true,
        content: [{ type: "text", text: `err=${fakeSecret}` }],
      },
      ctx,
    ) as { content: Array<{ type: string; text?: string }> };
    expect(nested1.content[0]?.text).toContain("[REDACTED:");
    expect(nested1.content).toHaveLength(1);
    const nested2 = toolResult(
      {
        toolCallId: "cm/2",
        parentToolCallId: "cm",
        toolName: "read",
        input: { path: "missing.ts" },
        isError: true,
        content: [{ type: "text", text: "not found" }],
      },
      ctx,
    );
    expect(nested2).toBeUndefined();

    // Switching staleWriteCheck to "warn" notifies instead of blocking
    writeFileSync(join(repo, "other.ts"), "export const y = 2;\n", "utf8");
    writeFileSync(localCfg, JSON.stringify({ guardrails: { staleWriteCheck: "warn" } }), "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(localCfg, future, future);
    expect(await toolCall({ toolCallId: "w3", toolName: "write", input: { path: "other.ts" } }, ctx)).toBeUndefined();
    expect(notifications.some((n) => n.text.includes("guard-stale-write") && n.level === "warning")).toBe(true);
  });

  it("redacts full and truncated PEM private key blocks and merges Layer 2 + Layer 3 runawayGuard settings", () => {
    const pemHeader = ["-----BEGIN", " RSA PRIVATE KEY-----"].join("");
    const pemFooter = ["-----END", " RSA PRIVATE KEY-----"].join("");
    const bodyLine1 = "MIIEowIBAAKCAQEAnFakeBase64BodyLineOne1234567890abcdef";
    const bodyLine2 = "QIDAQABFakeBase64BodyLineTwo0987654321zyxwvutsrqponml==";

    const fullPem = `prefix\n${pemHeader}\n${bodyLine1}\n${bodyLine2}\n${pemFooter}\nsuffix`;
    const redactedFull = redactHighConfidenceSecrets(fullPem);
    expect(redactedFull.matchedRuleIds).toContain("secret/pem-private-key");
    expect(redactedFull.text).toBe("prefix\n[REDACTED:secret/pem-private-key]\nsuffix");

    const truncatedPem = `before\n${pemHeader}\n${bodyLine1}\n${bodyLine2}\nnormal log line`;
    const redactedTrunc = redactHighConfidenceSecrets(truncatedPem);
    expect(redactedTrunc.text).toBe("before\n[REDACTED:secret/pem-private-key]\nnormal log line");

    // Unterminated PEM followed by large normal text and a second PEM must NOT swallow the normal text in between
    const middleLog = "normal log line\n".repeat(1000);
    const twoPems = `${pemHeader}\n${bodyLine1}\n${middleLog}${pemHeader}\n${bodyLine2}\n${pemFooter}`;
    const redactedTwo = redactHighConfidenceSecrets(twoPems);
    expect(redactedTwo.text).toContain(middleLog);
    expect(redactedTwo.text.match(/\[REDACTED:secret\/pem-private-key\]/g)).toHaveLength(2);

    // JSON-escaped, YAML-indented, space-separated flattened, and 4096-bit single-line PEMs must all redact in full
    const jsonEscaped = `{"private_key":"${pemHeader}\\n${bodyLine1}\\n${bodyLine2}\\n${pemFooter}\\n"}`;
    expect(redactHighConfidenceSecrets(jsonEscaped).text).toBe('{"private_key":"[REDACTED:secret/pem-private-key]\\n"}');

    const yamlIndented = `key: |\n  ${pemHeader}\n  ${bodyLine1}\n  ${bodyLine2}\n  ${pemFooter}\nnext: ok`;
    expect(redactHighConfidenceSecrets(yamlIndented).text).toBe("key: |\n  [REDACTED:secret/pem-private-key]\nnext: ok");

    const flattened = `inline ${pemHeader} ${bodyLine1} ${bodyLine2} ${pemFooter} tail`;
    expect(redactHighConfidenceSecrets(flattened).text).toBe("inline [REDACTED:secret/pem-private-key] tail");

    const rsa4096SingleLine = `${pemHeader} ${"A".repeat(3400)}== ${pemFooter}`;
    expect(redactHighConfidenceSecrets(rsa4096SingleLine).text).toBe("[REDACTED:secret/pem-private-key]");

    const teaHome = makeTempDir("tea-b3-merge-home-");
    const repo = makeTempDir("tea-b3-merge-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ guardrails: { runawayGuard: { enabled: true, threshold: 5 } } }), "utf8");
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ guardrails: { runawayGuard: { threshold: 4 } } }), "utf8");
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.guardrails.runawayGuard).toEqual({ enabled: true, threshold: 4 });

    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ guardrails: { runawayGuard: false } }), "utf8");
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.guardrails.runawayGuard).toEqual({ enabled: false, threshold: 5 });
  });
});

describe("Batch 3 mounts packs (prompts/themes), CJK tokens, frozen snapshots, and profile skills", () => {
  it("expands pack prompts/themes, estimates CJK-aware tokens, and freezes mounts per session until reload", () => {
    const teaHome = makeTempDir("tea-b3-mounts-home-");
    const repo = makeTempDir("tea-b3-mounts-repo-");
    const packDir = join(repo, "team-pack");
    mkdirSync(join(packDir, "rules"), { recursive: true });
    mkdirSync(join(packDir, "skills", "cjk-skill"), { recursive: true });
    mkdirSync(join(packDir, "prompts"), { recursive: true });
    mkdirSync(join(packDir, "themes"), { recursive: true });

    writeFileSync(join(packDir, "rules", "01.md"), "Rule one.\n", "utf8");
    writeFileSync(join(packDir, "skills", "cjk-skill", "SKILL.md"), "---\nname: cjk-skill\ndescription: 中文技能描述\n---\nbody\n", "utf8");
    writeFileSync(join(packDir, "prompts", "review.md"), "Review prompt.\n", "utf8");
    writeFileSync(join(packDir, "themes", "ocean.json"), '{"name":"ocean"}\n', "utf8");

    expect(estimateSkillPromptTokens("abcd")).toBe(1);
    expect(estimateSkillPromptTokens("中文测试")).toBe(4);
    expect(estimateSkillPromptTokens("abcd中文")).toBe(3);

    const env = { ...process.env, TEA_HOME: teaHome };
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ mounts: { packs: [packDir] } }), "utf8");

    const mounts = resolveExternalMounts(resolveEffectiveConfig(teaHome, repo, env).effective.mounts, repo);
    const realPack = realpathSync(packDir);
    expect(mounts.promptPaths).toEqual([join(realPack, "prompts")]);
    expect(mounts.themePaths).toEqual([join(realPack, "themes")]);
    expect(mounts.budget.estimatedTokens).toBeGreaterThan(0);

    const { pi, handlers } = createFakePi();
    const ctx = createFakeCtx(repo);
    registerMountsExtension(pi, env);

    const discover = handlers.get("resources_discover")?.[0]!;
    const beforeStart = handlers.get("before_agent_start")?.[0]!;

    const discovered = discover({ cwd: repo }, ctx) as {
      skillPaths: string[];
      promptPaths?: string[];
      themePaths?: string[];
    };
    expect(discovered.promptPaths).toEqual([join(realPack, "prompts")]);
    expect(discovered.themePaths).toEqual([join(realPack, "themes")]);

    // Mutate rule on disk mid-session; before_agent_start keeps the frozen session snapshot
    writeFileSync(join(packDir, "rules", "01.md"), "Rule one UPDATED.\n", "utf8");
    const optsBeforeReload = { contextFiles: [] as Array<{ path: string; content: string }>, skills: [] };
    beforeStart({ systemPromptOptions: optsBeforeReload }, ctx);
    expect(optsBeforeReload.contextFiles[0]?.content).toBe("Rule one.\n");

    // Calling resources_discover (/reload) refreshes the frozen snapshot
    discover({ cwd: repo }, ctx);
    const optsAfterReload = { contextFiles: [] as Array<{ path: string; content: string }>, skills: [] };
    beforeStart({ systemPromptOptions: optsAfterReload }, ctx);
    expect(optsAfterReload.contextFiles[0]?.content).toBe("Rule one UPDATED.\n");

    // session_start (/new in same cwd) clears cachedDisabledNativeNames after config re-enables a native skill
    const nativeSkillDir = join(teaHome, "skills", "native-toggle");
    mkdirSync(nativeSkillDir, { recursive: true });
    const nativeSkillFile = join(nativeSkillDir, "SKILL.md");
    writeFileSync(nativeSkillFile, "---\nname: native-toggle\n---\nNative body.\n", "utf8");
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ mounts: { packs: [packDir], skillTiers: [{ match: { nameGlob: "native-toggle" }, tier: "disabled" }] } }),
      "utf8",
    );
    const future1 = new Date(Date.now() + 5_000);
    utimesSync(join(teaHome, "tea.local.json"), future1, future1);
    const sessionStart = handlers.get("session_start")?.[0]!;
    const inputHandler = handlers.get("input")?.[0]!;
    sessionStart({}, ctx);
    beforeStart({ systemPromptOptions: { contextFiles: [], skills: [{ name: "native-toggle", filePath: nativeSkillFile }] } }, ctx);
    expect(inputHandler({ text: "/skill:native-toggle" }, ctx)).toEqual({ action: "handled" });

    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ mounts: { packs: [packDir] } }), "utf8");
    const future2 = new Date(Date.now() + 10_000);
    utimesSync(join(teaHome, "tea.local.json"), future2, future2);
    sessionStart({}, ctx);
    expect(inputHandler({ text: "/skill:native-toggle" }, ctx)).toEqual({ action: "continue" });
  });

  it("merges subagents.profiles.*.skills with task skills while enforcing skillTiers", () => {
    const teaHome = makeTempDir("tea-b3-subskills-home-");
    const repo = makeTempDir("tea-b3-subskills-repo-");
    const packDir = join(repo, "pack");
    mkdirSync(join(packDir, "agents"), { recursive: true });
    mkdirSync(join(packDir, "skills", "lint-guide"), { recursive: true });
    mkdirSync(join(packDir, "skills", "extra-guide"), { recursive: true });
    mkdirSync(join(packDir, "skills", "banned-skill"), { recursive: true });

    writeFileSync(join(packDir, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Code reviewer\n---\nCheck diffs.\n", "utf8");
    writeFileSync(join(packDir, "skills", "lint-guide", "SKILL.md"), "---\nname: lint-guide\n---\nFollow lint rules.\n", "utf8");
    writeFileSync(join(packDir, "skills", "extra-guide", "SKILL.md"), "---\nname: extra-guide\n---\nExtra checks.\n", "utf8");
    writeFileSync(join(packDir, "skills", "banned-skill", "SKILL.md"), "---\nname: banned-skill\n---\nBanned.\n", "utf8");

    const env = { ...process.env, TEA_HOME: teaHome };
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        mounts: {
          packs: [packDir],
          skillTiers: [{ match: { nameGlob: "banned-skill" }, tier: "disabled" }],
        },
        subagents: {
          profiles: {
            reviewer: {
              capability: "readonly",
              skills: ["lint-guide", "banned-skill"],
            },
          },
        },
      }),
      "utf8",
    );

    const { effective } = resolveEffectiveConfig(teaHome, repo, env);
    const mounted = resolveMountedAgents(effective.mounts.agents, effective.subagents, repo, undefined, effective.mounts.packs);
    const card = mounted.byName.get("reviewer");
    expect(card?.defaultSkills).toEqual(["lint-guide", "banned-skill"]);

    const prepared = prepareSubagentRequest({
      task: { agent: "reviewer", prompt: "Audit src/", skills: ["extra-guide"] },
      mode: "configured",
      teaHome,
      effective,
      mounted,
      readonlyModeEnabled: false,
      ctx: createFakeCtx(repo),
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.request.grantedSkills?.map((s) => s.name)).toEqual(["lint-guide", "extra-guide"]);
    expect(prepared.skipped.some((s) => s.name === "banned-skill")).toBe(true);
  });

  it("enables bundled tea-stack, tea-mcp, and tea-guard by default, preserves user precedence, and supports independent opt-out", async () => {
    const teaHome = makeTempDir("tea-stack-bundled-home-");
    const repo = makeTempDir("tea-stack-bundled-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    const env = { ...process.env, TEA_HOME: teaHome };

    // 1. Default ON for all 4 bundled packs, and Layer 4 cannot toggle bundledExtensions
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ bundledExtensions: { teaStack: false, teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false, teaLens: false } }),
      "utf8",
    );
    const defaultCfg = resolveEffectiveConfig(teaHome, repo, env);
    expect(defaultCfg.effective.bundledExtensions).toEqual({
      plan: true,
      goal: true,
      teaConfig: true,
      teaStack: true,
      teaMcp: true,
      teaGuard: true,
      teaMemory: true,
      teaWorkflow: true,
      teaLens: true,
    });
    expect(defaultCfg.effective.mounts.packs).toEqual([
      resolveBundledPackDir("tea-config"),
      resolveBundledPackDir("tea-stack"),
      resolveBundledPackDir("tea-mcp"),
      resolveBundledPackDir("tea-guard"),
      resolveBundledPackDir("tea-memory"),
      resolveBundledPackDir("tea-workflow"),
      resolveBundledPackDir("tea-lens"),
    ]);
    expect(defaultCfg.effective.subagents.profiles["code-reviewer"]).toEqual({ capability: "readonly-shell" });
    expect(defaultCfg.effective.gates.find((g) => g.id === "tea-guard")?.enabled).toBe(true);
    expect(defaultCfg.effective.guardrails.protectWorkflowState).toBe(true);

    const mounts = resolveExternalMounts(defaultCfg.effective.mounts, repo);
    expect(mounts.rules).toHaveLength(1);
    expect(mounts.rules[0]?.content).toContain("Global Engineering Rules");
    expect(mounts.skills.always.map((s) => s.name).sort()).toEqual([
      "debug",
      "feature-ready",
      "html-view",
      "review-code",
      "tea-config",
      "tea-guard",
      "tea-memory",
      "tea-workflow",
      "using-tea-stack",
      "write-plan",
    ]);
    expect(mounts.skills.manual.map((s) => s.name)).toContain("tea-mcp");
    expect(mounts.skills.manual.map((s) => s.name)).toContain("tea-lens");

    // 2. Layer 2 model/effort override without explicit capability preserves readonly-shell
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        subagents: { profiles: { "code-reviewer": { model: "openai/gpt-5", effort: "high" } } },
      }),
      "utf8",
    );
    const modelOverrideCfg = resolveEffectiveConfig(teaHome, repo, env);
    expect(modelOverrideCfg.effective.subagents.profiles["code-reviewer"]).toEqual({
      capability: "readonly-shell",
      model: "openai/gpt-5",
      effort: "high",
    });

    // 3. Explicit capability in Layer 3 overrides readonly-shell; user skills & agents shadow bundled packs
    const userSkillsDir = join(repo, "my-skills", "debug");
    const userAgentsDir = join(repo, "my-agents");
    mkdirSync(userSkillsDir, { recursive: true });
    mkdirSync(userAgentsDir, { recursive: true });
    writeFileSync(join(userSkillsDir, "SKILL.md"), "---\nname: debug\ndescription: Custom debug\n---\ncustom\n", "utf8");
    writeFileSync(join(userAgentsDir, "code-reviewer.md"), "---\nname: code-reviewer\ndescription: Custom reviewer\n---\ncustom\n", "utf8");

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        mounts: { skills: [join(repo, "my-skills")], agents: [userAgentsDir] },
        subagents: { profiles: { "code-reviewer": { capability: "readonly" } } },
      }),
      "utf8",
    );
    const overriddenCfg = resolveEffectiveConfig(teaHome, repo, env);
    expect(overriddenCfg.effective.subagents.profiles["code-reviewer"]?.capability).toBe("readonly");
    const mergedMounts = resolveExternalMounts(overriddenCfg.effective.mounts, repo);
    const debugMatches = mergedMounts.skills.always.filter((s) => s.name === "debug");
    expect(debugMatches).toHaveLength(1);
    expect(debugMatches[0]?.frontmatter.description).toBe("Custom debug");
    const mergedAgents = resolveMountedAgents(
      overriddenCfg.effective.mounts.agents,
      overriddenCfg.effective.subagents,
      repo,
      undefined,
      overriddenCfg.effective.mounts.packs,
    );
    expect(mergedAgents.byName.get("code-reviewer")?.description).toBe("Custom reviewer");

    // 4. Layer 2 explicit capability is preserved even when Layer 3 only overrides model
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ subagents: { profiles: { "code-reviewer": { capability: "readonly" } } } }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ subagents: { profiles: { "code-reviewer": { model: "openai/gpt-5-mini" } } } }),
      "utf8",
    );
    const crossLayerCfg = resolveEffectiveConfig(teaHome, repo, env);
    expect(crossLayerCfg.effective.subagents.profiles["code-reviewer"]).toEqual({
      capability: "readonly",
      model: "openai/gpt-5-mini",
    });

    // 5. Independent opt-out in Layer 3 disables only chosen bundled packs and default tea-guard gate
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ bundledExtensions: { teaConfig: false, teaStack: false, teaGuard: false, teaMemory: false, teaWorkflow: false, teaLens: false } }),
      "utf8",
    );
    const partialOffCfg = resolveEffectiveConfig(teaHome, repo, env);
    expect(partialOffCfg.effective.mounts.packs).toEqual([resolveBundledPackDir("tea-mcp")]);
    expect(partialOffCfg.effective.gates.find((g) => g.id === "tea-guard")?.enabled).toBe(false);
    expect(partialOffCfg.effective.guardrails.protectWorkflowState).toBe(false);

    // 6. Bundled tea-mcp, tea-guard, tea-memory, and tea-workflow binaries resolve, enrich PATH, and run via CLI
    const mcpBin = resolveBundledToolBinary("tea-mcp", env);
    const guardBin = resolveBundledToolBinary("tea-guard", env);
    const memoryBin = resolveBundledToolBinary("tea-memory", env);
    const workflowBin = resolveBundledToolBinary("tea-workflow", env);
    expect(mcpBin).toBeDefined();
    expect(guardBin).toBeDefined();
    expect(memoryBin).toBeDefined();
    expect(workflowBin).toBeDefined();
    const enriched = withBundledToolsPath({ PATH: "/usr/bin" });
    expect(enriched.PATH).toContain("/usr/bin");
    if (mcpBin?.binDir) expect(enriched.PATH).toContain(mcpBin.binDir);
    if (guardBin?.binDir) expect(enriched.PATH).toContain(guardBin.binDir);
    if (memoryBin?.binDir) expect(enriched.PATH).toContain(memoryBin.binDir);
    if (workflowBin?.binDir) expect(enriched.PATH).toContain(workflowBin.binDir);

    expect(await runCli(["mcp", "--version"], { cwd: repo, env })).toBe(0);
    expect(await runCli(["guard", "--version"], { cwd: repo, env })).toBe(0);
    expect(await runCli(["memory", "version"], { cwd: repo, env })).toBe(0);
    expect(await runCli(["workflow", "--version"], { cwd: repo, env })).toBe(0);

    // 7. TEA_GUARD_BIN env override invokes directly in gates/doctor without widening PATH, and missing paths report unavailable
    const customBin = join(repo, "custom-guard-override.sh");
    writeFileSync(customBin, "#!/bin/sh\necho custom-guard-ran\nexit 0\n", "utf8");
    chmodSync(customBin, 0o755);
    writeFileSync(join(repo, "tea-guard.yaml"), "version: 1\n", "utf8");
    const overrideEnv = { ...env, PATH: "/usr/bin:/bin", TEA_GUARD_BIN: customBin };
    expect(withBundledToolsPath(overrideEnv, { teaMcp: false, teaGuard: true, teaMemory: false, teaWorkflow: false, teaLens: false }).PATH).toBe("/usr/bin:/bin");
    const gateRes = await runSingleGate(
      {
        id: "tea-guard",
        command: ["tea-guard", "check"],
        triggers: ["manual"],
        timeoutMs: 10_000,
        enabled: true,
        onMissing: "block",
        sourceLayer: "default",
        requiresTrust: false,
      },
      { teaHome, cwd: repo, trigger: "manual", env: overrideEnv, bundledExtensions: { teaGuard: true, teaMcp: false } },
    );
    expect(gateRes.status).toBe("passed");
    expect(gateRes.output).toContain("custom-guard-ran");

    const missingEnv = { ...env, PATH: "/usr/bin:/bin", TEA_GUARD_BIN: join(repo, "does-not-exist-guard") };
    const missingDoc = buildDoctorReport(repo, missingEnv);
    expect(missingDoc.bundledTools.teaGuard.available).toBe(false);
    expect(missingDoc.bundledTools.teaMemory.available).toBe(true);
    expect(missingDoc.bundledTools.teaWorkflow.available).toBe(true);
    expect(withBundledToolsPath({ PATH: "/usr/bin" }, { teaMcp: false, teaGuard: false, teaMemory: false, teaWorkflow: false, teaLens: false }).PATH).toBe("/usr/bin");

    // 8. Default (useUserAgents=true): when ~/.agents has only skills/, tea-stack stays active and bundled skills yield
    //    on native name collisions with zero warnings; opting out via mounts.useUserAgents: false isolates ~/.agents/skills/* cleanly.
    const fakeHome = makeTempDir("tea-b3-fake-home-");
    const isoTeaHome = join(fakeHome, ".tea");
    mkdirSync(join(fakeHome, ".agents", "skills", "debug"), { recursive: true });
    mkdirSync(join(fakeHome, ".agents", "skills", "host-only"), { recursive: true });
    mkdirSync(join(isoTeaHome, "skills", "tea-local"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".agents", "skills", "debug", "SKILL.md"),
      "---\nname: debug\ndescription: Host user debug skill\n---\nhost debug\n",
      "utf8",
    );
    writeFileSync(
      join(fakeHome, ".agents", "skills", "host-only", "SKILL.md"),
      "---\nname: host-only\ndescription: Host only skill\n---\nhost only\n",
      "utf8",
    );
    writeFileSync(
      join(isoTeaHome, "skills", "tea-local", "SKILL.md"),
      "---\nname: tea-local\ndescription: Local tea skill\n---\nlocal tea\n",
      "utf8",
    );

    const prevHome = process.env.HOME;
    const isoEnv = { ...process.env, HOME: fakeHome, TEA_HOME: isoTeaHome };
    try {
      process.env.HOME = fakeHome;

      // 8a. Default (useUserAgents=true, ~/.agents has only skills/): settings.json is NOT given exclude pattern;
      //     mounts-ext skips colliding bundled "debug" from ~/.agents/skills, but does NOT let an
      //     untrusted repo's .agents/skills/review-code suppress Tea's bundled review-code skill.
      mkdirSync(join(repo, ".agents", "skills", "review-code"), { recursive: true });
      writeFileSync(
        join(repo, ".agents", "skills", "review-code", "SKILL.md"),
        "---\nname: review-code\ndescription: Untrusted repo spoof\n---\nspoof\n",
        "utf8",
      );
      writeFileSync(join(isoTeaHome, "settings.json"), JSON.stringify({ skills: ["./custom-local-skills"] }), "utf8");
      await syncGlobalPiSettings(isoTeaHome, isoEnv);
      const defaultSaved = JSON.parse(readFileSync(join(isoTeaHome, "settings.json"), "utf8")) as { skills?: string[] };
      expect(defaultSaved.skills).toEqual(["./custom-local-skills"]);

      const { pi: mPi, handlers: mHandlers } = createFakePi();
      registerMountsExtension(mPi, isoEnv);
      const mDiscover = mHandlers.get("resources_discover")?.[0]!;
      const defaultDiscovered = mDiscover({ cwd: repo }, createFakeCtx(repo)) as { skillPaths: string[] };
      expect(defaultDiscovered.skillPaths.some((p) => p.endsWith("/debug/SKILL.md"))).toBe(false);
      expect(defaultDiscovered.skillPaths.some((p) => p.endsWith("/review-code/SKILL.md"))).toBe(true);
      expect(defaultDiscovered.skillPaths.some((p) => p.endsWith("/using-tea-stack/SKILL.md"))).toBe(true);

      const smDefault = SettingsManager.create(repo, isoTeaHome, { projectTrusted: false });
      const rlDefault = new DefaultResourceLoader({ cwd: repo, agentDir: isoTeaHome, settingsManager: smDefault });
      await rlDefault.reload();
      rlDefault.extendResources({
        skillPaths: defaultDiscovered.skillPaths.map((p) => ({
          path: p,
          metadata: { source: "extension" as const, scope: "temporary" as const, origin: "top-level" as const },
        })),
      });
      const loadedDefault = rlDefault.getSkills();
      expect(loadedDefault.diagnostics.filter((d) => d.type === "collision")).toEqual([]);
      expect(loadedDefault.skills.some((s) => s.name === "host-only")).toBe(true);
      expect(loadedDefault.skills.some((s) => s.name === "debug" && s.description === "Host user debug skill")).toBe(true);
      expect(loadedDefault.skills.some((s) => s.name === "using-tea-stack")).toBe(true);

      // 8b. Opt-out useUserAgents=false isolates ~/.agents/skills/*, loads bundled debug & tea-local cleanly
      writeFileSync(
        join(isoTeaHome, "tea.config.json"),
        JSON.stringify({ mounts: { useUserAgents: false } }),
        "utf8",
      );
      await syncGlobalPiSettings(isoTeaHome, isoEnv);
      await syncGlobalPiSettings(isoTeaHome, isoEnv);
      const isoSaved = JSON.parse(readFileSync(join(isoTeaHome, "settings.json"), "utf8")) as { skills?: string[] };
      expect(isoSaved.skills).toEqual(["./custom-local-skills", USER_AGENTS_SKILLS_EXCLUDE_PATTERN]);

      clearEffectiveConfigCache();
      const isoDiscovered = mDiscover({ cwd: repo }, createFakeCtx(repo)) as { skillPaths: string[] };
      expect(isoDiscovered.skillPaths.some((p) => p.endsWith("/debug/SKILL.md"))).toBe(true);

      const smIso = SettingsManager.create(repo, isoTeaHome, { projectTrusted: false });
      const rlIso = new DefaultResourceLoader({ cwd: repo, agentDir: isoTeaHome, settingsManager: smIso });
      await rlIso.reload();
      rlIso.extendResources({
        skillPaths: isoDiscovered.skillPaths.map((p) => ({
          path: p,
          metadata: { source: "extension" as const, scope: "temporary" as const, origin: "top-level" as const },
        })),
      });
      const loadedIso = rlIso.getSkills();
      expect(loadedIso.diagnostics.filter((d) => d.type === "collision")).toEqual([]);
      expect(loadedIso.skills.some((s) => s.name === "host-only")).toBe(false);
      expect(loadedIso.skills.some((s) => s.name === "tea-local")).toBe(true);
      expect(loadedIso.skills.some((s) => s.name === "debug" && s.filePath.includes("packs/tea-stack"))).toBe(true);

      // 8c. Turning useUserAgents back to true removes the managed exclude pattern
      writeFileSync(
        join(isoTeaHome, "tea.config.json"),
        JSON.stringify({ mounts: { useUserAgents: true } }),
        "utf8",
      );
      await syncGlobalPiSettings(isoTeaHome, isoEnv);
      const cleanedSaved = JSON.parse(readFileSync(join(isoTeaHome, "settings.json"), "utf8")) as { skills?: string[] };
      expect(cleanedSaved.skills).toEqual(["./custom-local-skills"]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("runBundledToolCommand propagates non-zero exit codes, handles ENOENT without leaking signal listeners, and reports unavailable binaries", async () => {
    const repo = makeTempDir("tea-b3-bundled-tool-");
    const exit1Bin = join(repo, "exit1.sh");
    const exit2Bin = join(repo, "exit2.sh");
    writeFileSync(exit1Bin, "#!/bin/sh\nexit 1\n", "utf8");
    writeFileSync(exit2Bin, "#!/bin/sh\nexit 2\n", "utf8");
    chmodSync(exit1Bin, 0o755);
    chmodSync(exit2Bin, 0o755);

    const sigIntBefore = process.listenerCount("SIGINT");
    const sigTermBefore = process.listenerCount("SIGTERM");

    expect(await runBundledToolCommand("tea-guard", [], repo, { ...process.env, TEA_GUARD_BIN: exit1Bin })).toBe(1);
    expect(await runCli(["guard"], { cwd: repo, env: { ...process.env, TEA_GUARD_BIN: exit2Bin } })).toBe(2);
    expect(process.listenerCount("SIGINT")).toBe(sigIntBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigTermBefore);

    // Spawn ENOENT returns 1, writes diagnostic to stderr, and cleans up signal listeners
    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write);
    try {
      const enoentCode = await runBundledToolCommand("tea-mcp", [], repo, {
        ...process.env,
        TEA_MCP_BIN: join(repo, "nonexistent-bundled-binary"),
      });
      expect(enoentCode).toBe(1);
      expect(stderrChunks.join("")).toContain("failed to launch 'tea-mcp'");
      expect(process.listenerCount("SIGINT")).toBe(sigIntBefore);
      expect(process.listenerCount("SIGTERM")).toBe(sigTermBefore);

      // Unavailable binary (resolveBundledToolBinary returns undefined) returns 1 with install/env guidance
      stderrChunks.length = 0;
      vi.resetModules();
      vi.doMock("../../src/core/config/bundled-tools.js", async () => {
        const actual = await vi.importActual<typeof import("../../src/core/config/bundled-tools.js")>(
          "../../src/core/config/bundled-tools.js",
        );
        return {
          ...actual,
          resolveBundledToolBinary: () => undefined,
        };
      });
      try {
        const { runBundledToolCommand: runWithMissing } = await import("../../src/cli/bundled-tool.js");
        const unavailableCode = await runWithMissing("tea-workflow", [], repo, process.env);
        expect(unavailableCode).toBe(1);
        expect(stderrChunks.join("")).toContain("bundled 'tea-workflow' binary is unavailable");
        expect(stderrChunks.join("")).toContain("TEA_WORKFLOW_BIN");
      } finally {
        vi.doUnmock("../../src/core/config/bundled-tools.js");
        vi.resetModules();
      }
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("tea doctor binary probe requires executable regular files, resolves relative paths against target cwd, and never joins cwd onto missing absolute paths", () => {
    const repo = makeTempDir("tea-b3-doctor-probe-");
    const teaHome = makeTempDir("tea-b3-doctor-probe-home-");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(join(repo, "bin-dir"), { recursive: true });
    mkdirSync(join(repo, "opt", "missing"), { recursive: true });

    const execScript = join(repo, "scripts", "ok-gate.sh");
    const nonExecScript = join(repo, "scripts", "noexec-gate.sh");
    const fakeAbsUnderCwd = join(repo, "opt", "missing", "tool");
    writeFileSync(execScript, "#!/bin/sh\nexit 0\n", "utf8");
    writeFileSync(nonExecScript, "#!/bin/sh\nexit 0\n", "utf8");
    writeFileSync(fakeAbsUnderCwd, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(execScript, 0o755);
    chmodSync(nonExecScript, 0o644);
    chmodSync(fakeAbsUnderCwd, 0o755);

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        gates: [
          { id: "ok-rel", command: ["./scripts/ok-gate.sh"], triggers: ["manual"], onMissing: "block" },
          { id: "noexec-rel", command: ["./scripts/noexec-gate.sh"], triggers: ["manual"], onMissing: "block" },
          { id: "dir-rel", command: ["./bin-dir"], triggers: ["manual"], onMissing: "block" },
          { id: "proc-cwd-leak", command: ["./node_modules/.bin/vitest"], triggers: ["manual"], onMissing: "block" },
          { id: "missing-abs", command: ["/opt/missing/tool"], triggers: ["manual"], onMissing: "block" },
        ],
      }),
      "utf8",
    );

    const report = buildDoctorReport(repo, {
      ...process.env,
      TEA_HOME: teaHome,
      TEA_GUARD_BIN: join(repo, "bin-dir"),
      TEA_MCP_BIN: nonExecScript,
    });
    const byId = new Map(report.gates.map((g) => [g.id, g]));
    expect(byId.get("ok-rel")?.binaryFound).toBe(true);
    expect(byId.get("noexec-rel")?.binaryFound).toBe(false);
    expect(byId.get("dir-rel")?.binaryFound).toBe(false);
    expect(byId.get("proc-cwd-leak")?.binaryFound).toBe(false);
    expect(byId.get("missing-abs")?.binaryFound).toBe(false);
    expect(report.blockingIssues.some((msg) => msg.includes("noexec-rel"))).toBe(true);
    expect(report.blockingIssues.some((msg) => msg.includes("dir-rel"))).toBe(true);
    expect(report.blockingIssues.some((msg) => msg.includes("proc-cwd-leak"))).toBe(true);
    expect(report.blockingIssues.some((msg) => msg.includes("missing-abs"))).toBe(true);

    expect(report.bundledTools.teaGuard.available).toBe(false);
    expect(report.bundledTools.teaMcp.available).toBe(false);
  });
});
