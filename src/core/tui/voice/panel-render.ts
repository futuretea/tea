import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import { alignRow } from "../row-layout.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../tui-primitives.js";
import { formatElapsedClock, formatWaveformBars } from "./bar-render.js";
import {
  VOICE_BEHAVIOR_ROWS,
  VOICE_PANEL_TABS,
  type VoiceBehaviorRowId,
  type VoicePanelInputKind,
  type VoicePanelState,
  type VoicePanelTab,
} from "./panel-state.js";

export interface VoicePanelHitMap {
  readonly tabHits: readonly MouseHitBox<VoicePanelTab>[];
  readonly rowMap: ReadonlyMap<number, number>;
}

export interface VoicePanelRenderOptions {
  readonly terminalRows?: number;
  readonly windowStart?: number;
  readonly onWindowStart?: (start: number) => void;
  readonly onHitMap?: (map: VoicePanelHitMap) => void;
}

const INPUT_LABELS: Readonly<Record<Exclude<VoicePanelInputKind, "none">, { readonly label: string; readonly hint: string }>> = {
  custom_url: { label: "STT Base URL", hint: "https://… or http://127.0.0.1:… (empty to reset)" },
  custom_model: { label: "STT Model ID", hint: "e.g. whisper-large-v3-turbo (empty for default)" },
  custom_key_env: { label: "STT Key Env Var", hint: "UPPERCASE env name e.g. DEEPSEEK_API_KEY (empty to clear)" },
  custom_lang: { label: "STT Language", hint: "zh / en / ja / auto" },
  dict_add: { label: "Add Hotwords", hint: "comma-separated terms e.g. tea-guard, DeepSeek" },
};

function clamp(line: string, width: number): string {
  return measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, "…");
}

export function computeVoicePanelBodyRows(terminalRows?: number): number {
  return resolveAdaptivePanelViewport({
    terminalRows,
    chromeRows: 9,
    ratio: 0.55,
    minRows: 4,
    maxRows: 16,
    defaultRows: 10,
  });
}

function renderStatusSummaryLine(state: VoicePanelState, width: number, theme: FooterThemeAdapter): string {
  const { stt, recorder } = state.snapshot;
  const sttPart = stt.status === "active"
    ? `${theme.fg("success", "●")} ${theme.fg("text", stt.preset ?? "custom")} ${theme.fg("dim", `(${sanitizeTerminalInlineText(stt.source)})`)}`
    : stt.status === "error"
      ? `${theme.fg("error", "!")} ${theme.fg("error", "STT error")}`
      : `${theme.fg("warning", "○")} ${theme.fg("warning", "STT unconfigured")}`;
  const recPart = recorder.ok
    ? `${theme.fg("success", "●")} ${theme.fg("muted", sanitizeTerminalInlineText(recorder.backend.label))}`
    : `${theme.fg("warning", "!")} ${theme.fg("warning", `No mic recorder (${sanitizeTerminalInlineText(recorder.installHint)})`)}`;
  if (width < 64) return clamp(`  ${sttPart}`, width);
  return clamp(`  ${sttPart}   ${theme.fg("dim", "│")}   ${recPart}`, width);
}

function renderTabsRow(
  state: VoicePanelState,
  width: number,
  theme: FooterThemeAdapter,
  rowIndex: number,
): { readonly line: string; readonly tabHits: readonly MouseHitBox<VoicePanelTab>[] } {
  const parts: string[] = [];
  const tabHits: MouseHitBox<VoicePanelTab>[] = [];
  let x = 2;
  for (let i = 0; i < VOICE_PANEL_TABS.length; i += 1) {
    if (i > 0) { parts.push("  "); x += 2; }
    const tab = VOICE_PANEL_TABS[i]!;
    const active = state.tab === tab.id;
    const hovered = state.hoveredTab === tab.id;
    const suffix = tab.id === "dictionary" && state.snapshot.config.dictionary.length > 0
      ? ` (${state.snapshot.config.dictionary.length})`
      : "";
    const plain = active ? `[${tab.label}${suffix}]` : `${tab.label}${suffix}`;
    const w = measureVisibleWidth(plain);
    const styled = active
      ? theme.bold(theme.fg("accent", plain))
      : hovered
        ? theme.fg("text", plain)
        : theme.fg("dim", plain);
    parts.push(styled);
    if (x < width) tabHits.push({ row: rowIndex, startX: x, endX: Math.min(width, x + w), value: tab.id });
    x += w;
  }
  return { line: clamp(`  ${parts.join("")}`, width), tabHits };
}

function renderAutoDetectProviderRow(
  state: VoicePanelState,
  cursor: string,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const { config: cfg, stt } = state.snapshot;
  const isPinnedAuto = !cfg.stt.preset && !cfg.stt.baseUrl;
  const dot = isPinnedAuto ? theme.fg("success", "●") : theme.fg("dim", "·");
  const title = focused ? theme.bold(theme.fg("accent", "Auto-detect")) : theme.fg("text", "Auto-detect");
  const activeTag = stt.status === "active"
    ? theme.fg("success", `✓ ${stt.preset ?? "custom"} (${sanitizeTerminalInlineText(stt.source)})`)
    : theme.fg("warning", "○ no key detected");
  const desc = width >= 96 ? theme.fg("dim", "  active model → deepseek → groq → openai → siliconflow") : "";
  const left = ` ${cursor} ${dot} ${title}${desc}`;
  return width >= 54 ? clamp(alignRow(left, `${activeTag} `, width), width) : clamp(left, width);
}

function formatPresetBadge(
  item: VoicePanelState["snapshot"]["presets"][number],
  theme: FooterThemeAdapter,
): string {
  if (item.ready) return theme.fg("success", `✓ ${sanitizeTerminalInlineText(item.source ?? "ready")}`);
  if (item.offlineBlocked) return theme.fg("warning", "○ offline");
  return theme.fg("dim", `○ ${sanitizeTerminalInlineText(item.reason ?? "unconfigured")}`);
}

function renderProviderRow(
  state: VoicePanelState,
  index: number,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  if (index === 0) return renderAutoDetectProviderRow(state, cursor, focused, width, theme);

  const item = state.snapshot.presets[index - 1]!;
  const isSelected = state.snapshot.config.stt.preset === item.meta.id;
  const isEffective = state.snapshot.stt.status === "active" && state.snapshot.stt.preset === item.meta.id;
  const dot = isSelected ? theme.fg("success", "●") : isEffective ? theme.fg("accent", "◦") : theme.fg("dim", "·");
  const name = focused ? theme.bold(theme.fg("accent", item.meta.label)) : theme.fg("text", item.meta.label);
  const desc = width >= 96 ? theme.fg("dim", `  ${item.meta.description}`) : "";
  const left = ` ${cursor} ${dot} ${name}${desc}`;
  return width >= 54 ? clamp(alignRow(left, `${formatPresetBadge(item, theme)} `, width), width) : clamp(left, width);
}

type BehaviorDescriptor = { readonly label: string; readonly value: string; readonly tone: "success" | "accent" | "muted" | "dim" };

const BEHAVIOR_ROW_DESCRIBERS: Readonly<Record<VoiceBehaviorRowId, (state: VoicePanelState, isDeepSeek: boolean) => BehaviorDescriptor>> = {
  holdToTalk: (s) => ({
    label: "Hold Space to Talk",
    value: s.snapshot.config.holdToTalk ? "on (hold Space)" : "off (Tap / shortcut only)",
    tone: s.snapshot.config.holdToTalk ? "success" : "muted",
  }),
  autoPolish: (s) => ({
    label: "Auto Polish after STT",
    value: s.snapshot.config.autoPolish ? "on" : "off (raw transcript)",
    tone: s.snapshot.config.autoPolish ? "success" : "muted",
  }),
  polishStyle: (s) => ({
    label: "Polish Style",
    value: s.snapshot.config.polishStyle === "struct" ? "struct (bullets)" : "light (fidelity)",
    tone: "accent",
  }),
  polishModel: (s) => {
    const configured = s.snapshot.config.polishModel;
    const sessionRef = s.snapshot.sessionModelRef;
    return {
      label: "Polish Model",
      value: configured ? sanitizeTerminalInlineText(configured) : sessionRef ? `session (${sanitizeTerminalInlineText(sessionRef)})` : "session model",
      tone: configured ? "accent" : "muted",
    };
  },
  language: (s, isDeepSeek) => ({
    label: "STT Language Hint",
    value: isDeepSeek ? "auto (DeepSeek auto-detects 20+ langs)" : (s.snapshot.config.stt.language ?? "auto"),
    tone: isDeepSeek ? "dim" : "accent",
  }),
  maxRecordSeconds: (s, isDeepSeek) => {
    const sec = s.snapshot.config.maxRecordSeconds;
    return {
      label: "Max Record Duration",
      value: isDeepSeek && sec > 120 ? `${sec}s (capped at 120s for DeepSeek)` : `${sec}s`,
      tone: "accent",
    };
  },
  pauseFmOnRecord: (s) => ({
    label: "Pause /fm on Record",
    value: s.snapshot.config.pauseFmOnRecord ? "on" : "off",
    tone: s.snapshot.config.pauseFmOnRecord ? "success" : "muted",
  }),
  baseUrl: (s) => ({
    label: "Custom STT Base URL",
    value: s.snapshot.config.stt.baseUrl ? sanitizeTerminalInlineText(s.snapshot.config.stt.baseUrl) : "(preset default)",
    tone: s.snapshot.config.stt.baseUrl ? "accent" : "dim",
  }),
  sttModel: (s, isDeepSeek) => {
    const m = s.snapshot.config.stt.model;
    return {
      label: "Custom STT Model",
      value: isDeepSeek ? "(managed by DeepSeek ASR)" : m ? sanitizeTerminalInlineText(m) : "(preset default)",
      tone: m && !isDeepSeek ? "accent" : "dim",
    };
  },
  apiKeyEnv: (s) => ({
    label: "Custom STT Key Env",
    value: s.snapshot.config.stt.apiKeyEnv ?? "(auto / pi auth)",
    tone: s.snapshot.config.stt.apiKeyEnv ? "accent" : "dim",
  }),
};

function describeBehaviorRow(rowId: VoiceBehaviorRowId, state: VoicePanelState): BehaviorDescriptor {
  const isDeepSeek = state.snapshot.stt.status === "active" && state.snapshot.stt.protocol === "deepseek-asr";
  return BEHAVIOR_ROW_DESCRIBERS[rowId](state, isDeepSeek);
}

function renderBehaviorRow(
  state: VoicePanelState,
  index: number,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const rowId = VOICE_BEHAVIOR_ROWS[index]!;
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  const { label, value, tone } = describeBehaviorRow(rowId, state);
  const left = ` ${cursor} ${focused ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label)}`;
  const right = `${theme.fg(tone, value)} `;
  return width >= 48 ? clamp(alignRow(left, right, width), width) : clamp(`${left}: ${value}`, width);
}

function renderDictionaryRow(
  state: VoicePanelState,
  index: number,
  focused: boolean,
  width: number,
  theme: FooterThemeAdapter,
): string {
  const cursor = focused ? theme.bold(theme.fg("accent", "›")) : " ";
  if (index === 0) {
    const label = "+ Add hotword term(s)…";
    return clamp(` ${cursor} ${focused ? theme.bold(theme.fg("accent", label)) : theme.fg("muted", label)}`, width);
  }
  const term = sanitizeTerminalInlineText(state.snapshot.config.dictionary[index - 1] ?? "");
  const left = ` ${cursor} ${theme.fg("dim", "·")} ${focused ? theme.bold(theme.fg("accent", term)) : theme.fg("text", term)}`;
  const right = focused && width >= 54 ? `${theme.fg("dim", "d remove")} ` : "";
  return right ? clamp(alignRow(left, right, width), width) : clamp(left, width);
}

function renderInlineInputOrTestBanner(state: VoicePanelState, width: number, theme: FooterThemeAdapter): string | null {
  if (state.inputKind !== "none") {
    const meta = INPUT_LABELS[state.inputKind];
    const safeVal = sanitizeTerminalInlineText(state.inputBuffer);
    const valPart = safeVal ? `${theme.fg("text", safeVal)}${theme.fg("accent", "▏")}` : theme.fg("dim", `${meta.hint}▏`);
    return clamp(`  ${theme.bold(theme.fg("accent", `${meta.label}:`))} ${valPart}`, width);
  }
  if (state.testState.kind === "recording") {
    const wave = width >= 60 ? `  ${theme.fg("accent", formatWaveformBars(state.testState.levels, 10))}` : "";
    return clamp(`  ${theme.bold(theme.fg("error", "●"))} ${theme.fg("warning", `Test mic ${formatElapsedClock(state.testState.elapsedMs)}`)} ${wave}  ${theme.fg("dim", "Enter stop · Esc cancel")}`, width);
  }
  if (state.testState.kind === "transcribing") {
    return clamp(`  ${theme.fg("accent", "◌")} ${theme.bold(theme.fg("accent", "Testing STT transcription…"))}  ${theme.fg("dim", "Esc cancel")}`, width);
  }
  if (state.testState.kind === "ok") {
    const quote = sanitizeTerminalInlineText(state.testState.text);
    const sec = (state.testState.durationMs / 1000).toFixed(1);
    return clamp(`  ${theme.fg("success", "✓")} ${theme.fg("text", `Test (${sec}s): “${quote}”`)}`, width);
  }
  if (state.testState.kind === "error") {
    return clamp(`  ${theme.fg("error", `! Test failed: ${sanitizeTerminalInlineText(state.testState.message)}`)}`, width);
  }
  if (state.noticeMessage) {
    const color = state.noticeLevel === "error" ? "error" : state.noticeLevel === "warning" ? "warning" : "muted";
    return clamp(`  ${theme.fg(color, sanitizeTerminalInlineText(state.noticeMessage))}`, width);
  }
  return null;
}

function buildPanelHints(state: VoicePanelState): ActionHintItem[] {
  if (state.inputKind !== "none") {
    return [
      { key: "Enter", label: "save", priority: "primary" },
      { key: "Ctrl+U", label: "clear", priority: "secondary" },
      { key: "Esc", label: "cancel", priority: "primary" },
    ];
  }
  if (state.testState.kind === "recording") {
    return [
      { key: "Enter", label: "stop & transcribe", priority: "primary" },
      { key: "Esc", label: "cancel", priority: "primary" },
    ];
  }
  if (state.tab === "providers") {
    return [
      { key: "Enter", label: "select", priority: "primary" },
      { key: "t", label: "test mic/STT", priority: "primary" },
      { key: "s", label: "start", priority: "secondary" },
      { key: "u/m/e", label: "url/model/env", priority: "optional" },
      { key: "Tab", label: "section", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
  }
  if (state.tab === "behavior") {
    return [
      { key: "Enter/←→", compactKey: "Enter", label: "change", priority: "primary" },
      { key: "t", label: "test", priority: "secondary" },
      { key: "Tab", label: "section", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
  }
  return [
    { key: "a", label: "add", priority: "primary" },
    { key: "d", label: "remove", priority: "secondary" },
    { key: "c", label: "clear", priority: "optional" },
    { key: "Tab", label: "section", priority: "secondary" },
    { key: "Esc", label: "close", priority: "primary" },
  ];
}

export function renderVoicePanel(
  state: VoicePanelState,
  width: number,
  theme: FooterThemeAdapter,
  options?: VoicePanelRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const lines: string[] = [
    renderPanelDivider("Voice Setup", safeWidth, theme),
    renderStatusSummaryLine(state, safeWidth, theme),
  ];
  const tabs = renderTabsRow(state, safeWidth, theme, lines.length);
  lines.push(tabs.line, "");

  const bodyRows = computeVoicePanelBodyRows(options?.terminalRows);
  const total = state.getRowCount();
  const win = computeBoundedListWindow(total, state.cursor, bodyRows, options?.windowStart);
  options?.onWindowStart?.(win.start);
  const rowMap = new Map<number, number>();
  if (win.start > 0) lines.push(clamp(`  ${theme.fg("dim", `… ${win.start} above`)}`, safeWidth));
  for (let i = win.start; i < win.end; i += 1) {
    rowMap.set(lines.length, i);
    const focused = i === state.cursor && state.inputKind === "none";
    if (state.tab === "providers") lines.push(renderProviderRow(state, i, focused, safeWidth, theme));
    else if (state.tab === "behavior") lines.push(renderBehaviorRow(state, i, focused, safeWidth, theme));
    else lines.push(renderDictionaryRow(state, i, focused, safeWidth, theme));
  }
  if (win.end < total) lines.push(clamp(`  ${theme.fg("dim", `… ${total - win.end} below`)}`, safeWidth));

  const banner = renderInlineInputOrTestBanner(state, safeWidth, theme);
  lines.push("");
  if (banner) lines.push(banner);
  lines.push(renderFittedActionHints(buildPanelHints(state), safeWidth, theme), renderPanelBottomRule(safeWidth, theme));

  options?.onHitMap?.({ tabHits: tabs.tabHits, rowMap });
  return lines;
}
