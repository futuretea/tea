import { randomUUID } from "node:crypto";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import {
  sanitizeTerminalInlineText,
  sanitizeTerminalMultilineText,
} from "../../core/guard/terminal-sanitize.js";
import type { TeaTurnOrigin } from "./turn-origin.js";

export const TEA_INTERACTION_REQUEST_EVENT = "tea:interaction-request";
export const TEA_INTERACTION_CANCEL_EVENT = "tea:interaction-cancel";
export const TEA_INTERACTION_RESPOND_EVENT = "tea:interaction-respond";

const MAX_OTHER_TEXT_CHARS = 2_000;
const MAX_FEEDBACK_CHARS = 16_384;

export interface TeaQuestionOptionSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly recommended: boolean;
}

export interface TeaQuestionSpec {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly description?: string;
  readonly selectionMode: "single" | "multiple";
  readonly options: readonly TeaQuestionOptionSpec[];
}

export interface TeaQuestionInteractionRequest {
  readonly kind: "question";
  readonly requestId: string;
  readonly origin?: TeaTurnOrigin;
  readonly title?: string;
  readonly questions: readonly TeaQuestionSpec[];
}

export type TeaConfirmCategory = "git-write-auth" | "prefix-rule-prompt" | "mcp-readonly-prompt";

export interface TeaConfirmInteractionRequest {
  readonly kind: "confirm";
  readonly requestId: string;
  readonly origin?: TeaTurnOrigin;
  readonly category: TeaConfirmCategory;
  readonly title: string;
  readonly message: string;
  readonly command?: string;
}

export interface TeaPlanApproachOption {
  readonly label: string;
  readonly description?: string;
}

export interface TeaPlanReviewInteractionRequest {
  readonly kind: "plan_review";
  readonly requestId: string;
  readonly origin?: TeaTurnOrigin;
  readonly planId: string;
  readonly revision: number;
  readonly title: string;
  readonly summary?: string;
  readonly content: string;
  readonly options?: readonly TeaPlanApproachOption[];
}

export type TeaInteractionRequest =
  | TeaQuestionInteractionRequest
  | TeaConfirmInteractionRequest
  | TeaPlanReviewInteractionRequest;

export interface TeaInteractionRequestEnvelope {
  readonly request: TeaInteractionRequest;
  readonly claim: (claimerId?: string) => boolean;
}

export type TeaInteractionCancelReason =
  | "resolved_by_tui"
  | "resolved_by_external"
  | "aborted"
  | "session_reset";

export interface TeaInteractionCancelPayload {
  readonly requestId: string;
  readonly reason: TeaInteractionCancelReason;
}

export interface TeaQuestionAnswerResponse {
  readonly questionId: string;
  readonly selectedOptionIds: readonly string[];
  readonly otherText?: string;
}

export type TeaQuestionExternalResponse =
  | { readonly kind: "submitted"; readonly answers: readonly TeaQuestionAnswerResponse[] }
  | { readonly kind: "cancelled" };

export type TeaConfirmExternalResponse =
  | { readonly kind: "approved" }
  | { readonly kind: "denied" };

export type TeaPlanReviewExternalResponse =
  | { readonly kind: "approve"; readonly selectedOptionLabel?: string }
  | { readonly kind: "revise"; readonly feedback: string }
  | { readonly kind: "close" };

export type TeaInteractionRaceResult<TTui, TExternal> =
  | { readonly source: "tui"; readonly value: TTui }
  | { readonly source: "external"; readonly response: TExternal }
  | { readonly source: "unclaimed" }
  | { readonly source: "aborted" };

export type ValidatedExternalResponse =
  | { readonly kind: "declined" }
  | { readonly kind: "response"; readonly value: unknown };

function sanitizeInlineSecret(value: string): string {
  // Redact BEFORE flattening newlines so truncated multi-line PEM keys are fully scrubbed.
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(value).text);
}

function sanitizeMultilineSecret(value: string): string {
  return sanitizeTerminalMultilineText(redactHighConfidenceSecrets(value).text, { tabReplacement: " " });
}

function sanitizeOptionSpec(opt: TeaQuestionOptionSpec): TeaQuestionOptionSpec {
  return {
    id: opt.id,
    label: sanitizeInlineSecret(opt.label),
    ...(opt.description ? { description: sanitizeInlineSecret(opt.description) } : {}),
    recommended: opt.recommended,
  };
}

export function buildQuestionInteractionRequest(params: {
  readonly title?: string;
  readonly questions: readonly TeaQuestionSpec[];
  readonly origin?: TeaTurnOrigin;
}): TeaQuestionInteractionRequest {
  const safeTitle = params.title ? sanitizeInlineSecret(params.title) : undefined;
  return {
    kind: "question",
    requestId: randomUUID(),
    ...(params.origin ? { origin: params.origin } : {}),
    ...(safeTitle ? { title: safeTitle } : {}),
    questions: params.questions.map((q) => ({
      id: q.id,
      ...(q.header ? { header: sanitizeInlineSecret(q.header) } : {}),
      question: sanitizeInlineSecret(q.question),
      ...(q.description ? { description: sanitizeInlineSecret(q.description) } : {}),
      selectionMode: q.selectionMode,
      options: q.options.map(sanitizeOptionSpec),
    })),
  };
}

export function buildConfirmInteractionRequest(params: {
  readonly category: TeaConfirmCategory;
  readonly title: string;
  readonly message: string;
  readonly command?: string;
  readonly origin?: TeaTurnOrigin;
}): TeaConfirmInteractionRequest {
  const safeCommand = params.command ? sanitizeMultilineSecret(params.command) : undefined;
  return {
    kind: "confirm",
    requestId: randomUUID(),
    ...(params.origin ? { origin: params.origin } : {}),
    category: params.category,
    title: sanitizeInlineSecret(params.title),
    message: sanitizeMultilineSecret(params.message),
    ...(safeCommand ? { command: safeCommand } : {}),
  };
}

function sanitizePlanApproachOption(opt: TeaPlanApproachOption): TeaPlanApproachOption {
  const safeDescription = opt.description ? sanitizeInlineSecret(opt.description) : undefined;
  return {
    label: sanitizeInlineSecret(opt.label),
    ...(safeDescription ? { description: safeDescription } : {}),
  };
}

export function buildPlanReviewInteractionRequest(params: {
  readonly planId: string;
  readonly revision: number;
  readonly title: string;
  readonly summary?: string;
  readonly content: string;
  readonly options?: readonly TeaPlanApproachOption[];
  readonly origin?: TeaTurnOrigin;
}): TeaPlanReviewInteractionRequest {
  const safeSummary = params.summary ? sanitizeInlineSecret(params.summary) : undefined;
  const safeOptions =
    params.options && params.options.length > 0
      ? params.options.map(sanitizePlanApproachOption)
      : undefined;
  return {
    kind: "plan_review",
    requestId: randomUUID(),
    ...(params.origin ? { origin: params.origin } : {}),
    planId: params.planId,
    revision: params.revision,
    title: sanitizeInlineSecret(params.title),
    ...(safeSummary ? { summary: safeSummary } : {}),
    content: redactHighConfidenceSecrets(params.content).text,
    ...(safeOptions ? { options: safeOptions } : {}),
  };
}

function parseSelectedOptionIds(
  rawIds: unknown,
  validOptionIds: ReadonlySet<string>,
): string[] | null {
  const list = rawIds === undefined ? [] : rawIds;
  if (!Array.isArray(list)) return null;
  const selected: string[] = [];
  for (const optId of list) {
    if (typeof optId !== "string" || !validOptionIds.has(optId)) return null;
    if (!selected.includes(optId)) selected.push(optId);
  }
  return selected;
}

function parseOtherText(raw: unknown): { readonly ok: true; readonly value?: string } | { readonly ok: false } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const clean = sanitizeTerminalInlineText(raw).trim();
  if (clean.length > MAX_OTHER_TEXT_CHARS) return { ok: false };
  return clean ? { ok: true, value: clean } : { ok: true };
}

function validateSingleQuestionAnswer(
  spec: TeaQuestionSpec,
  rec: Record<string, unknown>,
): TeaQuestionAnswerResponse | null {
  const validOptionIds = new Set(spec.options.map((opt) => opt.id));
  const selectedOptionIds = parseSelectedOptionIds(rec.selectedOptionIds, validOptionIds);
  if (!selectedOptionIds) return null;

  const other = parseOtherText(rec.otherText);
  if (!other.ok) return null;

  const count = selectedOptionIds.length + (other.value ? 1 : 0);
  if (count === 0) return null;
  if (spec.selectionMode === "single" && count > 1) return null;

  return {
    questionId: spec.id,
    selectedOptionIds,
    ...(other.value ? { otherText: other.value } : {}),
  };
}

export function validateQuestionAnswers(
  questions: readonly TeaQuestionSpec[],
  rawAnswers: unknown,
): readonly TeaQuestionAnswerResponse[] | null {
  if (!Array.isArray(rawAnswers) || rawAnswers.length !== questions.length) return null;
  const questionById = new Map(questions.map((q) => [q.id, q]));
  const normalizedById = new Map<string, TeaQuestionAnswerResponse>();

  for (const item of rawAnswers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec.questionId !== "string" || normalizedById.has(rec.questionId)) return null;
    const spec = questionById.get(rec.questionId);
    if (!spec) return null;
    const parsed = validateSingleQuestionAnswer(spec, rec);
    if (!parsed) return null;
    normalizedById.set(spec.id, parsed);
  }

  const ordered: TeaQuestionAnswerResponse[] = [];
  for (const q of questions) {
    const ans = normalizedById.get(q.id);
    if (!ans) return null;
    ordered.push(ans);
  }
  return ordered;
}

function validatePlanReviewResponse(
  request: TeaPlanReviewInteractionRequest,
  raw: Record<string, unknown>,
): ValidatedExternalResponse | null {
  if (raw.kind === "close") {
    return { kind: "response", value: { kind: "close" } satisfies TeaPlanReviewExternalResponse };
  }
  if (raw.kind === "approve") {
    if (raw.selectedOptionLabel === undefined) {
      return { kind: "response", value: { kind: "approve" } satisfies TeaPlanReviewExternalResponse };
    }
    if (
      typeof raw.selectedOptionLabel !== "string" ||
      !raw.selectedOptionLabel.trim() ||
      !request.options ||
      !request.options.some((opt) => opt.label === raw.selectedOptionLabel)
    ) {
      return null;
    }
    return {
      kind: "response",
      value: {
        kind: "approve",
        selectedOptionLabel: raw.selectedOptionLabel,
      } satisfies TeaPlanReviewExternalResponse,
    };
  }
  if (raw.kind !== "revise" || typeof raw.feedback !== "string") return null;
  const feedback = sanitizeTerminalMultilineText(raw.feedback, { tabReplacement: " " }).trim();
  if (!feedback || feedback.length > MAX_FEEDBACK_CHARS) return null;
  return { kind: "response", value: { kind: "revise", feedback } satisfies TeaPlanReviewExternalResponse };
}

function validateQuestionResponse(
  questions: readonly TeaQuestionSpec[],
  raw: Record<string, unknown>,
): ValidatedExternalResponse | null {
  if (raw.kind === "cancelled") {
    return { kind: "response", value: { kind: "cancelled" } satisfies TeaQuestionExternalResponse };
  }
  if (raw.kind !== "submitted") return null;
  const answers = validateQuestionAnswers(questions, raw.answers);
  if (!answers) return null;
  return { kind: "response", value: { kind: "submitted", answers } satisfies TeaQuestionExternalResponse };
}

export function validateExternalResponse(
  request: TeaInteractionRequest,
  raw: Record<string, unknown>,
): ValidatedExternalResponse | null {
  if (raw.kind === "declined") return { kind: "declined" };
  if (request.kind === "confirm") {
    if (raw.kind === "approved" || raw.kind === "denied") {
      return { kind: "response", value: { kind: raw.kind } satisfies TeaConfirmExternalResponse };
    }
    return null;
  }
  if (request.kind === "plan_review") {
    return validatePlanReviewResponse(request, raw);
  }
  return validateQuestionResponse(request.questions, raw);
}
