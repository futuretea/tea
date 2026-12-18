import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { redactHighConfidenceSecrets } from "../../core/guardrails.js";
import { clipRedactedPreview } from "../../core/subagent-activity.js";
import { measureVisibleWidth, stripAnsi, truncateAnsiToWidth } from "../../core/tui-footer.js";

const MAX_HIGHLIGHT_DIFF_CHARS = 65_536;
const MAX_HIGHLIGHT_LINE_CHARS = 4_096;

export interface PreviewThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

interface ParsedDiffLine {
  readonly kind: "add" | "remove" | "context";
  readonly lineNum: string;
  readonly code: string;
}

function parseDisplayDiffLine(rawLine: string): ParsedDiffLine | undefined {
  if (!rawLine || rawLine.startsWith("+++") || rawLine.startsWith("---")) return undefined;
  const match = /^([+\- ])(\s*\d+)\s(.*)$/.exec(rawLine);
  if (!match) return undefined;
  const [, sign, lineNum, code] = match;
  if (sign === "+") return { kind: "add", lineNum: lineNum!.trim(), code: code ?? "" };
  if (sign === "-") return { kind: "remove", lineNum: lineNum!.trim(), code: code ?? "" };
  return { kind: "context", lineNum: lineNum!.trim(), code: code ?? "" };
}

function highlightCodeLineSafe(code: string, lang: string | undefined, fallbackColor: string, theme: PreviewThemeLike): string {
  const normalized = code.replace(/\t/g, "  ");
  if (!normalized || !lang || normalized.length > MAX_HIGHLIGHT_LINE_CHARS) {
    return theme.fg(fallbackColor, normalized);
  }
  try {
    const highlighted = highlightCode(normalized, lang);
    return highlighted[0] ?? theme.fg(fallbackColor, normalized);
  } catch {
    return theme.fg(fallbackColor, normalized);
  }
}

function selectCompactDiffLines(diff: string, maxLines: number): { selected: ParsedDiffLine[]; hiddenCount: number } {
  const changed: ParsedDiffLine[] = [];
  for (const rawLine of diff.split(/\r?\n/)) {
    const parsed = parseDisplayDiffLine(rawLine);
    if (parsed && parsed.kind !== "context") changed.push(parsed);
  }
  if (changed.length <= maxLines) return { selected: changed, hiddenCount: 0 };
  return { selected: changed.slice(0, maxLines), hiddenCount: changed.length - maxLines };
}

/**
 * Formats up to `maxLines` changed lines from an `edit` tool diff with language syntax
 * highlighting and a restrained vertical sub-rail for default compact timeline mode.
 */
export function formatCompactEditDiffLines(
  diff: string,
  filePath: string | undefined,
  width: number,
  railPrefix: string,
  theme: PreviewThemeLike,
  maxLines = 3,
): string[] {
  const safeWidth = Math.floor(width);
  if (!diff || maxLines <= 0 || safeWidth < 12) return [];
  const { selected, hiddenCount } = selectCompactDiffLines(diff, maxLines);
  if (selected.length === 0) return [];

  const allowHighlight = diff.length <= MAX_HIGHLIGHT_DIFF_CHARS;
  const lang = allowHighlight && filePath ? getLanguageFromPath(filePath) : undefined;
  const numWidth = Math.max(1, ...selected.map((item) => item.lineNum.length));
  const subRail = theme.fg("dim", "│ ");
  const out: string[] = [];

  for (const item of selected) {
    const signColor = item.kind === "add" ? "success" : "error";
    const signGlyph = item.kind === "add" ? "+" : "-";
    const lineNumPadded = item.lineNum.padStart(numWidth, " ");
    const gutter = `${theme.bold(theme.fg(signColor, signGlyph))}${theme.fg("dim", lineNumPadded)} `;
    const codeStyled = highlightCodeLineSafe(item.code, lang, "text", theme);
    out.push(truncateAnsiToWidth(`${railPrefix}${subRail}${gutter}${codeStyled}`, safeWidth));
  }

  if (hiddenCount > 0) {
    const plural = hiddenCount === 1 ? "line" : "lines";
    out.push(
      truncateAnsiToWidth(
        `${railPrefix}${theme.fg("dim", `└ … ${hiddenCount} more changed ${plural}`)}`,
        safeWidth,
      ),
    );
  }
  return out;
}

/**
 * Extracts and redacts the trailing non-empty error lines from a failed tool result.
 */
export function extractErrorTailLines(resultText: string, maxLines = 3): string[] {
  if (!resultText || maxLines <= 0) return [];
  // Strip all terminal sequences (CSI/OSC/SGR) and redact multi-line secrets (e.g. PEM keys)
  // BEFORE slicing the tail so partial key bodies can never leak past the redactor.
  const sanitized = redactHighConfidenceSecrets(stripAnsi(resultText).replace(/\r/g, "")).text;
  const cleaned = sanitized
    .split("\n")
    .map((line) => line.replace(/\t/g, "  ").trimEnd())
    .filter((line) => line.trim().length > 0);
  if (cleaned.length === 0) return [];
  return cleaned.slice(-maxLines).map((line) => clipRedactedPreview(line.trim(), 160));
}

export function formatErrorTailLines(
  tailLines: readonly string[],
  width: number,
  railPrefix: string,
  theme: PreviewThemeLike,
): string[] {
  const safeWidth = Math.floor(width);
  if (tailLines.length === 0 || safeWidth < 12) return [];
  const prefixWidth = measureVisibleWidth(railPrefix);
  if (safeWidth - prefixWidth < 8) return [];
  return tailLines.map((line, idx) => {
    const glyph = idx === 0 ? theme.bold(theme.fg("error", "× ")) : theme.fg("dim", "│ ");
    return truncateAnsiToWidth(`${railPrefix}${glyph}${theme.fg("muted", line)}`, safeWidth);
  });
}
