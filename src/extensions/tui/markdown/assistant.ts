import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getMarkdownTheme, highlightCode, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import { measureVisibleWidth, stripAnsi } from "../../../core/tui/tui-primitives.js";

export interface AssistantMarkdownOptions {
  readonly codeBlockIndent?: string;
  readonly cwd?: string;
  readonly resolveLink?: (href: string) => string | undefined;
  readonly showLinkUrls?: boolean;
}

/**
 * Maps a Markdown link href to an openable terminal URL, resolving existing relative or
 * tilde-prefixed file paths against `cwd` (stripping `:line[:col]` / `#L...` suffixes),
 * matching Pi 1.11.0+ interactive Markdown link behavior without importing Pi internals.
 */
export function resolveAssistantLinkUrl(href: string, cwd: string): string | undefined {
  if (/^(https?|mailto|file):/i.test(href)) return href;
  const filePath = href.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
  if (!filePath) return undefined;
  const expanded =
    filePath === "~"
      ? homedir()
      : filePath.startsWith("~/") || (process.platform === "win32" && filePath.startsWith("~\\"))
        ? join(homedir(), filePath.slice(2))
        : filePath;
  const absolutePath = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  return existsSync(absolutePath) ? pathToFileURL(absolutePath).href : undefined;
}

// Pi carries foreground SGRs across wraps, sometimes merging them with font attributes.
// Zero-padded indices distinguish these local roles from real theme colors, even when
// the theme maps several tokens to the same color. Resolve them before returning to Pi.
const STRONG = "\x1b[38;5;001m";
const QUOTE = "\x1b[38;5;002m";
const FG_END = "\x1b[39m";
const PREFIX_COLORS = new Map<string, ThemeColor>([
  ["### ", "mdLink"], ["#### ", "syntaxString"], ["##### ", "syntaxNumber"], ["###### ", "dim"],
]);

// When Chalk omits bold, an active foreground alone would make Pi emit a
// phantom row between a discarded space and an overlong word. Keep spaces
// outside strong runs, without splitting nested code, links or their OSC URLs.
function separateWords(text: string): string {
  return text.replace(/\x1b\[38;5;001m[^\x1b]*/g, (run) => run.replace(/ +/g, FG_END + "$&" + STRONG));
}

function headingRoles(theme: Theme) {
  const roles: ThemeColor[] = ["text", "syntaxKeyword", "mdQuote"];
  const prefixes = new Map<number, { heading: number; color: ThemeColor }>();
  const seen = new Set<number>();
  let heading = 0;
  let hasTitle = false;

  function mark(title: string, h1: boolean) {
    if (title.includes("\0")) {
      heading = roles.push(h1 ? "mdHeading" : "syntaxType") - 1;
      hasTitle = false;
    }
    // Pi styles the generated H3–H6 prefix *after* the title but displays
    // it *before* the title. A literal hash run cannot satisfy both.
    const color = hasTitle && PREFIX_COLORS.get(stripAnsi(title));
    hasTitle = !title.includes("\0");
    let id = heading;
    if (color) {
      id = roles.push(roles[heading]!) - 1;
      prefixes.set(id, { heading, color });
    }
    return `\x1b[38;5;00${id}m${title}${FG_END}`;
  }

  function paint(line: string, cell?: "header" | "body") {
    return line.replace(/\x1b\[((?:\d+;)*)38;5;00(\d+)m/g, (_, attrs: string, role: string) => {
      const id = Number(role);
      const prefix = prefixes.get(id);
      const target = prefix?.heading ?? id;
      if (prefix && !seen.has(target)) roles[target] = prefix.color;
      seen.add(target);
      let token = roles[target]!;
      if (cell === "header") token = "success";
      else if (cell && token === "mdQuote") token = "text";
      return (attrs ? "\x1b[" + attrs.slice(0, -1) + "m" : "") + theme.getFgAnsi(token);
    });
  }
  return { mark, paint, noteCode: () => { hasTitle = true; } };
}

export function isPiTheme(theme: unknown): theme is Theme {
  if (!theme || typeof theme !== "object") return false;
  const rec = theme as Record<string, unknown>;
  return (
    typeof rec.fg === "function" &&
    typeof rec.bold === "function" &&
    typeof rec.italic === "function" &&
    typeof rec.underline === "function" &&
    typeof rec.strikethrough === "function" &&
    typeof rec.getFgAnsi === "function"
  );
}

function buildBaseMarkdownTheme(theme: Theme): MarkdownTheme {
  const base = getMarkdownTheme();
  return {
    ...base,
    heading: (text) => theme.fg("mdHeading", text),
    link: (text) => theme.fg("mdLink", text),
    linkUrl: (text) => theme.fg("mdLinkUrl", text),
    code: (text) => theme.fg("mdCode", text),
    codeBlock: (text) => theme.fg("mdCodeBlock", text),
    codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
    quote: (text) => theme.fg("mdQuote", text),
    quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
    hr: (text) => theme.fg("mdHr", text),
    listBullet: (text) => theme.fg("mdListBullet", text),
    bold: (text) => theme.bold(text),
    italic: (text) => theme.italic(text),
    underline: (text) => theme.underline(text),
    strikethrough: (text) => theme.strikethrough(text),
    highlightCode: (code, lang) => {
      if (!lang) return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
      try {
        return highlightCode(code, lang);
      } catch {
        return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
      }
    },
  };
}

function assistantTheme(theme: Theme, options: AssistantMarkdownOptions) {
  const base = buildBaseMarkdownTheme(theme);
  const { mark, paint, noteCode } = headingRoles(theme);
  const link = theme.getFgAnsi("mdLink");
  const plainBold = base.bold("x") === "x";
  const resolveLink =
    options.resolveLink ?? (options.cwd ? (href: string) => resolveAssistantLinkUrl(href, options.cwd!) : undefined);
  let h1 = false;
  const markdownTheme: MarkdownTheme = {
    ...base,
    codeBlockIndent: options.codeBlockIndent,
    ...(resolveLink ? { resolveLink } : {}),
    ...(options.showLinkUrls !== undefined ? { showLinkUrls: options.showLinkUrls } : {}),
    // The enclosing quote keeps a native foreground active even on spaces.
    quote: (text) => QUOTE + (plainBold ? text.replace(/\x1b\[39m( +)\x1b\[38;5;001m/g, QUOTE + "$1" + STRONG) : text) + FG_END,
    code: (text) => {
      noteCode();
      return base.code(text);
    },
    link: (text) => base.link(text.replaceAll(QUOTE, link).replaceAll(FG_END, FG_END + link)),
    bold: (text) => {
      // Restore emphasis after nested code and links.
      const inner = text.replaceAll(QUOTE, STRONG).replaceAll(FG_END, FG_END + STRONG);
      const bold = STRONG + base.bold(inner) + FG_END;
      return plainBold ? separateWords(bold) : bold;
    },
    // Pi probes each heading's style prefix with NUL before styling the runs.
    // Only H1 underlines that probe, even when Chalk disables font decorations.
    underline: (text) => {
      if (text === "\0") h1 = true;
      return base.underline(text);
    },
    heading: (text) => {
      const title = plainBold ? stripAnsi(text) : text.replaceAll(STRONG, "");
      const styled = mark(title, h1);
      h1 = false;
      return styled;
    },
  };
  return { markdownTheme, paint };
}

interface Grid {
  top: string;
  start: number;
  columns: Set<number>;
  header: boolean;
}

// Only the columns from the top rule are borders, not quote rails or literal │ in cells.
function borderPositions(line: string, columns: Set<number>) {
  return Array.from(line.matchAll(/│/gu), (m) => m.index)
    .filter((i) => columns.has(measureVisibleWidth(line.slice(0, i))));
}

// Pi bolds each header cell and draws a matching separator after all header
// rows. A box in code or a literal rule followed by bold prose is not a table.
function openGrid(rows: readonly string[], index: number): Grid | undefined {
  const line = rows[index]!;
  const top = /┌─+(?:┬─+)*┐/.exec(line);
  if (!top) return undefined;
  const start = measureVisibleWidth(line.slice(0, top.index));
  const columns = new Set(Array.from(top[0].matchAll(/[┌┬┐]/gu), (m) => start + m.index));
  const separator = top[0].replace("┌", "├").replaceAll("┬", "┼").replace("┐", "┤");
  let row = index + 1;
  while (rows[row]?.includes("│ " + STRONG) && borderPositions(rows[row]!, columns).length === columns.size) row++;
  if (row === index + 1 || !rows[row]?.includes(separator)) return undefined;
  return { start, columns, header: true, top: top[0] };
}

function tablePainter(theme: Theme, paint: ReturnType<typeof assistantTheme>["paint"], rows: readonly string[]) {
  const edge = (text: string) => theme.fg("border", text);
  const header = theme.getFgAnsi("success");
  const body = theme.getFgAnsi("text");
  let grid: Grid | undefined;
  return (line: string, index: number) => {
    if (!grid) {
      grid = openGrid(rows, index);
      return grid ? line.replace(grid.top, edge(grid.top)) : line;
    }
    const rule = /├─+(?:┼─+)*┤|└─+(?:┴─+)*┘/.exec(line);
    if (rule && measureVisibleWidth(line.slice(0, rule.index)) === grid.start) {
      if (rule[0].startsWith("└")) grid = undefined;
      else grid.header = false;
      return line.replace(rule[0], edge(rule[0]));
    }
    const { columns } = grid;
    const cuts = borderPositions(line, columns);
    if (cuts.length !== columns.size) {
      grid = undefined;
      return line;
    }
    const ink = grid.header ? header : body;
    let result = line.slice(0, cuts[0]) + edge("│");
    for (let i = 1; i < cuts.length; i++) {
      const cell = line.slice(cuts[i - 1]! + 1, cuts[i]).replaceAll(FG_END, FG_END + ink);
      result += ink + paint(cell, grid.header ? "header" : "body") + FG_END + edge("│");
    }
    return result + line.slice(cuts.at(-1)! + 1);
  };
}

// The transformer returns Markdown, not rows. Carry each already-wrapped row in
// a code span with a hard break. Resets isolate Pi's outer code color and keep
// literal backticks and padding (including a completely blank row) inside the span.
function asCodeSpan(line: string): string {
  let size = 1;
  for (const run of line.matchAll(/`+/g)) size = Math.max(size, run[0].length + 1);
  const delimiter = "`".repeat(size);
  return `${delimiter}\x1b[0m${line}\x1b[0m${delimiter}`;
}

function normalizeMarkdownOptions(
  optionsOrIndent?: string | AssistantMarkdownOptions,
): AssistantMarkdownOptions {
  return typeof optionsOrIndent === "string" ? { codeBlockIndent: optionsOrIndent } : (optionsOrIndent ?? {});
}

function renderStyledRows(
  markdown: string,
  width: number,
  theme: Theme,
  options: AssistantMarkdownOptions,
): string[] | undefined {
  const { markdownTheme, paint } = assistantTheme(theme, options);
  const rows = new Markdown(markdown, 0, 0, markdownTheme).render(width);
  if (rows.length === 1 && rows[0] === "") return undefined;
  const table = tablePainter(theme, paint, rows);
  return rows.map((row, i) => paint(table(row, i)));
}

export function renderThemedMarkdownLines(
  source: string,
  width: number,
  theme: Theme,
  optionsOrIndent?: string | AssistantMarkdownOptions,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const markdown = sanitizeTerminalMultilineText(source);
  if (!markdown.trim()) return [];
  const styled = renderStyledRows(markdown, safeWidth, theme, normalizeMarkdownOptions(optionsOrIndent));
  if (!styled) return [];
  const lines = styled.map((row) => row.replace(/ +$/, ""));
  while (lines.length > 0 && stripAnsi(lines[lines.length - 1] ?? "").trim() === "") {
    lines.pop();
  }
  return lines;
}

export function renderAssistantMarkdown(
  source: string,
  width: number,
  theme: Theme,
  optionsOrIndent?: string | AssistantMarkdownOptions,
): string {
  // Already-styled input (notably Pi's Mermaid diagrams) belongs to its original renderer.
  if (!source.trim() || source.includes("\x1b")) return source;
  const markdown = sanitizeTerminalMultilineText(source);
  const styled = renderStyledRows(markdown, width, theme, normalizeMarkdownOptions(optionsOrIndent));
  return styled ? styled.map(asCodeSpan).join("  \n") : markdown;
}
