interface QuoteScanState {
  quote: "'" | '"' | "$'" | null;
  escaped: boolean;
}

interface SegmentScanState {
  current: string;
  inSingle: boolean;
  inDouble: boolean;
  inAnsiSingle: boolean;
  escaped: boolean;
}

import { readQuotedPiece } from "./shell-ansi-c.js";

export type ShellStep =
  | { kind: "segment"; text: string }
  | { kind: "subshell"; raw: string };

const CONDITIONAL_PREFIX_KEYWORDS = new Set(["if", "elif", "while", "until", "then", "else", "do", "!"]);
const SUBSHELL_PREFIX_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "coproc",
  "time",
  "!",
  "{",
]);

interface PendingHeredoc {
  delim: string;
  stripTabs: boolean;
  quoted: boolean;
}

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

function advanceQuoteScanMeta(text: string, i: number, state: QuoteScanState): number {
  const ch = text[i] ?? "";
  if (state.escaped) { state.escaped = false; return 1; }
  if (state.quote === "$'") {
    if (ch === "\\") state.escaped = true;
    else if (ch === "'") state.quote = null;
    return 1;
  }
  if (ch === "\\" && state.quote !== "'") { state.escaped = true; return 1; }
  if (state.quote) { if (ch === state.quote) state.quote = null; return 1; }
  if (ch === "$" && text[i + 1] === "'") { state.quote = "$'"; return 2; }
  if (ch === "'" || ch === '"') { state.quote = ch; return 1; }
  return 0;
}

function readRedirSubPiece(segment: string, j: number): { raw: string; decoded: string; nextIdx: number } | null {
  const ch = segment[j] ?? "";
  if (ch === "$" && segment[j + 1] === "'") {
    const piece = readQuotedPiece(segment, j, "$'");
    return { raw: segment.slice(j, piece.nextIdx), decoded: piece.text, nextIdx: piece.nextIdx };
  }
  if (ch === "$" && segment[j + 1] === "(") {
    const sub = consumeBalancedParenSubshell(segment, j, 2);
    return { raw: sub.raw, decoded: sub.raw, nextIdx: sub.end + 1 };
  }
  if (ch === "`") {
    const sub = consumeBacktickSubshell(segment, j, false);
    const text = sub ? sub.raw : segment.slice(j);
    return { raw: text, decoded: text, nextIdx: sub ? sub.end + 1 : segment.length };
  }
  if (ch === "'" || ch === '"') {
    const piece = readQuotedPiece(segment, j, ch);
    return { raw: piece.text, decoded: piece.text, nextIdx: piece.nextIdx };
  }
  if (ch === "\\" && j + 1 < segment.length) {
    const text = segment[j + 1] ?? "";
    return { raw: text, decoded: text, nextIdx: j + 2 };
  }
  return null;
}

function readRedirToken(segment: string, start: number): { target: string; decodedTarget?: string; nextIdx: number } {
  let j = start;
  while (j < segment.length && (segment[j] === " " || segment[j] === "\t")) j += 1;
  let raw = "";
  let decoded = "";
  while (j < segment.length) {
    const piece = readRedirSubPiece(segment, j);
    if (piece) { raw += piece.raw; decoded += piece.decoded; j = piece.nextIdx; continue; }
    const ch = segment[j] ?? "";
    if (/[\s;&|<>()]/.test(ch)) break;
    raw += ch;
    decoded += ch;
    j += 1;
  }
  return { target: raw, ...(decoded && decoded !== raw ? { decodedTarget: decoded } : {}), nextIdx: j };
}

function consumeRedirOperator(segment: string, gtIndex: number): number | null {
  const next = segment[gtIndex + 1] ?? "";
  // Process substitution >(cmd) is handled as a subshell, not a file redirection.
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
    const consumed = advanceQuoteScanMeta(rest, i, state);
    if (consumed > 0) { i += consumed - 1; continue; }
    if (isClosingDoubleBracketAt(rest, i)) return rest.slice(i + 2);
  }
  return segment;
}

function findMatchingArithmeticEnd(text: string, start: number): number {
  let parenDepth = 2;
  const state: QuoteScanState = { quote: null, escaped: false };
  for (let j = start + 3; j < text.length; j += 1) {
    const consumed = advanceQuoteScanMeta(text, j, state);
    if (consumed > 0) { j += consumed - 1; continue; }
    if (text[j] === "(") parenDepth += 1;
    else if (text[j] === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) return j;
    }
  }
  return text.length - 1;
}

function appendRedirTarget(targets: string[], scannable: string, afterOp: number): number {
  const { target, decodedTarget, nextIdx } = readRedirToken(scannable, afterOp);
  targets.push(target || "<unresolved-redirection>");
  if (decodedTarget) targets.push(decodedTarget);
  return nextIdx;
}

export function extractRedirectionTargets(segment: string): string[] {
  if (!segment.includes(">")) return [];
  const scannable = stripLeadingDoubleBracketBody(segment);
  const targets: string[] = [];
  const state: QuoteScanState = { quote: null, escaped: false };

  for (let i = 0; i < scannable.length; i += 1) {
    const ch = scannable[i] ?? "";
    const consumed = advanceQuoteScanMeta(scannable, i, state);
    if (consumed > 0) { i += consumed - 1; continue; }
    if (ch === "$" && scannable[i + 1] === "(" && scannable[i + 2] === "(") {
      i = findMatchingArithmeticEnd(scannable, i);
      continue;
    }
    if (ch === "#" && isCommentBoundary(i > 0 ? (scannable[i - 1] ?? "") : "")) break;
    if (ch !== ">") continue;

    const afterOp = consumeRedirOperator(scannable, i);
    if (afterOp === null) { i += 1; continue; }
    i = Math.max(i, appendRedirTarget(targets, scannable, afterOp) - 1);
  }
  return targets;
}

function consumeAnsiSingleChar(ch: string, state: SegmentScanState): number {
  state.current += ch;
  if (ch === "\\") state.escaped = true;
  else if (ch === "'") state.inAnsiSingle = false;
  return 1;
}

function consumeQuoteOrEscape(text: string, i: number, state: SegmentScanState): number {
  const ch = text[i] ?? "";
  if (state.escaped) { state.current += ch; state.escaped = false; return 1; }
  if (state.inAnsiSingle) return consumeAnsiSingleChar(ch, state);
  if (ch === "\\" && !state.inSingle) { state.current += ch; state.escaped = true; return 1; }
  if (isUnquoted(state) && ch === "$" && text[i + 1] === "'") {
    state.inAnsiSingle = true;
    state.current += "$'";
    return 2;
  }
  if (ch === "'" && !state.inDouble) { state.inSingle = !state.inSingle; state.current += ch; return 1; }
  if (ch === '"' && !state.inSingle) { state.inDouble = !state.inDouble; state.current += ch; return 1; }
  return 0;
}

function isUnquoted(state: SegmentScanState): boolean {
  return !state.inSingle && !state.inDouble && !state.inAnsiSingle;
}

function consumeBalancedParenSubshell(
  command: string,
  start: number,
  prefixLen: number,
): { end: number; raw: string; bodies: string[] } {
  let depth = 1;
  let j = start + prefixLen;
  const subState: SegmentScanState = { current: "", inSingle: false, inDouble: false, inAnsiSingle: false, escaped: false };
  while (j < command.length && depth > 0) {
    const consumed = consumeQuoteOrEscape(command, j, subState);
    if (consumed > 0) { j += consumed; continue; }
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
      return {
        end: j,
        raw: command.slice(start, j + 1),
        bodies: trimmed ? [trimmed] : [],
      };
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
      const piece = readQuotedPiece(command, j, ch);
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

function scanUnquotedHeredocLine(line: string, steps: ShellStep[]): void {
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
  steps: ShellStep[],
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
  steps: ShellStep[],
  pushCurrent: () => void,
): number | null {
  if (!state.inSingle && !state.inAnsiSingle) {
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
  steps: ShellStep[],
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

function stepSegmentScan(
  command: string,
  i: number,
  state: SegmentScanState,
  steps: ShellStep[],
  pendingHeredocs: PendingHeredoc[],
  pushCurrent: () => void,
): number {
  const consumed = consumeQuoteOrEscape(command, i, state);
  if (consumed > 0) return i + consumed - 1;

  const ch = command[i] ?? "";
  const prev = i > 0 ? (command[i - 1] ?? "") : "";
  if (isUnquoted(state) && ch === "#" && isCommentBoundary(prev)) {
    return skipLineComment(command, i);
  }
  const subEnd = tryConsumeSubshellStep(command, i, state, steps, pushCurrent);
  if (subEnd !== null) return subEnd;

  if (isUnquoted(state)) {
    const syntaxEnd = tryConsumeUnquotedSyntax(command, i, prev, state, steps, pendingHeredocs, pushCurrent);
    if (syntaxEnd !== null) return syntaxEnd;
  }
  state.current += ch;
  return i;
}

export function splitShellSteps(command: string): ShellStep[] {
  const steps: ShellStep[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  const state: SegmentScanState = { current: "", inSingle: false, inDouble: false, inAnsiSingle: false, escaped: false };
  const pushCurrent = () => {
    const trimmed = state.current.trim();
    if (trimmed) steps.push({ kind: "segment", text: trimmed });
    state.current = "";
  };
  for (let i = 0; i < command.length; i += 1) {
    i = stepSegmentScan(command, i, state, steps, pendingHeredocs, pushCurrent);
  }
  pushCurrent();
  return steps;
}

export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  for (const step of splitShellSteps(command)) {
    if (step.kind === "segment") segments.push(step.text);
    else if (step.raw.length < command.length) segments.push(...splitShellSegments(step.raw));
  }
  return segments;
}

function isUnquotedRedirBoundary(segment: string, i: number): boolean {
  const ch = segment[i] ?? "";
  if ((ch === "<" || ch === ">") && segment[i + 1] !== "(") return true;
  if (ch === "&" && segment[i + 1] === ">") return true;
  return false;
}

const UNQUOTED_REDIR_OP_RE = /(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<-|<<<|<<|&>>|&>|>>|>\||>&|<&|<>|[<>])/y;

function matchUnquotedRedirOp(segment: string, i: number): number {
  const ch = segment.charCodeAt(i);
  if (ch !== 60 && ch !== 62 && ch !== 38 && ch !== 123 && (ch < 48 || ch > 57)) return 0;
  UNQUOTED_REDIR_OP_RE.lastIndex = i;
  const op = UNQUOTED_REDIR_OP_RE.exec(segment)?.[0];
  if (!op || ((op === "<" || op === ">") && segment[i + op.length] === "(")) return 0;
  return op.length;
}

function readSegmentWord(segment: string, start: number): { token: string; nextIdx: number; hasContent: boolean } {
  let i = start;
  let tok = "";
  let hasContent = false;
  while (i < segment.length && !/\s/.test(segment[i] ?? "")) {
    if (isUnquotedRedirBoundary(segment, i)) break;
    const ch = segment[i] ?? "";
    if (ch === "$" && segment[i + 1] === "'") {
      const piece = readQuotedPiece(segment, i, "$'");
      tok += piece.text;
      i = piece.nextIdx;
    } else if (ch === "'" || ch === '"') {
      const piece = readQuotedPiece(segment, i, ch);
      tok += piece.text;
      i = piece.nextIdx;
    } else if (ch === "\\" && i + 1 < segment.length) {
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

export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i] ?? "")) i += 1;
    if (i >= segment.length || segment[i] === "#") break;
    const redirLen = matchUnquotedRedirOp(segment, i);
    if (redirLen > 0) {
      i += redirLen;
      while (i < segment.length && (segment[i] === " " || segment[i] === "\t")) i += 1;
      i = readSegmentWord(segment, i).nextIdx;
      continue;
    }
    const word = readSegmentWord(segment, i);
    if (word.hasContent) tokens.push(word.token);
    i = word.nextIdx;
  }
  return tokens;
}

function stripUnbalancedClosingGroup(text: string): string {
  let out = text;
  while (out.endsWith(")") && (out.match(/\)/g)?.length ?? 0) > (out.match(/\(/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  while (out.endsWith("}") && (out.match(/\}/g)?.length ?? 0) > (out.match(/\{/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  return out;
}

export function cleanCandidateToken(raw: string): string {
  return stripUnbalancedClosingGroup(raw.trim().replace(/^["']|["']$/g, ""));
}

function extractInlineQuotedStrings(token: string, out: Set<string>): void {
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(token)) !== null) {
    const inner = match[1] ?? match[2] ?? "";
    if (inner) out.add(inner);
  }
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
    extractInlineQuotedStrings(token, out);
    for (const piece of token.match(/[^\s"'`(),;]+/g) ?? []) addWithEqSplit(piece);
  }
  for (const raw of segment.match(/[^\s"'`(),;]+/g) ?? []) {
    addWithEqSplit(raw);
  }
  return [...out];
}
