import {
  type PromptSuggestionContextMessageLike,
  sanitizeSuggestionText,
} from "./suggestion-context.js";

export const PROMPT_SUGGESTION_MAX_CHARS = 120;
export const PROMPT_SUGGESTION_MAX_CANDIDATES = 3;

const SKILL_SUGGESTION_PREFIX_RE = /^\/skill(?::([^\s]*))?(?:\s+.*)?$/iu;
const SLASH_COMMAND_PREFIX_RE = /^\/([a-z][a-z0-9_-]*)(?:\s+.*)?$/u;

const ABSTAIN_WORDS =
  /^(?:empty|none|no_?prediction|nothing|null|n\/?a|无|暂无|没有|空|无建议|没有建议|无需操作|不需要|无下一步)$/iu;

const NON_ACTION_FILLER =
  /^(?:不用了|不需要了|先这样|就这样|暂时不用|谢谢你?|多谢|好的?|明白了?|知道了|收到|再见|辛苦了|继续|thanks|thankyou|nothanks|ok(?:ay)?|gotit|bye|goodbye|continue)+$/u;

const OUTER_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["“", "”"],
];

const LIST_MARKER_PREFIX_RE = /^\s*(?:[-*•]+|\d+[.)])\s+/u;
const SAFE_TRAILING_ASCII_PERIOD_RE = /[A-Za-z\u4e00-\u9fff]\.$/u;
const CODE_FENCE_RE = /(?:^|\n)\s*(?:```|~~~)/u;
const ASSISTANT_VOICE_PREFIX_RE =
  /^(?:let me\b|i(?:'ll| will| have|'ve| can| am|'m)\b|here(?:'s| is| are)\b|sure[,!:\s]|certainly[,!:\s]|of course[,!:\s]|好的[，, ]*我(?:来|会|已经|可以)|我(?:来帮你|已经|可以帮你|会先|先帮你))/iu;

export type PromptSuggestionValidationResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly abstained: boolean };

export type PromptSuggestionsValidationResult =
  | { readonly ok: true; readonly texts: readonly string[] }
  | { readonly ok: false; readonly abstained: boolean };

export function readSuggestionTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("");
}

function normalizeForComparison(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\s]/gu, "");
}

function normalizeMaxCandidates(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return PROMPT_SUGGESTION_MAX_CANDIDATES;
  return Math.max(1, Math.floor(raw));
}

function stripOuterQuotes(text: string): string {
  if (text.length < 2) return text;
  for (const [open, close] of OUTER_QUOTE_PAIRS) {
    if (text.startsWith(open) && text.endsWith(close)) {
      const inner = text.slice(open.length, text.length - close.length);
      if (!inner.includes(open) && !inner.includes(close)) return inner.trim();
    }
  }
  return text;
}

function stripOuterBold(text: string): string {
  if (text.length > 4 && text.startsWith("**") && text.endsWith("**")) {
    const inner = text.slice(2, -2);
    if (!inner.includes("**")) return inner.trim();
  }
  return text;
}

function isAbstention(text: string): boolean {
  return (
    /^[(（[【].*[)）\]】]$/su.test(text) ||
    ABSTAIN_WORDS.test(text) ||
    ABSTAIN_WORDS.test(normalizeForComparison(text))
  );
}

function isNonActionSuggestion(text: string): boolean {
  return NON_ACTION_FILLER.test(normalizeForComparison(text));
}

function isTextOnlyStopCompletion(message: PromptSuggestionContextMessageLike): boolean {
  if (message.stopReason !== "stop" || message.errorMessage) return false;
  if (!Array.isArray(message.content)) return typeof message.content === "string";
  return message.content.every((part) => part.type === "text" || part.type === "thinking");
}

function isAllowedSlashSuggestion(
  text: string,
  options?: { readonly allowedSkillNames?: ReadonlySet<string>; readonly allowedCommands?: ReadonlySet<string> },
): boolean {
  const skillMatch = SKILL_SUGGESTION_PREFIX_RE.exec(text);
  if (skillMatch) {
    const skillName = skillMatch[1];
    return Boolean(text.startsWith("/skill:") && skillName && options?.allowedSkillNames?.has(skillName));
  }
  const cmdMatch = SLASH_COMMAND_PREFIX_RE.exec(text);
  const cmdName = cmdMatch?.[1];
  return Boolean(cmdName && options?.allowedCommands?.has(cmdName));
}

/**
 * Cleans stray formatting from a single model-predicted prompt line without
 * corrupting valid terminal commands (preserves `git add .`, `...`, and
 * multi-span inline backticks/quotes).
 */
export function cleanSuggestionLine(raw: string): string {
  let out = sanitizeSuggestionText(raw).replace(LIST_MARKER_PREFIX_RE, "").trim();
  out = stripOuterBold(out);
  out = stripOuterQuotes(out);
  out = stripOuterBold(out);
  if (out.endsWith("。")) {
    out = out.slice(0, -1).trim();
  } else if (SAFE_TRAILING_ASCII_PERIOD_RE.test(out) && !out.endsWith("..")) {
    out = out.slice(0, -1).trim();
  }
  return out;
}

function isValidCandidateText(
  text: string,
  previousNorm: string,
  options?: { readonly allowedSkillNames?: ReadonlySet<string>; readonly allowedCommands?: ReadonlySet<string> },
): boolean {
  if (!text || isAbstention(text)) return false;
  if (text.length > PROMPT_SUGGESTION_MAX_CHARS) return false;
  if (isNonActionSuggestion(text) || ASSISTANT_VOICE_PREFIX_RE.test(text)) return false;
  if (previousNorm && normalizeForComparison(text) === previousNorm) return false;
  if (text.startsWith("/") && !isAllowedSlashSuggestion(text, options)) return false;
  return true;
}

export function validatePromptSuggestion(
  message: PromptSuggestionContextMessageLike,
  previousUserText: string,
  options?: {
    readonly allowedSkillNames?: ReadonlySet<string>;
    readonly allowedCommands?: ReadonlySet<string>;
  },
): PromptSuggestionValidationResult {
  if (!isTextOnlyStopCompletion(message)) return { ok: false, abstained: false };
  const rawText = readSuggestionTextContent(message.content).trim();
  if (!rawText || isAbstention(rawText)) return { ok: false, abstained: true };
  if (/[\r\n]/u.test(rawText)) return { ok: false, abstained: false };

  const text = stripOuterQuotes(sanitizeSuggestionText(rawText));
  if (!text || isAbstention(text)) return { ok: false, abstained: true };
  const prevNorm = previousUserText ? normalizeForComparison(previousUserText) : "";
  if (!isValidCandidateText(text, prevNorm, options)) return { ok: false, abstained: false };
  return { ok: true, text };
}

function collectValidatedCandidates(
  rawLines: readonly string[],
  previousUserText: string,
  maxCandidates: number,
  options?: {
    readonly allowedSkillNames?: ReadonlySet<string>;
    readonly allowedCommands?: ReadonlySet<string>;
  },
): string[] {
  const prevNorm = previousUserText ? normalizeForComparison(previousUserText) : "";
  const seen = new Set<string>();
  const accepted: string[] = [];
  for (const line of rawLines) {
    const cleaned = cleanSuggestionLine(line);
    if (!isValidCandidateText(cleaned, prevNorm, options)) continue;
    const key = normalizeForComparison(cleaned) || cleaned;
    if (seen.has(key)) continue;
    seen.add(key);
    accepted.push(cleaned);
    if (accepted.length >= maxCandidates) break;
  }
  return accepted;
}

function extractSuggestionLines(
  rawText: string,
  maxCandidates: number,
): { readonly ok: true; readonly lines: readonly string[] } | { readonly ok: false; readonly abstained: boolean } {
  if (CODE_FENCE_RE.test(rawText)) return { ok: false, abstained: false };
  const rawLines = rawText.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (rawLines.length === 0) return { ok: false, abstained: true };
  if (rawLines.length > maxCandidates + 5) return { ok: false, abstained: false };
  if (rawLines.length >= 2) {
    const sanitizedFirst = stripOuterBold(sanitizeSuggestionText(rawLines[0]!));
    if (/[:：]$/u.test(sanitizedFirst)) {
      if (ASSISTANT_VOICE_PREFIX_RE.test(sanitizedFirst)) return { ok: false, abstained: false };
      rawLines.shift();
    }
  }
  const firstRaw = rawLines[0] ?? "";
  const firstClean = cleanSuggestionLine(firstRaw);
  if (!firstClean || isAbstention(firstRaw) || isAbstention(firstClean)) {
    return { ok: false, abstained: true };
  }
  if (firstClean.length > PROMPT_SUGGESTION_MAX_CHARS || ASSISTANT_VOICE_PREFIX_RE.test(firstClean)) {
    return { ok: false, abstained: false };
  }
  return { ok: true, lines: rawLines };
}

/**
 * Parses and validates 1..3 distinct main-session prompt suggestions from a
 * text-only stop completion, rejecting fenced code blocks or runaway assistant
 * prose (so Mode A falls back cleanly to Mode B), dropping optional colon
 * preambles, cleaning stray list/markdown markers, aborting all on first-line
 * abstention, and deduplicating.
 */
export function validatePromptSuggestions(
  message: PromptSuggestionContextMessageLike,
  previousUserText: string,
  options?: {
    readonly allowedSkillNames?: ReadonlySet<string>;
    readonly allowedCommands?: ReadonlySet<string>;
    readonly maxCandidates?: number;
  },
): PromptSuggestionsValidationResult {
  if (!isTextOnlyStopCompletion(message)) return { ok: false, abstained: false };
  const rawText = readSuggestionTextContent(message.content).trim();
  if (!rawText || isAbstention(rawText)) return { ok: false, abstained: true };
  const maxCandidates = normalizeMaxCandidates(options?.maxCandidates);
  const extracted = extractSuggestionLines(rawText, maxCandidates);
  if (!extracted.ok) return extracted;
  const accepted = collectValidatedCandidates(extracted.lines, previousUserText, maxCandidates, options);
  return accepted.length > 0 ? { ok: true, texts: accepted } : { ok: false, abstained: false };
}
