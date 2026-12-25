import { readAnsiCSingleQuoted } from "./shell/shell-safety.js";

interface QuoteScanState {
  quote: "'" | '"' | null;
  escaped: boolean;
  inAnsiC?: boolean;
}

interface SegmentScanState {
  current: string;
  inSingle: boolean;
  inDouble: boolean;
  escaped: boolean;
  inAnsiC?: boolean;
}

type RawShellStep =
  | { kind: "segment"; text: string }
  | { kind: "subshell"; raw: string };

interface PendingHeredoc {
  delim: string;
  stripTabs: boolean;
  quoted: boolean;
}

const MAX_SUBSHELL_FLATTEN_DEPTH = 16;
const CONDITIONAL_PREFIX_KEYWORDS = new Set(["if", "elif", "while", "until", "then", "else", "do", "!"]);
const SUBSHELL_PREFIX_KEYWORDS = new Set([
  "if", "then", "elif", "else", "do", "while", "until", "coproc", "time", "!", "{",
]);

function isSubshellPrefix(current: string): boolean {
  const trimmed = current.trim();
  if (!trimmed) return true;
  return trimmed.split(/\s+/).every((word) => SUBSHELL_PREFIX_KEYWORDS.has(word));
}

function isCommentBoundary(prev: string): boolean {
  return !prev || /[\s;|&()\n\r]/.test(prev);
}

function skipLineComment(text: string, hashIdx: number): number {
  let j = hashIdx;
  while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j += 1;
  return j - 1;
}

function matchLineContinuation(text: string, i: number): number {
  if (text[i] !== "\\") return 0;
  if (text[i + 1] === "\n") return 2;
  if (text[i + 1] === "\r" && text[i + 2] === "\n") return 3;
  return 0;
}

function readSimpleQuotedPiece(text: string, start: number, quote: "'" | '"'): { text: string; nextIdx: number } {
  let out = "";
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === quote) return { text: out, nextIdx: i + 1 };
    if (quote === '"' && ch === "\\" && i + 1 < text.length) {
      const contLen = matchLineContinuation(text, i);
      if (contLen > 0) {
        i += contLen;
        continue;
      }
      out += text[i + 1] ?? "";
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { text: out, nextIdx: i };
}

function advanceQuoteScanMeta(text: string, i: number, state: QuoteScanState): boolean {
  const ch = text[i] ?? "";
  if (state.escaped) { state.escaped = false; return true; }
  if (ch === "\\" && (state.quote !== "'" || state.inAnsiC)) { state.escaped = true; return true; }
  if (state.quote) {
    if (ch === state.quote) { state.quote = null; state.inAnsiC = false; }
    return true;
  }
  if (ch === "$" && text[i + 1] === "'") { state.inAnsiC = true; return true; }
  if (ch === "'" || ch === '"') {
    state.quote = ch;
    if (ch !== "'") state.inAnsiC = false;
    return true;
  }
  state.inAnsiC = false;
  return false;
}

function readRedirSubPiece(segment: string, j: number): { text: string; nextIdx: number } | null {
  const ch = segment[j] ?? "";
  if (ch === "$" && segment[j + 1] === "'") return readAnsiCSingleQuoted(segment, j);
  if (ch === "$" && segment[j + 1] === "(") {
    const sub = consumeBalancedParenSubshell(segment, j, 2);
    return { text: sub.raw, nextIdx: sub.end + 1 };
  }
  if (ch === "`") {
    const sub = consumeBacktickSubshell(segment, j, false);
    return { text: sub ? sub.raw : segment.slice(j), nextIdx: sub ? sub.end + 1 : segment.length };
  }
  if (ch === "'" || ch === '"') return readSimpleQuotedPiece(segment, j, ch);
  if (ch === "\\" && j + 1 < segment.length) {
    const contLen = matchLineContinuation(segment, j);
    if (contLen > 0) return { text: "", nextIdx: j + contLen };
    return { text: segment[j + 1] ?? "", nextIdx: j + 2 };
  }
  return null;
}

function readRedirToken(segment: string, start: number): { target: string; nextIdx: number } {
  let j = start;
  while (j < segment.length) {
    if (segment[j] === " " || segment[j] === "\t") { j += 1; continue; }
    const contLen = matchLineContinuation(segment, j);
    if (contLen > 0) { j += contLen; continue; }
    break;
  }
  let target = "";
  while (j < segment.length) {
    const piece = readRedirSubPiece(segment, j);
    if (piece) { target += piece.text; j = piece.nextIdx; continue; }
    const ch = segment[j] ?? "";
    if (/[\s;&|<>()]/.test(ch)) break;
    target += ch;
    j += 1;
  }
  return { target, nextIdx: j };
}

function consumeRedirOperator(segment: string, gtIndex: number): number | null {
  const next = segment[gtIndex + 1] ?? "";
  if (next === "(") return null;
  if (next === ">" || next === "|") return gtIndex + 2;
  if (next === "&") {
    const afterAmp = segment.slice(gtIndex + 2).trimStart();
    return /^(?:\d+|-)(?:$|[\s;|&<>()#])/.test(afterAmp) ? null : gtIndex + 2;
  }
  return gtIndex + 1;
}

function isClosingDoubleBracketAt(text: string, i: number): boolean {
  if (text[i] !== "]" || text[i + 1] !== "]") return false;
  const prev = text[i - 1] ?? "";
  const after = text[i + 2] ?? "";
  return /\s/.test(prev) && (!after || /[\s;&|<>#)]/.test(after));
}

function stripLeadingDoubleBracketBody(segment: string): string {
  let rest = segment.trimStart();
  while (true) {
    const match = /^([A-Za-z!]+)(?:\s+|$)/.exec(rest);
    if (!match || !CONDITIONAL_PREFIX_KEYWORDS.has(match[1] ?? "")) break;
    rest = rest.slice(match[0].length);
  }
  if (!/^\[\[(?:\s|$)/.test(rest)) return segment;

  const state: QuoteScanState = { quote: null, escaped: false };
  for (let i = 2; i < rest.length; i += 1) {
    if (advanceQuoteScanMeta(rest, i, state)) continue;
    if (isClosingDoubleBracketAt(rest, i)) return rest.slice(i + 2);
  }
  return segment;
}

function findMatchingArithmeticEnd(text: string, start: number): number {
  let parenDepth = 2;
  const state: QuoteScanState = { quote: null, escaped: false };
  for (let j = start + 3; j < text.length; j += 1) {
    if (advanceQuoteScanMeta(text, j, state)) continue;
    if (text[j] === "(") parenDepth += 1;
    else if (text[j] === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) return j;
    }
  }
  return text.length - 1;
}

export function extractRedirectionTargets(segment: string): string[] {
  if (!segment.includes(">")) return [];
  const scannable = stripLeadingDoubleBracketBody(segment);
  const targets: string[] = [];
  const state: QuoteScanState = { quote: null, escaped: false };

  for (let i = 0; i < scannable.length; i += 1) {
    if (advanceQuoteScanMeta(scannable, i, state)) continue;
    const ch = scannable[i] ?? "";
    if (ch === "$" && scannable[i + 1] === "(" && scannable[i + 2] === "(") {
      i = findMatchingArithmeticEnd(scannable, i);
      continue;
    }
    if (ch === "#" && isCommentBoundary(i > 0 ? (scannable[i - 1] ?? "") : "")) break;
    if (ch !== ">") continue;

    const afterOp = consumeRedirOperator(scannable, i);
    if (afterOp === null) { i += 1; continue; }
    const { target, nextIdx } = readRedirToken(scannable, afterOp);
    targets.push(target || "<unresolved-redirection>");
    i = Math.max(i, nextIdx - 1);
  }
  return targets;
}

function isUnquoted(state: SegmentScanState): boolean {
  return !state.inSingle && !state.inDouble;
}

function consumeQuoteDelimiter(text: string, i: number, ch: string, state: SegmentScanState): number {
  if (isUnquoted(state) && ch === "$" && text[i + 1] === "'") {
    state.current += "$'";
    state.inSingle = true;
    state.inAnsiC = true;
    return 2;
  }
  if (ch === "'" && !state.inDouble) {
    state.inSingle = !state.inSingle;
    if (!state.inSingle) state.inAnsiC = false;
    state.current += ch;
    return 1;
  }
  if (ch === '"' && !state.inSingle) {
    state.inDouble = !state.inDouble;
    state.current += ch;
    return 1;
  }
  return 0;
}

function consumeQuoteOrEscape(text: string, i: number, state: SegmentScanState): number {
  const ch = text[i] ?? "";
  if (state.escaped) { state.current += ch; state.escaped = false; return 1; }
  const contLen = state.inSingle ? 0 : matchLineContinuation(text, i);
  if (contLen > 0) return contLen;
  if (ch === "\\" && (!state.inSingle || state.inAnsiC)) { state.current += ch; state.escaped = true; return 1; }
  return consumeQuoteDelimiter(text, i, ch, state);
}

function consumeBalancedParenSubshell(
  command: string,
  start: number,
  prefixLen: number,
): { end: number; raw: string; bodies: string[] } {
  let depth = 1;
  let j = start + prefixLen;
  const subState: SegmentScanState = { current: "", inSingle: false, inDouble: false, escaped: false };
  while (j < command.length && depth > 0) {
    const step = consumeQuoteOrEscape(command, j, subState);
    if (step > 0) { j += step; continue; }
    const sc = command[j] ?? "";
    if (isUnquoted(subState) && sc === "#" && isCommentBoundary(j > start + prefixLen ? (command[j - 1] ?? "") : "")) {
      j = skipLineComment(command, j) + 1;
      continue;
    }
    j += 1;
    if (isUnquoted(subState)) {
      if (sc === "(") depth += 1;
      else if (sc === ")") depth -= 1;
    }
    if (depth > 0) subState.current += sc;
  }
  const trimmed = subState.current.trim();
  return { end: j - 1, raw: command.slice(start, j), bodies: trimmed ? [trimmed] : [] };
}

function consumeArithmeticExpansion(command: string, start: number): { end: number; raw: string; bodies: string[] } {
  const end = findMatchingArithmeticEnd(command, start);
  const raw = command.slice(start, end + 1);
  const body = command.slice(start + 3, Math.max(start + 3, end - 1));
  const bodies: string[] = [];
  for (let i = 0; i < body.length; i += 1) {
    const sub = consumeSubshell(body, i, false);
    if (sub) { bodies.push(...sub.bodies); i = sub.end; }
  }
  return { end, raw, bodies };
}

function consumeBacktickSubshell(
  command: string,
  start: number,
  inDouble: boolean,
): { end: number; raw: string; bodies: string[] } | null {
  let unescaped = "";
  let j = start + 1;
  while (j < command.length) {
    const ch = command[j] ?? "";
    if (ch === "\\" && j + 1 < command.length) {
      const next = command[j + 1] ?? "";
      const shouldUnescape = next === "`" || next === "\\" || next === "$" || (inDouble && next === '"');
      unescaped += shouldUnescape ? next : `\\${next}`;
      j += 2;
      continue;
    }
    if (ch === "`") {
      const trimmed = unescaped.trim();
      return { end: j, raw: command.slice(start, j + 1), bodies: trimmed ? [trimmed] : [] };
    }
    unescaped += ch;
    j += 1;
  }
  return null;
}

function consumeSubshell(
  command: string,
  start: number,
  inDouble: boolean,
): { end: number; raw: string; bodies: string[] } | null {
  const ch = command[start] ?? "";
  const next = command[start + 1] ?? "";
  if (ch === "$" && next === "(") {
    return command[start + 2] === "("
      ? consumeArithmeticExpansion(command, start)
      : consumeBalancedParenSubshell(command, start, 2);
  }
  if (ch === "`") return consumeBacktickSubshell(command, start, inDouble);
  if (!inDouble && (ch === "<" || ch === ">") && next === "(") {
    return consumeBalancedParenSubshell(command, start, 2);
  }
  return null;
}

function readHeredocDelimiter(command: string, start: number): { delim: string; quoted: boolean; nextIdx: number } {
  let j = start;
  let delim = "";
  let quoted = false;
  while (j < command.length && !/[\s;|&<>()#]/.test(command[j] ?? "")) {
    const ch = command[j] ?? "";
    if (ch === "'" || ch === '"') {
      quoted = true;
      const piece = readSimpleQuotedPiece(command, j, ch);
      delim += piece.text;
      j = piece.nextIdx;
    } else if (ch === "\\" && j + 1 < command.length) {
      quoted = true;
      delim += command[j + 1] ?? "";
      j += 2;
    } else {
      delim += ch;
      j += 1;
    }
  }
  return { delim, quoted, nextIdx: j };
}

function parseHeredocOperator(command: string, i: number): { heredoc: PendingHeredoc; end: number } | null {
  if (command[i] !== "<" || command[i + 1] !== "<" || command[i + 2] === "<") return null;
  let j = i + 2;
  const stripTabs = command[j] === "-";
  if (stripTabs) j += 1;
  while (j < command.length && (command[j] === " " || command[j] === "\t")) j += 1;
  const { delim, quoted, nextIdx } = readHeredocDelimiter(command, j);
  if (!delim) return null;
  return { heredoc: { delim, stripTabs, quoted }, end: nextIdx - 1 };
}

function scanUnquotedHeredocLine(line: string, steps: RawShellStep[]): void {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\" && i + 1 < line.length) { i += 1; continue; }
    const sub = consumeSubshell(line, i, true);
    if (sub) {
      for (const body of sub.bodies) steps.push({ kind: "subshell", raw: body });
      i = sub.end;
    }
  }
}

function consumePendingHeredocs(
  command: string,
  newlineIdx: number,
  pending: PendingHeredoc[],
  steps: RawShellStep[],
): number {
  let cursor = newlineIdx + 1;
  if (command[newlineIdx] === "\r" && command[cursor] === "\n") cursor += 1;
  while (pending.length > 0 && cursor <= command.length) {
    const spec = pending.shift()!;
    while (cursor <= command.length) {
      const nl = command.indexOf("\n", cursor);
      const lineEnd = nl === -1 ? command.length : nl;
      const rawLine = command.slice(cursor, lineEnd).replace(/\r$/, "");
      cursor = nl === -1 ? command.length + 1 : nl + 1;
      const candidate = spec.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      if (candidate === spec.delim) break;
      if (!spec.quoted) scanUnquotedHeredocLine(rawLine, steps);
    }
  }
  return Math.min(command.length - 1, cursor - 1);
}

function matchSegmentDelimiter(prev: string, ch: string, next: string): number {
  if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) return 2;
  if (ch === ";" || ch === "\n" || ch === "\r") return 1;
  if (ch === "|" && prev !== ">") return 1;
  if (ch === "&" && prev !== ">" && prev !== "<" && next !== ">") return 1;
  return 0;
}

function tryConsumeSubshellStep(
  command: string,
  i: number,
  state: SegmentScanState,
  steps: RawShellStep[],
  pushCurrent: () => void,
): number | null {
  if (!state.inSingle) {
    const sub = consumeSubshell(command, i, state.inDouble);
    if (sub) {
      for (const body of sub.bodies) steps.push({ kind: "subshell", raw: body });
      state.current += sub.raw;
      return sub.end;
    }
  }
  if (isUnquoted(state) && command[i] === "(" && isSubshellPrefix(state.current)) {
    pushCurrent();
    const sub = consumeBalancedParenSubshell(command, i, 1);
    for (const body of sub.bodies) steps.push({ kind: "subshell", raw: body });
    return sub.end;
  }
  return null;
}

function tryConsumeUnquotedSyntax(
  command: string,
  i: number,
  prev: string,
  state: SegmentScanState,
  steps: RawShellStep[],
  pendingHeredocs: PendingHeredoc[],
  pushCurrent: () => void,
): number | null {
  const hd = parseHeredocOperator(command, i);
  if (hd) {
    pendingHeredocs.push(hd.heredoc);
    state.current += command.slice(i, hd.end + 1);
    return hd.end;
  }
  const ch = command[i] ?? "";
  const delimLen = matchSegmentDelimiter(prev, ch, command[i + 1] ?? "");
  if (delimLen === 0) return null;
  pushCurrent();
  if ((ch === "\n" || ch === "\r") && pendingHeredocs.length > 0) {
    return consumePendingHeredocs(command, i, pendingHeredocs, steps);
  }
  return i + delimLen - 1;
}

function scanShellSteps(command: string): RawShellStep[] {
  const steps: RawShellStep[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  const state: SegmentScanState = { current: "", inSingle: false, inDouble: false, escaped: false };
  const pushCurrent = () => {
    const trimmed = state.current.trim();
    if (trimmed) steps.push({ kind: "segment", text: trimmed });
    state.current = "";
  };
  for (let i = 0; i < command.length; i += 1) {
    const quoteStep = consumeQuoteOrEscape(command, i, state);
    if (quoteStep > 0) { i += quoteStep - 1; continue; }
    const ch = command[i] ?? "";
    const prev = i > 0 ? (command[i - 1] ?? "") : "";
    if (isUnquoted(state) && ch === "#" && isCommentBoundary(prev)) { i = skipLineComment(command, i); continue; }
    const subEnd = tryConsumeSubshellStep(command, i, state, steps, pushCurrent);
    if (subEnd !== null) { i = subEnd; continue; }
    if (isUnquoted(state)) {
      const syntaxEnd = tryConsumeUnquotedSyntax(command, i, prev, state, steps, pendingHeredocs, pushCurrent);
      if (syntaxEnd !== null) { i = syntaxEnd; continue; }
    }
    state.current += ch;
  }
  pushCurrent();
  return steps;
}

export function splitShellSegments(command: string, depth = 0): string[] {
  if (depth > MAX_SUBSHELL_FLATTEN_DEPTH) return [command];
  const segments: string[] = [];
  for (const step of scanShellSteps(command)) {
    if (step.kind === "segment") segments.push(step.text);
    else if (step.raw.length < command.length) segments.push(...splitShellSegments(step.raw, depth + 1));
    else segments.push(step.raw);
  }
  return segments;
}

const UNQUOTED_REDIR_OP_RE = /(?:\d+)?(?:<<-|<<<|<<|&>>|&>|>>|>\||>&|<&|<>|[<>])/y;

function matchUnquotedRedirOp(segment: string, i: number): number {
  const ch = segment.charCodeAt(i);
  if (ch !== 60 && ch !== 62 && ch !== 38 && (ch < 48 || ch > 57)) return 0;
  UNQUOTED_REDIR_OP_RE.lastIndex = i;
  const op = UNQUOTED_REDIR_OP_RE.exec(segment)?.[0];
  if (!op || ((op === "<" || op === ">") && segment[i + op.length] === "(")) return 0;
  return op.length;
}

function isWordRedirStop(segment: string, i: number): boolean {
  const ch = segment[i] ?? "";
  return ((ch === "<" || ch === ">") && segment[i + 1] !== "(") || (ch === "&" && segment[i + 1] === ">");
}

function readSegmentWord(segment: string, start: number): { token: string; nextIdx: number; hasContent: boolean } {
  let i = start;
  let tok = "";
  let hasContent = false;
  while (i < segment.length && !/\s/.test(segment[i] ?? "") && !isWordRedirStop(segment, i)) {
    const ch = segment[i] ?? "";
    if (ch === "$" && segment[i + 1] === "'") {
      const piece = readAnsiCSingleQuoted(segment, i);
      tok += piece.text;
      i = piece.nextIdx;
    } else if (ch === "'" || ch === '"') {
      const piece = readSimpleQuotedPiece(segment, i, ch);
      tok += piece.text;
      i = piece.nextIdx;
    } else if (ch === "\\" && i + 1 < segment.length) {
      const contLen = matchLineContinuation(segment, i);
      if (contLen > 0) { i += contLen; continue; }
      tok += segment[i + 1] ?? "";
      i += 2;
    } else {
      tok += ch;
      i += 1;
    }
    hasContent = true;
  }
  return { token: tok, nextIdx: i, hasContent };
}

function skipWordWhitespace(segment: string, start: number, inlineOnly = false): number {
  let i = start;
  while (i < segment.length) {
    const ch = segment[i] ?? "";
    if (inlineOnly ? (ch === " " || ch === "\t") : /\s/.test(ch)) { i += 1; continue; }
    const contLen = matchLineContinuation(segment, i);
    if (contLen > 0) { i += contLen; continue; }
    break;
  }
  return i;
}

export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < segment.length) {
    i = skipWordWhitespace(segment, i);
    if (i >= segment.length || segment[i] === "#") break;
    const redirLen = matchUnquotedRedirOp(segment, i);
    if (redirLen > 0) {
      i = skipWordWhitespace(segment, i + redirLen, true);
      i = readSegmentWord(segment, i).nextIdx;
      continue;
    }
    const word = readSegmentWord(segment, i);
    if (word.hasContent) tokens.push(word.token);
    i = word.nextIdx;
  }
  return tokens;
}

export function cleanCandidateToken(raw: string): string {
  let out = raw.trim().replace(/^["']|["']$/g, "");
  while (out.endsWith(")") && (out.match(/\)/g)?.length ?? 0) > (out.match(/\(/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  while (out.endsWith("}") && (out.match(/\}/g)?.length ?? 0) > (out.match(/\{/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  return out;
}

export function collectWriterPathCandidates(segment: string): string[] {
  const out = new Set<string>();
  const addWithEqSplit = (val: string) => {
    const cleaned = cleanCandidateToken(val);
    if (!cleaned) return;
    out.add(cleaned);
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx >= 0 && eqIdx < cleaned.length - 1) out.add(cleaned.slice(eqIdx + 1));
  };

  for (const token of tokenizeSegment(segment)) {
    if (!token) continue;
    addWithEqSplit(token);
    for (const piece of token.match(/[^\s"'`(),;]+/g) ?? []) addWithEqSplit(piece);
  }
  for (const raw of segment.match(/[^\s"'`(),;]+/g) ?? []) {
    addWithEqSplit(raw);
  }
  return [...out];
}
