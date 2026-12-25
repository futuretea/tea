import { measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import { formatTurnDuration } from "../../core/tui/turn-telemetry.js";

export const HIDDEN_THINKING_LABEL = "▸ Thought (click or Ctrl+T to expand)";

function formatThinkingDurationSuffix(durationMs?: number): string {
  return typeof durationMs === "number" && durationMs >= 1000 ? ` · ${formatTurnDuration(durationMs)}` : "";
}

function formatBlockquoteBody(body: string): string {
  return body
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

export function formatExpandedThinkingMarkdown(
  markdown: string,
  options: { isStreaming: boolean; durationMs?: number },
): string {
  const durationLabel = formatThinkingDurationSuffix(options.durationMs);
  const header = options.isStreaming
    ? `**▾ Thinking**${durationLabel}`
    : `**▾ Thought**${durationLabel} · _click to collapse_`;
  const body = markdown.trim();
  return body ? `> ${header}\n>\n${formatBlockquoteBody(body)}` : `> ${header}`;
}

function normalizeInlineText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function clipInsideParens(raw: string, maxInnerWidth: number): string {
  if (maxInnerWidth <= 0) return "";
  if (measureVisibleWidth(raw) <= maxInnerWidth) return raw;
  return truncateAnsiToWidth(raw, maxInnerWidth, "...");
}

function buildStreamingThinkingTail(markdown: string, safeWidth: number, maxLines = 3): string[] {
  if (!markdown || maxLines <= 0) return [];
  const selected: string[] = [];
  let end = markdown.length;
  while (end > 0 && selected.length < maxLines) {
    let start = end;
    while (start > 0 && markdown.charCodeAt(start - 1) !== 10 && markdown.charCodeAt(start - 1) !== 13) {
      start -= 1;
    }
    const cleaned = normalizeInlineText(markdown.slice(start, end).replace(/^[#>*`\-\s]+/, ""));
    if (cleaned.length > 0) selected.push(cleaned);
    end = start - 1;
    while (end > 0 && (markdown.charCodeAt(end - 1) === 10 || markdown.charCodeAt(end - 1) === 13)) {
      end -= 1;
    }
  }
  if (selected.length === 0) return [];
  selected.reverse();
  const lineBudget = Math.max(12, safeWidth - 4);
  return selected.map((line) => `│ ${clipInsideParens(line, lineBudget)}`);
}

export function formatCompactThinkingLine(
  markdown: string,
  options: { isStreaming: boolean; durationMs?: number; availableWidth: number },
): string {
  const durationLabel =
    typeof options.durationMs === "number" && options.durationMs >= 1000
      ? ` for ${formatTurnDuration(options.durationMs)}`
      : "";
  const header = options.isStreaming ? `○ Thinking${durationLabel}` : `○ Thought${durationLabel}`;
  const safeWidth = Math.max(24, Math.floor(options.availableWidth));

  if (options.isStreaming) {
    const tail = buildStreamingThinkingTail(markdown, safeWidth, 3);
    return tail.length > 0 ? [header, ...tail].join("  \n") : header;
  }

  const headSliceLen = Math.max(512, safeWidth * 4);
  const sample = markdown.length > headSliceLen ? markdown.slice(0, headSliceLen) : markdown;
  const flat =
    normalizeInlineText(sample.replace(/^[#>*`\-\s]+/gm, " ")) ||
    (sample.length < markdown.length ? normalizeInlineText(markdown.replace(/^[#>*`\-\s]+/gm, " ")) : "");
  if (!flat) return header;
  const innerBudget = safeWidth - measureVisibleWidth(header) - 3;
  if (innerBudget < 10) return header;
  return `${header} (${clipInsideParens(flat, innerBudget)})`;
}
