import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { minimatch } from "minimatch";
import type { ProtectedPathRule } from "../config-schema.js";
import {
  canonicalizePathBestEffort,
  extractGitSubcommand,
  extractNestedShellCommand,
  extractRedirectionTargets,
  isProtectedSegmentWriter,
  matchesProtectedPath,
  parseCommandHead,
  splitShellSegments,
  tokenizeSegment,
} from "../protected-paths.js";

const MAX_VERIFY_FILE_BYTES = 4 * 1024 * 1024;
const TWL_RUN_SCHEMA = "twl.run.v1";
const WORKFLOW_STATE_BASENAMES = new Set(["run.json", ".run.lock"]);
const DIR_MUTATOR_BINS = new Set(["rm", "mv", "remove-item", "move-item"]);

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

function stripUnbalancedClosingGroup(text: string): string {
  let out = text;
  while (out.endsWith(")") && (out.match(/\)/g)?.length ?? 0) > (out.match(/\(/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  while (out.endsWith("}") && (out.match(/\}/g)?.length ?? 0) > (out.match(/\{/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  return out;
}

function cleanCandidateToken(raw: string): string {
  return stripUnbalancedClosingGroup(raw.trim().replace(/^["']|["']$/g, ""));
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
  for (const rule of DEFAULT_WORKFLOW_STATE_RULES) {
    if (
      matchesProtectedPath(cleaned, rule, cwd) ||
      matchesProtectedPath(abs, rule, cwd) ||
      matchesProtectedPath(canonical, rule, cwd)
    ) {
      return true;
    }
  }
  return false;
}

function checkVerifiedStateAtPath(targetPath: string): boolean {
  const base = basename(targetPath);
  if (base === "run.json") return isTwlRunJsonOnDisk(targetPath);
  if (base === ".run.lock") return isTwlRunJsonOnDisk(join(dirname(targetPath), "run.json"));
  return false;
}

export function isVerifiedTwlRunStatePath(rawPath: string, cwd?: string): boolean {
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned) return false;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd ?? process.cwd(), cleaned);
  const canonical = canonicalizePathBestEffort(abs);
  const rawBase = basename(abs);
  const canonicalBase = basename(canonical);

  if (!WORKFLOW_STATE_BASENAMES.has(rawBase) && !WORKFLOW_STATE_BASENAMES.has(canonicalBase)) {
    return false;
  }
  if (matchesDefaultWorkflowRules(cleaned, abs, canonical, cwd)) return true;
  if (WORKFLOW_STATE_BASENAMES.has(canonicalBase) && checkVerifiedStateAtPath(canonical)) return true;
  if (canonical !== abs && WORKFLOW_STATE_BASENAMES.has(rawBase) && checkVerifiedStateAtPath(abs)) return true;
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
    files.add(abs);
    files.add(join(dirname(abs), ".run.lock"));
    files.add(canonical);
    files.add(join(dirname(canonical), ".run.lock"));
    dirs.add(dirname(abs));
    dirs.add(dirname(canonical));
  }
  return { files, dirs };
}

function matchesTrackedFile(rawPath: string, tracked: TrackedWorkflowTargets, cwd?: string): boolean {
  if (tracked.files.size === 0) return false;
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned) return false;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd ?? process.cwd(), cleaned);
  return tracked.files.has(abs) || tracked.files.has(canonicalizePathBestEffort(abs));
}

function isDefaultWorkflowDirPath(p: string): boolean {
  const posix = toPosix(p).replace(/\/+$/, "");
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
  for (const target of tracked.files) {
    if (target === abs || target === canonical) return true;
    if (target.startsWith(`${abs}${sep}`) || target.startsWith(`${canonical}${sep}`)) return true;
  }
  return false;
}

function matchesGlobWorkflowTarget(rawPath: string, tracked: TrackedWorkflowTargets, cwd?: string): boolean {
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned || !hasGlobMeta(cleaned)) return false;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd ?? process.cwd(), cleaned);
  const canonical = canonicalizePathBestEffort(abs);
  const globCandidates = [toPosix(abs), toPosix(canonical)];

  for (const target of tracked.files) {
    const posixTarget = toPosix(target);
    if (globCandidates.some((g) => minimatch(posixTarget, g, { dot: true }))) return true;
  }

  const baseGlob = basename(abs);
  const parent = dirname(abs);
  const matchesStateLeaf =
    minimatch("run.json", baseGlob, { dot: true }) || minimatch(".run.lock", baseGlob, { dot: true });
  if (matchesStateLeaf && isProtectedWorkflowDirectory(parent, tracked, cwd)) return true;
  if (matchesStateLeaf && (toPosix(abs).includes("/.tea-workflow/runs/") || isTwlRunJsonOnDisk(join(canonicalizePathBestEffort(parent), "run.json")))) {
    return true;
  }
  return false;
}

function isProtectedWorkflowTarget(
  rawPath: string,
  tracked: TrackedWorkflowTargets,
  cwd: string | undefined,
  options: { dynamicCwd: boolean; checkDir: boolean },
): boolean {
  const cleaned = cleanCandidateToken(rawPath);
  if (!cleaned) return false;
  if (options.dynamicCwd && !isAbsolute(cleaned)) {
    const base = basename(cleaned);
    if (WORKFLOW_STATE_BASENAMES.has(base)) return true;
    if (hasGlobMeta(base) && (minimatch("run.json", base, { dot: true }) || minimatch(".run.lock", base, { dot: true }))) {
      return true;
    }
  }
  if (matchesTrackedFile(cleaned, tracked, cwd) || isVerifiedTwlRunStatePath(cleaned, cwd)) return true;
  if (hasGlobMeta(cleaned) && matchesGlobWorkflowTarget(cleaned, tracked, cwd)) return true;
  if (options.checkDir && isProtectedWorkflowDirectory(cleaned, tracked, cwd)) return true;
  return false;
}

function isDirectoryMutatorHead(head: { bin: string; args: string[] }): boolean {
  if (DIR_MUTATOR_BINS.has(head.bin)) return true;
  if (head.bin === "find") return head.args.includes("-delete");
  if (head.bin === "git") {
    const sub = extractGitSubcommand(head.args)?.subcommand;
    return sub === "rm" || sub === "mv";
  }
  return false;
}

function extractInlineQuotedStrings(token: string, out: Set<string>): void {
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(token)) !== null) {
    const inner = match[1] ?? match[2] ?? "";
    if (inner) out.add(inner);
  }
}

function collectWriterPathCandidates(segment: string): string[] {
  const out = new Set<string>();
  const addWithEqSplit = (val: string) => {
    const cleaned = cleanCandidateToken(val);
    if (!cleaned) return;
    out.add(cleaned);
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx >= 0 && eqIdx < cleaned.length - 1) out.add(cleaned.slice(eqIdx + 1));
  };

  for (const token of tokenizeSegment(segment)) {
    if (!token) continue;
    addWithEqSplit(token);
    extractInlineQuotedStrings(token, out);
  }
  for (const raw of segment.match(/[^\s"'`(),;]+/g) ?? []) {
    addWithEqSplit(raw);
  }
  return [...out];
}

function resolveChdirValue(dirVal: string, baseCwd: string): { cwd: string; dynamic: boolean } {
  if (!dirVal || dirVal.startsWith("~") || /[$`]/.test(dirVal)) return { cwd: baseCwd, dynamic: true };
  return { cwd: isAbsolute(dirVal) ? resolve(dirVal) : resolve(baseCwd, dirVal), dynamic: false };
}

function scanWrapperChdirArg(tokens: readonly string[], start: number, chdirFlag: string): string | undefined {
  for (let j = start; j < tokens.length; j += 1) {
    const arg = tokens[j] ?? "";
    if (arg === "--") break;
    if ((arg === chdirFlag || arg === "--chdir") && tokens[j + 1]) return tokens[j + 1];
    if (arg.startsWith("--chdir=")) return arg.slice("--chdir=".length);
    if (!arg.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) break;
  }
  return undefined;
}

function extractWrapperChdir(segment: string, baseCwd: string): { cwd: string; dynamic: boolean } {
  const tokens = tokenizeSegment(segment);
  for (let i = 0; i < tokens.length; i += 1) {
    const base = basename((tokens[i] ?? "").replace(/^[({]+/, "")).toLowerCase();
    if (base !== "env" && base !== "sudo") continue;
    const found = scanWrapperChdirArg(tokens, i + 1, base === "env" ? "-C" : "-D");
    if (found !== undefined) return resolveChdirValue(found, baseCwd);
  }
  return { cwd: baseCwd, dynamic: false };
}

function applyCdSegment(
  head: { bin: string; args: string[] },
  currentCwd: string,
): { cwd: string; dynamic: boolean } | null {
  if (head.bin !== "cd" && head.bin !== "pushd") return null;
  let target: string | undefined;
  let stopFlags = false;
  for (const arg of head.args) {
    if (!stopFlags && arg === "--") { stopFlags = true; continue; }
    if (!stopFlags && arg.startsWith("-") && arg !== "-") continue;
    target = cleanCandidateToken(arg);
    break;
  }
  if (!target || target === "-") return { cwd: currentCwd, dynamic: true };
  return resolveChdirValue(target, currentCwd);
}

function findSegmentRedirectionHit(
  segment: string,
  tracked: TrackedWorkflowTargets,
  segCwd: string,
  segDynamic: boolean,
): string | null {
  for (const redir of extractRedirectionTargets(segment)) {
    if (redir === "/dev/null") continue;
    if (isProtectedWorkflowTarget(redir, tracked, segCwd, { dynamicCwd: segDynamic, checkDir: false })) {
      return redir;
    }
  }
  return null;
}

function findSegmentWriterHit(
  segment: string,
  head: { bin: string; args: string[] },
  tracked: TrackedWorkflowTargets,
  segCwd: string,
  segDynamic: boolean,
): string | null {
  if (!isProtectedSegmentWriter(head)) return null;
  const checkDir = isDirectoryMutatorHead(head);
  for (const candidate of collectWriterPathCandidates(segment)) {
    if (isProtectedWorkflowTarget(candidate, tracked, segCwd, { dynamicCwd: segDynamic, checkDir })) {
      return candidate;
    }
  }
  return null;
}

function findProtectedWorkflowHitInCommand(
  command: string,
  tracked: TrackedWorkflowTargets,
  initialCwd: string | undefined,
  depth = 0,
  inheritedDynamicCwd = false,
): string | null {
  if (depth > 3) return "<nested-shell-depth-limit>";
  let currentCwd = initialCwd ?? process.cwd();
  let dynamicCwd = inheritedDynamicCwd;

  for (const segment of splitShellSegments(command)) {
    const chdir = extractWrapperChdir(segment, currentCwd);
    const segDynamic = dynamicCwd || chdir.dynamic;
    const redirHit = findSegmentRedirectionHit(segment, tracked, chdir.cwd, segDynamic);
    if (redirHit) return redirHit;

    const head = parseCommandHead(segment);
    if (!head) continue;

    const cdUpdate = applyCdSegment(head, currentCwd);
    if (cdUpdate) {
      currentCwd = cdUpdate.cwd;
      dynamicCwd = dynamicCwd || cdUpdate.dynamic;
      continue;
    }

    const nested = extractNestedShellCommand(head.bin, head.args);
    if (nested) {
      const nestedHit = findProtectedWorkflowHitInCommand(nested, tracked, chdir.cwd, depth + 1, segDynamic);
      if (nestedHit) return nestedHit;
      continue;
    }

    const writerHit = findSegmentWriterHit(segment, head, tracked, chdir.cwd, segDynamic);
    if (writerHit) return writerHit;
  }
  return null;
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
    if (targetPath && isProtectedWorkflowTarget(targetPath, tracked, call.cwd, { dynamicCwd: false, checkDir: false })) {
      return buildWorkflowBlockReason(targetPath);
    }
    return null;
  }

  if (call.toolName === "bash" || call.toolName === "powershell") {
    const cmd = typeof call.input.command === "string" ? call.input.command : "";
    if (!cmd) return null;
    const hit = findProtectedWorkflowHitInCommand(cmd, tracked, call.cwd);
    return hit ? buildWorkflowBlockReason(hit) : null;
  }

  return null;
}
