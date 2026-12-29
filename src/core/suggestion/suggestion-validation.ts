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

const CLOSING_FILLER_TOKEN_RE =
  /(?:不用了|不需要了|先这样|就这样|暂时不用|谢谢你?|多谢|感谢|辛苦了|明白了?|知道了|收到|再见|拜拜|thanks|thankyou|thx|nothanks|gotit|bye|goodbye)/u;

const PURE_CLOSING_OR_ACK_RE =
  /^(?:好的?|ok(?:ay)?|不用了|不需要了|先这样|就这样|暂时不用|谢谢你?|多谢|感谢|辛苦了|明白了?|知道了|收到|再见|拜拜|thanks|thankyou|thx|nothanks|gotit|bye|goodbye)+$/u;

const BARE_ACK_LINE_RE = /^(?:好的?|ok(?:ay)?|sure|certainly|of\s+course)[!！?？。.，,]*$/iu;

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
  /^(?:let me\b|i(?:'ll| will| have|'ve| can| am|'m)\b|here(?:'s| is| are)\b|(?:sure|certainly|of course)[,!.:\s]+(?:here(?:'s| is| are)\b|i(?:'ll| will| can| am|'m| have|'ve)\b|let me\b)|好的[，,！!。：:\s]*我(?:来|会|已经|可以)|我(?:来帮你|已经|可以帮你|会先|先帮你))/iu;

const META_LABEL_PREFIX_RE =
  /^(?:you (?:could|can|might|may) (?:ask|type|try|say)\b|try asking\b|suggested (?:prompt|next|follow-?up)\s*[:：]|next (?:prompt|question)\s*[:：]|你(?:可以|不妨)(?:问|输入|试着问|接着问)\s*[:：]?|(?:建议|推荐)(?:输入|提问|提示词|追问)\s*[:：])/iu;

const POLITE_PREFIX_RE = /^(?:(?:请|帮我|麻烦你?|能帮我|能否)\s*|(?:please|can you|could you|would you)\s+)+/iu;
const SENTENCE_SPLIT_RE = /(?:[。！？]+|[.!?]+(?=\s|$))/u;

export type PromptSuggestionValidationResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly abstained: boolean; readonly retryable: boolean };

export type PromptSuggestionsValidationResult =
  | { readonly ok: true; readonly texts: readonly string[] }
  | { readonly ok: false; readonly abstained: boolean; readonly retryable: boolean };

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

function normalizePromptCore(text: string): string {
  return normalizeForComparison(text.trim().replace(POLITE_PREFIX_RE, ""));
}

function hasTooManySentences(text: string): boolean {
  const sentences = text.split(SENTENCE_SPLIT_RE).map((part) => part.trim()).filter(Boolean);
  return sentences.length >= 3;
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

function isPureClosingFiller(text: string): boolean {
  const norm = normalizeForComparison(text);
  return Boolean(norm) && PURE_CLOSING_OR_ACK_RE.test(norm) && CLOSING_FILLER_TOKEN_RE.test(norm);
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
  if (text.length > PROMPT_SUGGESTION_MAX_CHARS || hasTooManySentences(text)) return false;
  if (
    isPureClosingFiller(text) ||
    ASSISTANT_VOICE_PREFIX_RE.test(text) ||
    META_LABEL_PREFIX_RE.test(text)
  ) {
    return false;
  }
  const candidateCore = normalizePromptCore(text);
  if (previousNorm && (normalizeForComparison(text) === previousNorm || (candidateCore && candidateCore === previousNorm))) {
    return false;
  }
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
  if (!isTextOnlyStopCompletion(message)) return { ok: false, abstained: false, retryable: true };
  const rawText = readSuggestionTextContent(message.content).trim();
  if (!rawText || isAbstention(rawText)) return { ok: false, abstained: true, retryable: false };
  if (/[\r\n]/u.test(rawText)) return { ok: false, abstained: false, retryable: true };

  const text = stripOuterQuotes(sanitizeSuggestionText(rawText));
  if (!text || isAbstention(text)) return { ok: false, abstained: true, retryable: false };
  if (text.length > PROMPT_SUGGESTION_MAX_CHARS || ASSISTANT_VOICE_PREFIX_RE.test(text)) {
    return { ok: false, abstained: false, retryable: true };
  }
  const prevNorm = previousUserText ? normalizePromptCore(previousUserText) || normalizeForComparison(previousUserText) : "";
  if (!isValidCandidateText(text, prevNorm, options)) return { ok: false, abstained: false, retryable: false };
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
  const prevNorm = previousUserText ? normalizePromptCore(previousUserText) || normalizeForComparison(previousUserText) : "";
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

function isModeConfusedReply(firstClean: string, cleanedLines: readonly string[]): boolean {
  if (firstClean.length > PROMPT_SUGGESTION_MAX_CHARS) return true;
  if (cleanedLines.some((line) => ASSISTANT_VOICE_PREFIX_RE.test(line))) return true;
  if (cleanedLines.length < 2 || !BARE_ACK_LINE_RE.test(firstClean)) return false;
  return cleanedLines.slice(1).some((line) => line.length > PROMPT_SUGGESTION_MAX_CHARS);
}

function extractSuggestionLines(
  rawText: string,
  maxCandidates: number,
):
  | { readonly ok: true; readonly lines: readonly string[] }
  | { readonly ok: false; readonly abstained: boolean; readonly retryable: boolean } {
  if (CODE_FENCE_RE.test(rawText)) return { ok: false, abstained: false, retryable: true };
  const rawLines = rawText.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (rawLines.length === 0) return { ok: false, abstained: true, retryable: false };
  if (rawLines.length > maxCandidates + 5) return { ok: false, abstained: false, retryable: true };
  if (rawLines.length >= 2) {
    const sanitizedFirst = stripOuterBold(sanitizeSuggestionText(rawLines[0]!));
    if (/[:：]$/u.test(sanitizedFirst)) {
      if (ASSISTANT_VOICE_PREFIX_RE.test(sanitizedFirst)) return { ok: false, abstained: false, retryable: true };
      rawLines.shift();
    }
  }
  const firstRaw = rawLines[0] ?? "";
  const cleanedLines = rawLines.map(cleanSuggestionLine);
  const firstClean = cleanedLines[0] ?? "";
  if (!firstClean || isAbstention(firstRaw) || isAbstention(firstClean)) {
    return { ok: false, abstained: true, retryable: false };
  }
  if (isModeConfusedReply(firstClean, cleanedLines)) {
    return { ok: false, abstained: false, retryable: true };
  }
  return { ok: true, lines: rawLines };
}

/**
 * Parses and validates 0..3 distinct main-session prompt suggestions from a
 * text-only stop completion, marking protocol/mode-confusion failures (tool
 * calls, fenced code blocks, assistant-voice prose, or runaway replies) as
 * `retryable: true` for Mode A -> Mode B fallback while treating abstentions
 * and content/safety-filtered no-value outputs as `retryable: false`.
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
  if (!isTextOnlyStopCompletion(message)) return { ok: false, abstained: false, retryable: true };
  const rawText = readSuggestionTextContent(message.content).trim();
  if (!rawText || isAbstention(rawText)) return { ok: false, abstained: true, retryable: false };
  const maxCandidates = normalizeMaxCandidates(options?.maxCandidates);
  const extracted = extractSuggestionLines(rawText, maxCandidates);
  if (!extracted.ok) return extracted;
  const accepted = collectValidatedCandidates(extracted.lines, previousUserText, maxCandidates, options);
  if (accepted.length > 0) return { ok: true, texts: accepted };
  const hasOverlongLine = extracted.lines.some((line) => cleanSuggestionLine(line).length > PROMPT_SUGGESTION_MAX_CHARS);
  return { ok: false, abstained: false, retryable: hasOverlongLine };
}
