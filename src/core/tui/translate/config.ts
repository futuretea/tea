import { existsSync, readFileSync } from "node:fs";
import type {
  TranslateConfig,
  TranslateShortcutsConfig,
  TranslateStyle,
} from "../../config-schema.js";
import { resolveLocalConfigPath, resolveSharedConfigPath } from "../../config/paths/tea-paths.js";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";
import { hasUnsafeTerminalChars, sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { normalizeLangCode } from "./lang.js";

export const TRANSLATE_CONFIG_ERROR_PREFIX = "[translate] ";
export const DEFAULT_TRANSLATE_PRIMARY_LANG = "zh";
export const DEFAULT_TRANSLATE_SECONDARY_LANG = "en";
export const MAX_TRANSLATE_GLOSSARY_ENTRIES = 100;
export const MAX_TRANSLATE_GLOSSARY_ITEM_CHARS = 96;

export const DEFAULT_TRANSLATE_SHORTCUTS: Readonly<{
  readonly translate: readonly string[];
  readonly toggleRaw: readonly string[];
}> = {
  translate: ["ctrl+'", "f6", "alt+t"],
  toggleRaw: ["f7", "alt+shift+t"],
};

const VALID_TRANSLATE_STYLES = new Set<TranslateStyle>(["technical", "natural", "literal"]);
const SAFE_KEY_ID_RE = /^[a-z0-9+_.,;\\/`'-]+$/i;

export interface TranslateConfigPatch {
  readonly enabled?: boolean;
  readonly model?: string | null;
  readonly primaryLang?: string;
  readonly secondaryLang?: string;
  readonly style?: TranslateStyle;
  readonly glossary?: readonly string[] | null;
  readonly shortcuts?: {
    readonly translate?: readonly string[] | null;
    readonly toggleRaw?: readonly string[] | null;
  } | null;
}

export type PersistTranslateConfigResult =
  | { readonly ok: true; readonly configPath: string }
  | { readonly ok: false; readonly configPath: string; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pushTranslateError(warnings: string[], errors: string[], detail: string): void {
  const msg = `${TRANSLATE_CONFIG_ERROR_PREFIX}${detail}`;
  warnings.push(msg);
  errors.push(msg);
}

export function createDefaultTranslateConfig(): TranslateConfig {
  return {
    enabled: true,
    primaryLang: DEFAULT_TRANSLATE_PRIMARY_LANG,
    secondaryLang: DEFAULT_TRANSLATE_SECONDARY_LANG,
    style: "technical",
    glossary: [],
  };
}

export function extractTranslateConfigErrors(errors: readonly string[]): string[] {
  return errors.filter((e) => e.startsWith(TRANSLATE_CONFIG_ERROR_PREFIX));
}

export function isValidTranslateStyle(value: unknown): value is TranslateStyle {
  return typeof value === "string" && VALID_TRANSLATE_STYLES.has(value as TranslateStyle);
}

export function normalizeTranslateGlossary(raw: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = sanitizeTerminalInlineText(item).slice(0, MAX_TRANSLATE_GLOSSARY_ITEM_CHARS).trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_TRANSLATE_GLOSSARY_ENTRIES) break;
  }
  return out;
}

function normalizeShortcutList(
  raw: unknown,
  field: "translate" | "toggleRaw",
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const items = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
  if (!items) {
    pushTranslateError(warnings, errors, `Invalid translate.shortcuts.${field} in ${layer} layer (expected string array).`);
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") {
      pushTranslateError(warnings, errors, `Invalid key in translate.shortcuts.${field} (${layer} layer).`);
      continue;
    }
    const norm = item.trim().toLowerCase();
    if (!norm || !SAFE_KEY_ID_RE.test(norm) || hasUnsafeTerminalChars(norm)) {
      pushTranslateError(warnings, errors, `Invalid key identifier in translate.shortcuts.${field} (${layer} layer).`);
      continue;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function mergeTranslateShortcuts(
  target: TranslateConfig,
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
    pushTranslateError(warnings, errors, `Invalid translate.shortcuts in ${layer} layer (expected object).`);
    return;
  }
  const next: TranslateShortcutsConfig = { ...(target.shortcuts ?? {}) };
  for (const field of ["translate", "toggleRaw"] as const) {
    const parsed = normalizeShortcutList(rawShortcuts[field], field, layer, warnings, errors);
    if (parsed === null) delete next[field];
    else if (parsed !== undefined) next[field] = parsed;
  }
  if (Object.keys(next).length === 0) delete target.shortcuts;
  else target.shortcuts = next;
}

function mergeLangField(
  target: TranslateConfig,
  key: "primaryLang" | "secondaryLang",
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  const norm = typeof raw === "string" ? normalizeLangCode(raw) : undefined;
  if (norm) target[key] = norm;
  else pushTranslateError(warnings, errors, `Invalid translate.${key} in ${layer} layer (expected ISO language code like "zh" or "en").`);
}

function mergeModelField(
  target: TranslateConfig,
  rawModel: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (rawModel === undefined) return;
  if (rawModel === null || rawModel === "") { delete target.model; return; }
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (trimmed && !hasUnsafeTerminalChars(trimmed)) target.model = trimmed;
  else pushTranslateError(warnings, errors, `Invalid translate.model in ${layer} layer.`);
}

function mergeStyleAndGlossary(
  target: TranslateConfig,
  raw: Record<string, unknown>,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw.style !== undefined) {
    if (isValidTranslateStyle(raw.style)) target.style = raw.style;
    else pushTranslateError(warnings, errors, `Invalid translate.style in ${layer} layer (expected "technical", "natural", or "literal").`);
  }
  if (raw.glossary === undefined) return;
  if (raw.glossary === null) target.glossary = [];
  else if (Array.isArray(raw.glossary)) target.glossary = normalizeTranslateGlossary(raw.glossary);
  else pushTranslateError(warnings, errors, `Invalid translate.glossary in ${layer} layer (expected string array).`);
}

export function mergeTranslateConfig(
  target: TranslateConfig,
  raw: unknown,
  layer: "shared" | "local",
  warnings: string[],
  errors: string[],
): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    pushTranslateError(warnings, errors, `Invalid translate section in ${layer} layer (expected object).`);
    return;
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === "boolean") target.enabled = raw.enabled;
    else pushTranslateError(warnings, errors, `Invalid translate.enabled in ${layer} layer (expected boolean).`);
  }
  mergeModelField(target, raw.model, layer, warnings, errors);
  mergeLangField(target, "primaryLang", raw.primaryLang, layer, warnings, errors);
  mergeLangField(target, "secondaryLang", raw.secondaryLang, layer, warnings, errors);
  mergeStyleAndGlossary(target, raw, layer, warnings, errors);
  mergeTranslateShortcuts(target, raw.shortcuts, layer, warnings, errors);
}

export function resolveEffectiveTranslateShortcuts(config: TranslateConfig): {
  readonly translate: readonly string[];
  readonly toggleRaw: readonly string[];
} {
  return {
    translate: config.shortcuts?.translate ?? DEFAULT_TRANSLATE_SHORTCUTS.translate,
    toggleRaw: config.shortcuts?.toggleRaw ?? DEFAULT_TRANSLATE_SHORTCUTS.toggleRaw,
  };
}

function readOptionalLayerTranslate(filePath: string): unknown {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed.translate : undefined;
  } catch {
    return undefined;
  }
}

export function resolveGlobalTranslateConfigSync(
  teaHome: string,
  env: NodeJS.ProcessEnv = process.env,
): TranslateConfig {
  const effective = createDefaultTranslateConfig();
  const warnings: string[] = [];
  const errors: string[] = [];
  mergeTranslateConfig(effective, readOptionalLayerTranslate(resolveSharedConfigPath(teaHome, env)), "shared", warnings, errors);
  mergeTranslateConfig(effective, readOptionalLayerTranslate(resolveLocalConfigPath(teaHome)), "local", warnings, errors);
  return effective;
}

function applyTranslatePatch(root: Record<string, unknown>, patch: TranslateConfigPatch): void {
  const existing = isRecord(root.translate) ? { ...root.translate } : {};
  if (patch.enabled !== undefined) existing.enabled = patch.enabled;
  if (patch.model !== undefined) existing.model = patch.model;
  if (patch.primaryLang !== undefined) existing.primaryLang = patch.primaryLang;
  if (patch.secondaryLang !== undefined) existing.secondaryLang = patch.secondaryLang;
  if (patch.style !== undefined) existing.style = patch.style;
  if (patch.glossary !== undefined) {
    existing.glossary = patch.glossary === null ? null : normalizeTranslateGlossary(patch.glossary);
  }
  if (patch.shortcuts !== undefined) {
    if (patch.shortcuts === null) {
      existing.shortcuts = null;
    } else {
      const sc = isRecord(existing.shortcuts) ? { ...existing.shortcuts } : {};
      if (patch.shortcuts.translate !== undefined) sc.translate = patch.shortcuts.translate;
      if (patch.shortcuts.toggleRaw !== undefined) sc.toggleRaw = patch.shortcuts.toggleRaw;
      existing.shortcuts = sc;
    }
  }
  if (Object.keys(existing).length === 0) delete root.translate;
  else root.translate = existing;
}

export async function persistTranslateConfig(
  configPath: string,
  patch: TranslateConfigPatch,
): Promise<PersistTranslateConfigResult> {
  const res = await updateJsonObjectFileLocked({
    filePath: configPath,
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyTranslatePatch(next, patch);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, configPath, error: res.error };
  return { ok: true, configPath };
}
