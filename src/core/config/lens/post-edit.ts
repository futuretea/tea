import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type LensCheckData, type LensConfidence, type LensResponseEnvelope, TeaLensClient, TeaLensError } from "./client.js";
import { isSupportedLensFilePath } from "./env.js";
import { formatPostEditDeltaBlock } from "./format.js";

export const POST_EDIT_LENS_WAIT_MS = 800;
export const POST_EDIT_LENS_FOLLOWUP_WAIT_MS = 6_000;
export const POST_EDIT_LENS_MAX_ITEMS = 10;
export const LENS_DELAYED_DIAGNOSTICS_MESSAGE_TYPE = "tea-lens-diagnostics-delayed" as const;
export const LENS_UNVERIFIED_MESSAGE_TYPE = "tea-lens-unverified" as const;

export type LensPostEditStatus = "clean" | "issues" | "delayed" | "unavailable";

export interface LensPostEditOutcome {
  readonly status: LensPostEditStatus;
  readonly filePath: string;
  readonly block: string | null;
  readonly errorCount?: number;
  readonly introducedCount?: number;
  readonly backend?: string;
  readonly confidence?: LensConfidence;
  readonly reason?: string;
  readonly envelope?: LensResponseEnvelope<LensCheckData>;
}

export interface LensUnverifiedFileNotice {
  readonly filePath: string;
  readonly editVersion: number;
  readonly status: "pending" | "delayed" | "unavailable";
  readonly reason?: string;
}

export interface LensDelayedDeliveryPayload {
  readonly filePath: string;
  readonly editVersion: number;
  readonly block: string;
  readonly errorCount: number;
  readonly backend?: string;
}

function sanitizeInlineReason(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const redacted = redactHighConfidenceSecrets(raw).text;
  const clean = sanitizeTerminalInlineText(redacted);
  return clean ? clean.slice(0, 180) : undefined;
}

export function canonicalizeLensFilePath(cwd: string, rawPath: string): string {
  const abs = resolve(cwd, rawPath.trim());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function classifyLensCheckEnvelope(
  res: Awaited<ReturnType<Pick<TeaLensClient, "check">["check"]>>,
  absPath: string,
  waitMs: number,
  onDiagnosticsObserved?: (errorCount: number, backend?: string) => void,
): LensPostEditOutcome {
  if (res.data.deferred) {
    return {
      status: "delayed",
      filePath: absPath,
      block: null,
      backend: res.backend,
      confidence: res.confidence,
      reason: `LSP diagnostics delayed (>${waitMs}ms)`,
      envelope: res,
    };
  }
  onDiagnosticsObserved?.(res.data.error_count, res.backend);
  const block = formatPostEditDeltaBlock(res);
  return {
    status: block ? "issues" : "clean",
    filePath: absPath,
    block,
    errorCount: res.data.error_count,
    introducedCount: block ? res.data.introduced.length : 0,
    backend: res.backend,
    confidence: res.confidence,
    envelope: res,
  };
}

function classifyLensCheckError(
  err: unknown,
  absPath: string,
  aborted: boolean,
): LensPostEditOutcome {
  if (aborted || (err instanceof TeaLensError && err.category === "aborted")) {
    return { status: "unavailable", filePath: absPath, block: null, reason: "diagnostics aborted" };
  }
  if (err instanceof TeaLensError && err.category === "ipc_timeout") {
    return {
      status: "delayed",
      filePath: absPath,
      block: null,
      reason: sanitizeInlineReason(err.message) ?? "timed out waiting for tea-lens daemon",
    };
  }
  const rawReason = err instanceof Error ? err.message : String(err);
  return {
    status: "unavailable",
    filePath: absPath,
    block: null,
    reason: sanitizeInlineReason(rawReason) ?? "tea-lens unavailable",
  };
}

/**
 * Runs a single post-edit delta check and classifies the result explicitly into
 * `clean`, `issues`, `delayed` (LSP >waitMs or ipc_timeout), or `unavailable` (error/offline).
 */
export async function evaluateLensPostEditDiagnostics(params: {
  readonly client: Pick<TeaLensClient, "check">;
  readonly cwd: string;
  readonly sessionId: string;
  readonly filePath: string;
  readonly waitMs?: number;
  readonly signal?: AbortSignal;
  readonly onDiagnosticsObserved?: (errorCount: number, backend?: string) => void;
}): Promise<LensPostEditOutcome> {
  const trimmed = params.filePath.trim();
  const absPath = trimmed ? canonicalizeLensFilePath(params.cwd, trimmed) : "";
  if (!trimmed || !isSupportedLensFilePath(trimmed)) {
    return { status: "clean", filePath: absPath, block: null };
  }
  if (params.signal?.aborted) {
    return { status: "unavailable", filePath: absPath, block: null, reason: "diagnostics aborted" };
  }
  const waitMs = params.waitMs ?? POST_EDIT_LENS_WAIT_MS;
  try {
    const res = await params.client.check(
      params.cwd,
      {
        files: [absPath],
        delta: true,
        quiet_when_clean: true,
        wait_ms: waitMs,
        max_items: POST_EDIT_LENS_MAX_ITEMS,
        session_id: params.sessionId,
        autostart: false,
      },
      params.signal,
    );
    if (params.signal?.aborted) {
      return { status: "unavailable", filePath: absPath, block: null, reason: "diagnostics aborted" };
    }
    return classifyLensCheckEnvelope(res, absPath, waitMs, params.onDiagnosticsObserved);
  } catch (err) {
    return classifyLensCheckError(err, absPath, Boolean(params.signal?.aborted));
  }
}

interface FileVerificationRecord {
  readonly sessionId: string;
  readonly branchKey: string;
  readonly filePath: string;
  editVersion: number;
  status: "pending" | LensPostEditStatus;
  reason?: string;
  inFlightVersion?: number;
  deliveredVersion?: number;
  reportedUnverifiedVersion?: number;
  abortController?: AbortController;
}

const MAX_TRACKED_VERIFICATIONS = 256;

function makeScopeKey(sessionId: string, branchKey: string, filePath: string): string {
  return `${sessionId}\0${branchKey}\0${filePath}`;
}

/**
 * Tracks post-edit verification state per (session, branch, file, editVersion):
 * deduplicates concurrent/repeat follow-up checks, aborts & discards stale results
 * from superseded edits or branch switches, and reports unverified files on settlement.
 */
export class LensEditVerificationTracker {
  private readonly records = new Map<string, FileVerificationRecord>();

  recordEdit(
    sessionId: string,
    branchKey: string,
    filePath: string,
  ): { readonly scopeKey: string; readonly filePath: string; readonly editVersion: number } {
    const scopeKey = makeScopeKey(sessionId, branchKey, filePath);
    const existing = this.records.get(scopeKey);
    if (existing) {
      existing.abortController?.abort();
      existing.abortController = undefined;
      existing.editVersion += 1;
      existing.status = "pending";
      existing.reason = undefined;
      existing.inFlightVersion = undefined;
      this.records.delete(scopeKey);
      this.records.set(scopeKey, existing);
      return { scopeKey, filePath, editVersion: existing.editVersion };
    }
    const created: FileVerificationRecord = {
      sessionId,
      branchKey,
      filePath,
      editVersion: 1,
      status: "pending",
    };
    this.records.set(scopeKey, created);
    if (this.records.size > MAX_TRACKED_VERIFICATIONS) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) {
        this.records.get(oldestKey)?.abortController?.abort();
        this.records.delete(oldestKey);
      }
    }
    return { scopeKey, filePath, editVersion: 1 };
  }

  isCurrent(scopeKey: string, editVersion: number): boolean {
    const rec = this.records.get(scopeKey);
    return Boolean(rec && rec.editVersion === editVersion);
  }

  tryStartFollowUp(scopeKey: string, editVersion: number, parentSignal?: AbortSignal): AbortSignal | null {
    const rec = this.records.get(scopeKey);
    if (!rec || rec.editVersion !== editVersion) return null;
    if (rec.inFlightVersion === editVersion || rec.deliveredVersion === editVersion) return null;
    if (parentSignal?.aborted) return null;

    const controller = new AbortController();
    if (parentSignal) {
      const onAbort = () => controller.abort(parentSignal.reason);
      parentSignal.addEventListener("abort", onAbort, { once: true });
      controller.signal.addEventListener("abort", () => parentSignal.removeEventListener("abort", onAbort), { once: true });
    }
    rec.inFlightVersion = editVersion;
    rec.abortController = controller;
    return controller.signal;
  }

  recordOutcome(
    scopeKey: string,
    editVersion: number,
    outcome: LensPostEditOutcome,
  ): { readonly accepted: boolean; readonly shouldDeliver: boolean; readonly block: string | null } {
    const rec = this.records.get(scopeKey);
    if (!rec || rec.editVersion !== editVersion) {
      return { accepted: false, shouldDeliver: false, block: null };
    }
    if (rec.inFlightVersion === editVersion) {
      rec.inFlightVersion = undefined;
      rec.abortController = undefined;
    }
    rec.status = outcome.status;
    rec.reason = outcome.reason;

    if (outcome.status === "issues" && outcome.block) {
      if (rec.deliveredVersion === editVersion) {
        return { accepted: true, shouldDeliver: false, block: null };
      }
      rec.deliveredVersion = editVersion;
      return { accepted: true, shouldDeliver: true, block: outcome.block };
    }
    return { accepted: true, shouldDeliver: false, block: null };
  }

  consumeUnverifiedForScope(sessionId: string, branchKey: string): LensUnverifiedFileNotice[] {
    const out: LensUnverifiedFileNotice[] = [];
    for (const rec of this.records.values()) {
      if (rec.sessionId !== sessionId || rec.branchKey !== branchKey) continue;
      if (rec.status === "clean" || rec.status === "issues") continue;
      if (rec.reportedUnverifiedVersion === rec.editVersion) continue;
      rec.reportedUnverifiedVersion = rec.editVersion;
      out.push({
        filePath: rec.filePath,
        editVersion: rec.editVersion,
        status: rec.status,
        ...(rec.reason ? { reason: rec.reason } : {}),
      });
    }
    return out;
  }

  listPendingForScope(sessionId: string, branchKey: string): LensUnverifiedFileNotice[] {
    const out: LensUnverifiedFileNotice[] = [];
    for (const rec of this.records.values()) {
      if (rec.sessionId !== sessionId || rec.branchKey !== branchKey) continue;
      if (rec.status === "clean" || rec.status === "issues") continue;
      out.push({
        filePath: rec.filePath,
        editVersion: rec.editVersion,
        status: rec.status,
        ...(rec.reason ? { reason: rec.reason } : {}),
      });
    }
    return out;
  }

  invalidateBranch(sessionId: string, branchKey: string): void {
    for (const [key, rec] of this.records) {
      if (rec.sessionId === sessionId && rec.branchKey === branchKey) {
        rec.abortController?.abort();
        this.records.delete(key);
      }
    }
  }

  clear(): void {
    for (const rec of this.records.values()) {
      rec.abortController?.abort();
    }
    this.records.clear();
  }
}

export function formatDelayedLensDeliveryMessage(items: readonly LensDelayedDeliveryPayload[]): string {
  const lines = [
    `[tea-lens-diagnostics] Delayed post-edit LSP diagnostics arrived for ${items.length} file(s):`,
  ];
  for (const item of items) {
    lines.push(`File: ${sanitizeTerminalInlineText(item.filePath)} (v${item.editVersion})`);
    lines.push(item.block);
  }
  return lines.join("\n");
}

export function formatUnverifiedLensSettlementNotice(items: readonly LensUnverifiedFileNotice[]): string {
  const lines = [
    `[${LENS_UNVERIFIED_MESSAGE_TYPE}] Post-edit LSP verification did not complete for ${items.length} modified file(s):`,
  ];
  for (const item of items) {
    const safeFile = sanitizeTerminalInlineText(item.filePath);
    const detail = item.reason ? ` — ${sanitizeInlineReason(item.reason) ?? item.status}` : "";
    lines.push(`- ${safeFile} (v${item.editVersion}: ${item.status}${detail})`);
  }
  lines.push("Run `lens check` (or project tests/typecheck) to verify before assuming clean.");
  return lines.join("\n");
}
