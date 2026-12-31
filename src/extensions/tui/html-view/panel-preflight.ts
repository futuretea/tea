import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import type { ProtectedPathRule } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  type TeaHtmlDetectResult,
  type TeaHtmlDoctorReport,
  probeTeaHtmlDoctor,
  resolveTeaHtmlExecutable,
} from "../../../core/tui/html-view/binary.js";
import type { TeaHtmlNativeDaemon } from "../../../core/tui/html-view/native-daemon.js";
import type { createHtmlNativeSession } from "../../../core/tui/html-view/native-session.js";
import type { HtmlViewPanelOutcome, NormalizedHtmlViewRequest } from "../../../core/tui/html-view/schema.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface HtmlViewHostDeps {
  readonly detectHelper?: (env: NodeJS.ProcessEnv) => TeaHtmlDetectResult;
  readonly probeDoctor?: (executablePath: string, env: NodeJS.ProcessEnv) => TeaHtmlDoctorReport;
  readonly createDaemon?: (executablePath: string, env: NodeJS.ProcessEnv) => TeaHtmlNativeDaemon;
  readonly createSession?: typeof createHtmlNativeSession;
}

export type HtmlPanelCloseFn = (outcome: HtmlViewPanelOutcome, options?: { readonly sync?: boolean }) => void;

export function emitHtmlViewBlocked(
  pi: ExtensionAPI,
  data: { active: true; label: string } | { active: false },
): void {
  try {
    pi.events?.emit("herdr:blocked", data);
  } catch (err) {
    // Fail open: Herdr status notifications must never break html_view outcomes or cleanup.
    void err;
  }
}

function buildGuiUnavailableMessage(
  request: NormalizedHtmlViewRequest,
  cwd: string,
  reason: string | undefined,
): { readonly message: string; readonly filePath?: string } {
  const detail = reason ? ` (${reason})` : "";
  const base = `Native HTML WebView window requires a local desktop GUI session${detail}.`;
  if (request.source.kind === "file") {
    const absPath = resolve(cwd, request.source.filePath);
    return {
      message: `${base} Open the HTML file in an external browser instead: ${absPath}`,
      filePath: absPath,
    };
  }
  return {
    message: `${base} Save the HTML to a workspace file and open it in an external browser instead.`,
  };
}

function resolveProtectedPathsForCwd(
  cwd: string,
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly rules: readonly ProtectedPathRule[] } | { readonly ok: false; readonly error: string } {
  try {
    const resolved = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
    const configErrors = resolved.errors.filter(
      (msg) => !msg.startsWith("[routing] ") && !msg.startsWith("[web] ") && !msg.startsWith("[advisor] "),
    );
    if (configErrors.length > 0) {
      return {
        ok: false,
        error: `Failed to resolve protectedPaths guardrails before opening HTML view: ${configErrors[0]}`,
      };
    }
    const rules = resolved.effective.guardrails.protectedPaths ?? [];
    return { ok: true, rules };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Failed to resolve protectedPaths guardrails before opening HTML view: ${detail}`,
    };
  }
}

export function preflightHtmlViewOpen(
  request: NormalizedHtmlViewRequest,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  env: NodeJS.ProcessEnv,
  deps: HtmlViewHostDeps,
):
  | { readonly ok: true; readonly executablePath: string; readonly protectedPaths: readonly ProtectedPathRule[] }
  | { readonly ok: false; readonly outcome: HtmlViewPanelOutcome } {
  if (signal?.aborted) return { ok: false, outcome: { kind: "aborted" } };
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    return { ok: false, outcome: { kind: "ui_unavailable" } };
  }
  const helper = deps.detectHelper ? deps.detectHelper(env) : resolveTeaHtmlExecutable({ env });
  if (!helper.ok) {
    return { ok: false, outcome: { kind: "helper_unavailable", message: helper.message } };
  }
  const doctor = deps.probeDoctor ? deps.probeDoctor(helper.executablePath, env) : probeTeaHtmlDoctor(helper.executablePath, env);
  if (!doctor.ready) {
    const info = buildGuiUnavailableMessage(request, ctx.cwd, doctor.reason);
    return {
      ok: false,
      outcome: {
        kind: "gui_unavailable",
        message: info.message,
        ...(info.filePath ? { filePath: info.filePath } : {}),
      },
    };
  }
  const protectedConfig = resolveProtectedPathsForCwd(ctx.cwd, env);
  if (!protectedConfig.ok && request.source.kind === "file") {
    return { ok: false, outcome: { kind: "error", message: protectedConfig.error } };
  }
  return {
    ok: true,
    executablePath: helper.executablePath,
    protectedPaths: protectedConfig.ok ? protectedConfig.rules : [],
  };
}
