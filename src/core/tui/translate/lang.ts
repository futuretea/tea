import { hasUnsafeTerminalChars } from "../../guard/terminal-sanitize.js";

const SAFE_LANG_CODE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

const LANG_ALIASES: Readonly<Record<string, string>> = {
  cn: "zh",
  zh_cn: "zh",
  "zh-cn": "zh",
  "zh-hans": "zh",
  "zh-sg": "zh",
  zh_tw: "zh-TW",
  "zh-tw": "zh-TW",
  "zh-hant": "zh-TW",
  "zh-hk": "zh-TW",
  jp: "ja",
  kr: "ko",
  "en-us": "en",
  "en-gb": "en",
};

const LANG_PROMPT_NAMES: Readonly<Record<string, string>> = {
  zh: "Simplified Chinese (zh)",
  "zh-TW": "Traditional Chinese (zh-TW)",
  en: "English (en)",
  ja: "Japanese (ja)",
  ko: "Korean (ko)",
  fr: "French (fr)",
  de: "German (de)",
  es: "Spanish (es)",
  ru: "Russian (ru)",
  pt: "Portuguese (pt)",
  it: "Italian (it)",
  ar: "Arabic (ar)",
  vi: "Vietnamese (vi)",
  th: "Thai (th)",
  nl: "Dutch (nl)",
  pl: "Polish (pl)",
  tr: "Turkish (tr)",
  uk: "Ukrainian (uk)",
  id: "Indonesian (id)",
};

/**
 * Leading bare tokens allowed as shorthand target languages in `/tr <lang> <text>`.
 * Deliberately excludes common English words (`it`, `no`, `is`, `in`, `to`, `go`, `do`, `hi`, `or`, `as`, `so`, `id`).
 */
const UNAMBIGUOUS_SHORTHAND_LANGS = new Set([
  "zh",
  "zh-cn",
  "zh-tw",
  "zh-hans",
  "zh-hant",
  "cn",
  "en",
  "ja",
  "jp",
  "ko",
  "kr",
  "fr",
  "de",
  "es",
  "ru",
  "pt",
]);

export type TranslateTargetMode = "auto" | string;

export interface ResolvedTranslateDirection {
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly isAuto: boolean;
}

export interface ParsedTranslateTargetArgs {
  readonly targetLang?: string;
  readonly text: string;
}

export function normalizeLangCode(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || hasUnsafeTerminalChars(trimmed)) return undefined;
  const lower = trimmed.toLowerCase();
  const aliased = LANG_ALIASES[lower];
  if (aliased) return aliased;
  if (!SAFE_LANG_CODE_RE.test(trimmed)) return undefined;
  const parts = trimmed.split("-");
  if (parts.length === 1) return parts[0]!.toLowerCase();
  const [base, region] = parts;
  return `${base!.toLowerCase()}-${region!.length === 2 ? region!.toUpperCase() : region!}`;
}

export function getLangBaseCode(code: string): string {
  const norm = normalizeLangCode(code) ?? code.trim().toLowerCase();
  return (norm.split("-")[0] ?? norm).toLowerCase();
}

export function formatLangLabel(code: string): string {
  if (code === "auto") return "AUTO";
  const norm = normalizeLangCode(code);
  return (norm ?? code.trim()).toUpperCase();
}

export function formatLangPromptName(code: string): string {
  const norm = normalizeLangCode(code) ?? code.trim();
  return LANG_PROMPT_NAMES[norm] ?? LANG_PROMPT_NAMES[getLangBaseCode(norm)] ?? norm;
}

/**
 * Removes fenced code blocks, inline code spans, URLs, and file paths so code snippets
 * inside prose do not skew natural-language auto-detection.
 */
export function stripNonProseForLangDetect(text: string): string {
  if (!text) return "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let inFence = false;
  let fenceChar: "`" | "~" = "`";
  let fenceLen = 3;

  for (const line of lines) {
    const trimmed = line.replace(/^ {0,3}/, "");
    if (!inFence) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open?.[1]) {
        inFence = true;
        fenceChar = open[1][0] as "`" | "~";
        fenceLen = open[1].length;
        continue;
      }
      kept.push(line);
      continue;
    }
    if (trimmed.startsWith(fenceChar)) {
      let count = 0;
      while (count < trimmed.length && trimmed[count] === fenceChar) count += 1;
      if (count >= fenceLen && trimmed.slice(count).trim().length === 0) {
        inFence = false;
      }
    }
  }

  return kept
    .join("\n")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/(?:^|\s)(?:~\/|\.{1,2}\/|\/)[A-Za-z0-9._/@:-]+/g, " ")
    .replace(/\b[A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+){2,}\b/g, " ");
}

interface ScriptCounts {
  readonly han: number;
  readonly kana: number;
  readonly hangul: number;
  readonly cyrillic: number;
  readonly latin: number;
}

function countScripts(sample: string): ScriptCounts {
  let han = 0;
  let kana = 0;
  let hangul = 0;
  let cyrillic = 0;
  let latin = 0;
  for (const ch of sample) {
    if (/\p{Script=Han}/u.test(ch)) han += 1;
    else if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch)) kana += 1;
    else if (/\p{Script=Hangul}/u.test(ch)) hangul += 1;
    else if (/\p{Script=Cyrillic}/u.test(ch)) cyrillic += 1;
    else if (/[A-Za-z]/.test(ch)) latin += 1;
  }
  return { han, kana, hangul, cyrillic, latin };
}

/**
 * Infers the dominant prose language from text (ignoring code blocks and URLs).
 */
export function detectDominantLanguage(text: string): string {
  const prose = stripNonProseForLangDetect(text).trim();
  const sample = prose.length > 0 ? prose : text;
  const c = countScripts(sample);
  const cjkTotal = c.han + c.kana + c.hangul;
  if (cjkTotal > 0) {
    if (c.hangul >= 2 && c.hangul >= c.kana && c.hangul * 2 >= c.han) return "ko";
    if (c.kana >= 2 || (c.kana > 0 && c.kana / Math.max(1, c.han + c.kana) >= 0.15)) return "ja";
    // Each Han character carries roughly 2.5–3x the information density of a Latin letter.
    if (c.han * 3 >= c.latin) return "zh";
  }
  if (c.cyrillic >= 3 && c.cyrillic >= c.latin) return "ru";
  if (c.latin > 0) return "en";
  return "auto";
}

export function resolveTranslationDirection(args: {
  readonly text: string;
  readonly targetMode: TranslateTargetMode;
  readonly primaryLang: string;
  readonly secondaryLang: string;
}): ResolvedTranslateDirection {
  const primary = normalizeLangCode(args.primaryLang) ?? "zh";
  const secondary = normalizeLangCode(args.secondaryLang) ?? "en";
  const detected = detectDominantLanguage(args.text);

  if (args.targetMode !== "auto") {
    const explicit = normalizeLangCode(args.targetMode) ?? primary;
    return { sourceLang: detected, targetLang: explicit, isAuto: false };
  }

  const detectedBase = detected === "auto" ? "" : getLangBaseCode(detected);
  const primaryBase = getLangBaseCode(primary);
  const secondaryBase = getLangBaseCode(secondary);

  if (detectedBase && detectedBase === primaryBase) {
    return { sourceLang: primary, targetLang: secondary, isAuto: true };
  }
  if (detectedBase && detectedBase === secondaryBase) {
    return { sourceLang: secondary, targetLang: primary, isAuto: true };
  }
  return { sourceLang: detected, targetLang: primary, isAuto: true };
}

export function parseTranslateSlashTarget(rawArgs: string): ParsedTranslateTargetArgs {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { text: "" };

  const flagMatch = /^(?:--to|-t)\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (flagMatch?.[1]) {
    const norm = normalizeLangCode(flagMatch[1]);
    if (norm) return { targetLang: norm, text: (flagMatch[2] ?? "").trim() };
  }

  const colonMatch = /^to:(\S+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (colonMatch?.[1]) {
    const norm = normalizeLangCode(colonMatch[1]);
    if (norm) return { targetLang: norm, text: (colonMatch[2] ?? "").trim() };
  }

  const wsIdx = trimmed.search(/\s/u);
  if (wsIdx > 0) {
    const head = trimmed.slice(0, wsIdx);
    const rest = trimmed.slice(wsIdx + 1).trim();
    if (rest && UNAMBIGUOUS_SHORTHAND_LANGS.has(head.toLowerCase())) {
      const norm = normalizeLangCode(head);
      if (norm) return { targetLang: norm, text: rest };
    }
  }

  return { text: trimmed };
}

export function buildDirectionCycleModes(primaryLang: string, secondaryLang: string): TranslateTargetMode[] {
  const primary = normalizeLangCode(primaryLang) ?? "zh";
  const secondary = normalizeLangCode(secondaryLang) ?? "en";
  const candidates: TranslateTargetMode[] = ["auto", primary, secondary, "ja", "ko"];
  const out: TranslateTargetMode[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function formatDirectionModeLabel(
  mode: TranslateTargetMode,
  primaryLang: string,
  secondaryLang: string,
  resolved?: ResolvedTranslateDirection,
): string {
  const primary = formatLangLabel(primaryLang);
  const secondary = formatLangLabel(secondaryLang);
  if (mode === "auto") {
    if (resolved && resolved.sourceLang !== "auto") {
      return `Auto (${formatLangLabel(resolved.sourceLang)} → ${formatLangLabel(resolved.targetLang)})`;
    }
    return `Auto (${primary} ↔ ${secondary})`;
  }
  return `→ ${formatLangLabel(mode)}`;
}
