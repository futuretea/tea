import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_ARCHIVE_FILE_CHARS,
  MAX_ARCHIVE_STORE_BYTES,
  MAX_ARCHIVE_VALUE_CHARS,
  compactionArchiveRoot,
  pruneCompactionArchiveStore,
  sanitizeArchiveSessionId,
} from "../../../core/config/compaction/archive.js";
import { writeFileExclusive } from "../../../core/fs-atomic.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { ShakePlan, ShakePlannedItem } from "../../../core/guard/shake/types.js";

export interface ShakeRecoveryArchiveResult {
  readonly path: string;
  readonly regionCount: number;
  readonly bytes: number;
  readonly truncated: boolean;
}

export interface PlannedShakeArchiveTarget {
  readonly path: string;
  readonly fileName: string;
  readonly createdAt: Date;
}

const SAFE_ARCHIVE_FILENAME_RE = /^shake-[A-Za-z0-9_-]+\.md$/;

/**
 * Computes a deterministic candidate recovery archive target without touching the filesystem,
 * allowing callers to verify post-archive token budgets before writing any file.
 */
export function planShakeRecoveryArchiveTarget(
  teaHome: string,
  sessionId: string,
  createdAt: Date = new Date(),
): PlannedShakeArchiveTarget {
  const root = compactionArchiveRoot(teaHome);
  const sessionDir = join(root, sanitizeArchiveSessionId(sessionId));
  const stamp = createdAt.toISOString().replace(/[:.]/g, "-");
  const fileName = `shake-${stamp}-${randomUUID().slice(0, 8)}.md`;
  return {
    path: join(sessionDir, fileName),
    fileName,
    createdAt,
  };
}

function buildSafeFence(text: string): string {
  let longest = 2;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  return "`".repeat(longest + 1);
}

function ensureNoSymlinkDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") return false;
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  }
}

function sanitizeHeader(raw: string): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  return sanitizeTerminalInlineText(redacted).replace(/[\r\n`]+/g, " ").trim();
}

const prunePendingRoots = new Set<string>();

function scheduleArchivePrune(root: string, maxStoreBytes: number): void {
  if (prunePendingRoots.has(root)) return;
  prunePendingRoots.add(root);
  setTimeout(() => {
    prunePendingRoots.delete(root);
    try {
      pruneCompactionArchiveStore(root, maxStoreBytes);
    } catch (err) {
      void err;
    }
  }, 0).unref?.();
}

export function planNeedsRecoveryArchive(plan: ShakePlan): boolean {
  return plan.items.some((item) => item.regionNumber > 0 && item.region.originalText.length > 0);
}

function renderShakeArchiveSection(item: ShakePlannedItem): { readonly chunk: string; readonly truncated: boolean } {
  // Always redact full multi-line secrets BEFORE applying per-region size caps.
  const redacted = redactHighConfidenceSecrets(item.region.originalText).text;
  let body = redacted;
  let truncated = false;
  if (body.length > MAX_ARCHIVE_VALUE_CHARS) {
    truncated = true;
    const omitted = redacted.length - MAX_ARCHIVE_VALUE_CHARS;
    body = `${body.slice(0, MAX_ARCHIVE_VALUE_CHARS)}\n[ARCHIVE TRUNCATED: ${omitted} more chars omitted]`;
  }
  const fence = buildSafeFence(body);
  const label = sanitizeHeader(item.region.label) || item.region.kind;
  const metaParts: string[] = [
    `kind: ${item.region.kind}`,
    `action: ${item.level}`,
    `~${item.region.tokens} tok`,
  ];
  if (item.region.deadWeightReason) metaParts.push(`dead: ${item.region.deadWeightReason}`);
  if (item.region.targetPath) metaParts.push(`path: ${sanitizeHeader(item.region.targetPath)}`);

  const chunk =
    `## Region #${item.regionNumber} — ${label}\n\n` +
    `(${metaParts.join(" · ")})\n\n` +
    `${fence}\n${body}\n${fence}\n\n`;
  return { chunk, truncated };
}

export function renderShakeRecoveryArchive(
  plan: ShakePlan,
  sessionId: string,
  createdAt: Date,
): { readonly text: string; readonly regionCount: number; readonly truncated: boolean } {
  const recoverable = plan.items.filter((item) => item.regionNumber > 0 && item.region.originalText.length > 0);
  const chunks: string[] = [];
  let bodySize = 0;
  let truncated = false;
  let written = 0;

  for (const item of recoverable) {
    if (bodySize > MAX_ARCHIVE_FILE_CHARS) {
      truncated = true;
      chunks.push(
        `## [ARCHIVE TRUNCATED]\n\nReached ${MAX_ARCHIVE_FILE_CHARS}-char cap; remaining ${recoverable.length - written} region(s) were not archived.\n`,
      );
      break;
    }
    const sec = renderShakeArchiveSection(item);
    chunks.push(sec.chunk);
    bodySize += sec.chunk.length;
    if (sec.truncated) truncated = true;
    written += 1;
  }

  const safeId = sanitizeArchiveSessionId(sessionId);
  const header =
    `# Shake recovery archive — session ${safeId}\n\n` +
    `Archived ${createdAt.toISOString()}: redacted original text of ${written} shaken region(s) (mode: ${plan.mode}, freed ~${plan.tokensFreed} tok).\n` +
    `Sections are \`## Region #N — ...\`; read with offset/limit or grep for paths/symbols to recover exact details.\n` +
    (truncated ? `NOTE: parts of this archive were cut by size caps; every cut is marked "ARCHIVE TRUNCATED".\n` : "") +
    `\n---\n\n`;

  return { text: header + chunks.join(""), regionCount: written, truncated };
}

/**
 * Best-effort writes a secret-redacted, 0600-permissioned recovery Markdown file under the
 * shared `<teaHome>/compaction-archive/<sessionId>/` store. Never throws.
 */
export function writeShakeRecoveryArchive(opts: {
  readonly teaHome: string;
  readonly sessionId: string;
  readonly plan: ShakePlan;
  readonly maxStoreBytes?: number;
  readonly fileName?: string;
  readonly createdAt?: Date;
}): ShakeRecoveryArchiveResult | null {
  if (!planNeedsRecoveryArchive(opts.plan)) return null;
  try {
    const root = compactionArchiveRoot(opts.teaHome);
    const sessionDir = join(root, sanitizeArchiveSessionId(opts.sessionId));
    if (!ensureNoSymlinkDir(opts.teaHome) || !ensureNoSymlinkDir(root) || !ensureNoSymlinkDir(sessionDir)) {
      return null;
    }
    const createdAt = opts.createdAt ?? new Date();
    const rendered = renderShakeRecoveryArchive(opts.plan, opts.sessionId, createdAt);
    if (rendered.regionCount === 0) return null;
    const fileName =
      opts.fileName && SAFE_ARCHIVE_FILENAME_RE.test(opts.fileName)
        ? opts.fileName
        : planShakeRecoveryArchiveTarget(opts.teaHome, opts.sessionId, createdAt).fileName;
    const filePath = join(sessionDir, fileName);
    writeFileExclusive(filePath, rendered.text, 0o600);
    scheduleArchivePrune(root, opts.maxStoreBytes ?? MAX_ARCHIVE_STORE_BYTES);
    return {
      path: filePath,
      regionCount: rendered.regionCount,
      bytes: Buffer.byteLength(rendered.text, "utf8"),
      truncated: rendered.truncated,
    };
  } catch (err) {
    void err;
    return null;
  }
}
