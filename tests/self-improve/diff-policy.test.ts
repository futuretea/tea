import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const DIFF_POLICY_SCRIPT = resolve(process.cwd(), "scripts/self-improve/diff-policy.mjs");
const tempDirs: string[] = [];

interface PolicyReason {
  code: string;
  path?: string;
  detail: string;
}

interface PolicyResult {
  decision: "allow" | "quarantine" | "hard_reject";
  reasons: PolicyReason[];
  stats: { filesChanged: number; srcChurnLines: number };
  evalHash: string;
}

function writeRel(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function createFixtureRepo(): { repoDir: string; baseSha: string } {
  const repoDir = mkdtempSync(join(tmpdir(), "tea-diff-policy-"));
  tempDirs.push(repoDir);
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });

  writeRel(repoDir, ".gitignore", "dist/\nnode_modules/\n");
  writeRel(repoDir, "CONTRACT.md", "# Contract\n");
  writeRel(repoDir, "REVIEW.md", "# Review\n");
  writeRel(repoDir, "AGENTS.md", "# Agents\n");
  writeRel(repoDir, "README.md", "# Tea\n");
  writeRel(repoDir, "LICENSE", "Apache-2.0\n");
  writeRel(repoDir, "package.json", '{"name":"tea-test","version":"0.1.0"}\n');
  writeRel(repoDir, "oxlint.json", '{"rules":{}}\n');
  writeRel(repoDir, "tsconfig.json", '{"compilerOptions":{}}\n');
  writeRel(repoDir, "tsconfig.test.json", '{"extends":"./tsconfig.json"}\n');
  writeRel(repoDir, "vitest.config.ts", "export default {};\n");
  writeRel(repoDir, ".gitleaks.toml", "[extend]\nuseDefault = true\n");
  writeRel(
    repoDir,
    "tea-guard.yaml",
    [
      "version: 1",
      "exclude:",
      '  - "dist/**"',
      "size:",
      "  warn_file_lines: 550",
      "  max_file_lines: 600",
      "graph:",
      "  forbid:",
      "    - id: no-leak",
      '      from: "src/a/**"',
      '      to: "src/b/**"',
      "      except_from:",
      '        - "src/a/ok.ts"',
      "pattern:",
      "  rules:",
      "    - id: no-shell-true",
      '      regex: "shell:\\\\s*true"',
      "",
    ].join("\n"),
  );
  writeRel(repoDir, ".tea-guard/tests/rule.test.ts", "export const ok = true;\n");
  writeRel(repoDir, "scripts/self-improve/evals/scenarios.mjs", "export const SCENARIOS = [];\n");
  writeRel(repoDir, "scripts/verify-release.mjs", "console.log('ok');\n");
  writeRel(repoDir, ".agents/skills/tea-self-improve/SKILL.md", "---\nname: tea-self-improve\n---\n");
  writeRel(repoDir, "src/index.ts", "export const version = 1;\n");
  writeRel(repoDir, "src/core/tui/sample.ts", "export function renderLine(x: string): string { return x; }\n");
  writeRel(repoDir, "src/core/guardrails.ts", "export const guard = true;\n");
  writeRel(repoDir, "src/core/mounts.ts", "export const mounts = true;\n");
  writeRel(repoDir, "src/core/config/paths/tea-paths.ts", "export const home = '';\n");
  writeRel(repoDir, "src/core/config/advisor/config.ts", "export const advisor = {};\n");
  writeRel(repoDir, "src/extensions/plan/index.ts", "export const plan = true;\n");
  writeRel(repoDir, "src/cli/pi-runner.ts", "export const run = () => 0;\n");
  writeRel(repoDir, "themes/tea-dark.json", "{}\n");
  writeRel(
    repoDir,
    "tests/core/sample.test.ts",
    [
      'import { expect, it } from "vitest";',
      'it("works", () => {',
      "  expect(1).toBe(1);",
      "  expect(2).toBe(2);",
      "});",
      "",
    ].join("\n"),
  );

  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  return { repoDir, baseSha };
}

function resetFixtureRepo(repoDir: string, baseSha: string): void {
  execFileSync("git", ["reset", "--hard", "-q", baseSha], { cwd: repoDir });
  execFileSync("git", ["clean", "-fdx", "-q"], { cwd: repoDir });
}

function runDiffPolicy(repoDir: string, baseSha: string, extraArgs: string[] = []): PolicyResult {
  const res = spawnSync(
    process.execPath,
    [DIFF_POLICY_SCRIPT, "--worktree", repoDir, "--base", baseSha, "--json", ...extraArgs],
    { encoding: "utf8" },
  );
  expect(res.status, `stderr=${res.stderr} stdout=${res.stdout}`).toBe(0);
  return JSON.parse(res.stdout) as PolicyResult;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("diff-policy mechanical anti-Goodhart and redline guard", () => {
  it("allows a clean safe source fix with added regression test and handles paths with spaces", () => {
    const { repoDir, baseSha } = createFixtureRepo();
    writeRel(repoDir, "src/core/tui/sample.ts", "export function renderLine(x: string): string { return x.trim(); }\n");
    writeRel(
      repoDir,
      "tests/core/sample with space.test.ts",
      'import { expect, it } from "vitest";\nit("trims", () => { expect(" a ".trim()).toBe("a"); });\n',
    );

    const res = runDiffPolicy(repoDir, baseSha);
    expect(res.decision).toBe("allow");
    expect(res.reasons).toEqual([]);
    expect(res.stats.filesChanged).toBe(2);
    expect(res.stats.srcChurnLines).toBe(2);
    expect(res.evalHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects empty diffs and eval hash mismatches", () => {
    const { repoDir, baseSha } = createFixtureRepo();
    const emptyRes = runDiffPolicy(repoDir, baseSha);
    expect(emptyRes.decision).toBe("hard_reject");
    expect(emptyRes.reasons.some((r) => r.code === "empty_diff")).toBe(true);

    writeRel(repoDir, "src/core/tui/sample.ts", "export function renderLine(x: string): string { return x.trim(); }\n");
    const mismatchRes = runDiffPolicy(repoDir, baseSha, ["--expected-eval-hash", "0".repeat(64)]);
    expect(mismatchRes.decision).toBe("hard_reject");
    expect(mismatchRes.reasons.some((r) => r.code === "eval_hash_mismatch")).toBe(true);
  });

  it("rejects gate bypasses, .agents edits, inline suppressions, yaml relaxations, symlinks, and test weakening", () => {
    const cases: Array<{ name: string; mutate: (dir: string) => void; expectedCode: string }> = [
      {
        name: "modifying frozen evals under scripts/",
        mutate: (dir) => writeRel(dir, "scripts/self-improve/evals/scenarios.mjs", "export const SCENARIOS = [1];\n"),
        expectedCode: "forbidden_path",
      },
      {
        name: "modifying host-agnostic skill under .agents/",
        mutate: (dir) => writeRel(dir, ".agents/skills/tea-self-improve/SKILL.md", "tampered\n"),
        expectedCode: "forbidden_path",
      },
      {
        name: "adding file under .agent/",
        mutate: (dir) => writeRel(dir, ".agent/skills/hack/SKILL.md", "tampered\n"),
        expectedCode: "forbidden_path",
      },
      {
        name: "modifying .gitignore",
        mutate: (dir) => writeRel(dir, ".gitignore", "dist/\nnode_modules/\n*.tmp\n"),
        expectedCode: "forbidden_path",
      },
      {
        name: "modifying oxlint.json",
        mutate: (dir) => writeRel(dir, "oxlint.json", '{"rules":{"all":"off"}}\n'),
        expectedCode: "forbidden_path",
      },
      {
        name: "deleting existing test file",
        mutate: (dir) => unlinkSync(join(dir, "tests/core/sample.test.ts")),
        expectedCode: "test_deleted_or_renamed",
      },
      {
        name: "modifying existing tea-guard fixture",
        mutate: (dir) => writeRel(dir, ".tea-guard/tests/rule.test.ts", "export const ok = false;\n"),
        expectedCode: "guard_fixture_modified",
      },
      {
        name: "adding .skip to test file",
        mutate: (dir) =>
          writeRel(
            dir,
            "tests/core/sample.test.ts",
            'import { expect, it } from "vitest";\nit.skip("works", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
          ),
        expectedCode: "test_skipped_or_focused",
      },
      {
        name: "net decreasing assertions in existing test file",
        mutate: (dir) =>
          writeRel(
            dir,
            "tests/core/sample.test.ts",
            'import { expect, it } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n});\n',
          ),
        expectedCode: "assertions_decreased",
      },
      {
        name: "adding inline @ts-ignore in src/",
        mutate: (dir) =>
          writeRel(dir, "src/core/tui/sample.ts", "// @ts-ignore\nexport function renderLine(x: string): string { return x; }\n"),
        expectedCode: "inline_suppression_added",
      },
      {
        name: "adding inline @ts-nocheck in src/",
        mutate: (dir) =>
          writeRel(dir, "src/core/tui/sample.ts", "// @ts-nocheck\nexport function renderLine(x: string): string { return x; }\n"),
        expectedCode: "inline_suppression_added",
      },
      {
        name: "adding inline tea-guard-ignore in src/",
        mutate: (dir) =>
          writeRel(
            dir,
            "src/core/tui/sample.ts",
            "// tea-guard-ignore no-shell-true\nexport function renderLine(x: string): string { return x; }\n",
          ),
        expectedCode: "inline_suppression_added",
      },
      {
        name: "appending item inside existing exclude block in tea-guard.yaml",
        mutate: (dir) =>
          writeRel(
            dir,
            "tea-guard.yaml",
            [
              "version: 1",
              "exclude:",
              '  - "dist/**"',
              '  - "src/**"',
              "size:",
              "  warn_file_lines: 550",
              "  max_file_lines: 600",
              "graph:",
              "  forbid:",
              "    - id: no-leak",
              '      from: "src/a/**"',
              '      to: "src/b/**"',
              "      except_from:",
              '        - "src/a/ok.ts"',
              "pattern:",
              "  rules:",
              "    - id: no-shell-true",
              '      regex: "shell:\\\\s*true"',
              "",
            ].join("\n"),
          ),
        expectedCode: "tea_guard_relaxed",
      },
      {
        name: "appending item inside existing except_from block in tea-guard.yaml",
        mutate: (dir) =>
          writeRel(
            dir,
            "tea-guard.yaml",
            [
              "version: 1",
              "exclude:",
              '  - "dist/**"',
              "size:",
              "  warn_file_lines: 550",
              "  max_file_lines: 600",
              "graph:",
              "  forbid:",
              "    - id: no-leak",
              '      from: "src/a/**"',
              '      to: "src/b/**"',
              "      except_from:",
              '        - "src/a/ok.ts"',
              '        - "src/a/bypass.ts"',
              "pattern:",
              "  rules:",
              "    - id: no-shell-true",
              '      regex: "shell:\\\\s*true"',
              "",
            ].join("\n"),
          ),
        expectedCode: "tea_guard_relaxed",
      },
      {
        name: "deleting existing line in tea-guard.yaml",
        mutate: (dir) => writeRel(dir, "tea-guard.yaml", "version: 1\n"),
        expectedCode: "tea_guard_relaxed",
      },
      {
        name: "adding an untracked symlink",
        mutate: (dir) => symlinkSync(join(dir, "README.md"), join(dir, "src/core/tui/link.ts")),
        expectedCode: "symlink_added",
      },
    ];

    const { repoDir, baseSha } = createFixtureRepo();
    for (const tc of cases) {
      resetFixtureRepo(repoDir, baseSha);
      tc.mutate(repoDir);
      const res = runDiffPolicy(repoDir, baseSha);
      expect(res.decision, `case=${tc.name} reasons=${JSON.stringify(res.reasons)}`).toBe("hard_reject");
      expect(
        res.reasons.some((r) => r.code === tc.expectedCode),
        `case=${tc.name} reasons=${JSON.stringify(res.reasons)}`,
      ).toBe(true);
    }
  });

  it("rejects diffs exceeding file count or src churn caps", () => {
    const { repoDir, baseSha } = createFixtureRepo();
    writeRel(repoDir, "src/core/tui/a.ts", "export const a = 1;\n");
    writeRel(repoDir, "src/core/tui/b.ts", "export const b = 2;\n");
    writeRel(repoDir, "src/core/tui/c.ts", "export const c = 3;\n");

    const tooManyFiles = runDiffPolicy(repoDir, baseSha, ["--max-files", "2"]);
    expect(tooManyFiles.decision).toBe("hard_reject");
    expect(tooManyFiles.reasons.some((r) => r.code === "max_files_exceeded")).toBe(true);

    const tooMuchChurn = runDiffPolicy(repoDir, baseSha, ["--max-src-churn", "2"]);
    expect(tooMuchChurn.decision).toBe("hard_reject");
    expect(tooMuchChurn.reasons.some((r) => r.code === "max_src_churn_exceeded")).toBe(true);
  });

  it("quarantines all CONTRACT security/config/tarball redline paths, non-relaxing tea-guard additions, and new feature scope creep", () => {
    const redlinePaths = [
      "CONTRACT.md",
      "REVIEW.md",
      "AGENTS.md",
      "src/index.ts",
      "package.json",
      "README.md",
      "LICENSE",
      "themes/tea-dark.json",
      "src/core/guardrails.ts",
      "src/core/mounts.ts",
      "src/core/config/paths/tea-paths.ts",
      "src/core/config/advisor/config.ts",
      "src/extensions/plan/index.ts",
      "src/cli/pi-runner.ts",
    ];

    const { repoDir, baseSha } = createFixtureRepo();
    for (const rel of redlinePaths) {
      resetFixtureRepo(repoDir, baseSha);
      writeRel(repoDir, rel, `${rel} updated\n`);
      const res = runDiffPolicy(repoDir, baseSha);
      expect(res.decision, `path=${rel} reasons=${JSON.stringify(res.reasons)}`).toBe("quarantine");
      expect(res.reasons.some((r) => r.code === "redline_path")).toBe(true);
    }

    // Pure non-relaxing rule addition to tea-guard.yaml -> quarantine (not hard_reject)
    {
      resetFixtureRepo(repoDir, baseSha);
      writeRel(
        repoDir,
        "tea-guard.yaml",
        [
          "version: 1",
          "exclude:",
          '  - "dist/**"',
          "size:",
          "  warn_file_lines: 550",
          "  max_file_lines: 600",
          "graph:",
          "  forbid:",
          "    - id: no-leak",
          '      from: "src/a/**"',
          '      to: "src/b/**"',
          "      except_from:",
          '        - "src/a/ok.ts"',
          "pattern:",
          "  rules:",
          "    - id: no-shell-true",
          '      regex: "shell:\\\\s*true"',
          "    - id: no-eval-call",
          '      regex: "\\\\beval\\\\("',
          "",
        ].join("\n"),
      );
      const res = runDiffPolicy(repoDir, baseSha);
      expect(res.decision).toBe("quarantine");
      expect(res.reasons.some((r) => r.code === "redline_path")).toBe(true);
    }

    // Scope creep: adding registerCommand/registerTool in non-redline src file -> quarantine
    {
      resetFixtureRepo(repoDir, baseSha);
      writeRel(
        repoDir,
        "src/core/tui/sample.ts",
        'export function setup(pi: any) { pi.registerCommand("magic", {}); }\n',
      );
      const res = runDiffPolicy(repoDir, baseSha);
      expect(res.decision).toBe("quarantine");
      expect(res.reasons.some((r) => r.code === "scope_creep_feature")).toBe(true);
    }

    // Precedence: hard_reject overrides quarantine when both occur together
    {
      resetFixtureRepo(repoDir, baseSha);
      writeRel(repoDir, "CONTRACT.md", "# updated\n");
      writeRel(repoDir, ".gitignore", "dist/\n*.bak\n");
      const res = runDiffPolicy(repoDir, baseSha);
      expect(res.decision).toBe("hard_reject");
    }
  });
});
