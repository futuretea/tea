import type { EffectsDisplayMode } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type ActionHintItem, renderFittedActionHints } from "../action-hint.js";
import { alignRow } from "../row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import { formatLangLabel } from "./lang.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const TRANSLATE_BAR_FRAME_MS = 100;

export type TranslateBarState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "translating";
      readonly sourceLang: string;
      readonly targetLang: string;
      readonly startedAtMs: number;
    }
  | {
      readonly kind: "preview";
      readonly showing: "translated" | "raw";
      readonly sourceLang: string;
      readonly targetLang: string;
      readonly canToggle: boolean;
      readonly toggleKeyLabel: string;
    }
  | {
      readonly kind: "notice";
      readonly level: "info" | "warning" | "error";
      readonly message: string;
    };

export interface TranslateBarRenderOptions {
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
}

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "");
}

function formatDirectionArrow(sourceLang: string, targetLang: string): string {
  const target = formatLangLabel(targetLang);
  if (!sourceLang || sourceLang === "auto") return `→ ${target}`;
  return `${formatLangLabel(sourceLang)} → ${target}`;
}

function formatElapsedSec(startedAtMs: number, nowMs: number): string {
  const sec = Math.max(0, (nowMs - startedAtMs) / 1000);
  return sec >= 0.2 ? ` ${sec.toFixed(1)}s` : "";
}

export function getTranslateBarNextDelayMs(
  state: TranslateBarState,
  effectsMode: EffectsDisplayMode,
): number | null {
  if (effectsMode === "off") return null;
  if (state.kind === "translating") return effectsMode === "subtle" ? 160 : TRANSLATE_BAR_FRAME_MS;
  return null;
}

function renderTranslatingBarLine(
  state: Extract<TranslateBarState, { readonly kind: "translating" }>,
  safeWidth: number,
  innerWidth: number,
  theme: FooterThemeAdapter,
  effectsMode: EffectsDisplayMode,
  nowMs: number,
): string {
  const idx = effectsMode === "off" ? 0 : Math.floor(nowMs / TRANSLATE_BAR_FRAME_MS) % SPINNER_FRAMES.length;
  const glyph = effectsMode === "off" ? "…" : SPINNER_FRAMES[idx]!;
  const dir = formatDirectionArrow(state.sourceLang, state.targetLang);
  const wait = formatElapsedSec(state.startedAtMs, nowMs);
  const left = ` ${theme.fg("accent", glyph)} ${theme.bold(theme.fg("accent", "Translating draft"))} ${theme.fg("dim", `(${dir})${wait}`)}`;
  const hints: ActionHintItem[] = [{ key: "Esc", label: "cancel", priority: "primary" }];
  const avail = innerWidth - measureVisibleWidth(left) - 2;
  const right = avail >= 8 ? renderFittedActionHints(hints, avail, theme, "") : "";
  return clamp(`${right ? alignRow(left, right, innerWidth) : left} `, safeWidth);
}

function renderPreviewBarLine(
  state: Extract<TranslateBarState, { readonly kind: "preview" }>,
  safeWidth: number,
  innerWidth: number,
  theme: FooterThemeAdapter,
): string {
  const dir = formatDirectionArrow(state.sourceLang, state.targetLang);
  const isTranslated = state.showing === "translated";
  const badge = isTranslated ? "Translated" : "Original draft";
  const glyphColor = isTranslated ? "success" : "muted";
  const left = ` ${theme.fg(glyphColor, "✦")} ${theme.bold(theme.fg(glyphColor, badge))} ${theme.fg("dim", `(${dir})`)}`;
  const hints: ActionHintItem[] = state.canToggle
    ? [
        { key: state.toggleKeyLabel, label: isTranslated ? "original" : "translated", priority: "primary" },
        { key: "/tr raw", priority: "secondary" },
      ]
    : [];
  const avail = innerWidth - measureVisibleWidth(left) - 2;
  const right = hints.length > 0 && avail >= 8 ? renderFittedActionHints(hints, avail, theme, "") : "";
  return clamp(`${right ? alignRow(left, right, innerWidth) : left} `, safeWidth);
}

function renderNoticeBarLine(
  state: Extract<TranslateBarState, { readonly kind: "notice" }>,
  safeWidth: number,
  theme: FooterThemeAdapter,
): string {
  const color = state.level === "error" ? "error" : state.level === "warning" ? "warning" : "muted";
  const prefix = state.level === "error" ? "✕" : state.level === "warning" ? "!" : "·";
  return clamp(` ${theme.fg(color, prefix)} ${theme.fg(color, sanitizeTerminalInlineText(state.message))}`, safeWidth);
}

export function renderTranslateBarLines(
  state: TranslateBarState,
  width: number,
  theme: FooterThemeAdapter,
  options?: TranslateBarRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0 || state.kind === "idle") return [];
  const innerWidth = Math.max(1, safeWidth - 1);
  if (state.kind === "translating") {
    return [renderTranslatingBarLine(state, safeWidth, innerWidth, theme, options?.effectsMode ?? "power", options?.nowMs ?? Date.now())];
  }
  if (state.kind === "preview") {
    return [renderPreviewBarLine(state, safeWidth, innerWidth, theme)];
  }
  return [renderNoticeBarLine(state, safeWidth, theme)];
}
