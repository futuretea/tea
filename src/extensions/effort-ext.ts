import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../core/config-layers.js";
import {
  persistDefaultPiModel,
  persistDefaultPiThinkingLevel,
  readPersistedPiDefaults,
} from "../core/config/default-model-store.js";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../core/config-schema.js";
import { isInteractiveTuiMode } from "./session/branch-state.js";

const EFFORT_USAGE = "Usage: /effort [<level> | status | help]";
const SESSION_ONLY_OPTION = "Current session only";
const SAVE_TO_CONFIG_OPTION = "Save to settings.json (default)";

interface EffortAwareModel {
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>>;
}

interface SelectUiLike {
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
    (ctx.ui as SelectUiLike | undefined)?.notify?.(message, level);
    return true;
  } catch {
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
        safeNotify(ctx, `Main session effort: ${detail} (saved to ${res.settingsPath})`, "info");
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
  const ui = ctx.ui as SelectUiLike | undefined;
  if (!isInteractiveTuiMode(ctx) || typeof ui?.select !== "function") {
    safeNotify(ctx, `Main session effort: ${current} (available: ${available.join(", ")})`, "info");
    return;
  }
  const options = available.map((level) => (level === current ? `${level} (current)` : level));
  const picked = await ui.select(`Main session effort (current: ${current})`, options, { signal });
  if (!picked || signal.aborted) return;
  const chosen = picked.split(" ")[0] ?? "";
  if (isKnownEffort(chosen)) {
    await applyMainEffort(pi, ctx, chosen, env, signal);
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
  if (normalized === "help" || normalized === "-h" || normalized === "--help") {
    safeNotify(ctx, `${EFFORT_USAGE} (available: ${available.join(", ")})`, "info");
    return;
  }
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
  // Skip prompt if Pi's Ctrl+S just updated in-memory defaults synchronously, or if disk already holds this default.
  if (inMemoryChanged && currentInMemoryKey === selectedKey) return;
  const disk = readPersistedPiDefaults(resolveTeaHome(env));
  if (disk.defaultProvider === provider && disk.defaultModel === id) return;

  await withPromptSignal(async (signal) => {
    const save = await promptSaveToPiSettings(ctx, `Save ${selectedKey} to config as default model?`, signal);
    if (!save || signal.aborted) return;
    const result = await persistDefaultPiModel(resolveTeaHome(env), provider, id);
    if (result.ok) {
      safeNotify(ctx, `Saved default model: ${result.provider}/${result.modelId} (${result.settingsPath})`, "info");
    } else {
      safeNotify(ctx, `Failed to save default model: ${result.error}`, "warning");
    }
  });
}

export function registerEffortExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  let completionEfforts: SubagentEffort[] = [...VALID_SUBAGENT_EFFORTS];
  let activePromptAbort: AbortController | null = null;
  const lastInMemoryDefault: { initialized: boolean; key: string | undefined } = {
    initialized: false,
    key: undefined,
  };

  const cancelActivePrompt = () => {
    activePromptAbort?.abort();
    activePromptAbort = null;
  };

  const withPromptSignal = async (fn: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    cancelActivePrompt();
    const ac = new AbortController();
    activePromptAbort = ac;
    try {
      await fn(ac.signal);
    } finally {
      if (activePromptAbort === ac) activePromptAbort = null;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    cancelActivePrompt();
    lastInMemoryDefault.initialized = true;
    lastInMemoryDefault.key = readInMemoryDefaultModelKey(pi);
    completionEfforts = resolveAvailableMainEfforts(ctx.model as EffortAwareModel | undefined);
  });
  pi.on("session_tree", () => cancelActivePrompt());
  pi.on("session_shutdown", () => cancelActivePrompt());

  pi.on("model_select", async (event, ctx) => {
    completionEfforts = resolveAvailableMainEfforts(event.model as EffortAwareModel | undefined);
    await handleModelSelectPrompt({ pi, ctx, env, event, lastInMemoryDefault, withPromptSignal });
  });

  pi.registerCommand("effort", {
    description: "Set main session reasoning effort (alias for /thinking): /effort [<level> | status]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const candidates: Array<{ value: string; label: string; description: string }> = [
        ...completionEfforts.map((level) => ({
          value: level,
          label: level,
          description: "Set main session effort",
        })),
        { value: "status", label: "status", description: "Show current main session effort" },
        { value: "help", label: "help", description: "Show /effort usage" },
      ];
      const filtered = candidates.filter((item) => item.value.startsWith(needle));
      return filtered.length > 0 ? filtered : null;
    },
    async handler(args, ctx) {
      await withPromptSignal((signal) => handleEffortCommand(pi, args, ctx, env, signal));
    },
  });
}
