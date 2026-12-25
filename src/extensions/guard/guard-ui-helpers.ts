import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { runGatesForTrigger } from "../../core/gate-engine.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";

export const READONLY_MODE_ENTRY_TYPE = "tea-readonly-mode";
const READONLY_STATUS_KEY = "tea-readonly";

export function isEffectiveReadonlyActive(sessionEnabled: boolean, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (sessionEnabled) return true;
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.guardrails.readonly;
}

export function syncReadonlyUiStatus(ctx: ExtensionContext, active: boolean): void {
  const uiWithStatus = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void };
  uiWithStatus.setStatus?.(READONLY_STATUS_KEY, active ? "[READONLY]" : undefined);
}

export function applyReadonlyCommand(
  pi: ExtensionAPI,
  args: string,
  current: boolean,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): boolean {
  const sub = args.trim().toLowerCase();
  const currentlyActive = isEffectiveReadonlyActive(current, ctx.cwd, env);
  if (sub === "status") {
    syncReadonlyUiStatus(ctx, currentlyActive);
    ctx.ui.notify(`Read-only guardrail mode is currently ${currentlyActive ? "ON" : "OFF"}.`, "info");
    return current;
  }
  if (sub !== "" && sub !== "on" && sub !== "off") {
    ctx.ui.notify("Usage: /readonly [on|off|status]", "warning");
    return current;
  }
  const next = sub === "on" ? true : sub === "off" ? false : !currentlyActive;
  pi.appendEntry(READONLY_MODE_ENTRY_TYPE, { enabled: next });
  const active = isEffectiveReadonlyActive(next, ctx.cwd, env);
  syncReadonlyUiStatus(ctx, active);
  const message =
    !next && active
      ? "Session read-only toggle cleared, but guardrails.readonly config keeps read-only mode ON."
      : `Read-only guardrail mode ${next ? "enabled" : "disabled"}.`;
  ctx.ui.notify(message, "info");
  return next;
}

export async function runGatesWithWorkingStatus(
  ctx: ExtensionContext,
  gates: ReturnType<typeof resolveEffectiveConfigCached>["effective"]["gates"],
  runCtx: Parameters<typeof runGatesForTrigger>[1],
  bypass?: Parameters<typeof runGatesForTrigger>[2],
) {
  let setMsg = false;
  try {
    return await runGatesForTrigger(
      gates,
      {
        ...runCtx,
        onGateStart: (gate) => {
          if (typeof ctx.ui.setWorkingMessage === "function") {
            ctx.ui.setWorkingMessage(`Running gate: ${sanitizeTerminalInlineText(gate.id)}...`);
            setMsg = true;
          }
        },
      },
      bypass,
    );
  } finally {
    if (setMsg && typeof ctx.ui.setWorkingMessage === "function") {
      ctx.ui.setWorkingMessage();
    }
  }
}
