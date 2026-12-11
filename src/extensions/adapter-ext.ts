import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AdapterConfig, resolveEffectiveConfig, resolveTeaHome } from "../core/config-layers.js";
import { approveTrust, computeAdapterTrustTarget, verifyTrust } from "../core/trust-ledger.js";
import { SYSTEM_PROMPT_SECTION_NAME, runWorkflowAdapter } from "../core/workflow-adapter.js";

async function ensureAdapterTrust(
  teaHome: string,
  adapter: AdapterConfig,
  cwd: string,
  ctx: ExtensionContext,
): Promise<{ trusted: boolean; message?: string }> {
  const computed = computeAdapterTrustTarget(adapter, cwd);
  if ("error" in computed) {
    return { trusted: false, message: computed.error };
  }
  const check = verifyTrust(teaHome, computed);
  if (check.status === "trusted") {
    return { trusted: true };
  }
  if (check.status === "ledger_corrupt") {
    return { trusted: false, message: check.reason ?? "Trust ledger corrupted (fail-closed)." };
  }
  if (ctx.hasUI) {
    const confirmed = await ctx.ui.confirm(
      `Trust workflow adapter '${adapter.id}'?`,
      `Status: ${check.status}\n${check.displaySummary}\n\nApprove and store SHA-256 in trust ledger?`,
    );
    if (confirmed) {
      await approveTrust(teaHome, computed);
      return { trusted: true };
    }
    return { trusted: false, message: `User declined trust for adapter '${adapter.id}'.` };
  }
  return {
    trusted: false,
    message: `Adapter '${adapter.id}' blocked (${check.status}) in non-interactive mode. Run 'tea trust approve ${adapter.id}' after inspecting: ${check.displaySummary}`,
  };
}

export function registerAdapterExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const getEnabledAdapters = (cwd: string): { teaHome: string; adapters: AdapterConfig[] } => {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
    return { teaHome, adapters: effective.adapters.filter((a) => a.enabled) };
  };

  pi.on("session_start", async (_event, ctx) => {
    const { teaHome, adapters } = getEnabledAdapters(ctx.cwd);
    const sessionId = ctx.sessionManager.getSessionId();
    for (const adapter of adapters) {
      if (!adapter.hooks.includes("status")) continue;
      const trust = await ensureAdapterTrust(teaHome, adapter, ctx.cwd, ctx);
      if (!trust.trusted) {
        ctx.ui.notify(trust.message ?? `Adapter '${adapter.id}' untrusted.`, "warning");
        continue;
      }
      const res = await runWorkflowAdapter(teaHome, adapter, {
        protocolVersion: "1",
        hook: "status",
        cwd: ctx.cwd,
        sessionId,
        mode: ctx.mode,
      });
      if (res.status === "ok" && res.response?.statusText) {
        ctx.ui.setStatus(`tea-adapter:${adapter.id}`, res.response.statusText);
      } else if (res.error) {
        ctx.ui.notify(`Adapter '${adapter.id}' status error: ${res.error}`, "warning");
      }
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const { teaHome, adapters } = getEnabledAdapters(ctx.cwd);
    const sessionId = ctx.sessionManager.getSessionId();
    for (const adapter of adapters) {
      if (!adapter.hooks.includes("prompt")) continue;
      const trust = await ensureAdapterTrust(teaHome, adapter, ctx.cwd, ctx);
      if (!trust.trusted) {
        ctx.ui.notify(trust.message ?? `Adapter '${adapter.id}' untrusted.`, "warning");
        continue;
      }
      const res = await runWorkflowAdapter(teaHome, adapter, {
        protocolVersion: "1",
        hook: "prompt",
        cwd: ctx.cwd,
        sessionId,
        mode: ctx.mode,
      });
      if (res.status !== "ok") {
        ctx.ui.notify(`Adapter '${adapter.id}' prompt error: ${res.error ?? res.status}`, "warning");
        continue;
      }
      const sec = res.response?.promptSection;
      if (sec) {
        // Seam #5: validate section name against Pi's SYSTEM_PROMPT_SECTION_NAME and reject reserved 'preamble'.
        if (!SYSTEM_PROMPT_SECTION_NAME.test(sec.name) || sec.name === "preamble") {
          ctx.ui.notify(`Rejected invalid promptSection name '${sec.name}' from adapter '${adapter.id}'.`, "warning");
          continue;
        }
        event.systemPromptOptions.sections[sec.name] = sec.content;
      }
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed") return undefined;
    const { teaHome, adapters } = getEnabledAdapters(ctx.cwd);
    const verifyAdapters = adapters.filter((a) => a.hooks.includes("verify"));
    if (verifyAdapters.length === 0) return undefined;

    const sessionId = ctx.sessionManager.getSessionId();
    const blockingMessages: string[] = [];

    for (const adapter of verifyAdapters) {
      const trust = await ensureAdapterTrust(teaHome, adapter, ctx.cwd, ctx);
      if (!trust.trusted) {
        blockingMessages.push(trust.message ?? `Adapter '${adapter.id}' untrusted.`);
        continue;
      }
      const res = await runWorkflowAdapter(teaHome, adapter, {
        protocolVersion: "1",
        hook: "verify",
        cwd: ctx.cwd,
        sessionId,
        mode: ctx.mode,
      });
      if (res.status !== "ok") {
        blockingMessages.push(`Adapter '${adapter.id}' verify failed (${res.status}): ${res.error ?? "unknown error"}`);
        continue;
      }
      if (res.response && (!res.response.ok || res.response.blockSettle)) {
        const diagText = (res.response.diagnostics ?? []).map((d) => `[${d.level}] ${d.message}`).join("\n");
        blockingMessages.push(`Adapter '${adapter.id}' blocked settle${diagText ? `:\n${diagText}` : "."}`);
      }
    }

    if (blockingMessages.length === 0) return undefined;
    const combined = blockingMessages.join("\n\n");
    ctx.ui.notify(combined, "error");
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "tea-adapter-verify",
          content: combined,
          display: true,
        },
      ],
      continue: false,
    };
  });

  pi.registerCommand("adapter", {
    description: "Inspect or approve external read-only workflow adapters: /adapter [list|trust <id>]",
    async handler(args, ctx) {
      const { teaHome, adapters } = getEnabledAdapters(ctx.cwd);
      const trimmed = args.trim();
      if (trimmed.startsWith("trust ")) {
        const targetId = trimmed.slice("trust ".length).trim();
        const found = adapters.find((a) => a.id === targetId);
        if (!found) {
          ctx.ui.notify(`Adapter '${targetId}' not found in effective config.`, "warning");
          return;
        }
        const trust = await ensureAdapterTrust(teaHome, found, ctx.cwd, ctx);
        ctx.ui.notify(
          trust.trusted ? `Adapter '${found.id}' is now trusted.` : (trust.message ?? "Not trusted."),
          trust.trusted ? "info" : "warning",
        );
        return;
      }
      if (adapters.length === 0) {
        ctx.ui.notify("No workflow adapters configured.", "info");
        return;
      }
      const lines = adapters.map((a) => {
        const t = computeAdapterTrustTarget(a, ctx.cwd);
        const st = "error" in t ? `error(${t.error})` : verifyTrust(teaHome, t).status;
        return `- ${a.id}: ${st} [hooks=${a.hooks.join(",")}]`;
      });
      ctx.ui.notify(`Workflow adapters:\n${lines.join("\n")}`, "info");
    },
  });
}
