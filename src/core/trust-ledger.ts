import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

export interface TrustProjectEntry {
  path: string;
  decision: boolean;
}

export interface TrustCheckResult {
  status: "trusted" | "untrusted" | "ledger_corrupt";
  repoRealPath: string;
  matchedPath?: string;
  displaySummary: string;
  reason?: string;
}

export interface RevokeTrustResult {
  revoked: boolean;
  repoRealPath: string;
  mode: "removed" | "overridden_untrusted" | "none";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameNormalizedPath(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

export function getTrustStorePath(teaHome: string): string {
  return join(resolve(teaHome), "trust.json");
}

function resolveCanonicalDir(dirPath: string): { path?: string; error?: string } {
  const abs = resolve(dirPath);
  if (!existsSync(abs)) {
    return { error: `Project directory not found: ${abs}` };
  }
  try {
    if (!statSync(abs).isDirectory()) {
      return { error: `Project path is not a directory: ${abs}` };
    }
    return { path: realpathSync(abs) };
  } catch (err) {
    return { error: `Failed to resolve project directory '${abs}': ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function listTrustedProjects(teaHome: string): { entries: TrustProjectEntry[]; corrupt: boolean } {
  const trustPath = getTrustStorePath(teaHome);
  if (!existsSync(trustPath)) {
    return { entries: [], corrupt: false };
  }
  try {
    const parsed: unknown = JSON.parse(stripBom(readFileSync(trustPath, "utf8")));
    if (!isRecord(parsed)) {
      return { entries: [], corrupt: true };
    }
    const entries: TrustProjectEntry[] = [];
    for (const key of Object.keys(parsed).sort()) {
      const value = parsed[key];
      if (value !== true && value !== false && value !== null) {
        return { entries: [], corrupt: true };
      }
      if (typeof value === "boolean") {
        entries.push({ path: key, decision: value });
      }
    }
    return { entries, corrupt: false };
  } catch {
    return { entries: [], corrupt: true };
  }
}

export function verifyProjectTrust(teaHome: string, cwd: string): TrustCheckResult {
  const resolved = resolveCanonicalDir(cwd);
  if (resolved.error || !resolved.path) {
    const fallback = resolve(cwd);
    return {
      status: "untrusted",
      repoRealPath: fallback,
      displaySummary: `project ${fallback}`,
      reason: resolved.error ?? `Project directory could not be resolved: ${fallback}`,
    };
  }

  const repoRealPath = resolved.path;
  const displaySummary = `project ${repoRealPath}`;
  const trustPath = getTrustStorePath(teaHome);
  if (!existsSync(trustPath)) {
    return {
      status: "untrusted",
      repoRealPath,
      displaySummary,
      reason: `Project path is not trusted. Run 'tea trust approve' in ${repoRealPath} (or trust this folder in Pi).`,
    };
  }

  try {
    const entry = new ProjectTrustStore(teaHome).getEntry(repoRealPath);
    if (entry?.decision === true) {
      return {
        status: "trusted",
        repoRealPath,
        matchedPath: entry.path,
        displaySummary,
      };
    }
    return {
      status: "untrusted",
      repoRealPath,
      matchedPath: entry?.path,
      displaySummary,
      reason:
        entry?.decision === false
          ? `Project path is explicitly marked untrusted (${entry.path}). Run 'tea trust approve' to trust it.`
          : `Project path is not trusted. Run 'tea trust approve' in ${repoRealPath} (or trust this folder in Pi).`,
    };
  } catch (err) {
    return {
      status: "ledger_corrupt",
      repoRealPath,
      displaySummary,
      reason: `Trust store at ${trustPath} is corrupted (${err instanceof Error ? err.message : String(err)}); refusing to execute (fail-closed).`,
    };
  }
}

export function approveProjectTrust(teaHome: string, dirPath: string): { repoRealPath: string } {
  const resolved = resolveCanonicalDir(dirPath);
  if (resolved.error || !resolved.path) {
    throw new Error(resolved.error ?? `Invalid project directory: ${dirPath}`);
  }
  new ProjectTrustStore(teaHome).set(resolved.path, true);
  return { repoRealPath: resolved.path };
}

export function revokeProjectTrust(teaHome: string, dirPath: string): RevokeTrustResult {
  const existingDir = resolveCanonicalDir(dirPath);
  const repoRealPath = existingDir.path ?? resolve(dirPath);
  const trustPath = getTrustStorePath(teaHome);

  if (!existsSync(trustPath)) {
    if (existingDir.error) {
      throw new Error(existingDir.error);
    }
    return { revoked: false, repoRealPath, mode: "none" };
  }

  const { entries, corrupt } = listTrustedProjects(teaHome);
  if (corrupt) {
    throw new Error(`Cannot revoke trust while trust store at ${trustPath} is corrupted. Fix or remove it first.`);
  }

  const store = new ProjectTrustStore(teaHome);
  const exactEntry = entries.find((e) => sameNormalizedPath(e.path, repoRealPath));
  if (exactEntry?.decision === true) {
    const parent = dirname(repoRealPath);
    const hasTrustedAncestor = parent !== repoRealPath && store.getEntry(parent)?.decision === true;
    if (hasTrustedAncestor) {
      store.set(repoRealPath, false);
      return { revoked: true, repoRealPath, mode: "overridden_untrusted" };
    }
    store.set(exactEntry.path, null);
    return { revoked: true, repoRealPath, mode: "removed" };
  }

  if (existingDir.error || !existingDir.path) {
    throw new Error(existingDir.error ?? `Invalid project directory: ${dirPath}`);
  }

  const inherited = store.getEntry(repoRealPath);
  if (inherited?.decision === true) {
    store.set(repoRealPath, false);
    return { revoked: true, repoRealPath, mode: "overridden_untrusted" };
  }

  return { revoked: false, repoRealPath, mode: "none" };
}
