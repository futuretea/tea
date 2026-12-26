import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, type CellDimensions, type TerminalCapabilities } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import type { ProtectedPathRule } from "../../../core/config-schema.js";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { detectSystemChromium, type BrowserDetectResult } from "../../../core/tui/html-view/browser-detect.js";
import type { createHtmlBrowserSession } from "../../../core/tui/html-view/browser-session.js";
import type { HtmlPanelRenderDeps } from "../../../core/tui/html-view/panel-render.js";
import type { HtmlViewPanelOutcome, NormalizedHtmlViewRequest } from "../../../core/tui/html-view/schema.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";

export interface HtmlViewHostDeps {
  readonly getCapabilities?: () => TerminalCapabilities;
  readonly getCellDimensions?: () => CellDimensions;
  readonly detectBrowser?: (env: NodeJS.ProcessEnv) => BrowserDetectResult;
  readonly createSession?: typeof createHtmlBrowserSession;
  readonly renderDeps?: HtmlPanelRenderDeps;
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

function buildGraphicsUnsupportedMessage(
  request: NormalizedHtmlViewRequest,
  cwd: string,
): { readonly message: string; readonly filePath?: string } {
  const base =
    "Terminal inline graphics are not supported in this terminal (requires a Kitty or iTerm2 graphics-capable terminal such as Ghostty, Kitty, WezTerm, Warp, Herdr, or iTerm2).";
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
  const caps = deps.getCapabilities ? deps.getCapabilities() : getCapabilities();
  if (!caps.images) {
    const info = buildGraphicsUnsupportedMessage(request, ctx.cwd);
    return {
      ok: false,
      outcome: {
        kind: "graphics_unsupported",
        message: info.message,
        ...(info.filePath ? { filePath: info.filePath } : {}),
      },
    };
  }
  const browser = deps.detectBrowser ? deps.detectBrowser(env) : detectSystemChromium({ env });
  if (!browser.ok) {
    return { ok: false, outcome: { kind: "browser_unavailable", message: browser.message } };
  }
  const protectedConfig = resolveProtectedPathsForCwd(ctx.cwd, env);
  if (!protectedConfig.ok && request.source.kind === "file") {
    return { ok: false, outcome: { kind: "error", message: protectedConfig.error } };
  }
  return {
    ok: true,
    executablePath: browser.executablePath,
    protectedPaths: protectedConfig.ok ? protectedConfig.rules : [],
  };
}
