/**
 * Deterministic O(1) post-summarization budget trimmer for rolling state-snapshot
 * compaction summaries. Acts strictly as a runaway ceiling: well-formed summaries
 * below the budget pass through unchanged.
 */

import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";

export const DEFAULT_MAX_COMPACTION_SUMMARY_TOKENS = 4_000;
export const MIN_COMPACTION_SUMMARY_TOKENS = 1_200;
const MIN_EXPLICIT_OVERRIDE_TOKENS = 64;
const CONTEXT_WINDOW_SUMMARY_RATIO = 0.12;

type SectionKind =
  | "goal"
  | "constraints"
  | "progress_header"
  | "in_progress"
  | "blocked"
  | "open_questions"
  | "next_steps"
  | "active_files"
  | "done"
  | "decisions"
  | "context"
  | "unknown";

interface ParsedSection {
  readonly headingLine: string | null;
  readonly kind: SectionKind;
  lines: string[];
}

const CORE_KINDS = new Set<SectionKind>([
  "goal",
  "constraints",
  "progress_header",
  "in_progress",
  "blocked",
  "open_questions",
  "next_steps",
]);

/**
 * Conservative CJK-aware token estimate (ASCII ~4 chars/token, non-ASCII ~1.5 chars/token).
 */
export function estimateSummaryTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

/**
 * Computes the effective O(1) summary body token ceiling, scaling down gracefully
 * for smaller context windows while honoring explicit positive overrides.
 */
export function computeCompactionSummaryTokenBudget(options?: {
  readonly maxTokens?: number;
  readonly contextWindow?: number;
}): number {
  if (
    typeof options?.maxTokens === "number" &&
    Number.isFinite(options.maxTokens) &&
    options.maxTokens > 0
  ) {
    return Math.max(MIN_EXPLICIT_OVERRIDE_TOKENS, Math.floor(options.maxTokens));
  }
  if (
    typeof options?.contextWindow === "number" &&
    Number.isFinite(options.contextWindow) &&
    options.contextWindow > 0
  ) {
    const scaled = Math.floor(options.contextWindow * CONTEXT_WINDOW_SUMMARY_RATIO);
    return Math.min(DEFAULT_MAX_COMPACTION_SUMMARY_TOKENS, Math.max(MIN_COMPACTION_SUMMARY_TOKENS, scaled));
  }
  return DEFAULT_MAX_COMPACTION_SUMMARY_TOKENS;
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

function classifyHeading(headingText: string): SectionKind {
  const h = headingText.trim().toLowerCase();
  if (/^(?:(?:goal|objective|task\s+goal)\b|目标|任务目标)/u.test(h)) return "goal";
  if (/^(?:(?:constraints?|preferences?|rules?)\b|约束|偏好|规则)/u.test(h)) return "constraints";
  if (/^(?:(?:in\s+progress|currently|ongoing)\b|进行中|当前进展)/u.test(h)) return "in_progress";
  if (/^(?:(?:blocked|blockers?)\b|阻塞)/u.test(h)) return "blocked";
  if (/^(?:(?:open\s+questions?|gaps?|unknowns?)\b|未决|空白|待确认|开放问题)/u.test(h)) return "open_questions";
  if (/^(?:(?:next\s+steps?|forward\s+plan|remaining)\b|下一步|后续步骤|接下来)/u.test(h)) return "next_steps";
  if (/^(?:(?:progress|status)\b|进展|进度|状态)/u.test(h)) return "progress_header";
  if (/^(?:(?:done|completed|finished)\b|已完成|完成)/u.test(h)) return "done";
  if (/^(?:(?:key\s+decisions?|decisions?)\b|关键决策|决策)/u.test(h)) return "decisions";
  if (/^(?:(?:active\s+files?|files?(?:\s+&\s+symbols)?|symbols?)\b|活跃文件|相关文件|文件与符号)/u.test(h)) return "active_files";
  if (/^(?:(?:critical\s+context|context|background|notes?)\b|上下文|背景|备注)/u.test(h)) return "context";
  return "unknown";
}

function parseSections(text: string): ParsedSection[] {
  const sections: ParsedSection[] = [];
  let current: ParsedSection = { headingLine: null, kind: "unknown", lines: [] };
  let activeFence: string | null = null;

  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const headingMatch = !activeFence ? /^(#{2,3})\s+(.+?)\s*$/.exec(trimmed) : null;
    if (headingMatch?.[2]) {
      if (current.headingLine !== null || current.lines.some((l) => l.trim().length > 0)) {
        sections.push(current);
      }
      current = {
        headingLine: line,
        kind: classifyHeading(headingMatch[2]),
        lines: [],
      };
      continue;
    }
    activeFence = nextFenceState(trimmed, activeFence);
    current.lines.push(line);
  }
  if (current.headingLine !== null || current.lines.some((l) => l.trim().length > 0)) {
    sections.push(current);
  }
  return sections;
}

function renderSections(sections: readonly ParsedSection[]): string {
  const blocks: string[] = [];
  for (const sec of sections) {
    const body = sec.lines.join("\n").trim();
    if (sec.headingLine !== null) {
      blocks.push(body ? `${sec.headingLine}\n${body}` : sec.headingLine);
    } else if (body) {
      blocks.push(body);
    }
  }
  return blocks.join("\n\n").trim();
}

function splitSectionItems(lines: readonly string[]): string[][] {
  const items: string[][] = [];
  let current: string[] = [];
  let activeFence: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const isTopBullet = !activeFence && /^(?:[-*•]|\d+[.)])\s+/.test(line);
    if (isTopBullet && current.length > 0) {
      items.push(current);
      current = [line];
    } else if (!trimmed && current.length === 0) {
      continue;
    } else {
      current.push(line);
    }
    activeFence = nextFenceState(trimmed, activeFence);
  }
  if (current.length > 0) items.push(current);
  return items;
}

function trimOldestItems(sec: ParsedSection, keepNewest: number, marker: string): boolean {
  const items = splitSectionItems(sec.lines);
  if (items.length <= keepNewest) return false;
  const kept = items.slice(items.length - keepNewest);
  const hasMarker = kept.some((block) => block.some((line) => line.includes(marker)));
  sec.lines = hasMarker ? kept.flat() : [marker, ...kept.flat()];
  return true;
}

function closeUnclosedMarkdownFence(text: string): string {
  let activeFence: string | null = null;
  for (const line of text.split(/\r?\n/u)) {
    activeFence = nextFenceState(line.trim(), activeFence);
  }
  if (!activeFence) return text;
  const closing = activeFence[0]!.repeat(activeFence.length);
  return `${text.trimEnd()}\n${closing}`;
}

function trimTextToTokenBudget(text: string, maxTokens: number): string {
  // Always redact high-confidence secrets BEFORE slicing text (REVIEW.md #10).
  const redacted = redactHighConfidenceSecrets(text).text;
  if (estimateSummaryTokens(redacted) <= maxTokens) return closeUnclosedMarkdownFence(redacted);

  const marker = "\n...[trimmed to stay within compaction summary budget; see compaction archive]...\n";
  const markerTokens = estimateSummaryTokens(marker);
  const contentBudget = Math.max(24, maxTokens - markerTokens - 4);
  const totalTokens = Math.max(1, estimateSummaryTokens(redacted));
  const cps = Array.from(redacted);
  let targetChars = Math.max(48, Math.floor(cps.length * (contentBudget / totalTokens) * 0.92));

  for (let round = 0; round < 6; round += 1) {
    const headLen = Math.max(24, Math.floor(targetChars * 0.55));
    const tailLen = Math.max(16, targetChars - headLen);
    if (headLen + tailLen >= cps.length) return closeUnclosedMarkdownFence(redacted);
    const headPart = closeUnclosedMarkdownFence(cps.slice(0, headLen).join("").trimEnd());
    const tailPart = cps.slice(cps.length - tailLen).join("").trimStart();
    const candidate = closeUnclosedMarkdownFence(`${headPart}${marker}${tailPart}`);
    if (estimateSummaryTokens(candidate) <= maxTokens) return candidate;
    targetChars = Math.max(32, Math.floor(targetChars * 0.78));
  }
  const safeSliceLen = Math.max(32, Math.floor(targetChars));
  return closeUnclosedMarkdownFence(`${cps.slice(0, safeSliceLen).join("").trimEnd()}\n...[trimmed]`);
}

function dropLowPrioritySections(sections: ParsedSection[], budget: number): ParsedSection[] {
  const hasRecognizedCore = sections.some((s) => CORE_KINDS.has(s.kind));
  let current = [...sections];

  for (const kind of ["context", "unknown"] as const) {
    if (estimateSummaryTokens(renderSections(current)) <= budget) return current;
    if (kind === "unknown" && !hasRecognizedCore) continue;
    current = current.filter((sec, idx) => {
      if (sec.kind !== kind) return true;
      // Preserve opening/closing blocks when headings are unrecognized.
      if (kind === "unknown" && (idx === 0 || idx === current.length - 1)) return true;
      return false;
    });
  }
  return current;
}

function trimStructuredSectionLists(sections: ParsedSection[], budget: number): void {
  const passes: ReadonlyArray<{ kind: SectionKind; keep: number; marker: string }> = [
    { kind: "decisions", keep: 6, marker: "- ... (earlier decisions omitted; see compaction archive)" },
    { kind: "done", keep: 6, marker: "- ... (earlier completed items omitted; see compaction archive)" },
    { kind: "active_files", keep: 15, marker: "- ... (earlier file references omitted; see compaction archive)" },
    { kind: "decisions", keep: 3, marker: "- ... (earlier decisions omitted; see compaction archive)" },
    { kind: "done", keep: 3, marker: "- ... (earlier completed items omitted; see compaction archive)" },
    { kind: "active_files", keep: 8, marker: "- ... (earlier file references omitted; see compaction archive)" },
  ];

  for (const pass of passes) {
    if (estimateSummaryTokens(renderSections(sections)) <= budget) return;
    for (const sec of sections) {
      if (sec.kind === pass.kind) {
        trimOldestItems(sec, pass.keep, pass.marker);
      }
    }
  }
}

/**
 * Deterministically enforces an O(1) token budget on the LLM-generated summary body.
 * Trims lowest-priority sections first while protecting core active-work sections
 * (`Goal`, `In Progress`, `Blocked`, `Open Questions & Gaps`, `Next Steps`) across
 * both English and Chinese headings.
 */
export function enforceCompactionSummaryBudget(
  summaryBody: string,
  options?: { readonly maxTokens?: number; readonly contextWindow?: number },
): string {
  const trimmed = summaryBody.trim();
  if (!trimmed) return "";
  const budget = computeCompactionSummaryTokenBudget(options);
  if (estimateSummaryTokens(trimmed) <= budget) return trimmed;

  const sections = dropLowPrioritySections(parseSections(trimmed), budget);
  trimStructuredSectionLists(sections, budget);

  const rendered = renderSections(sections);
  if (estimateSummaryTokens(rendered) <= budget) return rendered;

  return trimTextToTokenBudget(rendered, budget);
}
