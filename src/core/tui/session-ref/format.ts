import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import type {
  AttachedSessionRef,
  SessionIndexRecord,
  SessionReadTurnsResult,
  SessionSearchResult,
} from "./types.js";

export const MAX_NOTICE_PER_REF_CHARS = 420;
export const MAX_NOTICE_TOTAL_CHARS = 2200;

export function formatIsoDateShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "unknown";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

export function clipPlain(text: string, maxChars: number): string {
  const safe = sanitizeTerminalInlineText(redactHighConfidenceSecrets(text).text).trim();
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatOutlineOutput(ref: AttachedSessionRef, index: SessionIndexRecord): string {
  const lines: string[] = [
    `Session ${ref.id} · ${clipPlain(index.title, 100)}`,
    `Project: ${sanitizeTerminalInlineText(index.cwd || "(unknown)")}`,
    `Updated: ${formatIsoDateShort(index.updatedAtMs)} · Turns: ${index.turnCount} · Messages: ${index.messageCount}${index.hasCompaction ? " · Compacted" : ""}`,
  ];
  if (index.filesTouched.length > 0) {
    lines.push(`Files touched: ${index.filesTouched.slice(0, 15).join(", ")}`);
  }
  lines.push("", "Turn outline:");
  if (index.turns.length === 0) {
    lines.push("  (no conversation turns recorded)");
  } else {
    if (index.turnCount > index.turns.length) {
      const omitted = index.turnCount - index.turns.length;
      lines.push(`  (earlier turns 1-${omitted} omitted from outline; use search or read_turns to inspect them)`);
    }
    for (const turn of index.turns) {
      const tools = turn.toolsUsed.length > 0 ? ` [tools: ${turn.toolsUsed.join(", ")}]` : "";
      lines.push(`- Turn ${turn.turnIndex}: User: ${turn.userPreview || "(empty)"}${tools}`);
      if (turn.assistantPreview) lines.push(`  Assistant: ${turn.assistantPreview}`);
    }
  }
  return lines.join("\n");
}

export function formatOutlinePreviewLines(index: SessionIndexRecord): readonly string[] {
  const lines: string[] = [];
  const recent = index.turns.slice(-3);
  if (index.turnCount > recent.length) {
    lines.push(`… showing last ${recent.length} of ${index.turnCount} turns`);
  }
  for (const turn of recent) {
    lines.push(`#${turn.turnIndex} U: ${clipPlain(turn.userPreview || "(empty)", 72)}`);
    if (turn.assistantPreview) {
      lines.push(`    A: ${clipPlain(turn.assistantPreview, 72)}`);
    }
  }
  if (lines.length === 0) lines.push("(no conversation turns recorded)");
  return lines;
}

export function formatReadTurnsOutput(ref: AttachedSessionRef, result: SessionReadTurnsResult): string {
  const lines: string[] = [
    `Session ${ref.id} · Turns ${result.startTurn}-${result.endTurn} of ${result.totalTurns}${result.truncated ? " (truncated)" : ""}`,
  ];
  if (result.messages.length === 0) {
    lines.push("(no messages in requested turn range)");
    return lines.join("\n");
  }
  for (const msg of result.messages) {
    const label =
      msg.role === "toolResult" && msg.toolName
        ? `Turn ${msg.turnIndex} · toolResult (${msg.toolName}${msg.isError ? ", error" : ""})`
        : `Turn ${msg.turnIndex} · ${msg.role}`;
    lines.push("", `### ${label}`, msg.text);
  }
  return lines.join("\n");
}

export function formatSearchOutput(ref: AttachedSessionRef, query: string, result: SessionSearchResult): string {
  const lines: string[] = [
    `Session ${ref.id} · Search "${sanitizeTerminalInlineText(query)}" · ${result.totalHits} match${result.totalHits === 1 ? "" : "es"}`,
  ];
  if (result.hits.length === 0) {
    lines.push("(no matches found)");
    return lines.join("\n");
  }
  for (const hit of result.hits) {
    const roleLabel = hit.toolName ? `${hit.role}:${hit.toolName}` : hit.role;
    lines.push(`- Turn ${hit.turnIndex} (${roleLabel}): ${hit.snippet}`);
  }
  if (result.totalHits > result.hits.length) {
    lines.push(`… showing first ${result.hits.length} of ${result.totalHits} matches. Narrow query or use read_turns.`);
  }
  return lines.join("\n");
}

export function formatRefOverviewBlock(ref: AttachedSessionRef, index: SessionIndexRecord | undefined): string {
  const lines = [
    `- ref: ${ref.id} | title: ${clipPlain(index?.title ?? ref.title, 80)} | cwd: ${sanitizeTerminalInlineText(ref.cwd || "(unknown)")}`,
  ];
  if (index) {
    lines.push(`  updated: ${formatIsoDateShort(index.updatedAtMs)} | turns: ${index.turnCount}`);
    if (index.filesTouched.length > 0) lines.push(`  files: ${index.filesTouched.slice(0, 6).join(", ")}`);
    if (index.recentTopics.length > 0) {
      lines.push(`  topics: ${index.recentTopics.slice(0, 3).map((t) => clipPlain(t, 64)).join(" ; ")}`);
    }
  }
  const joined = lines.join("\n");
  return joined.length <= MAX_NOTICE_PER_REF_CHARS ? joined : `${joined.slice(0, MAX_NOTICE_PER_REF_CHARS - 1).trimEnd()}…`;
}
