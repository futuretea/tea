/**
 * Deterministic standing-constraint extraction, handle shape/retirement filtering,
 * and one-shot post-compaction resume hints (zero extra LLM calls).
 */

import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { stripSkillBlocksAndNoise } from "../routing/engine.js";

export const MAX_STANDING_CONSTRAINTS = 12;
export const MAX_STANDING_CONSTRAINTS_CHARS = 1_500;
export const MAX_CONSTRAINT_LINE_CHARS = 180;
export const COMPACTION_RESUME_HINT_MESSAGE_TYPE = "tea-compaction-resume-hint";

const CN_RULE_CUE_RE =
  /(?:始终|永远|务必|必须|千万不要|绝不|严禁|禁止|切记|不要(?:修改|改动|删|删除|碰|提交|推送|跳过|忽略|使用|用|引入|新建|覆盖)|请勿|一律|默认都|每次都|以后都)/u;

const EN_RULE_CUE_RE =
  /\b(?:always|never|must(?:\s+not)?|do\s+not|don't|make\s+sure(?:\s+to|\s+not\s+to)?|from\s+now\s+on|forbid(?:den)?|strictly\s+(?:avoid|keep|use|preserve))\b/i;

const QUESTION_ENDING_RE = /[?？]\s*$/;
const PURE_HEX_RE = /^(?:0x)?[0-9a-f]{7,}$/i;
const RETIRED_LINE_RE = /\b(?:merged|shipped|closed|completed|deleted|removed|dropped|superseded|replaced|done)\b|已合并|已发布|已关闭|已完成|已删除|已移除|已替换|已废弃/i;
const STILL_OPEN_NEGATION_RE = /\b(?:pending|todo|remaining|not\s+yet|still\s+(?:need|open|failing|broken)|blocked)\b|未完成|还没|尚未|待处理|仍需/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactAndClipConstraint(text: string): string {
  const redacted = redactHighConfidenceSecrets(text).text;
  const cleaned = sanitizeTerminalInlineText(redacted).replace(/\s+/gu, " ").trim();
  if (!cleaned) return "";
  const cps = Array.from(cleaned);
  return cps.length > MAX_CONSTRAINT_LINE_CHARS ? `${cps.slice(0, MAX_CONSTRAINT_LINE_CHARS - 1).join("")}…` : cleaned;
}

function normalizeConstraintKey(line: string): string {
  return line.toLowerCase().replace(/[\s`"'.,;:!?，。；：！？\-_*]+/gu, "");
}

function extractUserMessagePlainText(msg: unknown): string {
  if (!isRecord(msg) || msg.role !== "user" || typeof msg.customType === "string") return "";
  let raw = "";
  if (typeof msg.content === "string") {
    raw = msg.content;
  } else if (Array.isArray(msg.content)) {
    raw = msg.content
      .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return raw ? stripSkillBlocksAndNoise(raw) : "";
}

function isStandingRuleSentence(sentence: string): boolean {
  const trimmed = sentence.replace(/^[-*•\d.)\s]+/u, "").trim();
  if (trimmed.length < 8 || trimmed.length > 260) return false;
  if (QUESTION_ENDING_RE.test(trimmed)) return false;
  if (/^```/.test(trimmed)) return false;
  return CN_RULE_CUE_RE.test(trimmed) || EN_RULE_CUE_RE.test(trimmed);
}

function collectConstraintsFromMessages(
  messages: readonly unknown[],
  pushCandidate: (raw: string) => void,
): void {
  for (const msg of messages) {
    const rawText = extractUserMessagePlainText(msg);
    if (!rawText) continue;
    // Redact full multi-line text BEFORE line/sentence splitting.
    const redactedText = redactHighConfidenceSecrets(rawText).text;
    for (const line of redactedText.split(/\r?\n/u)) {
      for (const piece of line.split(/[。！？!;\n]+/u)) {
        if (isStandingRuleSentence(piece)) pushCandidate(piece);
      }
    }
  }
}

function boundConstraintList(ordered: readonly string[]): string[] {
  const boundedReversed: string[] = [];
  let usedChars = 0;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    if (boundedReversed.length >= MAX_STANDING_CONSTRAINTS) break;
    const item = ordered[i]!;
    const add = item.length + (boundedReversed.length > 0 ? 1 : 0);
    if (usedChars + add > MAX_STANDING_CONSTRAINTS_CHARS) continue;
    boundedReversed.push(item);
    usedChars += add;
  }
  return boundedReversed.reverse();
}

/**
 * Extracts bounded standing user rules from prior constraints and messages being summarized.
 * Redacts full multi-line payloads BEFORE splitting/truncating so secrets never leak.
 */
export function extractStandingConstraints(args: {
  readonly messagesToSummarize?: readonly unknown[];
  readonly turnPrefixMessages?: readonly unknown[];
  readonly priorConstraints?: readonly string[];
}): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (raw: string): void => {
    const safe = redactAndClipConstraint(raw.replace(/^[-*•\s]+/u, ""));
    if (!safe || /\[REDACTED/i.test(safe)) return;
    const key = normalizeConstraintKey(safe);
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(safe);
  };

  for (const prior of args.priorConstraints ?? []) pushCandidate(prior);
  collectConstraintsFromMessages(
    [...(args.messagesToSummarize ?? []), ...(args.turnPrefixMessages ?? [])],
    pushCandidate,
  );
  return boundConstraintList(ordered);
}

/**
 * Collapses digit runs in structured handles (e.g. `v0.14.5` -> `v#.#.#`, `PR#123` -> `PR##`)
 * so newer versions/numbers supersede stale carried-over facts.
 * Returns undefined for handles without digits or pure hex SHAs so distinct commits never collide.
 */
export function computeHandleShape(handle: string): string | undefined {
  const trimmed = handle.trim();
  if (!/\d/.test(trimmed) || PURE_HEX_RE.test(trimmed)) return undefined;
  const shape = trimmed.replace(/\d+/g, "#");
  // Require enough structural non-digit context so bare numbers don't collide.
  const nonDigitChars = shape.replace(/[#._\-/:]/g, "");
  return nonDigitChars.length >= 1 && shape !== trimmed ? shape : undefined;
}

/**
 * Returns true if `handle` appears inside a `### Done` / `## Done` section or on a line
 * explicitly marking it retired/merged/deleted without an open-work negation.
 */
export function isHandleRetiredInSummary(summaryBody: string, handle: string): boolean {
  if (!summaryBody || !handle || !summaryBody.includes(handle)) return false;
  let inDoneSection = false;
  for (const rawLine of summaryBody.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (/^#{2,3}\s+(?:(?:done|completed|finished)\b|已完成)/iu.test(trimmed)) {
      inDoneSection = true;
      continue;
    }
    if (/^#{1,3}\s+/.test(trimmed)) {
      inDoneSection = false;
      continue;
    }
    if (!trimmed.includes(handle)) continue;
    if (STILL_OPEN_NEGATION_RE.test(trimmed)) return false;
    if (inDoneSection || RETIRED_LINE_RE.test(trimmed)) return true;
  }
  return false;
}

export interface ResumeHintSnapshotLike {
  readonly plan?: { readonly phase: string; readonly planId: string };
  readonly openTodos: readonly { readonly id: string; readonly title: string; readonly status: string }[];
  readonly workflowRunPath?: string;
}

/**
 * Builds a concise one-shot non-persisted resume hint when compaction completes
 * while active work (executing plan, active workflow, or open todos) remains.
 */
export function buildPostCompactionResumeHint(snapshot: ResumeHintSnapshotLike | undefined): string | undefined {
  if (!snapshot) return undefined;
  const activeBits: string[] = [];
  if (snapshot.plan?.phase === "executing") {
    activeBits.push(`executing plan \`${snapshot.plan.planId}\``);
  }
  if (snapshot.workflowRunPath) {
    activeBits.push(`active workflow \`${snapshot.workflowRunPath}\``);
  }
  if (snapshot.openTodos.length > 0) {
    activeBits.push(`${snapshot.openTodos.length} open todo(s)`);
  }
  if (activeBits.length === 0) return undefined;
  return (
    `<system-reminder>\n` +
    `Context was just compacted while work is still active (${activeBits.join(", ")}). ` +
    `Continue executing the remaining work anchored in "## Active Work" instead of stopping at a summary.\n` +
    `</system-reminder>`
  );
}
