const SED_DIRECT_MUTATE_FLAG_RE = /^(?:--(?:in-place|file)(?:=|$)|-[A-Za-df-z]*[iIf])/;
const SED_SEP_CMDS = new Set(["{", "}", ";"]);
const SED_LINE_ONLY_CMDS = new Set(["a", "i", "c"]);

function skipSedDelimited(script: string, start: number, delim: string, allowCharClass: boolean): number {
  let i = start;
  let inClass = false;
  let classStart = -1;
  while (i < script.length) {
    const ch = script[i] ?? "";
    if (ch === "\\" && i + 1 < script.length) {
      i += 2;
      continue;
    }
    if (ch === delim && !inClass) {
      return i + 1;
    }
    if (allowCharClass && !inClass && ch === "[") {
      inClass = true;
      classStart = i + 1;
    } else if (inClass && ch === "]") {
      const isLeadingClose = i === classStart || (i === classStart + 1 && script[classStart] === "^");
      if (!isLeadingClose) inClass = false;
    }
    i += 1;
  }
  return i;
}

function skipSedAddresses(script: string, start: number): number {
  let i = start;
  while (i < script.length) {
    const ch = script[i] ?? "";
    if (/[\s0-9$,!~+]/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/") {
      i = skipSedDelimited(script, i + 1, "/", true);
      while (i < script.length && /[IM]/.test(script[i] ?? "")) i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < script.length) {
      i = skipSedDelimited(script, i + 2, script[i + 1]!, true);
      while (i < script.length && /[IM]/.test(script[i] ?? "")) i += 1;
      continue;
    }
    break;
  }
  return i;
}

function extractSedWriteTarget(tail: string): string | null {
  const trimmed = tail.replace(/^[\t ]+/, "").replace(/[\n\r].*$/, "").replace(/[};]+$/, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pushExecCandidates(payload: string, writeTargets?: string[]): void {
  if (!writeTargets || !payload) return;
  for (const piece of payload.match(/[^\s"'`(),;]+/g) ?? []) {
    writeTargets.push(piece);
  }
}

function skipToNextSedStmt(script: string, start: number, lineOnly: boolean): number {
  let i = start;
  while (i < script.length) {
    const ch = script[i] ?? "";
    if (ch === "\n" || (!lineOnly && (ch === ";" || ch === "{" || ch === "}"))) return i + 1;
    i += 1;
  }
  return i;
}

function scanSedSubstitute(
  script: string,
  sIdx: number,
  writeTargets?: string[],
): { mutates: boolean; nextIdx: number } {
  const delim = script[sIdx + 1];
  if (!delim || /\s/.test(delim)) return { mutates: false, nextIdx: sIdx + 1 };
  const afterPat = skipSedDelimited(script, sIdx + 2, delim, true);
  const afterRep = skipSedDelimited(script, afterPat, delim, false);
  let i = afterRep;
  let mutates = false;
  while (i < script.length && !/[;\n}]/.test(script[i] ?? "")) {
    const f = script[i] ?? "";
    if (f === "w") {
      const target = extractSedWriteTarget(script.slice(i + 1));
      if (target && writeTargets) writeTargets.push(target);
      return { mutates: true, nextIdx: skipToNextSedStmt(script, i + 1, true) };
    }
    if (f === "e") {
      const repEnd = afterRep > afterPat && script[afterRep - 1] === delim ? afterRep - 1 : afterRep;
      pushExecCandidates(script.slice(afterPat, repEnd), writeTargets);
      mutates = true;
    }
    i += 1;
  }
  return { mutates, nextIdx: i };
}

function stepSedCommand(
  script: string,
  i: number,
  writeTargets?: string[],
): { mutates: boolean; nextIdx: number } {
  const cmd = script[i] ?? "";
  if (SED_SEP_CMDS.has(cmd)) return { mutates: false, nextIdx: i + 1 };
  if (cmd === "w" || cmd === "W") {
    const target = extractSedWriteTarget(script.slice(i + 1));
    if (target && writeTargets) writeTargets.push(target);
    return { mutates: target !== null, nextIdx: skipToNextSedStmt(script, i + 1, true) };
  }
  if (cmd === "e") {
    const lineTail = script.slice(i + 1).replace(/[\n\r].*$/, "");
    pushExecCandidates(lineTail, writeTargets);
    return { mutates: true, nextIdx: skipToNextSedStmt(script, i + 1, true) };
  }
  if (cmd === "s") return scanSedSubstitute(script, i, writeTargets);
  if (cmd === "y" && i + 1 < script.length) {
    const delim = script[i + 1]!;
    const afterSrc = skipSedDelimited(script, i + 2, delim, false);
    return { mutates: false, nextIdx: skipSedDelimited(script, afterSrc, delim, false) };
  }
  return { mutates: false, nextIdx: skipToNextSedStmt(script, i + 1, SED_LINE_ONLY_CMDS.has(cmd)) };
}

function scanSedScript(script: string, writeTargets?: string[]): boolean {
  let i = 0;
  let mutates = false;
  while (i < script.length) {
    while (i < script.length && /[\s;{}]/.test(script[i] ?? "")) i += 1;
    if (i >= script.length) break;
    if (script[i] === "#") {
      i = skipToNextSedStmt(script, i + 1, true);
      continue;
    }
    i = skipSedAddresses(script, i);
    if (i >= script.length) break;
    const stepped = stepSedCommand(script, i, writeTargets);
    if (stepped.mutates) {
      mutates = true;
      if (!writeTargets) return true;
    }
    i = stepped.nextIdx;
  }
  return mutates;
}

function readSedExpressionArg(args: readonly string[], idx: number): { script: string; step: number } | null {
  const arg = args[idx] ?? "";
  if (arg === "--expression") return { script: args[idx + 1] ?? "", step: 2 };
  if (arg.startsWith("--expression=")) return { script: arg.slice("--expression=".length), step: 1 };
  const shortMatch = /^-[A-Za-z]*e(.*)$/.exec(arg);
  if (shortMatch) {
    const attached = shortMatch[1] ?? "";
    return attached.length > 0 ? { script: attached, step: 1 } : { script: args[idx + 1] ?? "", step: 2 };
  }
  return null;
}

function sedLineLengthStep(args: readonly string[], idx: number): number {
  const arg = args[idx] ?? "";
  if (arg === "--line-length") return 2;
  if (arg.startsWith("--line-length=") || /^-[A-Za-df-z]*l\d+$/.test(arg)) return 1;
  if (/^-[A-Za-df-z]*l$/.test(arg) && /^\d+$/.test(args[idx + 1] ?? "")) return 2;
  return 0;
}

function sedDirectMutateStep(args: readonly string[], idx: number): number {
  const arg = args[idx] ?? "";
  if (!SED_DIRECT_MUTATE_FLAG_RE.test(arg)) return 0;
  const next = args[idx + 1];
  if (next === undefined) return 1;
  if (/^-[A-Za-df-z]*I$/.test(arg)) return 2;
  if (/^-[A-Za-df-z]*i$/.test(arg) && (next === "" || /^\.[A-Za-z0-9._-]*$/.test(next))) return 2;
  return 1;
}

function collectSedScripts(args: readonly string[]): { scripts: string[]; hasDirectMutateFlag: boolean } {
  const scripts: string[] = [];
  let hasDirectMutateFlag = false;
  let firstPositional: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      firstPositional ??= args[i + 1];
      break;
    }
    const mutateStep = sedDirectMutateStep(args, i);
    if (mutateStep > 0) {
      hasDirectMutateFlag = true;
      i += mutateStep - 1;
      continue;
    }
    const lineStep = sedLineLengthStep(args, i);
    if (lineStep > 0) {
      i += lineStep - 1;
      continue;
    }
    const expr = readSedExpressionArg(args, i);
    if (expr) {
      scripts.push(expr.script);
      i += expr.step - 1;
      continue;
    }
    if (!arg.startsWith("-") && firstPositional === undefined) firstPositional = arg;
  }
  if (scripts.length === 0 && firstPositional !== undefined) scripts.push(firstPositional);
  return { scripts, hasDirectMutateFlag };
}

export function isSedCommandMutating(args: readonly string[]): boolean {
  const { scripts, hasDirectMutateFlag } = collectSedScripts(args);
  return hasDirectMutateFlag || scripts.some((s) => scanSedScript(s));
}

export function extractSedWriterTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  for (const script of collectSedScripts(args).scripts) {
    scanSedScript(script, targets);
  }
  return targets;
}
