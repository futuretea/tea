import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const GUARD_SCRIPT = resolve(process.cwd(), "scripts/pre-commit-leak-guard.mjs");
const REPO_GITIGNORE = resolve(process.cwd(), ".gitignore");

const tempDirs: string[] = [];

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "tea-leak-guard-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  copyFileSync(REPO_GITIGNORE, join(dir, ".gitignore"));
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pre-commit leak guard", () => {
  it("blocks staged high-confidence secrets without echoing plaintext", () => {
    const repo = createTempGitRepo();
    const syntheticAws = ["AKIA", "0123456789ABCDEF"].join("");
    const syntheticPem = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    writeFileSync(join(repo, "sample.txt"), `key=${syntheticAws}\n${syntheticPem}\n`, "utf8");
    execFileSync("git", ["add", "sample.txt"], { cwd: repo });

    const res = spawnSync(process.execPath, [GUARD_SCRIPT, "--cwd", repo], { encoding: "utf8" });
    expect(res.status).toBe(1);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain("secret/aws-access-key");
    expect(combined).toContain("secret/pem-private-key");
    expect(combined).not.toContain(syntheticAws);
    expect(combined).not.toContain(syntheticPem);
  });

  it("blocks staged files matching optional .tea-local-denylist and keeps denylist gitignored", () => {
    const repo = createTempGitRepo();
    const privateWord = "placeholder-forbidden-codename-xyz";
    writeFileSync(join(repo, ".tea-local-denylist"), `# comment\n${privateWord}\n`, "utf8");
    writeFileSync(join(repo, "doc.md"), `Mentions ${privateWord} here.\n`, "utf8");
    execFileSync("git", ["add", "doc.md"], { cwd: repo });

    const ignoredCheck = spawnSync("git", ["check-ignore", "-q", ".tea-local-denylist"], { cwd: repo });
    expect(ignoredCheck.status).toBe(0);

    const res = spawnSync(process.execPath, [GUARD_SCRIPT, "--cwd", repo], { encoding: "utf8" });
    expect(res.status).toBe(1);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain("denylist/local-term-#1");
    expect(combined).not.toContain(privateWord);
  });

  it("passes when staged files are clean", () => {
    const repo = createTempGitRepo();
    writeFileSync(join(repo, "clean.md"), "# Example Open-Source Doc\n", "utf8");
    execFileSync("git", ["add", "clean.md"], { cwd: repo });

    const res = spawnSync(process.execPath, [GUARD_SCRIPT, "--cwd", repo], { encoding: "utf8" });
    expect(res.status).toBe(0);
  });

  it("scans staged files when invoked from a path containing spaces and when staged files exceed 1 MiB (P1-12)", () => {
    const repo = createTempGitRepo();
    const syntheticAws = ["AKIA", "9988776655443322"].join("");

    // 1) Script invoked from a directory path containing spaces must still run direct-entry scanning
    const spacedDir = mkdtempSync(join(tmpdir(), "tea leak guard space "));
    tempDirs.push(spacedDir);
    const spacedScript = join(spacedDir, "pre-commit-leak-guard.mjs");
    copyFileSync(GUARD_SCRIPT, spacedScript);

    // 2) Staged file > 1 MiB (exceeds Node's default 1 MiB execFileSync maxBuffer) containing secret near EOF
    const largePayload = `${"a".repeat(1024 * 1024 + 32 * 1024)}\nsecret=${syntheticAws}\n`;
    writeFileSync(join(repo, "large.txt"), largePayload, "utf8");
    execFileSync("git", ["add", "large.txt"], { cwd: repo });

    const spacedRes = spawnSync(process.execPath, [spacedScript, "--cwd", repo], { encoding: "utf8" });
    expect(spacedRes.status).toBe(1);
    expect(`${spacedRes.stdout}\n${spacedRes.stderr}`).toContain("secret/aws-access-key");
    expect(`${spacedRes.stdout}\n${spacedRes.stderr}`).not.toContain(syntheticAws);
  });
});
