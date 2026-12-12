import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  VALID_SUBAGENT_EFFORTS,
  resolveLocalConfigPath,
  resolveSharedConfigPath,
  type SubagentEffort,
} from "./config-layers.js";
import { acquireFileLockWithBackoff, atomicWriteJsonFile, createIfMissingAtomicWx } from "./fs-atomic.js";

export type SubagentConfigTarget = "shared" | "local";

export type SubagentConfigUpdate =
  | { kind: "model"; scope: "default"; value: string | null }
  | { kind: "model"; scope: "role"; role: string; value: string | null }
  | { kind: "model"; scope: "all"; value: null }
  | { kind: "effort"; scope: "default"; value: SubagentEffort | null }
  | { kind: "effort"; scope: "role"; role: string; value: SubagentEffort | null }
  | { kind: "effort"; scope: "all"; value: null };

export interface PersistSubagentConfigResult {
  ok: true;
  target: SubagentConfigTarget;
  configPath: string;
}

export interface PersistSubagentConfigError {
  ok: false;
  target: SubagentConfigTarget;
  configPath: string;
  error: string;
}

const SAFE_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_EFFORT_SET = new Set<string>(VALID_SUBAGENT_EFFORTS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeProfileName(name: string): boolean {
  return SAFE_PROFILE_NAME_RE.test(name) && !name.includes("..") && !FORBIDDEN_KEYS.has(name);
}

function validateAndNormalizeUpdate(
  update: SubagentConfigUpdate,
): { ok: true; normalized: SubagentConfigUpdate } | { ok: false; error: string } {
  if (update.scope === "role") {
    const role = typeof update.role === "string" ? update.role.trim() : "";
    if (!isSafeProfileName(role)) {
      return { ok: false, error: `Invalid subagent profile name "${String(update.role)}".` };
    }
    if (update.value === null) {
      return { ok: true, normalized: { ...update, role } };
    }
  }

  if (update.value === null) {
    return { ok: true, normalized: update };
  }

  if (update.kind === "model") {
    const trimmed = typeof update.value === "string" ? update.value.trim() : "";
    if (!trimmed) return { ok: false, error: "Subagent model value must be a non-empty string." };
    return {
      ok: true,
      normalized:
        update.scope === "role"
          ? { kind: "model", scope: "role", role: update.role.trim(), value: trimmed }
          : { kind: "model", scope: "default", value: trimmed },
    };
  }

  const effort = typeof update.value === "string" ? update.value.trim().toLowerCase() : "";
  if (!VALID_EFFORT_SET.has(effort)) {
    return {
      ok: false,
      error: `Invalid subagent effort "${String(update.value)}". Expected one of: ${VALID_SUBAGENT_EFFORTS.join(", ")}.`,
    };
  }
  return {
    ok: true,
    normalized:
      update.scope === "role"
        ? { kind: "effort", scope: "role", role: update.role.trim(), value: effort as SubagentEffort }
        : { kind: "effort", scope: "default", value: effort as SubagentEffort },
  };
}

function resolveWritableConfigTarget(
  rawPath: string,
): { ok: true; writablePath: string; exists: boolean } | { ok: false; error: string } {
  let lst;
  try {
    lst = lstatSync(rawPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, writablePath: rawPath, exists: false };
    }
    return { ok: false, error: `Failed to inspect ${rawPath}: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (lst.isSymbolicLink()) {
    let realTarget: string;
    try {
      realTarget = realpathSync(rawPath);
    } catch (err) {
      return {
        ok: false,
        error: `Refusing to write dangling symlink ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      if (!statSync(realTarget).isFile()) {
        return { ok: false, error: `Refusing to overwrite non-file symlink target: ${realTarget}` };
      }
    } catch (err) {
      return { ok: false, error: `Failed to stat ${realTarget}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, writablePath: realTarget, exists: true };
  }

  if (!lst.isFile()) {
    return { ok: false, error: `Refusing to overwrite non-file config path: ${rawPath}` };
  }
  return { ok: true, writablePath: rawPath, exists: true };
}

function readExistingConfigObject(configPath: string): { ok: true; root: Record<string, unknown> } | { ok: false; error: string } {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (err) {
    return { ok: false, error: `Failed to read ${configPath}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true, root: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) {
      return { ok: false, error: `Refusing to overwrite non-object config file: ${configPath}` };
    }
    return { ok: true, root: { ...parsed } };
  } catch (err) {
    return {
      ok: false,
      error: `Refusing to overwrite invalid JSON config file ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function ensureSubagentsObject(root: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(root.subagents)) {
    const copy = { ...root.subagents };
    root.subagents = copy;
    return copy;
  }
  const created: Record<string, unknown> = {};
  root.subagents = created;
  return created;
}

function ensureSafeProfilesMap(subagents: Record<string, unknown>): Record<string, unknown> {
  const safeMap = Object.create(null) as Record<string, unknown>;
  if (isRecord(subagents.profiles)) {
    for (const [k, v] of Object.entries(subagents.profiles)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      safeMap[k] = v;
    }
  }
  subagents.profiles = safeMap;
  return safeMap;
}

function normalizeEditableProfile(entry: unknown): Record<string, unknown> {
  if (typeof entry === "string" && entry.trim()) {
    return { capability: entry.trim() };
  }
  if (isRecord(entry)) return { ...entry };
  return {};
}

function clearFieldFromProfileEntry(
  profiles: Record<string, unknown>,
  role: string,
  kind: "model" | "effort",
): void {
  if (!Object.hasOwn(profiles, role)) return;
  const entry = profiles[role];
  if (!isRecord(entry)) return;
  const next = { ...entry };
  if (kind === "model") {
    delete next.model;
  } else {
    delete next.effort;
    delete next.thinkingLevel;
  }
  if (Object.keys(next).length === 0) {
    delete profiles[role];
  } else {
    profiles[role] = next;
  }
}

function pruneEmptySubagentsContainers(root: Record<string, unknown>, subagents: Record<string, unknown>): void {
  if (isRecord(subagents.profiles) && Object.keys(subagents.profiles).length === 0) {
    delete subagents.profiles;
  }
  if (Object.keys(subagents).length === 0) {
    delete root.subagents;
  }
}

function applySubagentConfigUpdate(root: Record<string, unknown>, update: SubagentConfigUpdate): void {
  const subagents = ensureSubagentsObject(root);

  if (update.scope === "default") {
    if (update.kind === "model") {
      if (update.value) subagents.defaultModel = update.value;
      else delete subagents.defaultModel;
    } else {
      delete subagents.defaultThinkingLevel;
      if (update.value) subagents.defaultEffort = update.value;
      else delete subagents.defaultEffort;
    }
    pruneEmptySubagentsContainers(root, subagents);
    return;
  }

  if (update.scope === "all") {
    if (update.kind === "model") {
      delete subagents.defaultModel;
    } else {
      delete subagents.defaultEffort;
      delete subagents.defaultThinkingLevel;
    }
    if (isRecord(subagents.profiles)) {
      const profiles = ensureSafeProfilesMap(subagents);
      for (const role of Object.keys(profiles)) {
        clearFieldFromProfileEntry(profiles, role, update.kind);
      }
    }
    pruneEmptySubagentsContainers(root, subagents);
    return;
  }

  const profiles = ensureSafeProfilesMap(subagents);
  if (update.value === null) {
    clearFieldFromProfileEntry(profiles, update.role, update.kind);
  } else {
    const profile = normalizeEditableProfile(Object.hasOwn(profiles, update.role) ? profiles[update.role] : undefined);
    if (update.kind === "model") {
      profile.model = update.value;
    } else {
      delete profile.thinkingLevel;
      profile.effort = update.value;
    }
    profiles[update.role] = profile;
  }
  pruneEmptySubagentsContainers(root, subagents);
}

export async function persistSubagentConfigUpdate(
  teaHome: string,
  update: SubagentConfigUpdate,
  env: NodeJS.ProcessEnv = process.env,
  target: SubagentConfigTarget = "shared",
): Promise<PersistSubagentConfigResult | PersistSubagentConfigError> {
  const configPath = target === "local" ? resolveLocalConfigPath(teaHome) : resolveSharedConfigPath(teaHome, env);
  const validated = validateAndNormalizeUpdate(update);
  if (!validated.ok) {
    return { ok: false, target, configPath, error: validated.error };
  }

  const resolvedTarget = resolveWritableConfigTarget(configPath);
  if (!resolvedTarget.ok) {
    return { ok: false, target, configPath, error: resolvedTarget.error };
  }

  // No-op clear when the target file does not exist: avoid leaving behind an empty `{}` file.
  if (!resolvedTarget.exists && validated.normalized.value === null) {
    return { ok: true, target, configPath };
  }

  const writablePath = resolvedTarget.writablePath;
  try {
    mkdirSync(dirname(writablePath), { recursive: true });
    createIfMissingAtomicWx(writablePath, "{}\n");
    const release = await acquireFileLockWithBackoff(writablePath);
    try {
      const readRes = readExistingConfigObject(writablePath);
      if (!readRes.ok) {
        return { ok: false, target, configPath, error: readRes.error };
      }
      applySubagentConfigUpdate(readRes.root, validated.normalized);
      atomicWriteJsonFile(writablePath, readRes.root);
      return { ok: true, target, configPath };
    } finally {
      release();
    }
  } catch (err) {
    return {
      ok: false,
      target,
      configPath,
      error: `Failed to update ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
