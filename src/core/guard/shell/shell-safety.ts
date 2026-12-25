/**
 * Pure shell safety helpers:
 * 1. ANSI-C `$'...'` single-quoted escape decoder for quote-aware shell path analysis.
 * 2. Bare Git repository indicator check (`HEAD` + `objects`/`refs` directly in `cwd`
 *    without `.git`) to prevent bare-repo config/fsmonitor RCE under read-only modes.
 */

import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

const SIMPLE_ANSI_C_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

function parseHexEscape(text: string, start: number, maxDigits: number): { char: string; consumed: number } | null {
  let end = start;
  while (end < text.length && end - start < maxDigits && /[0-9a-fA-F]/.test(text[end] ?? "")) {
    end += 1;
  }
  if (end === start) return null;
  const code = Number.parseInt(text.slice(start, end), 16);
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
  return { char: String.fromCodePoint(code), consumed: end - start };
}

function parseOctalEscape(text: string, start: number): { char: string; consumed: number } {
  let end = start;
  while (end < text.length && end - start < 3 && /[0-7]/.test(text[end] ?? "")) {
    end += 1;
  }
  const code = Number.parseInt(text.slice(start, end), 8) & 0xff;
  return { char: String.fromCharCode(code), consumed: end - start };
}

function decodeAnsiCEscape(text: string, slashIdx: number): { char: string; nextIdx: number } {
  const esc = text[slashIdx + 1] ?? "";
  if (esc in SIMPLE_ANSI_C_ESCAPES) {
    return { char: SIMPLE_ANSI_C_ESCAPES[esc]!, nextIdx: slashIdx + 2 };
  }
  if (esc === "x" || esc === "u" || esc === "U") {
    const maxDigits = esc === "x" ? 2 : esc === "u" ? 4 : 8;
    const parsed = parseHexEscape(text, slashIdx + 2, maxDigits);
    if (parsed) return { char: parsed.char, nextIdx: slashIdx + 2 + parsed.consumed };
  }
  if (/[0-7]/.test(esc)) {
    const parsed = parseOctalEscape(text, slashIdx + 1);
    return { char: parsed.char, nextIdx: slashIdx + 1 + parsed.consumed };
  }
  if (esc === "c" && slashIdx + 2 < text.length) {
    const ctrl = text.charCodeAt(slashIdx + 2) & 0x1f;
    return { char: String.fromCharCode(ctrl), nextIdx: slashIdx + 3 };
  }
  return { char: `\\${esc}`, nextIdx: slashIdx + 2 };
}

/**
 * Decodes a bash ANSI-C quoted string starting at `$'` (`text[start] === "$"` and
 * `text[start + 1] === "'"`). Matches Bash's C-string truncation at embedded NUL
 * bytes (`\0`, `\x00`, `\u0000`, `\c@`) while scanning to the true closing `'`.
 */
export function readAnsiCSingleQuoted(
  text: string,
  start: number,
): { readonly text: string; readonly nextIdx: number; readonly hadNul: boolean } {
  let out = "";
  let hadNul = false;
  let i = start + 2;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "'") return { text: out, nextIdx: i + 1, hadNul };
    if (ch === "\\" && i + 1 < text.length) {
      const decoded = decodeAnsiCEscape(text, i);
      if (decoded.char === "\0") hadNul = true;
      else if (!hadNul) out += decoded.char;
      i = decoded.nextIdx;
      continue;
    }
    if (ch === "\0") hadNul = true;
    else if (!hadNul) out += ch;
    i += 1;
  }
  return { text: out, nextIdx: i, hadNul };
}

/**
 * Returns true when `command` contains an ANSI-C `$'...'` literal that decodes a
 * NUL byte (`\0`, `\x00`, `\u0000`, `\c@`), which truncates arguments in Bash.
 */
export function hasAnsiCNulEscape(command: string): boolean {
  if (!command.includes("$'")) return false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (ch === "\\" && quote !== "'") { i += 1; continue; }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") {
      const parsed = readAnsiCSingleQuoted(command, i);
      if (parsed.hadNul) return true;
      i = Math.max(i, parsed.nextIdx - 1);
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
  }
  return false;
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Returns true when `cwd` exhibits bare Git repository indicators directly in the
 * working directory (`HEAD` file + `objects` or `refs` directory, without `.git`).
 * Running `git` read-only subcommands inside such a directory can execute attacker
 * hooks/fsmonitor via `./config`.
 */
export function isBareGitRepoDir(cwd: string | undefined): boolean {
  if (!cwd) return false;
  if (existsSync(join(cwd, ".git"))) return false;
  return isRegularFile(join(cwd, "HEAD")) && (isDirectory(join(cwd, "objects")) || isDirectory(join(cwd, "refs")));
}
