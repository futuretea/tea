import { CURSOR_MARKER, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ActionHintItem, formatActionHintItems } from "../tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-footer.js";
import {
  formatAnswerSummaryText,
  formatOptionDisplayLabel,
  resolveQuestionTabLabel,
} from "./format.js";
import type { AskUserPanelState } from "./panel-state.js";
import type { NormalizedAskUserOption, NormalizedAskUserQuestion } from "./schema.js";

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function renderDivider(title: string, width: number, theme: FooterThemeAdapter, tone: "accent" | "warning"): string {
  const left = ` ${theme.fg("dim", "╌")} ${theme.bold(theme.fg(tone, title))} `;
  const used = measureVisibleWidth(left);
  const fillCount = Math.max(0, width - used);
  return clamp(`${left}${theme.fg("borderMuted", "─".repeat(fillCount))}`, width);
}

function renderBottomRule(width: number, theme: FooterThemeAdapter): string {
  const fill = Math.max(0, width - 2);
  return clamp(` ${theme.fg("borderMuted", "╌".repeat(fill))}`, width);
}

function renderQuestionTabs(state: AskUserPanelState, width: number, theme: FooterThemeAdapter): string[] {
  const { questions } = state.request;
  if (questions.length <= 1) return [];
  const snap = state.snapshot;
  const chips = questions.map((q, idx) => {
    const answered = snap.answers.has(q.id);
    const label = resolveQuestionTabLabel(q, idx);
    const num = idx + 1;
    if (idx === snap.stepIndex) {
      const mark = answered ? "✓ " : "";
      return theme.bold(theme.fg("accent", `[${mark}${num} ${label}]`));
    }
    if (answered) {
      return `${theme.fg("success", "✓")} ${theme.fg("muted", `${num} ${label}`)}`;
    }
    return theme.fg("dim", `${num} ${label}`);
  });
  return [clamp(`  ${chips.join("  ")}`, width)];
}

function sliceTextAroundCursor(text: string, cursorPos: number, budget: number): { before: string; after: string } {
  const beforeChars = Array.from(text.slice(0, cursorPos));
  const afterChars = Array.from(text.slice(cursorPos));
  const maxBefore = Math.max(0, budget - 1);
  let beforeWidth = 0;
  let start = beforeChars.length;
  while (start > 0) {
    const w = measureVisibleWidth(beforeChars[start - 1] ?? "");
    if (beforeWidth + w > maxBefore) break;
    beforeWidth += w;
    start -= 1;
  }
  const before = beforeChars.slice(start).join("");
  const remaining = Math.max(0, budget - beforeWidth);
  let afterWidth = 0;
  let end = 0;
  while (end < afterChars.length) {
    const w = measureVisibleWidth(afterChars[end] ?? "");
    if (afterWidth + w > remaining) break;
    afterWidth += w;
    end += 1;
  }
  return { before, after: afterChars.slice(0, end).join("") };
}

function computeLabelColumnWidth(labels: readonly string[], availableWidth: number): number | null {
  if (availableWidth < 46) return null;
  const maxLabel = labels.reduce((max, item) => Math.max(max, measureVisibleWidth(item)), 0);
  const cap = Math.floor(availableWidth * 0.52);
  if (maxLabel > cap || availableWidth - maxLabel - 3 < 16) return null;
  return maxLabel;
}

function renderOptionRow(params: {
  prefix: string;
  label: string;
  description?: string;
  focused: boolean;
  labelColumnWidth: number | null;
  width: number;
  theme: FooterThemeAdapter;
}): string[] {
  const { prefix, label, description, focused, labelColumnWidth, width, theme } = params;
  const prefixWidth = measureVisibleWidth(prefix);
  const styledPrefix = focused ? theme.bold(theme.fg("accent", prefix)) : theme.fg("dim", prefix);
  const styledLabel = focused ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label);

  if (!description) {
    return [clamp(`${styledPrefix}${styledLabel}`, width)];
  }
  if (labelColumnWidth !== null) {
    const labelPad = " ".repeat(Math.max(2, labelColumnWidth - measureVisibleWidth(label) + 3));
    const descBudget = Math.max(8, width - prefixWidth - measureVisibleWidth(label) - labelPad.length);
    const desc = truncateAnsiToWidth(description, descBudget, "…");
    return [clamp(`${styledPrefix}${styledLabel}${labelPad}${theme.fg("muted", desc)}`, width)];
  }
  const lines = [clamp(`${styledPrefix}${styledLabel}`, width)];
  const indent = " ".repeat(prefixWidth);
  const descWidth = Math.max(10, width - prefixWidth);
  for (const wrapped of wrapTextWithAnsi(theme.fg("muted", description), descWidth)) {
    lines.push(clamp(`${indent}${wrapped}`, width));
  }
  return lines;
}

function renderSingleOptions(
  question: NormalizedAskUserQuestion,
  cursorIndex: number,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const items: Array<{ label: string; description?: string; num: number }> = [
    ...question.options.map((opt: NormalizedAskUserOption, idx: number) => ({
      label: formatOptionDisplayLabel(opt.label, opt.recommended),
      description: opt.description,
      num: idx + 1,
    })),
    { label: "Other…", description: "Type a custom answer", num: question.options.length + 1 },
  ];
  const labelCol = computeLabelColumnWidth(
    items.map((item) => item.label),
    Math.max(10, width - 6),
  );
  const lines: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const focused = i === cursorIndex;
    const prefix = ` ${focused ? "›" : " "} ${item.num}  `;
    lines.push(
      ...renderOptionRow({
        prefix,
        label: item.label,
        description: item.description,
        focused,
        labelColumnWidth: labelCol,
        width,
        theme,
      }),
    );
  }
  return lines;
}

function renderMultiOptions(
  question: NormalizedAskUserQuestion,
  cursorIndex: number,
  selected: ReadonlySet<number>,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const labels = [
    ...question.options.map((opt) => formatOptionDisplayLabel(opt.label, opt.recommended)),
    "Other…",
  ];
  const labelCol = computeLabelColumnWidth(labels, Math.max(10, width - 8));
  const lines: string[] = [];
  for (let i = 0; i < question.options.length; i += 1) {
    const opt = question.options[i]!;
    const focused = i === cursorIndex;
    const checked = selected.has(i);
    const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
    const box = checked ? theme.fg("success", "●") : theme.fg("dim", "○");
    const num = focused ? theme.bold(theme.fg("accent", String(i + 1))) : theme.fg("dim", String(i + 1));
    const prefixPlain = ` › ● ${i + 1}  `;
    const prefixStyled = ` ${cursor} ${box} ${num}  `;
    const labelText = formatOptionDisplayLabel(opt.label, opt.recommended);
    const styledLabel = focused ? theme.bold(theme.fg("accent", labelText)) : theme.fg("text", labelText);
    if (!opt.description) {
      lines.push(clamp(`${prefixStyled}${styledLabel}`, width));
      continue;
    }
    if (labelCol !== null) {
      const padLen = Math.max(2, labelCol - measureVisibleWidth(labelText) + 3);
      const descBudget = Math.max(8, width - measureVisibleWidth(prefixPlain) - measureVisibleWidth(labelText) - padLen);
      lines.push(clamp(`${prefixStyled}${styledLabel}${" ".repeat(padLen)}${theme.fg("muted", truncateAnsiToWidth(opt.description, descBudget, "…"))}`, width));
    } else {
      lines.push(clamp(`${prefixStyled}${styledLabel}`, width));
      const indent = " ".repeat(measureVisibleWidth(prefixPlain));
      for (const wrapped of wrapTextWithAnsi(theme.fg("muted", opt.description), Math.max(10, width - indent.length))) {
        lines.push(clamp(`${indent}${wrapped}`, width));
      }
    }
  }
  const otherIdx = question.options.length;
  const otherFocused = cursorIndex === otherIdx;
  lines.push(
    ...renderOptionRow({
      prefix: ` ${otherFocused ? "›" : " "}   o  `,
      label: "Other…",
      description: "Type a custom answer",
      focused: otherFocused,
      labelColumnWidth: labelCol,
      width,
      theme,
    }),
  );
  return lines;
}

function renderTextInputLines(
  draft: string,
  cursorPos: number,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const promptPrefix = `  ${theme.bold(theme.fg("accent", "Other:"))} `;
  const budget = Math.max(8, width - measureVisibleWidth(promptPrefix) - 1);
  if (!draft) {
    const marker = focused ? CURSOR_MARKER : "";
    const cursor = focused ? theme.fg("accent", "▍") : "";
    return [clamp(`${promptPrefix}${marker}${cursor}${theme.fg("dim", "Type your custom answer...")}`, width)];
  }
  const { before, after } = sliceTextAroundCursor(draft, cursorPos, budget);
  const marker = focused ? CURSOR_MARKER : "";
  const cursor = focused ? theme.fg("accent", "▍") : "";
  return [clamp(`${promptPrefix}${theme.fg("text", before)}${marker}${cursor}${theme.fg("text", after)}`, width)];
}

function buildFooterItems(state: AskUserPanelState): ActionHintItem[] {
  const snap = state.snapshot;
  const q = state.currentQuestion;
  const action = state.isLastUnansweredStep() ? "submit" : "next";
  const switchItem: ActionHintItem[] =
    state.request.questions.length > 1 ? [{ key: "Tab", label: "switch" }] : [];
  if (snap.mode === "text") {
    return [{ key: "Enter", label: action }, ...switchItem, { key: "Esc", label: "back" }];
  }
  if (q.selectionMode === "multiple") {
    return [
      { key: "↑↓", label: "move" },
      { key: "Space", label: "toggle" },
      { key: "o", label: "other" },
      { key: "Enter", label: action },
      ...switchItem,
      { key: "Esc", label: "cancel" },
    ];
  }
  const maxKey = q.options.length + 1;
  return [
    { key: "↑↓", label: "move" },
    { key: `1-${maxKey}`, label: "select" },
    { key: "o", label: "other" },
    { key: "Enter", label: action },
    ...switchItem,
    { key: "Esc", label: "cancel" },
  ];
}

export function renderAskUserPanel(
  state: AskUserPanelState,
  width: number,
  theme: FooterThemeAdapter,
  focused = true,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const snap = state.snapshot;

  if (snap.confirmCancel) {
    return [
      renderDivider("Cancel questionnaire?", safeWidth, theme, "warning"),
      clamp(`  ${theme.fg("muted", "Your unsent answers will be discarded.")}`, safeWidth),
      "",
      clamp(
        `  ${formatActionHintItems(
          [
            { key: "Enter", label: "cancel" },
            { key: "Esc", label: "keep answering" },
          ],
          theme,
        )}`,
        safeWidth,
      ),
      renderBottomRule(safeWidth, theme),
    ];
  }

  const total = state.request.questions.length;
  const progress = total > 1 ? `${snap.stepIndex + 1}/${total}` : "";
  const titleParts = ["Ask", state.request.title, progress].filter(Boolean);
  const question = state.currentQuestion;
  const bodyWidth = Math.max(12, safeWidth - 4);
  const saved = snap.answers.get(question.id);

  const lines: string[] = [
    renderDivider(titleParts.join(" · "), safeWidth, theme, "accent"),
    ...renderQuestionTabs(state, safeWidth, theme),
  ];

  for (const wrapped of wrapTextWithAnsi(theme.bold(theme.fg("text", question.question)), bodyWidth)) {
    lines.push(clamp(`  ${wrapped}`, safeWidth));
  }
  if (question.description) {
    for (const wrapped of wrapTextWithAnsi(theme.fg("muted", question.description), bodyWidth)) {
      lines.push(clamp(`  ${wrapped}`, safeWidth));
    }
  }
  if (saved) {
    lines.push(clamp(`  ${theme.fg("success", `Saved: ${formatAnswerSummaryText(saved)}`)}`, safeWidth));
  }
  lines.push("");

  if (snap.mode === "text") {
    if (question.selectionMode === "multiple" && snap.multiSelected.size > 0) {
      const checkedLabels = [...snap.multiSelected]
        .sort((a, b) => a - b)
        .map((idx) => question.options[idx]?.label)
        .filter((v): v is string => Boolean(v));
      if (checkedLabels.length > 0) {
        lines.push(clamp(`  ${theme.fg("muted", `Selected: ${checkedLabels.join(", ")}`)}`, safeWidth));
      }
    }
    lines.push(...renderTextInputLines(snap.textDraft, snap.textCursorPos, focused, safeWidth, theme));
  } else if (question.selectionMode === "multiple") {
    lines.push(...renderMultiOptions(question, snap.cursorIndex, snap.multiSelected, safeWidth, theme));
  } else {
    lines.push(...renderSingleOptions(question, snap.cursorIndex, safeWidth, theme));
  }

  lines.push("");
  lines.push(clamp(`  ${formatActionHintItems(buildFooterItems(state), theme)}`, safeWidth));
  lines.push(renderBottomRule(safeWidth, theme));
  return lines;
}
