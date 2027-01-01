/**
 * Deterministic, schema-driven tool-call self-healing for `message_end`.
 * Fixes common recoverable model quirks (namespaced tool names, aliased keys,
 * stringified scalars/JSON, enum casing, optional nulls, bash timeout_ms) strictly
 * within currently active tools before Pi validates and executes tool calls.
 */

export interface ActiveToolSchemaInfo {
  readonly name: string;
  readonly parameters?: unknown;
}

interface JsonSchemaLike {
  type?: string | readonly string[];
  properties?: Record<string, JsonSchemaLike>;
  required?: readonly string[];
  enum?: readonly unknown[];
  anyOf?: readonly JsonSchemaLike[];
  oneOf?: readonly JsonSchemaLike[];
  items?: JsonSchemaLike;
}

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TOOL_NAME_ALIASES: Record<string, readonly string[]> = {
  readfile: ["read"],
  fileread: ["read"],
  viewfile: ["read"],
  openfile: ["read"],
  writefile: ["write"],
  filewrite: ["write"],
  createfile: ["write"],
  editfile: ["edit"],
  fileedit: ["edit"],
  patchfile: ["edit"],
  replaceinfile: ["edit"],
  runcommand: ["bash"],
  runshell: ["bash"],
  shell: ["bash"],
  exec: ["bash"],
  terminal: ["bash"],
  searchfiles: ["grep"],
  ripgrep: ["grep"],
  rg: ["grep"],
  listfiles: ["ls"],
  listdir: ["ls"],
  findfiles: ["find"],
  glob: ["find"],
  websearch: ["web_search"],
  webfetch: ["web_fetch"],
};

const ARG_KEY_ALIASES: Record<string, readonly string[]> = {
  filepath: ["path"],
  filename: ["path"],
  file: ["path"],
  targetfile: ["path"],
  targetpath: ["path"],
  cmd: ["command"],
  shellcommand: ["command"],
  script: ["command"],
  oldstring: ["oldText", "old_string"],
  oldtext: ["oldText"],
  searchtext: ["oldText"],
  newstring: ["newText", "new_string"],
  newtext: ["newText"],
  replacement: ["newText"],
  replace: ["newText"],
  filecontent: ["content"],
  text: ["content"],
  body: ["content"],
  searchquery: ["query", "pattern"],
  regex: ["pattern"],
  globpattern: ["pattern"],
  dir: ["path"],
  directory: ["path"],
  workdir: ["cwd"],
  workingdirectory: ["cwd"],
  startline: ["offset"],
  maxlines: ["limit"],
  maxresults: ["limit"],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeKey(key: string): boolean {
  return !FORBIDDEN_PROTO_KEYS.has(key);
}

function normalizeIdentifier(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function stripToolNamespace(rawName: string): string {
  const trimmed = rawName.trim();
  const colonIdx = trimmed.lastIndexOf(":");
  const dotIdx = trimmed.lastIndexOf(".");
  const slashIdx = trimmed.lastIndexOf("/");
  const sep = Math.max(colonIdx, dotIdx, slashIdx);
  if (sep < 0 || sep === trimmed.length - 1) return trimmed;
  return trimmed.slice(sep + 1);
}

/**
 * Resolves a model-emitted tool name strictly against currently active tools.
 * Never activates inactive/hidden tools or guesses ambiguously.
 */
export function resolveActiveToolName(
  rawName: string,
  activeToolNames: ReadonlySet<string>,
): string | undefined {
  if (!rawName || activeToolNames.has(rawName)) return undefined;
  const trimmed = rawName.trim();
  if (activeToolNames.has(trimmed)) return trimmed;

  const stripped = stripToolNamespace(trimmed);
  if (activeToolNames.has(stripped)) return stripped;

  const normMap = new Map<string, string[]>();
  for (const name of activeToolNames) {
    const norm = normalizeIdentifier(name);
    const list = normMap.get(norm);
    if (list) list.push(name);
    else normMap.set(norm, [name]);
  }

  for (const candidate of [stripped, trimmed]) {
    const norm = normalizeIdentifier(candidate);
    const direct = normMap.get(norm);
    if (direct && direct.length === 1) return direct[0];

    const aliasTargets = Object.hasOwn(TOOL_NAME_ALIASES, norm) ? TOOL_NAME_ALIASES[norm] : undefined;
    if (aliasTargets) {
      const matching = aliasTargets.filter((t) => activeToolNames.has(t));
      if (matching.length === 1) return matching[0];
    }
  }
  return undefined;
}

function getSchemaTypes(schema: JsonSchemaLike | undefined): ReadonlySet<string> {
  const types = new Set<string>();
  if (!schema) return types;
  if (typeof schema.type === "string") types.add(schema.type);
  else if (Array.isArray(schema.type)) {
    for (const t of schema.type) if (typeof t === "string") types.add(t);
  }
  for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) {
    for (const t of getSchemaTypes(branch)) types.add(t);
  }
  return types;
}

function collectSchemaEnums(schema: JsonSchemaLike | undefined): unknown[] {
  if (!schema) return [];
  const out: unknown[] = [];
  if (Array.isArray(schema.enum)) out.push(...schema.enum);
  for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) {
    out.push(...collectSchemaEnums(branch));
  }
  return out;
}

function coerceEnumCase(value: unknown, schema: JsonSchemaLike): { changed: boolean; value: unknown } {
  if (typeof value !== "string") return { changed: false, value };
  const enums = collectSchemaEnums(schema).filter((v): v is string => typeof v === "string");
  if (enums.length === 0 || enums.includes(value)) return { changed: false, value };
  const lower = value.trim().toLowerCase();
  const matches = enums.filter((e) => e.toLowerCase() === lower);
  if (matches.length === 1) return { changed: true, value: matches[0] };
  return { changed: false, value };
}

function tryCoerceNumericString(trimmed: string, types: ReadonlySet<string>): number | undefined {
  if (!types.has("number") && !types.has("integer")) return undefined;
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  if (types.has("integer") && !types.has("number") && !Number.isInteger(parsed)) return undefined;
  return parsed;
}

function tryCoerceBooleanString(trimmed: string, types: ReadonlySet<string>): boolean | undefined {
  if (!types.has("boolean")) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "true") return true;
  return lower === "false" ? false : undefined;
}

function tryCoerceJsonContainer(trimmed: string, types: ReadonlySet<string>): unknown {
  const wantsObj = types.has("object") && trimmed.startsWith("{");
  const wantsArr = types.has("array") && trimmed.startsWith("[");
  if (!wantsObj && !wantsArr) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if ((wantsObj && isPlainObject(parsed)) || (wantsArr && Array.isArray(parsed))) return parsed;
  } catch (err) {
    void err;
  }
  return undefined;
}

function coerceScalarOrContainer(value: unknown, schema: JsonSchemaLike): { changed: boolean; value: unknown } {
  if (typeof value !== "string") return { changed: false, value };
  const types = getSchemaTypes(schema);
  if (!types.has("string")) {
    const trimmed = value.trim();
    const num = tryCoerceNumericString(trimmed, types);
    if (num !== undefined) return { changed: true, value: num };
    const bool = tryCoerceBooleanString(trimmed, types);
    if (bool !== undefined) return { changed: true, value: bool };
    const container = tryCoerceJsonContainer(trimmed, types);
    if (container !== undefined) return { changed: true, value: container };
  }
  return coerceEnumCase(value, schema);
}

function parsePositiveNumberLike(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  return NaN;
}

const DEFAULT_MAX_BASH_TIMEOUT_SEC = 600;

function healBashTimeoutUnits(
  toolName: string,
  next: Record<string, unknown>,
  maxBashTimeoutSec = DEFAULT_MAX_BASH_TIMEOUT_SEC,
): boolean {
  if (toolName !== "bash" && toolName !== "powershell") return false;
  let changed = false;
  let convertedFromMsKey = false;
  for (const msKey of ["timeout_ms", "timeoutMs"] as const) {
    if (!Object.hasOwn(next, msKey)) continue;
    const parsed = parsePositiveNumberLike(next[msKey]);
    if (next.timeout === undefined && Number.isFinite(parsed) && parsed > 0) {
      next.timeout = Math.max(1, Math.ceil(parsed / 1000));
      convertedFromMsKey = true;
    }
    delete next[msKey];
    changed = true;
  }
  if (convertedFromMsKey) return changed;
  const numericTimeout = parsePositiveNumberLike(next.timeout);
  const looksLikeMs =
    Number.isFinite(numericTimeout) &&
    numericTimeout > maxBashTimeoutSec &&
    numericTimeout >= 10_000 &&
    (numericTimeout % 1_000 === 0 || numericTimeout >= 30_000);
  if (looksLikeMs) {
    next.timeout = Math.max(1, Math.ceil(numericTimeout / 1000));
    changed = true;
  }
  return changed;
}

function resolveTargetPropertyKey(
  rawKey: string,
  props: Record<string, JsonSchemaLike>,
  normPropMap: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  const norm = normalizeIdentifier(rawKey);
  const direct = normPropMap.get(norm);
  if (direct && direct.length === 1) return direct[0];
  const aliases = Object.hasOwn(ARG_KEY_ALIASES, norm) ? ARG_KEY_ALIASES[norm] : undefined;
  if (!aliases) return undefined;
  const matches = aliases.filter((target) => Object.hasOwn(props, target));
  return matches.length === 1 ? matches[0] : undefined;
}

function buildNormalizedPropMap(props: Record<string, JsonSchemaLike>): Map<string, string[]> {
  const normPropMap = new Map<string, string[]>();
  for (const propKey of Object.keys(props)) {
    if (!isSafeKey(propKey)) continue;
    const norm = normalizeIdentifier(propKey);
    const list = normPropMap.get(norm);
    if (list) list.push(propKey);
    else normPropMap.set(norm, [propKey]);
  }
  return normPropMap;
}

function renameAliasedKeys(
  next: Record<string, unknown>,
  props: Record<string, JsonSchemaLike>,
  normPropMap: ReadonlyMap<string, readonly string[]>,
): boolean {
  let changed = false;
  for (const key of Object.keys(next)) {
    if (!isSafeKey(key) || Object.hasOwn(props, key)) continue;
    const target = resolveTargetPropertyKey(key, props, normPropMap);
    if (target && isSafeKey(target) && !Object.hasOwn(next, target)) {
      next[target] = next[key];
      delete next[key];
      changed = true;
    }
  }
  return changed;
}

function coercePropertyValues(
  next: Record<string, unknown>,
  props: Record<string, JsonSchemaLike>,
  required: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (const key of Object.keys(next)) {
    if (!isSafeKey(key) || !Object.hasOwn(props, key)) continue;
    const propSchema = props[key];
    if (!propSchema) continue;
    const val = next[key];
    if (val === null) {
      if (!required.has(key) && !getSchemaTypes(propSchema).has("null")) {
        delete next[key];
        changed = true;
      }
      continue;
    }
    const coerced = coerceScalarOrContainer(val, propSchema);
    if (coerced.changed) {
      next[key] = coerced.value;
      changed = true;
    }
  }
  return changed;
}

/**
 * Deterministically heals recoverable argument mismatches against a tool's JSON schema.
 * Returns `{ changed: false, args }` when no safe repair applies.
 */
export function healToolArguments(
  toolName: string,
  rawArgs: unknown,
  rawSchema: unknown,
  maxBashTimeoutSec?: number,
): { changed: boolean; args: unknown } {
  if (!isPlainObject(rawArgs)) return { changed: false, args: rawArgs };
  const schema = isPlainObject(rawSchema) ? (rawSchema as unknown as JsonSchemaLike) : undefined;
  const props = schema && isPlainObject(schema.properties) ? schema.properties : undefined;
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);

  const next: Record<string, unknown> = { ...rawArgs };
  let changed = healBashTimeoutUnits(toolName, next, maxBashTimeoutSec);
  if (!props) return changed ? { changed: true, args: next } : { changed: false, args: rawArgs };

  const normPropMap = buildNormalizedPropMap(props);
  if (renameAliasedKeys(next, props, normPropMap)) changed = true;
  if (coercePropertyValues(next, props, required)) changed = true;
  return changed ? { changed: true, args: next } : { changed: false, args: rawArgs };
}

function healToolCallBlock(
  block: unknown,
  activeNames: ReadonlySet<string>,
  schemaByName: ReadonlyMap<string, unknown>,
  maxBashTimeoutSec?: number,
): { changed: boolean; block: unknown } {
  if (!isPlainObject(block) || block.type !== "toolCall" || typeof block.name !== "string") {
    return { changed: false, block };
  }
  const resolvedName = resolveActiveToolName(block.name, activeNames);
  const effectiveName = resolvedName ?? block.name;
  if (!activeNames.has(effectiveName)) return { changed: false, block };

  const healedArgs = healToolArguments(effectiveName, block.arguments, schemaByName.get(effectiveName), maxBashTimeoutSec);
  if (!resolvedName && !healedArgs.changed) return { changed: false, block };
  return {
    changed: true,
    block: {
      ...block,
      ...(resolvedName ? { name: resolvedName } : {}),
      ...(healedArgs.changed ? { arguments: healedArgs.args } : {}),
    },
  };
}

/**
 * Copy-on-write healing for finalized assistant messages in `message_end`.
 * Skips `stopReason === "length"` so Pi's truncated-tool-call rejection stays intact.
 */
export function healAssistantToolCallsMessage<TMessage extends Record<string, unknown>>(
  message: TMessage,
  activeTools: readonly ActiveToolSchemaInfo[],
  options?: { readonly maxBashTimeoutSec?: number },
): TMessage | undefined {
  if (message.role !== "assistant" || message.stopReason === "length" || !Array.isArray(message.content)) {
    return undefined;
  }
  if (activeTools.length === 0) return undefined;

  const activeNames = new Set<string>();
  const schemaByName = new Map<string, unknown>();
  for (const tool of activeTools) {
    activeNames.add(tool.name);
    schemaByName.set(tool.name, tool.parameters);
  }

  let changed = false;
  const nextContent = message.content.map((block: unknown) => {
    const res = healToolCallBlock(block, activeNames, schemaByName, options?.maxBashTimeoutSec);
    if (res.changed) changed = true;
    return res.block;
  });
  return changed ? { ...message, content: nextContent } : undefined;
}
