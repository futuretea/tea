const PEM_BEGIN_RE = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----/g;
const MAX_PEM_BLOCK_SCAN_CHARS = 32_768;
const PEM_BASE64_CONT_RE = /^[A-Za-z0-9+/]{16,}={0,2}$/;
const PEM_BASE64_TAIL_RE = /^[A-Za-z0-9+/]{1,64}={1,2}$/;
const PEM_HEADER_LINE_RE = /^[A-Za-z0-9-]+:[^\r\n]*$/;
const PEM_SINGLE_LINE_BODY_RE = /^[A-Za-z0-9+/=\s]+$/;
const PEM_MULTILINE_B64_RE = /^[A-Za-z0-9+/=]+$/;

function isValidPemBetween(between: string): boolean {
  const logicalLines = between.split(/\r?\n|\\r\\n|\\n/);
  if (logicalLines.length === 1) {
    const trimmed = logicalLines[0]?.trim() ?? "";
    return trimmed === "" || PEM_SINGLE_LINE_BODY_RE.test(trimmed);
  }
  for (const rawLine of logicalLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!PEM_MULTILINE_B64_RE.test(trimmed) && !PEM_HEADER_LINE_RE.test(trimmed)) {
      return false;
    }
  }
  return true;
}

function readNextLineBreak(text: string, pos: number): { sepEnd: number; escaped: boolean } | null {
  let i = pos;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  if (text[i] === "\r" && text[i + 1] === "\n") return { sepEnd: i + 2, escaped: false };
  if (text[i] === "\n") return { sepEnd: i + 1, escaped: false };
  if (text.startsWith("\\r\\n", i)) return { sepEnd: i + 4, escaped: true };
  if (text.startsWith("\\n", i)) return { sepEnd: i + 2, escaped: true };
  return null;
}

function findLineEnd(text: string, lineStart: number, escaped: boolean): number {
  if (escaped) {
    const nextEscRn = text.indexOf("\\r\\n", lineStart);
    const nextEscN = text.indexOf("\\n", lineStart);
    const nextRawN = text.indexOf("\n", lineStart);
    const nextQuote = text.indexOf('"', lineStart);
    let end = text.length;
    for (const idx of [nextEscRn, nextEscN, nextRawN, nextQuote]) {
      if (idx !== -1 && idx < end) end = idx;
    }
    return end;
  }
  const nextN = text.indexOf("\n", lineStart);
  if (nextN === -1) return text.length;
  return nextN > lineStart && text[nextN - 1] === "\r" ? nextN - 1 : nextN;
}

function scanTruncatedPemEnd(text: string, bodyStart: number): number {
  let endPos = bodyStart;
  let cursor = bodyStart;
  let seenBase64 = false;

  while (cursor < text.length) {
    const br = readNextLineBreak(text, cursor);
    if (!br) break;
    const lineEnd = findLineEnd(text, br.sepEnd, br.escaped);
    const trimmed = text.slice(br.sepEnd, lineEnd).trim();
    if (PEM_BASE64_CONT_RE.test(trimmed)) {
      seenBase64 = true;
      endPos = lineEnd;
      cursor = lineEnd;
      continue;
    }
    if (!seenBase64 && PEM_HEADER_LINE_RE.test(trimmed)) {
      endPos = lineEnd;
      cursor = lineEnd;
      continue;
    }
    if (!seenBase64 && trimmed === "") {
      const nextBr = readNextLineBreak(text, lineEnd);
      if (!nextBr) break;
      const nextLineEnd = findLineEnd(text, nextBr.sepEnd, nextBr.escaped);
      if (PEM_BASE64_CONT_RE.test(text.slice(nextBr.sepEnd, nextLineEnd).trim())) {
        seenBase64 = true;
        endPos = nextLineEnd;
        cursor = nextLineEnd;
        continue;
      }
      break;
    }
    if (PEM_BASE64_TAIL_RE.test(trimmed)) {
      endPos = lineEnd;
    }
    break;
  }
  return endPos;
}

export function redactPemPrivateKeys(text: string, replacement: string): { text: string; matched: boolean } {
  if (!text.includes("-----BEGIN ")) return { text, matched: false };
  PEM_BEGIN_RE.lastIndex = 0;
  let out = "";
  let lastIndex = 0;
  let matched = false;

  while (true) {
    const match = PEM_BEGIN_RE.exec(text);
    if (!match) break;
    matched = true;
    const matchStart = match.index;
    const bodyStart = matchStart + match[0].length;
    const label = match[1] ?? "";
    const endMarker = `-----END ${label}-----`;
    const scanEnd = Math.min(text.length, bodyStart + MAX_PEM_BLOCK_SCAN_CHARS);
    const nextBeginIdx = text.indexOf("-----BEGIN ", bodyStart);
    const boundedEnd = nextBeginIdx !== -1 && nextBeginIdx < scanEnd ? nextBeginIdx : scanEnd;
    const window = text.slice(bodyStart, boundedEnd);
    const endRel = window.indexOf(endMarker);

    let blockEnd: number;
    if (endRel !== -1 && isValidPemBetween(window.slice(0, endRel))) {
      blockEnd = bodyStart + endRel + endMarker.length;
    } else {
      blockEnd = scanTruncatedPemEnd(text, bodyStart);
    }

    out += text.slice(lastIndex, matchStart);
    out += replacement;
    lastIndex = blockEnd;
    PEM_BEGIN_RE.lastIndex = blockEnd;
  }

  if (!matched) return { text, matched: false };
  out += text.slice(lastIndex);
  return { text: out, matched: true };
}
