#!/usr/bin/env node
/**
 * Pre-commit anti-leak guard for open-source repository hygiene.
 * Checks staged files (or --files <p...>) against high-confidence secret
 * patterns and optional local .tea-local-denylist entries (never committed).
 * Output is strictly redacted: raw secret values are never echoed.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_GIT_BUFFER_BYTES = 50 * 1024 * 1024;

const HIGH_CONFIDENCE_SECRET_RULES = [
  { id: "secret/pem-private-key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: "secret/aws-access-key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: "secret/github-token", regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/ },
  { id: "secret/openai-anthropic-key", regex: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})\b/ },
  { id: "secret/slack-token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
];

function parseCliArgs(argv) {
  let cwd = process.cwd();
  let explicitFiles = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--cwd" && i + 1 < argv.length) {
      cwd = resolve(argv[++i]);
    } else if (arg === "--files") {
      explicitFiles = argv.slice(i + 1);
      break;
    }
  }
  return { cwd, explicitFiles };
}

function listStagedFiles(cwd) {
  const out = execFileSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
    { cwd, encoding: "utf8", maxBuffer: MAX_GIT_BUFFER_BYTES },
  );
  return out.split("\0").filter(Boolean);
}

function readStagedContent(cwd, relPath) {
  return execFileSync("git", ["show", `:${relPath}`], {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_GIT_BUFFER_BYTES,
  });
}

function loadLocalDenylist(cwd) {
  const denylistPath = resolve(cwd, ".tea-local-denylist");
  if (!existsSync(denylistPath)) return [];
  const raw = readFileSync(denylistPath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function scanContent(filePath, content, denylistTerms) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    for (const rule of HIGH_CONFIDENCE_SECRET_RULES) {
      if (rule.regex.test(line)) {
        findings.push({ file: filePath, line: lineNo, rule: rule.id });
      }
    }
    const lower = line.toLowerCase();
    for (let termIdx = 0; termIdx < denylistTerms.length; termIdx += 1) {
      const term = denylistTerms[termIdx];
      if (lower.includes(term.toLowerCase())) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: `denylist/local-term-#${termIdx + 1}`,
        });
      }
    }
  }
  return findings;
}

export function runLeakGuard(argv = process.argv.slice(2)) {
  const { cwd, explicitFiles } = parseCliArgs(argv);
  const denylistTerms = loadLocalDenylist(cwd);
  const files = explicitFiles ?? listStagedFiles(cwd);
  const findings = [];

  for (const relPath of files) {
    let content;
    try {
      content = explicitFiles
        ? readFileSync(resolve(cwd, relPath), "utf8")
        : readStagedContent(cwd, relPath);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if (explicitFiles && (code === "ENOENT" || code === "EISDIR")) continue;
      throw new Error(`Failed to read "${relPath}" for leak scanning: ${err instanceof Error ? err.message : String(err)}`);
    }
    findings.push(...scanContent(relPath, content, denylistTerms));
  }

  return { filesScanned: files.length, denylistCount: denylistTerms.length, findings };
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
  try {
    const result = runLeakGuard();
    if (result.findings.length > 0) {
      console.error(`[tea-leak-guard] Blocked commit: ${result.findings.length} violation(s) detected (values redacted):`);
      for (const item of result.findings) {
        console.error(`  - ${item.file}:${item.line} [${item.rule}]`);
      }
      process.exit(1);
    }
    if (result.denylistCount === 0) {
      console.log("[tea-leak-guard] Clean (tip: add optional local .tea-local-denylist to block private terms).");
    } else {
      console.log(`[tea-leak-guard] Clean (${result.filesScanned} file(s), ${result.denylistCount} local denylist term(s)).`);
    }
    process.exit(0);
  } catch (err) {
    console.error(`[tea-leak-guard] Execution error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
