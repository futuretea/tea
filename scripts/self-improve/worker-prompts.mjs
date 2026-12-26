/**
 * Pure prompt builders, strict fail-closed JSON verdict parsers, TUI path detection,
 * and human-readable Markdown report formatters for @futuretea/tea self-improvement.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactAndTruncate } from "./redact.mjs";

export const READONLY_REVIEWER_TOOLS = "read,grep,find,ls";

export const READONLY_REVIEWER_EXCLUDED_TOOLS = [
  "bash",
  "powershell",
  "edit",
  "write",
  "codemode",
  "tool_search",
  "mcp__*",
  "subagent",
  "parallel_readonly_subagents",
  "ask_user",
  "html_view",
  "background_task",
  "plan_submit",
  "advisor",
  "todo_write",
  "read_referenced_session",
  "web_search",
  "web_fetch",
].join(",");

const TUI_EXACT_PATHS = new Set([
  "src/extensions/compact-tools-ext.ts",
  "src/extensions/prompt-editor-ext.ts",
  "src/extensions/tui-footer-ext.ts",
  "src/extensions/working-status-ext.ts",
  "src/extensions/plan/plan-panel-host.ts",
]);

export function isTuiPath(relPath) {
  if (TUI_EXACT_PATHS.has(relPath)) return true;
  if (relPath.startsWith("src/extensions/tui/") || relPath.startsWith("src/core/tui/")) return true;
  return /^src\/extensions\/btw\/overlay.*\.ts$/.test(relPath);
}

function readExcerpt(filePath, maxChars = 6000, denylist = []) {
  if (!existsSync(filePath)) return "";
  try {
    return redactAndTruncate(readFileSync(filePath, "utf8"), maxChars, denylist).text;
  } catch (err) {
    void err;
    return "";
  }
}

export function buildDiscoveryPrompt({ repoRoot, evalSummary, teaGuardWarns, tuiFramesText, cooledFingerprints, denylist = [] }) {
  const tuiReview = readExcerpt(join(repoRoot, "src/extensions/tui/REVIEW.md"), 3500, denylist);
  const framesBlock = tuiFramesText
    ? `\n## Rendered TUI Screen Frames (Sanitized)\n${redactAndTruncate(tuiFramesText, 8000, denylist).text}\n`
    : "";
  const warnsBlock =
    teaGuardWarns.length > 0
      ? `\n## Active tea-guard Warnings\n${teaGuardWarns.slice(0, 12).map((w) => `- ${w.rule_id} ${w.file}:${w.line} — ${redactAndTruncate(String(w.message ?? ""), 240, denylist).text}`).join("\n")}\n`
      : "";
  return [
    "ROLE:DISCOVERY (read-only)",
    "Inspect the repository, evaluation telemetry, tea-guard warnings, and live TUI frames to identify concrete, evidence-backed improvements.",
    "Rules:",
    "- Focus ONLY on bugs, TUI layout/alignment/focus/wrapping defects, protocol/oracle gaps, cache/token waste, or architectural debt (oversized files).",
    "- NEVER suggest editing scripts/**, .agents/**, .gitignore, or weakening tests/tea-guard.yaml.",
    '- If an idea requires a brand-new slash command, tool, or config option, set kind="proposal" (do NOT suggest coding it).',
    `- Skip these already-cooled fingerprints: ${JSON.stringify([...cooledFingerprints])}`,
    evalSummary ? `\n## Latest Eval Summary\n${redactAndTruncate(evalSummary, 4000, denylist).text}\n` : "",
    warnsBlock,
    framesBlock,
    tuiReview ? `\n## TUI Review Pitfalls\n${tuiReview}\n` : "",
    'Respond with ONLY raw JSON: {"candidates":[{"fingerprint":"<stable-id>","kind":"fix"|"debt"|"proposal","title":"<short>","detail":"<concrete evidence & root cause>","targetPaths":["src/..."]}]}',
  ].join("\n");
}

export function buildWorkerPrompt({ candidate, worktreeDir, priorFailureFeedback, denylist = [] }) {
  const feedback = priorFailureFeedback
    ? `\n## Prior Attempt Failure (fix root cause)\n${redactAndTruncate(priorFailureFeedback, 4000, denylist).text}\n`
    : "";
  return [
    "ROLE:WORKER",
    `Work ONLY inside ${worktreeDir}. Do NOT run git commit, git push, git checkout, or modify scripts/**, .agents/**, .gitignore, or loosen tests/tea-guard.yaml.`,
    "Requirements:",
    "- Fix the targeted root cause cleanly with minimal scope (<= 12 files, <= 600 src churn lines).",
    "- Add or strengthen deterministic regression tests under tests/** covering the fix.",
    "- Do NOT add inline suppressions (@ts-ignore, tea-guard-ignore, oxlint-disable) or .skip/.only.",
    "- Do NOT invent new slash commands, tools, or CLI subcommands.",
    `\n## Target Candidate\n- Fingerprint: ${redactAndTruncate(String(candidate.fingerprint ?? ""), 160, denylist).text}\n- Kind: ${candidate.kind}\n- Title: ${redactAndTruncate(String(candidate.title ?? ""), 240, denylist).text}\n- Detail: ${redactAndTruncate(String(candidate.detail ?? ""), 2000, denylist).text}\n- Target Paths: ${(candidate.targetPaths ?? []).join(", ") || "determine from repo"}`,
    feedback,
    "When finished, reply concisely summarizing the root cause, files changed, and tests added.",
  ].join("\n");
}

export function buildReviewerPrompt({ repoRoot, diffText, changedPaths, diffHash, tierSummary, includeTuiReview, denylist = [] }) {
  const rootReview = readExcerpt(join(repoRoot, "REVIEW.md"), 4500, denylist);
  const tuiReview = includeTuiReview ? readExcerpt(join(repoRoot, "src/extensions/tui/REVIEW.md"), 3500, denylist) : "";
  return [
    "ROLE:REVIEWER (independent read-only, findings-only, no edits, no secondary reviewers)",
    `DIFF_HASH:${diffHash}`,
    "Review the candidate diff strictly against repository REVIEW.md criteria, security/isolation invariants, and test quality.",
    "Set redlineDrift=true if the diff subtly weakens security boundaries, Layer 4 config rules, public API contracts, or introduces unapproved commands/tools.",
    `\n## Changed Paths\n${changedPaths.map((p) => `- ${p}`).join("\n")}`,
    `\n## Automated Gate Summary\n${redactAndTruncate(tierSummary, 3000, denylist).text}`,
    `\n## Candidate Diff\n${redactAndTruncate(diffText, 14_000, denylist).text}`,
    rootReview ? `\n## Root REVIEW.md\n${rootReview}\n` : "",
    tuiReview ? `\n## TUI REVIEW.md\n${tuiReview}\n` : "",
    `Respond with ONLY raw JSON matching: {"verdict":"pass"|"fail","diffHash":"${diffHash}","redlineDrift":false,"findings":[{"severity":"P0"|"P1"|"P2","location":"path:line","rule":"rule","summary":"..."}]}`,
  ].join("\n");
}

function extractFirstJsonObject(rawText) {
  const trimmed = String(rawText ?? "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Response did not contain a JSON object");
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

export function parseDiscoveryOutput(rawText) {
  const parsed = extractFirstJsonObject(rawText);
  if (!parsed || !Array.isArray(parsed.candidates)) {
    throw new Error("Discovery JSON missing candidates[] array");
  }
  const validKinds = new Set(["fix", "debt", "proposal"]);
  const candidates = [];
  for (const item of parsed.candidates) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.fingerprint !== "string" || !item.fingerprint.trim()) continue;
    if (!validKinds.has(item.kind)) continue;
    if (typeof item.title !== "string" || !item.title.trim()) continue;
    candidates.push({
      fingerprint: item.fingerprint.trim(),
      kind: item.kind,
      title: item.title.trim(),
      detail: typeof item.detail === "string" ? item.detail.trim() : "",
      targetPaths: Array.isArray(item.targetPaths) ? item.targetPaths.filter((p) => typeof p === "string") : [],
    });
  }
  return { candidates };
}

const VALID_FINDING_SEVERITIES = new Set(["P0", "P1", "P2"]);

function validateReviewerFindings(findings) {
  if (!Array.isArray(findings)) throw new Error("Reviewer JSON missing findings[] array");
  for (const f of findings) {
    if (!f || !VALID_FINDING_SEVERITIES.has(f.severity) || typeof f.summary !== "string") {
      throw new Error(`Malformed reviewer finding entry: ${JSON.stringify(f)}`);
    }
  }
}

export function parseReviewerVerdict(rawText, expectedDiffHash) {
  const parsed = extractFirstJsonObject(rawText);
  if (!parsed || (parsed.verdict !== "pass" && parsed.verdict !== "fail")) {
    throw new Error(`Invalid reviewer verdict: ${JSON.stringify(parsed?.verdict)}`);
  }
  if (typeof parsed.redlineDrift !== "boolean") {
    throw new Error("Reviewer JSON missing boolean redlineDrift");
  }
  validateReviewerFindings(parsed.findings);
  if (expectedDiffHash && parsed.diffHash !== expectedDiffHash) {
    throw new Error(`Reviewer diffHash mismatch (expected ${expectedDiffHash}, got ${parsed.diffHash ?? "missing"})`);
  }
  const hasBlocking = parsed.findings.some((f) => f.severity === "P0" || f.severity === "P1");
  return {
    verdict: hasBlocking ? "fail" : parsed.verdict,
    diffHash: parsed.diffHash ?? expectedDiffHash ?? "",
    redlineDrift: parsed.redlineDrift,
    findings: parsed.findings,
  };
}

export function sanitizeReviewerVerdict(verdict, denylist = []) {
  return {
    verdict: verdict.verdict,
    diffHash: verdict.diffHash,
    redlineDrift: verdict.redlineDrift,
    findings: (verdict.findings ?? []).slice(0, 50).map((f) => ({
      severity: f.severity,
      location: redactAndTruncate(String(f.location ?? ""), 240, denylist).text,
      rule: redactAndTruncate(String(f.rule ?? ""), 160, denylist).text,
      summary: redactAndTruncate(String(f.summary ?? ""), 600, denylist).text,
    })),
  };
}

export function renderSummaryMarkdown({ runState, rounds, status, denylist = [] }) {
  const promoted = rounds.filter((r) => r.outcome === "promoted");
  const quarantined = rounds.filter((r) => r.outcome === "quarantined");
  const rows = rounds.map((r) => {
    const fp = redactAndTruncate(String(r.fingerprint ?? ""), 120, denylist).text;
    const sum = redactAndTruncate(String(r.summary ?? ""), 240, denylist).text;
    return `| ${r.round} | \`${fp}\` | ${r.outcome} | ${r.commitSha?.slice(0, 7) ?? r.quarantineBranch ?? "-"} | ${sum} |`;
  });
  return [
    `# Self-Improve Run Summary (\`${runState.runId}\`)`,
    "",
    `- **Status**: \`${status}\``,
    `- **Mode**: \`${runState.mode}\``,
    `- **Evolution Branch**: \`${runState.evolutionBranch}\``,
    `- **Base Commit**: \`${runState.baseSha}\` -> **Tip**: \`${runState.evoHeadSha}\``,
    `- **Promoted**: ${promoted.length} | **Quarantined**: ${quarantined.length} | **Total Rounds**: ${rounds.length}`,
    "",
    "## Rounds",
    "",
    "| Round | Fingerprint | Outcome | Ref | Summary |",
    "| --- | --- | --- | --- | --- |",
    ...(rows.length > 0 ? rows : ["| - | - | - | - | No rounds executed |"]),
    "",
    "## Human Review Commands",
    "",
    "```bash",
    `git log --oneline ${runState.baseSha.slice(0, 7)}..${runState.evolutionBranch}`,
    `git diff ${runState.baseSha.slice(0, 7)}..${runState.evolutionBranch}`,
    `# Merge if satisfied: git merge --ff-only ${runState.evolutionBranch}`,
    "```",
    "",
  ].join("\n");
}
