#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const ALLOWED_TARBALL_PATTERNS = [
  /^package\.json$/,
  /^README\.md$/,
  /^LICENSE$/,
  /^dist\/.+/,
];

const FORBIDDEN_TARBALL_PATTERNS = [
  /\.map$/,
  /(^|\/)\./,
  /(^|\/)(?:AGENTS|CONTRACT|REVIEW)\.md$/,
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
    (p) => !ALLOWED_TARBALL_PATTERNS.some((re) => re.test(p)) || FORBIDDEN_TARBALL_PATTERNS.some((re) => re.test(p)),
  );
  if (violations.length > 0) {
    process.stderr.write(`[verify-release] Forbidden files detected in npm tarball:\n${violations.map((v) => `  - ${v}`).join("\n")}\n`);
    process.exit(1);
  }
  if (!files.includes("dist/cli/main.js") || !files.includes("README.md") || !files.includes("LICENSE")) {
    process.stderr.write("[verify-release] Expected dist/cli/main.js, README.md, and LICENSE in tarball.\n");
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
    ["ls-files", "-z", "--others", "--exclude-standard", "--", "src", "tests", "scripts"],
    { encoding: "utf8", shell: false },
  );
  const files = Array.from(
    new Set([
      ...lsTracked.stdout.split("\0").filter(Boolean),
      ...(lsUntracked.status === 0 ? lsUntracked.stdout.split("\0").filter(Boolean) : []),
    ]),
  );
  runStep("leak-guard", process.execPath, ["scripts/pre-commit-leak-guard.mjs", "--files", ...files]);
}

function runOptionalTeaGuard() {
  process.stdout.write("\n==> tea-guard architecture & complexity gate\n");
  const probe = spawnSync("tea-guard", ["check", "--format", "agent", "--all", "--scope", "src/**", "--scope", "tests/**", "--scope", "scripts/**"], {
    stdio: "inherit",
    shell: false,
  });
  if (probe.error && probe.error.code === "ENOENT") {
    process.stderr.write("[verify-release] warning: tea-guard CLI not installed; skipping local architecture check.\n");
    return;
  }
  if (probe.status !== 0) {
    process.stderr.write(`[verify-release] tea-guard check failed with exit code ${probe.status ?? 1}\n`);
    process.exit(probe.status ?? 1);
  }
}

runStep("build", "pnpm", ["build"]);
runStep("typecheck", "pnpm", ["run", "typecheck"]);
runStep("test", "pnpm", ["test"]);
runStep("self-check", "pnpm", ["run", "self-check"]);
runOptionalTeaGuard();
runLeakGuardTrackedFiles();
checkTarballManifest();

process.stdout.write("\n[verify-release] All release checks passed.\n");
