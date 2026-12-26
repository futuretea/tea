import { basename } from "node:path";
import type {
  CommandPrefixRule,
  GuardrailsConfig,
  PrefixPatternToken,
  PrefixRuleDecision,
  SourceLayer,
} from "../../config-schema.js";
import {
  collectCommandTokenLayers,
  extractFindExecCommands,
  extractGitSubcommand,
  extractNestedShellCommand,
  splitShellSegments,
  tokenizeSegment,
} from "../shell-parser.js";
import { redactHighConfidenceSecrets } from "../secret-redact.js";
import { hasUnsafeShellChars, sanitizeTerminalInlineText } from "../terminal-sanitize.js";
import { hasAnsiCNulEscape } from "./shell-safety.js";

const MAX_NESTED_DEPTH = 3;

export interface PrefixRuleMatchInfo {
  readonly ruleId?: string;
  readonly matchedPrefix: readonly string[];
  readonly justification?: string;
}

export interface PrefixRuleEvaluationHit {
  readonly rule: CommandPrefixRule;
  readonly decision: PrefixRuleDecision;
  readonly matchedPrefix: readonly string[];
  readonly reason: string;
  readonly failClosed?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePatternToken(raw: unknown): PrefixPatternToken | null {
  if (typeof raw === "string") {
    return raw.trim().length > 0 ? raw : null;
  }
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const alts: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) return null;
    if (!alts.includes(item)) alts.push(item);
  }
  return alts.length > 0 ? alts : null;
}

function normalizeExampleList(raw: unknown): Array<string | string[]> | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: Array<string | string[]> = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (!item.trim()) return null;
      out.push(item);
      continue;
    }
    if (Array.isArray(item) && item.length > 0 && item.every((t) => typeof t === "string" && t.length > 0)) {
      out.push([...item]);
      continue;
    }
    return null;
  }
  return out;
}

function canonicalPatternKey(pattern: readonly PrefixPatternToken[]): string {
  return JSON.stringify(pattern.map((tok) => (Array.isArray(tok) ? [...tok].sort() : tok)));
}

function formatRuleLabel(rule: Pick<CommandPrefixRule, "id" | "pattern">): string {
  if (rule.id) return sanitizeTerminalInlineText(rule.id);
  const rendered = rule.pattern.map((tok) => (Array.isArray(tok) ? `[${tok.join("|")}]` : tok)).join(" ");
  return sanitizeTerminalInlineText(rendered);
}

function normalizeProgramToken(token: string): string {
  return token.replace(/\\/g, "/");
}

function matchesFirstTokenCandidate(candidate: string, actualToken: string): boolean {
  const normalizedActual = normalizeProgramToken(actualToken);
  if (candidate.includes("/") || candidate.includes("\\")) {
    return normalizedActual === normalizeProgramToken(candidate);
  }
  return basename(normalizedActual).toLowerCase() === candidate.toLowerCase();
}

function matchesPatternAt(pattern: readonly PrefixPatternToken[], tokens: readonly string[]): string[] | null {
  if (tokens.length < pattern.length || pattern.length === 0) return null;
  const matched: string[] = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const spec = pattern[i]!;
    const actual = tokens[i]!;
    const ok = i === 0
      ? Array.isArray(spec)
        ? spec.some((alt) => matchesFirstTokenCandidate(alt, actual))
        : matchesFirstTokenCandidate(spec, actual)
      : Array.isArray(spec)
        ? spec.includes(actual)
        : actual === spec;
    if (!ok) return null;
    matched.push(actual);
  }
  return matched;
}

function expandTokenViews(rawTokens: readonly string[]): { readonly layers: string[][]; readonly views: string[][] } {
  const layers = collectCommandTokenLayers(rawTokens);
  const views: string[][] = [];
  for (const layer of layers) {
    views.push(layer);
    const rawBin = layer[0];
    if (rawBin && basename(normalizeProgramToken(rawBin)).toLowerCase() === "git") {
      const git = extractGitSubcommand(layer.slice(1));
      if (git) views.push([rawBin, git.subcommand, ...git.rest]);
    }
  }
  return { layers, views };
}

function formatPrefixRuleReason(
  decision: PrefixRuleDecision,
  matchedPrefix: readonly string[],
  ruleId: string | undefined,
  justification: string | undefined,
): string {
  const tag = decision === "deny" ? "guard-prefix-rule-deny" : "guard-prefix-rule-prompt";
  const redactedPrefix = redactHighConfidenceSecrets(matchedPrefix.join(" ")).text;
  const prefixText = sanitizeTerminalInlineText(redactedPrefix) || "(command)";
  const idPart = ruleId ? ` (rule "${sanitizeTerminalInlineText(ruleId)}")` : "";
  const reasonPart = justification
    ? ` Reason: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(justification).text)}`
    : "";
  const verb = decision === "deny"
    ? `Blocked shell command matching denied prefix "${prefixText}"${idPart}.`
    : `Shell command matches prompt prefix "${prefixText}"${idPart} and requires explicit user confirmation.`;
  return `[${tag}] ${verb}${reasonPart}`;
}

function pickStricterHit(
  current: PrefixRuleEvaluationHit | null,
  candidate: PrefixRuleEvaluationHit | null,
): PrefixRuleEvaluationHit | null {
  if (!candidate) return current;
  if (!current) return candidate;
  if (candidate.decision === "deny" && current.decision !== "deny") return candidate;
  return current;
}

function matchViewsAgainstRules(
  views: readonly (readonly string[])[],
  rules: readonly CommandPrefixRule[],
): PrefixRuleEvaluationHit | null {
  let best: PrefixRuleEvaluationHit | null = null;
  for (const rule of rules) {
    for (const tokens of views) {
      const matched = matchesPatternAt(rule.pattern, tokens);
      if (!matched) continue;
      best = pickStricterHit(best, {
        rule,
        decision: rule.decision,
        matchedPrefix: matched,
        reason: formatPrefixRuleReason(rule.decision, matched, rule.id, rule.justification),
      });
      break;
    }
  }
  return best;
}

function evaluateTokenSequence(
  rawTokens: readonly string[],
  rules: readonly CommandPrefixRule[],
  depth: number,
): PrefixRuleEvaluationHit | null {
  if (rawTokens.length === 0) return null;
  const { layers, views } = expandTokenViews(rawTokens);
  let best = matchViewsAgainstRules(views, rules);

  const innermost = layers.at(-1);
  if (!innermost || innermost.length === 0) return best;
  const innerBin = basename(normalizeProgramToken(innermost[0]!)).toLowerCase();
  const innerArgs = innermost.slice(1);

  const nested = extractNestedShellCommand(innerBin, innerArgs);
  if (nested) {
    best = pickStricterHit(best, evaluateCommandPrefixRulesInternal(nested, rules, depth + 1));
  }
  if (innerBin === "find") {
    for (const execCmd of extractFindExecCommands(innerArgs)) {
      best = pickStricterHit(best, evaluateCommandPrefixRulesInternal(execCmd, rules, depth + 1));
    }
  }
  return best;
}

function buildFailClosedHit(rule: CommandPrefixRule, detail: string): PrefixRuleEvaluationHit {
  return {
    rule,
    decision: "deny",
    matchedPrefix: [detail],
    reason: `[guard-prefix-rule-deny] Blocked shell command (${detail}) while guardrails.prefixRules is active.`,
    failClosed: true,
  };
}

function evaluateCommandPrefixRulesInternal(
  command: string,
  rules: readonly CommandPrefixRule[],
  depth: number,
): PrefixRuleEvaluationHit | null {
  if (rules.length === 0 || !command.trim()) return null;
  if (hasUnsafeShellChars(command) || hasAnsiCNulEscape(command)) {
    return buildFailClosedHit(rules[0]!, "unsafe-control-chars");
  }
  if (depth > MAX_NESTED_DEPTH) {
    return buildFailClosedHit(rules[0]!, "nested-depth-limit");
  }
  let best: PrefixRuleEvaluationHit | null = null;
  for (const segment of splitShellSegments(command)) {
    best = pickStricterHit(best, evaluateTokenSequence(tokenizeSegment(segment), rules, depth));
    if (best?.decision === "deny") return best;
  }
  return best;
}

/**
 * Evaluates declarative `guardrails.prefixRules` against a shell command across
 * all shell segments, common wrappers, nested shells, and `find -exec` (`depth > 3` fail-closed).
 * Applies strictest-wins aggregation (`deny > prompt`). When `filterDecision` is set,
 * evaluates only rules with that decision (note: fail-closed unsafe/depth checks trigger on `"deny"` or unfiltered calls).
 */
export function evaluateCommandPrefixRules(
  command: string,
  rules: readonly CommandPrefixRule[] | undefined,
  filterDecision?: PrefixRuleDecision,
): PrefixRuleEvaluationHit | null {
  if (!rules || rules.length === 0 || !command.trim()) return null;
  if (filterDecision === "prompt") {
    const promptRules = rules.filter((r) => r.decision === "prompt");
    if (promptRules.length === 0) return null;
    const hit = evaluateCommandPrefixRulesInternal(command, promptRules, 0);
    return hit?.decision === "prompt" ? hit : null;
  }
  if (filterDecision === "deny") {
    const denyRules = rules.filter((r) => r.decision === "deny");
    const hit = evaluateCommandPrefixRulesInternal(command, denyRules.length > 0 ? denyRules : rules, 0);
    return hit?.decision === "deny" ? hit : null;
  }
  return evaluateCommandPrefixRulesInternal(command, rules, 0);
}

export interface PrefixRuleGuardBlockDecision {
  readonly action: "block";
  readonly ruleId: "guard-prefix-rule-deny" | "guard-prefix-rule-prompt";
  readonly reason: string;
  readonly prefixRuleMatch: PrefixRuleMatchInfo;
  readonly gitWriteMatched?: boolean;
  readonly gitCommitMatched?: boolean;
}

export function evaluatePrefixRulesGuardDecision(
  toolName: string,
  command: string,
  rules: readonly CommandPrefixRule[] | undefined,
  decisionFilter: PrefixRuleDecision,
  gitAllow?: { readonly gitWriteMatched?: boolean; readonly gitCommitMatched?: boolean },
): PrefixRuleGuardBlockDecision | null {
  if ((toolName !== "bash" && toolName !== "powershell") || !rules?.length) return null;
  const hit = evaluateCommandPrefixRules(command, rules, decisionFilter);
  if (!hit) return null;
  return {
    action: "block",
    ruleId: hit.decision === "deny" ? "guard-prefix-rule-deny" : "guard-prefix-rule-prompt",
    reason: hit.reason,
    prefixRuleMatch: {
      ...(hit.rule.id ? { ruleId: hit.rule.id } : {}),
      matchedPrefix: hit.matchedPrefix,
      ...(hit.rule.justification ? { justification: hit.rule.justification } : {}),
    },
    ...(gitAllow?.gitWriteMatched ? { gitWriteMatched: true } : {}),
    ...(gitAllow?.gitCommitMatched ? { gitCommitMatched: true } : {}),
  };
}

function matchesSelfTestExample(
  rule: CommandPrefixRule,
  example: string | readonly string[],
  countFailClosedAsMatch: boolean,
): boolean {
  const hit = Array.isArray(example)
    ? evaluateTokenSequence(example, [rule], 0)
    : evaluateCommandPrefixRulesInternal(example as string, [rule], 0);
  return hit !== null && (countFailClosedAsMatch || !hit.failClosed);
}

export function validatePrefixRuleSelfTests(rule: CommandPrefixRule): string[] {
  const failures: string[] = [];
  const label = formatRuleLabel(rule);
  for (const example of rule.match ?? []) {
    if (!matchesSelfTestExample(rule, example, false)) {
      const rendered = Array.isArray(example) ? example.join(" ") : example;
      failures.push(`[prefixRules] Rule "${label}" self-test failed: expected match for "${sanitizeTerminalInlineText(rendered)}".`);
    }
  }
  for (const example of rule.notMatch ?? []) {
    if (matchesSelfTestExample(rule, example, true)) {
      const rendered = Array.isArray(example) ? example.join(" ") : example;
      failures.push(`[prefixRules] Rule "${label}" self-test failed: expected no match for "${sanitizeTerminalInlineText(rendered)}".`);
    }
  }
  return failures;
}

function parseRulePattern(rawPattern: unknown, label: string, errors: string[]): PrefixPatternToken[] | null {
  if (!Array.isArray(rawPattern) || rawPattern.length === 0) {
    errors.push(`[prefixRules] Rule ${label} must define a non-empty pattern array.`);
    return null;
  }
  const pattern: PrefixPatternToken[] = [];
  for (const tok of rawPattern) {
    const normalized = normalizePatternToken(tok);
    if (!normalized) {
      errors.push(`[prefixRules] Rule ${label} contains an invalid empty pattern token.`);
      return null;
    }
    pattern.push(normalized);
  }
  return pattern;
}

function parseRuleDecision(rawDecision: unknown, label: string, errors: string[]): PrefixRuleDecision | null {
  if (rawDecision === "prompt" || rawDecision === "deny") return rawDecision;
  const hint = rawDecision === "allow"
    ? 'decision "allow" is not supported (Tea executes unmatched commands by default; use "prompt" or "deny").'
    : 'decision must be "prompt" or "deny".';
  errors.push(`[prefixRules] Rule ${label}: ${hint}`);
  return null;
}

function readOptionalCleanString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = sanitizeTerminalInlineText(raw).trim();
  return clean.length > 0 ? clean : undefined;
}

function normalizePrefixRuleEntry(
  raw: unknown,
  index: number,
  layer: SourceLayer,
  errors: string[],
): CommandPrefixRule | null {
  const slot = `${layer}[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`[prefixRules] Entry ${slot} must be an object.`);
    return null;
  }
  const id = readOptionalCleanString(raw.id);
  const label = id ? `"${id}" (${slot})` : slot;

  const pattern = parseRulePattern(raw.pattern, label, errors);
  if (!pattern) return null;
  const decision = parseRuleDecision(raw.decision, label, errors);
  if (!decision) return null;

  const parsedMatch = normalizeExampleList(raw.match);
  if (parsedMatch === null) {
    errors.push(`[prefixRules] Rule ${label}: match must be an array of non-empty strings or token arrays.`);
  }
  const parsedNotMatch = normalizeExampleList(raw.notMatch);
  if (parsedNotMatch === null) {
    errors.push(`[prefixRules] Rule ${label}: notMatch must be an array of non-empty strings or token arrays.`);
  }
  const match = parsedMatch ?? [];
  const notMatch = parsedNotMatch ?? [];

  const justification = readOptionalCleanString(raw.justification);
  return {
    ...(id ? { id } : {}),
    pattern,
    decision,
    ...(justification ? { justification } : {}),
    ...(match.length > 0 ? { match } : {}),
    ...(notMatch.length > 0 ? { notMatch } : {}),
    sourceLayer: layer,
  };
}

export function mergePrefixRulesConfig(
  target: GuardrailsConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) {
    const msg = `[prefixRules] guardrails.prefixRules in ${layer} config must be an array.`;
    warnings.push(msg);
    errors.push(msg);
    return;
  }
  const list = target.prefixRules ? [...target.prefixRules] : [];
  for (let i = 0; i < raw.length; i += 1) {
    const rule = normalizePrefixRuleEntry(raw[i], i, layer, errors);
    if (!rule) continue;
    for (const failure of validatePrefixRuleSelfTests(rule)) {
      errors.push(failure);
    }
    const key = rule.id ?? canonicalPatternKey(rule.pattern);
    const existingIdx = list.findIndex((existing) => (existing.id ?? canonicalPatternKey(existing.pattern)) === key);
    if (existingIdx >= 0) list[existingIdx] = rule;
    else list.push(rule);
  }
  target.prefixRules = list;
}
