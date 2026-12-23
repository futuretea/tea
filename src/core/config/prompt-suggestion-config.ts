import type { PromptSuggestionConfig } from "../config-schema.js";
import { updateJsonObjectFileLocked } from "../fs-atomic.js";

export type PromptSuggestionConfigTarget = "shared" | "local";

export interface PromptSuggestionConfigUpdate {
  readonly enabled?: boolean;
  readonly model?: string | null;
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

export function mergePromptSuggestionConfig(target: PromptSuggestionConfig, raw: unknown): void {
  if (!isRecord(raw)) return;
  if (typeof raw.enabled === "boolean") {
    target.enabled = raw.enabled;
  }
  if (typeof raw.model === "string") {
    const trimmed = raw.model.trim();
    if (trimmed) target.model = trimmed;
    else delete target.model;
  } else if (raw.model === null) {
    delete target.model;
  }
}

function applyPromptSuggestionPatch(
  root: Record<string, unknown>,
  target: PromptSuggestionConfigTarget,
  update: PromptSuggestionConfigUpdate,
): void {
  const existing = isRecord(root.promptSuggestion) ? { ...root.promptSuggestion } : {};
  if (typeof update.enabled === "boolean") {
    existing.enabled = update.enabled;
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
