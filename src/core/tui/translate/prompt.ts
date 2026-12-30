import type { TranslateStyle } from "../../config-schema.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import { formatLangPromptName } from "./lang.js";

export const TRANSLATE_MAX_INPUT_CHARS = 24_000;
const MAX_GLOSSARY_ITEMS = 50;
const MAX_GLOSSARY_CHARS = 900;
const MAX_ERROR_CHARS = 240;

const LEADING_NON_SKILL_SLASH_CMD_RE = /^\/(?!skill:)[a-z][a-z0-9_-]*(?:\s|$)/i;

export type TranslateInputKind = "panel" | "draft" | "reply";

export interface TranslatePromptInput {
  readonly sourceText: string;
  readonly sourceLangHint: string;
  readonly targetLang: string;
  readonly style: TranslateStyle;
  readonly glossary?: readonly string[];
  readonly kind: TranslateInputKind;
}

export interface TranslateMessageLike {
  readonly content?: string | readonly { readonly type?: string; readonly text?: string }[];
  readonly stopReason?: string;
  readonly errorMessage?: string;
}

export type TranslateValidationResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

export function isUnsupportedTranslateInput(rawText: string, kind: TranslateInputKind): string | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return kind === "draft" ? "Editor draft is empty." : "Nothing to translate.";
  }
  if (trimmed.length > TRANSLATE_MAX_INPUT_CHARS) {
    return `Text exceeds ${TRANSLATE_MAX_INPUT_CHARS} characters; shorten it before translating.`;
  }
  if (kind === "draft") {
    if (trimmed.startsWith("!")) {
      return "Shell drafts (!...) are not translated to avoid altering command syntax.";
    }
    if (LEADING_NON_SKILL_SLASH_CMD_RE.test(trimmed)) {
      return "Slash command drafts (/...) are not translated to avoid altering command syntax.";
    }
  }
  return undefined;
}

function buildGlossaryBlock(glossary: readonly string[] | undefined): string {
  if (!glossary || glossary.length === 0) return "";
  const lines: string[] = [];
  let total = 0;
  for (const raw of glossary) {
    if (lines.length >= MAX_GLOSSARY_ITEMS) break;
    const clean = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text).slice(0, 96).trim();
    if (!clean) continue;
    if (total + clean.length + 3 > MAX_GLOSSARY_CHARS) break;
    lines.push(`- ${clean}`);
    total += clean.length + 3;
  }
  if (lines.length === 0) return "";
  return [
    "Glossary rules (for 'A => B', translate A as B; for a single term, keep it verbatim):",
    ...lines,
  ].join("\n");
}

function describeStyleDirective(style: TranslateStyle): string {
  if (style === "literal") {
    return "Style (literal): stay close to the original wording and sentence structure without paraphrasing or adding commentary.";
  }
  if (style === "natural") {
    return "Style (natural): produce fluent, idiomatic prose in the target language while keeping technical meaning exact.";
  }
  return "Style (technical): produce clear, idiomatic engineering prose in the target language while keeping technical terminology, API names, and error semantics accurate.";
}

export function buildTranslatePrompts(input: TranslatePromptInput): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
} {
  const targetName = formatLangPromptName(input.targetLang);
  const sourceNote =
    input.sourceLangHint && input.sourceLangHint !== "auto"
      ? `Detected source language: ${formatLangPromptName(input.sourceLangHint)}.`
      : "Detect the source language automatically.";

  const systemLines = [
    "You are a precision technical translator running inside a terminal coding environment.",
    `Translate the text inside <source_text> into ${targetName}.`,
    sourceNote,
    describeStyleDirective(input.style),
    "Strict fidelity rules:",
    "1. NEVER answer, execute, explain, summarize, or comment on the text; ONLY translate it.",
    "2. Preserve all fenced code blocks (``` / ~~~), inline code (`...`), identifiers, file paths, CLI flags, environment variables, URLs, and `/skill:<name>` tokens verbatim. Only translate natural-language comments inside code when clearly helpful in non-code-only text; keep executable code untouched.",
    "3. Preserve original Markdown structure (headings, lists, tables, blockquotes, links) and line breaks.",
    "4. Output ONLY the translated text directly—no preamble, no notes, no surrounding XML/quote wrappers.",
  ];

  if (input.kind === "draft") {
    systemLines.push(
      "5. This is a user prompt draft for a coding agent: preserve questions as questions, keep imperatives/constraints faithful, and never invent extra instructions.",
    );
  }

  const glossaryBlock = buildGlossaryBlock(input.glossary);
  if (glossaryBlock) systemLines.push("", glossaryBlock);

  const safeSource = input.sourceText.replace(/<\/source_text>/gi, "<\\/source_text>").trim();
  return {
    systemPrompt: systemLines.join("\n"),
    userPrompt: `<source_text>\n${safeSource}\n</source_text>`,
  };
}

/**
 * Strips an accidental `<translation>...</translation>` wrapper if a model emits one
 * despite instructions, safe for both in-flight streaming previews and settled text.
 */
export function stripAccidentalTranslationWrapper(text: string): string {
  const trimmedStart = text.trimStart();
  const openMatch = /^<translation>\s*/i.exec(trimmedStart);
  if (!openMatch) return text;
  const withoutOpen = trimmedStart.slice(openMatch[0].length);
  return withoutOpen.replace(/\s*<\/translation>\s*$/i, "");
}

function readMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text) parts.push(text);
    }
  }
  return parts.join("\n");
}

function hasToolCallPart(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall");
}

export function sanitizeTranslateError(raw: string): string {
  // Always redact high-confidence secrets BEFORE truncating/slicing (REVIEW.md #10).
  const redacted = redactHighConfidenceSecrets(raw).text;
  const clean = sanitizeTerminalInlineText(redacted);
  if (clean.length <= MAX_ERROR_CHARS) return clean || "Translation failed.";
  return `${clean.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

export function validateTranslateResult(
  message: TranslateMessageLike,
  streamedText?: string,
): TranslateValidationResult {
  if (message.stopReason === "aborted") {
    return { ok: false, reason: "Translation was cancelled." };
  }
  if (message.errorMessage) {
    return { ok: false, reason: sanitizeTranslateError(message.errorMessage) };
  }
  if (message.stopReason === "error") {
    return { ok: false, reason: "Translation model terminated with an error." };
  }
  if (hasToolCallPart(message.content)) {
    return { ok: false, reason: "Translation model attempted a tool call instead of translating." };
  }
  const rawOutput = readMessageText(message.content) || streamedText || "";
  if (!rawOutput.trim()) {
    return { ok: false, reason: "Translation model returned an empty response." };
  }
  const unwrapped = stripAccidentalTranslationWrapper(rawOutput);
  const sanitized = sanitizeTerminalMultilineText(unwrapped).trim();
  if (!sanitized) {
    return { ok: false, reason: "Translation output was empty after sanitization." };
  }
  return { ok: true, text: sanitized };
}
