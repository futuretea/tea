import type {
  PromptSuggestionConfig,
  PromptSuggestionInlineMode,
  PromptSuggestionSwitchMode,
} from "../config-schema.js";
import { updateJsonObjectFileLocked } from "../fs-atomic.js";

export type PromptSuggestionConfigTarget = "shared" | "local";

export const PROMPT_SUGGESTION_ENV_VAR = "TEA_PROMPT_SUGGESTIONS";

export interface PromptSuggestionConfigUpdate {
  readonly enabled?: boolean;
  readonly mode?: PromptSuggestionSwitchMode;
  readonly inline?: PromptSuggestionInlineMode;
  readonly model?: string | null;
}

export interface ResolvedPromptSuggestionMode {
  readonly mode: PromptSuggestionSwitchMode;
  readonly source: "env" | "config";
  readonly envRaw?: string;
}

export interface PersistPromptSuggestionResult {
  readonly ok: true;
  readonly target: PromptSuggestionConfigTarget;
  readonly configPath: string;
}

export interface PersistPromptSuggestionError {
  readonly ok: false;
  readonly target: PromptSuggestionConfigTarget;
  readonly configPath: string;
  readonly error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizePromptSuggestionSwitchMode(raw: unknown): PromptSuggestionSwitchMode | undefined {
  if (typeof raw === "boolean") return raw ? "on" : "off";
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "on" || norm === "auto" || norm === "1" || norm === "true") return "on";
  if (norm === "manual") return "manual";
  if (norm === "off" || norm === "0" || norm === "false") return "off";
  return undefined;
}

export function normalizePromptSuggestionInlineMode(raw: unknown): PromptSuggestionInlineMode | undefined {
  if (typeof raw === "boolean") return raw ? "auto" : "off";
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "auto" || norm === "on" || norm === "1" || norm === "true") return "auto";
  if (norm === "local") return "local";
  if (norm === "off" || norm === "0" || norm === "false") return "off";
  return undefined;
}

export function resolveEffectivePromptSuggestionInlineMode(
  config: Pick<PromptSuggestionConfig, "inline">,
): PromptSuggestionInlineMode {
  return normalizePromptSuggestionInlineMode(config.inline) ?? "auto";
}

export function resolveEffectivePromptSuggestionMode(
  config: Pick<PromptSuggestionConfig, "enabled" | "mode">,
  env?: NodeJS.ProcessEnv,
): ResolvedPromptSuggestionMode {
  const rawEnv = env?.[PROMPT_SUGGESTION_ENV_VAR];
  if (typeof rawEnv === "string" && rawEnv.trim().length > 0) {
    const envMode = normalizePromptSuggestionSwitchMode(rawEnv);
    if (envMode) return { mode: envMode, source: "env", envRaw: rawEnv.trim() };
  }
  const configMode = normalizePromptSuggestionSwitchMode(config.mode);
  if (configMode) return { mode: configMode, source: "config" };
  return { mode: config.enabled ? "on" : "off", source: "config" };
}

export function mergePromptSuggestionConfig(target: PromptSuggestionConfig, raw: unknown): void {
  if (!isRecord(raw)) return;
  const rawMode = typeof raw.mode === "string" ? normalizePromptSuggestionSwitchMode(raw.mode) : undefined;
  if (rawMode === "on") {
    target.enabled = true;
    delete target.mode;
  } else if (rawMode === "manual") {
    target.enabled = false;
    target.mode = "manual";
  } else if (rawMode === "off") {
    target.enabled = false;
    delete target.mode;
  } else if (typeof raw.enabled === "boolean") {
    target.enabled = raw.enabled;
    delete target.mode;
  }
  if (typeof raw.model === "string") {
    const trimmed = raw.model.trim();
    if (trimmed) target.model = trimmed;
    else delete target.model;
  } else if (raw.model === null) {
    delete target.model;
  }
  const rawInline = normalizePromptSuggestionInlineMode(raw.inline);
  if (rawInline === "auto") {
    delete target.inline;
  } else if (rawInline) {
    target.inline = rawInline;
  } else if (raw.inline === null) {
    delete target.inline;
  }
}

function applyPromptSuggestionPatch(
  root: Record<string, unknown>,
  target: PromptSuggestionConfigTarget,
  update: PromptSuggestionConfigUpdate,
): void {
  const existing = isRecord(root.promptSuggestion) ? { ...root.promptSuggestion } : {};
  if (update.mode === "on") {
    existing.enabled = true;
    delete existing.mode;
  } else if (update.mode === "manual") {
    existing.enabled = false;
    existing.mode = "manual";
  } else if (update.mode === "off") {
    existing.enabled = false;
    delete existing.mode;
  } else if (typeof update.enabled === "boolean") {
    existing.enabled = update.enabled;
    delete existing.mode;
  }
  if (update.inline !== undefined) {
    if (update.inline === "auto" && target === "shared") delete existing.inline;
    else existing.inline = update.inline;
  }
  if (update.model === null) {
    if (target === "local") existing.model = null;
    else delete existing.model;
  } else if (typeof update.model === "string") {
    const trimmed = update.model.trim();
    if (trimmed) existing.model = trimmed;
    else if (target === "local") existing.model = null;
    else delete existing.model;
  }
  if (Object.keys(existing).length === 0) {
    delete root.promptSuggestion;
  } else {
    root.promptSuggestion = existing;
  }
}

export async function persistPromptSuggestionConfig(
  configPath: string,
  target: PromptSuggestionConfigTarget,
  update: PromptSuggestionConfigUpdate,
): Promise<PersistPromptSuggestionResult | PersistPromptSuggestionError> {
  const res = await updateJsonObjectFileLocked({
    filePath: configPath,
    mutate: (current) => {
      const next: Record<string, unknown> = { ...current };
      applyPromptSuggestionPatch(next, target, update);
      return { next, result: undefined };
    },
  });
  if (!res.ok) return { ok: false, target, configPath, error: res.error };
  return { ok: true, target, configPath };
}
