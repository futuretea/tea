import { existsSync, readFileSync } from "node:fs";
import type {
  VoiceConfig,
  VoicePolishStyle,
  VoiceShortcutsConfig,
  VoiceSttConfig,
  VoiceSttPreset,
} from "../../config-schema.js";
import { sanitizePersistedBaseUrl } from "../../config/model-catalog-store.js";
import { resolveLocalConfigPath, resolveSharedConfigPath } from "../../config/paths/tea-paths.js";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { hasUnsafeTerminalChars, sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";

export const VOICE_CONFIG_ERROR_PREFIX = "[voice] ";
export const DEFAULT_VOICE_STT_TIMEOUT_MS = 30_000;
export const MIN_VOICE_STT_TIMEOUT_MS = 3_000;
export const MAX_VOICE_STT_TIMEOUT_MS = 60_000;
export const DEFAULT_VOICE_MAX_RECORD_SECONDS = 120;
export const MIN_VOICE_MAX_RECORD_SECONDS = 5;
export const MAX_VOICE_MAX_RECORD_SECONDS = 300;
export const MAX_VOICE_DICTIONARY_ENTRIES = 100;
export const MAX_VOICE_DICTIONARY_TERM_CHARS = 64;

export const DEFAULT_VOICE_SHORTCUTS: Readonly<{
  readonly record: readonly string[];
  readonly polish: readonly string[];
  readonly toggleRaw: readonly string[];
}> = {
  record: ["ctrl+;", "f4", "alt+m"],
  polish: ["ctrl+.", "f3", "alt+l"],
  toggleRaw: ["ctrl+,", "f2", "alt+r"],
};

const VALID_POLISH_STYLES = new Set<VoicePolishStyle>(["light", "struct"]);
const VALID_STT_PRESETS = new Set<VoiceSttPreset>(["deepseek", "openai", "groq", "siliconflow", "local"]);
const SAFE_UPPER_ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{1,63}$/;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const SAFE_LANG_CODE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
const SAFE_KEY_ID_RE = /^[a-z0-9+_.,;\\/`-]+$/i;

export function isValidVoiceApiKeyEnvName(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_UPPER_ENV_VAR_RE.test(trimmed)) return false;
  return redactHighConfidenceSecrets(trimmed).matchedRuleIds.length === 0;
}

export interface VoiceSttConfigPatch {
  readonly preset?: VoiceSttPreset | null;
  readonly baseUrl?: string | null;
  readonly apiKeyEnv?: string | null;
  readonly model?: string | null;
  readonly language?: string | null;
  readonly timeoutMs?: number;
}

export interface VoiceConfigPatch {
  readonly enabled?: boolean;
  readonly polishModel?: string | null;
  readonly polishStyle?: VoicePolishStyle;
  readonly autoPolish?: boolean;
  readonly holdToTalk?: boolean;
  readonly maxRecordSeconds?: number;
  readonly pauseFmOnRecord?: boolean;
  readonly dictionary?: readonly string[] | null;
  readonly shortcuts?: {
    readonly record?: readonly string[] | null;
    readonly polish?: readonly string[] | null;
    readonly toggleRaw?: readonly string[] | null;
  } | null;
  readonly stt?: VoiceSttConfigPatch | null;
}

export type PersistVoiceConfigResult =
  | { readonly ok: true; readonly configPath: string }
  | { readonly ok: false; readonly configPath: string; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pushVoiceError(warnings: string[], errors: string[], detail: string): void {
  const msg = `${VOICE_CONFIG_ERROR_PREFIX}${detail}`;
  warnings.push(msg);
  errors.push(msg);
}

export function createDefaultVoiceConfig(): VoiceConfig {
  return {
    enabled: true,
    polishStyle: "light",
    autoPolish: true,
    holdToTalk: true,
    maxRecordSeconds: DEFAULT_VOICE_MAX_RECORD_SECONDS,
    pauseFmOnRecord: true,
    dictionary: [],
    stt: {
      timeoutMs: DEFAULT_VOICE_STT_TIMEOUT_MS,
    },
  };
}

export function extractVoiceConfigErrors(errors: readonly string[]): string[] {
  return errors.filter((e) => e.startsWith(VOICE_CONFIG_ERROR_PREFIX));
}

export function isValidVoicePolishStyle(value: unknown): value is VoicePolishStyle {
  return typeof value === "string" && VALID_POLISH_STYLES.has(value as VoicePolishStyle);
}

export function isValidVoiceSttPreset(value: unknown): value is VoiceSttPreset {
  return typeof value === "string" && VALID_STT_PRESETS.has(value as VoiceSttPreset);
}

export function isLoopbackHostname(hostname: string): boolean {
  const norm = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (norm === "localhost" || norm === "::1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(norm)) {
    const octets = norm.split(".").map(Number);
    return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  }
  return false;
}

export function normalizeVoiceSttBaseUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "voice.stt.baseUrl must be a non-empty URL." };
  }
  const trimmed = raw.trim();
  if (hasUnsafeTerminalChars(trimmed)) {
    return { ok: false, error: "voice.stt.baseUrl must not contain control characters." };
  }
  const sanitized = sanitizePersistedBaseUrl(trimmed);
  if (!sanitized) {
    return { ok: false, error: "voice.stt.baseUrl must be a valid http(s) URL without embedded credentials." };
  }
  const parsed = new URL(sanitized);
  if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    return { ok: false, error: "voice.stt.baseUrl must use https:// for non-loopback hosts." };
  }
  return { ok: true, url: sanitized };
}

export function normalizeVoiceDictionary(raw: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = sanitizeTerminalInlineText(item).slice(0, MAX_VOICE_DICTIONARY_TERM_CHARS).trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_VOICE_DICTIONARY_ENTRIES) break;
  }
  return out;
}

function normalizeShortcutList(
  raw: unknown,
  field: string,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const items = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
  if (!items) {
    pushVoiceError(warnings, errors, `Invalid voice.shortcuts.${field} in ${layer} layer (expected string array).`);
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") {
      pushVoiceError(warnings, errors, `Invalid key in voice.shortcuts.${field} (${layer} layer).`);
      continue;
    }
    const norm = item.trim().toLowerCase();
    if (!norm || !SAFE_KEY_ID_RE.test(norm) || hasUnsafeTerminalChars(norm)) {
      pushVoiceError(warnings, errors, `Invalid key identifier in voice.shortcuts.${field} (${layer} layer).`);
      continue;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function mergeVoiceShortcuts(
  target: VoiceConfig,
  rawShortcuts: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (rawShortcuts === undefined) return;
  if (rawShortcuts === null) {
    delete target.shortcuts;
    return;
  }
  if (!isRecord(rawShortcuts)) {
    pushVoiceError(warnings, errors, `Invalid voice.shortcuts in ${layer} layer (expected object).`);
    return;
  }
  const next: VoiceShortcutsConfig = { ...(target.shortcuts ?? {}) };
  for (const field of ["record", "polish", "toggleRaw"] as const) {
    const parsed = normalizeShortcutList(rawShortcuts[field], field, layer, warnings, errors);
    if (parsed === null) delete next[field];
    else if (parsed !== undefined) next[field] = parsed;
  }
  if (Object.keys(next).length === 0) delete target.shortcuts;
  else target.shortcuts = next;
}

function mergeVoiceApiKeyEnvField(
  stt: VoiceSttConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (raw === null || raw === "") { delete stt.apiKeyEnv; return; }
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed && isValidVoiceApiKeyEnvName(trimmed)) {
    stt.apiKeyEnv = trimmed;
    return;
  }
  pushVoiceError(
    warnings,
    errors,
    `Invalid voice.stt.apiKeyEnv in ${layer} layer: must be an uppercase environment variable name (e.g. OPENAI_API_KEY), never a literal key.`,
  );
}

function mergeVoiceSttModelField(
  stt: VoiceSttConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (raw === null || raw === "") { delete stt.model; return; }
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed && SAFE_MODEL_ID_RE.test(trimmed) && !hasUnsafeTerminalChars(trimmed)) stt.model = trimmed;
  else pushVoiceError(warnings, errors, `Invalid voice.stt.model in ${layer} layer.`);
}

function mergeVoiceSttLanguageField(
  stt: VoiceSttConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (raw === null || raw === "" || raw === "auto") { delete stt.language; return; }
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed && SAFE_LANG_CODE_RE.test(trimmed)) stt.language = trimmed;
  else pushVoiceError(warnings, errors, `Invalid voice.stt.language in ${layer} layer (expected ISO code like "zh" or "en", or "auto").`);
}

function mergeVoiceSttPresetAndUrl(
  stt: VoiceSttConfig,
  rawStt: Record<string, unknown>,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (rawStt.preset === null || rawStt.preset === "") {
    delete stt.preset;
  } else if (rawStt.preset !== undefined) {
    if (isValidVoiceSttPreset(rawStt.preset)) stt.preset = rawStt.preset;
    else pushVoiceError(warnings, errors, `Invalid voice.stt.preset in ${layer} layer (expected deepseek, openai, groq, siliconflow, or local).`);
  }
  if (rawStt.baseUrl === null || rawStt.baseUrl === "") {
    delete stt.baseUrl;
  } else if (rawStt.baseUrl !== undefined) {
    const norm = normalizeVoiceSttBaseUrl(rawStt.baseUrl);
    if (norm.ok) stt.baseUrl = norm.url;
    else pushVoiceError(warnings, errors, `${norm.error} (${layer} layer)`);
  }
}

function mergeClampedPositiveInt(args: {
  readonly raw: unknown;
  readonly min: number;
  readonly max: number;
  readonly field: string;
  readonly layer: "shared" | "local";
  readonly warnings: string[];
  readonly errors: string[];
}): number | undefined {
  if (args.raw === undefined) return undefined;
  if (typeof args.raw === "number" && Number.isFinite(args.raw) && args.raw > 0) {
    return Math.max(args.min, Math.min(args.max, Math.floor(args.raw)));
  }
  pushVoiceError(args.warnings, args.errors, `Invalid ${args.field} in ${args.layer} layer (expected positive number).`);
  return undefined;
}

function mergeVoiceSttConfig(
  stt: VoiceSttConfig,
  rawStt: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (rawStt === undefined) return;
  if (rawStt === null) {
    delete stt.preset;
    delete stt.baseUrl;
    delete stt.apiKeyEnv;
    delete stt.model;
    delete stt.language;
    stt.timeoutMs = DEFAULT_VOICE_STT_TIMEOUT_MS;
    return;
  }
  if (!isRecord(rawStt)) {
    pushVoiceError(warnings, errors, `Invalid voice.stt in ${layer} layer (expected object).`);
    return;
  }
  mergeVoiceSttPresetAndUrl(stt, rawStt, layer, warnings, errors);
  mergeVoiceApiKeyEnvField(stt, rawStt.apiKeyEnv, layer, warnings, errors);
  mergeVoiceSttModelField(stt, rawStt.model, layer, warnings, errors);
  mergeVoiceSttLanguageField(stt, rawStt.language, layer, warnings, errors);
  const timeout = mergeClampedPositiveInt({
    raw: rawStt.timeoutMs, min: MIN_VOICE_STT_TIMEOUT_MS, max: MAX_VOICE_STT_TIMEOUT_MS,
    field: "voice.stt.timeoutMs", layer, warnings, errors,
  });
  if (timeout !== undefined) stt.timeoutMs = timeout;
}

function mergeVoiceBoolFlag(
  target: VoiceConfig,
  key: "enabled" | "autoPolish" | "holdToTalk" | "pauseFmOnRecord",
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (typeof raw === "boolean") target[key] = raw;
  else pushVoiceError(warnings, errors, `Invalid voice.${key} in ${layer} layer (expected boolean).`);
}

function mergeVoicePolishFields(
  target: VoiceConfig,
  raw: Record<string, unknown>,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw.polishModel === null || raw.polishModel === "") {
    delete target.polishModel;
  } else if (raw.polishModel !== undefined) {
    const trimmed = typeof raw.polishModel === "string" ? raw.polishModel.trim() : "";
    if (trimmed && !hasUnsafeTerminalChars(trimmed)) target.polishModel = trimmed;
    else pushVoiceError(warnings, errors, `Invalid voice.polishModel in ${layer} layer.`);
  }
  if (raw.polishStyle !== undefined) {
    if (isValidVoicePolishStyle(raw.polishStyle)) target.polishStyle = raw.polishStyle;
    else pushVoiceError(warnings, errors, `Invalid voice.polishStyle in ${layer} layer (expected "light" or "struct").`);
  }
}

function mergeVoiceDictionaryField(
  target: VoiceConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (raw === null) target.dictionary = [];
  else if (Array.isArray(raw)) target.dictionary = normalizeVoiceDictionary(raw);
  else pushVoiceError(warnings, errors, `Invalid voice.dictionary in ${layer} layer (expected string array).`);
}

export function mergeVoiceConfig(
  target: VoiceConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    pushVoiceError(warnings, errors, `Invalid voice section in ${layer} layer (expected object).`);
    return;
  }
  mergeVoiceBoolFlag(target, "enabled", raw.enabled, layer, warnings, errors);
  mergeVoiceBoolFlag(target, "autoPolish", raw.autoPolish, layer, warnings, errors);
  mergeVoiceBoolFlag(target, "holdToTalk", raw.holdToTalk, layer, warnings, errors);
  mergeVoiceBoolFlag(target, "pauseFmOnRecord", raw.pauseFmOnRecord, layer, warnings, errors);
  mergeVoicePolishFields(target, raw, layer, warnings, errors);
  const maxSec = mergeClampedPositiveInt({
    raw: raw.maxRecordSeconds, min: MIN_VOICE_MAX_RECORD_SECONDS, max: MAX_VOICE_MAX_RECORD_SECONDS,
    field: "voice.maxRecordSeconds", layer, warnings, errors,
  });
  if (maxSec !== undefined) target.maxRecordSeconds = maxSec;
  mergeVoiceDictionaryField(target, raw.dictionary, layer, warnings, errors);
  mergeVoiceShortcuts(target, raw.shortcuts, layer, warnings, errors);
  mergeVoiceSttConfig(target.stt, raw.stt, layer, warnings, errors);
}

export function resolveEffectiveVoiceShortcuts(config: VoiceConfig): {
  readonly record: readonly string[];
  readonly polish: readonly string[];
  readonly toggleRaw: readonly string[];
} {
  return {
    record: config.shortcuts?.record ?? DEFAULT_VOICE_SHORTCUTS.record,
    polish: config.shortcuts?.polish ?? DEFAULT_VOICE_SHORTCUTS.polish,
    toggleRaw: config.shortcuts?.toggleRaw ?? DEFAULT_VOICE_SHORTCUTS.toggleRaw,
  };
}

function readOptionalLayerVoice(filePath: string): unknown {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed.voice : undefined;
  } catch {
    return undefined;
  }
}

export function resolveGlobalVoiceConfigSync(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): VoiceConfig {
  const effective = createDefaultVoiceConfig();
  const warnings: string[] = [];
  const errors: string[] = [];
  mergeVoiceConfig(effective, readOptionalLayerVoice(resolveSharedConfigPath(teaHome, env)), "shared", warnings, errors);
  mergeVoiceConfig(effective, readOptionalLayerVoice(resolveLocalConfigPath(teaHome)), "local", warnings, errors);
  return effective;
}

function applyPatchField(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) return;
  obj[key] = value;
}

function applyVoiceSttPatch(existing: Record<string, unknown>, patch: VoiceSttConfigPatch | null): void {
  if (patch === null) {
    existing.stt = null;
    return;
  }
  const stt = isRecord(existing.stt) ? { ...existing.stt } : {};
  applyPatchField(stt, "preset", patch.preset);
  applyPatchField(stt, "baseUrl", patch.baseUrl);
  applyPatchField(stt, "apiKeyEnv", patch.apiKeyEnv);
  applyPatchField(stt, "model", patch.model);
  applyPatchField(stt, "language", patch.language);
  if (patch.timeoutMs !== undefined) {
    stt.timeoutMs = Math.max(MIN_VOICE_STT_TIMEOUT_MS, Math.min(MAX_VOICE_STT_TIMEOUT_MS, Math.floor(patch.timeoutMs)));
  }
  existing.stt = stt;
}

function applyVoicePatch(root: Record<string, unknown>, patch: VoiceConfigPatch): void {
  const existing = isRecord(root.voice) ? { ...root.voice } : {};
  applyPatchField(existing, "enabled", patch.enabled);
  applyPatchField(existing, "polishModel", patch.polishModel);
  applyPatchField(existing, "polishStyle", patch.polishStyle);
  applyPatchField(existing, "autoPolish", patch.autoPolish);
  applyPatchField(existing, "holdToTalk", patch.holdToTalk);
  applyPatchField(existing, "pauseFmOnRecord", patch.pauseFmOnRecord);
  if (patch.maxRecordSeconds !== undefined) {
    existing.maxRecordSeconds = Math.max(
      MIN_VOICE_MAX_RECORD_SECONDS,
      Math.min(MAX_VOICE_MAX_RECORD_SECONDS, Math.floor(patch.maxRecordSeconds)),
    );
  }
  if (patch.dictionary !== undefined) {
    existing.dictionary = patch.dictionary === null ? null : normalizeVoiceDictionary(patch.dictionary);
  }
  if (patch.shortcuts !== undefined) {
    if (patch.shortcuts === null) {
      existing.shortcuts = null;
    } else {
      const sc = isRecord(existing.shortcuts) ? { ...existing.shortcuts } : {};
      applyPatchField(sc, "record", patch.shortcuts.record);
      applyPatchField(sc, "polish", patch.shortcuts.polish);
      applyPatchField(sc, "toggleRaw", patch.shortcuts.toggleRaw);
      existing.shortcuts = sc;
    }
  }
  if (patch.stt !== undefined) applyVoiceSttPatch(existing, patch.stt);
  if (Object.keys(existing).length === 0) delete root.voice;
  else root.voice = existing;
}

export async function persistVoiceConfig(
  configPath: string,
  patch: VoiceConfigPatch,
): Promise<PersistVoiceConfigResult> {
  const res = await updateJsonObjectFileLocked({
    filePath: configPath,
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyVoicePatch(next, patch);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, configPath, error: res.error };
  return { ok: true, configPath };
}
