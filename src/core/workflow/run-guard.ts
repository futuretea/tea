import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { minimatch } from "minimatch";
import type { ProtectedPathRule } from "../config-schema.js";
import { cleanCandidateToken } from "../guard/shell-parser.js";
import {
  canonicalizePathBestEffort,
  findShellWriteTargetHit,
  matchesProtectedPath,
} from "../protected-paths.js";

const MAX_VERIFY_FILE_BYTES = 4 * 1024 * 1024;
const TWL_RUN_SCHEMA = "twl.run.v1";
const WORKFLOW_STATE_BASENAMES = new Set(["run.json", ".run.lock"]);
const IS_CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function foldPathCase(p: string): string {
  return IS_CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

function isWorkflowStateBasename(base: string): boolean {
  return WORKFLOW_STATE_BASENAMES.has(base.toLowerCase());
}

const DEFAULT_WORKFLOW_STATE_RULES: readonly ProtectedPathRule[] = [
  {
    glob: "**/.tea-workflow/runs/**/run.json",
    reason: "Use the tea-workflow CLI to update managed workflow state.",
    sourceLayer: "default",
  },
  {
    glob: "**/.tea-workflow/runs/**/.run.lock",
    reason: "Use the tea-workflow CLI to update managed workflow state.",
    sourceLayer: "default",
  },
];

export interface WorkflowGuardCallInput {
  toolName: string;
  input: Record<string, unknown>;
  cwd?: string;
}

export interface WorkflowGuardBlockDecision {
  action: "block";
  ruleId: "guard-protected-paths";
  reason: string;
}

interface TrackedWorkflowTargets {
  readonly files: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function hasGlobMeta(raw: string): boolean {
  return /[*?[]/.test(raw);
}

function isTwlRunJsonOnDisk(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    fd = openSync(filePath, constants.O_RDONLY | nonBlock);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_VERIFY_FILE_BYTES) return false;
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).schema_version === TWL_RUN_SCHEMA
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (err) {
        void err;
      }
    }
  }
}

function matchesDefaultWorkflowRules(cleaned: string, abs: string, canonical: string, cwd?: string): boolean {
  const lowerCleaned = cleaned.toLowerCase();
  const lowerAbs = abs.toLowerCase();
  const lowerCanonical = canonical.toLowerCase();
  if (
    !lowerCleaned.includes(".tea-workflow") &&
    !lowerAbs.includes(".tea-workflow") &&
    !lowerCanonical.includes(".tea-workflow")
  ) {
    return false;
  }
  const lowerCwd = cwd?.toLowerCase();
  for (const rule of DEFAULT_WORKFLOW_STATE_RULES) {
    if (
      matchesProtectedPath(lowerCleaned, rule, lowerCwd) ||
      matchesProtectedPath(lowerAbs, rule, lowerCwd) ||
      matchesProtectedPath(lowerCanonical, rule, lowerCwd)
    ) {
      return true;
    }
  }
  return false;
}

function checkVerifiedStateAtPath(targetPath: string): boolean {
  const lowerBase = basename(targetPath).toLowerCase();
  if (lowerBase === "run.json") return isTwlRunJsonOnDisk(targetPath);
  if (lowerBase === ".run.lock") return isTwlRunJsonOnDisk(join(dirname(targetPath), "run.json"));
  return false;
}

export function isVerifiedTwlRunStatePath(rawPath: string, cwd?: string, precomputedCanonicalAbs?: string): boolean {
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned) return false;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd ?? process.cwd(), cleaned);
  const canonical = precomputedCanonicalAbs ?? canonicalizePathBestEffort(abs);
  const rawBase = basename(abs);
  const canonicalBase = basename(canonical);

  if (!isWorkflowStateBasename(rawBase) && !isWorkflowStateBasename(canonicalBase)) {
    return false;
  }
  if (matchesDefaultWorkflowRules(cleaned, abs, canonical, cwd)) return true;
  if (isWorkflowStateBasename(canonicalBase) && checkVerifiedStateAtPath(canonical)) return true;
  if (canonical !== abs && isWorkflowStateBasename(rawBase) && checkVerifiedStateAtPath(abs)) return true;
  return false;
}

function buildTrackedTargets(activeRunPaths: readonly string[], cwd?: string): TrackedWorkflowTargets {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const baseDir = cwd ?? process.cwd();
  for (const raw of activeRunPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
    const canonical = canonicalizePathBestEffort(abs);
    files.add(foldPathCase(abs));
    files.add(foldPathCase(join(dirname(abs), ".run.lock")));
    files.add(foldPathCase(canonical));
    files.add(foldPathCase(join(dirname(canonical), ".run.lock")));
    dirs.add(foldPathCase(dirname(abs)));
    dirs.add(foldPathCase(dirname(canonical)));
  }
  return { files, dirs };
}

function isDefaultWorkflowDirPath(p: string): boolean {
  const posix = toPosix(p).replace(/\/+$/, "").toLowerCase();
  return (
    posix === ".tea-workflow" ||
    posix.endsWith("/.tea-workflow") ||
    posix === ".tea-workflow/runs" ||
    posix.endsWith("/.tea-workflow/runs") ||
    posix.includes("/.tea-workflow/runs/") ||
    posix.startsWith(".tea-workflow/runs/")
  );
}

function isProtectedWorkflowDirectory(rawPath: string, tracked: TrackedWorkflowTargets, cwd?: string): boolean {
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned || cleaned === "." || cleaned === "/" || cleaned === "..") return false;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd ?? process.cwd(), cleaned);
  const canonical = canonicalizePathBestEffort(abs);
  if (isDefaultWorkflowDirPath(abs) || isDefaultWorkflowDirPath(canonical)) return true;
  if (isTwlRunJsonOnDisk(join(canonical, "run.json"))) return true;
  const foldAbs = foldPathCase(abs);
  const foldCanonical = foldPathCase(canonical);
  for (const target of tracked.files) {
    if (target === foldAbs || target === foldCanonical) return true;
    if (target.startsWith(`${foldAbs}${sep}`) || target.startsWith(`${foldCanonical}${sep}`)) return true;
  }
  return false;
}

function matchesGlobWorkflowTarget(rawPath: string, tracked: TrackedWorkflowTargets, cwd?: string): boolean {
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned || !hasGlobMeta(cleaned)) return false;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd ?? process.cwd(), cleaned);
  const canonical = canonicalizePathBestEffort(abs);
  const globCandidates = [toPosix(abs), toPosix(canonical)];
  const globOpts = { dot: true, nocase: IS_CASE_INSENSITIVE_FS };

  for (const target of tracked.files) {
    const posixTarget = toPosix(target);
    if (globCandidates.some((g) => minimatch(posixTarget, g, globOpts))) return true;
  }

  const baseGlob = basename(abs);
  const parent = dirname(abs);
  const matchesStateLeaf =
    minimatch("run.json", baseGlob, { dot: true, nocase: true }) ||
    minimatch(".run.lock", baseGlob, { dot: true, nocase: true });
  if (matchesStateLeaf && isProtectedWorkflowDirectory(parent, tracked, cwd)) return true;
  if (matchesStateLeaf && (toPosix(abs).toLowerCase().includes("/.tea-workflow/runs/") || isTwlRunJsonOnDisk(join(canonicalizePathBestEffort(parent), "run.json")))) {
    return true;
  }
  return false;
}

function isProtectedWorkflowTarget(
  rawPath: string,
  tracked: TrackedWorkflowTargets,
  cwd: string | undefined,
  checkDir: boolean,
): boolean {
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned) return false;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd ?? process.cwd(), cleaned);
  const canonical = canonicalizePathBestEffort(abs);
  if (tracked.files.size > 0 && (tracked.files.has(foldPathCase(abs)) || tracked.files.has(foldPathCase(canonical)))) {
    return true;
  }
  if (isVerifiedTwlRunStatePath(cleaned, cwd, canonical)) return true;
  if (hasGlobMeta(cleaned) && matchesGlobWorkflowTarget(cleaned, tracked, cwd)) return true;
  if (checkDir && isProtectedWorkflowDirectory(cleaned, tracked, cwd)) return true;
  return false;
}

function buildWorkflowBlockReason(hit: string): WorkflowGuardBlockDecision {
  if (hit === "<nested-shell-depth-limit>") {
    return {
      action: "block",
      ruleId: "guard-protected-paths",
      reason:
        "[guard-protected-paths] Nested shell depth limit exceeded while TWL workflow state protection is active.",
    };
  }
  return {
    action: "block",
    ruleId: "guard-protected-paths",
    reason: `[guard-protected-paths] Direct write/delete to TWL workflow state file ("${hit}") is not allowed. Use the tea-workflow CLI to update managed workflow state.`,
  };
}

export function evaluateWorkflowStateGuard(
  call: WorkflowGuardCallInput,
  activeRunPaths: readonly string[] = [],
): WorkflowGuardBlockDecision | null {
  const tracked = buildTrackedTargets(activeRunPaths, call.cwd);
  if (call.toolName === "write" || call.toolName === "edit") {
    const targetPath =
      typeof call.input.path === "string"
        ? call.input.path
        : typeof call.input.file_path === "string"
          ? call.input.file_path
          : "";
    if (targetPath && isProtectedWorkflowTarget(targetPath, tracked, call.cwd, false)) {
      return buildWorkflowBlockReason(targetPath);
    }
    return null;
  }

  if (call.toolName === "bash" || call.toolName === "powershell") {
    const cmd = typeof call.input.command === "string" ? call.input.command : "";
    if (!cmd) return null;
    const hit = findShellWriteTargetHit(
      cmd,
      (candidate, ctx) => (isProtectedWorkflowTarget(candidate, tracked, call.cwd, ctx.checkDir) ? candidate : null),
      () => "<nested-shell-depth-limit>",
    );
    return hit ? buildWorkflowBlockReason(hit) : null;
  }

  return null;
}
