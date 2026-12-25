import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveLocalConfigPath, resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import {
  type WebAvailabilityResult,
  type WebModelLike,
  type WebModelRegistryLike,
  resolveWebAvailability,
} from "../core/config/web/auth.js";
import {
  type WebConfigPatch,
  isValidWebProviderId,
  persistWebConfig,
} from "../core/config/web/config.js";
import type { WebFetchImpl } from "../core/config/web/providers.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../core/guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../core/guard/secret-redact.js";
import { WEB_TOOL_NAMES, createWebToolDefinitions } from "../core/config/web/tools.js";

const WEB_TOOL_NAME_SET = new Set<string>(WEB_TOOL_NAMES);

const WEB_USAGE =
  "Usage: /web [status | on | off | auto | provider <auto|deepseek|kimi|glm>]";

function safeNotify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
  const safe = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(message).text);
  ctx.ui.notify(safe, level);
}

function syncWebActiveTools(pi: ExtensionAPI, shouldBeActive: boolean): void {
  if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  const current = pi.getActiveTools();
  if (shouldBeActive) {
    const missing = WEB_TOOL_NAMES.filter((name) => !current.includes(name));
    if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    return;
  }
  const filtered = current.filter((name) => !WEB_TOOL_NAME_SET.has(name));
  if (filtered.length !== current.length) pi.setActiveTools(filtered);
}

function evaluateAndSyncWebTools(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  notifyOnError: boolean,
): WebAvailabilityResult {
  const teaHome = resolveTeaHome(env);
  const { effective, errors } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const avail = resolveWebAvailability({
    config: effective.web,
    configErrors: errors,
    registry: ctx.modelRegistry as WebModelRegistryLike | undefined,
    activeModel: ctx.model as WebModelLike | undefined,
    env,
  });
  syncWebActiveTools(pi, avail.status === "active");
  if (notifyOnError && avail.status === "error") {
    const msg = avail.error.startsWith("[web] ") ? avail.error : `[web] ${avail.error}`;
    safeNotify(ctx, sanitizeTerminalInlineText(msg), "warning");
  }
  return avail;
}

function formatWebStatusMessage(avail: WebAvailabilityResult, savedPrefix?: string): string {
  const prefix = savedPrefix ? `${savedPrefix} ` : "";
  if (avail.status === "disabled") {
    return `${prefix}Web search/fetch: disabled (web.enabled=false${savedPrefix ? "; run /web on or /web auto to enable" : ""}).`;
  }
  if (avail.status === "unconfigured") {
    return `${prefix}Web search/fetch: inactive (unconfigured — run /login or set DEEPSEEK_API_KEY, MOONSHOT_API_KEY, or ZHIPU_API_KEY/ZAI_API_KEY to enable).`;
  }
  if (avail.status === "error") return `${prefix}Web search/fetch: error — ${avail.error}`;
  return `${prefix}Web search/fetch: active (provider=${avail.provider}, source=${avail.source}, baseUrl=${avail.endpoints.baseUrl}).`;
}

function parseWebCommandPatch(
  rawArgs: string,
): { kind: "status" } | { kind: "patch"; patch: WebConfigPatch; savedPrefix?: string } | { kind: "usage" } {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const head = tokens[0]?.toLowerCase();
  if (tokens.length === 0 || head === "status") return { kind: "status" };
  if (tokens.length === 1 && head === "on") return { kind: "patch", patch: { enabled: true } };
  if (tokens.length === 1 && head === "off") return { kind: "patch", patch: { enabled: false } };
  if (tokens.length === 1 && head === "auto") return { kind: "patch", patch: { enabled: "auto" } };
  if (tokens.length === 2 && head === "provider") {
    const val = tokens[1]!.toLowerCase();
    if (val === "auto") return { kind: "patch", patch: { provider: null }, savedPrefix: "Saved web.provider=auto." };
    if (isValidWebProviderId(val)) return { kind: "patch", patch: { provider: val }, savedPrefix: `Saved web.provider=${val}.` };
  }
  return { kind: "usage" };
}

function getWebArgumentCompletions(prefix: string) {
  const trimmed = prefix.trimStart();
  const lower = trimmed.toLowerCase();
  const baseOptions = [
    { value: "status", label: "status", description: "Show web search/fetch status and active provider" },
    { value: "on", label: "on", description: "Enable web search/fetch (persisted to tea.local.json)" },
    { value: "off", label: "off", description: "Disable web search/fetch (persisted to tea.local.json)" },
    { value: "auto", label: "auto", description: "Auto-enable when supported credentials exist" },
    { value: "provider ", label: "provider <auto|deepseek|kimi|glm>", description: "Select web provider" },
  ];
  if (lower.startsWith("provider ")) {
    const sub = lower.slice("provider ".length);
    return ["auto", "deepseek", "kimi", "glm"]
      .filter((p) => p.startsWith(sub))
      .map((p) => ({ value: `provider ${p}`, label: `provider ${p}`, description: `Use ${p}` }));
  }
  return baseOptions.filter((o) => o.value.startsWith(lower));
}

export function registerWebToolsExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly fetchImpl?: WebFetchImpl },
): void {
  const tools = createWebToolDefinitions({
    defaultActive: false,
    env,
    loadConfig: (cwd) => {
      const { effective, errors } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
      return { web: effective.web, errors };
    },
    fetchImpl: options?.fetchImpl,
  });

  for (const tool of tools) {
    pi.registerTool(tool);
  }

  pi.on("session_start", (_event, ctx) => {
    evaluateAndSyncWebTools(pi, ctx, env, true);
  });

  pi.on("model_select", (_event, ctx) => {
    evaluateAndSyncWebTools(pi, ctx, env, false);
  });

  pi.registerCommand("web", {
    description: "Inspect or configure native web_search/web_fetch (status|on|off|auto|provider)",
    getArgumentCompletions: getWebArgumentCompletions,
    handler: async (args, ctx) => {
      const parsed = parseWebCommandPatch(args);
      if (parsed.kind === "usage") {
        safeNotify(ctx, WEB_USAGE, "warning");
        return;
      }
      if (parsed.kind === "status") {
        const avail = evaluateAndSyncWebTools(pi, ctx, env, false);
        safeNotify(ctx, formatWebStatusMessage(avail), avail.status === "error" ? "warning" : "info");
        return;
      }
      const localPath = resolveLocalConfigPath(resolveTeaHome(env));
      const saved = await persistWebConfig(localPath, parsed.patch);
      if (!saved.ok) {
        safeNotify(ctx, `Failed to save web config: ${saved.error}`, "warning");
        return;
      }
      const avail = evaluateAndSyncWebTools(pi, ctx, env, false);
      safeNotify(ctx, formatWebStatusMessage(avail, parsed.savedPrefix), avail.status === "error" ? "warning" : "info");
    },
  });
}
