export interface CompiledTwlRequestSpec {
  readonly required?: readonly string[];
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly types?: Readonly<Record<string, unknown>>;
}

type ParamCoercer = (key: string, raw: unknown) => { ok: true; value: unknown } | { ok: false; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function coerceListParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        out.push(item);
      } else if (typeof item === "number" && Number.isFinite(item)) {
        out.push(String(item));
      } else if (typeof item === "boolean") {
        out.push(String(item));
      } else {
        return { ok: false, error: `Parameter "${key}" array elements must be strings, numbers, or booleans.` };
      }
    }
    return { ok: true, value: out };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `Parameter "${key}" expects list, got ${typeof raw}.` };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return coerceListParam(key, parsed);
    } catch {
      return { ok: false, error: `Parameter "${key}" contains invalid JSON array.` };
    }
  }
  return { ok: true, value: trimmed ? trimmed.split(",").map((s) => s.trim()).filter(Boolean) : [] };
}

function coerceBoolParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "true" || trimmed === "1") return { ok: true, value: true };
    if (trimmed === "false" || trimmed === "0") return { ok: true, value: false };
    return { ok: false, error: `Parameter "${key}" expects bool (true/false), got "${raw}".` };
  }
  return { ok: false, error: `Parameter "${key}" expects bool (true/false), got ${typeof raw}.` };
}

function coerceIntParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw)
      ? { ok: true, value: raw }
      : { ok: false, error: `Parameter "${key}" expects safe int, got ${String(raw)}.` };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      return { ok: false, error: `Parameter "${key}" expects int, got "${raw}".` };
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed)
      ? { ok: true, value: parsed }
      : { ok: false, error: `Parameter "${key}" exceeds safe integer range: "${raw}".` };
  }
  return { ok: false, error: `Parameter "${key}" expects int, got ${typeof raw}.` };
}

function coerceFloatParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "number") {
    return Number.isFinite(raw)
      ? { ok: true, value: raw }
      : { ok: false, error: `Parameter "${key}" expects float, got ${String(raw)}.` };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const num = Number(trimmed);
    return trimmed && Number.isFinite(num)
      ? { ok: true, value: num }
      : { ok: false, error: `Parameter "${key}" expects float, got "${raw}".` };
  }
  return { ok: false, error: `Parameter "${key}" expects float, got ${typeof raw}.` };
}

const PARAM_COERCERS: Readonly<Record<string, ParamCoercer>> = {
  bool: coerceBoolParam,
  int: coerceIntParam,
  float: coerceFloatParam,
  list: coerceListParam,
  "list<path>": coerceListParam,
};

export function extractTwlEnumValues(rawType: unknown): string[] | undefined {
  if (isRecord(rawType) && rawType.kind === "enum" && Array.isArray(rawType.values)) {
    const values = rawType.values.map((v) => String(v));
    return values.length > 0 ? values : undefined;
  }
  if (typeof rawType === "string") {
    const match = /^enum\((.+)\)$/.exec(rawType.trim());
    if (match && match[1]) {
      const values = match[1].split("|").map((s) => s.trim()).filter(Boolean);
      return values.length > 0 ? values : undefined;
    }
  }
  return undefined;
}

export function formatTwlTypeSpec(raw: unknown): string {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (!isRecord(raw) || typeof raw.kind !== "string") return "string";
  if (raw.kind === "list_path") return "list<path>";
  if (raw.kind === "list") {
    const item = raw.item ?? raw.element;
    return item ? `list<${formatTwlTypeSpec(item)}>` : "list";
  }
  if (raw.kind === "enum" && Array.isArray(raw.values)) {
    return `enum(${raw.values.map((v) => String(v)).join("|")})`;
  }
  return raw.kind;
}

export function coerceSingleTwlParam(
  key: string,
  raw: unknown,
  rawType: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: false, error: `Parameter "${key}" must not be null or undefined.` };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ok: false, error: `Parameter "${key}" cannot be an object.` };
  }
  const enumValues = extractTwlEnumValues(rawType);
  if (enumValues) {
    if (typeof raw !== "string") {
      return { ok: false, error: `Parameter "${key}" expects one of (${enumValues.join("|")}), got ${typeof raw}.` };
    }
    const trimmed = raw.trim();
    return enumValues.includes(trimmed)
      ? { ok: true, value: trimmed }
      : { ok: false, error: `Parameter "${key}" expects one of (${enumValues.join("|")}), got "${raw}".` };
  }
  const typeName = formatTwlTypeSpec(rawType);
  const coercer = PARAM_COERCERS[typeName] ?? (typeName.startsWith("list<") ? PARAM_COERCERS.list : undefined);
  if (coercer) return coercer(key, raw);
  if (typeof raw === "string") return { ok: true, value: raw };
  return {
    ok: false,
    error: `Parameter "${key}" expects ${typeName}, got ${Array.isArray(raw) ? "array" : typeof raw}.`,
  };
}

export function coerceTwlRequestParams(
  rawParams: Readonly<Record<string, unknown>>,
  requestSpec?: CompiledTwlRequestSpec,
): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  const types = requestSpec?.types ?? {};
  const defaults = requestSpec?.defaults ?? {};
  const out: Record<string, unknown> = { ...defaults };

  for (const [key, rawVal] of Object.entries(rawParams)) {
    const coerced = coerceSingleTwlParam(key, rawVal, types[key]);
    if (!coerced.ok) return coerced;
    out[key] = coerced.value;
  }

  const missing = (requestSpec?.required ?? []).filter((reqKey) => out[reqKey] === undefined || out[reqKey] === "");
  if (missing.length > 0) {
    return { ok: false, error: `Missing required workflow request parameter(s): ${missing.join(", ")}` };
  }
  return { ok: true, params: out };
}
