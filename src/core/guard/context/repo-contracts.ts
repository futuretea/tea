/**
 * On-demand hierarchical discovery of normative repository contract files
 * (`REVIEW.md` inline + `CONTRACT.md` compact outline pointer) strictly within
 * the session workspace root (`cwd`), walking parent -> child inclusive of root.
 *
 * Strictly KV-cache safe: never mutates `systemPromptOptions`; delivers initial
 * disclosures via append-only `<system-reminder>` blocks on `tool_result` and
 * refresh updates via one-shot tail notices.
 */

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { sanitizeTerminalInlineText } from "../terminal-sanitize.js";
import {
  ARCH_CONTRACT_FILENAME,
  REVIEW_CONTRACT_FILENAME,
  collectDirsInRoot,
  isWithinRoot,
  nearestExistingDir,
  safeRealpath,
} from "./accessed-paths.js";

export { ARCH_CONTRACT_FILENAME, REVIEW_CONTRACT_FILENAME };

export const REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE = "tea-repo-contracts-disclosed";
export const REPO_CONTRACTS_UPDATE_MESSAGE_TYPE = "tea-repo-contracts-update";
export const MAX_REVIEW_FILE_BYTES = 16 * 1024;
export const MAX_REVIEW_TURN_BYTES = 32 * 1024;
export const MAX_CONTRACT_SCAN_BYTES = 256 * 1024;
export const MAX_CONTRACT_HEADINGS = 20;

export type RepoContractKind = "review" | "contract";

export interface ContractSectionHeading {
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
}

export interface DiscoveredReviewContract {
  readonly kind: "review";
  readonly canonicalPath: string;
  readonly relativePath: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly hash: string;
}

export interface DiscoveredArchContract {
  readonly kind: "contract";
  readonly canonicalPath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly truncatedScan: boolean;
  readonly headings: readonly ContractSectionHeading[];
  readonly totalHeadings: number;
  readonly hash: string;
}

export type DiscoveredRepoContract = DiscoveredReviewContract | DiscoveredArchContract;

export interface DisclosedRepoContractRecord {
  readonly path: string;
  readonly hash: string;
  readonly kind: RepoContractKind;
}

export interface FoldedRepoContractEntry {
  readonly hash: string | null;
  readonly kind: RepoContractKind;
}

export interface RepoContractsRefreshInspection {
  readonly updated: readonly DiscoveredRepoContract[];
  readonly removed: ReadonlyArray<{ readonly canonicalPath: string; readonly relativePath: string }>;
  readonly deferredResetPaths: readonly string[];
}

function hashContractPayload(fileSize: number, content: string): string {
  return createHash("sha256").update(`${fileSize}\0${content}`).digest("hex").slice(0, 16);
}

function isRegularFileSafe(canonical: string): boolean {
  try {
    return lstatSync(canonical).isFile();
  } catch {
    return false;
  }
}

function formatRelativeContractPath(canonicalPath: string, canonicalRoot: string): string {
  const rel = relative(canonicalRoot, canonicalPath).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : basename(canonicalPath);
}

function inferKindFromPath(filePath: string): RepoContractKind | null {
  const base = basename(filePath);
  if (base === REVIEW_CONTRACT_FILENAME) return "review";
  if (base === ARCH_CONTRACT_FILENAME) return "contract";
  return null;
}

function readBoundedTextFile(
  canonicalPath: string,
  capBytes: number,
  hashCapBytes = capBytes,
): { readonly content: string; readonly bytes: number; readonly sizeBytes: number; readonly truncated: boolean; readonly hash: string } | null {
  if (capBytes <= 0 || !isRegularFileSafe(canonicalPath)) return null;
  let fd: number | undefined;
  try {
    const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    fd = openSync(canonicalPath, constants.O_RDONLY | nonBlock | noFollow);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return null;
    const effectiveHashCap = Math.max(capBytes, hashCapBytes);
    const toRead = Math.min(st.size, Math.max(capBytes + 1, effectiveHashCap));
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, 0);
    if (bytesRead <= 0) return null;
    const truncated = bytesRead > capBytes || st.size > capBytes;
    const usedBytes = Math.min(bytesRead, capBytes);
    const raw = new StringDecoder("utf8").write(buf.subarray(0, usedBytes));
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const hashBytes = Math.min(bytesRead, effectiveHashCap);
    const hashBasis = hashBytes === usedBytes ? trimmed : new StringDecoder("utf8").write(buf.subarray(0, hashBytes)).trim();
    return { content: raw, bytes: usedBytes, sizeBytes: st.size, truncated, hash: hashContractPayload(st.size, hashBasis || trimmed) };
  } catch (err) {
    void err;
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch (err) { void err; }
    }
  }
}

function nextFenceState(trimmedLine: string, activeFence: string | null): string | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmedLine);
  if (!match?.[1]) return activeFence;
  const marker = match[1];
  const rest = match[2] ?? "";
  if (!activeFence) {
    // CommonMark: backtick opening fence info strings cannot contain backticks (reject inline ```code```).
    if (marker[0] === "`" && rest.includes("`")) return activeFence;
    return marker;
  }
  if (marker[0] === activeFence[0] && marker.length >= activeFence.length && rest.trim() === "") return null;
  return activeFence;
}

function cleanHeadingTitle(rawTitle: string): string {
  const stripped = rawTitle.replace(/\s+#+\s*$/, "").trim();
  const safe = sanitizeTerminalInlineText(stripped);
  return safe.length <= 100 ? safe : `${safe.slice(0, 99)}…`;
}

/**
 * Extracts a fence-aware outline of Markdown `##` sections (falling back to `#`
 * or `###` when no `##` headings exist) with 1-indexed inclusive line ranges.
 */
export function extractContractSectionOutline(content: string): {
  readonly headings: ContractSectionHeading[];
  readonly totalHeadings: number;
} {
  const normalized = content.endsWith("\r\n")
    ? content.slice(0, -2)
    : content.endsWith("\n")
      ? content.slice(0, -1)
      : content;
  const lines = normalized.split(/\r?\n/);
  const h2: Array<{ line: number; title: string }> = [];
  const fallback: Array<{ line: number; title: string }> = [];
  let activeFence: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    const nextFence = nextFenceState(trimmed, activeFence);
    if (nextFence !== activeFence) { activeFence = nextFence; continue; }
    if (activeFence) continue;
    const match = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (!match?.[1] || !match[2]) continue;
    const title = cleanHeadingTitle(match[2]);
    if (!title) continue;
    const entry = { line: i + 1, title };
    if (match[1] === "##") h2.push(entry);
    else fallback.push(entry);
  }

  const chosen = h2.length > 0 ? h2 : fallback;
  const totalLines = lines.length;
  const allSections: ContractSectionHeading[] = chosen.map((item, idx) => {
    const nextStart = chosen[idx + 1]?.line;
    const endLine = nextStart !== undefined ? Math.max(item.line, nextStart - 1) : totalLines;
    return { startLine: item.line, endLine, title: item.title };
  });
  return { headings: allSections.slice(0, MAX_CONTRACT_HEADINGS), totalHeadings: allSections.length };
}

function loadContractCandidate(params: {
  readonly canonical: string;
  readonly kind: RepoContractKind;
  readonly canonicalRoot: string;
  readonly remainingReviewBytes: number;
}): { readonly contract: DiscoveredRepoContract; readonly reviewBytesUsed: number } | null {
  if (!isWithinRoot(params.canonical, params.canonicalRoot) || !isRegularFileSafe(params.canonical)) return null;
  const relativePath = formatRelativeContractPath(params.canonical, params.canonicalRoot);

  if (params.kind === "review") {
    const cap = Math.min(MAX_REVIEW_FILE_BYTES, params.remainingReviewBytes);
    const loaded = readBoundedTextFile(params.canonical, cap, MAX_REVIEW_FILE_BYTES);
    if (!loaded) return null;
    return {
      contract: {
        kind: "review",
        canonicalPath: params.canonical,
        relativePath,
        content: loaded.content.trim(),
        truncated: loaded.truncated,
        hash: loaded.hash,
      },
      reviewBytesUsed: loaded.bytes,
    };
  }

  const loaded = readBoundedTextFile(params.canonical, MAX_CONTRACT_SCAN_BYTES);
  if (!loaded) return null;
  const outline = extractContractSectionOutline(loaded.content);
  return {
    contract: {
      kind: "contract",
      canonicalPath: params.canonical,
      relativePath,
      sizeBytes: loaded.sizeBytes,
      truncatedScan: loaded.truncated,
      headings: outline.headings,
      totalHeadings: outline.totalHeadings,
      hash: loaded.hash,
    },
    reviewBytesUsed: 0,
  };
}

function collectOrderedCandidateDirs(accessedPaths: readonly string[], canonicalRoot: string): string[] {
  const candidateDirs = new Set<string>();
  for (const rawPath of accessedPaths) {
    const dir = nearestExistingDir(rawPath, canonicalRoot);
    if (!dir) continue;
    for (const stepDir of collectDirsInRoot(dir, canonicalRoot, true)) candidateDirs.add(stepDir);
  }
  return [...candidateDirs].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

function tryDiscoverContractInDir(params: {
  readonly dir: string;
  readonly filename: string;
  readonly kind: RepoContractKind;
  readonly canonicalRoot: string;
  readonly disclosed: ReadonlySet<string>;
  readonly selfKnown?: ReadonlySet<string>;
  readonly seenFiles: Set<string>;
  readonly remainingReviewBytes: number;
}) {
  const canonical = safeRealpath(join(params.dir, params.filename));
  if (!canonical || !isWithinRoot(canonical, params.canonicalRoot)) return null;
  if (params.disclosed.has(canonical) || params.selfKnown?.has(canonical) || params.seenFiles.has(canonical)) return null;
  if (params.kind === "review" && params.remainingReviewBytes <= 0) return null;
  const loaded = loadContractCandidate({
    canonical,
    kind: params.kind,
    canonicalRoot: params.canonicalRoot,
    remainingReviewBytes: params.remainingReviewBytes,
  });
  if (loaded) params.seenFiles.add(canonical);
  return loaded;
}

/**
 * Discovers undisclosed `REVIEW.md` (inline) and `CONTRACT.md` (compact outline
 * pointer) files along `cwd` (inclusive) -> `accessedPaths` in parent-to-child order.
 */
export function discoverUndisclosedRepoContracts(args: {
  readonly accessedPaths: readonly string[];
  readonly cwd: string;
  readonly disclosedCanonicalPaths: ReadonlySet<string>;
  readonly selfKnownCanonicalPaths?: ReadonlySet<string>;
}): DiscoveredRepoContract[] {
  const canonicalRoot = safeRealpath(args.cwd);
  if (!canonicalRoot || args.accessedPaths.length === 0) return [];

  const discovered: DiscoveredRepoContract[] = [];
  const seenFiles = new Set<string>();
  let remainingReviewBytes = MAX_REVIEW_TURN_BYTES;

  for (const dir of collectOrderedCandidateDirs(args.accessedPaths, canonicalRoot)) {
    for (const [filename, kind] of [
      [REVIEW_CONTRACT_FILENAME, "review"],
      [ARCH_CONTRACT_FILENAME, "contract"],
    ] as const) {
      const loaded = tryDiscoverContractInDir({
        dir,
        filename,
        kind,
        canonicalRoot,
        disclosed: args.disclosedCanonicalPaths,
        selfKnown: args.selfKnownCanonicalPaths,
        seenFiles,
        remainingReviewBytes,
      });
      if (!loaded) continue;
      discovered.push(loaded.contract);
      remainingReviewBytes -= loaded.reviewBytesUsed;
    }
  }
  return discovered;
}

function formatByteSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function formatArchContractPointer(contract: DiscoveredArchContract): string {
  const suffix = contract.truncatedScan ? ", outline from first 256 KB" : "";
  const header = `- ${contract.relativePath} (${formatByteSize(contract.sizeBytes)}${suffix})`;
  if (contract.headings.length === 0) return header;
  const lines = contract.headings.map((h) => `  - L${h.startLine}-L${h.endLine}: ${h.title}`);
  const hiddenCount = contract.totalHeadings - contract.headings.length;
  if (hiddenCount > 0) lines.push(`  - ... (+${hiddenCount} more section(s))`);
  return [header, ...lines].join("\n");
}

function formatRepoContractsBody(contracts: readonly DiscoveredRepoContract[], refresh: boolean): string {
  const reviews = contracts.filter((c): c is DiscoveredReviewContract => c.kind === "review");
  const archs = contracts.filter((c): c is DiscoveredArchContract => c.kind === "contract");
  const blocks: string[] = [];

  if (reviews.length > 0) {
    const intro = refresh
      ? "Updated repository review contract(s) reloaded from disk (supersede earlier versions of these files):"
      : "Repository review contract(s) found along accessed paths (apply before editing or reviewing files here; closer files override parent files):";
    const sections = reviews.map((file) => {
      const note = file.truncated ? "\n[truncated — read full file if needed]" : "";
      return `--- ${file.relativePath} ---\n${file.content}${note}`;
    });
    blocks.push(`${intro}\n\n${sections.join("\n\n")}`);
  }

  if (archs.length > 0) {
    const intro = refresh
      ? "Updated repository architecture/primitive contract outline(s) reloaded from disk (re-read relevant sections if touching these boundaries):"
      : "Repository architecture/primitive contract(s) found along accessed paths (read relevant sections before modifying module boundaries or safety primitives, and update them in the same change):";
    blocks.push(`${intro}\n${archs.map(formatArchContractPointer).join("\n")}`);
  }

  return blocks.join("\n\n");
}

export function formatRepoContractsReminder(contracts: readonly DiscoveredRepoContract[]): string {
  return contracts.length === 0 ? "" : `<system-reminder>\n${formatRepoContractsBody(contracts, false)}\n</system-reminder>`;
}

export function formatRepoContractsRefreshReminder(contracts: readonly DiscoveredRepoContract[]): string {
  return contracts.length === 0 ? "" : `<system-reminder>\n${formatRepoContractsBody(contracts, true)}\n</system-reminder>`;
}

/**
 * Computes bounded content hashes for directly read/edited `REVIEW.md` and
 * `CONTRACT.md` files inside `cwd` (inclusive of root) for `/refresh` tracking.
 */
export function snapshotSelfKnownRepoContracts(
  canonicalPaths: readonly string[],
  cwd: string,
): DisclosedRepoContractRecord[] {
  const canonicalRoot = safeRealpath(cwd);
  if (!canonicalRoot || canonicalPaths.length === 0) return [];
  const out: DisclosedRepoContractRecord[] = [];
  const seen = new Set<string>();
  for (const candidate of canonicalPaths) {
    const canonical = safeRealpath(candidate);
    if (!canonical || seen.has(canonical) || !isWithinRoot(canonical, canonicalRoot)) continue;
    const kind = inferKindFromPath(canonical);
    if (!kind) continue;
    seen.add(canonical);
    const cap = kind === "review" ? MAX_REVIEW_FILE_BYTES : MAX_CONTRACT_SCAN_BYTES;
    const loaded = readBoundedTextFile(canonical, cap);
    if (loaded) out.push({ path: canonical, hash: loaded.hash, kind });
  }
  return out;
}

function applyRemovedContractPaths(acc: Map<string, FoldedRepoContractEntry>, removedPaths: unknown): void {
  if (!Array.isArray(removedPaths)) return;
  for (const p of removedPaths) {
    if (typeof p === "string" && p) acc.delete(p);
  }
}

function applyRecordedContractFiles(acc: Map<string, FoldedRepoContractEntry>, files: unknown): void {
  if (!Array.isArray(files)) return;
  for (const item of files) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { path?: unknown; hash?: unknown; kind?: unknown };
    if (typeof rec.path !== "string" || !rec.path) continue;
    const kind = rec.kind === "review" || rec.kind === "contract" ? rec.kind : inferKindFromPath(rec.path);
    if (!kind) continue;
    acc.set(rec.path, { hash: typeof rec.hash === "string" && rec.hash ? rec.hash : null, kind });
  }
}

/**
 * Left-folds post-compaction `tea-repo-contracts-disclosed` entries into a map
 * of canonical path -> last disclosed hash & contract kind.
 */
export function foldDisclosedRepoContractsState(
  postCompactionEntries: ReadonlyArray<unknown>,
): Map<string, FoldedRepoContractEntry> {
  const acc = new Map<string, FoldedRepoContractEntry>();
  for (const raw of postCompactionEntries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as {
      type?: unknown;
      customType?: unknown;
      data?: { files?: unknown; removedPaths?: unknown };
    };
    if (entry.type !== "custom" || entry.customType !== REPO_CONTRACTS_DISCLOSED_ENTRY_TYPE) continue;
    applyRemovedContractPaths(acc, entry.data?.removedPaths);
    applyRecordedContractFiles(acc, entry.data?.files);
  }
  return acc;
}

/**
 * Re-inspects previously disclosed `REVIEW.md` and `CONTRACT.md` files on disk
 * to detect changes or removals for `/refresh` and `/reload` without re-sending
 * unchanged files.
 */
export function inspectDisclosedRepoContractsChanges(args: {
  readonly cwd: string;
  readonly disclosedState: ReadonlyMap<string, FoldedRepoContractEntry>;
}): RepoContractsRefreshInspection {
  const canonicalRoot = safeRealpath(args.cwd);
  if (!canonicalRoot || args.disclosedState.size === 0) {
    return { updated: [], removed: [], deferredResetPaths: [] };
  }

  const updated: DiscoveredRepoContract[] = [];
  const removed: Array<{ canonicalPath: string; relativePath: string }> = [];
  const deferredResetPaths: string[] = [];
  let remainingReviewBytes = MAX_REVIEW_TURN_BYTES;

  for (const [storedPath, meta] of [...args.disclosedState.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const canonical = safeRealpath(storedPath);
    const relativePath = formatRelativeContractPath(storedPath, canonicalRoot);
    if (!canonical || !isWithinRoot(canonical, canonicalRoot) || !isRegularFileSafe(canonical)) {
      removed.push({ canonicalPath: storedPath, relativePath });
      continue;
    }
    const probeCap = meta.kind === "review" ? MAX_REVIEW_FILE_BYTES : MAX_CONTRACT_SCAN_BYTES;
    const probe = readBoundedTextFile(canonical, probeCap);
    if (!probe) {
      removed.push({ canonicalPath: storedPath, relativePath });
      continue;
    }
    if (meta.hash !== null && meta.hash === probe.hash) continue;
    if (meta.kind === "review" && remainingReviewBytes <= 0) {
      deferredResetPaths.push(storedPath);
      continue;
    }
    const loaded = loadContractCandidate({ canonical, kind: meta.kind, canonicalRoot, remainingReviewBytes });
    if (!loaded) {
      deferredResetPaths.push(storedPath);
      continue;
    }
    updated.push(loaded.contract);
    remainingReviewBytes -= loaded.reviewBytesUsed;
  }

  return { updated, removed, deferredResetPaths };
}

/**
 * Combines nested AGENTS.md and repo-contract refresh inspection changes into
 * a single shape consumable by `diffContextRefreshSnapshots`.
 */
export function mergeNestedAndContractRefreshChanges(
  nested: { readonly updated: ReadonlyArray<{ readonly relativePath: string }>; readonly removed: ReadonlyArray<{ readonly relativePath: string }> } | undefined,
  contracts: RepoContractsRefreshInspection | undefined,
): { readonly updated: ReadonlyArray<{ readonly relativePath: string }>; readonly removed: ReadonlyArray<{ readonly relativePath: string }> } | undefined {
  if (!nested && !contracts) return undefined;
  return {
    updated: [...(nested?.updated ?? []), ...(contracts?.updated ?? [])],
    removed: [...(nested?.removed ?? []), ...(contracts?.removed ?? [])],
  };
}
