import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { GateConfig } from "./config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "./fs-atomic.js";

export interface TrustFileDigest {
  realPath: string;
  sha256: string;
}

export type TrustTarget = {
  kind: "gate";
  id: string;
  repoRealPath: string;
  command: string[];
  fileDigests?: TrustFileDigest[];
  /** Legacy single-file fields kept optional for backward-compatible reading of v1 ledgers. */
  scriptRealPath?: string;
  sha256?: string;
};

export interface TrustLedgerEntry {
  key: string;
  target: TrustTarget;
  approvedAt: string;
}

interface TrustLedgerFile {
  version: 1;
  entries: Record<string, TrustLedgerEntry>;
}

export interface TrustCheckResult {
  status: "trusted" | "untrusted" | "hash_drift" | "ledger_corrupt" | "target_missing";
  targetKey: string;
  displaySummary: string;
  computedTarget?: TrustTarget;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sameStringArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function getLedgerPath(teaHome: string): string {
  return join(teaHome, "trust-ledger.json");
}

export function getTrustTargetKey(target: TrustTarget): string {
  return `gate:${target.repoRealPath}:${target.id}`;
}

export function formatTrustSummary(target: TrustTarget): string {
  const digests = normalizeFileDigests(target);
  const digestPart =
    digests.length > 0 ? ` | files=[${digests.map((d) => `${d.realPath}@sha256:${d.sha256}`).join(", ")}]` : "";
  return `gate ${target.id} | repo=${target.repoRealPath} | cmd=${JSON.stringify(target.command)}${digestPart}`;
}

function isValidFileDigest(value: unknown): value is TrustFileDigest {
  return isRecord(value) && typeof value.realPath === "string" && typeof value.sha256 === "string";
}

function isLegacyAdapterTarget(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.kind === "adapter" &&
    typeof value.id === "string" &&
    typeof value.realPath === "string" &&
    typeof value.sha256 === "string" &&
    Array.isArray(value.command) &&
    value.command.every((c) => typeof c === "string")
  );
}

function isValidTrustTarget(value: unknown): value is TrustTarget {
  if (!isRecord(value) || !Array.isArray(value.command) || !value.command.every((c) => typeof c === "string")) {
    return false;
  }
  if (value.kind !== "gate") return false;
  const validOpt =
    (value.scriptRealPath === undefined || typeof value.scriptRealPath === "string") &&
    (value.sha256 === undefined || typeof value.sha256 === "string") &&
    (value.fileDigests === undefined || (Array.isArray(value.fileDigests) && value.fileDigests.every(isValidFileDigest)));
  return typeof value.id === "string" && typeof value.repoRealPath === "string" && validOpt;
}

function normalizeFileDigests(target: TrustTarget): TrustFileDigest[] {
  if (Array.isArray(target.fileDigests) && target.fileDigests.length > 0) {
    return target.fileDigests;
  }
  if (target.scriptRealPath && target.sha256) {
    return [{ realPath: target.scriptRealPath, sha256: target.sha256 }];
  }
  return [];
}

function readLedger(teaHome: string): { ledger: TrustLedgerFile; corrupt: boolean } {
  const ledgerPath = getLedgerPath(teaHome);
  if (!existsSync(ledgerPath)) {
    return { ledger: { version: 1, entries: {} }, corrupt: false };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(ledgerPath, "utf8"));
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
      return { ledger: { version: 1, entries: {} }, corrupt: true };
    }
    const entries: Record<string, TrustLedgerEntry> = {};
    for (const [key, rawEntry] of Object.entries(parsed.entries)) {
      if (!isRecord(rawEntry) || typeof rawEntry.key !== "string" || typeof rawEntry.approvedAt !== "string") {
        return { ledger: { version: 1, entries: {} }, corrupt: true };
      }
      if (isLegacyAdapterTarget(rawEntry.target)) {
        // Gracefully ignore well-formed legacy v1 adapter entries so existing gate approvals remain usable.
        continue;
      }
      if (!isValidTrustTarget(rawEntry.target)) {
        return { ledger: { version: 1, entries: {} }, corrupt: true };
      }
      entries[key] = { key: rawEntry.key, target: rawEntry.target, approvedAt: rawEntry.approvedAt };
    }
    return { ledger: { version: 1, entries }, corrupt: false };
  } catch {
    return { ledger: { version: 1, entries: {} }, corrupt: true };
  }
}

function extractArgPathCandidate(arg: string): string | null {
  if (!arg) return null;
  if (arg.startsWith("-")) {
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && eqIdx + 1 < arg.length) {
      return arg.slice(eqIdx + 1);
    }
    return null;
  }
  return arg;
}

function collectGateFilePaths(command: string[], cwd: string): { paths?: string[]; error?: string } {
  const first = command[0];
  if (!first) return { error: "Gate command is empty" };

  const seen = new Set<string>();
  if (first.includes("/") || first.includes("\\")) {
    const resolvedFirst = resolve(cwd, first);
    if (!isRegularFile(resolvedFirst)) {
      return { error: `Gate executable path not found: ${resolvedFirst}` };
    }
    seen.add(realpathSync(resolvedFirst));
  }

  for (const arg of command.slice(1)) {
    const candidateRaw = extractArgPathCandidate(arg);
    if (!candidateRaw) continue;
    const candidate = resolve(cwd, candidateRaw);
    if (isRegularFile(candidate)) {
      seen.add(realpathSync(candidate));
    }
  }

  return { paths: [...seen].sort() };
}

export function computeGateTrustTarget(gate: GateConfig, cwd: string): TrustTarget | { error: string } {
  if (!gate.command || gate.command.length === 0) {
    return { error: `Gate '${gate.id}' has an empty command` };
  }
  try {
    const repoRealPath = realpathSync(resolve(cwd));
    const collected = collectGateFilePaths(gate.command, cwd);
    if (collected.error) return { error: collected.error };
    const fileDigests = (collected.paths ?? []).map((realPath) => ({
      realPath,
      sha256: sha256File(realPath),
    }));
    return {
      kind: "gate",
      id: gate.id,
      repoRealPath,
      command: [...gate.command],
      ...(fileDigests.length > 0 ? { fileDigests } : {}),
    };
  } catch (err) {
    return { error: `Failed to compute gate trust target: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function targetsMatch(stored: TrustTarget, current: TrustTarget): boolean {
  if (stored.kind !== current.kind || stored.id !== current.id) return false;
  if (stored.repoRealPath !== current.repoRealPath) return false;
  if (!sameStringArray(stored.command, current.command)) return false;
  const storedDigests = normalizeFileDigests(stored);
  const currentDigests = normalizeFileDigests(current);
  if (storedDigests.length !== currentDigests.length) return false;
  return storedDigests.every(
    (entry, idx) =>
      entry.realPath === currentDigests[idx]?.realPath && entry.sha256 === currentDigests[idx]?.sha256,
  );
}

export function verifyTrust(teaHome: string, target: TrustTarget): TrustCheckResult {
  const targetKey = getTrustTargetKey(target);
  const displaySummary = formatTrustSummary(target);
  const { ledger, corrupt } = readLedger(teaHome);

  if (corrupt) {
    return {
      status: "ledger_corrupt",
      targetKey,
      displaySummary,
      computedTarget: target,
      reason: `Trust ledger at ${getLedgerPath(teaHome)} is corrupted; refusing to execute (fail-closed).`,
    };
  }
  const entry = ledger.entries[targetKey];
  if (!entry) {
    return {
      status: "untrusted",
      targetKey,
      displaySummary,
      computedTarget: target,
      reason: `Target is not approved in trust ledger. Run 'tea trust approve' to review and trust: ${displaySummary}`,
    };
  }
  if (!targetsMatch(entry.target, target)) {
    return {
      status: "hash_drift",
      targetKey,
      displaySummary,
      computedTarget: target,
      reason: `Trust drift detected for '${target.id}' (script SHA-256 or command changed). Re-approval required.`,
    };
  }
  return { status: "trusted", targetKey, displaySummary, computedTarget: target };
}

export async function approveTrust(teaHome: string, target: TrustTarget): Promise<void> {
  const ledgerPath = getLedgerPath(teaHome);
  createIfMissingAtomicWx(ledgerPath, `${JSON.stringify({ version: 1, entries: {} }, null, 2)}\n`);
  const release = await acquireFileLockWithBackoff(ledgerPath, 20);
  try {
    const { ledger, corrupt } = readLedger(teaHome);
    if (corrupt) {
      throw new Error(`Cannot approve trust while ledger at ${ledgerPath} is corrupted. Fix or remove it first.`);
    }
    const key = getTrustTargetKey(target);
    ledger.entries[key] = { key, target, approvedAt: new Date().toISOString() };
    atomicWriteJsonFile(ledgerPath, ledger);
  } finally {
    release();
  }
}

export async function revokeTrust(teaHome: string, keyOrPath: string, cwd: string = process.cwd()): Promise<boolean> {
  const ledgerPath = getLedgerPath(teaHome);
  if (!existsSync(ledgerPath)) return false;
  const release = await acquireFileLockWithBackoff(ledgerPath, 20);
  try {
    const { ledger, corrupt } = readLedger(teaHome);
    if (corrupt) {
      throw new Error(`Cannot revoke trust while ledger at ${ledgerPath} is corrupted.`);
    }
    let resolvedCandidate: string | null = null;
    try {
      resolvedCandidate = realpathSync(resolve(cwd, keyOrPath));
    } catch {
      resolvedCandidate = null;
    }
    let removed = false;
    for (const [key, entry] of Object.entries(ledger.entries)) {
      const digests = normalizeFileDigests(entry.target);
      const pathMatch = digests.some(
        (d) => d.realPath === keyOrPath || (resolvedCandidate !== null && d.realPath === resolvedCandidate),
      );
      if (key === keyOrPath || entry.target.id === keyOrPath || pathMatch) {
        delete ledger.entries[key];
        removed = true;
      }
    }
    if (removed) atomicWriteJsonFile(ledgerPath, ledger);
    return removed;
  } finally {
    release();
  }
}

export function listTrustedEntries(teaHome: string): { entries: TrustLedgerEntry[]; corrupt: boolean } {
  const { ledger, corrupt } = readLedger(teaHome);
  return { entries: Object.values(ledger.entries), corrupt };
}
