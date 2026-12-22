import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { copyFileAtomicWithMode } from "../fs-atomic.js";

export const MAX_PLAN_FILE_BYTES = 512 * 1024;
const PLAN_ID_RE = /^[a-z0-9][a-z0-9-]{3,47}$/;
const DARWIN_ROOT_SYMLINKS = new Set(["/tmp", "/var", "/etc"]);

export function isValidPlanId(planId: string): boolean {
  return PLAN_ID_RE.test(planId) && !planId.includes("..");
}

export function createPlanId(): string {
  return `plan-${randomBytes(4).toString("hex")}`;
}

export function resolveManagedPlanDir(teaHome: string, planId: string): string {
  if (!isValidPlanId(planId)) {
    throw new Error(`Invalid plan id "${planId}".`);
  }
  return resolve(teaHome, "plans", planId);
}

export function resolveManagedPlanFilePath(teaHome: string, planId: string): string {
  return join(resolveManagedPlanDir(teaHome, planId), "plan.md");
}

function isAllowedOsRootSymlink(cur: string): boolean {
  return process.platform === "darwin" && DARWIN_ROOT_SYMLINKS.has(cur);
}

function inspectStepDir(cur: string, allowOsRootLink: boolean): "dir" | "missing" | { error: string } {
  try {
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      if (allowOsRootLink && isAllowedOsRootSymlink(cur)) return "dir";
      return { error: `Refusing to operate through symlink "${cur}".` };
    }
    if (!st.isDirectory()) {
      return { error: `Refusing to operate through non-directory "${cur}".` };
    }
    return "dir";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return { error: `Failed to inspect directory "${cur}": ${String(err)}` };
  }
}

function assertDirNoSymlinkChain(dirPath: string, trustedBaseDir?: string): { ok: true } | { ok: false; error: string } {
  const abs = resolve(dirPath);
  let base = parse(abs).root;
  let relSegments = abs.slice(base.length).split(sep).filter(Boolean);
  let allowOsRootLink = true;

  if (trustedBaseDir) {
    const absBase = resolve(trustedBaseDir);
    const relFromBase = relative(absBase, abs);
    if (!relFromBase.startsWith("..") && !isAbsolute(relFromBase)) {
      try {
        base = realpathSync(absBase);
        relSegments = relFromBase ? relFromBase.split(sep).filter(Boolean) : [];
        allowOsRootLink = false;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          return { ok: false, error: `Failed to resolve base directory "${absBase}": ${String(err)}` };
        }
      }
    }
  }

  let cur = base;
  for (const seg of relSegments) {
    cur = join(cur, seg);
    const step = inspectStepDir(cur, allowOsRootLink);
    if (step === "missing") break;
    if (step !== "dir") return { ok: false, error: step.error };
  }
  return { ok: true };
}

function openManagedPlanFdNoFollow(
  teaHome: string,
  planId: string,
): { ok: true; planPath: string; fd: number } | { ok: false; error: string } {
  if (!isValidPlanId(planId)) return { ok: false, error: `Invalid plan id "${planId}".` };
  const plansRoot = resolve(teaHome, "plans");
  const planDir = resolveManagedPlanDir(teaHome, planId);
  const planPath = join(planDir, "plan.md");

  const chainCheck = assertDirNoSymlinkChain(planDir, teaHome);
  if (!chainCheck.ok) return chainCheck;

  let fd: number;
  try {
    const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    fd = openSync(planPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return { ok: false, error: `Refusing to read symlink plan file "${planPath}".` };
    }
    return { ok: false, error: `Plan file not found at ${planPath}.` };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return { ok: false, error: `Refusing to read non-regular plan file "${planPath}".` };
    }
    if (st.size > MAX_PLAN_FILE_BYTES) {
      closeSync(fd);
      return { ok: false, error: `Plan file exceeds ${MAX_PLAN_FILE_BYTES} bytes (${st.size} bytes).` };
    }
    const realRoot = realpathSync(plansRoot);
    const realFile = realpathSync(planPath);
    const rel = relative(realRoot, realFile);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      closeSync(fd);
      return { ok: false, error: `Refusing plan file outside managed directory "${plansRoot}".` };
    }
    return { ok: true, planPath, fd };
  } catch (err) {
    closeSync(fd);
    return { ok: false, error: `Failed to inspect plan file "${planPath}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ensureManagedPlanDir(teaHome: string, planId: string): { ok: true; planPath: string } | { ok: false; error: string } {
  if (!isValidPlanId(planId)) return { ok: false, error: `Invalid plan id "${planId}".` };
  const planDir = resolveManagedPlanDir(teaHome, planId);
  const dirCheck = assertDirNoSymlinkChain(planDir, teaHome);
  if (!dirCheck.ok) return dirCheck;
  try {
    mkdirSync(planDir, { recursive: true, mode: 0o700 });
    return { ok: true, planPath: join(planDir, "plan.md") };
  } catch (err) {
    return { ok: false, error: `Failed to prepare plan directory "${planDir}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function readManagedPlanFile(
  teaHome: string,
  planId: string,
): { readonly ok: true; readonly path: string; readonly content: string } | { readonly ok: false; readonly error: string } {
  const opened = openManagedPlanFdNoFollow(teaHome, planId);
  if (!opened.ok) return opened;
  try {
    const content = readFileSync(opened.fd, "utf8");
    if (!content.trim()) {
      return { ok: false, error: `Plan file at ${opened.planPath} is empty. Write your Markdown plan before submitting.` };
    }
    return { ok: true, path: opened.planPath, content };
  } catch (err) {
    return { ok: false, error: `Failed to read plan file: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    closeSync(opened.fd);
  }
}

export function exportPlanArtifactAtomic(
  teaHome: string,
  planId: string,
  destPath: string,
  baseCwd?: string,
): { readonly ok: true; readonly destPath: string } | { readonly ok: false; readonly error: string } {
  const readCheck = readManagedPlanFile(teaHome, planId);
  if (!readCheck.ok) return readCheck;

  const resolvedDest = resolve(destPath);
  const parentCheck = assertDirNoSymlinkChain(dirname(resolvedDest), baseCwd);
  if (!parentCheck.ok) return parentCheck;

  try {
    const existing = lstatSync(resolvedDest);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return { ok: false, error: `Refusing to overwrite symlink or non-regular file "${resolvedDest}".` };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, error: `Failed to inspect export target "${resolvedDest}": ${String(err)}` };
    }
  }

  try {
    copyFileAtomicWithMode(readCheck.path, resolvedDest, 0o644);
    return { ok: true, destPath: resolvedDest };
  } catch (err) {
    return { ok: false, error: `Failed to export plan to "${resolvedDest}": ${err instanceof Error ? err.message : String(err)}` };
  }
}
