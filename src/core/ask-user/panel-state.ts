import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../guard/terminal-sanitize.js";
import { resolveListNavigationIndex } from "../tui/action-hint.js";
import type { AskUserAnswer, AskUserPanelOutcome } from "./format.js";
import {
  ASK_USER_MAX_TEXT_LENGTH,
  type NormalizedAskUserQuestion,
  type NormalizedAskUserRequest,
} from "./schema.js";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

export type AskUserPanelMode = "options" | "text";

export interface AskUserPanelStepSnapshot {
  readonly stepIndex: number;
  readonly mode: AskUserPanelMode;
  readonly confirmCancel: boolean;
  readonly cursorIndex: number;
  readonly multiSelected: ReadonlySet<number>;
  readonly textDraft: string;
  readonly textCursorPos: number;
  readonly answers: ReadonlyMap<string, AskUserAnswer>;
  readonly finished: AskUserPanelOutcome | null;
}

function extractInsertableText(data: string): string | null {
  const hasPasteMarker = data.includes(BRACKETED_PASTE_START) || data.includes(BRACKETED_PASTE_END);
  if (!hasPasteMarker && data.startsWith("\x1b")) return null;
  const normalized = sanitizeTerminalInlineText(data, {
    newlineReplacement: " ",
    tabReplacement: "",
    collapseWhitespace: false,
    trim: false,
  });
  return normalized.length > 0 ? normalized : null;
}

function clipByCodePoints(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > maxLength) break;
    out += ch;
  }
  return out;
}

function stepCursorLeft(text: string, pos: number): number {
  if (pos <= 0) return 0;
  const before = Array.from(text.slice(0, pos));
  const last = before[before.length - 1];
  return Math.max(0, pos - (last ? last.length : 1));
}

function stepCursorRight(text: string, pos: number): number {
  if (pos >= text.length) return text.length;
  const after = Array.from(text.slice(pos));
  const first = after[0];
  return Math.min(text.length, pos + (first ? first.length : 1));
}

function deleteWordBeforeCursor(text: string, pos: number): { text: string; pos: number } {
  const left = text.slice(0, pos);
  const right = text.slice(pos);
  const trimmed = left.replace(/\S+\s*$/, "");
  return { text: trimmed + right, pos: trimmed.length };
}

function initialCursorForQuestion(question: NormalizedAskUserQuestion): number {
  const recIndex = question.options.findIndex((opt) => opt.recommended);
  return recIndex >= 0 ? recIndex : 0;
}

export class AskUserPanelState {
  readonly request: NormalizedAskUserRequest;
  private stepIndex = 0;
  private mode: AskUserPanelMode = "options";
  private confirmCancel = false;
  private finished: AskUserPanelOutcome | null = null;
  private readonly answers = new Map<string, AskUserAnswer>();
  private readonly cursorByStep: number[];
  private readonly multiByStep: Set<number>[];
  private readonly textDraftByStep: string[];
  private textCursorPos = 0;

  constructor(request: NormalizedAskUserRequest) {
    this.request = request;
    this.cursorByStep = request.questions.map((q) => initialCursorForQuestion(q));
    this.multiByStep = request.questions.map(() => new Set<number>());
    this.textDraftByStep = request.questions.map(() => "");
  }

  get currentQuestion(): NormalizedAskUserQuestion {
    return this.request.questions[this.stepIndex]!;
  }

  get snapshot(): AskUserPanelStepSnapshot {
    return {
      stepIndex: this.stepIndex,
      mode: this.mode,
      confirmCancel: this.confirmCancel,
      cursorIndex: this.cursorByStep[this.stepIndex] ?? 0,
      multiSelected: this.multiByStep[this.stepIndex] ?? new Set<number>(),
      textDraft: this.textDraftByStep[this.stepIndex] ?? "",
      textCursorPos: this.textCursorPos,
      answers: this.answers,
      finished: this.finished,
    };
  }

  isLastUnansweredStep(): boolean {
    const currentId = this.currentQuestion.id;
    let remaining = 0;
    for (const q of this.request.questions) {
      if (!this.answers.has(q.id)) remaining += 1;
    }
    return remaining === 0 || (remaining === 1 && !this.answers.has(currentId));
  }

  hasAnyProgress(): boolean {
    if (this.answers.size > 0) return true;
    if (this.multiByStep.some((set) => set.size > 0)) return true;
    return this.textDraftByStep.some((draft) => draft.trim().length > 0);
  }

  handleInput(data: string): AskUserPanelOutcome | null {
    if (this.finished) return this.finished;
    if (matchesKey(data, "ctrl+c")) {
      return this.finish({ kind: "cancelled" });
    }
    if (this.confirmCancel) {
      return this.handleCancelConfirmInput(data);
    }
    if (this.request.questions.length > 1) {
      if (matchesKey(data, "tab") || (this.mode !== "text" && matchesKey(data, "right"))) {
        this.moveStep(1);
        return null;
      }
      if (matchesKey(data, "shift+tab") || (this.mode !== "text" && matchesKey(data, "left"))) {
        this.moveStep(-1);
        return null;
      }
    }
    if (this.mode === "text") {
      return this.handleTextInput(data);
    }
    return this.currentQuestion.selectionMode === "multiple"
      ? this.handleMultiOptionInput(data)
      : this.handleSingleOptionInput(data);
  }

  private finish(outcome: AskUserPanelOutcome): AskUserPanelOutcome {
    this.finished = outcome;
    this.confirmCancel = false;
    return outcome;
  }

  private handleCancelConfirmInput(data: string): AskUserPanelOutcome | null {
    if (matchesKey(data, "enter")) return this.finish({ kind: "cancelled" });
    if (matchesKey(data, "escape")) this.confirmCancel = false;
    return null;
  }

  private requestCancel(): AskUserPanelOutcome | null {
    if (!this.hasAnyProgress()) return this.finish({ kind: "cancelled" });
    this.confirmCancel = true;
    return null;
  }

  private moveStep(delta: -1 | 1): void {
    const count = this.request.questions.length;
    if (count <= 1) return;
    this.stepIndex = (this.stepIndex + delta + count) % count;
    this.mode = "options";
    this.restoreStepCursor();
  }

  private restoreStepCursor(): void {
    const q = this.currentQuestion;
    const saved = this.answers.get(q.id);
    if (!saved) return;
    if (q.selectionMode === "multiple") {
      const set = this.multiByStep[this.stepIndex]!;
      if (set.size === 0) {
        for (const id of saved.selectedOptionIds) {
          const idx = q.options.findIndex((opt) => opt.id === id);
          if (idx >= 0) set.add(idx);
        }
      }
      if (saved.customText && !this.textDraftByStep[this.stepIndex]) {
        this.textDraftByStep[this.stepIndex] = saved.customText;
      }
      return;
    }
    if (saved.customText) {
      this.cursorByStep[this.stepIndex] = q.options.length;
      if (!this.textDraftByStep[this.stepIndex]) this.textDraftByStep[this.stepIndex] = saved.customText;
      return;
    }
    const idx = q.options.findIndex((opt) => opt.id === saved.selectedOptionIds[0]);
    if (idx >= 0) this.cursorByStep[this.stepIndex] = idx;
  }

  private openTextMode(): void {
    const q = this.currentQuestion;
    const saved = this.answers.get(q.id);
    if (!this.textDraftByStep[this.stepIndex] && saved?.customText) {
      this.textDraftByStep[this.stepIndex] = saved.customText;
    }
    this.mode = "text";
    this.textCursorPos = (this.textDraftByStep[this.stepIndex] ?? "").length;
  }

  selectStep(index: number): boolean {
    if (this.finished || this.confirmCancel) return false;
    if (index < 0 || index >= this.request.questions.length || index === this.stepIndex) return false;
    this.stepIndex = index;
    this.mode = "options";
    this.restoreStepCursor();
    return true;
  }

  scrollOptionsByDelta(delta: number): boolean {
    if (this.finished || this.confirmCancel || this.mode !== "options" || delta === 0) return false;
    const choiceCount = this.currentQuestion.options.length + 1;
    const prev = this.cursorByStep[this.stepIndex] ?? 0;
    const next = Math.max(0, Math.min(choiceCount - 1, prev + (delta > 0 ? 1 : -1)));
    this.cursorByStep[this.stepIndex] = next;
    return next !== prev;
  }

  hoverOptionAt(optionIndex: number): boolean {
    if (this.finished || this.confirmCancel || this.mode !== "options") return false;
    const q = this.currentQuestion;
    if (optionIndex < 0 || optionIndex > q.options.length) return false;
    if (this.cursorByStep[this.stepIndex] === optionIndex) return false;
    this.cursorByStep[this.stepIndex] = optionIndex;
    return true;
  }

  activateOptionAt(optionIndex: number): AskUserPanelOutcome | null {
    if (this.finished || this.confirmCancel || this.mode !== "options") return null;
    const q = this.currentQuestion;
    if (optionIndex < 0 || optionIndex > q.options.length) return null;
    this.cursorByStep[this.stepIndex] = optionIndex;
    if (optionIndex === q.options.length) {
      this.openTextMode();
      return null;
    }
    if (q.selectionMode === "multiple") {
      this.toggleMultiIndex(this.multiByStep[this.stepIndex]!, optionIndex);
      return null;
    }
    return this.commitAnswer([optionIndex], undefined);
  }

  private moveOptionCursor(data: string, choiceCount: number): boolean {
    const cursor = this.cursorByStep[this.stepIndex] ?? 0;
    const next = resolveListNavigationIndex(data, cursor, choiceCount, Math.max(1, choiceCount - 1));
    if (next === undefined) return false;
    this.cursorByStep[this.stepIndex] = next;
    return true;
  }

  private handleSingleOptionInput(data: string): AskUserPanelOutcome | null {
    const q = this.currentQuestion;
    const choiceCount = q.options.length + 1; // +1 for Other...
    if (this.moveOptionCursor(data, choiceCount)) return null;
    const cursor = this.cursorByStep[this.stepIndex] ?? 0;
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < q.options.length) {
        this.cursorByStep[this.stepIndex] = idx;
        return this.commitAnswer([idx], undefined);
      }
      if (idx === q.options.length) {
        this.cursorByStep[this.stepIndex] = idx;
        this.openTextMode();
      }
      return null;
    }
    if (data === "o" || data === "O") {
      this.cursorByStep[this.stepIndex] = q.options.length;
      this.openTextMode();
      return null;
    }
    if (matchesKey(data, "enter")) {
      if (cursor < q.options.length) return this.commitAnswer([cursor], undefined);
      this.openTextMode();
      return null;
    }
    if (matchesKey(data, "escape")) return this.requestCancel();
    return null;
  }

  private handleMultiOptionInput(data: string): AskUserPanelOutcome | null {
    const q = this.currentQuestion;
    const choiceCount = q.options.length + 1;
    if (this.moveOptionCursor(data, choiceCount)) return null;
    const cursor = this.cursorByStep[this.stepIndex] ?? 0;
    const selected = this.multiByStep[this.stepIndex]!;
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < q.options.length) {
        this.cursorByStep[this.stepIndex] = idx;
        this.toggleMultiIndex(selected, idx);
      } else if (idx === q.options.length) {
        this.cursorByStep[this.stepIndex] = idx;
        this.openTextMode();
      }
      return null;
    }
    if (matchesKey(data, "space")) {
      if (cursor < q.options.length) this.toggleMultiIndex(selected, cursor);
      else this.openTextMode();
      return null;
    }
    if (data === "o" || data === "O") {
      this.cursorByStep[this.stepIndex] = q.options.length;
      this.openTextMode();
      return null;
    }
    if (matchesKey(data, "enter")) {
      if (cursor === q.options.length) {
        this.openTextMode();
        return null;
      }
      const indices = selected.size > 0 ? [...selected].sort((a, b) => a - b) : [cursor];
      return this.commitAnswer(indices, undefined);
    }
    if (matchesKey(data, "escape")) return this.requestCancel();
    return null;
  }

  private toggleMultiIndex(set: Set<number>, idx: number): void {
    if (set.has(idx)) set.delete(idx);
    else set.add(idx);
  }

  private handleTextInput(data: string): AskUserPanelOutcome | null {
    const draft = this.textDraftByStep[this.stepIndex] ?? "";
    if (matchesKey(data, "escape")) {
      this.mode = "options";
      return null;
    }
    if (matchesKey(data, "enter")) {
      const trimmed = draft.trim();
      const multi =
        this.currentQuestion.selectionMode === "multiple"
          ? [...(this.multiByStep[this.stepIndex] ?? [])].sort((a, b) => a - b)
          : [];
      if (!trimmed) {
        if (this.currentQuestion.selectionMode === "multiple" && multi.length > 0) {
          this.mode = "options";
          return this.commitAnswer(multi, undefined);
        }
        return null;
      }
      return this.commitAnswer(multi, trimmed);
    }
    if (this.applyTextEditKey(data, draft)) return null;
    const insert = extractInsertableText(data);
    if (!insert) return null;
    const room = ASK_USER_MAX_TEXT_LENGTH - draft.length;
    if (room <= 0) return null;
    const clipped = clipByCodePoints(insert, room);
    if (!clipped) return null;
    this.textDraftByStep[this.stepIndex] = draft.slice(0, this.textCursorPos) + clipped + draft.slice(this.textCursorPos);
    this.textCursorPos += clipped.length;
    return null;
  }

  private applyTextEditKey(data: string, draft: string): boolean {
    if (matchesKey(data, "left")) {
      this.textCursorPos = stepCursorLeft(draft, this.textCursorPos);
      return true;
    }
    if (matchesKey(data, "right")) {
      this.textCursorPos = stepCursorRight(draft, this.textCursorPos);
      return true;
    }
    if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
      this.textCursorPos = 0;
      return true;
    }
    if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
      this.textCursorPos = draft.length;
      return true;
    }
    if (matchesKey(data, "backspace")) {
      if (this.textCursorPos > 0) {
        const prev = stepCursorLeft(draft, this.textCursorPos);
        this.textDraftByStep[this.stepIndex] = draft.slice(0, prev) + draft.slice(this.textCursorPos);
        this.textCursorPos = prev;
      }
      return true;
    }
    if (matchesKey(data, "delete")) {
      if (this.textCursorPos < draft.length) {
        const next = stepCursorRight(draft, this.textCursorPos);
        this.textDraftByStep[this.stepIndex] = draft.slice(0, this.textCursorPos) + draft.slice(next);
      }
      return true;
    }
    if (matchesKey(data, "ctrl+u")) {
      this.textDraftByStep[this.stepIndex] = draft.slice(this.textCursorPos);
      this.textCursorPos = 0;
      return true;
    }
    if (matchesKey(data, "ctrl+k")) {
      this.textDraftByStep[this.stepIndex] = draft.slice(0, this.textCursorPos);
      return true;
    }
    if (matchesKey(data, "ctrl+w")) {
      const updated = deleteWordBeforeCursor(draft, this.textCursorPos);
      this.textDraftByStep[this.stepIndex] = updated.text;
      this.textCursorPos = updated.pos;
      return true;
    }
    return false;
  }

  private commitAnswer(optionIndices: readonly number[], customText: string | undefined): AskUserPanelOutcome | null {
    const q = this.currentQuestion;
    const selectedOptionIds: string[] = [];
    const selectedLabels: string[] = [];
    for (const idx of optionIndices) {
      const opt = q.options[idx];
      if (!opt) continue;
      selectedOptionIds.push(opt.id);
      selectedLabels.push(opt.label);
    }
    this.answers.set(q.id, {
      questionId: q.id,
      ...(q.header ? { header: q.header } : {}),
      question: q.question,
      selectedOptionIds,
      selectedLabels,
      ...(customText ? { customText } : {}),
    });

    const nextUnanswered = this.findNextUnansweredIndex();
    if (nextUnanswered === -1) {
      const ordered = this.request.questions.map((item) => this.answers.get(item.id)!);
      return this.finish({ kind: "submitted", answers: ordered });
    }
    this.stepIndex = nextUnanswered;
    this.mode = "options";
    this.restoreStepCursor();
    return null;
  }

  private findNextUnansweredIndex(): number {
    const total = this.request.questions.length;
    for (let offset = 1; offset <= total; offset += 1) {
      const idx = (this.stepIndex + offset) % total;
      if (!this.answers.has(this.request.questions[idx]!.id)) return idx;
    }
    return -1;
  }
}
