import type { VoicePolishStyle } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { type ActionHintItem, type ActionHintTheme, renderFittedActionHints } from "../action-hint.js";
import { alignRow } from "../row-layout.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";

const WAVE_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

export type VoiceBarState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "recording";
      readonly elapsedMs: number;
      readonly maxSeconds: number;
      readonly levels: readonly number[];
      readonly autoPolish?: boolean;
    }
  | { readonly kind: "transcribing"; readonly elapsedMs: number }
  | { readonly kind: "polishing"; readonly style: VoicePolishStyle }
  | {
      readonly kind: "preview";
      readonly showing: "polished" | "raw";
      readonly style?: VoicePolishStyle;
      readonly canToggle: boolean;
      readonly toggleKeyLabel: string;
    }
  | { readonly kind: "notice"; readonly level: "info" | "warning" | "error"; readonly message: string };

export function formatElapsedClock(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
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
  theme: ActionHintTheme,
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

function renderRecordingRow(
  state: Extract<VoiceBarState, { readonly kind: "recording" }>,
  width: number,
  theme: ActionHintTheme,
): string {
  const clock = formatElapsedClock(state.elapsedMs);
  const cap = formatElapsedClock(state.maxSeconds * 1000);
  const dot = theme.bold(theme.fg("error", "●"));
  const label = theme.bold(theme.fg("warning", "Rec"));
  const slots = width >= 80 ? 8 : width >= 60 ? 4 : 0;
  const wave = slots > 0 ? `  ${theme.fg("accent", formatWaveformBars(state.levels, slots))}` : "";
  const fullLeft = ` ${dot} ${label} ${theme.fg("muted", `${clock}/${cap}`)}${wave}`;
  const compactLeft = ` ${dot} ${label} ${theme.fg("muted", clock)}`;
  const hints: ActionHintItem[] = state.autoPolish === false
    ? [
        { key: "Enter", label: "raw", priority: "primary" },
        { key: "Esc", label: "cancel", priority: "primary" },
      ]
    : [
        { key: "Enter", label: "polish", priority: "primary" },
        { key: "r", label: "raw", priority: "secondary" },
        { key: "Esc", label: "cancel", priority: "primary" },
      ];
  return fitLeftAndHints(fullLeft, compactLeft, hints, width, theme);
}

function renderBusyRow(
  labelText: string,
  width: number,
  theme: ActionHintTheme,
): string {
  const left = ` ${theme.fg("accent", "◌")} ${theme.bold(theme.fg("accent", labelText))}`;
  const hints: ActionHintItem[] = [{ key: "Esc", label: "cancel", priority: "primary" }];
  return fitLeftAndHints(left, left, hints, width, theme);
}

function renderPreviewRow(
  state: Extract<VoiceBarState, { readonly kind: "preview" }>,
  width: number,
  theme: ActionHintTheme,
): string {
  const icon = theme.fg("success", "✓");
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

function renderNoticeRow(
  state: Extract<VoiceBarState, { readonly kind: "notice" }>,
  width: number,
  theme: ActionHintTheme,
): string {
  const color = state.level === "error" ? "error" : state.level === "warning" ? "warning" : "muted";
  const glyph = state.level === "error" ? "!" : state.level === "warning" ? "!" : "·";
  const msg = sanitizeTerminalInlineText(state.message);
  return truncateAnsiToWidth(` ${theme.fg(color, `${glyph} ${msg}`)}`, Math.max(1, Math.floor(width)));
}

export function renderVoiceBarLines(
  state: VoiceBarState,
  width: number,
  theme: ActionHintTheme,
): string[] {
  if (state.kind === "idle") return [];
  if (state.kind === "recording") return [renderRecordingRow(state, width, theme)];
  if (state.kind === "transcribing") {
    return [renderBusyRow(`Transcribing (${formatElapsedClock(state.elapsedMs)})…`, width, theme)];
  }
  if (state.kind === "polishing") {
    return [renderBusyRow(`Polishing (${state.style})…`, width, theme)];
  }
  if (state.kind === "preview") return [renderPreviewRow(state, width, theme)];
  return [renderNoticeRow(state, width, theme)];
}
