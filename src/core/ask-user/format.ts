import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatExpandCue } from "../tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui/tui-primitives.js";
import {
  type NormalizedAskUserQuestion,
  type NormalizedAskUserRequest,
  sanitizeAskUserText,
} from "./schema.js";

export interface AskUserAnswer {
  readonly questionId: string;
  readonly header?: string;
  readonly question: string;
  readonly selectedOptionIds: readonly string[];
  readonly selectedLabels: readonly string[];
  readonly customText?: string;
}

export type AskUserPanelOutcome =
  | { readonly kind: "submitted"; readonly answers: readonly AskUserAnswer[] }
  | { readonly kind: "cancelled" }
  | { readonly kind: "aborted" };

export type AskUserStatus = "submitted" | "cancelled" | "ui_unavailable" | "aborted";

export interface AskUserToolDetails {
  readonly status: AskUserStatus;
  readonly title?: string;
  readonly questionCount: number;
  readonly answers?: readonly AskUserAnswer[];
}

export interface AskUserRenderOptions {
  readonly expanded: boolean;
  readonly isPartial: boolean;
  readonly padX?: number;
  readonly expandHint?: string;
}

const CANCELLED_MODEL_TEXT =
  "The user cancelled the questionnaire without submitting answers. Do not immediately re-open ask_user; ask briefly in plain text if the decision is still needed, or wait for the user's next instruction.";

const UI_UNAVAILABLE_MODEL_TEXT =
  "Interactive ask_user UI is unavailable in this session mode (non-interactive or headless). Ask the user concisely in plain text instead.";

const ABORTED_MODEL_TEXT = "The questionnaire was aborted before the user submitted answers.";

export function formatAnswerSummaryText(answer: AskUserAnswer): string {
  const parts = [...answer.selectedLabels];
  if (answer.customText) parts.push(answer.customText);
  return parts.join(", ") || "(no selection)";
}

export function formatAskUserModelResult(
  request: NormalizedAskUserRequest,
  outcome: AskUserPanelOutcome | { readonly kind: "ui_unavailable" },
): { readonly text: string; readonly details: AskUserToolDetails } {
  const base = {
    ...(request.title ? { title: request.title } : {}),
    questionCount: request.questions.length,
  };
  if (outcome.kind === "ui_unavailable") {
    return { text: UI_UNAVAILABLE_MODEL_TEXT, details: { ...base, status: "ui_unavailable" } };
  }
  if (outcome.kind === "cancelled") {
    return { text: CANCELLED_MODEL_TEXT, details: { ...base, status: "cancelled" } };
  }
  if (outcome.kind === "aborted") {
    return { text: ABORTED_MODEL_TEXT, details: { ...base, status: "aborted" } };
  }
  const lines = ["User answered the questionnaire:"];
  for (const answer of outcome.answers) {
    const topic = answer.header ? `${answer.header} (${answer.question})` : answer.question;
    lines.push(`- ${topic}: ${formatAnswerSummaryText(answer)}`);
  }
  return {
    text: lines.join("\n"),
    details: {
      ...base,
      status: "submitted",
      answers: outcome.answers,
    },
  };
}

export function formatOptionDisplayLabel(label: string, recommended: boolean): string {
  if (!recommended) return label;
  return /\(recommended\)/i.test(label) ? label : `${label} (Recommended)`;
}

export function extractPreviewTitleFromRawArgs(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "Waiting for user input...";
  const rec = raw as Record<string, unknown>;
  if (typeof rec.title === "string") {
    const clean = sanitizeAskUserText(rec.title);
    if (clean) return clean;
  }
  const list = Array.isArray(rec.questions) ? rec.questions : Array.isArray(rec.steps) ? rec.steps : [];
  const first = list[0];
  if (first && typeof first === "object") {
    const q = (first as Record<string, unknown>).question;
    if (typeof q === "string") {
      const clean = sanitizeAskUserText(q);
      if (clean) return clean;
    }
  }
  if (typeof rec.question === "string") {
    const clean = sanitizeAskUserText(rec.question);
    if (clean) return clean;
  }
  return "Waiting for user input...";
}

function clampLine(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "...");
}

export function renderAskUserCallLines(
  args: unknown,
  width: number,
  theme: FooterThemeAdapter,
  padX = 1,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, padX));
  const preview = extractPreviewTitleFromRawArgs(args);
  const line = `${pad}${theme.fg("accent", "○")} ${theme.bold(theme.fg("text", "Ask"))} ${theme.fg("dim", "·")} ${theme.fg("muted", preview)}`;
  return [clampLine(line, safeWidth)];
}

function isAskUserDetails(value: unknown): value is AskUserToolDetails {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.status === "string" && typeof rec.questionCount === "number";
}

function renderStatusLine(
  details: AskUserToolDetails,
  width: number,
  pad: string,
  theme: FooterThemeAdapter,
): string[] {
  const label =
    details.status === "cancelled"
      ? "cancelled"
      : details.status === "ui_unavailable"
        ? "interactive UI unavailable"
        : "aborted";
  const dotColor = details.status === "ui_unavailable" ? "warning" : "dim";
  const titlePart = details.title ? `${theme.fg("dim", " · ")}${theme.fg("muted", details.title)}` : "";
  const line = `${pad}${theme.fg(dotColor, "●")} ${theme.bold(theme.fg("text", "Ask"))}${titlePart} ${theme.fg("dim", `(${label})`)}`;
  return [clampLine(line, width)];
}

function renderExpandedAnswers(
  answers: readonly AskUserAnswer[],
  width: number,
  pad: string,
  theme: FooterThemeAdapter,
): string[] {
  const lines: string[] = [];
  const innerWidth = Math.max(12, width - pad.length - 4);
  for (let i = 0; i < answers.length; i += 1) {
    const item = answers[i]!;
    const branch = i === answers.length - 1 ? "└─" : "├─";
    const rail = i === answers.length - 1 ? "  " : "│ ";
    const heading = item.header ? `[${item.header}] ${item.question}` : item.question;
    const wrappedQ = wrapTextWithAnsi(theme.fg("muted", heading), innerWidth);
    for (let j = 0; j < wrappedQ.length; j += 1) {
      const prefix = j === 0 ? `${pad}  ${theme.fg("dim", branch)} ` : `${pad}  ${theme.fg("dim", rail)} `;
      lines.push(clampLine(`${prefix}${wrappedQ[j] ?? ""}`, width));
    }
    const answerText = formatAnswerSummaryText(item);
    const wrappedA = wrapTextWithAnsi(theme.fg("text", `→ ${answerText}`), innerWidth);
    for (const seg of wrappedA) {
      lines.push(clampLine(`${pad}  ${theme.fg("dim", rail)} ${seg}`, width));
    }
  }
  return lines;
}

function renderCompactAnswers(
  answers: readonly AskUserAnswer[],
  width: number,
  pad: string,
  theme: FooterThemeAdapter,
): string[] {
  const lines: string[] = [];
  for (let i = 0; i < answers.length; i += 1) {
    const item = answers[i]!;
    const branch = i === answers.length - 1 ? "└─" : "├─";
    const label = item.header || item.question;
    const answerText = formatAnswerSummaryText(item);
    const row = `${pad}  ${theme.fg("dim", branch)} ${theme.fg("muted", `${label}:`)} ${theme.fg("text", answerText)}`;
    lines.push(clampLine(row, width));
  }
  return lines;
}

export function renderAskUserResultLines(
  details: unknown,
  fallbackText: string,
  width: number,
  theme: FooterThemeAdapter,
  options: AskUserRenderOptions,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const pad = " ".repeat(Math.max(0, options.padX ?? 1));
  if (options.isPartial) {
    return [clampLine(`${pad}${theme.fg("accent", "○")} ${theme.bold(theme.fg("text", "Ask"))} ${theme.fg("muted", "Waiting for answer...")}`, safeWidth)];
  }
  if (!isAskUserDetails(details)) {
    const clean = sanitizeAskUserText(fallbackText) || "(no result)";
    return [clampLine(`${pad}${theme.fg("muted", "●")} ${theme.bold(theme.fg("text", "Ask"))} ${theme.fg("muted", clean)}`, safeWidth)];
  }
  if (details.status !== "submitted") {
    return renderStatusLine(details, safeWidth, pad, theme);
  }
  const answers = details.answers ?? [];
  const countLabel = answers.length === 1 ? "1 answer" : `${answers.length} answers`;
  const titlePart = details.title ? `${theme.fg("dim", " · ")}${theme.fg("muted", details.title)}` : "";
  const cue = options.expanded ? "" : formatExpandCue(options.expandHint ?? "ctrl+o to expand", theme);
  const hint = cue ? ` ${cue}` : "";
  const header = `${pad}${theme.fg("success", "●")} ${theme.bold(theme.fg("text", "Ask"))}${titlePart} ${theme.fg("dim", `· ${countLabel}`)}${hint}`;
  const body = options.expanded
    ? renderExpandedAnswers(answers, safeWidth, pad, theme)
    : renderCompactAnswers(answers, safeWidth, pad, theme);
  return [clampLine(header, safeWidth), ...body];
}

export function resolveQuestionTabLabel(question: NormalizedAskUserQuestion, index: number): string {
  const base = question.header || `Q${index + 1}`;
  return measureVisibleWidth(base) <= 18 ? base : truncateAnsiToWidth(base, 18, "…");
}
