import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ASK_USER_TOOL_DESCRIPTION } from "../../src/core/ask-user/schema.js";
import {
  MAX_PLAN_FILE_BYTES,
  createPlanId,
  ensureManagedPlanDir,
  exportPlanArtifactAtomic,
  isValidPlanId,
  readManagedPlanFile,
  resolveManagedPlanDir,
  resolveManagedPlanFilePath,
} from "../../src/core/config/plan-store.js";
import {
  type PlanModeGuardState,
  isAllowedPlanRedirTarget,
  isManagedPlanArtifactPath,
} from "../../src/core/guard/plan-guard.js";
import { extractRedirectionTargets } from "../../src/core/guard/shell-lexer.js";
import { evaluateToolCallGuardrail, isShellMutatingCommand } from "../../src/core/guardrails.js";
import { buildPlanTransitionNotice, normalizePlanSubmitOptions } from "../../src/extensions/plan/plan-state.js";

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

const DEFAULT_GUARD_CONFIG = {
  readonly: false,
  gitWriteAuth: true,
  secretDrop: true,
  protectWorkflowState: true,
  protectedPaths: [],
};

describe("Plan Mode fail-closed shell & path guardrails", () => {
  it("never truncates backtick or empty redirection targets in shell-lexer", () => {
    const backtickTargets = extractRedirectionTargets("pytest > `echo pwn.txt`");
    expect(backtickTargets.length).toBeGreaterThan(0);
    expect(isShellMutatingCommand("pytest > `echo pwn.txt`")).toBe(true);

    const mixedTargets = extractRedirectionTargets("pytest > /tmp/ok`echo /../../repo/pwn.txt`");
    expect(mixedTargets.some((t) => t.includes("`"))).toBe(true);
    expect(isAllowedPlanRedirTarget(mixedTargets[0] ?? "")).toBe(false);

    // P0-2: quoted/escaped '&'-prefixed redirection targets must NOT be dropped as FD duplications
    expect(extractRedirectionTargets("echo pwn > '&evil.txt'")).toEqual(["&evil.txt"]);
    expect(isShellMutatingCommand("echo pwn > '&evil.txt'")).toBe(true);
    expect(extractRedirectionTargets("echo ok 2>&1")).toEqual([]);
    expect(isShellMutatingCommand("echo ok 2>&1")).toBe(false);
  });

  it("allows only absolute literal /tmp or managed plan dir redirections and rejects relative/dynamic/symlink escapes", () => {
    const teaHome = makeTempDir("tea-plan-redir-");
    const repo = makeTempDir("tea-plan-repo-");
    const planDir = join(teaHome, "plans", "plan-abcd1234");
    mkdirSync(planDir, { recursive: true });

    const blockedRoots = [repo, teaHome];

    // Allowed: /dev/null, literal /tmp/..., literal <planDir>/...
    expect(isAllowedPlanRedirTarget("/dev/null", planDir, blockedRoots)).toBe(true);
    expect(isAllowedPlanRedirTarget("/tmp/tea-plan-test.log", planDir, blockedRoots)).toBe(true);
    expect(isAllowedPlanRedirTarget(join(planDir, "scratch.log"), planDir, blockedRoots)).toBe(true);

    // Blocked: relative paths (immune to cd skew), variables, globs, tilde, sibling prefix, /tmp-rooted cwd/teaHome, symlink escape
    expect(isAllowedPlanRedirTarget("tmp.log", planDir, blockedRoots)).toBe(false);
    expect(isAllowedPlanRedirTarget("./evil.txt", planDir, blockedRoots)).toBe(false);
    expect(isAllowedPlanRedirTarget("/tmp/$OUT", planDir, blockedRoots)).toBe(false);
    expect(isAllowedPlanRedirTarget("/tmp/$(id).log", planDir, blockedRoots)).toBe(false);
    expect(isAllowedPlanRedirTarget("/tmp/*.log", planDir, blockedRoots)).toBe(false);
    expect(isAllowedPlanRedirTarget("~/out.log", planDir, blockedRoots)).toBe(false);
    expect(isAllowedPlanRedirTarget(join(teaHome, "plans", "plan-abcd1234-evil", "a.log"), planDir, blockedRoots)).toBe(false);
    expect(isAllowedPlanRedirTarget("/tmp/my-repo/src/index.ts", undefined, ["/tmp/my-repo", "/tmp/tea"])).toBe(false);
    expect(isAllowedPlanRedirTarget("/tmp/tea/plans/plan-1234/plan.md", undefined, ["/tmp/my-repo", "/tmp/tea"])).toBe(false);

    // Symlink inside /tmp pointing back into repo or non-/tmp workspace must be rejected
    const tmpEscapeLink = join("/tmp", `tea-plan-escape-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    symlinkSync(repo, tmpEscapeLink);
    const tmpCwdEscapeLink = join("/tmp", `tea-plan-cwd-escape-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    symlinkSync(process.cwd(), tmpCwdEscapeLink);
    try {
      expect(isAllowedPlanRedirTarget(join(tmpEscapeLink, "pwn.txt"), planDir, blockedRoots)).toBe(false);
      expect(isAllowedPlanRedirTarget(join(tmpCwdEscapeLink, "pwn.txt"), planDir)).toBe(false);
    } finally {
      rmSync(tmpEscapeLink, { force: true });
      rmSync(tmpCwdEscapeLink, { force: true });
    }
  });

  it("enforces fail-closed Plan Mode guardrails across write/edit, bash, dynamic shells, /readonly precedence, and tools", () => {
    const teaHome = makeTempDir("tea-plan-home-");
    const repo = makeTempDir("tea-plan-work-");
    const planId = "plan-1234abcd";
    const planDir = join(teaHome, "plans", planId);
    const planFile = join(planDir, "plan.md");
    mkdirSync(planDir, { recursive: true });

    const planningState: PlanModeGuardState = {
      active: true,
      allowPlanFileWrite: true,
      allowedPlanFilePath: planFile,
      allowedPlanDir: planDir,
      teaHome,
    };
    const reviewingState: PlanModeGuardState = {
      active: true,
      allowPlanFileWrite: false,
      allowedPlanFilePath: planFile,
      allowedPlanDir: planDir,
      teaHome,
    };

    // 1) write/edit: exact managed plan.md allowed in planning, blocked in reviewing & under /readonly
    expect(
      evaluateToolCallGuardrail(
        { toolName: "write", input: { path: planFile, content: "# Plan\n" }, cwd: repo },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: planningState },
      ).action,
    ).toBe("allow");

    expect(
      evaluateToolCallGuardrail(
        { toolName: "write", input: { path: planFile, content: "# Plan\n" }, cwd: repo },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: reviewingState },
      ).action,
    ).toBe("block");

    // Hard /readonly overrides Plan Mode even for plan.md
    const readonlyDecision = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: planFile, content: "# Plan\n" }, cwd: repo },
      DEFAULT_GUARD_CONFIG,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false, planMode: planningState },
    );
    expect(readonlyDecision.action).toBe("block");
    if (readonlyDecision.action === "block") expect(readonlyDecision.ruleId).toBe("guard-readonly");

    // Project file, sibling prefix, traversal, and symlink escape all blocked
    for (const badPath of [
      join(repo, "src/index.ts"),
      join(teaHome, "plans-evil", planId, "plan.md"),
      join(planDir, "..", "..", "settings.json"),
    ]) {
      const dec = evaluateToolCallGuardrail(
        { toolName: "edit", input: { path: badPath, newText: "x" }, cwd: repo },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: planningState },
      );
      expect(dec.action).toBe("block");
    }

    // 2) Shell commands: cooperative seatbelt allows literal /tmp, managed planDir, interpreters, and read-only sed/find
    for (const allowedCmd of [
      "git status",
      "pytest > /tmp/tea-plan-check.log",
      "bash -c 'pytest > /tmp/tea-plan-check.log'",
      `pytest > ${join(planDir, "probe.log")}`,
      "python3 --version",
      'node -e "console.log(1)"',
      'python3 -c "print(1)"',
      "awk '{print $1}' src/index.ts",
      "sed -e'i\\nhello' README.md",
      "sed -finit.sed README.md",
      "find . -exec sh -c 'echo \"$1\" > /tmp/out.txt' _ {} \\;",
    ]) {
      const dec = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: allowedCmd }, cwd: repo },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: planningState },
      );
      expect(dec.action, `expected allow for: ${allowedCmd}`).toBe("allow");
    }

    // P0-1: In reviewing phase (allowPlanFileWrite: false), shell redirections into planDir MUST be blocked
    // even when teaHome and repo live directly under /tmp (Linux CI / Docker / sandbox)
    const reviewingRedir = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: `echo pwn > ${planFile}` }, cwd: repo },
      DEFAULT_GUARD_CONFIG,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: reviewingState },
    );
    expect(reviewingRedir.action).toBe("block");

    const tmpRepoState: PlanModeGuardState = {
      active: true,
      allowPlanFileWrite: false,
      teaHome: "/tmp/tea-linux-ci-home",
    };
    expect(
      evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: "echo pwn > /tmp/tea-linux-ci-repo/src/index.ts" }, cwd: "/tmp/tea-linux-ci-repo" },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: tmpRepoState },
      ).action,
    ).toBe("block");
    expect(
      evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: "echo pwn > /tmp/tea-linux-ci-base/src/index.ts" }, cwd: repo, policyBaseCwd: "/tmp/tea-linux-ci-base" },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: tmpRepoState },
      ).action,
    ).toBe("block");
    expect(
      evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: "echo pwn > /tmp/tea-linux-ci-home/plans/plan-1234/plan.md" }, cwd: "/tmp/tea-linux-ci-repo" },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: tmpRepoState },
      ).action,
    ).toBe("block");

    for (const blockedCmd of [
      "pytest > tmp.log",
      'OUT=/tmp/a.log; pytest > "$OUT"',
      "pytest > `echo pwn.txt`",
      "pytest > /tmp/ok`echo /../../repo/pwn.txt`",
      "echo pwn > '&evil.txt'",
      `echo pwn > "${planDir}/$VAR"`,
      "sed -I '' 's/a/b/' .env",
      "sed -I.bak 's/a/b/' .env",
      "git clone https://example.com/a.git",
      "git init",
      "git worktree add ../wt main",
      "cd /repo && pytest > evil.txt",
      "rm /tmp/x",
      "touch /tmp/x",
      "git commit -m test",
    ]) {
      const dec = evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: blockedCmd }, cwd: "/tmp" },
        DEFAULT_GUARD_CONFIG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: planningState },
      );
      expect(dec.action, `expected block for: ${blockedCmd}`).toBe("block");
    }

    // 3) Non-readonly custom/MCP tool blocked in planning
    const mutatingCustom = evaluateToolCallGuardrail(
      { toolName: "mcp__db__drop", input: {}, cwd: repo, toolAnnotations: { readOnlyHint: false } },
      DEFAULT_GUARD_CONFIG,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: planningState },
    );
    expect(mutatingCustom.action).toBe("block");

    // 4) Managed plan artifact path helper distinguishes <TEA_HOME>/plans/ vs sibling prefix
    expect(isManagedPlanArtifactPath({ path: planFile }, repo, teaHome)).toBe(true);
    expect(isManagedPlanArtifactPath({ path: join(teaHome, "plans-evil", "x.md") }, repo, teaHome)).toBe(false);
  });
});

describe("Managed Plan artifact store & atomic export", () => {
  it("validates plan IDs, reads managed plans with symlink/size guards, and exports atomically", () => {
    const teaHome = makeTempDir("tea-plan-store-");
    const outDir = makeTempDir("tea-plan-export-");
    const generated = createPlanId();
    expect(isValidPlanId(generated)).toBe(true);
    expect(isValidPlanId("../escape")).toBe(false);
    expect(isValidPlanId("a")).toBe(false);
    expect(isValidPlanId("UPPER")).toBe(false);

    const planDir = resolveManagedPlanDir(teaHome, generated);
    const planFile = resolveManagedPlanFilePath(teaHome, generated);
    expect(planFile).toBe(join(planDir, "plan.md"));

    // Missing or empty plan rejected
    expect(readManagedPlanFile(teaHome, generated).ok).toBe(false);
    mkdirSync(planDir, { recursive: true });
    writeFileSync(planFile, "   \n", "utf8");
    expect(readManagedPlanFile(teaHome, generated).ok).toBe(false);

    // Valid plan read + atomic export succeeds
    writeFileSync(planFile, "# Implementation Plan\n\n- Step 1\n", "utf8");
    const readRes = readManagedPlanFile(teaHome, generated);
    expect(readRes.ok).toBe(true);
    if (readRes.ok) expect(readRes.content).toContain("# Implementation Plan");

    const exportDest = join(outDir, "exported-plan.md");
    const expOk = exportPlanArtifactAtomic(teaHome, generated, exportDest);
    expect(expOk.ok).toBe(true);
    expect(readFileSync(exportDest, "utf8")).toContain("# Implementation Plan");

    // Refuses symlink export destination and symlink parent dir
    const realFile = join(outDir, "real.md");
    writeFileSync(realFile, "untouched\n", "utf8");
    const symDest = join(outDir, "sym.md");
    symlinkSync(realFile, symDest);
    expect(exportPlanArtifactAtomic(teaHome, generated, symDest).ok).toBe(false);
    expect(readFileSync(realFile, "utf8")).toBe("untouched\n");

    const symDir = join(outDir, "sym-dir");
    symlinkSync(outDir, symDir);
    expect(exportPlanArtifactAtomic(teaHome, generated, join(symDir, "out.md"), outDir).ok).toBe(false);

    // P1-1: intermediate directory symlink with existing nested subdir must also be rejected
    const outsideDir = makeTempDir("tea-plan-outside-");
    const existingSub = join(outsideDir, "existing-sub");
    mkdirSync(existingSub, { recursive: true });
    const midSym = join(outDir, "mid-sym");
    symlinkSync(outsideDir, midSym);
    expect(exportPlanArtifactAtomic(teaHome, generated, join(midSym, "existing-sub", "out.md"), outDir).ok).toBe(false);

    // P1-1: symlinked <TEA_HOME>/plans with pre-existing <planId> subdir rejected by ensureManagedPlanDir
    const evilHome = makeTempDir("tea-plan-evil-home-");
    const evilPlansTarget = makeTempDir("tea-plan-evil-target-");
    mkdirSync(join(evilPlansTarget, "plan-aaaa1111"), { recursive: true });
    symlinkSync(evilPlansTarget, join(evilHome, "plans"));
    expect(ensureManagedPlanDir(evilHome, "plan-aaaa1111").ok).toBe(false);

    // Refuses oversized >512 KiB plan file
    writeFileSync(planFile, "x".repeat(MAX_PLAN_FILE_BYTES + 10), "utf8");
    expect(readManagedPlanFile(teaHome, generated).ok).toBe(false);
    expect(exportPlanArtifactAtomic(teaHome, generated, join(outDir, "big.md")).ok).toBe(false);
  });

  it("encodes two-kinds-of-unknowns, decision-complete bar, and ask_user non-escalation rules", () => {
    const teaHome = makeTempDir("tea-plan-notice-");
    const notice = buildPlanTransitionNotice(
      { phase: "planning", planId: "plan-1234abcd", revision: 0 },
      teaHome,
      null,
    );
    expect(notice.message?.content).toContain("Discoverable facts");
    expect(notice.message?.content).toContain("Preferences and tradeoffs");
    expect(notice.message?.content).toContain("decision-complete");
    expect(notice.message?.content).toContain("todo_write");

    expect(ASK_USER_TOOL_DESCRIPTION).toContain("Outside Plan mode");
    expect(ASK_USER_TOOL_DESCRIPTION).toContain("Never use ask_user for shell or git permission escalations");
  });

  it("redacts high-confidence secrets and multi-line PEMs BEFORE flattening or slicing plan_submit options", () => {
    const syntheticGhToken = ["ghp_123456789012345678", "9012345678901234567890"].join("");
    const syntheticTruncatedPem = [
      ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
      "MIIEpAIBAAKCAQEA1234567890abcdef",
      "MIIEpAIBAAKCAQEAabcdef1234567890",
    ].join("\n");

    const options = normalizePlanSubmitOptions([
      {
        label: `Option A ${"x".repeat(65)} ${syntheticGhToken}`,
        description: `Desc:\n${"y".repeat(145)}\n${syntheticTruncatedPem}`,
      },
      {
        label: "Option B",
        description: `Key:\n${syntheticTruncatedPem}`,
      },
    ]);

    expect(options).toBeDefined();
    expect(options).toHaveLength(2);
    expect(options![0]!.label.length).toBeLessThanOrEqual(80);
    expect(options![0]!.label).toBe(options![0]!.label.trim());
    expect(options![0]!.label).not.toContain("ghp_12345");
    expect(options![0]!.description!.length).toBeLessThanOrEqual(160);
    expect(options![0]!.description).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(options![0]!.description).not.toContain("MIIEpAIBAAKCAQEA");
    expect(options![1]!.description).toBe("Key: [REDACTED:secret/pem-private-key]");
  });
});
