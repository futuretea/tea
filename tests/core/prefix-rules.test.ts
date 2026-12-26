import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { formatDoctorReportLines } from "../../src/cli/doctor-format.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import type { CommandPrefixRule, GuardrailsConfig } from "../../src/core/config-schema.js";
import {
  evaluateCommandPrefixRules,
  validatePrefixRuleSelfTests,
} from "../../src/core/guard/shell/prefix-rules.js";
import { evaluateToolCallGuardrail } from "../../src/core/guardrails.js";
import { evaluateSubagentToolBlock } from "../../src/core/subagent/subagent-isolation.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";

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

describe("Slice 3: guardrails.prefixRules config & tea doctor self-tests", () => {
  it("merges Layer 2 -> Layer 3 rules by id/pattern, strips Layer 4, rejects allow, and validates match/notMatch self-tests", () => {
    const teaHome = makeTempDir("tea-pr-cfg-home-");
    const repo = makeTempDir("tea-pr-cfg-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: {
          prefixRules: [
            {
              id: "docker-push",
              pattern: ["docker", "push"],
              decision: "prompt",
              justification: "Shared registry push.",
              match: ["docker push myimg:latest"],
              notMatch: ["docker ps"],
            },
            {
              id: "no-force-push",
              pattern: ["git", "push", ["--force", "-f"]],
              decision: "deny",
              justification: "Use --force-with-lease instead.",
              match: ["git push --force origin main", "git -C sub push -f"],
              notMatch: ["git push origin main"],
            },
          ],
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        guardrails: {
          prefixRules: [
            {
              id: "docker-push",
              pattern: ["docker", "push"],
              decision: "deny",
              justification: "Local override forbids docker push.",
            },
          ],
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        guardrails: {
          prefixRules: [{ id: "repo-rule", pattern: ["echo"], decision: "deny" }],
        },
      }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo);
    expect(resolved.errors).toEqual([]);
    expect(resolved.effective.guardrails.prefixRules).toHaveLength(2);
    expect(resolved.effective.guardrails.prefixRules?.find((r) => r.id === "docker-push")?.decision).toBe("deny");
    expect(resolved.warnings.some((w) => w.includes('disallowed project config top-level key "guardrails"'))).toBe(true);

    const report = buildDoctorReport(repo, { ...process.env, TEA_HOME: teaHome });
    expect(report.guardrails.prefixRulesCount).toBe(2);
    expect(formatDoctorReportLines(report).join("\n")).toContain("prefixRules=2");
  });

  it("reports blocking config errors on unsupported 'allow' decision and failing match/notMatch self-tests in tea doctor", () => {
    const teaHome = makeTempDir("tea-pr-bad-home-");
    const repo = makeTempDir("tea-pr-bad-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: {
          prefixRules: [
            { id: "bad-allow", pattern: ["echo"], decision: "allow" },
            {
              id: "broken-self-test",
              pattern: ["rm", "-rf"],
              decision: "deny",
              match: ["rm -f temp.txt"],
              notMatch: ["sudo rm -rf /tmp/x"],
            },
          ],
        },
      }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo);
    expect(resolved.errors.some((e) => e.includes('decision "allow" is not supported'))).toBe(true);
    expect(resolved.errors.some((e) => e.includes('expected match for "rm -f temp.txt"'))).toBe(true);
    expect(resolved.errors.some((e) => e.includes('expected no match for "sudo rm -rf /tmp/x"'))).toBe(true);

    const report = buildDoctorReport(repo, { ...process.env, TEA_HOME: teaHome });
    expect(report.ok).toBe(false);
    expect(report.blockingIssues.some((issue) => issue.includes("[prefixRules]"))).toBe(true);
  });

  it("retains valid deny/prompt rules when optional match/notMatch is malformed while surfacing doctor and session_start errors", () => {
    const teaHome = makeTempDir("tea-pr-malformed-home-");
    const repo = makeTempDir("tea-pr-malformed-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        guardrails: {
          prefixRules: [
            { id: "keep-deny", pattern: ["rm", "-rf"], decision: "deny", match: "rm -rf /tmp" },
          ],
        },
      }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo);
    expect(resolved.effective.guardrails.prefixRules).toHaveLength(1);
    expect(resolved.errors.some((e) => e.includes("[prefixRules]") && e.includes("match must be an array"))).toBe(true);
    expect(evaluateCommandPrefixRules("rm -rf /tmp/x", resolved.effective.guardrails.prefixRules)?.decision).toBe("deny");

    const report = buildDoctorReport(repo, { ...process.env, TEA_HOME: teaHome });
    expect(report.ok).toBe(false);

    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const notifications: Array<{ msg: string; level?: string }> = [];
    const pi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      appendEntry: vi.fn(),
    } as unknown as ExtensionAPI;
    registerGuardGateExtension(pi, { ...process.env, TEA_HOME: teaHome });
    const ctx = {
      cwd: repo,
      hasUI: true,
      sessionManager: { getBranch: () => [] },
      ui: {
        setStatus: vi.fn(),
        notify: (msg: string, level?: string) => notifications.push({ msg, level }),
      },
    } as unknown as ExtensionContext;
    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    expect(notifications.some((n) => n.level === "warning" && n.msg.includes("[prefixRules]"))).toBe(true);
  });
});

describe("Slice 3: shell prefix matching, fail-closed checks, and strictest-wins aggregation", () => {
  const rules: CommandPrefixRule[] = [
    {
      id: "confirm-docker",
      pattern: ["docker", ["push", "login"]],
      decision: "prompt",
      justification: "Confirm container registry mutations.",
      sourceLayer: "shared",
    },
    {
      id: "deny-rm-rf",
      pattern: ["rm", "-rf"],
      decision: "deny",
      justification: "Use targeted deletion instead.",
      sourceLayer: "shared",
    },
    {
      id: "deny-sudo",
      pattern: ["sudo"],
      decision: "prompt",
      sourceLayer: "shared",
    },
    {
      id: "deny-usr-bin-curl",
      pattern: ["/usr/bin/curl", "-X", "DELETE"],
      decision: "deny",
      sourceLayer: "shared",
    },
  ];

  it("matches alternatives, wrappers, raw wrapper rules, canonical git subcommands, nested shells, and find -exec", () => {
    expect(evaluateCommandPrefixRules("docker push app:v1", rules)?.decision).toBe("prompt");
    expect(evaluateCommandPrefixRules("docker login", rules)?.decision).toBe("prompt");
    expect(evaluateCommandPrefixRules("docker ps", rules)).toBeNull();

    // Wrapper unwrapping catches sudo/env/timeout rm -rf, chained wrappers catch sudo, and wrapped path-qualified commands keep rawBin
    expect(evaluateCommandPrefixRules("sudo rm -rf /tmp/x", rules)?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("env FOO=1 timeout 10 rm -rf build", rules)?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("sudo ls -la", rules)?.decision).toBe("prompt");
    expect(evaluateCommandPrefixRules("env sudo ls -la", rules)?.decision).toBe("prompt");
    expect(evaluateCommandPrefixRules("timeout 10 sudo ls -la", rules)?.decision).toBe("prompt");
    expect(evaluateCommandPrefixRules('env -S "sudo ls -la"', rules)?.decision).toBe("prompt");
    expect(evaluateCommandPrefixRules("'C:\\Windows\\System32\\rm' -rf foo", rules)?.decision).toBe("deny");

    // Path-qualified first token only matches exact path (both bare and wrapped)
    expect(evaluateCommandPrefixRules("/usr/bin/curl -X DELETE https://x", rules)?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("sudo /usr/bin/curl -X DELETE https://x", rules)?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("env /usr/bin/curl -X DELETE https://x", rules)?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("/opt/bin/curl -X DELETE https://x", rules)).toBeNull();
    expect(evaluateCommandPrefixRules("env /opt/bin/curl -X DELETE https://x", rules)).toBeNull();
    expect(evaluateCommandPrefixRules("sudo /opt/bin/curl -X DELETE https://x", rules)?.decision).toBe("prompt");

    // Nested shell & find -exec
    expect(evaluateCommandPrefixRules("bash -c 'rm -rf dist'", rules)?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("eval 'docker push x:1'", rules)?.decision).toBe("prompt");
    expect(evaluateCommandPrefixRules("find . -exec rm -rf {} \\;", rules)?.decision).toBe("deny");

    // Strictest-wins across chained segments
    const chained = evaluateCommandPrefixRules("docker push x:1 && rm -rf build", rules);
    expect(chained?.decision).toBe("deny");
    expect(chained?.reason).toContain("Use targeted deletion instead.");

    // Canonical git global flag matching (bare + path-qualified) & string[] self-test parity
    const gitRule: CommandPrefixRule = {
      id: "git-force-push",
      pattern: ["/usr/bin/git", "push", "--force"],
      decision: "deny",
      match: [["/usr/bin/git", "-C", "sub", "push", "--force"]],
      notMatch: [["/opt/bin/git", "-C", "sub", "push", "--force"], ["git", "status"]],
      sourceLayer: "shared",
    };
    expect(validatePrefixRuleSelfTests(gitRule)).toEqual([]);
    expect(evaluateCommandPrefixRules("/usr/bin/git -C repo push --force origin main", [gitRule])?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("/opt/bin/git -C repo push --force origin main", [gitRule])).toBeNull();

    // string[] self-tests run wrappers & nested shells, and fail-closed unsafe strings never falsely satisfy match
    const rmRule: CommandPrefixRule = {
      id: "rm-rf-selftest",
      pattern: ["rm", "-rf"],
      decision: "deny",
      match: [
        ["sudo", "rm", "-rf", "/tmp/x"],
        ["bash", "-c", "rm -rf /tmp/x"],
        ["C:\\Windows\\System32\\rm", "-rf", "foo"],
      ],
      notMatch: [["echo", "safe"]],
      sourceLayer: "shared",
    };
    expect(validatePrefixRuleSelfTests(rmRule)).toEqual([]);
    const unsafeMatchFail = validatePrefixRuleSelfTests({ ...rmRule, match: ["echo \u202eok"] });
    expect(unsafeMatchFail).toHaveLength(1);
    const unsafeNotMatchFail = validatePrefixRuleSelfTests({ ...rmRule, notMatch: ["echo \u202eok"] });
    expect(unsafeNotMatchFail).toHaveLength(1);

    // Secrets in matched prefix path are redacted from deny reason
    const secretHit = evaluateCommandPrefixRules(`/tmp/${SYNTHETIC_SECRET}/rm -rf foo`, rules);
    expect(secretHit?.decision).toBe("deny");
    expect(secretHit?.reason).not.toContain("sk-proj-");
  });

  it("fails closed on unsafe control characters, ANSI-C NUL escapes, and deep nested shells (> 3)", () => {
    expect(evaluateCommandPrefixRules("echo \u202eok", rules)?.decision).toBe("deny");
    expect(evaluateCommandPrefixRules("echo $'abc\\x00def'", rules)?.decision).toBe("deny");
    const deep = `bash -c "sh -c 'bash -c \\"sh -c \\\\\\"echo hi\\\\\\"\\"'"`;
    expect(evaluateCommandPrefixRules(deep, rules)?.decision).toBe("deny");
  });
});

describe("Slice 3: guardrail precedence, fail-closed subagents, and interactive/bridge confirmation", () => {
  it("evaluates deny rules ahead of gitWriteAuth and never lets /git-allow --once bypass deny or prompt rules", () => {
    const config = makeGuardConfig({
      gitWriteAuth: true,
      prefixRules: [
        {
          id: "no-force-push",
          pattern: ["git", "push", "--force"],
          decision: "deny",
          justification: "Force push is forbidden.",
          sourceLayer: "shared",
        },
        {
          id: "prompt-docker",
          pattern: ["docker", "push"],
          decision: "prompt",
          justification: "Confirm push.",
          sourceLayer: "shared",
        },
      ],
    });

    // Deny beats gitWriteAuth even when gitWriteAuthorizedOnce is true
    const denied = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "git push --force origin main" } },
      config,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: true },
    );
    expect(denied.action).toBe("block");
    if (denied.action === "block") expect(denied.ruleId).toBe("guard-prefix-rule-deny");

    // Prompt still triggers on chained git commit && docker push when gitWriteAuthorizedOnce is true
    const chained = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "git commit -m ok && docker push img:1" } },
      config,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: true },
    );
    expect(chained.action).toBe("block");
    if (chained.action === "block") {
      expect(chained.ruleId).toBe("guard-prefix-rule-prompt");
      expect(chained.gitWriteMatched).toBe(true);
      expect(chained.gitCommitMatched).toBe(true);
    }

    // Isolated subagent fails closed on prompt rules
    const subagentBlock = evaluateSubagentToolBlock(
      "bash",
      { command: "docker push img:1" },
      { cwd: process.cwd(), agentDir: tmpdir() },
      "shell",
      new Set(["bash", "read"]),
      config,
    );
    expect(subagentBlock).toContain("[guard-prefix-rule-prompt]");
  });
});
