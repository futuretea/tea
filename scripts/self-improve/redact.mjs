/**
 * Shared secret redaction and bounded truncation primitive for self-improve logs,
 * trajectories, TUI frames, and proposals. Mirrors src/core/guard/pem-redact.ts
 * so full and truncated multiline PEM blocks are stripped BEFORE slicing.
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PEM_BEGIN_RE = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----/g;
const MAX_PEM_BLOCK_SCAN_CHARS = 32_768;
const PEM_BASE64_CONT_RE = /^[A-Za-z0-9+/]{16,}={0,2}$/;
const PEM_BASE64_TAIL_RE = /^[A-Za-z0-9+/]{1,64}={1,2}$/;
const PEM_HEADER_LINE_RE = /^[A-Za-z0-9-]+:[^\r\n]*$/;
const PEM_SINGLE_LINE_BODY_RE = /^[A-Za-z0-9+/=\s]+$/;
const PEM_MULTILINE_B64_RE = /^[A-Za-z0-9+/=]+$/;

const SECRET_RULES = [
  { id: "secret/aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "secret/github-token", re: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/g },
  { id: "secret/openai-anthropic-key", re: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})\b/g },
  { id: "secret/slack-token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { id: "secret/bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g },
];

function isValidPemBetween(between) {
  const logicalLines = between.split(/\r?\n|\\r\\n|\\n/);
  if (logicalLines.length === 1) {
    const trimmed = logicalLines[0]?.trim() ?? "";
    return trimmed === "" || PEM_SINGLE_LINE_BODY_RE.test(trimmed);
  }
  for (const rawLine of logicalLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!PEM_MULTILINE_B64_RE.test(trimmed) && !PEM_HEADER_LINE_RE.test(trimmed)) return false;
  }
  return true;
}

function readNextLineBreak(text, pos) {
  let i = pos;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  if (text[i] === "\r" && text[i + 1] === "\n") return { sepEnd: i + 2, escaped: false };
  if (text[i] === "\n") return { sepEnd: i + 1, escaped: false };
  if (text.startsWith("\\r\\n", i)) return { sepEnd: i + 4, escaped: true };
  if (text.startsWith("\\n", i)) return { sepEnd: i + 2, escaped: true };
  return null;
}

function findLineEnd(text, lineStart, escaped) {
  if (escaped) {
    let end = text.length;
    for (const tok of ["\\r\\n", "\\n", "\n", '"']) {
      const idx = text.indexOf(tok, lineStart);
      if (idx !== -1 && idx < end) end = idx;
    }
    return end;
  }
  const nextN = text.indexOf("\n", lineStart);
  if (nextN === -1) return text.length;
  return nextN > lineStart && text[nextN - 1] === "\r" ? nextN - 1 : nextN;
}

function scanTruncatedPemEnd(text, bodyStart) {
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
    if (PEM_BASE64_TAIL_RE.test(trimmed)) endPos = lineEnd;
    break;
  }
  return endPos;
}

function redactPemBlocks(text) {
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
    const endMarker = `-----END ${match[1] ?? ""}-----`;
    const scanEnd = Math.min(text.length, bodyStart + MAX_PEM_BLOCK_SCAN_CHARS);
    const nextBegin = text.indexOf("-----BEGIN ", bodyStart);
    const boundedEnd = nextBegin !== -1 && nextBegin < scanEnd ? nextBegin : scanEnd;
    const window = text.slice(bodyStart, boundedEnd);
    const endRel = window.indexOf(endMarker);
    const blockEnd =
      endRel !== -1 && isValidPemBetween(window.slice(0, endRel))
        ? bodyStart + endRel + endMarker.length
        : scanTruncatedPemEnd(text, bodyStart);
    out += text.slice(lastIndex, matchStart);
    out += "[REDACTED:secret/pem-private-key]";
    lastIndex = blockEnd;
    PEM_BEGIN_RE.lastIndex = blockEnd;
  }
  if (!matched) return { text, matched: false };
  return { text: out + text.slice(lastIndex), matched: true };
}

export function loadLocalDenylist(repoRoot) {
  if (!repoRoot) return [];
  const p = join(repoRoot, ".tea-local-denylist");
  if (!existsSync(p)) return [];
  try {
    if (lstatSync(p).isSymbolicLink()) return [];
    return readFileSync(p, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
  } catch {
    return [];
  }
}

export function redactAndTruncate(rawText, maxChars = 24_000, denylistTerms = []) {
  let text = String(rawText ?? "");
  const matchedRuleIds = [];
  const pem = redactPemBlocks(text);
  if (pem.matched) {
    text = pem.text;
    matchedRuleIds.push("secret/pem-private-key");
  }
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(text)) {
      matchedRuleIds.push(rule.id);
      rule.re.lastIndex = 0;
      text = text.replace(rule.re, `[REDACTED:${rule.id}]`);
    }
  }
  for (let i = 0; i < denylistTerms.length; i += 1) {
    const term = denylistTerms[i];
    if (!term) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, "gi");
    if (re.test(text)) {
      matchedRuleIds.push(`denylist/local-term-#${i + 1}`);
      text = text.replace(re, `[REDACTED:denylist-#${i + 1}]`);
    }
  }
  if (maxChars > 0 && text.length > maxChars) {
    const half = Math.max(64, Math.floor((maxChars - 64) / 2));
    text = `${text.slice(0, half)}\n...[truncated ${text.length - maxChars} chars]...\n${text.slice(-half)}`;
  }
  return { text, matchedRuleIds };
}
