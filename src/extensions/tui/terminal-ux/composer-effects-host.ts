import { decodePrintableKey } from "@earendil-works/pi-tui";
import type { EffectsDisplayMode, EffectsPreset } from "../../../core/config-schema.js";
import type { PowerBurstKind } from "../../../core/config/display-config.js";
import {
  type TypingEffectSnapshot,
  TypingEffectTracker,
  computeComposerCursorBorderColumn,
  evaluateWorkingGlintProgress,
  extractCursorMarkerBorderColumn,
  getNextWorkingGlintDelayMs,
  renderAnimatedTopBorderHairline,
} from "../../../core/tui/terminal-ux.js";
import { measureVisibleWidth } from "../../../core/tui/tui-primitives.js";
import { PowerModeEngine } from "./power-mode-engine.js";
import { type PowerModeTheme, decoratePowerEditorLines } from "./power-mode-render.js";

const MIN_POWER_SKY_WIDTH = 12;
export const MIN_POWER_SKY_ROWS = 18;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface PromptEffectsState {
  readonly mode: EffectsDisplayMode;
  readonly preset: EffectsPreset;
  readonly onSceneInput?: (event: "type" | "erase" | "submit") => void;
}

export interface DecorateComposerRenderParams {
  readonly lines: string[];
  readonly bottomIdx: number;
  readonly width: number;
  readonly terminalRows?: number;
  readonly gutterWidth: number;
  readonly topBorderPlain: string;
  readonly topBorderInset: number;
  readonly bottomBorderPlain: string;
  readonly bottomBorderInset: number;
  readonly baseBorderColor: "borderMuted" | "warning" | "accent";
  readonly hasGhostOverlay: boolean;
  readonly nowMs: number;
  readonly theme: PowerModeTheme | undefined;
  readonly subtleSnapshot: TypingEffectSnapshot | null;
}

function countGraphemes(text: string): number {
  let count = 0;
  for (const _seg of GRAPHEME_SEGMENTER.segment(text)) count += 1;
  return count;
}

function countInsertedGraphemes(beforeText: string, afterText: string): number {
  if (afterText.length <= beforeText.length) return 0;
  return Math.max(0, Math.min(4, countGraphemes(afterText) - countGraphemes(beforeText)));
}

/**
 * Coordinates both `subtle` hairline/prompt effects and Form B `power` mode
 * (particle sky, combo meter, OKLCH ink glow, and Todo fireworks bursts)
 * for `TeaPromptEditor` and `TeaBtwOverlay`, owning timer scheduling and disposal.
 */
export class ComposerEffectsHost {
  private readonly typingEffects = new TypingEffectTracker();
  private readonly powerMode = new PowerModeEngine();
  private readonly getEffectsState: () => PromptEffectsState;
  private readonly isFocused: () => boolean;
  private readonly now: () => number;
  private readonly requestRender: () => void;
  private effectTimer: ReturnType<typeof setTimeout> | null = null;
  private working = false;
  private workingStartedAtMs = 0;

  constructor(params: {
    readonly getEffectsState: () => PromptEffectsState;
    readonly isFocused?: () => boolean;
    readonly now: () => number;
    readonly requestRender: () => void;
  }) {
    this.getEffectsState = params.getEffectsState;
    this.isFocused = params.isFocused ?? (() => true);
    this.now = params.now;
    this.requestRender = params.requestRender;
  }

  dispose(): void {
    if (this.effectTimer !== null) {
      clearTimeout(this.effectTimer);
      this.effectTimer = null;
    }
    this.working = false;
    this.typingEffects.reset();
    this.powerMode.reset();
  }

  private isWorkingGlintActive(): boolean {
    const effects = this.getEffectsState();
    return this.working && this.isFocused() && effects.mode !== "off" && effects.onSceneInput === undefined;
  }

  setWorking(active: boolean): void {
    if (active === this.working) {
      if (this.isWorkingGlintActive() && this.effectTimer === null) this.scheduleFrame();
      return;
    }
    this.working = active;
    if (active) {
      this.workingStartedAtMs = this.now();
      if (this.isWorkingGlintActive()) {
        this.requestRender();
        this.scheduleFrame();
      }
      return;
    }
    this.requestRender();
    this.scheduleFrame();
  }

  triggerPowerBurst(kind: PowerBurstKind, renderWidth: number): void {
    if (this.getEffectsState().mode !== "power") return;
    this.powerMode.spawnTodoBurst(kind, renderWidth || 80, this.now());
    this.requestRender();
    this.scheduleFrame();
  }

  observeSubmit(renderWidth: number): void {
    const { mode, onSceneInput } = this.getEffectsState();
    if (mode === "off") return;
    onSceneInput?.("submit");
    const nowMs = this.now();
    if (mode === "power") this.powerMode.spawnSubmitBurst(renderWidth || 80, nowMs);
    else this.typingEffects.triggerSubmitSweep(nowMs);
    this.scheduleFrame();
  }

  observeKeystroke(params: {
    readonly input?: string;
    readonly beforeText: string;
    readonly afterText: string;
    readonly lineBeforeCursor: string;
    readonly renderWidth: number;
    readonly gutterWidth: number;
    readonly paddingX: number;
    readonly minBorderInsetWidth: number;
  }): void {
    const { mode, onSceneInput } = this.getEffectsState();
    if (mode === "off") return;
    if (onSceneInput && params.input) {
      const key = decodePrintableKey(params.input) ?? params.input;
      if (params.afterText.length < params.beforeText.length) onSceneInput("erase");
      else if (/^[^\x00-\x1f\x7f]$/u.test(key)) onSceneInput("type");
    }
    const borderCol = computeComposerCursorBorderColumn({
      visualCol: measureVisibleWidth(params.lineBeforeCursor),
      renderWidth: params.renderWidth,
      gutterWidth: params.gutterWidth,
      paddingX: params.paddingX,
      minBorderInsetWidth: params.minBorderInsetWidth,
      lineBeforeCursor: params.lineBeforeCursor,
    });
    const inset = params.renderWidth >= params.minBorderInsetWidth || params.renderWidth === 0 ? 1 : 0;
    const nowMs = this.now();
    if (mode === "power") {
      this.powerMode.spawnKeystroke({
        cursorCol: borderCol + inset,
        nowMs,
        insertedGraphemes: countInsertedGraphemes(params.beforeText, params.afterText),
      });
    } else {
      this.typingEffects.triggerKeystroke(borderCol, nowMs);
    }
    this.scheduleFrame();
  }

  resolvePromptSnapshot(focused: boolean, nowMs: number): TypingEffectSnapshot | null {
    const mode = this.getEffectsState().mode;
    if (!focused || mode === "off") return null;
    if (mode === "subtle") return this.typingEffects.getSnapshot(nowMs);
    const sweep = this.powerMode.getSweepProgress(nowMs);
    if (sweep !== null) return { kind: "sweep", progress: sweep };
    const impact = this.powerMode.getImpactSnapshot(nowMs);
    if (!impact) return null;
    return { kind: "pulse", intensity: impact.progress < 0.5 ? "bright" : "soft", cursorCol: impact.cursorCol };
  }

  private decorateSubtleTopBorder(
    params: DecorateComposerRenderParams,
    activeSnapshot: TypingEffectSnapshot | null,
  ): { readonly lines: string[]; readonly skyRow: null } {
    if (!activeSnapshot || !params.theme || !params.topBorderPlain || params.lines.length === 0) {
      return { lines: params.lines, skyRow: null };
    }
    const liveCol = activeSnapshot.kind === "pulse"
      ? extractCursorMarkerBorderColumn(params.lines, params.bottomIdx, params.gutterWidth, params.topBorderInset)
      : undefined;
    const snapshot: TypingEffectSnapshot =
      activeSnapshot.kind === "pulse" && liveCol !== undefined
        ? { ...activeSnapshot, cursorCol: liveCol }
        : activeSnapshot;
    const styled = renderAnimatedTopBorderHairline({
      plainBorder: params.topBorderPlain,
      baseColor: params.baseBorderColor,
      snapshot,
      theme: params.theme,
    });
    const out = [...params.lines];
    out[0] = params.topBorderInset > 0 ? ` ${styled} ` : styled;
    return { lines: out, skyRow: null };
  }

  decorateRender(params: DecorateComposerRenderParams): { readonly lines: string[]; readonly skyRow: string | null } {
    const effects = this.getEffectsState();
    const glintActive = this.isWorkingGlintActive();
    if (glintActive && this.effectTimer === null) this.scheduleFrame();
    const workingGlint = glintActive
      ? evaluateWorkingGlintProgress(params.nowMs, this.workingStartedAtMs)
      : null;
    if (effects.mode === "power" && params.gutterWidth > 0 && params.width >= MIN_POWER_SKY_WIDTH) {
      const res = decoratePowerEditorLines({
        lines: params.lines, bottomIdx: params.bottomIdx, width: params.width, gutterWidth: params.gutterWidth,
        topBorderPlain: params.topBorderPlain, topBorderInset: params.topBorderInset,
        bottomBorderPlain: params.bottomBorderPlain, bottomBorderInset: params.bottomBorderInset,
        baseBorderColor: params.baseBorderColor, hasGhostOverlay: params.hasGhostOverlay,
        workingGlintProgress: workingGlint, engine: this.powerMode, preset: effects.preset,
        nowMs: params.nowMs, theme: params.theme,
      });
      const includeSky = params.terminalRows === undefined || params.terminalRows >= MIN_POWER_SKY_ROWS;
      return { lines: res.lines, skyRow: includeSky ? res.skyRow : null };
    }
    if (effects.mode === "off") return { lines: params.lines, skyRow: null };
    const activeSnapshot: TypingEffectSnapshot | null =
      params.subtleSnapshot ?? (workingGlint !== null ? { kind: "glint", progress: workingGlint } : null);
    return this.decorateSubtleTopBorder(params, activeSnapshot);
  }

  private scheduleFrame(): void {
    if (this.effectTimer !== null) {
      clearTimeout(this.effectTimer);
      this.effectTimer = null;
    }
    const mode = this.getEffectsState().mode;
    if (mode === "off") {
      this.typingEffects.reset();
      this.powerMode.reset();
      return;
    }
    const nowMs = this.now();
    const baseDelay = mode === "power" ? this.powerMode.getNextFrameDelayMs(nowMs) : this.typingEffects.getNextFrameDelayMs(nowMs);
    const glintDelay = this.isWorkingGlintActive() ? getNextWorkingGlintDelayMs(nowMs, this.workingStartedAtMs) : null;
    const delay =
      baseDelay !== null && glintDelay !== null
        ? Math.min(baseDelay, glintDelay)
        : (baseDelay ?? glintDelay);
    if (delay === null) return;
    this.effectTimer = setTimeout(() => {
      this.effectTimer = null;
      if (this.getEffectsState().mode === "off") {
        this.typingEffects.reset();
        this.powerMode.reset();
      }
      this.requestRender();
      if (this.getEffectsState().mode !== "off") this.scheduleFrame();
    }, delay);
    this.effectTimer.unref?.();
  }
}
