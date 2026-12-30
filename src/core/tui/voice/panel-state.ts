import { decodePrintableKey, matchesKey } from "@earendil-works/pi-tui";
import type { VoiceConfig, VoicePolishStyle, VoiceSttPreset } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { resolveListNavigationIndex } from "../action-hint.js";
import type { DetectVoiceRecorderResult } from "./recorder.js";
import type { VoiceSttAvailabilityResult, VoiceSttPresetInspection } from "./stt-auth.js";

export type VoicePanelTab = "providers" | "behavior" | "dictionary";

export const VOICE_PANEL_TABS: readonly { readonly id: VoicePanelTab; readonly label: string }[] = [
  { id: "providers", label: "Providers" },
  { id: "behavior", label: "Behavior" },
  { id: "dictionary", label: "Dictionary" },
];

export type VoicePanelInputKind =
  | "none"
  | "custom_url"
  | "custom_model"
  | "custom_key_env"
  | "custom_lang"
  | "dict_add";

export type VoicePanelTestState =
  | { readonly kind: "idle" }
  | { readonly kind: "recording"; readonly elapsedMs: number; readonly levels: readonly number[] }
  | { readonly kind: "transcribing" }
  | { readonly kind: "ok"; readonly text: string; readonly durationMs: number }
  | { readonly kind: "error"; readonly message: string };

export interface VoicePanelSnapshot {
  readonly config: VoiceConfig;
  readonly stt: VoiceSttAvailabilityResult;
  readonly presets: readonly VoiceSttPresetInspection[];
  readonly recorder: DetectVoiceRecorderResult;
  readonly sessionModelRef?: string;
}

export type VoiceBehaviorRowId =
  | "holdToTalk"
  | "autoPolish"
  | "polishStyle"
  | "polishModel"
  | "language"
  | "maxRecordSeconds"
  | "pauseFmOnRecord"
  | "baseUrl"
  | "sttModel"
  | "apiKeyEnv";

export const VOICE_BEHAVIOR_ROWS: readonly VoiceBehaviorRowId[] = [
  "holdToTalk",
  "autoPolish",
  "polishStyle",
  "polishModel",
  "language",
  "maxRecordSeconds",
  "pauseFmOnRecord",
  "baseUrl",
  "sttModel",
  "apiKeyEnv",
];

const LANG_CYCLE: readonly (string | null)[] = [null, "zh", "en", "ja", "ko"];
const MAX_SEC_CYCLE: readonly number[] = [30, 60, 120, 180, 300];

export type VoicePanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "select_preset"; readonly preset: VoiceSttPreset | null }
  | { readonly kind: "toggle_bool"; readonly field: "holdToTalk" | "autoPolish" | "pauseFmOnRecord"; readonly value: boolean }
  | { readonly kind: "set_style"; readonly style: VoicePolishStyle }
  | { readonly kind: "set_language"; readonly language: string | null }
  | { readonly kind: "set_max_seconds"; readonly seconds: number }
  | { readonly kind: "set_base_url"; readonly url: string | null }
  | { readonly kind: "set_stt_model"; readonly model: string | null }
  | { readonly kind: "set_key_env"; readonly envVar: string | null }
  | { readonly kind: "pick_polish_model" }
  | { readonly kind: "dict_add"; readonly rawTerms: string }
  | { readonly kind: "dict_remove"; readonly term: string }
  | { readonly kind: "dict_clear" }
  | { readonly kind: "toggle_test" }
  | { readonly kind: "cancel_test" }
  | { readonly kind: "start_dictation" };

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const INPUT_MAX_CHARS: Readonly<Record<Exclude<VoicePanelInputKind, "none">, number>> = {
  custom_url: 2048,
  custom_model: 128,
  custom_key_env: 128,
  custom_lang: 32,
  dict_add: 512,
};

function sanitizeInsertFragment(raw: string): string {
  return sanitizeTerminalInlineText(raw, {
    collapseWhitespace: false,
    trim: false,
    newlineReplacement: " ",
    tabReplacement: " ",
  });
}

function extractInsertablePanelText(data: string, inBracketedPaste: boolean): string {
  if (!data) return "";
  const hasPasteMarker = data.includes(BRACKETED_PASTE_START) || data.includes(BRACKETED_PASTE_END);
  if (hasPasteMarker || inBracketedPaste) {
    const unwrapped = data.replaceAll(BRACKETED_PASTE_START, "").replaceAll(BRACKETED_PASTE_END, "");
    return sanitizeInsertFragment(unwrapped);
  }
  if (data.includes("\x1b")) {
    const decoded = decodePrintableKey(data);
    return decoded ? sanitizeInsertFragment(decoded) : "";
  }
  return sanitizeInsertFragment(data);
}

export class VoicePanelState {
  snapshot: VoicePanelSnapshot;
  tab: VoicePanelTab;
  cursor = 0;
  hoveredTab: VoicePanelTab | null = null;
  inputKind: VoicePanelInputKind = "none";
  inputBuffer = "";
  private inBracketedPaste = false;
  noticeMessage = "";
  noticeLevel: "info" | "warning" | "error" = "info";
  testState: VoicePanelTestState = { kind: "idle" };

  constructor(snapshot: VoicePanelSnapshot, initialTab: VoicePanelTab = "providers") {
    this.snapshot = snapshot;
    this.tab = initialTab;
    this.cursor = this.resolveInitialProviderCursor();
  }

  private resolveInitialProviderCursor(): number {
    if (this.tab !== "providers") return 0;
    const pinned = this.snapshot.config.stt.preset;
    if (!pinned) return 0; // Auto-detect row
    const idx = this.snapshot.presets.findIndex((p) => p.meta.id === pinned);
    return idx >= 0 ? idx + 1 : 0;
  }

  updateSnapshot(snapshot: VoicePanelSnapshot): void {
    this.snapshot = snapshot;
    this.clampCursor();
  }

  setNotice(message: string, level: "info" | "warning" | "error" = "info"): void {
    this.noticeMessage = message;
    this.noticeLevel = level;
  }

  getRowCount(): number {
    if (this.tab === "providers") return 1 + this.snapshot.presets.length; // Auto + 5 presets
    if (this.tab === "behavior") return VOICE_BEHAVIOR_ROWS.length;
    return 1 + this.snapshot.config.dictionary.length; // "+ Add term..." + terms
  }

  clampCursor(): void {
    const count = this.getRowCount();
    if (count <= 0) this.cursor = 0;
    else this.cursor = Math.max(0, Math.min(count - 1, this.cursor));
  }

  setCursor(next: number): boolean {
    const count = this.getRowCount();
    if (count <= 0) return false;
    const clamped = Math.max(0, Math.min(count - 1, next));
    if (clamped === this.cursor) return false;
    this.cursor = clamped;
    return true;
  }

  switchTab(next: VoicePanelTab): boolean {
    if (this.tab === next) return false;
    this.tab = next;
    this.inputKind = "none";
    this.inputBuffer = "";
    this.inBracketedPaste = false;
    this.cursor = next === "providers" ? this.resolveInitialProviderCursor() : 0;
    this.clampCursor();
    return true;
  }

  cycleTab(delta: number): void {
    const idx = VOICE_PANEL_TABS.findIndex((t) => t.id === this.tab);
    const nextIdx = (idx + delta + VOICE_PANEL_TABS.length) % VOICE_PANEL_TABS.length;
    this.switchTab(VOICE_PANEL_TABS[nextIdx]!.id);
  }

  openInput(kind: Exclude<VoicePanelInputKind, "none">, initialValue = ""): void {
    this.inputKind = kind;
    this.inputBuffer = initialValue;
  }

  private handleActiveTestInput(data: string): VoicePanelAction | null {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return { kind: "cancel_test" };
    if (this.testState.kind === "recording" && (matchesKey(data, "enter") || data === "\r" || data === " ")) {
      return { kind: "toggle_test" };
    }
    return null;
  }

  private dispatchTabInput(data: string): VoicePanelAction | null {
    if (this.tab === "providers") return this.handleProvidersInput(data);
    if (this.tab === "behavior") return this.handleBehaviorInput(data);
    return this.handleDictionaryInput(data);
  }

  private isCloseKey(data: string): boolean {
    return matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "Q";
  }

  handleInput(data: string, pageStep = 8): VoicePanelAction | null {
    if (this.testState.kind === "recording" || this.testState.kind === "transcribing") {
      return this.handleActiveTestInput(data);
    }
    if (this.inputKind !== "none") return this.handleTextInput(data);
    if (this.isCloseKey(data)) return { kind: "close" };
    if (matchesKey(data, "tab")) { this.cycleTab(1); return null; }
    if (matchesKey(data, "shift+tab")) { this.cycleTab(-1); return null; }

    const nav = resolveListNavigationIndex(data, this.cursor, this.getRowCount(), pageStep);
    if (nav !== undefined) { this.cursor = nav; return null; }
    if (data === "t" || data === "T") return { kind: "toggle_test" };
    if (data === "s" || data === "S") return { kind: "start_dictation" };
    return this.dispatchTabInput(data);
  }

  private commitTextInput(kind: Exclude<VoicePanelInputKind, "none">, val: string): VoicePanelAction | null {
    if (kind === "custom_url") return { kind: "set_base_url", url: val || null };
    if (kind === "custom_model") return { kind: "set_stt_model", model: val || null };
    if (kind === "custom_key_env") return { kind: "set_key_env", envVar: val || null };
    if (kind === "custom_lang") return { kind: "set_language", language: !val || val.toLowerCase() === "auto" ? null : val };
    return val ? { kind: "dict_add", rawTerms: val } : null;
  }

  private appendInputText(inserted: string): void {
    if (!inserted || this.inputKind === "none") return;
    const cap = INPUT_MAX_CHARS[this.inputKind];
    this.inputBuffer = (this.inputBuffer + inserted).slice(0, cap);
  }

  private clearTextInput(): void {
    this.inputKind = "none";
    this.inputBuffer = "";
    this.inBracketedPaste = false;
  }

  private tryConsumePasteChunk(data: string): boolean {
    const startIdx = data.lastIndexOf(BRACKETED_PASTE_START);
    const endIdx = data.lastIndexOf(BRACKETED_PASTE_END);
    if (startIdx < 0 && endIdx < 0 && !this.inBracketedPaste) return false;
    if (startIdx >= 0 || endIdx >= 0) this.inBracketedPaste = startIdx > endIdx;
    this.appendInputText(extractInsertablePanelText(data, true));
    return true;
  }

  private handleTextInput(data: string): VoicePanelAction | null {
    if (this.tryConsumePasteChunk(data)) return null;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.clearTextInput();
      return null;
    }
    if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
      const kind = this.inputKind as Exclude<VoicePanelInputKind, "none">;
      const val = this.inputBuffer.trim();
      this.clearTextInput();
      return this.commitTextInput(kind, val);
    }
    if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
      this.inputBuffer = [...this.inputBuffer].slice(0, -1).join("");
      return null;
    }
    if (matchesKey(data, "ctrl+u")) { this.inputBuffer = ""; return null; }
    this.appendInputText(extractInsertablePanelText(data, false));
    return null;
  }

  private handleProvidersInput(data: string): VoicePanelAction | null {
    if (data === "u" || data === "U") {
      this.openInput("custom_url", this.snapshot.config.stt.baseUrl ?? "");
      return null;
    }
    if (data === "m" || data === "M") {
      this.openInput("custom_model", this.snapshot.config.stt.model ?? "");
      return null;
    }
    if (data === "e" || data === "E") {
      this.openInput("custom_key_env", this.snapshot.config.stt.apiKeyEnv ?? "");
      return null;
    }
    if (matchesKey(data, "enter") || data === "\r" || data === " ") {
      return this.activateCurrentRow();
    }
    return null;
  }

  private handleBehaviorInput(data: string): VoicePanelAction | null {
    const dir = matchesKey(data, "right") || data === "l" ? 1 : matchesKey(data, "left") || data === "h" ? -1 : 0;
    if (dir !== 0 || matchesKey(data, "enter") || data === "\r" || data === " ") {
      return this.activateBehaviorRow(dir || 1);
    }
    return null;
  }

  private handleDictionaryInput(data: string): VoicePanelAction | null {
    if (data === "a" || data === "A") {
      this.openInput("dict_add", "");
      return null;
    }
    if (data === "c" || data === "C") {
      return this.snapshot.config.dictionary.length > 0 ? { kind: "dict_clear" } : null;
    }
    if (data === "d" || data === "D" || data === "x" || data === "X") {
      const term = this.cursor > 0 ? this.snapshot.config.dictionary[this.cursor - 1] : undefined;
      return term ? { kind: "dict_remove", term } : null;
    }
    if (matchesKey(data, "enter") || data === "\r" || data === " ") {
      return this.activateCurrentRow();
    }
    return null;
  }

  activateCurrentRow(): VoicePanelAction | null {
    if (this.tab === "providers") {
      if (this.cursor === 0) return { kind: "select_preset", preset: null };
      const entry = this.snapshot.presets[this.cursor - 1];
      return entry ? { kind: "select_preset", preset: entry.meta.id } : null;
    }
    if (this.tab === "behavior") {
      return this.activateBehaviorRow(1);
    }
    if (this.cursor === 0) {
      this.openInput("dict_add", "");
      return null;
    }
    // Keep destructive term deletion keyboard-only (`d`/`x`), never on left-click/Enter.
    return null;
  }

  private activateBehaviorRow(step: number): VoicePanelAction | null {
    const row = VOICE_BEHAVIOR_ROWS[this.cursor];
    if (!row) return null;
    const cfg = this.snapshot.config;
    const handlers: Readonly<Record<VoiceBehaviorRowId, () => VoicePanelAction | null>> = {
      holdToTalk: () => ({ kind: "toggle_bool", field: "holdToTalk", value: !cfg.holdToTalk }),
      autoPolish: () => ({ kind: "toggle_bool", field: "autoPolish", value: !cfg.autoPolish }),
      pauseFmOnRecord: () => ({ kind: "toggle_bool", field: "pauseFmOnRecord", value: !cfg.pauseFmOnRecord }),
      polishStyle: () => ({ kind: "set_style", style: cfg.polishStyle === "light" ? "struct" : "light" }),
      polishModel: () => ({ kind: "pick_polish_model" }),
      language: () => {
        const idx = LANG_CYCLE.indexOf(cfg.stt.language ?? null);
        const nextIdx = idx < 0 ? 0 : (idx + step + LANG_CYCLE.length) % LANG_CYCLE.length;
        return { kind: "set_language", language: LANG_CYCLE[nextIdx] ?? null };
      },
      maxRecordSeconds: () => {
        const idx = MAX_SEC_CYCLE.indexOf(cfg.maxRecordSeconds);
        const nextIdx = idx < 0 ? 2 : (idx + step + MAX_SEC_CYCLE.length) % MAX_SEC_CYCLE.length;
        return { kind: "set_max_seconds", seconds: MAX_SEC_CYCLE[nextIdx]! };
      },
      baseUrl: () => { this.openInput("custom_url", cfg.stt.baseUrl ?? ""); return null; },
      sttModel: () => { this.openInput("custom_model", cfg.stt.model ?? ""); return null; },
      apiKeyEnv: () => { this.openInput("custom_key_env", cfg.stt.apiKeyEnv ?? ""); return null; },
    };
    return handlers[row]();
  }
}
