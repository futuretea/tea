import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelGroupConfig } from "../../core/config-schema.js";
import { groupModels } from "../../core/config/model-groups.js";
import { renderGroupedModelPicker } from "../../core/tui/model-picker-render.js";
import {
  GroupedModelPickerState,
  type ModelPickerAction,
  type PickerModelItem,
} from "../../core/tui/model-picker-state.js";
import type { FooterThemeAdapter } from "../../core/tui-footer.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

interface PickerUiLike {
  custom?: <T>(
    factory: (
      tui: { requestRender(): void },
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
  private readonly tui: { requestRender(): void };
  private readonly theme: FooterThemeAdapter;
  private readonly done: (action: ModelPickerAction) => void;
  private closed = false;
  private cachedWidth = -1;
  private cachedLines: string[] | null = null;

  constructor(
    state: GroupedModelPickerState,
    tui: { requestRender(): void },
    theme: FooterThemeAdapter,
    done: (action: ModelPickerAction) => void,
  ) {
    this.state = state;
    this.tui = tui;
    this.theme = theme;
    this.done = done;
  }

  forceCancel(): void {
    if (this.closed) return;
    this.closed = true;
    this.done({ kind: "cancel" });
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const action = this.state.handleInput(data);
    this.invalidate();
    if (action) {
      this.closed = true;
      this.done(action);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: { type?: string; wheelDelta?: number }): { handled: boolean } | undefined {
    if (this.closed || event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.state.scrollByDelta(event.wheelDelta);
    this.invalidate();
    this.tui.requestRender();
    return { handled: true };
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    if (this.cachedLines && this.cachedWidth === safeWidth) return this.cachedLines;
    this.cachedWidth = safeWidth;
    this.cachedLines = renderGroupedModelPicker(this.state, safeWidth, this.theme);
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedLines = null;
  }

  dispose(): void {
    this.closed = true;
  }
}

export function listAuthenticatedPickerModels(registry: unknown): PickerModelItem[] {
  const reg = registry as {
    getAll?: () => ReadonlyArray<{ provider?: unknown; id?: unknown; name?: unknown; reasoning?: unknown }>;
    hasConfiguredAuth?: (model: unknown) => boolean;
  } | undefined;
  if (!reg || typeof reg.getAll !== "function") return [];
  const seen = new Set<string>();
  const out: PickerModelItem[] = [];
  for (const raw of reg.getAll()) {
    if (!raw || typeof raw.provider !== "string" || typeof raw.id !== "string") continue;
    const provider = raw.provider.trim();
    const id = raw.id.trim();
    if (!provider || !id) continue;
    if (typeof reg.hasConfiguredAuth === "function" && !reg.hasConfiguredAuth(raw)) continue;
    const ref = `${provider}/${id}`;
    const key = ref.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      provider,
      id,
      ref,
      ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
      ...(typeof raw.reasoning === "boolean" ? { reasoning: raw.reasoning } : {}),
      raw,
    });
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
  return `${bucket.isCustom ? `[${bucket.name}] ${item.ref}` : item.ref}${suffix}`;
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
}): Promise<ModelPickerAction> {
  const { ctx, title, models, customGroups = [], signal } = params;
  if (signal?.aborted || !ctx.hasUI) return { kind: "cancel" };
  const ui = ctx.ui as PickerUiLike | undefined;
  if (!ui) return { kind: "cancel" };

  if (!isInteractiveTuiMode(ctx) || params.preferSelectFallback || typeof ui.custom !== "function") {
    return await openFallbackSelectPicker({
      ui,
      title,
      models,
      customGroups,
      currentModelRef: params.currentModelRef,
      defaultModelRef: params.defaultModelRef,
      allowClear: params.allowClear,
      clearLabel: params.clearLabel,
      signal,
    });
  }

  let compRef: TeaGroupedModelPickerComponent | null = null;
  const onAbort = () => compRef?.forceCancel();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await ui.custom<ModelPickerAction>((tui, theme, _kb, done) => {
      const state = new GroupedModelPickerState({
        title,
        models,
        customGroups,
        currentModelRef: params.currentModelRef,
        defaultModelRef: params.defaultModelRef,
        allowClear: params.allowClear,
        clearLabel: params.clearLabel,
        initialQuery: params.initialQuery,
      });
      const comp = new TeaGroupedModelPickerComponent(state, tui, theme, done);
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

export function parseModelSlashCommand(text: string): { matched: true; query?: string } | { matched: false } {
  const match = MODEL_SLASH_CMD_RE.exec(text.trim());
  if (!match) return { matched: false };
  const query = match[1]?.trim();
  return query ? { matched: true, query } : { matched: true };
}

export function installModelCommandInterceptor(
  editor: { onSubmit?: (text: string) => void },
  onModelCommand: (query?: string) => boolean,
): void {
  let upstream = editor.onSubmit;
  Object.defineProperty(editor, "onSubmit", {
    configurable: true,
    enumerable: true,
    get() {
      if (!upstream) return undefined;
      return (text: string) => {
        const parsed = parseModelSlashCommand(text);
        if (parsed.matched && onModelCommand(parsed.query)) return;
        upstream?.(text);
      };
    },
    set(fn: ((text: string) => void) | undefined) {
      upstream = fn;
    },
  });
}
