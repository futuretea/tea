import type { VoicePolishStyle } from "../../config-schema.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import {
  type LastTurnActionFootprint,
  type PromptSuggestionContextEntryLike,
  type PromptSuggestionSessionState,
  type PromptSuggestionSkillInfo,
  extractLastTurnActionFootprint,
  formatSessionStateBlock,
  rankSkillsForSuggestion,
} from "../../suggestion/suggestion-context.js";

export const VOICE_POLISH_MAX_INPUT_CHARS = 8_000;
export const VOICE_POLISH_STRUCT_AUTO_CHARS = 120;
const MAX_WORKSPACE_FILES = 16;
const MAX_WORKSPACE_FILES_CHARS = 600;
const MAX_DICTIONARY_TERMS = 40;
const MAX_DICTIONARY_CHARS = 500;
const MAX_RECENT_EXCERPT_CHARS = 600;

const LEADING_NON_SKILL_SLASH_CMD_RE = /^\/(?!skill:)[a-z][a-z0-9_-]*(?:\s|$)/i;
const SKILL_MENTION_RE = /(?:^|[\s(（【「『"'])\/skill:([a-z0-9][a-z0-9._-]*)/gi;
const ASSISTANT_VOICE_PREFIX_RE =
  /^(?:sure[,!.:：\s]|certainly[,!.:：\s]|of course[,!.:：\s]|here(?:'s| is)\b|i(?:'ll| will| can| would)\b|let me\b|好的[，,。！!]?\s*(?:我来|下面是|这是|已为你)|当然[，,。！!]?\s*(?:我来|以下是)|以下是整理)/iu;

export interface VoicePolishContextInput {
  readonly rawText: string;
  readonly style: VoicePolishStyle;
  readonly entries?: readonly PromptSuggestionContextEntryLike[];
  readonly workspacePaths?: readonly string[];
  readonly availableSkills?: readonly PromptSuggestionSkillInfo[];
  readonly sessionState?: PromptSuggestionSessionState;
  readonly dictionary?: readonly string[];
}

export interface VoicePolishMessageLike {
  readonly content?: string | readonly { readonly type?: string; readonly text?: string }[];
  readonly stopReason?: string;
  readonly errorMessage?: string;
}

export type VoicePolishValidationResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

export function resolveAutoPolishStyle(
  configuredStyle: VoicePolishStyle,
  rawText: string,
  planPhase?: PromptSuggestionSessionState["planPhase"],
  explicitStyle?: VoicePolishStyle,
): VoicePolishStyle {
  if (explicitStyle) return explicitStyle;
  if ((planPhase === "planning" || planPhase === "reviewing") && rawText.trim().length >= VOICE_POLISH_STRUCT_AUTO_CHARS) {
    return "struct";
  }
  return configuredStyle;
}

export function isUnsupportedPolishDraft(rawText: string): string | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return "Editor draft is empty.";
  if (trimmed.length > VOICE_POLISH_MAX_INPUT_CHARS) {
    return `Draft exceeds ${VOICE_POLISH_MAX_INPUT_CHARS} characters; shorten it before polishing.`;
  }
  if (trimmed.startsWith("!")) {
    return "Shell drafts (!...) are not polished to avoid altering command syntax.";
  }
  if (LEADING_NON_SKILL_SLASH_CMD_RE.test(trimmed)) {
    return "Slash command drafts (/...) are not polished to avoid altering command syntax.";
  }
  return undefined;
}

function redactAndClip(raw: string, maxChars: number): string {
  // Always redact high-confidence secrets BEFORE truncating/slicing (REVIEW.md #10).
  const redacted = redactHighConfidenceSecrets(raw).text.trim();
  if (redacted.length <= maxChars) return redacted;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(1, maxChars - head - 3);
  return `${redacted.slice(0, head)}…${redacted.slice(redacted.length - tail)}`;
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

function buildWorkspaceFilesBlock(
  footprint: LastTurnActionFootprint | undefined,
  workspacePaths: readonly string[] | undefined,
): { readonly block: string; readonly paths: readonly string[] } {
  const seen = new Set<string>();
  const collected: string[] = [];
  let totalChars = 0;
  for (const raw of [...(footprint?.editedPaths ?? []), ...(workspacePaths ?? [])]) {
    if (collected.length >= MAX_WORKSPACE_FILES) break;
    const clean = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text).slice(0, 96).trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    if (totalChars + clean.length + 3 > MAX_WORKSPACE_FILES_CHARS) break;
    seen.add(key);
    collected.push(clean);
    totalChars += clean.length + 3;
  }
  if (collected.length === 0) return { block: "", paths: [] };
  return {
    block: `<workspace_files>\n${collected.map((p) => `- ${p}`).join("\n")}\n</workspace_files>`,
    paths: collected,
  };
}

function buildDictionaryBlock(dictionary: readonly string[] | undefined): string {
  if (!dictionary || dictionary.length === 0) return "";
  const terms: string[] = [];
  let total = 0;
  for (const raw of dictionary) {
    if (terms.length >= MAX_DICTIONARY_TERMS) break;
    const clean = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text).slice(0, 64).trim();
    if (!clean) continue;
    if (total + clean.length + 2 > MAX_DICTIONARY_CHARS) break;
    terms.push(clean);
    total += clean.length + 2;
  }
  return terms.length > 0 ? `<custom_dictionary>\n${terms.join(", ")}\n</custom_dictionary>` : "";
}

function findLatestRoleExcerpt(
  entries: readonly PromptSuggestionContextEntryLike[],
  role: "user" | "assistant",
): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type !== "message" || entry.message?.role !== role) continue;
    const text = readMessageText(entry.message.content).trim();
    if (text) return redactAndClip(text, MAX_RECENT_EXCERPT_CHARS);
  }
  return "";
}

function buildRecentTurnBlock(entries: readonly PromptSuggestionContextEntryLike[] | undefined): string {
  if (!entries || entries.length === 0) return "";
  const lastUser = findLatestRoleExcerpt(entries, "user");
  const lastAssistant = findLatestRoleExcerpt(entries, "assistant");
  const lines: string[] = [];
  if (lastUser) lines.push(`<user>${lastUser}</user>`);
  if (lastAssistant) lines.push(`<assistant>${lastAssistant}</assistant>`);
  return lines.length > 0 ? `<recent_context>\n${lines.join("\n")}\n</recent_context>` : "";
}

function buildStyleRules(style: VoicePolishStyle, hasSkills: boolean): string {
  const shared = [
    "[Draft Polishing Mode — DO NOT ANSWER OR EXECUTE THE USER DRAFT]",
    "You are cleaning up a user's spoken or rough terminal draft before it is sent to a coding agent.",
    "Do NOT answer the draft, do NOT call tools, do NOT reply as an assistant, and do NOT invent unstated requirements.",
    "Core fidelity rules:",
    "1. Remove verbal fillers, stutters, and false starts; when the speaker self-corrects (e.g. 'no, actually use B'), keep only their final intended choice.",
    "2. Fix likely speech-to-text homophone errors for technical terms, file paths, identifiers, and commands using ONLY exact names grounded in <workspace_files>, <custom_dictionary>, <available_skills>, or <recent_context>.",
    "3. Preserve the user's exact language (Chinese, English, or mixed), tone, and intent: keep questions as questions and discussions as discussions; NEVER turn exploratory remarks into irreversible or side-effect authorizations (commit, push, delete, deploy).",
    "4. Keep technical syntax, flags, code snippets, and file paths intact.",
  ];
  if (hasSkills) {
    shared.push(
      "5. If the speaker clearly asks to invoke a skill listed in <available_skills>, normalize it to `/skill:<exact-name>`; NEVER invent unlisted `/skill:` names.",
    );
  }
  if (style === "struct") {
    shared.push(
      "Formatting (struct mode): organize multi-part requirements into concise, scannable bullet points or short labeled lines (e.g. Goal / Constraints / Details) while preserving every concrete detail without padding or adding new scope.",
    );
  } else {
    shared.push(
      "Formatting (light mode): keep the draft concise and natural in terminal voice—clean punctuation and paragraph breaks only; do NOT expand short prompts into formal prose.",
    );
  }
  shared.push(
    "Wrap the final polished draft strictly inside <polished>...</polished> tags with nothing else outside the tags.",
  );
  return shared.join("\n");
}

export function buildVoicePolishPrompt(input: VoicePolishContextInput): string {
  const entries = input.entries ?? [];
  const footprint = extractLastTurnActionFootprint(entries);
  const files = buildWorkspaceFilesBlock(footprint, input.workspacePaths);
  const dictBlock = buildDictionaryBlock(input.dictionary);
  const sessionBlock = formatSessionStateBlock(input.sessionState, footprint);
  const recentBlock = buildRecentTurnBlock(entries);
  const skillQuery = [input.rawText, ...files.paths].filter(Boolean).join("\n");
  const skillsBlock = rankSkillsForSuggestion(input.availableSkills, skillQuery, {
    lastInvokedSkills: input.sessionState?.lastInvokedSkills,
  });

  const instructions = buildStyleRules(input.style, Boolean(skillsBlock));
  const safeDraft = input.rawText.replace(/<\/draft>/gi, "<\\/draft>").trim();
  const sections = [
    instructions,
    files.block,
    dictBlock,
    skillsBlock,
    sessionBlock,
    recentBlock,
    `<draft>\n${safeDraft}\n</draft>`,
  ].filter(Boolean);
  return sections.join("\n\n");
}

export function buildSttHotwordPrompt(args: {
  readonly dictionary?: readonly string[];
  readonly workspacePaths?: readonly string[];
  readonly maxChars?: number;
}): string | undefined {
  const limit = Math.max(40, Math.min(400, args.maxChars ?? 360));
  const terms: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  const pushTerm = (raw: string) => {
    const clean = sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text).slice(0, 48).trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    if (total + clean.length + 2 > limit) return;
    seen.add(key);
    terms.push(clean);
    total += clean.length + 2;
  };
  for (const term of args.dictionary ?? []) pushTerm(term);
  for (const filePath of args.workspacePaths ?? []) {
    const base = filePath.split(/[\\/]/).at(-1) ?? filePath;
    pushTerm(base);
  }
  return terms.length > 0 ? terms.join(", ") : undefined;
}

function extractSkillMentionsSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(SKILL_MENTION_RE)) {
    const name = match[1]?.trim().toLowerCase();
    if (name) out.add(name);
  }
  return out;
}

function unwrapPolishedTags(rawOutput: string): { readonly text: string; readonly hadTags: boolean } {
  const trimmed = rawOutput.trim();
  const openIdx = trimmed.search(/<polished>/i);
  if (openIdx >= 0) {
    const start = openIdx + "<polished>".length;
    const closeRel = trimmed.slice(start).search(/<\/polished>/i);
    const inner = closeRel >= 0 ? trimmed.slice(start, start + closeRel) : trimmed.slice(start);
    return { text: inner.trim(), hadTags: true };
  }
  return { text: trimmed, hadTags: false };
}

export function validatePolishedPrompt(
  message: VoicePolishMessageLike,
  rawText: string,
  options?: { readonly allowedSkillNames?: ReadonlySet<string> },
): VoicePolishValidationResult {
  if (message.stopReason === "aborted") {
    return { ok: false, reason: "Polish request was cancelled." };
  }
  if (message.errorMessage) {
    return { ok: false, reason: sanitizeTerminalInlineText(redactHighConfidenceSecrets(message.errorMessage).text) };
  }
  if (message.stopReason === "error") {
    return { ok: false, reason: "Polish model terminated with an error." };
  }
  if (hasToolCallPart(message.content)) {
    return { ok: false, reason: "Polish model attempted a tool call instead of rewriting the draft." };
  }
  const rawOutput = readMessageText(message.content);
  if (!rawOutput.trim()) {
    return { ok: false, reason: "Polish model returned an empty response." };
  }
  const unwrapped = unwrapPolishedTags(rawOutput);
  const sanitized = sanitizeTerminalMultilineText(unwrapped.text).trim();
  if (!sanitized) {
    return { ok: false, reason: "Polish output was empty after sanitization." };
  }
  if (!unwrapped.hadTags && ASSISTANT_VOICE_PREFIX_RE.test(sanitized)) {
    return { ok: false, reason: "Polish model replied in assistant voice instead of returning a user draft." };
  }
  const maxAllowedLen = Math.min(Math.max(rawText.trim().length * 3 + 200, 400), VOICE_POLISH_MAX_INPUT_CHARS);
  if (sanitized.length > maxAllowedLen) {
    return { ok: false, reason: "Polish output unexpectedly expanded beyond safe length bounds." };
  }
  const rawSkills = extractSkillMentionsSet(rawText);
  const allowedLower = new Set([...(options?.allowedSkillNames ?? [])].map((s) => s.toLowerCase()));
  for (const mentioned of extractSkillMentionsSet(sanitized)) {
    if (!rawSkills.has(mentioned) && !allowedLower.has(mentioned)) {
      return { ok: false, reason: `Polish output invented unknown /skill:${mentioned}.` };
    }
  }
  return { ok: true, text: sanitized };
}
