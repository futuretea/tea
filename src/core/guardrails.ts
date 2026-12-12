import type { GuardrailsConfig } from "./config-layers.js";
import {
  extractGitSubcommand,
  extractNestedShellCommand,
  extractRedirectionTargets,
  findProtectedPathHitForFile,
  findProtectedPathHitInCommand,
  formatProtectedPathBlockReason,
  GIT_GLOBAL_VALUE_FLAGS,
  isProtectedSegmentWriter,
  matchesProtectedPath,
  parseCommandHead,
  splitShellSegments,
  tokenizeSegment,
} from "./protected-paths.js";

export { matchesProtectedPath };

export interface GuardrailState {
  readonlyModeEnabled: boolean;
  gitWriteAuthorizedOnce: boolean;
}

export interface ToolCallGuardInput {
  toolName: string;
  input: Record<string, unknown>;
  cwd?: string;
}

export type GuardrailDecision =
  | { action: "allow"; gitWriteMatched?: boolean; gitCommitMatched?: boolean }
  | { action: "block"; ruleId: string; reason: string };

export interface GitWriteDetection {
  isGitWrite: boolean;
  isGitCommit: boolean;
  subcommand?: string;
}

const SECRET_RULES: ReadonlyArray<{ id: string; regex: RegExp }> = [
  { id: "secret/pem-private-key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: "secret/aws-access-key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: "secret/github-token", regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/ },
  { id: "secret/openai-anthropic-key", regex: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})\b/ },
  { id: "secret/slack-token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
];

const GIT_WRITE_SUBCOMMANDS = new Set([
  "commit",
  "push",
  "tag",
  "rebase",
  "filter-repo",
  "filter-branch",
  "am",
  "cherry-pick",
  "merge",
]);

const READONLY_DIRECT_MUTATOR_BINS = new Set([
  "mkdir",
  "rmdir",
  "touch",
  "chmod",
  "chown",
  "chgrp",
  "new-item",
]);

const GIT_READONLY_MUTATING_SUBCOMMANDS = new Set([
  "commit",
  "push",
  "tag",
  "rebase",
  "reset",
  "checkout",
  "switch",
  "clean",
  "apply",
  "am",
  "cherry-pick",
  "merge",
  "revert",
  "add",
  "rm",
  "mv",
  "restore",
]);

const PKG_MANAGER_BINS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_MUTATING_SUBCOMMANDS = new Set(["install", "i", "add", "remove", "rm", "uninstall", "update", "up", "ci", "publish"]);
const GIT_BRANCH_MUTATE_FLAGS = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy"]);
const GIT_CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin"]);

function isGitReadonlyMutating(args: string[]): boolean {
  const parsed = extractGitSubcommand(args);
  if (!parsed) return false;
  const { subcommand, rest } = parsed;
  if (GIT_READONLY_MUTATING_SUBCOMMANDS.has(subcommand)) return true;
  if (subcommand === "stash") {
    const stashOp = rest.find((a) => !a.startsWith("-"));
    return stashOp !== "list" && stashOp !== "show";
  }
  if (subcommand === "branch") {
    return rest.some((a) => GIT_BRANCH_MUTATE_FLAGS.has(a));
  }
  if (subcommand === "config") {
    return !rest.some((a) => GIT_CONFIG_READ_FLAGS.has(a));
  }
  return false;
}

function isCommandHeadMutating(head: { bin: string; args: string[] }): boolean {
  if (isProtectedSegmentWriter(head) || READONLY_DIRECT_MUTATOR_BINS.has(head.bin)) return true;
  if (head.bin === "git") return isGitReadonlyMutating(head.args);
  if (head.bin === "find") return head.args.includes("-delete");
  if (PKG_MANAGER_BINS.has(head.bin)) {
    const sub = head.args.find((a) => !a.startsWith("-"));
    return Boolean(sub && PKG_MUTATING_SUBCOMMANDS.has(sub));
  }
  return false;
}

export function isShellMutatingCommand(command: string, depth = 0): boolean {
  // Fail-closed if nested shell depth exceeds bound.
  if (depth > 3) return true;
  for (const segment of splitShellSegments(command)) {
    if (extractRedirectionTargets(segment).some((target) => target !== "/dev/null")) {
      return true;
    }
    const head = parseCommandHead(segment);
    if (!head) continue;
    const nested = extractNestedShellCommand(head.bin, head.args);
    if (nested) {
      if (isShellMutatingCommand(nested, depth + 1)) return true;
      continue;
    }
    if (isCommandHeadMutating(head)) return true;
  }
  return false;
}

export function detectGitWriteSubcommand(command: string): GitWriteDetection {
  let isGitWrite = false;
  let isGitCommit = false;
  let subcommand: string | undefined;

  for (const segment of splitShellSegments(command)) {
    const tokens = tokenizeSegment(segment);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? "")) {
      idx += 1;
    }
    if (tokens[idx] === "env" || tokens[idx] === "command") {
      idx += 1;
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? "")) {
        idx += 1;
      }
    }
    const bin = tokens[idx];
    if (bin !== "git" && !bin?.endsWith("/git")) continue;

    idx += 1;
    while (idx < tokens.length) {
      const tok = tokens[idx] ?? "";
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      const sub = tok;
      if (GIT_WRITE_SUBCOMMANDS.has(sub)) {
        isGitWrite = true;
        if (sub === "commit") {
          isGitCommit = true;
          subcommand = "commit";
        } else if (!subcommand) {
          subcommand = sub;
        }
      } else if (sub === "reset" && tokens.slice(idx + 1).some((arg) => arg === "--hard" || arg === "--merge")) {
        isGitWrite = true;
        if (!subcommand) subcommand = "reset --hard";
      }
      break;
    }
  }
  return { isGitWrite, isGitCommit, subcommand };
}

export function scanHighConfidenceSecrets(text: string): string[] {
  const matched: string[] = [];
  for (const rule of SECRET_RULES) {
    if (rule.regex.test(text)) matched.push(rule.id);
  }
  return matched;
}

function formatSecretBlockReason(ruleIds: string[]): string {
  return `[guard-secret-drop] Blocked write containing high-confidence secret pattern(s): ${ruleIds.join(", ")} (plaintext redacted).`;
}

function collectEditNewTexts(rawEdits: unknown, out: string[]): void {
  let parsed: unknown = rawEdits;
  if (typeof rawEdits === "string") {
    try {
      parsed = JSON.parse(rawEdits);
    } catch {
      out.push(rawEdits);
      return;
    }
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  for (const entry of list) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const candidate = (entry as Record<string, unknown>).newText;
      if (typeof candidate === "string") out.push(candidate);
    }
  }
}

function extractWritableText(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "write") return typeof input.content === "string" ? input.content : "";
  if (toolName === "edit") {
    const parts: string[] = [];
    if (typeof input.newText === "string") parts.push(input.newText);
    if (input.edits !== undefined) collectEditNewTexts(input.edits, parts);
    return parts.join("\n");
  }
  return "";
}

export function evaluateToolCallGuardrail(
  call: ToolCallGuardInput,
  config: GuardrailsConfig,
  state: GuardrailState,
): GuardrailDecision {
  const { toolName, input, cwd } = call;
  const readonlyActive = state.readonlyModeEnabled || config.readonly;

  if (readonlyActive) {
    if (toolName === "write" || toolName === "edit") {
      return {
        action: "block",
        ruleId: "guard-readonly",
        reason: `[guard-readonly] Blocked "${toolName}" while read-only mode is enabled. Run /readonly off to allow edits.`,
      };
    }
    if (toolName === "bash" || toolName === "powershell") {
      const cmd = typeof input.command === "string" ? input.command : "";
      if (isShellMutatingCommand(cmd)) {
        return {
          action: "block",
          ruleId: "guard-readonly",
          reason: "[guard-readonly] Blocked mutating shell command while read-only mode is enabled. Run /readonly off to allow mutations.",
        };
      }
    }
  }

  const protectedPaths = config.protectedPaths ?? [];
  if (protectedPaths.length > 0) {
    if (toolName === "write" || toolName === "edit") {
      const targetPath =
        typeof input.path === "string"
          ? input.path
          : typeof input.file_path === "string"
            ? input.file_path
            : "";
      const hit = targetPath ? findProtectedPathHitForFile(targetPath, protectedPaths, cwd) : null;
      if (hit) {
        return {
          action: "block",
          ruleId: "guard-protected-paths",
          reason: formatProtectedPathBlockReason(hit),
        };
      }
    }
    if (toolName === "bash" || toolName === "powershell") {
      const cmd = typeof input.command === "string" ? input.command : "";
      const hit = findProtectedPathHitInCommand(cmd, protectedPaths, cwd);
      if (hit) {
        return {
          action: "block",
          ruleId: "guard-protected-paths",
          reason: formatProtectedPathBlockReason(hit),
        };
      }
    }
  }

  if (config.secretDrop && (toolName === "write" || toolName === "edit")) {
    const candidate = extractWritableText(toolName, input);
    const hits = scanHighConfidenceSecrets(candidate);
    if (hits.length > 0) {
      return {
        action: "block",
        ruleId: "guard-secret-drop",
        reason: formatSecretBlockReason(hits),
      };
    }
  }

  if (config.gitWriteAuth && (toolName === "bash" || toolName === "powershell")) {
    const cmd = typeof input.command === "string" ? input.command : "";
    const git = detectGitWriteSubcommand(cmd);
    if (git.isGitWrite) {
      if (!state.gitWriteAuthorizedOnce) {
        return {
          action: "block",
          ruleId: "guard-git-write-auth",
          reason: `[guard-git-write-auth] Blocked unauthorized "git ${git.subcommand ?? "write"}". Confirm interactively or run /git-allow --once.`,
        };
      }
      return { action: "allow", gitWriteMatched: true, gitCommitMatched: git.isGitCommit };
    }
  }

  return { action: "allow" };
}
