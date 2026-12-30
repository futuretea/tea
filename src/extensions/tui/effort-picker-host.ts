import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type EffectsDisplayMode, type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { DEFAULT_EFFECTS_MODE, isTerminalColorDisabled, resolveEffectiveEffectsState } from "../../core/config/display-config.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type MouseHitBox,
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  renderFittedActionHints,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import {
  type EffortPickerAction,
  EffortPickerState,
  type ModelPickerEffortSnapshot,
} from "../../core/tui/effort/picker-state.js";
import {
  type EffortSliderHit,
  getEffortAnimationNextDelayMs,
  renderEffortPanelBottomRule,
  renderEffortPanelDivider,
  renderEffortSliderLine,
  renderEffortTelemetryStage,
} from "../../core/tui/model-picker-render.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

export { type EffortPickerAction, EffortPickerState };

const COMPACT_EFFORT_LABELS: Readonly<Record<SubagentEffort, string>> = {
  off: "off",
  minimal: "min",
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

export function isSameEffortSliderHit(a: EffortSliderHit | undefined, b: EffortSliderHit | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind !== "level" || (b.kind === "level" && a.level === b.level);
}

export function resolvePickerEffectsMode(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EffectsDisplayMode {
  if (isTerminalColorDisabled(env)) return "off";
  try {
    const display = resolveEffectiveConfigCached(resolveTeaHome(env), cwd ?? process.cwd(), env).effective.display;
    return resolveEffectiveEffectsState(display, env).mode;
  } catch {
    return DEFAULT_EFFECTS_MODE;
  }
}

/**
 * Coordinates unref'd animation ticks for effort pulse & Claude Code rainbow shimmer.
 * Runs zero timers when effects are muted or the active effort tier is static.
 */
export class EffortAnimationScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduledDelayMs: number | null = null;
  private disposed = false;

  constructor(
    private readonly getEffort: () => ModelPickerEffortSnapshot | undefined,
    private readonly effectsMode: EffectsDisplayMode,
    private readonly now: () => number,
    private readonly onTick: () => void,
  ) {}

  sync(): void {
    if (this.disposed) return;
    const delay = getEffortAnimationNextDelayMs(this.getEffort(), this.effectsMode, this.now());
    if (delay === null) {
      this.stop();
      return;
    }
    if (this.timer !== null) {
      if (this.scheduledDelayMs !== null && delay < this.scheduledDelayMs) {
        this.stop();
      } else {
        return;
      }
    }
    this.scheduledDelayMs = delay;
    const handle = setTimeout(() => {
      this.timer = null;
      this.scheduledDelayMs = null;
      if (this.disposed) return;
      this.onTick();
      this.sync();
    }, delay);
    handle.unref?.();
    this.timer = handle;
  }

  stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduledDelayMs = null;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }
}

interface EffortPanelRenderOptions {
  readonly effectsMode?: EffectsDisplayMode;
  readonly nowMs?: number;
  readonly terminalRows?: number;
  readonly hoveredHit?: EffortSliderHit;
  readonly onHits?: (hits: readonly MouseHitBox<EffortSliderHit>[]) => void;
}

function renderEffortScaleStrip(params: {
  readonly state: EffortPickerState;
  readonly width: number;
  readonly row: number;
  readonly theme: FooterThemeAdapter;
  readonly hoveredHit?: EffortSliderHit;
}): { readonly line?: string; readonly hits: readonly MouseHitBox<EffortSliderHit>[] } {
  const { state, width, row, theme, hoveredHit } = params;
  if (width < 40 || state.available.length <= 1) return { hits: [] };
  const indent = width >= 44 ? "          " : "         ";
  const useCompact = width < 64;
  const labels = state.available.map((lvl) => (useCompact ? COMPACT_EFFORT_LABELS[lvl] : lvl));
  const chips = state.available.map((lvl, i) => (lvl === state.selectedEffort ? `[${labels[i]}]` : labels[i]!));
  const plainWidth = indent.length + chips.join(" · ").length;
  if (plainWidth > width) return { hits: [] };

  const hits: MouseHitBox<EffortSliderHit>[] = [];
  const parts: string[] = [indent];
  let cursorX = indent.length;
  for (let i = 0; i < state.available.length; i += 1) {
    if (i > 0) {
      parts.push(theme.fg("dim", " · "));
      cursorX += 3;
    }
    const level = state.available[i]!;
    const chip = chips[i]!;
    const hit: EffortSliderHit = { kind: "level", level };
    const isSelected = level === state.selectedEffort;
    const isCurrent = level === state.currentEffort;
    const hovered = isSameEffortSliderHit(hoveredHit, hit);
    if (isSelected) parts.push(theme.bold(theme.fg("accent", chip)));
    else if (hovered) parts.push(theme.fg("text", chip));
    else if (isCurrent) parts.push(theme.fg("success", chip));
    else parts.push(theme.fg("dim", chip));
    hits.push({ row, startX: cursorX, endX: cursorX + chip.length, value: hit });
    cursorX += chip.length;
  }
  const line = parts.join("");
  return { line: measureVisibleWidth(line) <= width ? line : truncateAnsiToWidth(line, width, ""), hits };
}

export function renderEffortPickerPanel(
  state: EffortPickerState,
  width: number,
  theme: FooterThemeAdapter,
  options?: EffortPanelRenderOptions,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return [];
  const effort = state.effortSnapshot;
  const topDivider = renderEffortPanelDivider({
    title: sanitizeTerminalInlineText(state.title),
    width: safeWidth,
    theme,
    effort,
    effectsMode: options?.effectsMode,
    nowMs: options?.nowMs,
  });
  const lines: string[] = [topDivider, ""];
  const telemetryLines = renderEffortTelemetryStage({
    effort,
    width: safeWidth,
    theme,
    effectsMode: options?.effectsMode,
    nowMs: options?.nowMs,
    terminalRows: options?.terminalRows,
  });
  const slider = renderEffortSliderLine({
    effort,
    width: safeWidth,
    row: lines.length,
    theme,
    effectsMode: options?.effectsMode,
    nowMs: options?.nowMs,
    hoveredHit: options?.hoveredHit,
    hasTelemetryStage: telemetryLines.length > 0,
  });
  lines.push(slider.line);
  const hits: MouseHitBox<EffortSliderHit>[] = [...slider.hits];
  if (telemetryLines.length > 0) lines.push(...telemetryLines);
  const strip = renderEffortScaleStrip({
    state,
    width: safeWidth,
    row: lines.length,
    theme,
    hoveredHit: options?.hoveredHit,
  });
  if (strip.line !== undefined) {
    lines.push(strip.line);
    hits.push(...strip.hits);
  }
  options?.onHits?.(hits);

  const adjustable = state.available.length > 1;
  const hintItems: ActionHintItem[] = [
    ...(adjustable ? [{ key: "←→", label: "adjust", priority: "primary" as const }] : []),
    ...(adjustable ? [{ key: `1-${state.available.length}`, label: "jump", priority: "optional" as const }] : []),
    ...(state.allowClear ? [{ key: "c", label: "clear", priority: adjustable ? ("secondary" as const) : ("primary" as const) }] : []),
    { key: "Enter", label: "apply", priority: "primary" },
    { key: "Esc", label: "cancel", priority: "primary" },
  ];
  const bottomRule = renderEffortPanelBottomRule({
    width: safeWidth,
    theme,
    effort,
    effectsMode: options?.effectsMode,
    nowMs: options?.nowMs,
  });
  lines.push("", renderFittedActionHints(hintItems, safeWidth, theme), bottomRule);
  return lines;
}

interface EffortPickerTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

interface EffortPickerUiLike {
  custom?: <T>(
    factory: (
      tui: EffortPickerTuiLike,
      theme: FooterThemeAdapter,
      kb: unknown,
      done: (value: T) => void,
    ) => {
      focused?: boolean;
      capturesViewportInput?: boolean;
      render(width: number): string[];
      handleInput(data: string): void;
      invalidate(): void;
      dispose?: () => void;
    },
  ) => Promise<T | undefined>;
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
}

class TeaEffortPickerComponent {
  focused = false;
  readonly capturesViewportInput = true;
  private readonly state: EffortPickerState;
  private readonly tui: EffortPickerTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly done: (action: EffortPickerAction) => void;
  private readonly effectsMode: EffectsDisplayMode;
  private readonly now: () => number;
  private readonly animation: EffortAnimationScheduler;
  private closed = false;
  private cachedWidth = -1;
  private cachedRows: number | undefined = undefined;
  private cachedLines: string[] | null = null;
  private lastHits: readonly MouseHitBox<EffortSliderHit>[] = [];
  private hoveredHit: EffortSliderHit | undefined = undefined;

  constructor(params: {
    readonly state: EffortPickerState;
    readonly tui: EffortPickerTuiLike;
    readonly theme: FooterThemeAdapter;
    readonly done: (action: EffortPickerAction) => void;
    readonly effectsMode: EffectsDisplayMode;
    readonly now: () => number;
  }) {
    this.state = params.state;
    this.tui = params.tui;
    this.theme = params.theme;
    this.done = params.done;
    this.effectsMode = params.effectsMode;
    this.now = params.now;
    this.animation = new EffortAnimationScheduler(
      () => this.state.effortSnapshot,
      this.effectsMode,
      this.now,
      () => {
        if (this.closed) return;
        this.invalidate();
        this.tui.requestRender();
      },
    );
    this.animation.sync();
  }

  forceCancel(): void {
    if (this.closed) return;
    this.closed = true;
    this.animation.dispose();
    this.done({ kind: "cancel" });
  }

  handleInput(data: string): void {
    if (this.closed) return;
    this.hoveredHit = undefined;
    const action = this.state.handleInput(data, this.now());
    this.invalidate();
    if (action) {
      this.closed = true;
      this.animation.dispose();
      this.done(action);
      return;
    }
    this.animation.sync();
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      this.hoveredHit = undefined;
      if (this.state.step(event.wheelDelta > 0 ? 1 : -1, this.now())) {
        this.invalidate();
        this.animation.sync();
        this.tui.requestRender();
      }
      return { handled: true };
    }
    if (isPointerHoverOrPress(event)) {
      const hit = findMouseHit(this.lastHits, event.x, event.y);
      if (!isSameEffortSliderHit(this.hoveredHit, hit)) {
        this.hoveredHit = hit;
        this.invalidate();
        this.tui.requestRender();
        return { handled: true, render: true };
      }
      return hit !== undefined ? { handled: true, render: false } : undefined;
    }
    if (!isLeftClick(event)) return undefined;
    const hit = findMouseHit(this.lastHits, event.x, event.y);
    if (!hit) return undefined;
    const changed =
      hit.kind === "level"
        ? this.state.selectLevel(hit.level, this.now())
        : this.state.step(hit.kind === "prev" ? -1 : 1, this.now());
    if (changed) {
      this.invalidate();
      this.animation.sync();
      this.tui.requestRender();
    }
    return { handled: true };
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    if (this.cachedLines && this.cachedWidth === safeWidth && this.cachedRows === terminalRows) return this.cachedLines;
    this.cachedWidth = safeWidth;
    this.cachedRows = terminalRows;
    this.cachedLines = renderEffortPickerPanel(this.state, safeWidth, this.theme, {
      effectsMode: this.effectsMode,
      nowMs: this.now(),
      terminalRows,
      hoveredHit: this.hoveredHit,
      onHits: (hits) => { this.lastHits = hits; },
    });
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedLines = null;
  }

  dispose(): void {
    this.closed = true;
    this.animation.dispose();
  }
}

async function openFallbackEffortSelect(params: {
  readonly ui: EffortPickerUiLike;
  readonly title: string;
  readonly available: readonly SubagentEffort[];
  readonly currentEffort?: string;
  readonly allowClear?: boolean;
  readonly clearLabel?: string;
  readonly signal?: AbortSignal;
}): Promise<EffortPickerAction> {
  const { ui, title, available, currentEffort, allowClear, clearLabel, signal } = params;
  if (typeof ui.select !== "function" || signal?.aborted) return { kind: "cancel" };
  const normCurrent = currentEffort?.trim().toLowerCase();
  const clearText = clearLabel ?? "(clear override — inherit default)";
  const options = available.map((lvl) => (normCurrent && lvl === normCurrent ? `${lvl} (current)` : lvl));
  const list = allowClear ? [clearText, ...options] : options;
  const chosen = await ui.select(title, list, { signal });
  if (!chosen || signal?.aborted) return { kind: "cancel" };
  if (allowClear && chosen === clearText) return { kind: "clear" };
  const parsed = chosen.split(" ")[0] ?? chosen;
  return (VALID_SUBAGENT_EFFORTS as readonly string[]).includes(parsed)
    ? { kind: "select", effort: parsed as SubagentEffort }
    : { kind: "cancel" };
}

export async function openEffortPicker(params: {
  readonly ctx: ExtensionContext;
  readonly title: string;
  readonly available: readonly SubagentEffort[];
  readonly currentEffort?: string;
  readonly allowClear?: boolean;
  readonly clearLabel?: string;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly effectsMode?: EffectsDisplayMode;
  readonly now?: () => number;
  readonly preferSelectFallback?: boolean;
}): Promise<EffortPickerAction> {
  const { ctx, title, available, currentEffort, allowClear, clearLabel, signal } = params;
  if (signal?.aborted || !ctx.hasUI) return { kind: "cancel" };
  const ui = ctx.ui as EffortPickerUiLike | undefined;
  if (!ui) return { kind: "cancel" };

  if (!isInteractiveTuiMode(ctx) || params.preferSelectFallback || typeof ui.custom !== "function") {
    return await openFallbackEffortSelect({ ui, title, available, currentEffort, allowClear, clearLabel, signal });
  }

  const normCurrent = currentEffort?.trim().toLowerCase();
  const knownCurrent = (VALID_SUBAGENT_EFFORTS as readonly string[]).includes(normCurrent ?? "")
    ? (normCurrent as SubagentEffort)
    : undefined;
  const effectsMode = params.effectsMode ?? resolvePickerEffectsMode(ctx.cwd, params.env);
  const now = params.now ?? Date.now;

  let compRef: TeaEffortPickerComponent | null = null;
  const onAbort = () => compRef?.forceCancel();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await ui.custom<EffortPickerAction>((tui, theme, _kb, done) => {
      const state = new EffortPickerState({
        title,
        available,
        currentEffort: knownCurrent,
        allowClear,
        clearLabel,
      });
      const comp = new TeaEffortPickerComponent({ state, tui, theme, done, effectsMode, now });
      compRef = comp;
      if (signal?.aborted) comp.forceCancel();
      return comp;
    });
    if (signal?.aborted || !result) return { kind: "cancel" };
    return result;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    const active = compRef as TeaEffortPickerComponent | null;
    active?.dispose();
    compRef = null;
  }
}
