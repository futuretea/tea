import { stripTerminalSequences } from "@earendil-works/pi-tui";

/**
 * C0/C1 control characters (including 8-bit CSI \u009b), DEL, and Unicode BiDi controls.
 */
export const UNSAFE_TERMINAL_CTRL_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

const UNSAFE_SHELL_CTRL_TEST_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/**
 * Same as UNSAFE_TERMINAL_CTRL_RE while preserving horizontal tab (\u0009) and line feed (\u000a).
 */
export const UNSAFE_TERMINAL_MULTILINE_CTRL_RE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

// Covers OSC and DCS/SOS/PM/APC (BEL or ST terminated, bounded against crossing ESC/BEL),
// ECMA-48 CSI (including ~ final byte), SS3, and 2-byte Fe escapes.
const TERMINAL_ESC_SEQ_RE =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|O[@-~]|[@-Z\\-_])/g;

export interface SanitizeTerminalMultilineOptions {
  readonly tabReplacement?: string;
}

export interface SanitizeTerminalInlineOptions {
  readonly newlineReplacement?: string;
  readonly tabReplacement?: string;
  readonly controlReplacement?: string;
  readonly collapseWhitespace?: boolean;
  readonly trim?: boolean;
}

const UNSAFE_TERMINAL_CTRL_TEST_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function hasLoneUtf16Surrogate(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

export function hasUnsafeTerminalChars(raw: string): boolean {
  return raw.includes("\x1b") || UNSAFE_TERMINAL_CTRL_TEST_RE.test(raw);
}

/**
 * Returns true when a shell command contains unsafe invisible controls (C0 except
 * `\t`/`\n`/`\r`, C1, ESC, DEL, Unicode BiDi overrides, or lone UTF-16 surrogates).
 */
export function hasUnsafeShellChars(raw: string): boolean {
  if (!raw) return false;
  return raw.includes("\x1b") || UNSAFE_SHELL_CTRL_TEST_RE.test(raw) || hasLoneUtf16Surrogate(raw);
}

export function stripAllTerminalEscapes(raw: string): string {
  if (!raw.includes("\x1b")) return raw;
  let current = raw;
  while (current.includes("\x1b")) {
    const next = current.replace(TERMINAL_ESC_SEQ_RE, "");
    if (next === current) break;
    current = next;
  }
  return current.includes("\x1b") ? stripTerminalSequences(current) : current;
}

export function sanitizeTerminalMultilineText(
  raw: string,
  options?: SanitizeTerminalMultilineOptions,
): string {
  const normalized = stripAllTerminalEscapes(raw)
    .replace(/\r\n?/g, "\n")
    .replace(UNSAFE_TERMINAL_MULTILINE_CTRL_RE, "");
  return options?.tabReplacement !== undefined
    ? normalized.replace(/\t/g, options.tabReplacement)
    : normalized;
}

export function sanitizeCardText(raw: string): string {
  return sanitizeTerminalMultilineText(raw, { tabReplacement: "  " });
}

export function sanitizeTerminalInlineText(
  raw: string,
  options?: SanitizeTerminalInlineOptions,
): string {
  const newlineReplacement = options?.newlineReplacement ?? " ";
  const tabReplacement = options?.tabReplacement ?? " ";
  const controlReplacement = options?.controlReplacement ?? "";
  const collapseWhitespace = options?.collapseWhitespace ?? true;
  const trim = options?.trim ?? true;

  let text = stripAllTerminalEscapes(raw)
    .replace(/\r\n|\r|\n/g, newlineReplacement)
    .replace(/\t/g, tabReplacement)
    .replace(UNSAFE_TERMINAL_CTRL_RE, controlReplacement);
  if (collapseWhitespace) {
    text = text.replace(/\s+/g, " ");
  }
  return trim ? text.trim() : text;
}
