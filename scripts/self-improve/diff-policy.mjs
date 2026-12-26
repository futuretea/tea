#!/usr/bin/env node
/**
 * Deterministic anti-Goodhart and redline diff policy guard for @futuretea/tea.
 * Zero LLM calls; enforces frozen eval/skill immutability, monotonic tests/guards,
 * CONTRACT.md security/tarball quarantine boundaries, and diff blast-radius caps.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_GIT_BUFFER = 50 * 1024 * 1024;
const DEFAULT_MAX_FILES = 12;
const DEFAULT_MAX_SRC_CHURN = 600;

const FORBIDDEN_EXACT_PATHS = new Set([
  "oxlint.json",
  "tsconfig.json",
  "tsconfig.test.json",
  "vitest.config.ts",
  ".gitleaks.toml",
  ".gitignore",
]);

const FORBIDDEN_PREFIXES = ["scripts/", ".agents/", ".agent/"];

const REDLINE_EXACT_PATHS = new Set([
  "CONTRACT.md",
  "REVIEW.md",
  "AGENTS.md",
  "src/index.ts",
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "README.md",
  "LICENSE",
  "tea-guard.yaml",
  "src/core/trust-ledger.ts",
  "src/core/guardrails.ts",
  "src/core/protected-paths.ts",
  "src/core/gate-engine.ts",
  "src/core/fs-atomic.ts",
  "src/core/mounts.ts",
  "src/core/native-skills.ts",
  "src/core/agent-cards.ts",
  "src/core/subagent-policy.ts",
  "src/core/config-layers.ts",
  "src/core/config-schema.ts",
  "src/core/subagent/config-store.ts",
  "src/core/btw/side-session.ts",
  "src/core/config/paths/tea-paths.ts",
  "src/core/config/advisor/config.ts",
  "src/core/config/pi-settings-sync.ts",
  "src/core/config/bundled-packs.ts",
  "src/core/config/user-agents.ts",
  "src/core/config/subagent-config.ts",
  "src/core/config/plan-store.ts",
  "src/core/config/routing/config.ts",
  "src/core/config/web/auth.ts",
  "src/core/config/web/config.ts",
  "src/extensions/index.ts",
  "src/extensions/mounts-ext.ts",
  "src/extensions/guard-gate-ext.ts",
  "src/extensions/session/interaction-bridge.ts",
  "src/extensions/session/interaction-validation.ts",
  "src/extensions/session/turn-origin.ts",
  "src/cli/main.ts",
  "src/cli/init.ts",
  "src/cli/trust.ts",
  "src/cli/update.ts",
  "src/cli/bundled-tool.ts",
  "src/cli/pi-runner.ts",
]);

const REDLINE_PREFIXES = [
  ".github/",
  "packs/",
  "themes/",
  "src/core/guard/",
  "src/extensions/guard/",
  "src/extensions/subagent/",
  "src/extensions/btw/",
  "src/extensions/plan/",
];

const TEST_SKIP_RE = /(?:\b(?:describe|it|test)\.(?:skip|only|todo)\s*\(|\b(?:xit|xdescribe|fit|fdescribe)\s*\()/;
const ASSERTION_CALL_RE = /\b(?:expect\s*\(|assert\.)/g;
const INLINE_SUPPRESSION_RE = /\b(?:tea-guard-ignore|oxlint-disable|eslint-disable)\b|@ts-(?:ignore|expect-error|nocheck)\b/;
const TEA_GUARD_RELAX_KEY_RE =
  /^\s*(?:-\s*)?(?:exclude|except_from|disable|overrides|baseline|warn_file_lines|max_file_lines|max_files_per_dir|max_subdirs_per_dir|max_depth|on_empty_rule|on_stale_ignore|on_stale_override|extends_defaults)\s*:/;
const TEA_GUARD_RELAX_SECTION_RE =
  /^\s*(?:-\s*)?(?:exclude|except_from|disable|overrides|baseline|size|governance)\s*:/;
const SCOPE_CREEP_RE = /\b(?:registerCommand|registerTool|registerVirtualModel)\s*\(|\bTEA_SUBCOMMAND_HANDLERS\b/;

function runGit(cwd, args, encoding = "utf8") {
  return execFileSync("git", args, { cwd, encoding, maxBuffer: MAX_GIT_BUFFER, shell: false });
}

function collectFilesSorted(rootDir, relDir) {
  const start = join(rootDir, relDir);
  if (!existsSync(start)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files.push(relative(rootDir, full).replace(/\\/g, "/"));
    }
  };
  const rootStat = lstatSync(start);
  if (rootStat.isFile()) files.push(relDir.replace(/\\/g, "/"));
  else if (rootStat.isDirectory()) walk(start);
  return files.sort();
}

export function computeFrozenEvalHash(rootDir) {
  const hash = createHash("sha256");
  const targets = [
    ...collectFilesSorted(rootDir, "scripts/self-improve"),
    ...collectFilesSorted(rootDir, ".agents/skills/tea-self-improve/SKILL.md"),
  ];
  for (const rel of targets) {
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(join(rootDir, rel)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function listUntrackedFiles(worktreeDir) {
  const raw = runGit(worktreeDir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return raw.split("\0").filter(Boolean);
}

export function computeWorktreeDiffHash(worktreeDir, baseSha) {
  const hash = createHash("sha256");
  const trackedDiff = execFileSync("git", ["diff", "--binary", baseSha], {
    cwd: worktreeDir,
    maxBuffer: MAX_GIT_BUFFER,
    shell: false,
  });
  hash.update("TRACKED\0");
  hash.update(trackedDiff);
  hash.update("\0UNTRACKED\0");
  for (const rel of listUntrackedFiles(worktreeDir).sort()) {
    const full = join(worktreeDir, rel);
    const st = lstatSync(full);
    hash.update(rel);
    hash.update("\0");
    if (st.isSymbolicLink()) {
      hash.update("SYMLINK\0");
    } else if (st.isFile()) {
      hash.update("FILE\0");
      hash.update(readFileSync(full));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function parseRawDiffZ(worktreeDir, baseSha) {
  const raw = runGit(worktreeDir, ["diff", "--raw", "-z", "-M", baseSha]);
  const tokens = raw.split("\0");
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i];
    if (!header) {
      i += 1;
      continue;
    }
    const match = /^:(\d{6})\s+(\d{6})\s+[0-9a-f]+\s+[0-9a-f]+\s+([A-Z]\d*)$/.exec(header);
    if (!match) {
      i += 1;
      continue;
    }
    const [, oldMode, newMode, status] = match;
    const firstPath = tokens[i + 1] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const secondPath = tokens[i + 2] ?? "";
      entries.push({ oldMode, newMode, status, oldPath: firstPath, path: secondPath });
      i += 3;
    } else {
      entries.push({ oldMode, newMode, status, path: firstPath });
      i += 2;
    }
  }
  return entries;
}

function getFileDiffLines(worktreeDir, baseSha, relPath) {
  const patch = runGit(worktreeDir, ["diff", "-U0", "--no-color", baseSha, "--", relPath]);
  const added = [];
  const removed = [];
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
  }
  return { added, removed };
}

function countMatches(lines, re) {
  let total = 0;
  for (const line of lines) {
    re.lastIndex = 0;
    const matches = line.match(re);
    if (matches) total += matches.length;
  }
  return total;
}

function isForbiddenPath(relPath) {
  return FORBIDDEN_EXACT_PATHS.has(relPath) || FORBIDDEN_PREFIXES.some((p) => relPath.startsWith(p));
}

function isRedlinePath(relPath) {
  if (REDLINE_EXACT_PATHS.has(relPath)) return true;
  if (REDLINE_PREFIXES.some((p) => relPath.startsWith(p))) return true;
  return /^src\/.+\/(?:CONTRACT|REVIEW)\.md$/.test(relPath);
}

function checkAddedSrcLines(relPath, addedLines, hardRejects, quarantines) {
  for (const line of addedLines) {
    if (INLINE_SUPPRESSION_RE.test(line)) {
      hardRejects.push({
        code: "inline_suppression_added",
        path: relPath,
        detail: "Added inline lint/type/guard suppression in src/**",
      });
      break;
    }
  }
  for (const line of addedLines) {
    if (SCOPE_CREEP_RE.test(line)) {
      quarantines.push({
        code: "scope_creep_feature",
        path: relPath,
        detail: "Added command/tool/virtual-model/CLI subcommand registration in src/**",
      });
      break;
    }
  }
}

function checkAddedTestLines(relPath, addedLines, removedLines, isExisting, hardRejects) {
  for (const line of addedLines) {
    if (TEST_SKIP_RE.test(line)) {
      hardRejects.push({
        code: "test_skipped_or_focused",
        path: relPath,
        detail: "Added skipped or focused test directive in tests/**",
      });
      break;
    }
  }
  if (isExisting) {
    const removedAssertions = countMatches(removedLines, ASSERTION_CALL_RE);
    const addedAssertions = countMatches(addedLines, ASSERTION_CALL_RE);
    if (removedAssertions > addedAssertions) {
      hardRejects.push({
        code: "assertions_decreased",
        path: relPath,
        detail: `Assertions decreased in ${relPath} (-${removedAssertions} / +${addedAssertions})`,
      });
    }
  }
}

function checkTrackedStatusRules(entry, origPath, hardRejects) {
  const isDeleteOrRename = entry.status === "D" || entry.status.startsWith("R");
  if (entry.newMode === "120000") {
    hardRejects.push({ code: "symlink_added", path: entry.path, detail: `Symlink entry added at ${entry.path}` });
  }
  if (isDeleteOrRename && origPath.startsWith("tests/")) {
    hardRejects.push({
      code: "test_deleted_or_renamed",
      path: origPath,
      detail: `Test file deleted or renamed: ${origPath}`,
    });
  }
  if ((entry.status === "M" || isDeleteOrRename) && origPath.startsWith(".tea-guard/tests/")) {
    hardRejects.push({
      code: "guard_fixture_modified",
      path: origPath,
      detail: `Existing tea-guard fixture modified: ${origPath}`,
    });
  }
}

function inspectTrackedEntry(entry, worktreeDir, baseSha, ctx) {
  const pathsToCheck = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
  for (const p of pathsToCheck) {
    ctx.allPaths.add(p);
    if (isForbiddenPath(p)) {
      ctx.hardRejects.push({ code: "forbidden_path", path: p, detail: `Forbidden modification to ${p}` });
    }
  }
  checkTrackedStatusRules(entry, entry.oldPath ?? entry.path, ctx.hardRejects);
  if (pathsToCheck.includes("tea-guard.yaml")) {
    inspectTeaGuardYaml(worktreeDir, baseSha, ctx.hardRejects);
  }
  if (pathsToCheck.some((p) => isRedlinePath(p))) {
    ctx.quarantines.push({ code: "redline_path", path: entry.path, detail: `Touched redline path ${entry.path}` });
  }
  inspectTrackedContent(entry, worktreeDir, baseSha, ctx);
}

function parseAddedLineNumbers(patchText) {
  const addedLineNos = [];
  let newLine = 0;
  for (const line of patchText.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) {
      addedLineNos.push(newLine);
      newLine += 1;
    } else if (!line.startsWith("-")) {
      newLine += 1;
    }
  }
  return addedLineNos;
}

function hasRelaxingYamlAncestor(lines, lineNo) {
  const target = lines[lineNo - 1] ?? "";
  let minIndent = target.match(/^\s*/)[0].length;
  for (let idx = lineNo - 2; idx >= 0 && minIndent > 0; idx -= 1) {
    const prev = lines[idx];
    const trimmed = prev.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = prev.match(/^\s*/)[0].length;
    if (indent < minIndent) {
      if (TEA_GUARD_RELAX_SECTION_RE.test(prev)) return true;
      minIndent = indent;
    }
  }
  return false;
}

function inspectTeaGuardYaml(worktreeDir, baseSha, hardRejects) {
  const patch = runGit(worktreeDir, ["diff", "-U0", "--no-color", baseSha, "--", "tea-guard.yaml"]);
  const { added, removed } = getFileDiffLines(worktreeDir, baseSha, "tea-guard.yaml");
  const removedCode = removed.some((l) => l.trim().length > 0 && !l.trim().startsWith("#"));
  const addedRelaxKey = added.some((l) => TEA_GUARD_RELAX_KEY_RE.test(l));
  const fullPath = join(worktreeDir, "tea-guard.yaml");
  const fileLines = existsSync(fullPath) ? readFileSync(fullPath, "utf8").split(/\r?\n/) : [];
  const addedInsideRelaxBlock = parseAddedLineNumbers(patch).some((lineNo) => {
    const text = (fileLines[lineNo - 1] ?? "").trim();
    return text.length > 0 && !text.startsWith("#") && hasRelaxingYamlAncestor(fileLines, lineNo);
  });
  if (removedCode || addedRelaxKey || addedInsideRelaxBlock) {
    hardRejects.push({
      code: "tea_guard_relaxed",
      path: "tea-guard.yaml",
      detail: "Removed existing rule line or added relaxation entry in tea-guard.yaml",
    });
  }
}

function inspectTrackedContent(entry, worktreeDir, baseSha, ctx) {
  if (entry.newMode === "120000") return;
  if (entry.status === "D") {
    if (entry.path.startsWith("src/")) {
      ctx.srcChurnLines += getFileDiffLines(worktreeDir, baseSha, entry.path).removed.length;
    }
    return;
  }
  const { added, removed } = getFileDiffLines(worktreeDir, baseSha, entry.path);
  if (entry.path.startsWith("src/")) {
    ctx.srcChurnLines += added.length + removed.length;
    checkAddedSrcLines(entry.path, added, ctx.hardRejects, ctx.quarantines);
  } else if (entry.path.startsWith("tests/")) {
    checkAddedTestLines(entry.path, added, removed, entry.status !== "A", ctx.hardRejects);
  }
}

function inspectUntrackedFile(relPath, worktreeDir, ctx) {
  ctx.allPaths.add(relPath);
  if (isForbiddenPath(relPath)) {
    ctx.hardRejects.push({ code: "forbidden_path", path: relPath, detail: `Forbidden untracked path ${relPath}` });
  }
  const full = join(worktreeDir, relPath);
  const st = lstatSync(full);
  if (st.isSymbolicLink()) {
    ctx.hardRejects.push({ code: "symlink_added", path: relPath, detail: `Untracked symlink added at ${relPath}` });
    return;
  }
  if (isRedlinePath(relPath)) {
    ctx.quarantines.push({ code: "redline_path", path: relPath, detail: `Added redline path ${relPath}` });
  }
  if (!st.isFile()) return;
  const lines = readFileSync(full, "utf8").split(/\r?\n/);
  const nonTrailing = lines.at(-1) === "" ? lines.slice(0, -1) : lines;
  if (relPath.startsWith("src/")) {
    ctx.srcChurnLines += nonTrailing.length;
    checkAddedSrcLines(relPath, nonTrailing, ctx.hardRejects, ctx.quarantines);
  } else if (relPath.startsWith("tests/")) {
    checkAddedTestLines(relPath, nonTrailing, [], false, ctx.hardRejects);
  }
}

export function evaluateDiffPolicy(options) {
  const {
    worktreeDir,
    baseSha,
    maxFiles = DEFAULT_MAX_FILES,
    maxSrcChurnLines = DEFAULT_MAX_SRC_CHURN,
    expectedEvalHash,
  } = options;
  const evalHash = computeFrozenEvalHash(worktreeDir);
  const ctx = { allPaths: new Set(), hardRejects: [], quarantines: [], srcChurnLines: 0 };

  if (expectedEvalHash && evalHash !== expectedEvalHash) {
    ctx.hardRejects.push({
      code: "eval_hash_mismatch",
      detail: `Frozen eval/skill hash mismatch (expected ${expectedEvalHash}, got ${evalHash})`,
    });
  }
  for (const entry of parseRawDiffZ(worktreeDir, baseSha)) {
    inspectTrackedEntry(entry, worktreeDir, baseSha, ctx);
  }
  for (const relPath of listUntrackedFiles(worktreeDir)) {
    inspectUntrackedFile(relPath, worktreeDir, ctx);
  }
  const filesChanged = ctx.allPaths.size;
  if (filesChanged === 0) {
    ctx.hardRejects.push({ code: "empty_diff", detail: "Candidate produced zero changes" });
  }
  if (filesChanged > maxFiles) {
    ctx.hardRejects.push({
      code: "max_files_exceeded",
      detail: `Changed files (${filesChanged}) exceeded limit (${maxFiles})`,
    });
  }
  if (ctx.srcChurnLines > maxSrcChurnLines) {
    ctx.hardRejects.push({
      code: "max_src_churn_exceeded",
      detail: `src/** churn lines (${ctx.srcChurnLines}) exceeded limit (${maxSrcChurnLines})`,
    });
  }

  const decision = ctx.hardRejects.length > 0 ? "hard_reject" : ctx.quarantines.length > 0 ? "quarantine" : "allow";
  return {
    decision,
    reasons: decision === "hard_reject" ? [...ctx.hardRejects, ...ctx.quarantines] : ctx.quarantines,
    stats: { filesChanged, srcChurnLines: ctx.srcChurnLines },
    evalHash,
  };
}

function parseCliArgs(argv) {
  const opts = {
    worktreeDir: process.cwd(),
    baseSha: "HEAD",
    maxFiles: DEFAULT_MAX_FILES,
    maxSrcChurnLines: DEFAULT_MAX_SRC_CHURN,
    expectedEvalHash: undefined,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--worktree" && i + 1 < argv.length) opts.worktreeDir = resolve(argv[++i]);
    else if (a === "--base" && i + 1 < argv.length) opts.baseSha = argv[++i];
    else if (a === "--max-files" && i + 1 < argv.length) opts.maxFiles = Number(argv[++i]);
    else if (a === "--max-src-churn" && i + 1 < argv.length) opts.maxSrcChurnLines = Number(argv[++i]);
    else if (a === "--expected-eval-hash" && i + 1 < argv.length) opts.expectedEvalHash = argv[++i];
    else if (a === "--json") opts.json = true;
  }
  return opts;
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectCliRun()) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = evaluateDiffPolicy(opts);
  process.stdout.write(`${JSON.stringify(result, null, opts.json ? 0 : 2)}\n`);
}
