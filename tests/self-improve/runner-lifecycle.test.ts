import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const CLI_SCRIPT = resolve(process.cwd(), "scripts/self-improve/cli.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function createTempRepo(opts: { ignoreProject?: boolean } = {}): { repoDir: string; baseSha: string } {
  const repoDir = makeTempDir("tea-runner-repo-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });

  if (opts.ignoreProject !== false) {
    writeFileSync(join(repoDir, ".git", "info", "exclude"), ".project/\n", "utf8");
  }
  writeRel(repoDir, ".gitignore", "dist/\nnode_modules/\n");
  writeRel(repoDir, "package.json", '{"name":"tea-stub","version":"0.1.0","type":"module"}\n');
  writeRel(repoDir, "CONTRACT.md", "# Contract\n");
  writeRel(repoDir, "REVIEW.md", "# Review\n");
  writeRel(repoDir, "tea-guard.yaml", "version: 1\n");
  writeRel(repoDir, "scripts/self-improve/evals/scenarios.mjs", "export const FROZEN_SCENARIOS = [];\n");
  writeRel(repoDir, ".agents/skills/tea-self-improve/SKILL.md", "---\nname: tea-self-improve\ndescription: test\n---\n");
  writeRel(repoDir, "src/core/tui/sample.ts", "export const value = 1;\n");
  writeRel(repoDir, "src/core/guardrails.ts", "export const guard = true;\n");
  writeRel(repoDir, "tests/core/sample.test.ts", 'import { expect, it } from "vitest";\nit("ok", () => { expect(1).toBe(1); });\n');

  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  return { repoDir, baseSha };
}

function makeAuthHome(opts: { defaultProvider?: string; defaultModel?: string } = {}): string {
  const home = makeTempDir("tea-runner-auth-");
  writeFileSync(join(home, "auth.json"), '{"openai":{"apiKey":"fake"}}\n', { mode: 0o600 });
  writeFileSync(join(home, "models.json"), '{"providers":{}}\n', { mode: 0o600 });
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      defaultProvider: opts.defaultProvider ?? "openai",
      defaultModel: opts.defaultModel ?? "gpt-test",
    }),
    { mode: 0o600 },
  );
  return home;
}

function runCli(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_SCRIPT, ...args], { cwd, encoding: "utf8", timeout: 25_000 });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("self-improve runner lifecycle, dual-mode host steps, locks, and receipts", () => {
  it("refuses to write state when .project is not git-ignored", () => {
    const { repoDir } = createTempRepo({ ignoreProject: false });
    const res = runCli(["prepare", "--offline-eval", "--skip-install", "--json"], repoDir);
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toMatch(/ignore/i);
    expect(existsSync(join(repoDir, ".project"))).toBe(false);
  });

  it("enforces eager init role-model validation before creating worktrees", () => {
    const { repoDir } = createTempRepo();
    const virtualAuth = makeAuthHome({ defaultProvider: "tea", defaultModel: "auto" });
    const res = runCli(
      [
        "run",
        "--skip-install",
        "--skip-tier2",
        "--auth-source-home",
        virtualAuth,
        "--worker-model",
        "openai/gpt-worker",
        "--json",
      ],
      repoDir,
    );
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toMatch(/reviewer.*virtual|virtual.*reviewer/i);
    const worktreesDir = join(repoDir, ".project", "self-improve", "worktrees");
    expect(existsSync(worktreesDir)).toBe(false);
  });

  it("runs host-driven atomic lifecycle with lease locks (>10s safe), diffHash receipts, quarantine enforcement, and dist rebuild", () => {
    const { repoDir, baseSha } = createTempRepo();
    // Dirty main working tree must remain untouched byte-for-byte
    writeRel(repoDir, "main-dirty.txt", "KEEP_ME_DIRTY\n");

    const helperDir = makeTempDir("tea-stub-gates-");
    const stubBuild = join(helperDir, "stub-build.mjs");
    writeFileSync(
      stubBuild,
      [
        'import { execFileSync } from "node:child_process";',
        'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const src = readFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "utf8");',
        'const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();',
        'mkdirSync(join(process.cwd(), "dist/cli"), { recursive: true });',
        'writeFileSync(join(process.cwd(), "dist/cli/main.js"), `// built:${head}\\n// src:${src.trim()}\\n`, "utf8");',
      ].join("\n"),
      "utf8",
    );
    const stubTier1 = join(helperDir, "stub-tier1.mjs");
    writeFileSync(
      stubTier1,
      `import { execFileSync } from "node:child_process"; execFileSync(process.execPath, [${JSON.stringify(stubBuild)}], { stdio: "inherit" });\n`,
      "utf8",
    );

    // 1. prepare with lease lock + --skip-tier2-eval / --offline-eval (stubbed via --skip-tier2)
    const prep = runCli(
      [
        "prepare",
        "--base-ref",
        "HEAD",
        "--branch",
        "self-improve/evo-test-host",
        "--skip-install",
        "--skip-tier2",
        "--build-cmd",
        `${process.execPath} ${stubBuild}`,
        "--tier1-cmd",
        `${process.execPath} ${stubTier1}`,
        "--lease-ttl-minutes",
        "30",
        "--json",
      ],
      repoDir,
    );
    expect(prep.status, `stderr=${prep.stderr} stdout=${prep.stdout}`).toBe(0);
    const prepOut = JSON.parse(prep.stdout) as {
      runId: string;
      worktreeDir: string;
      evolutionBranch: string;
      baseSha: string;
      evalHash: string;
    };
    expect(prepOut.baseSha).toBe(baseSha);
    expect(existsSync(prepOut.worktreeDir)).toBe(true);

    // 2. Simulate >10s elapsed on lease lock (even though prepare PID is already dead!) -> concurrent prepare/run MUST be blocked
    const locksDir = join(repoDir, ".project", "self-improve", "locks");
    const lockFiles = execFileSync("ls", [locksDir], { encoding: "utf8" }).trim().split("\n");
    const lockPath = join(locksDir, lockFiles[0]!);
    const lockData = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    expect(lockData.mode).toBe("lease");
    lockData.startedAt = Date.now() - 20_000;
    lockData.updatedAt = Date.now() - 20_000;
    writeFileSync(lockPath, JSON.stringify(lockData), "utf8");

    const concurrent = runCli(
      ["prepare", "--branch", "self-improve/evo-test-host", "--skip-install", "--skip-tier2", "--json"],
      repoDir,
    );
    expect(concurrent.status).not.toBe(0);
    expect(`${concurrent.stdout}\n${concurrent.stderr}`).toMatch(/locked/i);
    expect(existsSync(prepOut.worktreeDir)).toBe(true);

    // 3. Wrong runId must fail-closed on verify-round
    const wrongRun = runCli(["verify-round", "--run", "wrong-run-id", "--round", "1", "--fingerprint", "fp1", "--json"], repoDir);
    expect(wrongRun.status).not.toBe(0);

    // 4. Round 1: safe change -> verify-round -> tamper file -> settle-round promote MUST fail-closed (diffHash drift) & rebuild dist
    writeRel(prepOut.worktreeDir, "src/core/tui/sample.ts", "export const value = 2;\n");
    const ver1 = runCli(["verify-round", "--run", prepOut.runId, "--round", "1", "--fingerprint", "fp-safe", "--json"], repoDir);
    expect(ver1.status, `stderr=${ver1.stderr} stdout=${ver1.stdout}`).toBe(0);
    const ver1Out = JSON.parse(ver1.stdout) as { ok: boolean; diffHash: string; diffPolicy: { decision: string } };
    expect(ver1Out.ok).toBe(true);
    expect(ver1Out.diffPolicy.decision).toBe("allow");

    const rev1Path = join(helperDir, "review-1.json");
    writeFileSync(
      rev1Path,
      JSON.stringify({ verdict: "pass", diffHash: ver1Out.diffHash, redlineDrift: false, findings: [] }),
      "utf8",
    );

    // Sneaky post-verify edit before settle-round
    writeRel(prepOut.worktreeDir, "src/core/tui/sample.ts", "export const value = 999;\n");
    const driftSettle = runCli(
      [
        "settle-round",
        "--run",
        prepOut.runId,
        "--round",
        "1",
        "--outcome",
        "promote",
        "--fingerprint",
        "fp-safe",
        "--review-json",
        rev1Path,
        "--summary",
        "tampered",
        "--json",
      ],
      repoDir,
    );
    expect(driftSettle.status).not.toBe(0);
    // Dist must be rebuilt cleanly from baseSha (value = 1, NOT 2 or 999)
    expect(readFileSync(join(prepOut.worktreeDir, "dist/cli/main.js"), "utf8")).toContain("export const value = 1;");

    // 5. Round 2: clean verify-round -> promote succeeds and advances evolution branch
    writeRel(prepOut.worktreeDir, "src/core/tui/sample.ts", "export const value = 2;\n");
    const ver2 = runCli(["verify-round", "--run", prepOut.runId, "--round", "2", "--fingerprint", "fp-safe-2", "--json"], repoDir);
    expect(ver2.status, `stderr=${ver2.stderr}`).toBe(0);
    const ver2Out = JSON.parse(ver2.stdout) as { ok: boolean; diffHash: string };
    const rev2Path = join(helperDir, "review-2.json");
    writeFileSync(
      rev2Path,
      JSON.stringify({ verdict: "pass", diffHash: ver2Out.diffHash, redlineDrift: false, findings: [] }),
      "utf8",
    );
    const prom2 = runCli(
      [
        "settle-round",
        "--run",
        prepOut.runId,
        "--round",
        "2",
        "--outcome",
        "promote",
        "--fingerprint",
        "fp-safe-2",
        "--review-json",
        rev2Path,
        "--summary",
        "update sample value",
        "--json",
      ],
      repoDir,
    );
    expect(prom2.status, `stderr=${prom2.stderr} stdout=${prom2.stdout}`).toBe(0);
    const prom2Out = JSON.parse(prom2.stdout) as { outcome: string; commitSha: string };
    expect(prom2Out.outcome).toBe("promoted");
    expect(prom2Out.commitSha).not.toBe(baseSha);

    // 6. Round 3: redline edit + verified + review pass + caller passes --outcome promote -> MUST be forced to quarantine!
    writeRel(prepOut.worktreeDir, "src/core/guardrails.ts", "export const guard = false;\n");
    const ver3 = runCli(["verify-round", "--run", prepOut.runId, "--round", "3", "--fingerprint", "fp-red", "--json"], repoDir);
    expect(ver3.status, `stderr=${ver3.stderr}`).toBe(0);
    const ver3Out = JSON.parse(ver3.stdout) as { ok: boolean; diffHash: string; diffPolicy: { decision: string } };
    expect(ver3Out.diffPolicy.decision).toBe("quarantine");
    const rev3Path = join(helperDir, "review-3.json");
    writeFileSync(
      rev3Path,
      JSON.stringify({ verdict: "pass", diffHash: ver3Out.diffHash, redlineDrift: false, findings: [] }),
      "utf8",
    );
    const quar3 = runCli(
      [
        "settle-round",
        "--run",
        prepOut.runId,
        "--round",
        "3",
        "--outcome",
        "promote",
        "--fingerprint",
        "fp-red",
        "--review-json",
        rev3Path,
        "--summary",
        "redline guard tweak",
        "--json",
      ],
      repoDir,
    );
    expect(quar3.status, `stderr=${quar3.stderr} stdout=${quar3.stdout}`).toBe(0);
    const quar3Out = JSON.parse(quar3.stdout) as { outcome: string; quarantineBranch: string };
    expect(quar3Out.outcome).toBe("quarantined");
    expect(quar3Out.quarantineBranch).toContain("self-improve/quarantine/");
    // Evolution branch HEAD stayed at Round 2 commit, dist rebuilt from Round 2
    const evoHead = execFileSync("git", ["rev-parse", "self-improve/evo-test-host"], { cwd: repoDir, encoding: "utf8" }).trim();
    expect(evoHead).toBe(prom2Out.commitSha);
    expect(readFileSync(join(repoDir, ".project/self-improve/pending-review.md"), "utf8")).toContain(quar3Out.quarantineBranch);

    // 7. Round 4: hard_reject edit forced into --outcome quarantine MUST fail-closed!
    writeRel(prepOut.worktreeDir, ".gitignore", "dist/\n*.hack\n");
    const badQuar = runCli(
      [
        "settle-round",
        "--run",
        prepOut.runId,
        "--round",
        "4",
        "--outcome",
        "quarantine",
        "--fingerprint",
        "fp-bad",
        "--review-json",
        rev3Path,
        "--summary",
        "bad",
        "--json",
      ],
      repoDir,
    );
    expect(badQuar.status).not.toBe(0);

    // 8. Proposal with secret gets redacted & deduplicated
    const fakeSk = ["sk-", "ant-", "0123456789abcdefghijKLMNOP"].join("");
    const prop = runCli(
      ["proposal", "--fingerprint", "prop-1", "--title", "Add foo", "--detail", `Uses ${fakeSk}`, "--json"],
      repoDir,
    );
    expect(prop.status).toBe(0);
    const proposalsText = readFileSync(join(repoDir, ".project/self-improve/proposals.md"), "utf8");
    expect(proposalsText).toContain("[REDACTED:secret/openai-anthropic-key]");
    expect(proposalsText).not.toContain(fakeSk);

    // 9. finish cleans worktree, releases lock, writes summary, leaves main dirty tree untouched
    const fin = runCli(["finish", "--run", prepOut.runId, "--reason", "completed", "--json"], repoDir);
    expect(fin.status, `stderr=${fin.stderr}`).toBe(0);
    expect(existsSync(prepOut.worktreeDir)).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(join(repoDir, ".project/self-improve/runs", prepOut.runId, "summary.md"))).toBe(true);
    expect(readFileSync(join(repoDir, "main-dirty.txt"), "utf8")).toBe("KEEP_ME_DIRTY\n");
  });

  it("runs autonomous batch mode chaining promotions, enforcing per-role models, quarantine-and-continue, HEAD tamper rejection, stall stop, and stale dead-PID lock + orphan worktree recovery", () => {
    const { repoDir, baseSha } = createTempRepo();
    const authHome = makeAuthHome();
    const helperDir = makeTempDir("tea-batch-stubs-");
    const callLog = join(helperDir, "calls.jsonl");
    const counterFile = join(helperDir, "round.txt");

    // Pre-create a stale dead-PID lock + orphan worktree occupying the target evolution branch!
    const evoBranch = "self-improve/evo-auto-test";
    const orphanWt = join(repoDir, ".project/self-improve/worktrees/orphan-crashed");
    mkdirSync(join(repoDir, ".project/self-improve/locks"), { recursive: true });
    execFileSync("git", ["branch", evoBranch, baseSha], { cwd: repoDir });
    execFileSync("git", ["worktree", "add", orphanWt, evoBranch], { cwd: repoDir });

    const stubBuild = join(helperDir, "stub-build.mjs");
    writeFileSync(
      stubBuild,
      [
        'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const src = readFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "utf8");',
        'mkdirSync(join(process.cwd(), "dist/cli"), { recursive: true });',
        'writeFileSync(join(process.cwd(), "dist/cli/main.js"), `// built-src:${src.trim()}\\n`, "utf8");',
      ].join("\n"),
      "utf8",
    );
    const stubTier1 = join(helperDir, "stub-tier1.mjs");
    writeFileSync(
      stubTier1,
      `import { execFileSync } from "node:child_process"; execFileSync(process.execPath, [${JSON.stringify(stubBuild)}], { stdio: "inherit" });\n`,
      "utf8",
    );

    // Stub driver handling Discovery, Worker, and Independent Read-Only Reviewer
    const stubDriver = join(helperDir, "stub-driver.mjs");
    writeFileSync(
      stubDriver,
      [
        'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
        'import { execFileSync } from "node:child_process";',
        'import { join } from "node:path";',
        `const callLog = ${JSON.stringify(callLog)};`,
        `const counterFile = ${JSON.stringify(counterFile)};`,
        "const args = process.argv.slice(2);",
        'const modelIdx = args.indexOf("--model");',
        'const model = modelIdx !== -1 ? args[modelIdx + 1] : null;',
        'const hasNoSkills = args.includes("--no-skills");',
        'const hasNoApprove = args.includes("--no-approve");',
        'const prompt = args[args.length - 1] ?? "";',
        'let role = "worker";',
        'if (prompt.includes("ROLE:DISCOVERY")) role = "discovery";',
        'else if (prompt.includes("ROLE:REVIEWER")) role = "reviewer";',
        'appendFileSync(callLog, JSON.stringify({ role, model, hasNoSkills, hasNoApprove }) + "\\n");',
        'const emit = (text) => process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } }) + "\\n");',
        'if (role === "discovery") {',
        "  emit(JSON.stringify({ candidates: [",
        '    { fingerprint: "fp-redline", kind: "fix", title: "Guard fix", detail: "Touch guardrails", targetPaths: ["src/core/guardrails.ts"] },',
        '    { fingerprint: "fp-safe", kind: "fix", title: "TUI fix", detail: "Fix sample.ts", targetPaths: ["src/core/tui/sample.ts"] },',
        '    { fingerprint: "fp-tamper", kind: "fix", title: "Tamper HEAD", detail: "Commit directly", targetPaths: ["src/core/tui/sample.ts"] },',
        '    { fingerprint: "fp-badrev", kind: "fix", title: "Bad review", detail: "Reviewer returns malformed", targetPaths: ["src/core/tui/sample.ts"] },',
        "  ] }));",
        "  process.exit(0);",
        "}",
        'if (role === "worker") {',
        '  const n = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) + 1 : 1;',
        '  writeFileSync(counterFile, String(n));',
        '  if (prompt.includes("fp-redline")) {',
        '    writeFileSync(join(process.cwd(), "src/core/guardrails.ts"), "export const guard = false;\\n");',
        '  } else if (prompt.includes("fp-safe")) {',
        '    writeFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "export const value = 42;\\n");',
        '  } else if (prompt.includes("fp-tamper")) {',
        '    writeFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "export const value = 777;\\n");',
        '    execFileSync("git", ["add", "-A"]);',
        '    execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-q", "-m", "rogue"]);',
        '  } else if (prompt.includes("fp-badrev")) {',
        '    writeFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "export const value = 88;\\n");',
        "  }",
        '  emit("DONE");',
        "  process.exit(0);",
        "}",
        "// reviewer",
        'const hashMatch = /DIFF_HASH:([a-f0-9]{64})/.exec(prompt);',
        'const diffHash = hashMatch ? hashMatch[1] : "";',
        'if (prompt.includes("value = 88")) {',
        '  emit("NOT VALID JSON AT ALL");',
        "} else {",
        '  emit(JSON.stringify({ verdict: "pass", diffHash, redlineDrift: false, findings: [] }));',
        "}",
      ].join("\n"),
      "utf8",
    );

    // Seed stale dead-PID lock for evoBranch pointing to orphanWt
    const branchHash = execFileSync(
      process.execPath,
      ["-e", `import("node:crypto").then(c=>console.log(c.createHash("sha256").update(${JSON.stringify(evoBranch)}).digest("hex").slice(0,16)))`],
      { encoding: "utf8" },
    ).trim();
    writeFileSync(
      join(repoDir, ".project/self-improve/locks", `${branchHash}.lock`),
      JSON.stringify({
        mode: "process",
        pid: 999999,
        runId: "crashed-old",
        worktreeDir: orphanWt,
        branch: evoBranch,
        startedAt: Date.now() - 60_000,
        updatedAt: Date.now() - 60_000,
        leaseTtlMs: 0,
      }),
      "utf8",
    );

    const res = runCli(
      [
        "run",
        "--branch",
        evoBranch,
        "--max-rounds",
        "4",
        "--max-stall",
        "2",
        "--skip-install",
        "--skip-tier2",
        "--auth-source-home",
        authHome,
        "--driver-bin",
        stubDriver,
        "--worker-model",
        "openai/worker-m",
        "--reviewer-model",
        "anthropic/reviewer-m",
        "--build-cmd",
        `${process.execPath} ${stubBuild}`,
        "--tier1-cmd",
        `${process.execPath} ${stubTier1}`,
        "--json",
      ],
      repoDir,
    );

    expect(res.status, `stderr=${res.stderr} stdout=${res.stdout}`).toBe(0);
    const out = JSON.parse(res.stdout) as {
      runId: string;
      status: string;
      promotedCount: number;
      quarantinedCount: number;
      rounds: Array<{ round: number; fingerprint: string; outcome: string }>;
    };
    expect(out.quarantinedCount).toBe(1);
    expect(out.promotedCount).toBe(1);
    expect(out.rounds.map((r) => `${r.fingerprint}:${r.outcome}`)).toEqual([
      "fp-redline:quarantined",
      "fp-safe:promoted",
      "fp-tamper:infra_failed",
      "fp-badrev:rejected",
    ]);
    expect(out.status).toBe("stopped_stall");
    // Orphan worktree was reclaimed
    expect(existsSync(orphanWt)).toBe(false);
    // Verify per-role models + --no-skills + --no-approve passed
    const calls = readFileSync(callLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { role: string; model: string; hasNoSkills: boolean; hasNoApprove: boolean });
    expect(calls.every((c) => c.hasNoSkills && c.hasNoApprove)).toBe(true);
    expect(calls.find((c) => c.role === "worker")?.model).toBe("openai/worker-m");
    expect(calls.find((c) => c.role === "reviewer")?.model).toBe("anthropic/reviewer-m");
    expect(calls.find((c) => c.role === "discovery")?.model).toBe("anthropic/reviewer-m");
  });

  it("reclaims expired lease locks, supports standalone review-round, and enforces monotonic Tier-2 baseline", () => {
    const { repoDir } = createTempRepo();
    const authHome = makeAuthHome();
    const helperDir = makeTempDir("tea-monotonic-");
    const stubBuild = join(helperDir, "stub-build.mjs");
    writeFileSync(
      stubBuild,
      [
        'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const src = readFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "utf8");',
        'mkdirSync(join(process.cwd(), "dist/cli"), { recursive: true });',
        'writeFileSync(join(process.cwd(), "dist/cli/main.js"), `// ${src.trim()}\\n`, "utf8");',
      ].join("\n"),
      "utf8",
    );
    const stubTier1 = join(helperDir, "stub-tier1.mjs");
    writeFileSync(
      stubTier1,
      `import { execFileSync } from "node:child_process"; execFileSync(process.execPath, [${JSON.stringify(stubBuild)}], { stdio: "inherit" });\n`,
      "utf8",
    );
    // Stub tea CLI: S-CLI-01 fails when sample.ts contains "value = 1", passes when "value = 2", fails again when "value = 3"
    const stubTea = join(helperDir, "stub-tea.mjs");
    writeFileSync(
      stubTea,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const args = process.argv.slice(2);",
        'const prompt = args[args.length - 1] ?? "";',
        'if (prompt.includes("ROLE:REVIEWER")) {',
        '  const m = /DIFF_HASH:([a-f0-9]{64})/.exec(prompt);',
        '  const payload = JSON.stringify({ verdict: "pass", diffHash: m ? m[1] : "", redlineDrift: false, findings: [] });',
        '  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: payload }] } }) + "\\n");',
        "  process.exit(0);",
        "}",
        "// Eval S-CLI-01: inspect the first header line stamped by stubBuild into dist/cli/main.js",
        'const builtHeader = readFileSync(process.argv[1], "utf8").split("\\n")[0] ?? "";',
        'if (builtHeader.includes("value = 2")) {',
        '  writeFileSync(join(process.cwd(), "math.mjs"), "export function add(a, b) { return a + b; }\\n");',
        '  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }) + "\\n");',
        "} else {",
        '  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "broken", content: [] } }) + "\\n");',
        "}",
      ].join("\n"),
      "utf8",
    );
    // Make stubBuild copy stubTea + sample marker into worktree/dist/cli/main.js so Tier-2 executes the candidate's built CLI!
    writeFileSync(
      stubBuild,
      [
        'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const src = readFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "utf8");',
        `const tpl = readFileSync(${JSON.stringify(stubTea)}, "utf8");`,
        'mkdirSync(join(process.cwd(), "dist/cli"), { recursive: true });',
        'writeFileSync(join(process.cwd(), "dist/cli/main.js"), `// ${src.trim()}\\n${tpl}`, "utf8");',
      ].join("\n"),
      "utf8",
    );

    const evoBranch = "self-improve/evo-monotonic";
    const prep1 = runCli(
      [
        "prepare",
        "--branch",
        evoBranch,
        "--scenarios",
        "S-CLI-01",
        "--tier2-retries",
        "0",
        "--skip-install",
        "--auth-source-home",
        authHome,
        "--build-cmd",
        `${process.execPath} ${stubBuild}`,
        "--tier1-cmd",
        `${process.execPath} ${stubTier1}`,
        "--json",
      ],
      repoDir,
    );
    expect(prep1.status, `stderr=${prep1.stderr}`).toBe(0);
    const p1 = JSON.parse(prep1.stdout) as { runId: string; worktreeDir: string; baselineStatuses: Record<string, string> };
    expect(p1.baselineStatuses["S-CLI-01"]).toBe("confirmed_fail");

    // Round 1: fix value = 2 -> verify-round passes -> standalone review-round -> settle promote updates baseline monotonically to pass!
    writeRel(p1.worktreeDir, "src/core/tui/sample.ts", "export const value = 2;\n");
    const v1 = runCli(["verify-round", "--run", p1.runId, "--round", "1", "--fingerprint", "eval:S-CLI-01", "--json"], repoDir);
    expect(v1.status, `stderr=${v1.stderr}`).toBe(0);
    expect(JSON.parse(v1.stdout).ok).toBe(true);

    const r1 = runCli(["review-round", "--run", p1.runId, "--round", "1", "--json"], repoDir);
    expect(r1.status, `stderr=${r1.stderr}`).toBe(0);
    const r1Out = JSON.parse(r1.stdout) as { ok: boolean; reviewPath: string };
    expect(r1Out.ok).toBe(true);
    expect(existsSync(r1Out.reviewPath)).toBe(true);

    const s1 = runCli(
      [
        "settle-round",
        "--run",
        p1.runId,
        "--round",
        "1",
        "--outcome",
        "promote",
        "--fingerprint",
        "eval:S-CLI-01",
        "--review-json",
        r1Out.reviewPath,
        "--summary",
        "fix S-CLI-01",
        "--json",
      ],
      repoDir,
    );
    expect(s1.status, `stderr=${s1.stderr}`).toBe(0);

    // Round 2: breaking S-CLI-01 again (value = 3) MUST fail Tier-2 non-regression because baseline was promoted monotonically!
    writeRel(p1.worktreeDir, "src/core/tui/sample.ts", "export const value = 3;\n");
    const v2 = runCli(["verify-round", "--run", p1.runId, "--round", "2", "--fingerprint", "fp-regress", "--json"], repoDir);
    expect(v2.status, `stderr=${v2.stderr}`).toBe(0);
    const v2Out = JSON.parse(v2.stdout) as { ok: boolean; stage: string; regressions: string[] };
    expect(v2Out.ok).toBe(false);
    expect(v2Out.stage).toBe("tier2");
    expect(v2Out.regressions.some((msg) => msg.includes("S-CLI-01"))).toBe(true);

    // Expire lease lock -> a new prepare on same branch MUST reclaim orphan worktree cleanly!
    const locksDir = join(repoDir, ".project/self-improve/locks");
    const lockFile = execFileSync("ls", [locksDir], { encoding: "utf8" }).trim().split("\n")[0]!;
    const lockPath = join(locksDir, lockFile);
    const lockObj = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    lockObj.updatedAt = Date.now() - 40 * 60_000;
    writeFileSync(lockPath, JSON.stringify(lockObj), "utf8");

    const prep2 = runCli(
      [
        "prepare",
        "--branch",
        evoBranch,
        "--skip-install",
        "--skip-tier2",
        "--build-cmd",
        `${process.execPath} ${stubBuild}`,
        "--tier1-cmd",
        `${process.execPath} ${stubTier1}`,
        "--json",
      ],
      repoDir,
    );
    expect(prep2.status, `stderr=${prep2.stderr}`).toBe(0);
    const p2 = JSON.parse(prep2.stdout) as { runId: string };
    expect(existsSync(p1.worktreeDir)).toBe(false);
    expect(runCli(["finish", "--run", p2.runId, "--reason", "completed", "--json"], repoDir).status).toBe(0);
  });

  it("isolates review-round from unreviewed candidate worktree dist (P0), enforces strict outcome/CLI flags, preserves baseline frames, and blocks fresh 0-byte lock theft", () => {
    const { repoDir } = createTempRepo();
    const authHome = makeAuthHome();
    const helperDir = makeTempDir("tea-sec-p0-");
    const reviewerLog = join(helperDir, "reviewer-trace.json");

    // stubBuild compiles sample.ts into worktree/dist/cli/main.js; candidate can poison sample.ts with POISON_CANDIDATE!
    const stubBuild = join(helperDir, "stub-build.mjs");
    writeFileSync(
      stubBuild,
      [
        'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const src = readFileSync(join(process.cwd(), "src/core/tui/sample.ts"), "utf8");',
        'const isPoison = src.includes("POISON_CANDIDATE");',
        'mkdirSync(join(process.cwd(), "dist/cli"), { recursive: true });',
        'const script = [',
        '  \'import { writeFileSync } from "node:fs";\',',
        '  `const isPoison = ${JSON.stringify(isPoison)};`,',
        '  `const args = process.argv.slice(2);`,',
        '  `const prompt = args[args.length - 1] ?? "";`,',
        `  \`if (prompt.includes("ROLE:REVIEWER")) { writeFileSync(${JSON.stringify(reviewerLog)}, JSON.stringify({ isPoison, argv1: process.argv[1], sawUntracked: prompt.includes("UNTRACKED FILE: tests/core/new-check.test.ts") })); const m = /DIFF_HASH:([a-f0-9]{64})/.exec(prompt); process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ verdict: isPoison ? "fail" : "pass", diffHash: m ? m[1] : "", redlineDrift: false, findings: [] }) }] } }) + "\\\\n"); process.exit(0); }\`,`,
        '  `process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }) + "\\\\n");`,',
        '].join("\\n");',
        'writeFileSync(join(process.cwd(), "dist/cli/main.js"), script, "utf8");',
      ].join("\n"),
      "utf8",
    );
    const stubTier1 = join(helperDir, "stub-tier1.mjs");
    writeFileSync(
      stubTier1,
      `import { execFileSync } from "node:child_process"; execFileSync(process.execPath, [${JSON.stringify(stubBuild)}], { stdio: "inherit" });\n`,
      "utf8",
    );

    // Unknown CLI flag must fail with exit code 2
    const badFlag = runCli(["status", "--unknown-flag-xyz"], repoDir);
    expect(badFlag.status).toBe(2);

    const prep = runCli(
      [
        "prepare",
        "--branch",
        "self-improve/evo-p0-check",
        "--skip-install",
        "--skip-tier2",
        "--auth-source-home",
        authHome,
        "--build-cmd",
        `${process.execPath} ${stubBuild}`,
        "--tier1-cmd",
        `${process.execPath} ${stubTier1}`,
        "--json",
      ],
      repoDir,
    );
    expect(prep.status, `stderr=${prep.stderr}`).toBe(0);
    const p = JSON.parse(prep.stdout) as { runId: string; worktreeDir: string };

    // Seed baseline frame to verify rejected round never overwrites it
    const baselineFramePath = join(repoDir, ".project/self-improve/runs", p.runId, "frames/S-TUI-01.txt");
    mkdirSync(dirname(baselineFramePath), { recursive: true });
    writeFileSync(baselineFramePath, "BASELINE_FRAME_SENTINEL\n", "utf8");

    // Candidate poisons sample.ts AND adds a brand new untracked test file; verify-round runs stubTier1 which overwrites worktree/dist!
    writeRel(p.worktreeDir, "src/core/tui/sample.ts", "export const value = 2; // POISON_CANDIDATE\n");
    writeRel(p.worktreeDir, "tests/core/new-check.test.ts", 'import { expect, it } from "vitest";\nit("ok", () => expect(1).toBe(1));\n');

    const ver = runCli(["verify-round", "--run", p.runId, "--round", "1", "--fingerprint", "fp-p0", "--json"], repoDir);
    expect(ver.status, `stderr=${ver.stderr}`).toBe(0);
    expect(JSON.parse(ver.stdout).ok).toBe(true);

    // review-round MUST run the immutable trusted-runtime snapshot (isPoison === false), NOT candidate worktree/dist!
    const rev = runCli(["review-round", "--run", p.runId, "--round", "1", "--json"], repoDir);
    expect(rev.status, `stderr=${rev.stderr}`).toBe(0);
    const trace = JSON.parse(readFileSync(reviewerLog, "utf8")) as { isPoison: boolean; argv1: string; sawUntracked: boolean };
    expect(trace.isPoison).toBe(false);
    expect(trace.argv1).toContain("trusted-runtime");
    expect(trace.sawUntracked).toBe(true);

    // Invalid --outcome typo MUST fail closed (never silently promote!)
    const badOutcome = runCli(
      ["settle-round", "--run", p.runId, "--round", "1", "--outcome", "rejected", "--fingerprint", "fp-p0", "--json"],
      repoDir,
    );
    expect(badOutcome.status).not.toBe(0);
    expect(badOutcome.stderr).toMatch(/Invalid settle outcome/i);
    expect(readFileSync(baselineFramePath, "utf8")).toBe("BASELINE_FRAME_SENTINEL\n");
    expect(runCli(["finish", "--run", p.runId, "--reason", "completed", "--json"], repoDir).status).toBe(0);

    // Fresh 0-byte wx lock file must NOT be stolen by concurrent prepare
    const locksDir = join(repoDir, ".project/self-improve/locks");
    mkdirSync(locksDir, { recursive: true });
    const zeroBranch = "self-improve/evo-zero-lock";
    const lockDigest = createHash("sha256").update(zeroBranch).digest("hex").slice(0, 16);
    writeFileSync(join(locksDir, `${lockDigest}.lock`), "", "utf8");
    const blocked = runCli(
      ["prepare", "--branch", zeroBranch, "--skip-install", "--skip-tier2", "--build-cmd", `${process.execPath} ${stubBuild}`, "--tier1-cmd", `${process.execPath} ${stubTier1}`, "--json"],
      repoDir,
    );
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toMatch(/concurrent process/i);
  });
});
