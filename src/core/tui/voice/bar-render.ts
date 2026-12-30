import type { EffectsDisplayMode, EffectsPreset, VoicePolishStyle } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type ActionHintItem, renderFittedActionHints } from "../action-hint.js";
import { alignRow } from "../row-layout.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import {
  VOICE_ANIMATION_FRAME_MS,
  VOICE_DONE_SETTLE_MS,
  type VoiceBarTheme,
  detectVoiceThemeCaps,
  renderCompactSpectrum,
  renderDoneSparkGlyph,
  renderRecordingBeacon,
  renderShimmerLabel,
  renderSpinnerGlyph,
  renderTwoRowSpectrum,
} from "./bar-effects.js";
import { LIVE_SILENCE_WARNING_MS } from "./pcm-wav.js";

export { VOICE_ANIMATION_FRAME_MS, VOICE_DONE_SETTLE_MS, type VoiceBarTheme };

const WAVE_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const TWO_ROW_MIN_TERMINAL_ROWS = 18;
const TWO_ROW_MIN_WIDTH = 60;
const FINAL_COUNTDOWN_WARNING_MS = 10_000;

export type VoiceBarState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "recording";
      readonly elapsedMs: number;
      readonly maxSeconds: number;
      readonly levels: readonly number[];
      readonly currentLevel?: number;
      readonly hasAudioData?: boolean;
      readonly hasSpeechSignal?: boolean;
      readonly autoPolish?: boolean;
      readonly triggerMode?: "tap" | "hold";
      readonly providerLabel?: string;
      readonly recorderLabel?: string;
    }
  | {
      readonly kind: "transcribing";
      readonly elapsedMs: number;
      readonly startedAtMs?: number;
      readonly finishing?: boolean;
      readonly providerLabel?: string;
    }
  | {
      readonly kind: "polishing";
      readonly style: VoicePolishStyle;
      readonly startedAtMs?: number;
      readonly canSkip?: boolean;
    }
  | {
      readonly kind: "preview";
      readonly showing: "polished" | "raw";
      readonly style?: VoicePolishStyle;
      readonly canToggle: boolean;
      readonly toggleKeyLabel: string;
      readonly settledAtMs?: number;
    }
  | {
      readonly kind: "retry";
      readonly message: string;
      readonly retryable: boolean;
    }
  | { readonly kind: "notice"; readonly level: "info" | "warning" | "error"; readonly message: string };

export interface VoiceBarRenderOptions {
  readonly effectsMode?: EffectsDisplayMode;
  readonly effectsPreset?: EffectsPreset;
  readonly nowMs?: number;
  readonly terminalRows?: number;
}

export function formatElapsedClock(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatWaitSeconds(startedAtMs: number | undefined, nowMs: number): string {
  if (startedAtMs === undefined) return "";
  const sec = Math.max(0, (nowMs - startedAtMs) / 1000);
  return sec >= 0.2 ? ` ${sec.toFixed(1)}s` : "";
}

export function formatWaveformBars(levels: readonly number[], slots: number): string {
  const count = Math.max(0, Math.floor(slots));
  if (count === 0) return "";
  const slice = levels.slice(-count);
  const padded = slice.length < count ? [...new Array<number>(count - slice.length).fill(0), ...slice] : slice;
  return padded
    .map((level) => {
      const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
      const idx = Math.min(WAVE_BLOCKS.length - 1, Math.floor(clamped * WAVE_BLOCKS.length));
      return WAVE_BLOCKS[idx]!;
    })
    .join("");
}

/**
 * Returns the next animation timer delay in ms, or `null` when the current
 * voice bar state is static (zero idle timers).
 */
export function getVoiceBarNextDelayMs(
  state: VoiceBarState,
  effectsMode: EffectsDisplayMode,
  nowMs: number,
): number | null {
  if (effectsMode === "off") return null;
  if (state.kind === "recording" || state.kind === "transcribing" || state.kind === "polishing") {
    return effectsMode === "subtle" ? 120 : VOICE_ANIMATION_FRAME_MS;
  }
  if (state.kind === "preview" && state.settledAtMs !== undefined) {
    const remaining = state.settledAtMs + VOICE_DONE_SETTLE_MS - nowMs;
    if (remaining <= 0) return null;
    return Math.min(VOICE_ANIMATION_FRAME_MS, Math.max(16, remaining));
  }
  return null;
}

function measurePrimaryHintsWidth(hints: readonly ActionHintItem[]): number {
  const primary = hints.filter((item) => (item.priority ?? "primary") === "primary");
  const target = primary.length > 0 ? primary : hints.slice(-1);
  const plain = target
    .map((item) => {
      const key = item.compactKey ?? item.key;
      return item.label ? `${key} ${item.label}` : key;
    })
    .join(" · ");
  return measureVisibleWidth(plain);
}

function fitLeftAndHints(
  left: string,
  compactLeft: string,
  hints: readonly ActionHintItem[],
  width: number,
  theme: VoiceBarTheme,
): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 1);
  if (hints.length === 0 || safeWidth <= 40) {
    return truncateAnsiToWidth(compactLeft, safeWidth);
  }
  const minHintSpace = Math.max(1, measurePrimaryHintsWidth(hints));
  const tryLayout = (candidateLeft: string): string | null => {
    const leftW = measureVisibleWidth(candidateLeft);
    const space = innerWidth - leftW - 2;
    if (space < minHintSpace) return null;
    const fittedHints = renderFittedActionHints(hints, space, theme, "");
    if (!fittedHints) return null;
    return `${alignRow(candidateLeft, fittedHints, innerWidth)} `;
  };
  return tryLayout(left) ?? tryLayout(compactLeft) ?? truncateAnsiToWidth(compactLeft, safeWidth);
}

function padVisibleRight(text: string, targetWidth: number): string {
  const clamped = truncateAnsiToWidth(text, targetWidth, "…");
  const vis = measureVisibleWidth(clamped);
  return vis < targetWidth ? `${clamped}${" ".repeat(targetWidth - vis)}` : clamped;
}

function buildRecordingHints(state: Extract<VoiceBarState, { readonly kind: "recording" }>): ActionHintItem[] {
  if (state.triggerMode === "hold") {
    return [
      { key: "Release", compactKey: "Rel", label: "stop", priority: "primary" },
      { key: "r", label: "raw", priority: "secondary" },
      { key: "Esc", label: "cancel", priority: "primary" },
    ];
  }
  if (state.autoPolish === false) {
    return [
      { key: "Enter", label: "raw", priority: "primary" },
      { key: "Esc", label: "cancel", priority: "primary" },
    ];
  }
  return [
    { key: "Enter", label: "polish", priority: "primary" },
    { key: "r", label: "raw", priority: "secondary" },
    { key: "Esc", label: "cancel", priority: "primary" },
  ];
}

function resolveRecordingSignals(state: Extract<VoiceBarState, { readonly kind: "recording" }>): {
  readonly hasAudioData: boolean;
  readonly noSignalWarning: boolean;
  readonly nearCap: boolean;
  readonly currentLevel: number;
} {
  const hasAudioData = state.hasAudioData ?? (state.levels.length > 0 || state.elapsedMs >= 500);
  const hasSpeechSignal = state.hasSpeechSignal ?? state.levels.some((v) => v > 0.04);
  const noSignalWarning = hasAudioData && !hasSpeechSignal && state.elapsedMs >= LIVE_SILENCE_WARNING_MS;
  const remainingMs = state.maxSeconds * 1000 - state.elapsedMs;
  const nearCap = remainingMs <= FINAL_COUNTDOWN_WARNING_MS && remainingMs > 0;
  const currentLevel = state.currentLevel ?? (state.levels.length > 0 ? state.levels[state.levels.length - 1]! : 0);
  return { hasAudioData, noSignalWarning, nearCap, currentLevel };
}

function renderRecordingOneRow(
  state: Extract<VoiceBarState, { readonly kind: "recording" }>,
  width: number,
  theme: VoiceBarTheme,
  effectsMode: EffectsDisplayMode,
  preset: EffectsPreset,
  nowMs: number,
): string {
  const caps = detectVoiceThemeCaps(theme);
  const sig = resolveRecordingSignals(state);
  const clock = formatElapsedClock(state.elapsedMs);
  const cap = formatElapsedClock(state.maxSeconds * 1000);
  const beacon = renderRecordingBeacon({
    nowMs, hasAudioData: sig.hasAudioData, noSignalWarning: sig.noSignalWarning,
    effectsMode, preset, theme, caps,
  });
  const modeLabel = state.triggerMode === "hold" ? "Hold" : "Rec";
  const label = theme.bold(theme.fg("warning", modeLabel));
  const clockColor = sig.nearCap ? "warning" : "muted";
  const slots = width >= 80 ? 10 : width >= 60 ? 5 : 0;
  const wave = slots > 0
    ? `  ${renderCompactSpectrum({
        levels: state.levels, currentLevel: sig.currentLevel, slots, nowMs,
        flatline: sig.noSignalWarning || !sig.hasAudioData, effectsMode, preset, theme, caps,
      })}`
    : "";
  const statusTag = sig.noSignalWarning
    ? ` ${theme.fg("warning", "no mic signal?")}`
    : !sig.hasAudioData
      ? ` ${theme.fg("dim", "mic…")}`
      : "";
  const fullLeft = ` ${beacon} ${label} ${theme.fg(clockColor, `${clock}/${cap}`)}${statusTag}${wave}`;
  const compactLeft = ` ${beacon} ${label} ${theme.fg(clockColor, clock)}`;
  return fitLeftAndHints(fullLeft, compactLeft, buildRecordingHints(state), width, theme);
}

function buildRecordingSubStatus(
  state: Extract<VoiceBarState, { readonly kind: "recording" }>,
  sig: ReturnType<typeof resolveRecordingSignals>,
  theme: VoiceBarTheme,
): string {
  if (!sig.hasAudioData) {
    return `   ${theme.fg("dim", "opening mic…")}`;
  }
  if (sig.noSignalWarning) {
    return `   ${theme.fg("warning", "no audio · check mic?")}`;
  }
  if (sig.nearCap) {
    const leftSec = Math.max(1, Math.ceil((state.maxSeconds * 1000 - state.elapsedMs) / 1000));
    return `   ${theme.fg("warning", `${leftSec}s remaining`)}`;
  }
  const provider = state.providerLabel ? sanitizeTerminalInlineText(state.providerLabel) : "";
  const suffix = state.triggerMode === "hold" ? "push-to-talk" : "listening";
  const detail = provider ? `${provider} · ${suffix}` : suffix;
  return `   ${theme.fg("dim", detail)}`;
}

function renderRecordingTwoRow(
  state: Extract<VoiceBarState, { readonly kind: "recording" }>,
  width: number,
  theme: VoiceBarTheme,
  effectsMode: EffectsDisplayMode,
  preset: EffectsPreset,
  nowMs: number,
): string[] | null {
  const safeWidth = Math.max(1, Math.floor(width));
  const innerWidth = safeWidth - 1;
  const caps = detectVoiceThemeCaps(theme);
  const sig = resolveRecordingSignals(state);
  const hints = buildRecordingHints(state);
  const minHintsWidth = measurePrimaryHintsWidth(hints);

  const leftColWidth = safeWidth >= 96 ? 25 : safeWidth >= 78 ? 22 : 18;
  const maxRightBudget = Math.max(minHintsWidth, Math.min(36, innerWidth - leftColWidth - 14));
  const row1Right = renderFittedActionHints(hints, maxRightBudget, theme, "");
  if (!row1Right) return null;
  const row1RightW = measureVisibleWidth(row1Right);

  const secondaryMeta = state.autoPolish === false ? "raw mode" : "auto-polish";
  const row2RightCandidate = safeWidth >= 76 ? theme.fg("dim", secondaryMeta) : "";
  const row2RightW = measureVisibleWidth(row2RightCandidate);
  const rightColWidth = Math.max(row1RightW, row2RightW);

  const spectrumCols = Math.min(36, innerWidth - leftColWidth - rightColWidth - 4);
  if (spectrumCols < 8) return null;

  const clock = formatElapsedClock(state.elapsedMs);
  const cap = formatElapsedClock(state.maxSeconds * 1000);
  const beacon = renderRecordingBeacon({
    nowMs, hasAudioData: sig.hasAudioData, noSignalWarning: sig.noSignalWarning,
    effectsMode, preset, theme, caps,
  });
  const modeLabel = state.triggerMode === "hold" ? "Hold" : "Rec";
  const clockColor = sig.nearCap ? "warning" : "muted";
  const clockText = leftColWidth >= 22 ? `${clock}/${cap}` : clock;
  const row1Left = ` ${beacon} ${theme.bold(theme.fg("warning", modeLabel))} ${theme.fg(clockColor, clockText)}`;
  const row2Left = buildRecordingSubStatus(state, sig, theme);

  const [topSpec, bottomSpec] = renderTwoRowSpectrum({
    levels: state.levels,
    currentLevel: sig.currentLevel,
    columns: spectrumCols,
    nowMs,
    flatline: sig.noSignalWarning || !sig.hasAudioData,
    effectsMode,
    preset,
    theme,
    caps,
  });

  const gapAfterSpec = Math.max(2, innerWidth - leftColWidth - 2 - spectrumCols - rightColWidth);
  const padRight1 = " ".repeat(Math.max(0, rightColWidth - row1RightW));
  const padRight2 = " ".repeat(Math.max(0, rightColWidth - row2RightW));
  const line1 = `${padVisibleRight(row1Left, leftColWidth)}  ${topSpec}${" ".repeat(gapAfterSpec)}${padRight1}${row1Right} `;
  const line2 = `${padVisibleRight(row2Left, leftColWidth)}  ${bottomSpec}${" ".repeat(gapAfterSpec)}${padRight2}${row2RightCandidate} `;
  return [truncateAnsiToWidth(line1, safeWidth), truncateAnsiToWidth(line2, safeWidth)];
}

function renderTranscribingRow(
  state: Extract<VoiceBarState, { readonly kind: "transcribing" }>,
  width: number,
  theme: VoiceBarTheme,
  effectsMode: EffectsDisplayMode,
  preset: EffectsPreset,
  nowMs: number,
): string {
  const caps = detectVoiceThemeCaps(theme);
  const spinner = renderSpinnerGlyph(nowMs, effectsMode, theme, "accent");
  const verb = state.finishing ? "Finishing audio…" : `Transcribing (${formatElapsedClock(state.elapsedMs)})…`;
  const shimmer = renderShimmerLabel({ text: verb, nowMs, effectsMode, preset, theme, caps });
  const provider = state.providerLabel ? theme.fg("dim", ` · ${sanitizeTerminalInlineText(state.providerLabel)}`) : "";
  const wait = formatWaitSeconds(state.startedAtMs, nowMs);
  const waitStyled = wait ? theme.fg("muted", wait) : "";
  const fullLeft = ` ${spinner} ${shimmer}${waitStyled}${provider}`;
  const compactLeft = ` ${spinner} ${shimmer}`;
  const hints: ActionHintItem[] = [{ key: "Esc", label: "cancel", priority: "primary" }];
  return fitLeftAndHints(fullLeft, compactLeft, hints, width, theme);
}

function renderPolishingRow(
  state: Extract<VoiceBarState, { readonly kind: "polishing" }>,
  width: number,
  theme: VoiceBarTheme,
  effectsMode: EffectsDisplayMode,
  preset: EffectsPreset,
  nowMs: number,
): string {
  const caps = detectVoiceThemeCaps(theme);
  const spark = effectsMode === "off"
    ? theme.fg("accent", "◌")
    : theme.bold(theme.fg("accent", Math.floor(nowMs / 180) % 2 === 0 ? "✦" : "✧"));
  const shimmer = renderShimmerLabel({
    text: `Polishing (${state.style})…`,
    nowMs, effectsMode, preset, theme, caps,
  });
  const wait = formatWaitSeconds(state.startedAtMs, nowMs);
  const waitStyled = wait ? theme.fg("muted", wait) : "";
  const fullLeft = ` ${spark} ${shimmer}${waitStyled}`;
  const compactLeft = ` ${spark} ${shimmer}`;
  const hints: ActionHintItem[] = state.canSkip
    ? [
        { key: "s", label: "skip", priority: "primary" },
        { key: "Esc", label: "cancel", priority: "primary" },
      ]
    : [{ key: "Esc", label: "cancel", priority: "primary" }];
  return fitLeftAndHints(fullLeft, compactLeft, hints, width, theme);
}

function renderPreviewRow(
  state: Extract<VoiceBarState, { readonly kind: "preview" }>,
  width: number,
  theme: VoiceBarTheme,
  effectsMode: EffectsDisplayMode,
  nowMs: number,
): string {
  const icon = renderDoneSparkGlyph({ settledAtMs: state.settledAtMs, nowMs, effectsMode, theme });
  const isPolished = state.showing === "polished";
  const styleTag = isPolished && state.style ? ` (${state.style})` : "";
  const title = isPolished ? `Polished${styleTag}` : "Raw transcript";
  const fullLeft = ` ${icon} ${theme.bold(theme.fg("accent", title))}`;
  const compactLeft = ` ${icon} ${theme.bold(theme.fg("accent", isPolished ? "Polished" : "Raw"))}`;
  const hints: ActionHintItem[] = [{ key: "Enter", label: "send", priority: "primary" }];
  if (state.canToggle) {
    const label = state.toggleKeyLabel.startsWith("/polish")
      ? undefined
      : isPolished
        ? "raw"
        : "polished";
    hints.push({
      key: state.toggleKeyLabel,
      ...(label ? { label } : {}),
      priority: "primary",
    });
  }
  return fitLeftAndHints(fullLeft, compactLeft, hints, width, theme);
}

function renderRetryRow(
  state: Extract<VoiceBarState, { readonly kind: "retry" }>,
  width: number,
  theme: VoiceBarTheme,
): string {
  const msg = sanitizeTerminalInlineText(state.message);
  const fullLeft = ` ${theme.fg("error", `! ${msg}`)}`;
  const compactLeft = ` ${theme.fg("error", "! STT failed")}`;
  const hints: ActionHintItem[] = state.retryable
    ? [
        { key: "r", label: "retry", priority: "primary" },
        { key: "Esc", label: "dismiss", priority: "primary" },
      ]
    : [{ key: "Esc", label: "dismiss", priority: "primary" }];
  return fitLeftAndHints(fullLeft, compactLeft, hints, width, theme);
}

function renderNoticeRow(
  state: Extract<VoiceBarState, { readonly kind: "notice" }>,
  width: number,
  theme: VoiceBarTheme,
): string {
  const color = state.level === "error" ? "error" : state.level === "warning" ? "warning" : "muted";
  const glyph = state.level === "error" ? "!" : state.level === "warning" ? "!" : "·";
  const msg = sanitizeTerminalInlineText(state.message);
  return truncateAnsiToWidth(` ${theme.fg(color, `${glyph} ${msg}`)}`, Math.max(1, Math.floor(width)));
}

function shouldUseTwoRowRecording(
  width: number,
  effectsMode: EffectsDisplayMode,
  options: VoiceBarRenderOptions | undefined,
): boolean {
  if (!options || effectsMode === "off" || width < TWO_ROW_MIN_WIDTH) return false;
  return options.terminalRows === undefined || options.terminalRows >= TWO_ROW_MIN_TERMINAL_ROWS;
}

export function renderVoiceBarLines(
  state: VoiceBarState,
  width: number,
  theme: VoiceBarTheme,
  options?: VoiceBarRenderOptions,
): string[] {
  const safeWidth = Math.floor(width);
  if (state.kind === "idle" || safeWidth <= 0) return [];
  const effectsMode: EffectsDisplayMode = options?.effectsMode ?? "power";
  const preset: EffectsPreset = options?.effectsPreset ?? "jade";
  const nowMs = options?.nowMs ?? 0;

  if (state.kind === "recording") {
    if (shouldUseTwoRowRecording(safeWidth, effectsMode, options)) {
      const twoRow = renderRecordingTwoRow(state, safeWidth, theme, effectsMode, preset, nowMs);
      if (twoRow) return twoRow;
    }
    return [renderRecordingOneRow(state, safeWidth, theme, effectsMode, preset, nowMs)];
  }
  switch (state.kind) {
    case "transcribing":
      return [renderTranscribingRow(state, safeWidth, theme, effectsMode, preset, nowMs)];
    case "polishing":
      return [renderPolishingRow(state, safeWidth, theme, effectsMode, preset, nowMs)];
    case "preview":
      return [renderPreviewRow(state, safeWidth, theme, effectsMode, nowMs)];
    case "retry":
      return [renderRetryRow(state, safeWidth, theme)];
    case "notice":
      return [renderNoticeRow(state, safeWidth, theme)];
  }
}
