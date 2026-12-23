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

function decodeHexEscape(segment: string, start: number, maxDigits: number): { text: string; nextIdx: number } | null {
  let end = start;
  while (end < segment.length && end - start < maxDigits && /[0-9a-fA-F]/.test(segment[end] ?? "")) {
    end += 1;
  }
  if (end === start) return null;
  const codePoint = Number.parseInt(segment.slice(start, end), 16);
  const text = codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : "";
  return { text, nextIdx: end };
}

function decodeOctalEscape(segment: string, start: number): { text: string; nextIdx: number } {
  let end = start;
  while (end < segment.length && end - start < 3 && /[0-7]/.test(segment[end] ?? "")) {
    end += 1;
  }
  const code = Number.parseInt(segment.slice(start, end), 8) & 0xff;
  return { text: String.fromCharCode(code), nextIdx: end };
}

function decodeAnsiCEscape(segment: string, backslashIdx: number): { text: string; nextIdx: number } {
  const esc = segment[backslashIdx + 1] ?? "";
  if (Object.hasOwn(SIMPLE_ANSI_C_ESCAPES, esc)) {
    return { text: SIMPLE_ANSI_C_ESCAPES[esc]!, nextIdx: backslashIdx + 2 };
  }
  if (esc === "x" || esc === "u" || esc === "U") {
    const maxDigits = esc === "x" ? 2 : esc === "u" ? 4 : 8;
    const decoded = decodeHexEscape(segment, backslashIdx + 2, maxDigits);
    return decoded ?? { text: `\\${esc}`, nextIdx: backslashIdx + 2 };
  }
  if (esc >= "0" && esc <= "7") {
    return decodeOctalEscape(segment, backslashIdx + 1);
  }
  if (esc === "c" && backslashIdx + 2 < segment.length) {
    const ctrl = (segment.charCodeAt(backslashIdx + 2) & 0x1f);
    return { text: String.fromCharCode(ctrl), nextIdx: backslashIdx + 3 };
  }
  return { text: `\\${esc}`, nextIdx: backslashIdx + 2 };
}

export function readAnsiCQuotedPiece(segment: string, start: number): { text: string; nextIdx: number } {
  let out = "";
  let j = start + 2;
  while (j < segment.length && segment[j] !== "'") {
    if (segment[j] === "\\" && j + 1 < segment.length) {
      const decoded = decodeAnsiCEscape(segment, j);
      out += decoded.text;
      j = decoded.nextIdx;
      continue;
    }
    out += segment[j] ?? "";
    j += 1;
  }
  return { text: out, nextIdx: segment[j] === "'" ? j + 1 : j };
}

export function readQuotedPiece(segment: string, start: number, quote: "'" | '"' | "$'"): { text: string; nextIdx: number } {
  if (quote === "$'") return readAnsiCQuotedPiece(segment, start);
  let out = "";
  let j = start + 1;
  while (j < segment.length && segment[j] !== quote) {
    if (quote === '"' && segment[j] === "\\" && j + 1 < segment.length) {
      const next = segment[j + 1] ?? "";
      out += /["\\$`]/.test(next) ? next : `\\${next}`;
      j += 2;
      continue;
    }
    out += segment[j] ?? "";
    j += 1;
  }
  return { text: out, nextIdx: segment[j] === quote ? j + 1 : j };
}
