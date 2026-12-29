#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { TEA_GUARD_PACK_FILES } from "./tea-guard-pack.mjs";

const GUARD_TARBALL_FILES = TEA_GUARD_PACK_FILES.map((path) => `packs/tea-guard/${path}`);

const REQUIRED_TARBALL_FILES = [
  "dist/cli/main.js",
  "CHANGELOG.md",
  "README.md",
  "LICENSE",
  "packs/tea-config/skills/tea-config/SKILL.md",
  "packs/tea-config/skills/tea-config/references/config-reference.md",
  "packs/tea-config/skills/html-view/SKILL.md",
  "packs/tea-stack/rules/AGENTS.md",
  "packs/tea-stack/agents/code-reviewer.md",
  "packs/tea-mcp/skills/tea-mcp/SKILL.md",
  "packs/tea-memory/LICENSE",
  "packs/tea-memory/skills/tea-memory/SKILL.md",
  "packs/tea-workflow/LICENSE",
  "packs/tea-workflow/skills/tea-workflow/SKILL.md",
  "packs/tea-lens/LICENSE",
  "packs/tea-lens/skills/tea-lens/SKILL.md",
  ...GUARD_TARBALL_FILES,
  "themes/tea-dark.json",
  "themes/tea-light.json",
  "themes/tea-terminal.json",
  "themes/tea-ember.json",
  "themes/tea-ember-light.json",
];

const ALLOWED_TARBALL_PATTERNS = [
  /^package\.json$/,
  /^CHANGELOG\.md$/,
  /^README\.md$/,
  /^LICENSE$/,
  /^dist\/.+/,
  /^packs\/(?:tea-stack|tea-mcp|tea-memory|tea-workflow|tea-lens)\/LICENSE$/,
  /^packs\/(?:tea-config|tea-stack|tea-mcp|tea-memory|tea-workflow|tea-lens)\/(?:rules|skills|agents)\/.+\.md$/,
  /^themes\/tea-(?:dark|light|terminal|ember|ember-light)\.json$/,
];

const FORBIDDEN_TARBALL_PATTERNS = [
  /\.map$/,
  /(^|\/)\./,
  /^(?!packs\/tea-stack\/rules\/AGENTS\.md$).*(?:^|\/)AGENTS\.md$/,
  /(^|\/)(?:CONTRACT|REVIEW)\.md$/,
];

function runStep(label, command, args) {
  process.stdout.write(`\n==> ${label}\n`);
  const res = spawnSync(command, args, { stdio: "inherit", shell: false });
  if (res.error) {
    process.stderr.write(`[verify-release] Failed to spawn ${command}: ${res.error.message}\n`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.stderr.write(`[verify-release] Step failed (${label}) with exit code ${res.status ?? 1}\n`);
    process.exit(res.status ?? 1);
  }
}

function checkTarballManifest() {
  process.stdout.write("\n==> npm pack --dry-run tarball boundary check\n");
  const res = spawnSync("npm", ["pack", "--dry-run", "--json"], { encoding: "utf8", shell: false });
  if (res.status !== 0) {
    process.stderr.write(`[verify-release] npm pack --dry-run failed: ${res.stderr}\n`);
    process.exit(res.status ?? 1);
  }
  const parsed = JSON.parse(res.stdout);
  const files = (parsed?.[0]?.files ?? []).map((f) => f.path);
  const violations = files.filter(
    (p) => (!GUARD_TARBALL_FILES.includes(p) && !ALLOWED_TARBALL_PATTERNS.some((re) => re.test(p))) ||
      FORBIDDEN_TARBALL_PATTERNS.some((re) => re.test(p)),
  );
  if (violations.length > 0) {
    process.stderr.write(`[verify-release] Forbidden files detected in npm tarball:\n${violations.map((v) => `  - ${v}`).join("\n")}\n`);
    process.exit(1);
  }
  const missing = REQUIRED_TARBALL_FILES.filter((path) => !files.includes(path));
  if (missing.length > 0) {
    process.stderr.write(`[verify-release] Missing required files in npm tarball: ${missing.join(", ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`[verify-release] Tarball OK (${files.length} files verified).\n`);
}

function runLeakGuardTrackedFiles() {
  process.stdout.write("\n==> Pre-commit leak guard across tracked and new source/test/script files\n");
  const lsTracked = spawnSync("git", ["ls-files", "-z"], { encoding: "utf8", shell: false });
  if (lsTracked.status !== 0) {
    process.stderr.write(`[verify-release] git ls-files failed: ${lsTracked.stderr}\n`);
    process.exit(lsTracked.status ?? 1);
  }
  const lsUntracked = spawnSync(
    "git",
    ["ls-files", "-z", "--others", "--exclude-standard", "--", "src", "tests", "scripts", "packs", "themes", ".tea-guard"],
    { encoding: "utf8", shell: false },
  );
  if (lsUntracked.status !== 0) {
    process.stderr.write(`[verify-release] git ls-files --others failed: ${lsUntracked.stderr}\n`);
    process.exit(lsUntracked.status ?? 1);
  }
  const files = Array.from(
    new Set([
      ...lsTracked.stdout.split("\0").filter(Boolean),
      ...lsUntracked.stdout.split("\0").filter(Boolean),
    ]),
  );
  runStep("leak-guard", process.execPath, ["scripts/pre-commit-leak-guard.mjs", "--files", ...files]);
}

function runOptionalTeaGuard() {
  process.stdout.write("\n==> tea-guard architecture, docs, complexity & fixture gate\n");
  const localBin = resolve(process.cwd(), "node_modules", ".bin", process.platform === "win32" ? "tea-guard.cmd" : "tea-guard");
  const teaGuardCmd = existsSync(localBin) ? localBin : "tea-guard";
  const probe = spawnSync(teaGuardCmd, ["check", "--format", "agent", "--all"], {
    stdio: "inherit",
    shell: false,
  });
  if (probe.error && probe.error.code === "ENOENT") {
    if (process.env.CI) {
      process.stderr.write("[verify-release] error: tea-guard CLI not found in CI environment.\n");
      process.exit(1);
    }
    process.stderr.write("[verify-release] warning: tea-guard CLI not installed; skipping local architecture check.\n");
    return;
  }
  if (probe.status !== 0) {
    process.stderr.write(`[verify-release] tea-guard check failed with exit code ${probe.status ?? 1}\n`);
    process.exit(probe.status ?? 1);
  }
  const fixtureProbe = spawnSync(teaGuardCmd, ["test", "--format", "agent"], {
    stdio: "inherit",
    shell: false,
  });
  if (fixtureProbe.status !== 0) {
    process.stderr.write(`[verify-release] tea-guard test failed with exit code ${fixtureProbe.status ?? 1}\n`);
    process.exit(fixtureProbe.status ?? 1);
  }
}

if (process.argv.includes("--tarball-only")) {
  checkTarballManifest();
  process.exit(0);
}

runStep("build", "pnpm", ["build"]);
runStep("typecheck", "pnpm", ["run", "typecheck"]);
runStep("lint", "pnpm", ["run", "lint"]);
runStep("test", "pnpm", ["test"]);
runStep("self-check", "pnpm", ["run", "self-check"]);
runOptionalTeaGuard();
runLeakGuardTrackedFiles();
checkTarballManifest();

process.stdout.write("\n[verify-release] All release checks passed.\n");
