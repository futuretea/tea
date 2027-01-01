import type { GuardrailsConfig } from "./config-schema.js";
import { type PlanModeGuardState, createTempRedirMatcher, evaluatePlanModeGuard } from "./guard/plan-guard.js";
import { redactHighConfidenceSecrets, scanHighConfidenceSecrets } from "./guard/secret-redact.js";
import { type PrefixRuleMatchInfo, evaluatePrefixRulesGuardDecision } from "./guard/shell/prefix-rules.js";
import { hasAnsiCNulEscape, isBareGitRepoDir } from "./guard/shell/shell-safety.js";
import {
  extractLensRenameTargetFile,
  isLensCliMutatingHead,
  isLensCliReadonlyBlockedHead,
  isMutatingLensToolCall,
} from "./guard/shell/tea-lens-guard.js";
import { isMcpCliReadonlyBlockedHead } from "./guard/shell/tea-mcp-guard.js";
import { hasUnsafeShellChars } from "./guard/terminal-sanitize.js";
import {
  type McpReadonlyPromptMeta,
  type ToolGuardAnnotations,
  evaluateMcpReadonlyToolPolicy,
} from "./guard/tool-call/mcp-readonly-guard.js";
import { BATCH_EDIT_TOOL_NAME, evaluateBatchEditItems } from "./guard/tool-call/batch-edit.js";
import { evaluateWorkflowStateGuard } from "./guard/workflow-run-guard.js";
import {
  extractFindExecCommands,
  extractGitSubcommand,
  extractNestedShellCommand,
  extractRedirectionTargets,
  findProtectedPathHitForFile,
  findProtectedPathHitInCommand,
  formatProtectedPathBlockReason,
  isExplicitFileWriterHead,
  matchesProtectedPath,
  parseCommandHead,
  splitShellSegments,
} from "./protected-paths.js";

// Public compatibility facade re-exports for src/index.ts.
// Internal modules that only need secret redaction must import src/core/guard/secret-redact.ts.
export { matchesProtectedPath, redactHighConfidenceSecrets, scanHighConfidenceSecrets };

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
export const MAX_BASH_TIMEOUT_MS = 600_000;
const HARD_MAX_BASH_TIMEOUT_SEC = 2_147_483;

export type ReadonlySource = "session" | "config" | "subagent" | "btw-readonly";

export interface GuardrailState {
  readonlyModeEnabled: boolean;
  gitWriteAuthorizedOnce: boolean;
  activeWorkflowRunPaths?: readonly string[];
  planMode?: PlanModeGuardState;
  readonlySource?: ReadonlySource;
  teaHome?: string;
}

export interface ToolCallGuardInput {
  toolName: string;
  input: Record<string, unknown>;
  cwd?: string;
  policyBaseCwd?: string;
  toolAnnotations?: ToolGuardAnnotations;
}

export type GuardrailDecision =
  | { action: "allow"; gitWriteMatched?: boolean; gitCommitMatched?: boolean }
  | {
      action: "block";
      ruleId: string;
      reason: string;
      prefixRuleMatch?: PrefixRuleMatchInfo;
      mcpReadonlyPrompt?: McpReadonlyPromptMeta;
      gitWriteMatched?: boolean;
      gitCommitMatched?: boolean;
    };

export interface GitWriteDetection {
  isGitWrite: boolean;
  isGitCommit: boolean;
  subcommand?: string;
}

export interface ShellMutationCheckOptions {
  readonly isAllowedRedirTarget?: (target: string) => boolean;
}

const GIT_WRITE_SUBCOMMANDS = new Set([
  "commit", "push", "rebase", "filter-repo", "filter-branch", "am", "cherry-pick", "merge",
]);

const READONLY_DIRECT_MUTATOR_BINS = new Set([
  "mkdir", "rmdir", "touch", "chmod", "chown", "chgrp", "new-item",
]);

const GIT_READONLY_MUTATING_SUBCOMMANDS = new Set([
  "commit", "push", "pull", "rebase", "reset", "checkout", "switch", "clean",
  "apply", "am", "cherry-pick", "merge", "revert", "add", "rm", "mv", "restore",
  "clone", "init", "worktree", "update-ref", "gc", "prune", "notes", "submodule",
]);

const PKG_MANAGER_BINS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_MUTATING_SUBCOMMANDS = new Set(["install", "i", "add", "remove", "rm", "uninstall", "update", "up", "ci", "publish"]);
const GIT_BRANCH_MUTATE_FLAGS = new Set([
  "-d", "-D", "-m", "-M", "-c", "-C", "-f", "-u",
  "--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream", "--edit-description",
]);
const GIT_BRANCH_READONLY_FLAGS = new Set([
  "-a", "--all", "-r", "--remotes", "-l", "--list", "--show-current",
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
]);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--format", "--sort", "--color", "--column", "--abbrev",
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
]);
const GIT_TAG_WRITE_FLAGS = new Set([
  "-d", "--delete", "-a", "--annotate", "-s", "--sign", "-u", "--local-user",
  "-f", "--force", "-m", "--message", "-F", "--file", "--create-reflog",
]);
const GIT_TAG_READONLY_FLAGS = new Set([
  "-l", "--list", "-v", "--verify", "-n",
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
  "--format", "--sort", "--column", "--no-column", "-i", "--ignore-case",
]);
const GIT_TAG_VALUE_FLAGS = new Set([
  "-n", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort",
]);
const GIT_CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin"]);

function parsePositiveEnvMs(raw: string | undefined, fallbackMs: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallbackMs;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

export function normalizeBashTimeoutSeconds(input: Record<string, unknown>, maxSec: number): boolean {
  let changed = false;
  for (const msKey of ["timeout_ms", "timeoutMs"] as const) {
    if (!(msKey in input)) continue;
    const rawMs = input[msKey];
    const parsedMs = typeof rawMs === "number" ? rawMs : typeof rawMs === "string" && /^\d+(?:\.\d+)?$/.test(rawMs.trim()) ? Number(rawMs.trim()) : NaN;
    if (input.timeout === undefined && Number.isFinite(parsedMs) && parsedMs > 0) {
      input.timeout = Math.max(1, Math.ceil(parsedMs / 1000));
      changed = true;
    }
    delete input[msKey];
    changed = true;
  }
  // Guard against models passing milliseconds into Pi's seconds-based `timeout` field (e.g., 30000 or 120000).
  if (
    typeof input.timeout === "number" &&
    Number.isFinite(input.timeout) &&
    input.timeout > maxSec &&
    input.timeout >= 10_000 &&
    (input.timeout % 1_000 === 0 || input.timeout >= 30_000)
  ) {
    input.timeout = Math.max(1, Math.ceil(input.timeout / 1000));
    changed = true;
  }
  return changed;
}

export function applyDefaultBashTimeout(
  toolName: string,
  input: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!input || (toolName !== "bash" && toolName !== "powershell")) return;
  const defaultMs = parsePositiveEnvMs(env.BASH_DEFAULT_TIMEOUT_MS, DEFAULT_BASH_TIMEOUT_MS);
  const maxMs = Math.max(defaultMs, parsePositiveEnvMs(env.BASH_MAX_TIMEOUT_MS, MAX_BASH_TIMEOUT_MS));
  const defaultSec = Math.min(HARD_MAX_BASH_TIMEOUT_SEC, Math.max(1, Math.ceil(defaultMs / 1000)));
  const maxSec = Math.min(HARD_MAX_BASH_TIMEOUT_SEC, Math.max(defaultSec, Math.ceil(maxMs / 1000)));
  normalizeBashTimeoutSeconds(input, maxSec);
  if (input.timeout === undefined) {
    input.timeout = defaultSec;
  } else if (typeof input.timeout === "number" && Number.isFinite(input.timeout) && input.timeout > maxSec) {
    input.timeout = maxSec;
  }
}

function hasPositionalGitArg(rest: readonly string[], valueFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg === "--") return i + 1 < rest.length;
    if (valueFlags.has(arg)) { i += 1; continue; }
    if (arg.startsWith("-")) continue;
    return true;
  }
  return false;
}

function isGitTagMutating(rest: readonly string[]): boolean {
  let sawReadonlyFlag = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg === "--") break;
    if (GIT_TAG_WRITE_FLAGS.has(arg) || /^--(?:message|file|local-user|cleanup)=/.test(arg)) return true;
    if (/^-[A-Za-z]*[dasufmF]/.test(arg) && !arg.startsWith("--")) return true;
    if (GIT_TAG_READONLY_FLAGS.has(arg) || /^-(?:n\d+|l|v)/.test(arg) || /^--(?:list|verify|contains|no-contains|merged|no-merged|points-at|format|sort)=/.test(arg)) {
      sawReadonlyFlag = true;
    }
    if (GIT_TAG_VALUE_FLAGS.has(arg)) { i += 1; continue; }
  }
  if (sawReadonlyFlag) return false;
  return hasPositionalGitArg(rest, GIT_TAG_VALUE_FLAGS);
}

function isGitBranchMutating(rest: readonly string[]): boolean {
  let sawReadonlyFlag = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg === "--") break;
    if (GIT_BRANCH_MUTATE_FLAGS.has(arg) || arg.startsWith("--set-upstream-to=")) return true;
    if (GIT_BRANCH_READONLY_FLAGS.has(arg) || /^--(?:list|contains|no-contains|merged|no-merged|points-at)=/.test(arg)) {
      sawReadonlyFlag = true;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(arg)) { i += 1; continue; }
  }
  if (sawReadonlyFlag) return false;
  return hasPositionalGitArg(rest, GIT_BRANCH_VALUE_FLAGS);
}

function isGitReadonlyMutating(args: string[]): boolean {
  const parsed = extractGitSubcommand(args);
  if (!parsed) return false;
  const { subcommand, rest } = parsed;
  if (GIT_READONLY_MUTATING_SUBCOMMANDS.has(subcommand)) return true;
  if (subcommand === "tag") return isGitTagMutating(rest);
  if (subcommand === "stash") {
    const stashOp = rest.find((a) => !a.startsWith("-"));
    return stashOp !== "list" && stashOp !== "show";
  }
  if (subcommand === "branch") return isGitBranchMutating(rest);
  if (subcommand === "config") {
    return !rest.some((a) => GIT_CONFIG_READ_FLAGS.has(a));
  }
  if (subcommand === "remote") {
    const op = rest.find((a) => !a.startsWith("-"));
    return Boolean(op && op !== "show" && op !== "get-url");
  }
  return false;
}

function isCommandHeadMutating(head: { bin: string; args: string[] }): boolean {
  if (head.bin === "find") return head.args.includes("-delete");
  if (isExplicitFileWriterHead(head) || READONLY_DIRECT_MUTATOR_BINS.has(head.bin)) return true;
  if (isLensCliMutatingHead(head)) return true;
  if (head.bin === "git") return isGitReadonlyMutating(head.args);
  if (PKG_MANAGER_BINS.has(head.bin)) {
    const sub = head.args.find((a) => !a.startsWith("-"));
    return Boolean(sub && PKG_MUTATING_SUBCOMMANDS.has(sub));
  }
  return false;
}

function isShellSegmentMatching(
  segment: string,
  matchHead: (head: { bin: string; args: string[] }) => boolean,
  depth: number,
  options: ShellMutationCheckOptions | undefined,
): boolean {
  const allowRedir = options?.isAllowedRedirTarget ?? ((target: string) => target === "/dev/null");
  if (extractRedirectionTargets(segment).some((target) => !allowRedir(target))) return true;
  const head = parseCommandHead(segment);
  if (!head) return false;
  const nested = extractNestedShellCommand(head.bin, head.args);
  if (nested) {
    return hasMatchingShellSegment(nested, matchHead, depth + 1, options);
  }
  if (head.bin === "find" && extractFindExecCommands(head.args).some((cmd) => hasMatchingShellSegment(cmd, matchHead, depth + 1, options))) {
    return true;
  }
  return matchHead(head);
}

function hasMatchingShellSegment(
  command: string,
  matchHead: (head: { bin: string; args: string[] }) => boolean,
  depth = 0,
  options?: ShellMutationCheckOptions,
): boolean {
  // Fail-closed if nested shell depth exceeds bound.
  if (depth > 3) return true;
  return splitShellSegments(command).some((segment) => isShellSegmentMatching(segment, matchHead, depth, options));
}

export function isShellMutatingCommand(
  command: string,
  depth = 0,
  options?: ShellMutationCheckOptions,
): boolean {
  if (hasUnsafeShellChars(command) || hasAnsiCNulEscape(command)) return true;
  return hasMatchingShellSegment(command, isCommandHeadMutating, depth, options);
}

function isBareGitShellCommand(command: string, cwd: string | undefined): boolean {
  if (!isBareGitRepoDir(cwd)) return false;
  return hasMatchingShellSegment(command, (head) => head.bin === "git");
}

function classifyGitWriteArgs(args: string[]): { isGitCommit: boolean; subcommand: string } | null {
  const parsed = extractGitSubcommand(args);
  if (!parsed) return null;
  if (GIT_WRITE_SUBCOMMANDS.has(parsed.subcommand)) {
    return { isGitCommit: parsed.subcommand === "commit", subcommand: parsed.subcommand };
  }
  if (parsed.subcommand === "tag" && isGitTagMutating(parsed.rest)) {
    return { isGitCommit: false, subcommand: "tag" };
  }
  if (parsed.subcommand === "reset" && parsed.rest.some((arg) => arg === "--hard" || arg === "--merge")) {
    return { isGitCommit: false, subcommand: "reset --hard" };
  }
  return null;
}

function mergeGitWriteDetection(target: GitWriteDetection, incoming: GitWriteDetection): void {
  if (!incoming.isGitWrite) return;
  target.isGitWrite = true;
  if (incoming.isGitCommit) {
    target.isGitCommit = true;
    target.subcommand = incoming.subcommand ?? "commit";
  } else if (!target.subcommand) {
    target.subcommand = incoming.subcommand;
  }
}

export function detectGitWriteSubcommand(command: string, depth = 0): GitWriteDetection {
  if (hasUnsafeShellChars(command) || hasAnsiCNulEscape(command)) {
    return { isGitWrite: true, isGitCommit: true, subcommand: "unsafe-control-chars" };
  }
  if (depth > 3) {
    return { isGitWrite: true, isGitCommit: true, subcommand: "nested-depth-limit" };
  }
  const result: GitWriteDetection = { isGitWrite: false, isGitCommit: false };

  for (const segment of splitShellSegments(command)) {
    const head = parseCommandHead(segment);
    if (!head) continue;

    const nestedCmd = extractNestedShellCommand(head.bin, head.args);
    if (nestedCmd) {
      mergeGitWriteDetection(result, detectGitWriteSubcommand(nestedCmd, depth + 1));
      continue;
    }

    if (head.bin === "find") {
      for (const execCmd of extractFindExecCommands(head.args)) {
        mergeGitWriteDetection(result, detectGitWriteSubcommand(execCmd, depth + 1));
      }
      continue;
    }

    if (head.bin !== "git") continue;
    const writeMatch = classifyGitWriteArgs(head.args);
    if (!writeMatch) continue;
    mergeGitWriteDetection(result, {
      isGitWrite: true,
      isGitCommit: writeMatch.isGitCommit,
      subcommand: writeMatch.subcommand,
    });
  }
  return result;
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

function isFileWriteTool(toolName: string): boolean {
  return toolName === "write" || toolName === "edit";
}

function isShellTool(toolName: string): boolean {
  return toolName === "bash" || toolName === "powershell";
}

function readShellCommand(input: Record<string, unknown>): string {
  return typeof input.command === "string" ? input.command : "";
}

function readFileTargetPath(input: Record<string, unknown>): string {
  if (typeof input.path === "string") return input.path;
  return typeof input.file_path === "string" ? input.file_path : "";
}

function formatReadonlyReason(source: ReadonlySource, subject: string, action: "edits" | "mutations"): string {
  if (source === "subagent") {
    return `[guard-readonly] Blocked ${subject} in a read-only subagent. Delegate to a writable subagent or request edits in the parent session.`;
  }
  if (source === "btw-readonly") {
    return `[guard-readonly] Blocked ${subject} in a read-only /btw side session. Close /btw or start a writable session to allow ${action}.`;
  }
  if (source === "config") {
    return `[guard-readonly] Blocked ${subject} while read-only mode is enabled by configuration (guardrails.readonly). Update tea.config.json/tea.local.json to allow ${action}.`;
  }
  return `[guard-readonly] Blocked ${subject} while read-only mode is enabled. Run /readonly off to allow ${action}.`;
}

function isReadonlyBlockedShellCommand(
  cmd: string,
  cwd: string | undefined,
  allowRedir: (target: string) => boolean,
): boolean {
  return (
    isBareGitShellCommand(cmd, cwd) ||
    isShellMutatingCommand(cmd, 0, { isAllowedRedirTarget: allowRedir }) ||
    hasMatchingShellSegment(cmd, isMcpCliReadonlyBlockedHead, 0, { isAllowedRedirTarget: allowRedir }) ||
    hasMatchingShellSegment(cmd, isLensCliReadonlyBlockedHead, 0, { isAllowedRedirTarget: allowRedir })
  );
}

function evaluateReadonlyGuard(
  call: ToolCallGuardInput,
  readonlyActive: boolean,
  readonlySource: ReadonlySource,
  teaHome?: string,
): GuardrailDecision | null {
  if (!readonlyActive) return null;
  if (isFileWriteTool(call.toolName) || isMutatingLensToolCall(call.toolName, call.input)) {
    return { action: "block", ruleId: "guard-readonly", reason: formatReadonlyReason(readonlySource, `"${call.toolName}"`, "edits") };
  }
  if (isShellTool(call.toolName)) {
    const cmd = readShellCommand(call.input);
    const allowRedir = createTempRedirMatcher([call.cwd, call.policyBaseCwd, teaHome]);
    if (isReadonlyBlockedShellCommand(cmd, call.cwd, allowRedir)) {
      return { action: "block", ruleId: "guard-readonly", reason: formatReadonlyReason(readonlySource, "mutating shell command", "mutations") };
    }
  }
  const mcpDecision = evaluateMcpReadonlyToolPolicy({ toolName: call.toolName, annotations: call.toolAnnotations, mode: "readonly", readonlySource });
  if (mcpDecision) return mcpDecision;
  if (call.toolAnnotations?.readOnlyHint === false) {
    return { action: "block", ruleId: "guard-readonly", reason: formatReadonlyReason(readonlySource, `mutating tool "${call.toolName}"`, "mutations") };
  }
  return null;
}

function evaluateProtectedPathsGuard(
  call: ToolCallGuardInput,
  protectedPaths: NonNullable<GuardrailsConfig["protectedPaths"]>,
): GuardrailDecision | null {
  if (protectedPaths.length === 0) return null;
  if (isFileWriteTool(call.toolName) || isMutatingLensToolCall(call.toolName, call.input)) {
    const targetPath = isMutatingLensToolCall(call.toolName, call.input)
      ? extractLensRenameTargetFile(call.input)
      : readFileTargetPath(call.input);
    const hit = targetPath ? findProtectedPathHitForFile(targetPath, protectedPaths, call.cwd, call.policyBaseCwd) : null;
    if (hit) {
      return { action: "block", ruleId: "guard-protected-paths", reason: formatProtectedPathBlockReason(hit) };
    }
  }
  if (isShellTool(call.toolName)) {
    const cmd = readShellCommand(call.input);
    const hit = findProtectedPathHitInCommand(cmd, protectedPaths, call.cwd, 0, call.policyBaseCwd);
    if (hit) return { action: "block", ruleId: "guard-protected-paths", reason: formatProtectedPathBlockReason(hit) };
    if (hasMatchingShellSegment(cmd, isLensCliMutatingHead, 0, { isAllowedRedirTarget: () => true })) {
      return {
        action: "block",
        ruleId: "guard-protected-paths",
        reason: '[guard-protected-paths] Blocked mutating tea-lens shell command while protectedPaths are configured. Use the native "lens" tool instead so protectedPaths are enforced atomically.',
      };
    }
  }
  return null;
}

function isShellSecretWriteCommand(command: string, depth = 0): boolean {
  if (!command) return false;
  return hasMatchingShellSegment(command, (head) => isExplicitFileWriterHead(head) || isLensCliMutatingHead(head), depth);
}

function evaluateSecretDropGuard(
  toolName: string,
  input: Record<string, unknown>,
  secretDrop: boolean,
): GuardrailDecision | null {
  if (!secretDrop) return null;
  if (isFileWriteTool(toolName)) {
    const hits = scanHighConfidenceSecrets(extractWritableText(toolName, input));
    if (hits.length === 0) return null;
    return { action: "block", ruleId: "guard-secret-drop", reason: formatSecretBlockReason(hits) };
  }
  if (isShellTool(toolName)) {
    const command = readShellCommand(input);
    if (!command) return null;
    const hits = scanHighConfidenceSecrets(command);
    if (hits.length === 0) return null;
    if (!isShellSecretWriteCommand(command)) return null;
    return { action: "block", ruleId: "guard-secret-drop", reason: formatSecretBlockReason(hits) };
  }
  return null;
}

function evaluateGitWriteAuthGuard(
  toolName: string,
  input: Record<string, unknown>,
  config: GuardrailsConfig,
  state: GuardrailState,
): GuardrailDecision | null {
  if (!config.gitWriteAuth || !isShellTool(toolName)) return null;
  const git = detectGitWriteSubcommand(readShellCommand(input));
  if (!git.isGitWrite) return null;
  if (!state.gitWriteAuthorizedOnce) {
    return {
      action: "block",
      ruleId: "guard-git-write-auth",
      reason: `[guard-git-write-auth] Blocked unauthorized "git ${git.subcommand ?? "write"}". Confirm interactively or run /git-allow --once.`,
    };
  }
  return { action: "allow", gitWriteMatched: true, gitCommitMatched: git.isGitCommit };
}

function evaluateHardGuardrails(
  call: ToolCallGuardInput,
  config: GuardrailsConfig,
  state: GuardrailState,
): GuardrailDecision | null {
  const readonlyActive = state.readonlyModeEnabled || config.readonly;
  const readonlySource: ReadonlySource = state.readonlySource ?? (config.readonly ? "config" : "session");
  if (call.toolName === BATCH_EDIT_TOOL_NAME) {
    if (readonlyActive) {
      return { action: "block", ruleId: "guard-readonly", reason: formatReadonlyReason(readonlySource, `"${call.toolName}"`, "edits") };
    }
    return evaluateBatchEditItems<GuardrailDecision>(
      call.input,
      () =>
        state.planMode?.active
          ? { action: "block", ruleId: "guard-plan-readonly", reason: `[guard-plan-readonly] Blocked "${call.toolName}" with malformed or empty files[] while Plan mode is active.` }
          : null,
      (item) => evaluateHardGuardrails({ ...call, toolName: "edit", input: item }, config, state),
    );
  }
  return (
    evaluateReadonlyGuard(call, readonlyActive, readonlySource, state.teaHome) ??
    evaluatePlanModeGuard(call, state.planMode, (cmd, allowRedir) =>
      isReadonlyBlockedShellCommand(cmd, call.cwd, allowRedir),
    ) ??
    evaluateProtectedPathsGuard(call, config.protectedPaths ?? []) ??
    (config.protectWorkflowState !== false ? evaluateWorkflowStateGuard(call, state.activeWorkflowRunPaths ?? []) : null) ??
    evaluateSecretDropGuard(call.toolName, call.input, config.secretDrop) ??
    evaluatePrefixRulesGuardDecision(call.toolName, readShellCommand(call.input), config.prefixRules, "deny")
  );
}

export function evaluateToolCallGuardrail(
  call: ToolCallGuardInput,
  config: GuardrailsConfig,
  state: GuardrailState,
): GuardrailDecision {
  const hardBlock = evaluateHardGuardrails(call, config, state);
  if (hardBlock) return hardBlock;

  const gitDecision = evaluateGitWriteAuthGuard(call.toolName, call.input, config, state);
  if (gitDecision?.action === "block") return gitDecision;

  const gitAllow = gitDecision?.action === "allow" ? gitDecision : undefined;
  return (
    evaluatePrefixRulesGuardDecision(call.toolName, readShellCommand(call.input), config.prefixRules, "prompt", gitAllow) ??
    gitDecision ?? { action: "allow" }
  );
}
