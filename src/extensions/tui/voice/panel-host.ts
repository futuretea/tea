import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveLocalConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import type { FooterThemeAdapter } from "../../../core/tui/tui-primitives.js";
import {
  type VoiceConfigPatch,
  isValidVoiceApiKeyEnvName,
  normalizeVoiceDictionary,
  normalizeVoiceSttBaseUrl,
  persistVoiceConfig,
} from "../../../core/tui/voice/config.js";
import {
  type VoicePanelHitMap,
  computeVoicePanelBodyRows,
  renderVoicePanel,
} from "../../../core/tui/voice/panel-render.js";
import {
  type VoicePanelAction,
  VoicePanelState,
  type VoicePanelTab,
} from "../../../core/tui/voice/panel-state.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import {
  VoicePanelLiveTester,
  type VoiceSetupPanelDeps,
  buildVoicePanelSnapshot,
  pickVoicePolishModelInteractively,
} from "./panel-test-runner.js";

export { buildVoicePanelSnapshot, pickVoicePolishModelInteractively, type VoiceSetupPanelDeps };

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

interface PanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export interface VoiceSetupPanelHandle {
  readonly close: () => void;
  readonly forceDisposeSync: () => void;
}

export type VoicePanelCloseResult =
  | { readonly kind: "closed" }
  | { readonly kind: "pick_polish_model" }
  | { readonly kind: "start_dictation" };

export class TeaVoiceSetupPanel {
  focused = false;
  readonly capturesViewportInput = true;
  readonly state: VoicePanelState;
  private readonly ctx: ExtensionContext;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tui: PanelTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly onClose: (result: VoicePanelCloseResult) => void;
  private readonly deps: VoiceSetupPanelDeps;
  private readonly tester: VoicePanelLiveTester;
  private lastHitMap: VoicePanelHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private closed = false;

  constructor(params: {
    readonly ctx: ExtensionContext;
    readonly env: NodeJS.ProcessEnv;
    readonly tui: PanelTuiLike;
    readonly theme: FooterThemeAdapter;
    readonly onClose: (result: VoicePanelCloseResult) => void;
    readonly initialTab?: VoicePanelTab;
    readonly initialNotice?: string;
    readonly deps?: VoiceSetupPanelDeps;
  }) {
    this.ctx = params.ctx;
    this.env = params.env;
    this.tui = params.tui;
    this.theme = params.theme;
    this.onClose = params.onClose;
    this.deps = params.deps ?? {};
    this.state = new VoicePanelState(
      buildVoicePanelSnapshot(params.ctx, params.env, this.deps.detectRecorder),
      params.initialTab ?? "providers",
    );
    if (params.initialNotice) this.state.setNotice(params.initialNotice, "info");
    this.tester = new VoicePanelLiveTester({
      ctx: params.ctx,
      env: params.env,
      deps: this.deps,
      onUpdate: (next) => {
        if (this.closed) return;
        this.state.testState = next;
        this.tui.requestRender();
      },
    });
  }

  private refreshSnapshot(): void {
    if (this.closed) return;
    this.state.updateSnapshot(buildVoicePanelSnapshot(this.ctx, this.env, this.deps.detectRecorder));
    this.tui.requestRender();
  }

  private async savePatch(patch: VoiceConfigPatch, notice: string): Promise<void> {
    const saved = await persistVoiceConfig(resolveLocalConfigPath(resolveTeaHome(this.env)), patch);
    if (this.closed) return;
    if (!saved.ok) {
      this.state.setNotice(`Failed to save: ${sanitizeTerminalInlineText(saved.error)}`, "error");
      this.tui.requestRender();
      return;
    }
    this.state.setNotice(notice, "info");
    this.refreshSnapshot();
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const rows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    const prevTab = this.state.tab;
    const action = this.state.handleInput(data, computeVoicePanelBodyRows(rows));
    if (this.state.tab !== prevTab) this.lastWindowStart = undefined;
    if (!action) { this.tui.requestRender(); return; }
    void this.executeAction(action);
  }

  private async executeConfigAction(action: Exclude<VoicePanelAction, { readonly kind: "close" | "pick_polish_model" | "start_dictation" | "cancel_test" | "toggle_test" }>): Promise<void> {
    switch (action.kind) {
      case "select_preset":
        await this.savePatch({ stt: { preset: action.preset } }, action.preset ? `STT provider set to ${action.preset}.` : "STT provider set to auto-detect.");
        return;
      case "toggle_bool":
        await this.savePatch({ [action.field]: action.value }, `${action.field} set to ${action.value ? "on" : "off"}.`);
        return;
      case "set_style":
        await this.savePatch({ polishStyle: action.style }, `Polish style set to ${action.style}.`);
        return;
      case "set_language":
        await this.savePatch({ stt: { language: action.language } }, action.language ? `STT language set to ${action.language}.` : "STT language set to auto-detect.");
        return;
      case "set_max_seconds":
        await this.savePatch({ maxRecordSeconds: action.seconds }, `Max record duration set to ${action.seconds}s.`);
        return;
      case "set_base_url": await this.handleSetBaseUrl(action.url); return;
      case "set_stt_model": await this.handleSetModel(action.model); return;
      case "set_key_env": await this.handleSetKeyEnv(action.envVar); return;
      case "dict_add": await this.handleDictAdd(action.rawTerms); return;
      case "dict_remove": await this.handleDictRemove(action.term); return;
      case "dict_clear": await this.savePatch({ dictionary: [] }, "Cleared voice dictionary."); return;
    }
  }

  private async executeAction(action: VoicePanelAction): Promise<void> {
    if (action.kind === "close") { this.close({ kind: "closed" }); return; }
    if (action.kind === "pick_polish_model") { this.close({ kind: "pick_polish_model" }); return; }
    if (action.kind === "start_dictation") { this.close({ kind: "start_dictation" }); return; }
    if (action.kind === "cancel_test") {
      this.tester.cancel();
      this.state.setNotice("Test cancelled.", "info");
      this.tui.requestRender();
      return;
    }
    if (action.kind === "toggle_test") { await this.tester.toggle(this.state.snapshot); return; }
    await this.executeConfigAction(action);
  }

  private async handleSetBaseUrl(raw: string | null): Promise<void> {
    if (!raw) { await this.savePatch({ stt: { baseUrl: null } }, "Reset STT baseUrl to preset default."); return; }
    const norm = normalizeVoiceSttBaseUrl(raw);
    if (!norm.ok) { this.state.setNotice(norm.error, "error"); this.tui.requestRender(); return; }
    await this.savePatch({ stt: { baseUrl: norm.url } }, `STT baseUrl set to ${norm.url}.`);
  }

  private async handleSetModel(raw: string | null): Promise<void> {
    if (!raw) { await this.savePatch({ stt: { model: null } }, "Reset STT model to preset default."); return; }
    if (!SAFE_MODEL_ID_RE.test(raw)) { this.state.setNotice("Invalid STT model identifier.", "error"); this.tui.requestRender(); return; }
    await this.savePatch({ stt: { model: raw } }, `STT model set to ${sanitizeTerminalInlineText(raw)}.`);
  }

  private async handleSetKeyEnv(raw: string | null): Promise<void> {
    if (!raw) { await this.savePatch({ stt: { apiKeyEnv: null } }, "Cleared custom STT apiKeyEnv."); return; }
    if (!isValidVoiceApiKeyEnvName(raw)) {
      this.state.setNotice("apiKeyEnv must be an UPPERCASE env var name (e.g. DEEPSEEK_API_KEY), never a literal key.", "error");
      this.tui.requestRender();
      return;
    }
    await this.savePatch({ stt: { apiKeyEnv: raw } }, `STT apiKeyEnv set to ${raw}.`);
  }

  private async handleDictAdd(rawTerms: string): Promise<void> {
    const terms = rawTerms.split(/[,\n]+/u).map((t) => t.trim()).filter(Boolean);
    if (terms.length === 0) return;
    const next = normalizeVoiceDictionary([...this.state.snapshot.config.dictionary, ...terms]);
    await this.savePatch({ dictionary: next }, `Dictionary updated (${next.length} terms).`);
  }

  private async handleDictRemove(term: string): Promise<void> {
    const target = term.toLowerCase();
    const next = this.state.snapshot.config.dictionary.filter((t) => t.toLowerCase() !== target);
    await this.savePatch({ dictionary: next }, `Removed "${sanitizeTerminalInlineText(term)}" (${next.length} remaining).`);
  }

  private handleTabMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const tabHit = this.lastHitMap ? findMouseHit(this.lastHitMap.tabHits, event.x, event.y) : undefined;
    if (tabHit === undefined) {
      if (event.type === "move" && this.state.hoveredTab !== null) {
        this.state.hoveredTab = null;
        this.tui.requestRender();
      }
      return undefined;
    }
    if (isPointerHoverOrPress(event)) {
      const changed = this.state.hoveredTab !== tabHit;
      if (changed) { this.state.hoveredTab = tabHit; this.tui.requestRender(); }
      return { handled: true, render: changed };
    }
    if (!isLeftClick(event)) return undefined;
    this.state.hoveredTab = null;
    if (this.state.switchTab(tabHit)) this.lastWindowStart = undefined;
    this.tui.requestRender();
    return { handled: true };
  }

  private handleRowMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const rowIdx = typeof event.y === "number" ? this.lastHitMap?.rowMap.get(event.y) : undefined;
    if (rowIdx === undefined) return undefined;
    if (isPointerHoverOrPress(event)) {
      const changed = this.state.setCursor(rowIdx);
      if (changed) this.tui.requestRender();
      return { handled: true, render: changed };
    }
    if (!isLeftClick(event)) return undefined;
    this.state.setCursor(rowIdx);
    const action = this.state.activateCurrentRow();
    if (action) void this.executeAction(action);
    else this.tui.requestRender();
    return { handled: true };
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    const testBusy = this.state.testState.kind === "recording" || this.state.testState.kind === "transcribing";
    if (this.closed || this.state.inputKind !== "none" || testBusy) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.state.setCursor(this.state.cursor + (event.wheelDelta > 0 ? 1 : -1))) this.tui.requestRender();
      return { handled: true };
    }
    return this.handleTabMouse(event) ?? this.handleRowMouse(event);
  }

  render(width: number): string[] {
    const rows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    return renderVoicePanel(this.state, width, this.theme, {
      terminalRows: rows,
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
  }

  invalidate(): void {}
  forceClose(): void { this.close({ kind: "closed" }); }
  dispose(): void { this.closed = true; this.tester.dispose(); }
  forceDisposeSync(): void { this.closed = true; this.tester.forceDisposeSync(); }
  private close(result: VoicePanelCloseResult): void { if (!this.closed) { this.dispose(); this.onClose(result); } }
}

async function mountVoiceSetupRound(params: {
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly tab: VoicePanelTab;
  readonly notice?: string;
  readonly deps?: VoiceSetupPanelDeps;
  readonly startEpoch: number;
  readonly getEpoch: () => number;
  readonly setActivePanel: (handle: VoiceSetupPanelHandle | null) => void;
}): Promise<VoicePanelCloseResult | undefined> {
  const { ctx, env, tab, notice, deps, startEpoch, getEpoch, setActivePanel } = params;
  const signal = ctx.signal;
  let panelRef: TeaVoiceSetupPanel | null = null;
  const onAbort = () => panelRef?.forceClose();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await ctx.ui.custom<VoicePanelCloseResult>((tui, theme, _kb, done) => {
      const panel = new TeaVoiceSetupPanel({
        ctx, env, tui, theme: theme as FooterThemeAdapter, onClose: done,
        initialTab: tab, initialNotice: notice, deps,
      });
      panelRef = panel;
      if (signal?.aborted || getEpoch() !== startEpoch) panel.forceClose();
      else setActivePanel({ close: () => panel.forceClose(), forceDisposeSync: () => panel.forceDisposeSync() });
      return panel;
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (getEpoch() === startEpoch) setActivePanel(null);
    const activePanel = panelRef as TeaVoiceSetupPanel | null;
    activePanel?.dispose();
    panelRef = null;
  }
}

export async function openVoiceSetupPanel(params: {
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly initialTab?: VoicePanelTab;
  readonly initialNotice?: string;
  readonly deps?: VoiceSetupPanelDeps;
  readonly onStartDictation?: () => void;
  readonly getEpoch: () => number;
  readonly setActivePanel: (handle: VoiceSetupPanelHandle | null) => void;
}): Promise<void> {
  const { ctx, env, deps, onStartDictation, getEpoch, setActivePanel } = params;
  const signal = ctx.signal;
  if (signal?.aborted) return;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.("Interactive /voice setup panel requires TUI mode. Use /voice status or /voice preset <deepseek|groq|openai|siliconflow|local>.", "info");
    return;
  }

  let nextTab: VoicePanelTab = params.initialTab ?? "providers";
  let nextNotice = params.initialNotice;
  const startEpoch = getEpoch();

  while (!signal?.aborted && getEpoch() === startEpoch) {
    const outcome = await mountVoiceSetupRound({
      ctx, env, tab: nextTab, notice: nextNotice, deps, startEpoch, getEpoch, setActivePanel,
    });
    if (signal?.aborted || getEpoch() !== startEpoch || !outcome || outcome.kind === "closed") return;
    if (outcome.kind === "start_dictation") { onStartDictation?.(); return; }
    if (outcome.kind === "pick_polish_model") {
      const picked = await pickVoicePolishModelInteractively(ctx, env);
      nextTab = "behavior";
      nextNotice = picked.message;
    }
  }
}
