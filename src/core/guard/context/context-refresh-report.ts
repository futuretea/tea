/**
 * Diff computation, invoked-skill update detection, reminder formatting, and
 * sanitized notification summaries for `/refresh` and `/reload`.
 */

import { isAbsolute, resolve } from "node:path";
import { normalizePathSafe } from "../../native-skills.js";
import { sanitizeTerminalInlineText } from "../terminal-sanitize.js";
import type {
  ContextFileFingerprint,
  ContextRefreshSnapshot,
  SkillFingerprint,
} from "./context-refresh.js";

export interface RelativePathRefreshChanges {
  readonly updated: ReadonlyArray<{ readonly relativePath: string }>;
  readonly removed: ReadonlyArray<{ readonly relativePath: string }>;
}

const MAX_SUMMARY_ITEMS = 4;

export interface DiffBucket {
  readonly added: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
}

export interface ContextRefreshDiff {
  readonly contextFiles: DiffBucket;
  readonly skills: DiffBucket;
  readonly updatedSkillRecords: readonly SkillFingerprint[];
  readonly hasChanges: boolean;
}

function diffContextFiles(
  before: ReadonlyMap<string, ContextFileFingerprint> | undefined,
  after: ReadonlyMap<string, ContextFileFingerprint>,
  nestedChanges?: RelativePathRefreshChanges,
): DiffBucket {
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const seenUpdated = new Set<string>();
  const seenRemoved = new Set<string>();

  if (before) {
    for (const [key, next] of after.entries()) {
      const prev = before.get(key);
      if (!prev) {
        added.push(next.displayLabel);
      } else if (prev.hash !== next.hash) {
        updated.push(next.displayLabel);
        seenUpdated.add(next.displayLabel);
      }
    }
    for (const [key, prev] of before.entries()) {
      if (!after.has(key)) {
        removed.push(prev.displayLabel);
        seenRemoved.add(prev.displayLabel);
      }
    }
  }

  for (const nested of nestedChanges?.updated ?? []) {
    if (!seenUpdated.has(nested.relativePath)) {
      updated.push(nested.relativePath);
      seenUpdated.add(nested.relativePath);
    }
  }
  for (const nested of nestedChanges?.removed ?? []) {
    if (!seenRemoved.has(nested.relativePath)) {
      removed.push(nested.relativePath);
      seenRemoved.add(nested.relativePath);
    }
  }

  added.sort();
  updated.sort();
  removed.sort();
  return { added, updated, removed };
}

function isSkillFingerprintChanged(prev: SkillFingerprint, next: SkillFingerprint): boolean {
  return (
    prev.canonicalPath !== next.canonicalPath ||
    prev.description !== next.description ||
    prev.tier !== next.tier ||
    prev.disableModelInvocation !== next.disableModelInvocation ||
    prev.contentHash !== next.contentHash
  );
}

function diffSkills(
  before: ReadonlyMap<string, SkillFingerprint> | undefined,
  after: ReadonlyMap<string, SkillFingerprint>,
): { readonly bucket: DiffBucket; readonly updatedRecords: SkillFingerprint[] } {
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const updatedRecords: SkillFingerprint[] = [];

  if (before) {
    for (const [name, next] of after.entries()) {
      const prev = before.get(name);
      if (!prev) {
        added.push(name);
      } else if (isSkillFingerprintChanged(prev, next)) {
        updated.push(name);
        updatedRecords.push(next);
      }
    }
    for (const name of before.keys()) {
      if (!after.has(name)) removed.push(name);
    }
  }

  added.sort();
  updated.sort();
  removed.sort();
  updatedRecords.sort((a, b) => a.name.localeCompare(b.name));
  return { bucket: { added, updated, removed }, updatedRecords };
}

export function diffContextRefreshSnapshots(
  before: ContextRefreshSnapshot | null | undefined,
  after: ContextRefreshSnapshot,
  nestedChanges?: RelativePathRefreshChanges,
): ContextRefreshDiff {
  const contextFiles = diffContextFiles(before?.contextFiles, after.contextFiles, nestedChanges);
  const { bucket: skills, updatedRecords } = diffSkills(before?.skills, after.skills);
  const hasChanges =
    contextFiles.added.length > 0 ||
    contextFiles.updated.length > 0 ||
    contextFiles.removed.length > 0 ||
    skills.added.length > 0 ||
    skills.updated.length > 0 ||
    skills.removed.length > 0;
  return { contextFiles, skills, updatedSkillRecords: updatedRecords, hasChanges };
}

function addSkillNameFields(
  obj: { readonly name?: unknown; readonly names?: unknown; readonly skillName?: unknown; readonly skillNames?: unknown } | undefined,
  out: Set<string>,
): void {
  if (!obj) return;
  for (const single of [obj.name, obj.skillName]) {
    if (typeof single === "string" && single.trim()) out.add(single.trim());
  }
  for (const list of [obj.names, obj.skillNames]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) out.add(item.trim());
    }
  }
}

function extractEntryTextForSkillTags(entry: {
  readonly type?: unknown;
  readonly content?: unknown;
  readonly message?: { readonly role?: unknown; readonly content?: unknown };
}): string {
  if (entry.type === "custom_message") {
    return typeof entry.content === "string" ? entry.content : "";
  }
  if (entry.type !== "message" || entry.message?.role !== "user") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: string; text?: string } => Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "text"))
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("\n");
}

function collectSkillTagNames(rawText: string, out: Set<string>): void {
  if (!rawText.includes("<skill ")) return;
  const re = /<skill\s+name="([^"]+)"\s+location="[^"]+">/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawText)) !== null) {
    const name = match[1]?.trim();
    if (name) out.add(name);
  }
}

function collectModelReadSkillNames(
  message: { readonly role?: unknown; readonly content?: unknown } | undefined,
  cwd: string | undefined,
  updatedByPath: ReadonlyMap<string, string>,
  out: Set<string>,
): void {
  if (!cwd || updatedByPath.size === 0 || message?.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    const tc = block as { type?: unknown; name?: unknown; arguments?: Record<string, unknown> };
    if (tc.type !== "toolCall" || tc.name !== "read") continue;
    const rawPath = tc.arguments?.path ?? tc.arguments?.file_path;
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const abs = isAbsolute(rawPath.trim()) ? resolve(rawPath.trim()) : resolve(cwd, rawPath.trim());
    const skillName = updatedByPath.get(normalizePathSafe(abs));
    if (skillName) out.add(skillName);
  }
}

function collectInvokedNamesFromEntry(
  raw: unknown,
  out: Set<string>,
  cwd?: string,
  updatedByPath?: ReadonlyMap<string, string>,
): void {
  if (!raw || typeof raw !== "object") return;
  const entry = raw as {
    type?: unknown;
    customType?: unknown;
    data?: { skillName?: unknown; skillNames?: unknown };
    details?: { name?: unknown; names?: unknown };
    content?: unknown;
    message?: { role?: unknown; content?: unknown };
  };
  if (entry.type === "custom" && entry.customType === "tea-turn-header") {
    addSkillNameFields(entry.data, out);
    return;
  }
  if (entry.type === "custom_message" && entry.customType === "tea-skill-invocation") {
    addSkillNameFields(entry.details, out);
  }
  if (entry.type === "message" && updatedByPath) {
    collectModelReadSkillNames(entry.message, cwd, updatedByPath, out);
  }
  collectSkillTagNames(extractEntryTextForSkillTags(entry), out);
}

/**
 * Returns the subset of `updatedSkills` already invoked (via `/skill:` or model `read`)
 * earlier in the active post-compaction branch so a concise reminder prompts the model
 * to re-read them instead of following stale conversation history.
 */
export function findInvokedUpdatedSkills(
  postCompactionEntries: ReadonlyArray<unknown>,
  updatedSkills: readonly SkillFingerprint[],
  cwd?: string,
): SkillFingerprint[] {
  if (updatedSkills.length === 0 || postCompactionEntries.length === 0) return [];
  const updatedByPath = new Map(updatedSkills.map((s) => [s.canonicalPath, s.name]));
  const invoked = new Set<string>();
  for (const entry of postCompactionEntries) {
    collectInvokedNamesFromEntry(entry, invoked, cwd, updatedByPath);
  }
  if (invoked.size === 0) return [];
  return updatedSkills.filter((skill) => invoked.has(skill.name));
}

export function buildUpdatedSkillsReminder(updatedSkills: readonly SkillFingerprint[]): string | null {
  if (updatedSkills.length === 0) return null;
  const lines = updatedSkills.slice(0, 8).map((s) => `- ${s.name} (${s.canonicalPath})`);
  const overflow = updatedSkills.length > 8 ? `\n- ... and ${updatedSkills.length - 8} more updated skill(s)` : "";
  return [
    "<system-reminder>",
    "Previously invoked skill file(s) were updated on disk. Re-read them before following earlier instructions from these skills:",
    ...lines,
    ...(overflow ? [overflow.trimStart()] : []),
    "</system-reminder>",
  ].join("\n");
}

function formatNamePreview(items: readonly string[]): string {
  const safe = items.map((item) => sanitizeTerminalInlineText(item) || "item");
  if (safe.length <= MAX_SUMMARY_ITEMS) return safe.join(", ");
  return `${safe.slice(0, MAX_SUMMARY_ITEMS).join(", ")}, +${safe.length - MAX_SUMMARY_ITEMS} more`;
}

function formatBucketChanges(label: string, bucket: DiffBucket): string | null {
  const parts: string[] = [];
  if (bucket.added.length > 0) parts.push(`+${bucket.added.length} (${formatNamePreview(bucket.added)})`);
  if (bucket.updated.length > 0) parts.push(`~${bucket.updated.length} (${formatNamePreview(bucket.updated)})`);
  if (bucket.removed.length > 0) parts.push(`-${bucket.removed.length} (${formatNamePreview(bucket.removed)})`);
  return parts.length > 0 ? `${label}: ${parts.join(", ")}` : null;
}

function collectRefreshHints(params: {
  readonly mode: "refresh" | "reload" | "status";
  readonly uncommandedAddedSkills?: readonly string[];
  readonly staleRemovedCommandSkills?: readonly string[];
  readonly settingsChanged?: boolean;
}): string[] {
  if (params.mode === "reload") return [];
  const hints: string[] = [];
  const addedCmd = params.uncommandedAddedSkills ?? [];
  const removedCmd = params.staleRemovedCommandSkills ?? [];
  if (addedCmd.length > 0 && removedCmd.length > 0) {
    hints.push("run /reload to sync /skill: autocomplete for added/removed skills");
  } else if (addedCmd.length > 0) {
    hints.push(`run /reload to register /skill: autocomplete for ${formatNamePreview(addedCmd)}`);
  } else if (removedCmd.length > 0) {
    hints.push(`run /reload to clear removed /skill: autocomplete (${formatNamePreview(removedCmd)})`);
  }
  if (params.settingsChanged) {
    hints.push("run /reload to sync updated mounts.useUserAgents settings");
  }
  return hints;
}

export function formatContextRefreshNotification(params: {
  readonly mode: "refresh" | "reload" | "status";
  readonly diff: ContextRefreshDiff;
  readonly totalContextFiles: number;
  readonly totalSkills: number;
  readonly uncommandedAddedSkills?: readonly string[];
  readonly staleRemovedCommandSkills?: readonly string[];
  readonly settingsChanged?: boolean;
}): string {
  const prefix =
    params.mode === "reload"
      ? "Reloaded context"
      : params.mode === "status"
        ? "Context status"
        : "Refreshed context";

  const changeParts = [
    formatBucketChanges("AGENTS/rules", params.diff.contextFiles),
    formatBucketChanges("skills", params.diff.skills),
  ].filter((part): part is string => part !== null);
  const hints = collectRefreshHints(params);

  if (changeParts.length === 0) {
    const idleDetail = params.mode === "status" ? "up to date" : "no changes detected";
    const idleLabel = `${params.totalContextFiles} instruction file(s), ${params.totalSkills} skill(s) (${idleDetail})`;
    return hints.length > 0 ? `${prefix}: ${idleLabel} — ${hints.join("; ")}.` : `${prefix}: ${idleLabel}.`;
  }

  const suffix =
    params.mode === "status"
      ? " — run /refresh (keeps subagents & /btw) or /reload (full reload)"
      : " (effective next turn)";
  const hintSuffix = hints.length > 0 ? `; ${hints.join("; ")}` : "";
  return `${prefix}: ${changeParts.join(" · ")}${suffix}${hintSuffix}.`;
}
