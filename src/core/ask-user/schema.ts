import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

export const ASK_USER_TOOL_NAME = "ask_user";
export const ASK_USER_MIN_QUESTIONS = 1;
export const ASK_USER_MAX_QUESTIONS = 4;
export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 4;
export const ASK_USER_MAX_TEXT_LENGTH = 2000;

export const ASK_USER_PROMPT_SNIPPET =
  "Ask the user 1-4 structured single- or multi-choice questions in an interactive terminal prompt (with automatic Other... custom input).";

export const ASK_USER_TOOL_DESCRIPTION = [
  "Ask the user 1-4 concise structured questions in an interactive inline terminal prompt and wait for their answers.",
  "Use when a genuinely important preference, tradeoff, or missing requirement needs human input before proceeding.",
  "Do not use for trivial yes/no confirmations you can resolve from the repo, and do not add a manual 'Other' option (the UI always appends 'Other...' automatically).",
  "Each question must have 2-4 distinct options. Use recommended: true on the preferred option instead of prefixing '(Recommended)' into its label.",
  "When Plan mode is active, use plan_mode_question instead. If interactive UI is unavailable or the user cancels, ask concisely in plain text rather than retrying ask_user.",
].join(" ");

export const AskUserOptionSchema = Type.Object({
  id: Type.Optional(Type.String({ description: "Optional stable option identifier (defaults to opt1, opt2, ...)." })),
  label: Type.String({ description: "Concise choice label without manual numbering or '(Recommended)' prefix." }),
  description: Type.Optional(Type.String({ description: "Optional short explanation of tradeoffs or consequences." })),
  recommended: Type.Optional(Type.Boolean({ description: "Mark true for the recommended choice (UI renders the badge)." })),
});

export const AskUserQuestionSchema = Type.Object({
  id: Type.Optional(Type.String({ description: "Optional stable question identifier (defaults to q1, q2, ...)." })),
  header: Type.Optional(Type.String({ description: "Optional short tab label (1-3 words, e.g. 'Auth' or 'Storage')." })),
  question: Type.String({ description: "Clear, self-contained question text." }),
  description: Type.Optional(Type.String({ description: "Optional extra context shown beneath the question." })),
  selectionMode: Type.Optional(
    Type.Union([Type.Literal("single"), Type.Literal("multiple")], {
      description: "'single' (default) for one choice, or 'multiple' to allow checking several options.",
    }),
  ),
  options: Type.Array(AskUserOptionSchema, {
    minItems: ASK_USER_MIN_OPTIONS,
    maxItems: ASK_USER_MAX_OPTIONS,
    description: "2-4 distinct choices. Do not include a generic 'Other' option; the UI provides 'Other...' automatically.",
  }),
});

export const AskUserParameters = Type.Object({
  title: Type.Optional(Type.String({ description: "Optional short heading for the questionnaire." })),
  questions: Type.Array(AskUserQuestionSchema, {
    minItems: ASK_USER_MIN_QUESTIONS,
    maxItems: ASK_USER_MAX_QUESTIONS,
    description: "1-4 structured questions to ask the user in sequence.",
  }),
});

export type AskUserParamsInput = Static<typeof AskUserParameters>;

export interface NormalizedAskUserOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly recommended: boolean;
}

export interface NormalizedAskUserQuestion {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly description?: string;
  readonly selectionMode: "single" | "multiple";
  readonly options: readonly NormalizedAskUserOption[];
}

export interface NormalizedAskUserRequest {
  readonly title?: string;
  readonly questions: readonly NormalizedAskUserQuestion[];
}

export type NormalizeAskUserResult =
  | { readonly ok: true; readonly request: NormalizedAskUserRequest }
  | { readonly ok: false; readonly error: string };

// Strip C0/C1 control characters (including 8-bit CSI \u009b), DEL, and Unicode bidi override controls.
const UNSAFE_TERMINAL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;

export function sanitizeAskUserText(raw: string): string {
  return stripTerminalSequences(raw)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\t/g, " ")
    .replace(UNSAFE_TERMINAL_CHARS_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapLegacyItems(value: unknown): Record<string, unknown>[] | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !("item" in value)) return undefined;
  const items = Array.isArray(value.item) ? value.item : [value.item];
  return items.every(isRecord) ? items : undefined;
}

function extractRawQuestions(raw: Record<string, unknown>): unknown[] | null {
  const source = raw.questions !== undefined ? raw.questions : raw.steps;
  const unwrapped = unwrapLegacyItems(source);
  if (unwrapped) return unwrapped;
  if (Array.isArray(source)) return source;
  if (isRecord(source) && typeof source.question === "string") return [source];
  if (typeof raw.question === "string" && raw.options !== undefined) return [raw];
  return null;
}

function parseSelectionMode(step: Record<string, unknown>): "single" | "multiple" {
  if (step.selectionMode === "multiple") return "multiple";
  if (step.selectionMode === "single") return "single";
  if (step.multiSelect === true || step.multiSelect === "true") return "multiple";
  return "single";
}

function parseRecommended(value: unknown): boolean {
  return value === true || value === "true";
}

function makeUniqueId(candidate: string | undefined, fallback: string, used: Set<string>): string {
  const base = candidate && candidate.length > 0 ? candidate : fallback;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) suffix += 1;
  const unique = `${base}_${suffix}`;
  used.add(unique);
  return unique;
}

function normalizeOption(
  rawOption: unknown,
  questionNumber: number,
  optionNumber: number,
  usedIds: Set<string>,
): { ok: true; option: NormalizedAskUserOption } | { ok: false; error: string } {
  if (!isRecord(rawOption) || typeof rawOption.label !== "string") {
    return { ok: false, error: `Question ${questionNumber}, option ${optionNumber} must be an object with a string label.` };
  }
  const label = sanitizeAskUserText(rawOption.label);
  if (!label) {
    return { ok: false, error: `Question ${questionNumber}, option ${optionNumber} label cannot be empty.` };
  }
  const rawId = typeof rawOption.id === "string" ? sanitizeAskUserText(rawOption.id) : undefined;
  const id = makeUniqueId(rawId, `opt${optionNumber}`, usedIds);
  const rawDesc = typeof rawOption.description === "string" ? sanitizeAskUserText(rawOption.description) : "";
  return {
    ok: true,
    option: {
      id,
      label,
      ...(rawDesc ? { description: rawDesc } : {}),
      recommended: parseRecommended(rawOption.recommended),
    },
  };
}

function normalizeQuestionOptions(
  rawOptions: unknown,
  questionNumber: number,
): { ok: true; options: NormalizedAskUserOption[] } | { ok: false; error: string } {
  const list = unwrapLegacyItems(rawOptions) ?? (Array.isArray(rawOptions) ? rawOptions : null);
  if (!list || list.length < ASK_USER_MIN_OPTIONS || list.length > ASK_USER_MAX_OPTIONS) {
    return {
      ok: false,
      error: `Question ${questionNumber} must provide between ${ASK_USER_MIN_OPTIONS} and ${ASK_USER_MAX_OPTIONS} options.`,
    };
  }
  const usedOptionIds = new Set<string>();
  const options: NormalizedAskUserOption[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const parsed = normalizeOption(list[i], questionNumber, i + 1, usedOptionIds);
    if (!parsed.ok) return parsed;
    options.push(parsed.option);
  }
  return { ok: true, options };
}

function optionalCleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = sanitizeAskUserText(value);
  return clean.length > 0 ? clean : undefined;
}

function normalizeQuestion(
  rawQuestion: unknown,
  index: number,
  usedQuestionIds: Set<string>,
): { ok: true; question: NormalizedAskUserQuestion } | { ok: false; error: string } {
  const num = index + 1;
  if (!isRecord(rawQuestion) || typeof rawQuestion.question !== "string") {
    return { ok: false, error: `Question ${num} must be an object with a string question.` };
  }
  const questionText = sanitizeAskUserText(rawQuestion.question);
  if (!questionText) {
    return { ok: false, error: `Question ${num} text cannot be empty.` };
  }
  const parsedOptions = normalizeQuestionOptions(rawQuestion.options, num);
  if (!parsedOptions.ok) return parsedOptions;
  const id = makeUniqueId(optionalCleanString(rawQuestion.id), `q${num}`, usedQuestionIds);
  const header = optionalCleanString(rawQuestion.header);
  const description = optionalCleanString(rawQuestion.description);
  return {
    ok: true,
    question: {
      id,
      ...(header ? { header } : {}),
      question: questionText,
      ...(description ? { description } : {}),
      selectionMode: parseSelectionMode(rawQuestion),
      options: parsedOptions.options,
    },
  };
}

export function normalizeAskUserRequest(raw: unknown): NormalizeAskUserResult {
  if (!isRecord(raw)) {
    return { ok: false, error: "ask_user arguments must be an object with a questions array." };
  }
  const rawQuestions = extractRawQuestions(raw);
  if (!rawQuestions || rawQuestions.length < ASK_USER_MIN_QUESTIONS || rawQuestions.length > ASK_USER_MAX_QUESTIONS) {
    return {
      ok: false,
      error: `ask_user requires between ${ASK_USER_MIN_QUESTIONS} and ${ASK_USER_MAX_QUESTIONS} questions.`,
    };
  }
  const usedIds = new Set<string>();
  const questions: NormalizedAskUserQuestion[] = [];
  for (let i = 0; i < rawQuestions.length; i += 1) {
    const parsed = normalizeQuestion(rawQuestions[i], i, usedIds);
    if (!parsed.ok) return parsed;
    questions.push(parsed.question);
  }
  const title = typeof raw.title === "string" ? sanitizeAskUserText(raw.title) : "";
  return {
    ok: true,
    request: {
      ...(title ? { title } : {}),
      questions,
    },
  };
}
