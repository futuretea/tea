import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { writeFileExclusive } from "../../fs-atomic.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

export const COMPACTION_ARCHIVES_TAG = "compaction_archives";
export const MAX_ARCHIVE_VALUE_CHARS = 2 * 1024 * 1024;
export const MAX_ARCHIVE_FILE_CHARS = 32 * 1024 * 1024;
export const MAX_ARCHIVE_STORE_BYTES = 256 * 1024 * 1024;
export const MAX_RENDERED_ARCHIVE_REFS = 3;

const BINARY_KEYS = new Set(["data", "image", "base64", "url", "file_data", "bytes"]);
const ARCHIVE_LINE_RE = /^- `([^`]+)` \((\d+) messages?\)/;

export interface CompactionArchiveRef {
  readonly path: string;
  readonly messageCount: number;
}

export interface CompactionArchiveResult extends CompactionArchiveRef {
  readonly bytes: number;
  readonly truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compactionArchiveRoot(teaHome: string): string {
  return join(teaHome, "compaction-archive");
}

export function sanitizeArchiveSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "unknown";
}

function looksBinary(key: string, value: string): boolean {
  if (value.length <= 4_000) return false;
  if (value.startsWith("data:") && value.includes(";base64,")) return true;
  return BINARY_KEYS.has(key) && /^[A-Za-z0-9+/=\-_]+$/.test(value.slice(0, 256));
}

function safeStringify(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(
      value,
      (key, v) => (typeof v === "string" && looksBinary(key, v) ? `[binary data omitted from archive: ${v.length} chars]` : v),
      2,
    );
  } catch {
    return String(value);
  }
}

function buildSafeFence(text: string): string {
  let longest = 2;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  return "`".repeat(longest + 1);
}

class ArchiveWriter {
  private readonly chunks: string[] = [];
  private size = 0;
  truncated = false;

  get length(): number {
    return this.size;
  }

  push(text: string): void {
    this.chunks.push(text);
    this.size += text.length;
  }

  /** Redacts full multi-line secrets BEFORE applying per-value truncation. */
  value(label: string, raw: string): void {
    const redacted = redactHighConfidenceSecrets(raw).text;
    let text = redacted;
    if (text.length > MAX_ARCHIVE_VALUE_CHARS) {
      this.truncated = true;
      const omitted = redacted.length - MAX_ARCHIVE_VALUE_CHARS;
      text = `${text.slice(0, MAX_ARCHIVE_VALUE_CHARS)}\n[ARCHIVE TRUNCATED: ${omitted} more chars of this ${label} were not archived]`;
    }
    const fence = buildSafeFence(text);
    this.push(`${fence}\n${text}\n${fence}\n\n`);
  }

  toString(): string {
    return this.chunks.join("");
  }
}

function sanitizeArchiveHeaderToken(raw: string): string {
  const redacted = redactHighConfidenceSecrets(raw).text;
  return sanitizeTerminalInlineText(redacted).replace(/[\r\n`]+/g, " ").trim();
}

function writePayload(w: ArchiveWriter, label: string, value: unknown): void {
  if (typeof value === "string") {
    w.value(label, looksBinary("", value) ? `[binary data omitted from archive: ${value.length} chars]` : value);
    return;
  }
  if (isRecord(value)) {
    const rawFields: Array<[string, string]> = [];
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && !looksBinary(k, v) && (v.includes("\n") || v.length > 200)) {
        rawFields.push([k, v]);
      } else {
        rest[k] = v;
      }
    }
    if (rawFields.length > 0) {
      if (Object.keys(rest).length > 0) w.value(label, safeStringify(rest));
      for (const [k, v] of rawFields) {
        const safeKey = sanitizeArchiveHeaderToken(k) || "field";
        w.push(`${label} \`${safeKey}\`:\n\n`);
        w.value(`${label} field "${safeKey}"`, v);
      }
      return;
    }
  }
  w.value(label, safeStringify(value));
}

function writeToolCallBlock(w: ArchiveWriter, part: Record<string, unknown>, index: number): void {
  const name = typeof part.name === "string" ? sanitizeArchiveHeaderToken(part.name) || "tool" : "tool";
  const safeId = typeof part.id === "string" ? sanitizeArchiveHeaderToken(part.id) : "";
  const id = safeId ? `, call \`${safeId}\`` : "";
  w.push(`### tool call: ${name} (part ${index}${id})\n\n`);
  writePayload(w, "tool input", part.arguments ?? part.input);
}

function writeContentBlock(w: ArchiveWriter, part: unknown, index: number): void {
  if (!isRecord(part)) {
    w.value(`part ${index}`, safeStringify(part));
    return;
  }
  const type = typeof part.type === "string" ? sanitizeArchiveHeaderToken(part.type) || "part" : "part";
  if (type === "text" && typeof part.text === "string") {
    if (part.text) w.value("text", part.text);
    return;
  }
  if (type === "thinking" && typeof part.thinking === "string") {
    if (part.thinking) {
      w.push(`### thinking (part ${index})\n\n`);
      w.value("thinking", part.thinking);
    }
    return;
  }
  if (type === "toolCall") {
    writeToolCallBlock(w, part, index);
    return;
  }
  if (type === "image" || type === "file") {
    const safeMime = typeof part.mimeType === "string" ? sanitizeArchiveHeaderToken(part.mimeType) : "";
    const mime = safeMime ? ` (${safeMime})` : "";
    w.push(`[${type}${mime}]\n\n`);
    return;
  }
  w.push(`### ${type} (part ${index})\n\n`);
  w.value(type, safeStringify(part));
}

function writeMessage(w: ArchiveWriter, msg: unknown, index: number): void {
  if (!isRecord(msg)) {
    w.push(`## [${index}] ENTRY\n\n`);
    w.value("entry", safeStringify(msg));
    return;
  }
  const role = typeof msg.role === "string" ? sanitizeArchiveHeaderToken(msg.role) || "unknown" : "unknown";
  if (role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? sanitizeArchiveHeaderToken(msg.toolName) || "tool" : "tool";
    const safeCallId = typeof msg.toolCallId === "string" ? sanitizeArchiveHeaderToken(msg.toolCallId) : "";
    const callId = safeCallId ? `, call \`${safeCallId}\`` : "";
    const status = msg.isError === true ? ", error" : "";
    w.push(`## [${index}] TOOL_RESULT · ${toolName}${callId}${status}\n\n`);
  } else {
    w.push(`## [${index}] ${role.toUpperCase()}\n\n`);
  }

  if (typeof msg.content === "string") {
    if (msg.content) w.value("text", msg.content);
    return;
  }
  if (Array.isArray(msg.content)) {
    for (let i = 0; i < msg.content.length; i += 1) {
      writeContentBlock(w, msg.content[i], i);
    }
    return;
  }
  w.value("message", safeStringify(msg));
}

export function renderCompactionArchive(
  messages: readonly unknown[],
  info: {
    readonly sessionId: string;
    readonly seq: number;
    readonly createdAt: Date;
    readonly previous: readonly CompactionArchiveRef[];
  },
): { readonly text: string; readonly truncated: boolean } {
  const w = new ArchiveWriter();
  for (let i = 0; i < messages.length; i += 1) {
    if (w.length > MAX_ARCHIVE_FILE_CHARS) {
      w.truncated = true;
      w.push(
        `## [ARCHIVE TRUNCATED]\n\nThe archive reached its ${MAX_ARCHIVE_FILE_CHARS}-char cap; the remaining ${messages.length - i} message(s) were NOT archived.\n`,
      );
      break;
    }
    writeMessage(w, messages[i], i + 1);
  }
  const safeId = sanitizeArchiveSessionId(info.sessionId);
  const header =
    `# Compaction archive #${info.seq} — session ${safeId}\n\n` +
    `Archived ${info.createdAt.toISOString()}: redacted original text of the ${messages.length} message(s) folded by this compaction, in order.\n` +
    `Sections are \`## [n] ROLE\`; grep for paths, commands, or error strings, or read with offset/limit.\n` +
    (w.truncated ? `NOTE: parts of this archive were cut by size caps; every cut is marked "ARCHIVE TRUNCATED".\n` : "") +
    (info.previous.length > 0
      ? `Earlier compactions of this session are archived in:\n${info.previous.map((a) => `- \`${a.path}\` (${a.messageCount} messages)`).join("\n")}\n`
      : "") +
    `\n---\n\n`;
  return { text: header + w.toString(), truncated: w.truncated };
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

function nextArchiveSeq(dir: string): number {
  let max = 0;
  try {
    for (const name of readdirSync(dir)) {
      const m = /^(\d+)-/.exec(name);
      if (m?.[1]) max = Math.max(max, Number(m[1]));
    }
  } catch (err) {
    void err;
  }
  return max + 1;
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

function collectRegularArchiveFilesInDir(
  dirPath: string,
  out: Array<{ full: string; mtimeMs: number; size: number }>,
): void {
  let names: string[];
  try {
    const dst = lstatSync(dirPath);
    if (dst.isSymbolicLink() || !dst.isDirectory()) return;
    names = readdirSync(dirPath);
  } catch (err) {
    void err;
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const full = join(dirPath, name);
    try {
      const st = lstatSync(full);
      if (!st.isSymbolicLink() && st.isFile()) out.push({ full, mtimeMs: st.mtimeMs, size: st.size });
    } catch (err) {
      void err;
    }
  }
}

export function pruneCompactionArchiveStore(root: string, maxStoreBytes = MAX_ARCHIVE_STORE_BYTES): number {
  let sessionDirs: string[];
  try {
    const st = lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
    sessionDirs = readdirSync(root);
  } catch (err) {
    void err;
    return 0;
  }
  const files: Array<{ full: string; mtimeMs: number; size: number }> = [];
  for (const dirName of sessionDirs) {
    collectRegularArchiveFilesInDir(join(root, dirName), files);
  }
  let total = files.reduce((sum, f) => sum + f.size, 0);
  if (total <= maxStoreBytes) return 0;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  const touchedDirs = new Set<string>();
  for (const f of files) {
    if (total <= maxStoreBytes) break;
    try {
      unlinkSync(f.full);
      total -= f.size;
      removed += 1;
      touchedDirs.add(dirname(f.full));
    } catch (err) {
      void err;
    }
  }
  for (const dir of touchedDirs) {
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch (err) {
      void err;
    }
  }
  return removed;
}

/**
 * Best-effort writes a secret-redacted, 0600-permissioned Markdown transcript of compacted
 * messages under `<teaHome>/compaction-archive/<sessionId>/`. Never throws.
 */
export function writeCompactionArchive(opts: {
  readonly teaHome: string;
  readonly sessionId: string;
  readonly messages: readonly unknown[];
  readonly previous?: readonly CompactionArchiveRef[];
  readonly maxStoreBytes?: number;
}): CompactionArchiveResult | null {
  if (opts.messages.length === 0) return null;
  try {
    const root = compactionArchiveRoot(opts.teaHome);
    const sessionDir = join(root, sanitizeArchiveSessionId(opts.sessionId));
    if (!ensureNoSymlinkDir(opts.teaHome) || !ensureNoSymlinkDir(root) || !ensureNoSymlinkDir(sessionDir)) {
      return null;
    }
    const seq = nextArchiveSeq(sessionDir);
    const createdAt = new Date();
    const { text, truncated } = renderCompactionArchive(opts.messages, {
      sessionId: opts.sessionId,
      seq,
      createdAt,
      previous: opts.previous ?? [],
    });
    const stamp = createdAt.toISOString().replace(/[:.]/g, "-");
    const baseName = `${String(seq).padStart(4, "0")}-${stamp}`;
    let filePath = join(sessionDir, `${baseName}.md`);
    try {
      writeFileExclusive(filePath, text, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw err;
      filePath = join(sessionDir, `${baseName}-${randomUUID().slice(0, 8)}.md`);
      writeFileExclusive(filePath, text, 0o600);
    }
    scheduleArchivePrune(root, opts.maxStoreBytes ?? MAX_ARCHIVE_STORE_BYTES);
    return {
      path: filePath,
      messageCount: opts.messages.length,
      bytes: Buffer.byteLength(text, "utf8"),
      truncated,
    };
  } catch (err) {
    void err;
    return null;
  }
}

function nextFenceState(trimmedLine: string, activeFence: string | null): string | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmedLine);
  if (!match?.[1]) return activeFence;
  const marker = match[1];
  const rest = match[2] ?? "";
  if (!activeFence) return marker;
  if (marker[0] === activeFence[0] && marker.length >= activeFence.length && rest.trim() === "") {
    return null;
  }
  return activeFence;
}

export function dedupeArchiveRefs(refs: readonly CompactionArchiveRef[]): CompactionArchiveRef[] {
  const seen = new Set<string>();
  const out: CompactionArchiveRef[] = [];
  for (const ref of refs) {
    if (!ref.path || seen.has(ref.path)) continue;
    seen.add(ref.path);
    out.push(ref);
  }
  return out;
}

/**
 * Validates that a candidate archive path is an absolute `.md` file directly inside
 * `<teaHome>/compaction-archive/<sessionId>/` with no control characters or backticks.
 */
export function isTrustedCompactionArchivePath(candidatePath: string, teaHome: string): boolean {
  if (!candidatePath || !isAbsolute(candidatePath) || !candidatePath.endsWith(".md")) return false;
  if (/[\r\n\t`\x00-\x1f\x7f]/.test(candidatePath)) return false;
  const resolvedRoot = resolve(compactionArchiveRoot(teaHome));
  const resolvedPath = resolve(candidatePath);
  if (!resolvedPath.startsWith(`${resolvedRoot}${sep}`)) return false;
  return dirname(dirname(resolvedPath)) === resolvedRoot;
}

/**
 * Fence-aware extraction of closed `<compaction_archives>...</compaction_archives>` refs.
 * When `teaHome` is supplied, rejects any spoofed or out-of-root path.
 */
export function parseArchiveRefs(text: string, teaHome?: string): CompactionArchiveRef[] {
  if (!text) return [];
  const refs: CompactionArchiveRef[] = [];
  let activeFence: string | null = null;
  let inBlock = false;
  let pendingBlock: CompactionArchiveRef[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!inBlock) {
      if (!activeFence && trimmed === `<${COMPACTION_ARCHIVES_TAG}>`) {
        inBlock = true;
        pendingBlock = [];
        continue;
      }
      activeFence = nextFenceState(trimmed, activeFence);
      continue;
    }
    if (trimmed === `</${COMPACTION_ARCHIVES_TAG}>`) {
      for (const ref of pendingBlock) {
        if (!teaHome || isTrustedCompactionArchivePath(ref.path, teaHome)) refs.push(ref);
      }
      inBlock = false;
      pendingBlock = [];
      continue;
    }
    const m = ARCHIVE_LINE_RE.exec(trimmed);
    if (m?.[1] && m[2]) {
      pendingBlock.push({ path: m[1], messageCount: Number(m[2]) });
    }
  }
  return dedupeArchiveRefs(refs);
}

/** Fence-aware removal of closed `<compaction_archives>...</compaction_archives>` blocks. */
export function stripArchiveBlocks(text: string): string {
  if (!text) return "";
  const out: string[] = [];
  let activeFence: string | null = null;
  let inBlock = false;
  let buffered: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!inBlock) {
      if (!activeFence && trimmed === `<${COMPACTION_ARCHIVES_TAG}>`) {
        inBlock = true;
        buffered = [line];
        continue;
      }
      activeFence = nextFenceState(trimmed, activeFence);
      out.push(line);
      continue;
    }
    buffered.push(line);
    if (trimmed === `</${COMPACTION_ARCHIVES_TAG}>`) {
      inBlock = false;
      buffered = [];
    }
  }
  if (inBlock && buffered.length > 0) out.push(...buffered);
  return out.join("\n").trim();
}

export function renderArchiveBlock(refs: readonly CompactionArchiveRef[]): string {
  const deduped = dedupeArchiveRefs(refs);
  if (deduped.length === 0) return "";
  const truncated = deduped.length > MAX_RENDERED_ARCHIVE_REFS;
  const shown = truncated ? deduped.slice(-MAX_RENDERED_ARCHIVE_REFS) : deduped;
  const latest = shown[shown.length - 1]!;
  const lines = shown.map(
    (r, idx) => `- \`${r.path}\` (${r.messageCount} ${r.messageCount === 1 ? "message" : "messages"})${idx === shown.length - 1 ? " — latest" : ""}`,
  );
  const scope = truncated
    ? `showing the latest ${shown.length} files, oldest first; earlier archives live in \`${dirname(latest.path)}\` and are linked from \`${shown[0]!.path}\``
    : shown.length === 1
      ? "one file"
      : `${shown.length} files, oldest first; each covers one compaction`;
  return (
    `<${COMPACTION_ARCHIVES_TAG}>\n` +
    `The redacted original text of the compacted messages is archived locally (${scope}):\n` +
    `${lines.join("\n")}\n` +
    `This summary is lossy. When you need an exact detail — a path, command, error trace, tool output, or verbatim user quote — grep these files or read them with offset/limit instead of guessing. Start with \`${latest.path}\`.\n` +
    `</${COMPACTION_ARCHIVES_TAG}>`
  );
}

function closeUnclosedFenceBeforeFooter(text: string): string {
  let activeFence: string | null = null;
  for (const line of text.split(/\r?\n/u)) {
    activeFence = nextFenceState(line.trim(), activeFence);
  }
  if (!activeFence) return text;
  return `${text.trimEnd()}\n${activeFence[0]!.repeat(activeFence.length)}`;
}

/** Replaces any existing `<compaction_archives>` block and appends the updated bounded pointer block. */
export function applyCompactionArchiveBlock(summary: string, refs: readonly CompactionArchiveRef[]): string {
  const body = stripArchiveBlocks(summary);
  const block = renderArchiveBlock(refs);
  if (!block) return body;
  if (!body) return block;
  return `${closeUnclosedFenceBeforeFooter(body)}\n\n${block}`;
}
