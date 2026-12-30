import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { TUI_OPEN_EFFORT_PICKER_EVENT, TUI_OPEN_MODEL_PICKER_EVENT } from "../core/config/display-config.js";
import {
  persistDefaultPiThinkingLevel,
  readPersistedPiDefaults,
} from "../core/config/default-model-store.js";
import { isVirtualModelLike } from "../core/config/routing/config.js";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../core/guard/secret-redact.js";
import type { PickerModelItem } from "../core/tui/model-picker-state.js";
import {
  persistMainModelAndEffort,
  persistSelectedDefaultModelWithLeaderSync,
  syncDeclaredTeamLeaderEffortIfPresent,
} from "./router/team/leader-sync.js";
import { PROGRAMMATIC_MODEL_SWITCH_EVENT } from "./plan/plan-handoff.js";
import { isInteractiveTuiMode, readSelectedModel } from "./session/branch-state.js";
import { openEffortPicker } from "./tui/effort-picker-host.js";
import {
  createModelRegistryRefresher,
  listAuthenticatedPickerModels,
  openGroupedModelPicker,
} from "./tui/model-picker-host.js";
import { parseModelSubcommand, runModelRefreshFlow, runModelSyncFlow } from "./tui/model-sync-flow.js";

const EFFORT_USAGE = "Usage: /effort [<level> | status | help]";
const SESSION_ONLY_OPTION = "Current session only";
const SAVE_TO_CONFIG_OPTION = "Save to settings.json (default)";

interface EffortAwareModel {
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>>;
}

interface SelectUiLike {
  custom?: unknown;
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

export function resolveAvailableMainEfforts(model: EffortAwareModel | undefined): SubagentEffort[] {
  if (!model) return [...VALID_SUBAGENT_EFFORTS];
  if (!model.reasoning) return ["off"];
  return VALID_SUBAGENT_EFFORTS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function isKnownEffort(value: string): value is SubagentEffort {
  return (VALID_SUBAGENT_EFFORTS as readonly string[]).includes(value);
}

function safeNotify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): boolean {
  try {
    const safeMessage = sanitizeTerminalInlineText(redactHighConfidenceSecrets(message).text);
    (ctx.ui as SelectUiLike | undefined)?.notify?.(safeMessage, level);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

async function promptSaveToPiSettings(
  ctx: ExtensionContext,
  title: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!isInteractiveTuiMode(ctx)) return false;
  const ui = ctx.ui as SelectUiLike | undefined;
  if (typeof ui?.select !== "function") return false;
  try {
    const chosen = await ui.select(title, [SESSION_ONLY_OPTION, SAVE_TO_CONFIG_OPTION], { signal });
    return !signal.aborted && chosen === SAVE_TO_CONFIG_OPTION;
  } catch {
    return false;
  }
}

async function applyMainEffort(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  level: SubagentEffort,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  pi.setThinkingLevel(level);
  const applied = pi.getThinkingLevel();
  const detail = applied === level ? applied : `${applied} (clamped from ${level})`;

  const diskDefaults = readPersistedPiDefaults(resolveTeaHome(env));
  if (isKnownEffort(applied) && diskDefaults.defaultThinkingLevel !== applied) {
    const save = await promptSaveToPiSettings(ctx, `Save effort "${applied}" to config as default?`, signal);
    if (save) {
      const res = await persistDefaultPiThinkingLevel(resolveTeaHome(env), applied);
      if (res.ok) {
        const syncErr = await syncDeclaredTeamLeaderEffortIfPresent(resolveTeaHome(env), env, applied);
        if (syncErr) {
          safeNotify(ctx, `Main session effort: ${detail} (saved to ${res.settingsPath}, but failed to sync team.leader: ${syncErr})`, "warning");
        } else {
          safeNotify(ctx, `Main session effort: ${detail} (saved to ${res.settingsPath})`, "info");
        }
      } else {
        safeNotify(ctx, `Main session effort: ${detail} (failed to save: ${res.error})`, "warning");
      }
      return;
    }
  }
  safeNotify(ctx, `Main session effort: ${detail}`, "info");
}

async function pickMainEffortInteractively(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  current: string,
  available: readonly SubagentEffort[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  if (available.length <= 1) {
    safeNotify(ctx, `Main session model does not support adjustable effort (fixed at ${available[0] ?? current}).`, "info");
    return;
  }
  const ui = ctx.ui as SelectUiLike | undefined;
  const canOpenPicker = typeof ui?.custom === "function" || typeof ui?.select === "function";
  if (!isInteractiveTuiMode(ctx) || !canOpenPicker) {
    safeNotify(ctx, `Main session effort: ${current} (available: ${available.join(", ")})`, "info");
    return;
  }
  const modelRef = resolveCurrentModelRef(ctx);
  const title = modelRef ? `Main Session Effort (${modelRef})` : `Main session effort (current: ${current})`;
  const picked = await openEffortPicker({
    ctx,
    title,
    available,
    currentEffort: current,
    signal,
    env,
  });
  if (picked.kind === "select" && !signal.aborted) {
    await applyMainEffort(pi, ctx, picked.effort, env, signal);
  }
}

async function handleEffortCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const available = resolveAvailableMainEfforts(ctx.model as EffortAwareModel | undefined);
  const current = pi.getThinkingLevel();
  const tokens = args.trim().split(/\s+/).filter(Boolean);

  if (tokens.length === 1) {
    const normalized = (tokens[0] ?? "").toLowerCase();
    if (normalized === "help" || normalized === "-h" || normalized === "--help") {
      safeNotify(ctx, `${EFFORT_USAGE} (available: ${available.join(", ")})`, "info");
      return;
    }
  }

  if (isVirtualModelLike(ctx.model)) {
    const model = ctx.model as { provider?: unknown; id?: unknown };
    const ref = `${String(model.provider ?? "tea")}/${String(model.id ?? "route")}`;
    safeNotify(
      ctx,
      `Reasoning effort for virtual route "${ref}" is managed per route tier. Use /route pin primary|economy|auto to override.`,
      "info",
    );
    return;
  }

  if (tokens.length === 0) {
    await pickMainEffortInteractively(pi, ctx, current, available, env, signal);
    return;
  }
  if (tokens.length > 1) {
    safeNotify(ctx, `${EFFORT_USAGE} (available: ${available.join(", ")})`, "warning");
    return;
  }

  const raw = tokens[0] ?? "";
  const normalized = raw.toLowerCase();
  if (normalized === "status") {
    safeNotify(ctx, `Main session effort: ${current} (available: ${available.join(", ")})`, "info");
    return;
  }

  const matched = available.find((level) => level === normalized);
  if (!matched) {
    const reason = isKnownEffort(normalized)
      ? `Effort "${normalized}" is not supported by the current model.`
      : `Unknown effort level "${raw}".`;
    safeNotify(ctx, `${reason} Available: ${available.join(", ")}.`, "warning");
    return;
  }

  await applyMainEffort(pi, ctx, matched, env, signal);
}

function readInMemoryDefaultModelKey(pi: ExtensionAPI): string | undefined {
  if (typeof pi.getSettings !== "function") return undefined;
  try {
    const settings = pi.getSettings() as { defaultProvider?: unknown; defaultModel?: unknown } | undefined;
    const provider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
    const id = typeof settings?.defaultModel === "string" ? settings.defaultModel.trim() : "";
    return provider && id ? `${provider}/${id}` : undefined;
  } catch {
    return undefined;
  }
}

async function handleModelSelectPrompt(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  event: { source?: string; model?: { provider?: unknown; id?: unknown } };
  lastInMemoryDefault: { initialized: boolean; key: string | undefined };
  withPromptSignal: (fn: (signal: AbortSignal) => Promise<void>) => Promise<void>;
}): Promise<void> {
  const { pi, ctx, env, event, lastInMemoryDefault, withPromptSignal } = params;
  const currentInMemoryKey = readInMemoryDefaultModelKey(pi);
  const inMemoryChanged = lastInMemoryDefault.initialized && currentInMemoryKey !== lastInMemoryDefault.key;
  lastInMemoryDefault.initialized = true;
  lastInMemoryDefault.key = currentInMemoryKey;

  if (event.source !== "set" || !isInteractiveTuiMode(ctx)) return;
  const provider = typeof event.model?.provider === "string" ? event.model.provider.trim() : "";
  const id = typeof event.model?.id === "string" ? event.model.id.trim() : "";
  if (!provider || !id) return;

  const selectedKey = `${provider}/${id}`;
  if (inMemoryChanged && currentInMemoryKey === selectedKey) return;
  const disk = readPersistedPiDefaults(resolveTeaHome(env));
  if (disk.defaultProvider === provider && disk.defaultModel === id) return;

  await withPromptSignal(async (signal) => {
    const save = await promptSaveToPiSettings(ctx, `Save ${selectedKey} to config as default model?`, signal);
    if (!save || signal.aborted) return;
    const saved = await persistSelectedDefaultModelWithLeaderSync(env, provider, id);
    safeNotify(ctx, saved.message, saved.level);
  });
}

async function cascadeMainEffortSelection(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  item: PickerModelItem,
  available: readonly SubagentEffort[],
  signal: AbortSignal,
): Promise<{ cancelled: boolean; applied: string }> {
  const current = pi.getThinkingLevel();
  const ui = ctx.ui as SelectUiLike | undefined;
  if (available.length <= 1 || typeof ui?.select !== "function") {
    return { cancelled: false, applied: current };
  }
  const options = available.map((level) => (level === current ? `${level} (current)` : level));
  const picked = await ui.select(`Select effort for ${item.ref}`, options, { signal });
  if (!picked || signal.aborted) return { cancelled: true, applied: pi.getThinkingLevel() };
  const chosen = picked.split(" ")[0] ?? "";
  if (isKnownEffort(chosen)) pi.setThinkingLevel(chosen);
  return { cancelled: false, applied: pi.getThinkingLevel() };
}

function loadCustomModelGroupsSafe(teaHome: string, cwd: string | undefined, env: NodeJS.ProcessEnv) {
  try {
    return resolveEffectiveConfigCached(teaHome, cwd ?? process.cwd(), env).effective.models.groups;
  } catch {
    return [];
  }
}

function resolveCurrentModelRef(ctx: ExtensionContext): string | undefined {
  const m = readSelectedModel(ctx);
  return typeof m?.provider === "string" && typeof m?.id === "string" ? `${m.provider}/${m.id}` : undefined;
}

async function promptSaveMainModelAndEffort(params: {
  ctx: ExtensionContext;
  teaHome: string;
  env: NodeJS.ProcessEnv;
  item: PickerModelItem;
  appliedEffort: string;
  supportsEffort: boolean;
  signal: AbortSignal;
}): Promise<void> {
  const { ctx, teaHome, env, item, appliedEffort, supportsEffort, signal } = params;
  const suffix = supportsEffort ? ` · effort: ${appliedEffort}` : "";
  const disk = readPersistedPiDefaults(teaHome);
  const modelDiffers = disk.defaultProvider !== item.provider || disk.defaultModel !== item.id;
  const effortDiffers = supportsEffort && isKnownEffort(appliedEffort) && disk.defaultThinkingLevel !== appliedEffort;
  if (!modelDiffers && !effortDiffers) {
    safeNotify(ctx, `Model: ${item.ref}${suffix}`, "info");
    return;
  }
  const title = supportsEffort
    ? `Save ${item.ref} (effort: ${appliedEffort}) to settings.json?`
    : `Save ${item.ref} to settings.json?`;
  const save = await promptSaveToPiSettings(ctx, title, signal);
  if (!save || signal.aborted) {
    safeNotify(ctx, `Model: ${item.ref}${suffix}`, "info");
    return;
  }
  const saved = await persistMainModelAndEffort(teaHome, env, item, appliedEffort, supportsEffort, isKnownEffort);
  if (saved.ok) {
    safeNotify(ctx, `Model: ${item.ref}${suffix} (saved to ${saved.settingsPath})`, "info");
  } else {
    safeNotify(ctx, `Model: ${item.ref}${suffix} (failed to save: ${saved.error})`, "warning");
  }
}

function resolvePickerEffortsForItem(item: PickerModelItem): SubagentEffort[] {
  return isVirtualModelLike(item.raw)
    ? ["off"]
    : resolveAvailableMainEfforts(item.raw as EffortAwareModel | undefined);
}

async function applyPickedMainEffort(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  item: PickerModelItem;
  pickedEffort?: SubagentEffort;
  effortHandled?: boolean;
  available: readonly SubagentEffort[];
  signal: AbortSignal;
}): Promise<{ cancelled: boolean; applied: string }> {
  const { pi, ctx, item, pickedEffort, effortHandled, available, signal } = params;
  if (!effortHandled) {
    return await cascadeMainEffortSelection(pi, ctx, item, available, signal);
  }
  if (available.length > 1 && pickedEffort && available.includes(pickedEffort)) {
    pi.setThinkingLevel(pickedEffort);
  }
  return { cancelled: false, applied: pi.getThinkingLevel() };
}

function resolveInitialMainPickerEffort(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  teaHome: string,
): SubagentEffort | undefined {
  const selected = readSelectedModel(ctx);
  const activeSupportsEffort =
    selected !== undefined
    && !isVirtualModelLike(selected)
    && resolveAvailableMainEfforts(selected as EffortAwareModel).length > 1;
  if (activeSupportsEffort) {
    const current = pi.getThinkingLevel();
    return isKnownEffort(current) ? current : undefined;
  }
  const persisted = readPersistedPiDefaults(teaHome).defaultThinkingLevel;
  return persisted && isKnownEffort(persisted) ? persisted : undefined;
}

function resolvePersistedDefaultModelRef(teaHome: string): string | undefined {
  const disk = readPersistedPiDefaults(teaHome);
  return disk.defaultProvider && disk.defaultModel ? `${disk.defaultProvider}/${disk.defaultModel}` : undefined;
}

async function switchMainModelSuppressed(
  pi: ExtensionAPI,
  rawModel: unknown,
  suppressModelSelectRef: { count: number },
): Promise<boolean> {
  suppressModelSelectRef.count += 1;
  try {
    return await pi.setModel(rawModel as Parameters<ExtensionAPI["setModel"]>[0]);
  } finally {
    suppressModelSelectRef.count = Math.max(0, suppressModelSelectRef.count - 1);
  }
}

async function openMainModelAndEffortFlow(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  initialQuery?: string;
  signal: AbortSignal;
  suppressModelSelectRef: { count: number };
}): Promise<void> {
  const { pi, ctx, env, initialQuery, signal, suppressModelSelectRef } = params;
  if (!isInteractiveTuiMode(ctx)) return;
  const sub = parseModelSubcommand(initialQuery);
  if (sub.kind === "refresh") { await runModelRefreshFlow({ ctx, env, signal }); return; }
  if (sub.kind === "sync") { await runModelSyncFlow({ ctx, env, providerArg: sub.provider, signal }); return; }

  const registry = ctx.modelRegistry;
  const models = listAuthenticatedPickerModels(registry);
  if (models.length === 0) {
    const error = registry.getError?.();
    safeNotify(ctx, error ? `Model registry error: ${error}` : "No models available. Use /login to connect a provider.", "warning");
    return;
  }

  const teaHome = resolveTeaHome(env);
  const picked = await openGroupedModelPicker({
    ctx, title: "Select Model", models,
    customGroups: loadCustomModelGroupsSafe(teaHome, ctx.cwd, env),
    currentModelRef: resolveCurrentModelRef(ctx),
    defaultModelRef: resolvePersistedDefaultModelRef(teaHome),
    initialQuery: sub.query, signal,
    onRefresh: createModelRegistryRefresher(registry, env),
    effort: {
      initialEffort: resolveInitialMainPickerEffort(pi, ctx, teaHome),
      resolveEfforts: resolvePickerEffortsForItem,
      fixedReason: (item) => (isVirtualModelLike(item.raw) ? "managed by route" : undefined),
    },
    env,
  });
  if (picked.kind !== "select" || signal.aborted) return;

  if (!(await switchMainModelSuppressed(pi, picked.item.raw, suppressModelSelectRef))) {
    safeNotify(ctx, `Failed to switch model to ${picked.item.ref} (check provider auth).`, "warning");
    return;
  }

  const available = resolvePickerEffortsForItem(picked.item);
  const supportsEffort = available.length > 1;
  const effortStep = await applyPickedMainEffort({
    pi, ctx, item: picked.item, pickedEffort: picked.effort, effortHandled: picked.effortHandled, available, signal,
  });
  if (effortStep.cancelled || signal.aborted) {
    safeNotify(ctx, `Model: ${picked.item.ref}${supportsEffort ? ` · effort: ${effortStep.applied}` : ""}`, "info");
    return;
  }
  await promptSaveMainModelAndEffort({
    ctx, teaHome, env, item: picked.item, appliedEffort: effortStep.applied, supportsEffort, signal,
  });
}

function buildEffortCompletions(prefix: string, efforts: readonly SubagentEffort[]) {
  if (prefix.includes(" ")) return null;
  const needle = prefix.trim().toLowerCase();
  const candidates = [
    ...efforts.map((level) => ({ value: level, label: level, description: "Set main session effort" })),
    { value: "status", label: "status", description: "Show current main session effort" },
    { value: "help", label: "help", description: "Show /effort usage" },
  ];
  const filtered = candidates.filter((item) => item.value.startsWith(needle));
  return filtered.length > 0 ? filtered : null;
}

export type MainModelCommandHandler = (ctx: ExtensionContext, initialQuery?: string) => boolean;

function bindEffortPickerEvents(
  pi: ExtensionAPI,
  canOpen: () => boolean,
  onOpenModel: (ctx: ExtensionContext) => void,
  onOpenEffort: (ctx: ExtensionContext) => void,
): () => void {
  if (typeof pi.events?.on !== "function") return () => {};
  const listen = (channel: string, handler: (ctx: ExtensionContext) => void) => {
    const unsub = pi.events.on(channel, (payload: unknown) => {
      const ctx = (payload as { ctx?: ExtensionContext } | null)?.ctx;
      if (ctx && canOpen()) handler(ctx);
    });
    return typeof unsub === "function" ? unsub : null;
  };
  const u1 = listen(TUI_OPEN_MODEL_PICKER_EVENT, onOpenModel);
  const u2 = listen(TUI_OPEN_EFFORT_PICKER_EVENT, onOpenEffort);
  return () => { u1?.(); u2?.(); };
}

function bindProgrammaticSwitchListener(
  pi: ExtensionAPI,
  suppressModelSelectRef: { count: number },
): (() => void) | undefined {
  const events = pi.events as { on?: (name: string, fn: (payload: unknown) => void) => (() => void) | void } | undefined;
  const maybeUnsub = events?.on?.(PROGRAMMATIC_MODEL_SWITCH_EVENT, (payload: unknown) => {
    const active = Boolean((payload as { active?: unknown } | undefined)?.active);
    suppressModelSelectRef.count = active
      ? suppressModelSelectRef.count + 1
      : Math.max(0, suppressModelSelectRef.count - 1);
  });
  return typeof maybeUnsub === "function" ? maybeUnsub : undefined;
}

export function registerEffortExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): MainModelCommandHandler {
  let completionEfforts: SubagentEffort[] = [...VALID_SUBAGENT_EFFORTS];
  let activePromptAbort: AbortController | null = null;
  let ownPromptDepth = 0;
  let otherPromptDepth = 0;
  let unsubFooterPickers: (() => void) | null = null;
  let unsubProgrammaticSwitch: (() => void) | undefined;
  const suppressModelSelectRef = { count: 0 };
  const lastInMemoryDefault: { initialized: boolean; key: string | undefined } = { initialized: false, key: undefined };

  const cancelActivePrompt = () => { activePromptAbort?.abort(); activePromptAbort = null; };
  const withPromptSignal = async (fn: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    cancelActivePrompt();
    const ac = new AbortController();
    activePromptAbort = ac;
    ownPromptDepth += 1;
    try { await fn(ac.signal); } finally {
      ownPromptDepth = Math.max(0, ownPromptDepth - 1);
      if (activePromptAbort === ac) activePromptAbort = null;
    }
  };
  const triggerMainModelFlow: MainModelCommandHandler = (ctx, initialQuery) => {
    if (!isInteractiveTuiMode(ctx)) return false;
    void withPromptSignal((signal) =>
      openMainModelAndEffortFlow({ pi, ctx, env, initialQuery, signal, suppressModelSelectRef }),
    ).catch((err) => { safeNotify(ctx, `Model selection failed: ${err instanceof Error ? err.message : String(err)}`, "warning"); });
    return true;
  };
  const ensureListenersBound = () => {
    if (!unsubFooterPickers) {
      unsubFooterPickers = bindEffortPickerEvents(pi, () => ownPromptDepth === 0 && otherPromptDepth === 0, (ctx) => { triggerMainModelFlow(ctx); }, (ctx) => {
        if (!isInteractiveTuiMode(ctx)) return;
        void withPromptSignal((signal) => handleEffortCommand(pi, "", ctx, env, signal)).catch((err) => {
          safeNotify(ctx, `Effort selection failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
        });
      });
    }
    if (!unsubProgrammaticSwitch) unsubProgrammaticSwitch = bindProgrammaticSwitchListener(pi, suppressModelSelectRef);
  };
  ensureListenersBound();

  pi.on("ui_prompt_start", () => { if (ownPromptDepth === 0) otherPromptDepth += 1; });
  pi.on("ui_prompt_end", () => { if (otherPromptDepth > 0) otherPromptDepth -= 1; });
  pi.on("session_start", (_event, ctx) => {
    otherPromptDepth = 0; cancelActivePrompt(); ensureListenersBound();
    lastInMemoryDefault.initialized = true;
    lastInMemoryDefault.key = readInMemoryDefaultModelKey(pi);
    completionEfforts = resolveAvailableMainEfforts(ctx.model as EffortAwareModel | undefined);
  });
  pi.on("session_tree", () => { otherPromptDepth = 0; cancelActivePrompt(); });
  pi.on("session_shutdown", () => {
    otherPromptDepth = 0; cancelActivePrompt();
    unsubFooterPickers?.(); unsubFooterPickers = null;
    unsubProgrammaticSwitch?.(); unsubProgrammaticSwitch = undefined;
  });
  pi.on("model_select", async (event, ctx) => {
    completionEfforts = resolveAvailableMainEfforts(event.model as EffortAwareModel | undefined);
    if (suppressModelSelectRef.count > 0) return;
    await handleModelSelectPrompt({ pi, ctx, env, event, lastInMemoryDefault, withPromptSignal });
  });

  pi.registerCommand("effort", {
    description: "Set main session reasoning effort (alias for /thinking): /effort [<level> | status]",
    getArgumentCompletions: (prefix) => buildEffortCompletions(prefix, completionEfforts),
    async handler(args, ctx) {
      await withPromptSignal((signal) => handleEffortCommand(pi, args, ctx, env, signal));
    },
  });
  return triggerMainModelFlow;
}
