/**
 * Fast, read-only Git workspace snapshot captured at compaction boundaries
 * (zero LLM cost, strict 300ms timeout, scrubbed env, secret redaction before slicing)
 * so `## Active Work` reflects real disk state rather than stale chat memory.
 */

import { spawnSync } from "node:child_process";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

export const GIT_SNAPSHOT_TIMEOUT_MS = 300;
export const GIT_HEAD_TIMEOUT_MS = 150;
export const GIT_SNAPSHOT_MAX_BUFFER_BYTES = 64 * 1024;
export const MAX_GIT_STATUS_LINES = 20;
export const MAX_GIT_LINE_CHARS = 160;

const SHORT_SHA_RE = /^[0-9a-f]{4,40}$/i;

export interface WorkspaceGitSnapshot {
  readonly branch: string;
  readonly headSha?: string;
  readonly dirtyLines: readonly string[];
  readonly totalDirtyCount: number;
}

function sanitizeGitInline(raw: string, maxChars: number): string {
  const cleaned = sanitizeTerminalInlineText(raw).replace(/`/g, "").replace(/\s+/gu, " ").trim();
  const cps = Array.from(cleaned);
  return cps.length > maxChars ? `${cps.slice(0, maxChars - 1).join("")}…` : cleaned;
}

function parseBranchHeader(headerLine: string): { branch: string; detached: boolean; unborn: boolean } {
  const raw = headerLine.replace(/^##\s+/, "").trim();
  const unbornMatch = /^(?:No commits yet on|Initial commit on)\s+(.+)$/i.exec(raw);
  if (unbornMatch?.[1]) {
    return { branch: sanitizeGitInline(unbornMatch[1], 80) || "unborn", detached: false, unborn: true };
  }
  if (/^HEAD\s+\(no branch\)/i.test(raw)) {
    return { branch: "detached", detached: true, unborn: false };
  }
  const withoutTracking = raw.split("...")[0] ?? raw;
  return {
    branch: sanitizeGitInline(withoutTracking, 80) || "unknown",
    detached: false,
    unborn: false,
  };
}

function readShortHeadSha(cwd: string, readOnlyGitEnv: NodeJS.ProcessEnv): string | undefined {
  const res = spawnSync("git", ["--no-optional-locks", "rev-parse", "--short", "HEAD"], {
    cwd,
    shell: false,
    encoding: "utf8",
    timeout: GIT_HEAD_TIMEOUT_MS,
    maxBuffer: 4_096,
    env: readOnlyGitEnv,
    windowsHide: true,
  });
  if (res.error || res.status !== 0 || typeof res.stdout !== "string") return undefined;
  const sha = res.stdout.trim();
  return SHORT_SHA_RE.test(sha) ? sha : undefined;
}

/**
 * Captures current branch, short HEAD SHA, and up to `MAX_GIT_STATUS_LINES` dirty
 * working-tree entries via strictly read-only `git --no-optional-locks status --porcelain=v1 -b`
 * (`GIT_OPTIONAL_LOCKS=0` prevents `.git/index.lock` contention or stale locks on timeout).
 * Returns `undefined` cleanly outside git repos or on error/timeout.
 */
export function captureWorkspaceGitSnapshot(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): WorkspaceGitSnapshot | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  const readOnlyGitEnv: NodeJS.ProcessEnv = { ...scrubSubprocessEnv(env), GIT_OPTIONAL_LOCKS: "0" };
  const statusRes = spawnSync(
    "git",
    ["--no-optional-locks", "status", "--porcelain=v1", "-b", "--untracked-files=normal"],
    {
      cwd,
      shell: false,
      encoding: "utf8",
      timeout: GIT_SNAPSHOT_TIMEOUT_MS,
      maxBuffer: GIT_SNAPSHOT_MAX_BUFFER_BYTES,
      env: readOnlyGitEnv,
      windowsHide: true,
    },
  );
  if (statusRes.error || statusRes.status !== 0 || typeof statusRes.stdout !== "string") {
    return undefined;
  }

  // Redact full multi-line stdout BEFORE splitting or truncating (REVIEW.md #10).
  const redactedStdout = redactHighConfidenceSecrets(statusRes.stdout).text;
  const lines = redactedStdout.split(/\r?\n/u).filter((l) => l.length > 0);
  if (lines.length === 0 || !lines[0]!.startsWith("## ")) return undefined;

  const parsedHeader = parseBranchHeader(lines[0]!);
  const headSha = parsedHeader.unborn ? undefined : readShortHeadSha(cwd, readOnlyGitEnv);
  const branch = parsedHeader.detached && headSha ? `detached@${headSha}` : parsedHeader.branch;

  const rawDirty = lines.slice(1);
  const dirtyLines: string[] = [];
  for (const rawLine of rawDirty) {
    if (dirtyLines.length >= MAX_GIT_STATUS_LINES) break;
    const safeLine = sanitizeGitInline(rawLine, MAX_GIT_LINE_CHARS);
    if (safeLine) dirtyLines.push(safeLine);
  }

  return {
    branch,
    ...(headSha ? { headSha } : {}),
    dirtyLines,
    totalDirtyCount: rawDirty.length,
  };
}

/**
 * Formats a `WorkspaceGitSnapshot` into concise anchor lines inside `## Active Work`.
 */
export function formatWorkspaceGitAnchorLines(snapshot: WorkspaceGitSnapshot): string[] {
  const shaPart = snapshot.headSha && !snapshot.branch.includes(snapshot.headSha)
    ? ` (\`${snapshot.headSha}\`)`
    : "";
  if (snapshot.totalDirtyCount === 0) {
    return [`- **Workspace git:** branch \`${snapshot.branch}\`${shaPart}, clean`];
  }
  const lines = [
    `- **Workspace git:** branch \`${snapshot.branch}\`${shaPart}, ${snapshot.totalDirtyCount} modified/untracked:`,
  ];
  for (const entry of snapshot.dirtyLines) {
    lines.push(`  - \`${entry}\``);
  }
  const omitted = snapshot.totalDirtyCount - snapshot.dirtyLines.length;
  if (omitted > 0) {
    lines.push(`  - ... (+${omitted} more)`);
  }
  return lines;
}
