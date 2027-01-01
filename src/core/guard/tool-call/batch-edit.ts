import { createHash } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type EditOperations,
  type EditToolDetails,
  createEditToolDefinition,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { redactHighConfidenceSecrets } from "../secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../terminal-sanitize.js";

export const BATCH_EDIT_TOOL_NAME = "batch_edit";

export interface BatchEditReplacement {
  readonly oldText: string;
  readonly newText: string;
}

export interface BatchEditFileInput {
  readonly path: string;
  readonly edits: readonly BatchEditReplacement[];
}

export interface BatchEditFileDiff {
  readonly path: string;
  readonly absolutePath: string;
  readonly editCount: number;
  readonly diff: string;
  readonly patch: string;
  readonly firstChangedLine?: number;
}

export type BatchEditPhase = "preflight" | "version_conflict" | "write" | "committed";

export interface BatchEditResult {
  readonly ok: boolean;
  readonly phase: BatchEditPhase;
  readonly mutated: boolean;
  readonly mutatedFiles: readonly string[];
  readonly writtenFiles: readonly string[];
  readonly unwrittenFiles: readonly string[];
  readonly diffs: readonly BatchEditFileDiff[];
  readonly failedPath?: string;
  readonly failedIndex?: number;
  readonly error?: string;
}

export interface ExecuteBatchEditOptions {
  readonly cwd: string;
  readonly files: readonly BatchEditFileInput[];
  readonly operations?: EditOperations;
  readonly validateFile?: (
    file: BatchEditFileInput,
    index: number,
  ) => Promise<string | null | undefined> | string | null | undefined;
  readonly signal?: AbortSignal;
}

interface PreflightFileSnapshot {
  readonly key: string;
  readonly absolutePath: string;
  readonly displayPath: string;
  readonly initialSha256: string;
}

const DEFAULT_LOCAL_EDIT_OPERATIONS: EditOperations = {
  readFile: (path) => fsReadFile(path),
  writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
  access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

function canonicalPathKey(absPath: string): string {
  const normalized = resolve(absPath);
  try {
    return realpathSync(normalized);
  } catch {
    return normalized;
  }
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts raw per-file edit entries from a `batch_edit` tool input for guardrail and
 * stale-write inspection before execution. Returns `null` if `files` is malformed.
 */
export function extractBatchEditGuardItems(
  input: Record<string, unknown> | undefined,
): Array<Record<string, unknown>> | null {
  if (!input) return null;
  let rawFiles: unknown = input.files;
  if (typeof rawFiles === "string") {
    try {
      rawFiles = JSON.parse(rawFiles);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) return null;
  const items: Array<Record<string, unknown>> = [];
  for (const item of rawFiles) {
    if (!isPlainRecord(item)) return null;
    items.push(item);
  }
  return items;
}

export function evaluateBatchEditItems<T>(
  input: Record<string, unknown>,
  onMalformed: () => T | null,
  evalItem: (item: Record<string, unknown>) => T | null,
): T | null {
  const items = extractBatchEditGuardItems(input);
  if (!items) return onMalformed();
  for (const item of items) {
    const hit = evalItem(item);
    if (hit) return hit;
  }
  return null;
}

export function extractBatchEditFilePaths(input: unknown): string[] {
  if (!isPlainRecord(input)) return [];
  const items = extractBatchEditGuardItems(input);
  if (!items) return [];
  const paths: string[] = [];
  for (const item of items) {
    const p = typeof item.path === "string" ? item.path : typeof item.file_path === "string" ? item.file_path : "";
    if (p.trim()) paths.push(p);
  }
  return paths;
}

async function withOrderedFileMutationQueues<T>(
  paths: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const uniqueSorted = [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const runAt = (index: number): Promise<T> => {
    const target = uniqueSorted[index];
    if (target === undefined) return fn();
    return withFileMutationQueue(target, () => runAt(index + 1));
  };
  return runAt(0);
}

function validateBatchInputs(files: readonly BatchEditFileInput[]): { failedIndex: number; failedPath?: string; error: string } | null {
  if (!Array.isArray(files) || files.length === 0) {
    return { failedIndex: 0, error: "batch_edit requires at least one file entry in files[]." };
  }
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    if (!entry || typeof entry.path !== "string" || !entry.path.trim()) {
      return { failedIndex: i, error: `batch_edit files[${i}].path must be a non-empty string.` };
    }
    if (!Array.isArray(entry.edits) || entry.edits.length === 0) {
      return {
        failedIndex: i,
        failedPath: entry.path,
        error: `batch_edit files[${i}] ("${entry.path}") must include at least one replacement in edits[].`,
      };
    }
    for (let j = 0; j < entry.edits.length; j += 1) {
      const rep = entry.edits[j];
      if (!rep || typeof rep.oldText !== "string" || typeof rep.newText !== "string") {
        return {
          failedIndex: i,
          failedPath: entry.path,
          error: `batch_edit files[${i}].edits[${j}] ("${entry.path}") must contain string oldText and newText.`,
        };
      }
    }
  }
  return null;
}

function buildFailureResult(params: {
  readonly phase: Exclude<BatchEditPhase, "committed">;
  readonly error: string;
  readonly unwrittenFiles: readonly string[];
  readonly writtenFiles?: readonly string[];
  readonly diffs?: readonly BatchEditFileDiff[];
  readonly failedPath?: string;
  readonly failedIndex?: number;
}): BatchEditResult {
  const written = params.writtenFiles ?? [];
  return {
    ok: false,
    phase: params.phase,
    mutated: written.length > 0,
    mutatedFiles: [...written],
    writtenFiles: written,
    unwrittenFiles: params.unwrittenFiles,
    diffs: params.diffs ?? [],
    failedPath: params.failedPath,
    failedIndex: params.failedIndex,
    error: params.error,
  };
}

async function runPreflightValidation(
  cwd: string,
  files: readonly BatchEditFileInput[],
  validateFile: ExecuteBatchEditOptions["validateFile"],
  signal?: AbortSignal,
): Promise<BatchEditResult | null> {
  if (!validateFile) return null;
  const allPaths = files.map((f) => resolve(cwd, f.path));
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (signal?.aborted) {
      return buildFailureResult({ phase: "preflight", error: "Operation aborted", unwrittenFiles: allPaths, failedPath: file.path, failedIndex: i });
    }
    const reason = await validateFile(file, i);
    if (reason) {
      return buildFailureResult({ phase: "preflight", error: reason, unwrittenFiles: allPaths, failedPath: file.path, failedIndex: i });
    }
  }
  return null;
}

interface StagedPreflightPlan {
  readonly orderedSnapshots: readonly PreflightFileSnapshot[];
  readonly stagedContent: ReadonlyMap<string, string>;
  readonly diffs: readonly BatchEditFileDiff[];
}

async function runInMemoryPreflight(params: {
  readonly cwd: string;
  readonly files: readonly BatchEditFileInput[];
  readonly realOps: EditOperations;
  readonly signal?: AbortSignal;
}): Promise<{ ok: true; plan: StagedPreflightPlan } | { ok: false; result: BatchEditResult }> {
  const { cwd, files, realOps, signal } = params;
  const allPaths = files.map((f) => resolve(cwd, f.path));
  const snapshots = new Map<string, PreflightFileSnapshot>();
  const stagedContent = new Map<string, string>();
  const stagedOrder: string[] = [];
  let currentDisplayPath = "";
  let lastStagedAbsPath = "";

  const dryRunOps: EditOperations = {
    access: (absPath) => realOps.access(absPath),
    readFile: async (absPath) => {
      const key = canonicalPathKey(absPath);
      const alreadyStaged = stagedContent.get(key);
      if (alreadyStaged !== undefined) return Buffer.from(alreadyStaged, "utf-8");
      const buf = await realOps.readFile(absPath);
      if (!snapshots.has(key)) {
        snapshots.set(key, { key, absolutePath: absPath, displayPath: currentDisplayPath || absPath, initialSha256: sha256Buffer(buf) });
      }
      return buf;
    },
    writeFile: async (absPath, content) => {
      const key = canonicalPathKey(absPath);
      if (!stagedContent.has(key)) stagedOrder.push(key);
      stagedContent.set(key, content);
      lastStagedAbsPath = absPath;
    },
  };

  const preflightTool = createEditToolDefinition(cwd, { operations: dryRunOps });
  const pseudoCtx = { cwd } as Parameters<typeof preflightTool.execute>[4];
  const diffs: BatchEditFileDiff[] = [];

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (signal?.aborted) {
      return { ok: false, result: buildFailureResult({ phase: "preflight", error: "Operation aborted", unwrittenFiles: allPaths, failedPath: file.path, failedIndex: i }) };
    }
    currentDisplayPath = file.path;
    lastStagedAbsPath = "";
    try {
      const res = await preflightTool.execute(
        `batch-preflight-${i}`,
        { path: file.path, edits: file.edits.map((e) => ({ oldText: e.oldText, newText: e.newText })) },
        signal,
        undefined,
        pseudoCtx,
      );
      const details = res.details as EditToolDetails | undefined;
      diffs.push({
        path: file.path,
        absolutePath: lastStagedAbsPath || resolve(cwd, file.path),
        editCount: file.edits.length,
        diff: details?.diff ?? "",
        patch: details?.patch ?? "",
        ...(details?.firstChangedLine !== undefined ? { firstChangedLine: details.firstChangedLine } : {}),
      });
    } catch (err) {
      return { ok: false, result: buildFailureResult({ phase: "preflight", error: errorMessage(err), unwrittenFiles: allPaths, failedPath: file.path, failedIndex: i }) };
    }
  }

  const orderedSnapshots = stagedOrder
    .map((key) => snapshots.get(key))
    .filter((snap): snap is PreflightFileSnapshot => snap !== undefined);
  return { ok: true, plan: { orderedSnapshots, stagedContent, diffs } };
}

async function verifyPreflightVersions(
  snapshots: readonly PreflightFileSnapshot[],
  realOps: EditOperations,
  signal?: AbortSignal,
): Promise<BatchEditResult | null> {
  const allAbsPaths = snapshots.map((s) => s.absolutePath);
  if (signal?.aborted) {
    return buildFailureResult({ phase: "version_conflict", error: "Operation aborted before write phase.", unwrittenFiles: allAbsPaths });
  }
  for (let i = 0; i < snapshots.length; i += 1) {
    const snap = snapshots[i]!;
    if (canonicalPathKey(snap.absolutePath) !== snap.key) {
      return buildFailureResult({
        phase: "version_conflict",
        error: `Target path "${snap.displayPath}" changed canonical destination between preflight and write (possible symlink retargeting). No files were written.`,
        unwrittenFiles: allAbsPaths,
        failedPath: snap.displayPath,
        failedIndex: i,
      });
    }
    try {
      const latestBuf = await realOps.readFile(snap.absolutePath);
      if (sha256Buffer(latestBuf) !== snap.initialSha256) {
        return buildFailureResult({
          phase: "version_conflict",
          error: `File "${snap.displayPath}" changed on disk between preflight and write. No files were written; re-read and retry.`,
          unwrittenFiles: allAbsPaths,
          failedPath: snap.displayPath,
          failedIndex: i,
        });
      }
    } catch (err) {
      return buildFailureResult({
        phase: "version_conflict",
        error: `Could not verify file "${snap.displayPath}" before write: ${errorMessage(err)}. No files were written.`,
        unwrittenFiles: allAbsPaths,
        failedPath: snap.displayPath,
        failedIndex: i,
      });
    }
  }
  return null;
}

async function commitStagedFiles(
  plan: StagedPreflightPlan,
  realOps: EditOperations,
  signal?: AbortSignal,
): Promise<BatchEditResult> {
  const writtenFiles: string[] = [];
  const { orderedSnapshots, stagedContent, diffs } = plan;
  for (let i = 0; i < orderedSnapshots.length; i += 1) {
    const snap = orderedSnapshots[i]!;
    const content = stagedContent.get(snap.key);
    if (content === undefined) continue;
    if (signal?.aborted) {
      const phase: Exclude<BatchEditPhase, "committed"> = writtenFiles.length === 0 ? "version_conflict" : "write";
      return buildFailureResult({
        phase,
        error: writtenFiles.length === 0 ? "Operation aborted before write phase." : "Operation aborted during write phase.",
        writtenFiles,
        unwrittenFiles: orderedSnapshots.slice(i).map((s) => s.absolutePath),
        diffs: writtenFiles.length === 0 ? [] : diffs,
        failedPath: snap.displayPath,
        failedIndex: i,
      });
    }
    try {
      await realOps.writeFile(snap.absolutePath, content);
      writtenFiles.push(snap.absolutePath);
    } catch (err) {
      return buildFailureResult({
        phase: "write",
        error: errorMessage(err),
        writtenFiles,
        unwrittenFiles: orderedSnapshots.slice(i).map((s) => s.absolutePath),
        diffs,
        failedPath: snap.displayPath,
        failedIndex: i,
      });
    }
  }
  return { ok: true, phase: "committed", mutated: writtenFiles.length > 0, mutatedFiles: [...writtenFiles], writtenFiles, unwrittenFiles: [], diffs };
}

/**
 * Two-phase cross-file edit engine built directly on Pi's exported `createEditToolDefinition`,
 * `EditOperations`, and `withFileMutationQueue`:
 * 1. In-memory preflight (0 disk writes): validates every file and runs Pi's exact edit matching
 *    and unified diff generation against virtualized `EditOperations`, capturing initial content hashes.
 * 2. Serialized version check & write: acquires sorted per-file mutation queues, re-verifies every
 *    file's canonical path (local fs) and content hash BEFORE the first write, then commits sequentially
 *    and reports partial writes accurately if an I/O error occurs mid-commit.
 */
export async function executeBatchEditPreflight(options: ExecuteBatchEditOptions): Promise<BatchEditResult> {
  const { cwd, files, signal, validateFile } = options;
  const realOps = options.operations ?? DEFAULT_LOCAL_EDIT_OPERATIONS;

  const inputError = validateBatchInputs(files);
  if (inputError) {
    return buildFailureResult({
      phase: "preflight",
      error: inputError.error,
      unwrittenFiles: files
        .map((f) => (typeof f?.path === "string" && f.path.trim() ? resolve(cwd, f.path) : ""))
        .filter(Boolean),
      failedPath: inputError.failedPath,
      failedIndex: inputError.failedIndex,
    });
  }

  const validationFailure = await runPreflightValidation(cwd, files, validateFile, signal);
  if (validationFailure) return validationFailure;

  const preflight = await runInMemoryPreflight({ cwd, files, realOps, signal });
  if (!preflight.ok) return preflight.result;

  const lockPaths = preflight.plan.orderedSnapshots.map((snap) => snap.absolutePath);
  return withOrderedFileMutationQueues(lockPaths, async () => {
    const conflict = await verifyPreflightVersions(preflight.plan.orderedSnapshots, realOps, signal);
    if (conflict) return conflict;
    return commitStagedFiles(preflight.plan, realOps, signal);
  });
}

export function formatBatchEditSummary(result: BatchEditResult): string {
  const safeError = result.error ? sanitizeTerminalMultilineText(redactHighConfidenceSecrets(result.error).text) : undefined;
  const safeFailedPath = result.failedPath ? sanitizeTerminalInlineText(result.failedPath) : undefined;
  if (result.ok) {
    const fileLines = result.diffs.map((d) => `- ${sanitizeTerminalInlineText(d.path)} (${d.editCount} replacement${d.editCount === 1 ? "" : "s"})`);
    return `[batch_edit] Preflight verified and committed ${result.writtenFiles.length} file(s):\n${fileLines.join("\n")}`;
  }
  if (result.phase === "preflight") {
    return (
      `[batch_edit] Preflight failed${safeFailedPath ? ` on "${safeFailedPath}"` : ""} — 0 files written to disk.\n` +
      `Reason: ${safeError ?? "Unknown preflight error."}`
    );
  }
  if (result.phase === "version_conflict") {
    return (
      `[batch_edit] Version conflict detected${safeFailedPath ? ` on "${safeFailedPath}"` : ""} before write — 0 files written to disk.\n` +
      `Reason: ${safeError ?? "File changed on disk after preflight."}`
    );
  }
  const writtenSection =
    result.writtenFiles.length > 0
      ? `Already written (${result.writtenFiles.length}):\n${result.writtenFiles.map((f) => `- ${sanitizeTerminalInlineText(f)}`).join("\n")}`
      : "Already written (0): none";
  const unwrittenSection =
    result.unwrittenFiles.length > 0
      ? `Not written (${result.unwrittenFiles.length}):\n${result.unwrittenFiles.map((f) => `- ${sanitizeTerminalInlineText(f)}`).join("\n")}`
      : "Not written (0): none";
  return (
    `[batch_edit] Partial write failure${safeFailedPath ? ` on "${safeFailedPath}"` : ""} (cross-file writes are not atomic; inspect written files or use /rewind).\n` +
    `Reason: ${safeError ?? "Write I/O error."}\n` +
    `${writtenSection}\n` +
    `${unwrittenSection}`
  );
}
