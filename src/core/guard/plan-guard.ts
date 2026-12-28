import { isAbsolute, relative, resolve } from "node:path";
import { canonicalizePathBestEffort } from "../protected-paths.js";
import { isMutatingLensToolCall } from "./shell/tea-lens-guard.js";
import {
  type McpReadonlyPromptMeta,
  type ToolGuardAnnotations,
  evaluateMcpReadonlyToolPolicy,
} from "./tool-call/mcp-readonly-guard.js";

export interface PlanModeGuardState {
  readonly active: boolean;
  readonly allowPlanFileWrite: boolean;
  readonly allowedPlanFilePath?: string;
  readonly allowedPlanDir?: string;
  readonly teaHome?: string;
}

export interface PlanGuardCallInput {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly cwd?: string;
  readonly policyBaseCwd?: string;
  readonly toolAnnotations?: ToolGuardAnnotations;
}

export type PlanGuardDecision = {
  readonly action: "block";
  readonly ruleId: string;
  readonly reason: string;
  readonly mcpReadonlyPrompt?: McpReadonlyPromptMeta;
};

const UNSAFE_REDIR_TARGET_RE = /[$`*?[\]{}~\0<>|&;]/;
const PLAN_EXEMPT_TOOLS = new Set(["ask_user", "plan_submit"]);

function readTargetPath(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  if (typeof input.path === "string") return input.path;
  return typeof input.file_path === "string" ? input.file_path : "";
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const canonicalRoot = canonicalizePathBestEffort(rootDir);
  const canonicalCandidate = canonicalizePathBestEffort(candidatePath);
  const rel = relative(canonicalRoot, canonicalCandidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isEqualOrInsideDir(rootDir: string, candidatePath: string): boolean {
  const canonicalRoot = canonicalizePathBestEffort(rootDir);
  const canonicalCandidate = canonicalizePathBestEffort(candidatePath);
  const rel = relative(canonicalRoot, canonicalCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isManagedPlanArtifactPath(
  input: Record<string, unknown> | undefined,
  cwd: string,
  teaHome: string,
): boolean {
  const rawPath = readTargetPath(input).trim();
  if (!rawPath) return false;
  const plansRoot = resolve(teaHome, "plans");
  return isStrictlyInsideDir(plansRoot, resolve(cwd, rawPath));
}

export function isExactManagedPlanFile(
  rawPath: string,
  cwd: string,
  allowedPlanFilePath: string | undefined,
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || !allowedPlanFilePath) return false;
  const canonicalTarget = canonicalizePathBestEffort(resolve(cwd, trimmed));
  const canonicalAllowed = canonicalizePathBestEffort(allowedPlanFilePath);
  return canonicalTarget === canonicalAllowed;
}

export function isAllowedPlanRedirTarget(
  rawTarget: string,
  allowedPlanDir?: string,
  blockedRoots?: readonly string[],
): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed) return false;
  if (trimmed === "/dev/null") return true;
  // Require strict absolute literal paths (reject relative paths and any shell variable,
  // command substitution, glob, or tilde expansion).
  if (!trimmed.startsWith("/") || UNSAFE_REDIR_TARGET_RE.test(trimmed)) return false;
  if (allowedPlanDir && isStrictlyInsideDir(allowedPlanDir, trimmed)) return true;
  if (blockedRoots?.some((root) => Boolean(root) && isEqualOrInsideDir(root, trimmed))) return false;
  return isStrictlyInsideDir("/tmp", trimmed);
}

export function createTempRedirMatcher(
  blockedRoots?: string | readonly (string | undefined)[],
): (target: string) => boolean {
  const list = Array.isArray(blockedRoots) ? blockedRoots : [blockedRoots];
  const filtered = list.filter((v): v is string => typeof v === "string" && v.length > 0);
  return (target: string) => isAllowedPlanRedirTarget(target, undefined, filtered);
}

export function createPlanRedirMatcher(
  planMode: PlanModeGuardState,
  extraBlockedRoots?: string | readonly (string | undefined)[],
): (target: string) => boolean {
  const allowedDir = planMode.allowPlanFileWrite ? planMode.allowedPlanDir : undefined;
  const extras = Array.isArray(extraBlockedRoots) ? extraBlockedRoots : [extraBlockedRoots];
  const blockedRoots = [...extras, planMode.teaHome].filter((v): v is string => typeof v === "string" && v.length > 0);
  return (target: string) => isAllowedPlanRedirTarget(target, allowedDir, blockedRoots);
}

function evaluatePlanFileWrite(
  call: PlanGuardCallInput,
  planMode: PlanModeGuardState,
): PlanGuardDecision | null {
  if (!planMode.allowPlanFileWrite) {
    return {
      action: "block",
      ruleId: "guard-plan-readonly",
      reason: `[guard-plan-readonly] Blocked "${call.toolName}" while the submitted plan is awaiting user review. Wait for approval or revision feedback.`,
    };
  }
  const target = readTargetPath(call.input);
  const cwd = call.cwd ?? process.cwd();
  if (isExactManagedPlanFile(target, cwd, planMode.allowedPlanFilePath)) {
    return null;
  }
  return {
    action: "block",
    ruleId: "guard-plan-readonly",
    reason: `[guard-plan-readonly] Blocked "${call.toolName}" outside the managed Plan file while Plan mode is active. Write only to "${planMode.allowedPlanFilePath ?? "<TEA_HOME>/plans/<id>/plan.md"}" until approved.`,
  };
}

export function evaluatePlanModeGuard(
  call: PlanGuardCallInput,
  planMode: PlanModeGuardState | undefined,
  isShellMutating: (command: string, isAllowedRedirTarget: (target: string) => boolean) => boolean,
): PlanGuardDecision | null {
  if (!planMode?.active) return null;
  if (PLAN_EXEMPT_TOOLS.has(call.toolName)) return null;

  if (call.toolName === "write" || call.toolName === "edit") {
    return evaluatePlanFileWrite(call, planMode);
  }
  if (isMutatingLensToolCall(call.toolName, call.input)) {
    return {
      action: "block",
      ruleId: "guard-plan-readonly",
      reason: '[guard-plan-readonly] Blocked mutating "lens" rename (--apply) while Plan mode is active. Use dry-run preview (apply=false) instead.',
    };
  }
  if (call.toolName === "bash" || call.toolName === "powershell") {
    const command = typeof call.input.command === "string" ? call.input.command : "";
    const allowRedir = createPlanRedirMatcher(planMode, [call.cwd, call.policyBaseCwd]);
    if (command && isShellMutating(command, allowRedir)) {
      return {
        action: "block",
        ruleId: "guard-plan-readonly",
        reason:
          "[guard-plan-readonly] Blocked mutating shell command while Plan mode is active. Use read-only commands or redirect to an absolute literal /tmp/... path.",
      };
    }
    return null;
  }
  const mcpDecision = evaluateMcpReadonlyToolPolicy({
    toolName: call.toolName,
    annotations: call.toolAnnotations,
    mode: "plan",
  });
  if (mcpDecision) return mcpDecision;
  if (call.toolAnnotations?.readOnlyHint === false) {
    return {
      action: "block",
      ruleId: "guard-plan-readonly",
      reason: `[guard-plan-readonly] Blocked mutating tool "${call.toolName}" while Plan mode is active.`,
    };
  }
  return null;
}
