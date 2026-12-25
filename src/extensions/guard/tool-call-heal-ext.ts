import type { ExtensionAPI, ExtensionContext, MessageEndEventResult } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { planDeferredToolAutoActivation } from "../../core/guard/tool-call/deferred-tool-activate.js";
import { healAssistantToolCallsMessage } from "../../core/guard/tool-call/tool-call-repair.js";

function resolveMaxBashTimeoutSec(env: NodeJS.ProcessEnv): number {
  const raw = env.BASH_MAX_TIMEOUT_MS?.trim();
  const ms = raw ? Number(raw) : 600_000;
  return Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : 600;
}

/**
 * Registers deterministic `message_end` self-healing for:
 * 1. Recoverable assistant tool-call quirks (strictly within active tools, before guardrails/execution).
 * 2. Implicit auto-activation of registered `deferred`/`codemode` tools when invoked directly.
 */
export function registerToolCallHealExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): void {
  pi.on("message_end", (event, ctx: ExtensionContext) => {
    const rawMsg = event?.message;
    if (!rawMsg || typeof rawMsg !== "object") return undefined;
    const msg = rawMsg as unknown as Record<string, unknown>;
    const role = msg.role;
    if (role !== "assistant" && role !== "toolResult") return undefined;

    const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
    if (typeof pi.getActiveTools !== "function" || typeof pi.getAllTools !== "function") return undefined;
    if (role === "assistant") {
      if (effective.guardrails.toolCallRepair === false) return undefined;
      const activeNames = new Set(pi.getActiveTools());
      if (activeNames.size === 0) return undefined;
      const activeTools = pi.getAllTools().filter((t) => activeNames.has(t.name));
      const patched = healAssistantToolCallsMessage(msg, activeTools, {
        maxBashTimeoutSec: resolveMaxBashTimeoutSec(env),
      });
      return patched ? { message: patched as unknown as NonNullable<MessageEndEventResult["message"]> } : undefined;
    }

    if (effective.guardrails.deferredToolAutoActivate === false || typeof pi.setActiveTools !== "function") {
      return undefined;
    }
    const activeList = pi.getActiveTools();
    const activeNames = new Set(activeList);
    const allTools = pi.getAllTools();
    const activation = planDeferredToolAutoActivation(msg, allTools, activeNames);
    if (!activation) return undefined;
    pi.setActiveTools([...activeList, activation.toolName]);
    // Verify Pi actually accepted activation (e.g. not restricted by --tools allowlist) before rewriting.
    if (!pi.getActiveTools().includes(activation.toolName)) return undefined;
    return { message: activation.rewrittenMessage as unknown as NonNullable<MessageEndEventResult["message"]> };
  });
}
