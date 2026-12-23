import { sanitizeCardText } from "../tui/tool-codeblock-render.js";
import { type CompiledTwlRequestSpec, extractTwlEnumValues, formatTwlTypeSpec } from "./twl-cli.js";

export interface ShellArgToken {
  readonly value: string;
  readonly keyQuoted: boolean;
}

export type WorkflowParamKind = "string" | "path" | "bool" | "enum" | "int" | "float" | "list";

export interface WorkflowParamFieldSpec {
  readonly key: string;
  readonly kind: WorkflowParamKind;
  readonly typeLabel: string;
  readonly rawType: unknown;
  readonly required: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  readonly enumValues?: readonly string[];
}

export interface WorkflowParamHint {
  readonly key: string;
  readonly typeLabel: string;
  readonly required: boolean;
  readonly hasDefault: boolean;
}

const VALID_PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PREFERRED_FREE_TEXT_KEYS = ["goal", "prompt", "task"] as const;

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ").trim();
}

export function tokenizeWorkflowRunArgs(input: string): ShellArgToken[] {
  const out: ShellArgToken[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let sawUnquotedEq = false;
  let keyQuoted = false;
  let hasContent = false;

  const flush = () => {
    if (hasContent) out.push({ value: cur, keyQuoted });
    cur = "";
    sawUnquotedEq = false;
    keyQuoted = false;
    hasContent = false;
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < input.length) cur += input[++i]!;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasContent = true;
      if (!sawUnquotedEq) keyQuoted = true;
    } else if (/\s/.test(ch)) {
      flush();
    } else {
      if (ch === "=" && !sawUnquotedEq) sawUnquotedEq = true;
      cur += ch;
      hasContent = true;
    }
  }
  flush();
  return out;
}

export function extractWorkflowRunTarget(rawRest: string): { target?: string; restTokens: ShellArgToken[] } {
  const tokens = tokenizeWorkflowRunArgs(rawRest);
  if (tokens.length === 0) return { restTokens: [] };
  const [first, ...rest] = tokens;
  return { target: first?.value, restTokens: rest };
}

function classifyParamKind(rawType: unknown): WorkflowParamKind {
  if (extractTwlEnumValues(rawType)) return "enum";
  const label = formatTwlTypeSpec(rawType);
  if (label === "bool") return "bool";
  if (label === "int") return "int";
  if (label === "float") return "float";
  if (label === "path") return "path";
  if (label === "list" || label.startsWith("list<")) return "list";
  return "string";
}

export function buildWorkflowParamFields(requestSpec?: CompiledTwlRequestSpec): WorkflowParamFieldSpec[] {
  const required = requestSpec?.required ?? [];
  const requiredSet = new Set(required);
  const types = requestSpec?.types ?? {};
  const defaults = requestSpec?.defaults ?? {};
  const keys = Array.from(new Set([...required, ...Object.keys(types), ...Object.keys(defaults)]));

  return keys.map((key) => {
    const rawType = types[key];
    const enumValues = extractTwlEnumValues(rawType);
    const hasDefault = Object.hasOwn(defaults, key) && defaults[key] !== undefined;
    return {
      key,
      kind: classifyParamKind(rawType),
      typeLabel: formatTwlTypeSpec(rawType),
      rawType,
      required: requiredSet.has(key),
      hasDefault,
      ...(hasDefault ? { defaultValue: defaults[key] } : {}),
      ...(enumValues ? { enumValues } : {}),
    };
  });
}

export function resolveFreeTextParamTarget(
  fields: readonly WorkflowParamFieldSpec[],
  providedParams: Readonly<Record<string, unknown>>,
): string | null {
  const isEligible = (field: WorkflowParamFieldSpec) =>
    field.kind === "string" && providedParams[field.key] === undefined;
  const missingRequired = fields.filter(
    (field) => field.required && !field.hasDefault && providedParams[field.key] === undefined,
  );

  if (missingRequired.length > 0) {
    const eligibleMissing = missingRequired.filter(isEligible);
    if (eligibleMissing.length === 1) return eligibleMissing[0]!.key;
    for (const preferred of PREFERRED_FREE_TEXT_KEYS) {
      if (eligibleMissing.some((f) => f.key === preferred)) return preferred;
    }
    return null;
  }

  for (const preferred of PREFERRED_FREE_TEXT_KEYS) {
    const found = fields.find((f) => f.key === preferred && isEligible(f));
    if (found) return found.key;
  }
  return null;
}

function tryMatchStructuredParam(
  tok: ShellArgToken,
  knownKeys: ReadonlySet<string>,
): { key: string; value: string } | null {
  if (tok.keyQuoted) return null;
  const eq = tok.value.indexOf("=");
  if (eq <= 0) return null;
  const key = tok.value.slice(0, eq).trim();
  if (!VALID_PARAM_KEY_RE.test(key)) return null;
  if (key === "scope" || knownKeys.has(key) || knownKeys.size === 0) {
    return { key, value: tok.value.slice(eq + 1) };
  }
  return null;
}

export function parseWorkflowRunArgs(
  restTokens: readonly ShellArgToken[],
  requestSpec?: CompiledTwlRequestSpec,
): { ok: true; params: Record<string, string>; scope?: string[]; boundFreeTextKey?: string } | { ok: false; error: string } {
  const fields = buildWorkflowParamFields(requestSpec);
  const knownKeys = new Set(fields.map((f) => f.key));
  const params: Record<string, string> = {};
  const freeTextTokens: string[] = [];
  let scope: string[] | undefined;

  for (const tok of restTokens) {
    const matched = tryMatchStructuredParam(tok, knownKeys);
    if (matched) {
      if (matched.key === "scope") {
        scope = matched.value.split(",").map((s) => s.trim()).filter(Boolean);
      } else {
        params[matched.key] = matched.value;
      }
    } else {
      freeTextTokens.push(tok.value);
    }
  }

  let boundFreeTextKey: string | undefined;
  if (freeTextTokens.length > 0) {
    const freeText = freeTextTokens.join(" ").trim();
    const targetKey = resolveFreeTextParamTarget(fields, params);
    if (!targetKey) {
      const expected = fields.length > 0 ? fields.map((f) => `${sanitizeSingleLine(f.key)}=<${sanitizeSingleLine(f.typeLabel)}>`).join(" ") : "scope=<paths>";
      return {
        ok: false,
        error: `Unexpected positional text "${sanitizeSingleLine(freeText)}". Specify key=value parameters (expected: ${expected}).`,
      };
    }
    params[targetKey] = freeText;
    boundFreeTextKey = targetKey;
  }

  return {
    ok: true,
    params,
    ...(scope ? { scope } : {}),
    ...(boundFreeTextKey ? { boundFreeTextKey } : {}),
  };
}

function stripTwlComments(text: string): string {
  let out = "";
  let inQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuote) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) out += text[++i]!;
      else if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') { inQuote = true; out += ch; continue; }
    if (ch === "#" || (ch === "/" && text[i + 1] === "/")) {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

function findBlockBodyStart(text: string, blockName: string): number {
  const wordRe = new RegExp(`^${blockName}\\b`);
  let inQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < text.length) i += 1;
      else if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') { inQuote = true; continue; }
    if (i > 0 && /[A-Za-z0-9_-]/.test(text[i - 1]!)) continue;
    if (!wordRe.test(text.slice(i))) continue;
    if (/\bnode\s+$/.test(text.slice(Math.max(0, i - 16), i))) continue;
    const afterName = text.slice(i + blockName.length);
    const braceMatch = /^\s*\{/.exec(afterName);
    if (braceMatch) return i + blockName.length + braceMatch[0].length;
  }
  return -1;
}

function extractBalancedBlock(text: string, blockName: string): string | null {
  const start = findBlockBodyStart(text, blockName);
  if (start < 0) return null;
  let depth = 1;
  let inQuote = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < text.length) i += 1;
      else if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') inQuote = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i);
    }
  }
  return null;
}

function extractRequiredKeysFromRequestBody(reqBody: string): string[] {
  const required: string[] = [];
  const reqMatch = /\brequired\s*=\s*\[([\s\S]*?)\]/.exec(reqBody);
  if (!reqMatch?.[1]) return required;
  for (const m of reqMatch[1].matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)) {
    const k = sanitizeSingleLine(m[1] ?? "");
    if (k) required.push(k);
  }
  return required;
}

function extractTypesFromRequestBody(reqBody: string): Map<string, string> {
  const types = new Map<string, string>();
  const typesBody = extractBalancedBlock(reqBody, "types");
  if (!typesBody) return types;
  for (const line of typesBody.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.+?)\s*$/.exec(line);
    if (m?.[1] && m[2]) types.set(sanitizeSingleLine(m[1]), sanitizeSingleLine(m[2]));
  }
  return types;
}

function extractDefaultKeysFromRequestBody(reqBody: string): Set<string> {
  const defaultsSet = new Set<string>();
  const defaultsBody = extractBalancedBlock(reqBody, "defaults");
  if (!defaultsBody) return defaultsSet;
  for (const line of defaultsBody.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*=/.exec(line);
    if (m?.[1]) defaultsSet.add(sanitizeSingleLine(m[1]));
  }
  return defaultsSet;
}

export function extractRequestParamHintsFromSource(sourceText: string): WorkflowParamHint[] {
  const reqBody = extractBalancedBlock(stripTwlComments(sourceText), "request");
  if (!reqBody) return [];

  const required = extractRequiredKeysFromRequestBody(reqBody);
  const requiredSet = new Set(required);
  const types = extractTypesFromRequestBody(reqBody);
  const defaultsSet = extractDefaultKeysFromRequestBody(reqBody);
  const keys = Array.from(new Set([...required, ...types.keys(), ...defaultsSet]));
  return keys.map((key) => ({
    key,
    typeLabel: types.get(key) ?? "string",
    required: requiredSet.has(key),
    hasDefault: defaultsSet.has(key),
  }));
}

function collectCompletedCompletionTokens(rawAfterName: string): {
  completed: string[];
  tokenStart: number;
  inOpenQuote: boolean;
} {
  let quote: '"' | "'" | null = null;
  let tokenStart = -1;
  const completed: string[] = [];

  for (let i = 0; i < rawAfterName.length; i += 1) {
    const ch = rawAfterName[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < rawAfterName.length) i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (tokenStart === -1) tokenStart = i;
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (tokenStart !== -1) {
        completed.push(rawAfterName.slice(tokenStart, i));
        tokenStart = -1;
      }
    } else if (tokenStart === -1) {
      tokenStart = i;
    }
  }
  return { completed, tokenStart, inOpenQuote: quote !== null };
}

export function parseRunCompletionTail(
  rawAfterName: string,
): { usedKeys: Set<string>; prefixBeforePartial: string; partial: string; inValue: boolean } {
  const { completed, tokenStart, inOpenQuote } = collectCompletedCompletionTokens(rawAfterName);
  const usedKeys = new Set<string>();
  for (const rawTok of completed) {
    const parsed = tokenizeWorkflowRunArgs(rawTok)[0];
    if (!parsed || parsed.keyQuoted) continue;
    const eq = parsed.value.indexOf("=");
    if (eq > 0) usedKeys.add(parsed.value.slice(0, eq).trim());
  }

  if (tokenStart === -1) {
    return { usedKeys, prefixBeforePartial: rawAfterName, partial: "", inValue: false };
  }
  const partial = rawAfterName.slice(tokenStart);
  return {
    usedKeys,
    prefixBeforePartial: rawAfterName.slice(0, tokenStart),
    partial,
    inValue: inOpenQuote || partial.includes("="),
  };
}
