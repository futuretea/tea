import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AdapterConfig, GateConfig } from "./config-schema.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "./fs-atomic.js";

export type TrustTarget =
  | { kind: "adapter"; id: string; realPath: string; command: string[]; sha256: string }
  | { kind: "gate"; id: string; repoRealPath: string; command: string[]; scriptRealPath?: string; sha256?: string };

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
  return target.kind === "adapter"
    ? `adapter:${target.id}:${target.realPath}`
    : `gate:${target.repoRealPath}:${target.id}`;
}

export function formatTrustSummary(target: TrustTarget): string {
  if (target.kind === "adapter") {
    return `adapter ${target.id} | path=${target.realPath} | cmd=${JSON.stringify(target.command)} | sha256=${target.sha256}`;
  }
  const scriptPart = target.sha256 ? ` | script=${target.scriptRealPath} | sha256=${target.sha256}` : "";
  return `gate ${target.id} | repo=${target.repoRealPath} | cmd=${JSON.stringify(target.command)}${scriptPart}`;
}

function isValidTrustTarget(value: unknown): value is TrustTarget {
  if (!isRecord(value) || !Array.isArray(value.command) || !value.command.every((c) => typeof c === "string")) {
    return false;
  }
  if (value.kind === "adapter") {
    return typeof value.id === "string" && typeof value.realPath === "string" && typeof value.sha256 === "string";
  }
  if (value.kind === "gate") {
    const validOpt =
      (value.scriptRealPath === undefined || typeof value.scriptRealPath === "string") &&
      (value.sha256 === undefined || typeof value.sha256 === "string");
    return typeof value.id === "string" && typeof value.repoRealPath === "string" && validOpt;
  }
  return false;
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
      if (
        !isRecord(rawEntry) ||
        typeof rawEntry.key !== "string" ||
        typeof rawEntry.approvedAt !== "string" ||
        !isValidTrustTarget(rawEntry.target)
      ) {
        return { ledger: { version: 1, entries: {} }, corrupt: true };
      }
      entries[key] = { key: rawEntry.key, target: rawEntry.target, approvedAt: rawEntry.approvedAt };
    }
    return { ledger: { version: 1, entries }, corrupt: false };
  } catch {
    return { ledger: { version: 1, entries: {} }, corrupt: true };
  }
}

export function computeAdapterTrustTarget(adapter: AdapterConfig, cwd: string): TrustTarget | { error: string } {
  if (!adapter.command || adapter.command.length === 0) {
    return { error: `Adapter '${adapter.id}' has an empty command` };
  }
  const absScript = resolve(cwd, adapter.scriptPath);
  if (!isRegularFile(absScript)) {
    return { error: `Adapter script not found or not a regular file: ${absScript}` };
  }
  try {
    const realPath = realpathSync(absScript);
    return {
      kind: "adapter",
      id: adapter.id,
      realPath,
      command: [...adapter.command],
      sha256: sha256File(realPath),
    };
  } catch (err) {
    return { error: `Failed to hash adapter script: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function findGateScriptPath(command: string[], cwd: string): { path?: string; error?: string } {
  const first = command[0];
  if (!first) return { error: "Gate command is empty" };
  if (first.includes("/") || first.includes("\\")) {
    const resolvedFirst = resolve(cwd, first);
    if (!isRegularFile(resolvedFirst)) {
      return { error: `Gate executable path not found: ${resolvedFirst}` };
    }
    return { path: resolvedFirst };
  }
  for (const arg of command.slice(1)) {
    if (arg.startsWith("-")) continue;
    const candidate = resolve(cwd, arg);
    if (isRegularFile(candidate)) return { path: candidate };
  }
  return {};
}

export function computeGateTrustTarget(gate: GateConfig, cwd: string): TrustTarget | { error: string } {
  if (!gate.command || gate.command.length === 0) {
    return { error: `Gate '${gate.id}' has an empty command` };
  }
  try {
    const repoRealPath = realpathSync(resolve(cwd));
    const scriptInfo = findGateScriptPath(gate.command, cwd);
    if (scriptInfo.error) return { error: scriptInfo.error };
    if (scriptInfo.path) {
      const scriptRealPath = realpathSync(scriptInfo.path);
      return {
        kind: "gate",
        id: gate.id,
        repoRealPath,
        command: [...gate.command],
        scriptRealPath,
        sha256: sha256File(scriptRealPath),
      };
    }
    return { kind: "gate", id: gate.id, repoRealPath, command: [...gate.command] };
  } catch (err) {
    return { error: `Failed to compute gate trust target: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function targetsMatch(stored: TrustTarget, current: TrustTarget): boolean {
  if (stored.kind !== current.kind || stored.id !== current.id) return false;
  if (!sameStringArray(stored.command, current.command)) return false;
  if (stored.kind === "adapter" && current.kind === "adapter") {
    return stored.realPath === current.realPath && stored.sha256 === current.sha256;
  }
  if (stored.kind === "gate" && current.kind === "gate") {
    return (
      stored.repoRealPath === current.repoRealPath &&
      stored.scriptRealPath === current.scriptRealPath &&
      stored.sha256 === current.sha256
    );
  }
  return false;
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

export async function revokeTrust(teaHome: string, keyOrPath: string): Promise<boolean> {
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
      resolvedCandidate = realpathSync(keyOrPath);
    } catch {
      resolvedCandidate = null;
    }
    let removed = false;
    for (const [key, entry] of Object.entries(ledger.entries)) {
      const pathMatch =
        entry.target.kind === "adapter" &&
        (entry.target.realPath === keyOrPath || (resolvedCandidate !== null && entry.target.realPath === resolvedCandidate));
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
