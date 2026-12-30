import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import type { EffectsDisplayMode, ModelGroupConfig } from "../../core/config-schema.js";
import { groupModels } from "../../core/config/model-groups.js";
import { isTeaVirtualRouteModel, isVirtualModelLike } from "../../core/config/routing/config.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import {
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolvePositiveTerminalRows,
} from "../../core/tui/action-hint.js";
import {
  type EffortSliderHit,
  type ModelPickerHitMap,
  type ModelPickerTabHit,
  renderGroupedModelPicker,
} from "../../core/tui/model-picker-render.js";
import {
  GroupedModelPickerState,
  type ModelPickerAction,
  type ModelPickerEffortConfig,
  type PickerModelItem,
} from "../../core/tui/model-picker-state.js";
import type { FooterThemeAdapter } from "../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";
import {
  EffortAnimationScheduler,
  isSameEffortSliderHit,
  resolvePickerEffectsMode,
} from "./effort-picker-host.js";

const PICKER_REFRESH_TIMEOUT_MS = 15_000;

export interface ModelPickerRefreshResult {
  readonly models?: readonly PickerModelItem[];
  readonly note?: string;
  readonly error?: string;
}

export type ModelPickerRefresher = (options: {
  readonly force: boolean;
  readonly signal: AbortSignal;
}) => Promise<ModelPickerRefreshResult>;

interface PickerTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

interface PickerUiLike {
  custom?: <T>(
    factory: (
      tui: PickerTuiLike,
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

class TeaGroupedModelPickerComponent {
  focused = false;
  readonly capturesViewportInput = true;
  private readonly state: GroupedModelPickerState;
  private readonly tui: PickerTuiLike;
  private readonly theme: FooterThemeAdapter;
  private readonly done: (action: ModelPickerAction) => void;
  private readonly onRefresh?: ModelPickerRefresher;
  private readonly effectsMode: EffectsDisplayMode;
  private readonly now: () => number;
  private readonly animation: EffortAnimationScheduler;
  private refreshAbort: AbortController | null = null;
  private refreshGen = 0;
  private closed = false;
  private cachedWidth = -1;
  private cachedRows: number | undefined = undefined;
  private cachedLines: string[] | null = null;
  private lastHitMap: ModelPickerHitMap | null = null;
  private lastWindowStart: number | undefined = undefined;
  private hoveredTab: ModelPickerTabHit | undefined = undefined;
  private hoveredEffort: EffortSliderHit | undefined = undefined;

  constructor(
    state: GroupedModelPickerState,
    tui: PickerTuiLike,
    theme: FooterThemeAdapter,
    done: (action: ModelPickerAction) => void,
    onRefresh?: ModelPickerRefresher,
    effectsMode: EffectsDisplayMode = "power",
    now: () => number = Date.now,
  ) {
    this.state = state;
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    this.onRefresh = onRefresh;
    this.effectsMode = effectsMode;
    this.now = now;
    this.animation = new EffortAnimationScheduler(
      () => this.state.snapshot.effort, this.effectsMode, this.now,
      () => { if (!this.closed) { this.invalidate(); this.tui.requestRender(); } },
    );
    this.animation.sync();
    if (onRefresh) void this.triggerRefresh(false);
  }

  private cancelRefresh(): void {
    this.refreshGen += 1;
    this.refreshAbort?.abort();
    this.refreshAbort = null;
  }

  private applyRefreshOutcome(gen: number, res: ModelPickerRefreshResult): void {
    if (this.closed || gen !== this.refreshGen) return;
    if (res.models && res.models.length > 0) {
      this.state.updateModels(res.models);
      this.hoveredTab = undefined;
      this.lastWindowStart = undefined;
    }
    this.state.setStatusMessage(res.error ?? res.note);
  }

  private renderRefreshUpdate(gen: number): void {
    if (this.closed || gen !== this.refreshGen) return;
    this.invalidate();
    this.animation.sync();
    this.tui.requestRender();
  }

  private async triggerRefresh(force: boolean): Promise<void> {
    if (!this.onRefresh || this.closed) return;
    this.cancelRefresh();
    const gen = this.refreshGen;
    const ac = new AbortController();
    this.refreshAbort = ac;
    const timer = setTimeout(() => ac.abort(), PICKER_REFRESH_TIMEOUT_MS);
    timer.unref?.();
    this.state.setStatusMessage(force ? "Refreshing catalogs…" : "Checking updates…");
    this.renderRefreshUpdate(gen);
    try {
      this.applyRefreshOutcome(gen, await this.onRefresh({ force, signal: ac.signal }));
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = sanitizeTerminalInlineText(redactHighConfidenceSecrets(rawMsg).text);
      const msg = force ? `Refresh failed: ${safeMsg}` : undefined;
      this.applyRefreshOutcome(gen, { error: msg });
    } finally {
      clearTimeout(timer);
      if (this.refreshAbort === ac) this.refreshAbort = null;
      this.renderRefreshUpdate(gen);
    }
  }

  forceCancel(): void {
    if (this.closed) return;
    this.closed = true;
    this.animation.dispose();
    this.cancelRefresh();
    this.done({ kind: "cancel" });
  }

  handleInput(data: string): void {
    if (this.closed) return;
    this.hoveredTab = undefined;
    this.hoveredEffort = undefined;
    if (this.onRefresh && matchesKey(data, "ctrl+r")) {
      void this.triggerRefresh(true);
      return;
    }
    const prevSnap = this.state.snapshot;
    const prevGroupName = prevSnap.groups[prevSnap.activeGroupIndex]?.name;
    const prevQuery = prevSnap.query;
    const action = this.state.handleInput(data, this.now());
    const nextSnap = this.state.snapshot;
    const nextGroupName = nextSnap.groups[nextSnap.activeGroupIndex]?.name;
    if (nextSnap.query !== prevQuery || nextGroupName !== prevGroupName) {
      this.lastWindowStart = undefined;
    }
    this.invalidate();
    if (action) {
      this.closed = true;
      this.animation.dispose();
      this.cancelRefresh();
      this.done(action);
      return;
    }
    this.animation.sync();
    this.tui.requestRender();
  }

  private sameTabHit(a: ModelPickerTabHit | undefined, b: ModelPickerTabHit | undefined): boolean {
    if (a === b) return true;
    if (!a || !b || a.kind !== b.kind) return false;
    return a.kind !== "group" || (b.kind === "group" && a.index === b.index);
  }

  private handleHoverMouse(x: number | undefined, y: number | undefined): TuiMouseResultLike | undefined {
    const tabHit = findMouseHit(this.lastHitMap?.tabHits ?? [], x, y);
    const effortHit = tabHit === undefined ? findMouseHit(this.lastHitMap?.effortHits ?? [], x, y) : undefined;
    let changed = false;
    if (!this.sameTabHit(this.hoveredTab, tabHit)) {
      this.hoveredTab = tabHit;
      changed = true;
    }
    if (!isSameEffortSliderHit(this.hoveredEffort, effortHit)) {
      this.hoveredEffort = effortHit;
      changed = true;
    }
    const rowIndex =
      tabHit === undefined && effortHit === undefined && typeof y === "number" ? this.lastHitMap?.rowMap.get(y) : undefined;
    if (rowIndex !== undefined && this.state.hoverRow(rowIndex)) {
      changed = true;
    }
    if (changed) {
      this.invalidate();
      this.animation.sync();
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    return tabHit !== undefined || effortHit !== undefined || rowIndex !== undefined ? { handled: true, render: false } : undefined;
  }

  private handleLeftClick(x: number | undefined, y: number | undefined): TuiMouseResultLike | undefined {
    const tabHit = findMouseHit(this.lastHitMap?.tabHits ?? [], x, y);
    if (tabHit) {
      this.hoveredTab = undefined;
      const switched = tabHit.kind === "group"
        ? this.state.selectGroup(tabHit.index)
        : this.state.stepGroup(tabHit.kind === "prev" ? -1 : 1);
      if (switched) { this.lastWindowStart = undefined; this.invalidate(); this.animation.sync(); this.tui.requestRender(); }
      return { handled: true };
    }
    const effortHit = findMouseHit(this.lastHitMap?.effortHits ?? [], x, y);
    if (effortHit) {
      const changed = effortHit.kind === "level"
        ? this.state.setEffort(effortHit.level, this.now())
        : this.state.stepEffort(effortHit.kind === "prev" ? -1 : 1, this.now());
      if (changed) { this.invalidate(); this.animation.sync(); this.tui.requestRender(); }
      return { handled: true };
    }
    const rowIndex = typeof y === "number" ? this.lastHitMap?.rowMap.get(y) : undefined;
    const action = rowIndex !== undefined ? this.state.activateRow(rowIndex) : null;
    if (!action) return undefined;
    this.closed = true;
    this.animation.dispose();
    this.cancelRefresh();
    this.done(action);
    return { handled: true };
  }

  handleMouse(event: TuiMouseEventLike): TuiMouseResultLike | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      this.hoveredTab = undefined;
      this.hoveredEffort = undefined;
      this.state.scrollByDelta(event.wheelDelta);
      this.invalidate();
      this.animation.sync();
      this.tui.requestRender();
      return { handled: true };
    }
    if (isPointerHoverOrPress(event)) return this.handleHoverMouse(event.x, event.y);
    return isLeftClick(event) ? this.handleLeftClick(event.x, event.y) : undefined;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const terminalRows = resolvePositiveTerminalRows(this.tui.terminal?.rows, process.stdout.rows);
    if (this.cachedLines && this.cachedWidth === safeWidth && this.cachedRows === terminalRows) {
      return this.cachedLines;
    }
    this.cachedWidth = safeWidth;
    this.cachedRows = terminalRows;
    this.cachedLines = renderGroupedModelPicker(this.state, safeWidth, this.theme, {
      terminalRows,
      hoveredTab: this.hoveredTab,
      hoveredEffort: this.hoveredEffort,
      effectsMode: this.effectsMode,
      nowMs: this.now(),
      windowStart: this.lastWindowStart,
      onWindowStart: (start) => { this.lastWindowStart = start; },
      onHitMap: (map) => { this.lastHitMap = map; },
    });
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedLines = null;
  }

  dispose(): void {
    this.closed = true;
    this.animation.dispose();
    this.cancelRefresh();
  }
}

export function createModelRegistryRefresher(
  registry: unknown,
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly excludeVirtual?: boolean; readonly allowTeaVirtualRoutes?: boolean },
): ModelPickerRefresher | undefined {
  const reg = registry as {
    refresh?: (opts?: { force?: boolean; signal?: AbortSignal }) => Promise<{ aborted?: boolean; errors?: ReadonlyMap<string, unknown> } | undefined>;
  } | undefined;
  if (env.PI_OFFLINE || typeof reg?.refresh !== "function") return undefined;
  return async ({ force, signal }) => {
    const beforeCount = listAuthenticatedPickerModels(registry, options).length;
    const res = await reg.refresh!({ force, signal });
    const models = listAuthenticatedPickerModels(registry, options);
    if (res?.aborted) return { models, ...(force ? { error: "Refresh timed out" } : {}) };
    const errCount = res?.errors instanceof Map ? res.errors.size : 0;
    if (errCount > 0) {
      const names = [...res!.errors!.keys()]
        .slice(0, 3)
        .map((name) => sanitizeTerminalInlineText(name))
        .join(", ");
      return { models, error: `Refresh warning (${names})` };
    }
    if (force) return { models, note: `Refreshed (${models.length})` };
    if (models.length !== beforeCount) return { models, note: `Updated (${models.length})` };
    return { models };
  };
}

interface PickerModelRegistryLike {
  getAll?: () => ReadonlyArray<{ provider?: unknown; id?: unknown; name?: unknown; reasoning?: unknown }>;
  hasConfiguredAuth?: (model: unknown) => boolean;
}

function isVirtualModelAllowedInPicker(
  raw: unknown,
  excludeVirtual: boolean,
  allowTeaVirtualRoutes: boolean,
): boolean {
  if (!isVirtualModelLike(raw)) return true;
  if (allowTeaVirtualRoutes) return isTeaVirtualRouteModel(raw);
  return !excludeVirtual;
}

function toAuthenticatedPickerModelItem(
  raw: { provider?: unknown; id?: unknown; name?: unknown; reasoning?: unknown } | undefined,
  reg: PickerModelRegistryLike,
  excludeVirtual: boolean,
  allowTeaVirtualRoutes: boolean,
): PickerModelItem | null {
  if (!raw || typeof raw.provider !== "string" || typeof raw.id !== "string") return null;
  if (!isVirtualModelAllowedInPicker(raw, excludeVirtual, allowTeaVirtualRoutes)) return null;
  const provider = raw.provider.trim();
  const id = raw.id.trim();
  if (!provider || !id) return null;
  if (typeof reg.hasConfiguredAuth === "function" && !reg.hasConfiguredAuth(raw)) return null;
  return {
    provider,
    id,
    ref: `${provider}/${id}`,
    ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
    ...(typeof raw.reasoning === "boolean" ? { reasoning: raw.reasoning } : {}),
    raw,
  };
}

export function listAuthenticatedPickerModels(
  registry: unknown,
  options?: { readonly excludeVirtual?: boolean; readonly allowTeaVirtualRoutes?: boolean },
): PickerModelItem[] {
  const reg = registry as PickerModelRegistryLike | undefined;
  if (!reg || typeof reg.getAll !== "function") return [];
  const excludeVirtual = Boolean(options?.excludeVirtual);
  const allowTeaVirtualRoutes = Boolean(options?.allowTeaVirtualRoutes);
  const seen = new Set<string>();
  const out: PickerModelItem[] = [];
  for (const raw of reg.getAll()) {
    const item = toAuthenticatedPickerModelItem(raw, reg, excludeVirtual, allowTeaVirtualRoutes);
    if (!item) continue;
    const key = item.ref.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function formatFallbackModelOptionLabel(
  item: PickerModelItem,
  bucket: { name: string; isCustom: boolean },
  curLower: string | undefined,
  defLower: string | undefined,
): string {
  const refLower = item.ref.toLowerCase();
  const tags: string[] = [];
  if (curLower && refLower === curLower) tags.push("current");
  if (defLower && refLower === defLower) tags.push("default");
  const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
  const safeRef = sanitizeTerminalInlineText(item.ref);
  const safeGroup = sanitizeTerminalInlineText(bucket.name);
  return `${bucket.isCustom ? `[${safeGroup}] ${safeRef}` : safeRef}${suffix}`;
}

async function openFallbackSelectPicker(params: {
  ui: PickerUiLike;
  title: string;
  models: readonly PickerModelItem[];
  customGroups: readonly ModelGroupConfig[];
  currentModelRef?: string;
  defaultModelRef?: string;
  allowClear?: boolean;
  clearLabel?: string;
  signal?: AbortSignal;
}): Promise<ModelPickerAction> {
  const { ui, title, models, customGroups, currentModelRef, defaultModelRef, allowClear, clearLabel, signal } = params;
  if (typeof ui.select !== "function" || signal?.aborted) return { kind: "cancel" };
  const clearText = clearLabel ?? "(clear override — inherit default)";
  const byLabel = new Map<string, PickerModelItem>();
  const options: string[] = allowClear ? [clearText] : [];
  const curLower = currentModelRef?.toLowerCase();
  const defLower = defaultModelRef?.toLowerCase();
  for (const bucket of groupModels(models, customGroups)) {
    for (const item of bucket.models) {
      const label = formatFallbackModelOptionLabel(item, bucket, curLower, defLower);
      if (byLabel.has(label)) continue;
      byLabel.set(label, item);
      options.push(label);
    }
  }
  const chosen = await ui.select(title, options, { signal });
  if (!chosen || signal?.aborted) return { kind: "cancel" };
  if (allowClear && chosen === clearText) return { kind: "clear" };
  const normalizedChosen = chosen.replace(/^\[[^\]]+\]\s+/, "").replace(/\s+\([^)]+\)$/, "");
  const hit = byLabel.get(chosen) ?? models.find((m) => m.ref === chosen || m.ref === normalizedChosen);
  return hit ? { kind: "select", item: hit } : { kind: "cancel" };
}

export async function openGroupedModelPicker(params: {
  ctx: ExtensionContext;
  title: string;
  models: readonly PickerModelItem[];
  customGroups?: readonly ModelGroupConfig[];
  currentModelRef?: string;
  defaultModelRef?: string;
  allowClear?: boolean;
  clearLabel?: string;
  initialQuery?: string;
  signal?: AbortSignal;
  preferSelectFallback?: boolean;
  onRefresh?: ModelPickerRefresher;
  effort?: ModelPickerEffortConfig;
  effectsMode?: EffectsDisplayMode;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): Promise<ModelPickerAction> {
  const { ctx, title, models, customGroups = [], signal, onRefresh } = params;
  if (signal?.aborted || !ctx.hasUI) return { kind: "cancel" };
  const ui = ctx.ui as PickerUiLike | undefined;
  if (!ui) return { kind: "cancel" };

  if (!isInteractiveTuiMode(ctx) || params.preferSelectFallback || typeof ui.custom !== "function") {
    return await openFallbackSelectPicker({
      ui, title, models, customGroups,
      currentModelRef: params.currentModelRef,
      defaultModelRef: params.defaultModelRef,
      allowClear: params.allowClear,
      clearLabel: params.clearLabel,
      signal,
    });
  }

  const effectsMode = params.effectsMode ?? resolvePickerEffectsMode(ctx.cwd, params.env);
  const now = params.now ?? Date.now;
  let compRef: TeaGroupedModelPickerComponent | null = null;
  const onAbort = () => compRef?.forceCancel();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await ui.custom<ModelPickerAction>((tui, theme, _kb, done) => {
      const state = new GroupedModelPickerState({
        title, models, customGroups,
        currentModelRef: params.currentModelRef,
        defaultModelRef: params.defaultModelRef,
        allowClear: params.allowClear,
        clearLabel: params.clearLabel,
        initialQuery: params.initialQuery,
        canRefresh: Boolean(onRefresh),
        effort: params.effort,
      });
      const comp = new TeaGroupedModelPickerComponent(state, tui, theme, done, onRefresh, effectsMode, now);
      compRef = comp;
      if (signal?.aborted) comp.forceCancel();
      return comp;
    });
    if (signal?.aborted || !result) return { kind: "cancel" };
    return result;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    const active = compRef as TeaGroupedModelPickerComponent | null;
    active?.dispose();
    compRef = null;
  }
}

const MODEL_SLASH_CMD_RE = /^\/model(?:\s+([\s\S]*))?$/;
const CHANGELOG_SLASH_CMD_RE = /^\/changelog(?:\s+([\s\S]*))?$/;

export function parseModelSlashCommand(text: string): { matched: true; query?: string } | { matched: false } {
  const match = MODEL_SLASH_CMD_RE.exec(text.trim());
  if (!match) return { matched: false };
  const query = match[1]?.trim();
  return query ? { matched: true, query } : { matched: true };
}

export function parseChangelogSlashCommand(text: string): { matched: true; query?: string } | { matched: false } {
  const match = CHANGELOG_SLASH_CMD_RE.exec(text.trim());
  if (!match) return { matched: false };
  const query = match[1]?.trim();
  return query ? { matched: true, query } : { matched: true };
}

export function installModelCommandInterceptor(
  editor: { onSubmit?: (text: string) => void },
  onModelCommand?: (query?: string) => boolean,
  onChangelogCommand?: (query?: string) => boolean,
): void {
  let upstream = editor.onSubmit;
  Object.defineProperty(editor, "onSubmit", {
    configurable: true,
    enumerable: true,
    get() {
      if (!upstream) return undefined;
      return (text: string) => {
        if (onModelCommand) {
          const parsedModel = parseModelSlashCommand(text);
          if (parsedModel.matched && onModelCommand(parsedModel.query)) return;
        }
        if (onChangelogCommand) {
          const parsedChangelog = parseChangelogSlashCommand(text);
          if (parsedChangelog.matched && onChangelogCommand(parsedChangelog.query)) return;
        }
        upstream?.(text);
      };
    },
    set(fn: ((text: string) => void) | undefined) {
      upstream = fn;
    },
  });
}
