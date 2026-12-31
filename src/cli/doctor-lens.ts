import { spawnSync } from "node:child_process";
import {
  detectSupportedLensWorkspace,
  hasLocalPhpWorkspaceLspBin,
  hasLocalPythonWorkspaceLspBin,
  hasLocalTsWorkspaceLspBin,
  isLensWorkspaceBinsTrusted,
  resolveTeaLensChildEnv,
  resolveTeaLensExecutable,
} from "../core/config/lens/env.js";
import { scrubSubprocessEnv } from "../core/guard/subprocess-env.js";

export interface DoctorLensBackendSummary {
  readonly language: string;
  readonly status: string;
  readonly binary?: string;
  readonly installHint?: string;
}

export interface DoctorLensWorkspaceReport {
  readonly detectedLanguages: string[];
  readonly workspaceBinsTrusted: boolean;
  readonly localTsBinAvailable: boolean;
  readonly localPythonBinAvailable: boolean;
  readonly localPhpBinAvailable: boolean;
  readonly backends: DoctorLensBackendSummary[];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseDetectedBackend(item: unknown): DoctorLensBackendSummary | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  if (rec.detected_in_workspace !== true) return null;
  const language = nonEmptyString(rec.language);
  if (!language) return null;
  const binary = nonEmptyString(rec.resolved_binary);
  const installHint = nonEmptyString(rec.install_hint);
  return {
    language,
    status: nonEmptyString(rec.status) ?? "unknown",
    ...(binary ? { binary } : {}),
    ...(installHint ? { installHint } : {}),
  };
}

function parseDetectedBackends(raw: unknown): DoctorLensBackendSummary[] {
  const data = raw && typeof raw === "object" ? (raw as { data?: unknown }).data : undefined;
  const list = data && typeof data === "object" ? (data as { backends?: unknown }).backends : undefined;
  if (!Array.isArray(list)) return [];
  const out: DoctorLensBackendSummary[] = [];
  for (const item of list) {
    const parsed = parseDetectedBackend(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Zero-daemon workspace LSP health check for `tea doctor`.
 * Skips immediately with zero subprocesses in non-code directories or when disabled.
 */
export function inspectDoctorLensWorkspace(
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  enabled: boolean,
): DoctorLensWorkspaceReport | undefined {
  if (!enabled || !detectSupportedLensWorkspace(cwd)) return undefined;
  const childEnv = scrubSubprocessEnv(resolveTeaLensChildEnv(teaHome, env));
  const resolved = resolveTeaLensExecutable(childEnv);
  if (!resolved) return undefined;

  const workspaceBinsTrusted = isLensWorkspaceBinsTrusted(teaHome, cwd);
  const localTsBinAvailable = hasLocalTsWorkspaceLspBin(cwd);
  const localPythonBinAvailable = hasLocalPythonWorkspaceLspBin(cwd);
  const localPhpBinAvailable = hasLocalPhpWorkspaceLspBin(cwd);
  const args = [...(workspaceBinsTrusted ? ["--allow-workspace-bins"] : []), "doctor", "--json"];
  const probe = spawnSync(resolved.command, args, {
    cwd,
    env: childEnv,
    shell: false,
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: 512 * 1024,
  });
  if (probe.status !== 0 || !probe.stdout?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(probe.stdout);
    const backends = parseDetectedBackends(parsed);
    if (backends.length === 0) return undefined;
    return {
      detectedLanguages: backends.map((b) => b.language),
      workspaceBinsTrusted,
      localTsBinAvailable,
      localPythonBinAvailable,
      localPhpBinAvailable,
      backends,
    };
  } catch {
    return undefined;
  }
}
