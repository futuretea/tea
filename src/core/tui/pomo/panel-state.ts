import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { resolveListNavigationIndex } from "../action-hint.js";
import {
  BUILTIN_POMO_PRESETS,
  POMO_LIMITS,
  type PomoPanelTab,
  type PomoPreset,
  type PomoSettings,
  type PomoSnapshot,
  formatPomoPhaseLabel,
  getPhaseDurationMinutes,
} from "./types.js";

export type PomoInputMode = "none" | "label" | "custom_config";

export type PomoTimerActionId =
  | "primary"
  | "start_focus"
  | "start_short_break"
  | "start_long_break"
  | "skip"
  | "reset"
  | "stop"
  | "edit_label"
  | "toggle_bell";

export interface PomoTimerActionItem {
  readonly id: PomoTimerActionId;
  readonly label: string;
  readonly detail?: string;
  readonly shortcut?: string;
  readonly tone?: "accent" | "warning" | "muted";
}

export type PomoPanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "toggle_pause_or_start" }
  | { readonly kind: "start_focus" }
  | { readonly kind: "start_break"; readonly breakKind: "short" | "long" }
  | { readonly kind: "start_next" }
  | { readonly kind: "skip" }
  | { readonly kind: "reset" }
  | { readonly kind: "stop" }
  | { readonly kind: "toggle_bell" }
  | { readonly kind: "set_label"; readonly label: string | null }
  | { readonly kind: "apply_preset"; readonly preset: PomoPreset }
  | { readonly kind: "adjust_focus_minutes"; readonly delta: number }
  | { readonly kind: "update_config"; readonly patch: Partial<PomoSettings> };

const TAB_ORDER: readonly PomoPanelTab[] = ["timer", "presets", "stats"];
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

function extractInsertableText(data: string): string {
  if (!data) return "";
  const isBracketedPaste = data.includes(BRACKETED_PASTE_START) || data.includes(BRACKETED_PASTE_END);
  if (!isBracketedPaste && data.includes("\x1b")) return "";
  const unwrapped = isBracketedPaste
    ? data.replaceAll(BRACKETED_PASTE_START, "").replaceAll(BRACKETED_PASTE_END, "")
    : data;
  return sanitizeTerminalInlineText(unwrapped, {
    collapseWhitespace: false,
    trim: false,
    newlineReplacement: " ",
    tabReplacement: " ",
  });
}

function stripLastGrapheme(text: string): string {
  const chars = Array.from(text);
  chars.pop();
  return chars.join("");
}

const STATIC_COMMAND_KEYS: Readonly<Record<string, PomoPanelAction>> = {
  " ": { kind: "toggle_pause_or_start" },
  p: { kind: "toggle_pause_or_start" },
  P: { kind: "toggle_pause_or_start" },
  n: { kind: "start_next" },
  N: { kind: "start_next" },
  s: { kind: "skip" },
  S: { kind: "skip" },
  r: { kind: "reset" },
  R: { kind: "reset" },
  x: { kind: "stop" },
  X: { kind: "stop" },
  b: { kind: "toggle_bell" },
  B: { kind: "toggle_bell" },
  "+": { kind: "adjust_focus_minutes", delta: 5 },
  "=": { kind: "adjust_focus_minutes", delta: 5 },
  "-": { kind: "adjust_focus_minutes", delta: -5 },
  _: { kind: "adjust_focus_minutes", delta: -5 },
};

const CONFIG_FIELD_BOUNDS: ReadonlyArray<{
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly unit: string;
}> = [
  { label: "Focus minutes", min: POMO_LIMITS.minFocusMinutes, max: POMO_LIMITS.maxFocusMinutes, unit: "" },
  { label: "Short break", min: POMO_LIMITS.minShortBreakMinutes, max: POMO_LIMITS.maxShortBreakMinutes, unit: "m" },
  { label: "Long break", min: POMO_LIMITS.minLongBreakMinutes, max: POMO_LIMITS.maxLongBreakMinutes, unit: "m" },
  { label: "Cycles before long break", min: POMO_LIMITS.minLongBreakInterval, max: POMO_LIMITS.maxLongBreakInterval, unit: "" },
];

export function parseCustomConfigInput(
  raw: string,
): { readonly ok: true; readonly patch: Partial<PomoSettings> } | { readonly ok: false; readonly reason: string } {
  const tokens = raw
    .trim()
    .split(/[\s/,]+/)
    .map((part) => part.replace(/m$/i, ""))
    .filter(Boolean);
  if (tokens.length < 3 || tokens.length > 4) {
    return { ok: false, reason: "Enter 3 or 4 numbers: focus/short/long[/cycles] (e.g. 25/5/15 or 50 10 20 3)." };
  }
  const nums = tokens.map((t) => (/^\d+$/.test(t) ? Number(t) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n) || n <= 0)) {
    return { ok: false, reason: "All durations and cycle count must be positive integers." };
  }
  for (let i = 0; i < nums.length; i += 1) {
    const val = nums[i]!;
    const bound = CONFIG_FIELD_BOUNDS[i]!;
    if (val < bound.min || val > bound.max) {
      return { ok: false, reason: `${bound.label} must be ${bound.min}..${bound.max}${bound.unit}.` };
    }
  }
  return {
    ok: true,
    patch: {
      focusMinutes: nums[0]!,
      shortBreakMinutes: nums[1]!,
      longBreakMinutes: nums[2]!,
      ...(nums[3] !== undefined ? { longBreakInterval: nums[3] } : {}),
    },
  };
}

export function buildTimerActions(snapshot: PomoSnapshot): readonly PomoTimerActionItem[] {
  const { settings } = snapshot;
  const items: PomoTimerActionItem[] = [];

  if (snapshot.status === "idle") {
    items.push(
      { id: "primary", label: `Start Focus (${settings.focusMinutes}m)`, shortcut: "Space", tone: "accent" },
      { id: "start_short_break", label: `Start Short Break (${settings.shortBreakMinutes}m)` },
      { id: "start_long_break", label: `Start Long Break (${settings.longBreakMinutes}m)` },
    );
  } else if (snapshot.status === "running") {
    items.push(
      { id: "primary", label: `Pause ${formatPomoPhaseLabel(snapshot.phase)}`, shortcut: "Space", tone: "warning" },
      { id: "skip", label: `Skip to ${formatPomoPhaseLabel(snapshot.nextPhase)}`, shortcut: "s" },
      { id: "reset", label: "Reset current phase", shortcut: "r" },
      { id: "stop", label: "Stop timer", shortcut: "x", tone: "muted" },
    );
  } else if (snapshot.status === "paused") {
    items.push(
      { id: "primary", label: `Resume ${formatPomoPhaseLabel(snapshot.phase)}`, shortcut: "Space", tone: "accent" },
      { id: "skip", label: `Skip to ${formatPomoPhaseLabel(snapshot.nextPhase)}`, shortcut: "s" },
      { id: "reset", label: "Reset current phase", shortcut: "r" },
      { id: "stop", label: "Stop timer", shortcut: "x", tone: "muted" },
    );
  } else {
    const nextMins = getPhaseDurationMinutes(snapshot.nextPhase, settings);
    items.push({
      id: "primary",
      label: `Start ${formatPomoPhaseLabel(snapshot.nextPhase)} (${nextMins}m)`,
      shortcut: "Space",
      tone: "accent",
    });
    if (snapshot.nextPhase !== "focus") {
      items.push({ id: "start_focus", label: `Skip break — Start Focus (${settings.focusMinutes}m)` });
    } else {
      items.push({ id: "skip", label: "Switch next phase", shortcut: "s" });
    }
    items.push({ id: "stop", label: "Stop timer", shortcut: "x", tone: "muted" });
  }

  items.push(
    {
      id: "edit_label",
      label: snapshot.label ? "Edit focus label" : "Set focus label",
      detail: snapshot.label ?? "optional task name",
      shortcut: "e",
    },
    {
      id: "toggle_bell",
      label: `Terminal bell: ${settings.bellEnabled ? "ON" : "OFF"}`,
      detail: "ring on phase completion",
      shortcut: "b",
    },
  );
  return items;
}

export class PomoPanelState {
  tab: PomoPanelTab = "timer";
  inputMode: PomoInputMode = "none";
  inputBuffer = "";
  hoveredTab: PomoPanelTab | null = null;
  noticeMessage: string | null = null;
  private readonly cursors: Record<PomoPanelTab, number> = { timer: 0, presets: 0, stats: 0 };
  private snapshot: PomoSnapshot;

  constructor(snapshot: PomoSnapshot, initialTab?: PomoPanelTab) {
    this.snapshot = snapshot;
    if (initialTab) this.tab = initialTab;
  }

  get pomo(): PomoSnapshot {
    return this.snapshot;
  }

  updateSnapshot(next: PomoSnapshot): void {
    this.snapshot = next;
    this.clampCursors();
  }

  getTimerActions(): readonly PomoTimerActionItem[] {
    return buildTimerActions(this.snapshot);
  }

  getTabRowCount(tab: PomoPanelTab = this.tab): number {
    if (tab === "timer") return this.getTimerActions().length;
    if (tab === "presets") return BUILTIN_POMO_PRESETS.length + 1;
    return this.snapshot.stats.recent.length;
  }

  get cursor(): number {
    const count = this.getTabRowCount();
    if (count === 0) return 0;
    return Math.max(0, Math.min(count - 1, this.cursors[this.tab]));
  }

  setCursor(index: number): boolean {
    const count = this.getTabRowCount();
    if (count === 0) return false;
    const clamped = Math.max(0, Math.min(count - 1, index));
    if (clamped === this.cursors[this.tab]) return false;
    this.cursors[this.tab] = clamped;
    return true;
  }

  switchTab(next: PomoPanelTab): boolean {
    if (this.tab === next) return false;
    this.tab = next;
    this.noticeMessage = null;
    this.clampCursors();
    return true;
  }

  cycleTab(delta: 1 | -1): void {
    const idx = TAB_ORDER.indexOf(this.tab);
    this.switchTab(TAB_ORDER[(idx + delta + TAB_ORDER.length) % TAB_ORDER.length]!);
  }

  private clampCursors(): void {
    for (const tab of TAB_ORDER) {
      const len = this.getTabRowCount(tab);
      if (len === 0) this.cursors[tab] = 0;
      else if (this.cursors[tab] >= len) this.cursors[tab] = len - 1;
    }
  }

  openInput(mode: Exclude<PomoInputMode, "none">): void {
    this.inputMode = mode;
    if (mode === "label") {
      this.inputBuffer = this.snapshot.label ?? "";
    } else {
      const s = this.snapshot.settings;
      this.inputBuffer = `${s.focusMinutes}/${s.shortBreakMinutes}/${s.longBreakMinutes}/${s.longBreakInterval}`;
    }
    this.noticeMessage = null;
  }

  activateSelectedRow(): PomoPanelAction | null {
    if (this.tab === "timer") {
      const item = this.getTimerActions()[this.cursor];
      if (!item) return null;
      return this.resolveTimerAction(item.id);
    }
    if (this.tab === "presets") {
      const preset = BUILTIN_POMO_PRESETS[this.cursor];
      if (preset) return { kind: "apply_preset", preset };
      this.openInput("custom_config");
      return null;
    }
    return null;
  }

  private resolveTimerAction(id: PomoTimerActionId): PomoPanelAction | null {
    switch (id) {
      case "primary":
        return { kind: "toggle_pause_or_start" };
      case "start_focus":
        return { kind: "start_focus" };
      case "start_short_break":
        return { kind: "start_break", breakKind: "short" };
      case "start_long_break":
        return { kind: "start_break", breakKind: "long" };
      case "skip":
        return { kind: "skip" };
      case "reset":
        return { kind: "reset" };
      case "stop":
        return { kind: "stop" };
      case "edit_label":
        this.openInput("label");
        return null;
      case "toggle_bell":
        return { kind: "toggle_bell" };
    }
  }

  handleInput(data: string, pageStep: number): PomoPanelAction | null {
    if (this.inputMode !== "none") return this.handleTextInput(data);
    this.noticeMessage = null;

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "Q") {
      return { kind: "close" };
    }
    if (matchesKey(data, "tab") || matchesKey(data, "right") || data === "l") {
      this.cycleTab(1);
      return null;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "left") || data === "h") {
      this.cycleTab(-1);
      return null;
    }

    const navIdx = resolveListNavigationIndex(data, this.cursor, this.getTabRowCount(), pageStep);
    if (navIdx !== undefined) {
      this.cursors[this.tab] = navIdx;
      return null;
    }

    return this.handleCommandKey(data);
  }

  private handleCommandKey(data: string): PomoPanelAction | null {
    if (data === "\r" || matchesKey(data, "enter")) {
      return this.activateSelectedRow();
    }
    const direct = STATIC_COMMAND_KEYS[data];
    if (direct) return direct;
    const lower = data.toLowerCase();
    if (lower === "e") {
      this.openInput("label");
      return null;
    }
    if (lower === "c") {
      this.openInput("custom_config");
      return null;
    }
    return null;
  }

  private submitTextInput(): PomoPanelAction | null {
    const mode = this.inputMode;
    const value = this.inputBuffer.trim();
    this.inputMode = "none";
    this.inputBuffer = "";
    if (mode === "label") return { kind: "set_label", label: value || null };
    if (!value) return null;
    const parsed = parseCustomConfigInput(value);
    if (!parsed.ok) {
      this.noticeMessage = parsed.reason;
      return null;
    }
    return { kind: "update_config", patch: parsed.patch };
  }

  private handleTextInput(data: string): PomoPanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.inputMode = "none";
      this.inputBuffer = "";
      return null;
    }
    if (data === "\r" || data === "\n" || matchesKey(data, "enter")) {
      return this.submitTextInput();
    }
    if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
      this.inputBuffer = stripLastGrapheme(this.inputBuffer);
      return null;
    }
    if (matchesKey(data, "ctrl+u") || data === "\x15") {
      this.inputBuffer = "";
      return null;
    }
    const inserted = extractInsertableText(data);
    if (inserted) {
      const maxLen = this.inputMode === "label" ? POMO_LIMITS.maxLabelChars : 32;
      this.inputBuffer = `${this.inputBuffer}${inserted}`.slice(0, maxLen);
    }
    return null;
  }
}
