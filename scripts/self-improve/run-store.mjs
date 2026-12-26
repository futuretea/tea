/**
 * Run state, append-only ledger, receipt, frame, and proposal/pending-review persistence
 * under git-ignored .project/self-improve/ for @futuretea/tea.
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertProjectIgnored } from "./git-workspace.mjs";
import { loadLocalDenylist, redactAndTruncate } from "./redact.mjs";

export function runDirFor(repoRoot, runId) {
  return join(repoRoot, ".project", "self-improve", "runs", runId);
}

export function readRunState(repoRoot, runId) {
  const p = join(runDirFor(repoRoot, runId), "run.json");
  if (!existsSync(p)) throw new Error(`Run state not found for runId="${runId}"`);
  return JSON.parse(readFileSync(p, "utf8"));
}

export function writeRunState(repoRoot, state) {
  const dir = runDirFor(repoRoot, state.runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function appendRoundRecord(repoRoot, runId, record) {
  const dir = runDirFor(repoRoot, runId);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "rounds.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
}

export function readRoundRecords(repoRoot, runId) {
  const p = join(runDirFor(repoRoot, runId), "rounds.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

export function readBaselineTuiFramesText(runDir) {
  const framesDir = join(runDir, "frames");
  if (!existsSync(framesDir)) return "";
  const chunks = [];
  for (const id of ["S-TUI-01", "S-TUI-LIVE-01"]) {
    const p = join(framesDir, `${id}.txt`);
    if (existsSync(p)) chunks.push(readFileSync(p, "utf8"));
  }
  return chunks.join("\n\n");
}

export function receiptPathFor(repoRoot, runId, round) {
  return join(runDirFor(repoRoot, runId), "receipts", `r${round}.json`);
}

export function roundOutputDirFor(repoRoot, runId, round) {
  return join(runDirFor(repoRoot, runId), "rounds", `r${round}`);
}

export function clearReceipt(repoRoot, runId, round) {
  const p = receiptPathFor(repoRoot, runId, round);
  if (existsSync(p)) rmSync(p, { force: true });
}

export function promoteRoundFrames(root, runId, round) {
  const srcFrames = join(roundOutputDirFor(root, runId, round), "frames");
  if (!existsSync(srcFrames)) return;
  const dstFrames = join(runDirFor(root, runId), "frames");
  mkdirSync(dstFrames, { recursive: true });
  for (const fname of readdirSync(srcFrames).filter((f) => f.endsWith(".txt"))) {
    copyFileSync(join(srcFrames, fname), join(dstFrames, fname));
  }
}

export function appendPendingReview(repoRoot, entry) {
  const p = join(repoRoot, ".project", "self-improve", "pending-review.md");
  mkdirSync(join(repoRoot, ".project", "self-improve"), { recursive: true });
  if (!existsSync(p)) writeFileSync(p, "# Self-Improve Pending Redline Reviews\n\n", "utf8");
  const line = `- **${entry.quarantineBranch}** (run \`${entry.runId}\` r${entry.round}, \`${entry.fingerprint}\`): ${entry.summary}\n  - Reasons: ${entry.reasons}\n  - Review: \`git show ${entry.quarantineBranch}\` | Apply: \`git cherry-pick ${entry.quarantineBranch}\`\n`;
  appendFileSync(p, line, "utf8");
}

export function recordProposal({ repoRoot, fingerprint, title, detail }) {
  const root = resolve(repoRoot ?? process.cwd());
  assertProjectIgnored(root);
  const denylist = loadLocalDenylist(root);
  const cleanFingerprint = redactAndTruncate(String(fingerprint ?? ""), 160, denylist).text;
  const cleanTitle = redactAndTruncate(String(title ?? ""), 200, denylist).text;
  const cleanDetail = redactAndTruncate(String(detail ?? ""), 1200, denylist).text;
  const p = join(root, ".project", "self-improve", "proposals.md");
  mkdirSync(join(root, ".project", "self-improve"), { recursive: true });
  const existing = existsSync(p) ? readFileSync(p, "utf8") : "# Self-Improve Feature Proposals\n\n";
  if (existing.includes(`\`${cleanFingerprint}\``)) return { recorded: false, duplicate: true, path: p };
  if (!existsSync(p)) writeFileSync(p, existing, "utf8");
  appendFileSync(p, `- **${cleanTitle}** (\`${cleanFingerprint}\`): ${cleanDetail}\n`, "utf8");
  return { recorded: true, duplicate: false, path: p };
}
