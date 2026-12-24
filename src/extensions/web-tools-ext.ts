import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveLocalConfigPath, resolveTeaHome } from "../core/config-layers.js";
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
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { WEB_TOOL_NAMES, createWebToolDefinitions } from "../core/config/web/tools.js";

const WEB_TOOL_NAME_SET = new Set<string>(WEB_TOOL_NAMES);

const WEB_USAGE =
  "Usage: /web [status | on | off | auto | provider <auto|deepseek|kimi|glm>]";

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
    ctx.ui.notify(sanitizeTerminalInlineText(msg), "warning");
  }
  return avail;
}

function formatWebStatusMessage(avail: WebAvailabilityResult): string {
  if (avail.status === "disabled") return "Web search/fetch: disabled (web.enabled=false).";
  if (avail.status === "unconfigured") {
    return "Web search/fetch: inactive (unconfigured — configure DeepSeek, Kimi/Moonshot, or GLM auth or env key to enable).";
  }
  if (avail.status === "error") return `Web search/fetch: error — ${avail.error}`;
  return `Web search/fetch: active (provider=${avail.provider}, source=${avail.source}, baseUrl=${avail.endpoints.baseUrl}).`;
}

function parseWebCommandPatch(
  rawArgs: string,
): { kind: "status" } | { kind: "patch"; patch: WebConfigPatch } | { kind: "usage" } {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens[0] === "status") return { kind: "status" };
  if (tokens.length === 1 && tokens[0] === "on") return { kind: "patch", patch: { enabled: true } };
  if (tokens.length === 1 && tokens[0] === "off") return { kind: "patch", patch: { enabled: false } };
  if (tokens.length === 1 && tokens[0] === "auto") return { kind: "patch", patch: { enabled: "auto" } };
  if (tokens.length === 2 && tokens[0] === "provider") {
    const val = tokens[1]!.toLowerCase();
    if (val === "auto") return { kind: "patch", patch: { provider: null } };
    if (isValidWebProviderId(val)) return { kind: "patch", patch: { provider: val } };
  }
  return { kind: "usage" };
}

function getWebArgumentCompletions(prefix: string) {
  const trimmed = prefix.trimStart();
  const baseOptions = [
    { value: "status", label: "status", description: "Show web search/fetch status and active provider" },
    { value: "on", label: "on", description: "Enable web search/fetch (persisted to tea.local.json)" },
    { value: "off", label: "off", description: "Disable web search/fetch (persisted to tea.local.json)" },
    { value: "auto", label: "auto", description: "Auto-enable when supported credentials exist" },
    { value: "provider ", label: "provider <auto|deepseek|kimi|glm>", description: "Select web provider" },
  ];
  if (trimmed.startsWith("provider ")) {
    const sub = trimmed.slice("provider ".length).toLowerCase();
    return ["auto", "deepseek", "kimi", "glm"]
      .filter((p) => p.startsWith(sub))
      .map((p) => ({ value: `provider ${p}`, label: `provider ${p}`, description: `Use ${p}` }));
  }
  return baseOptions.filter((o) => o.value.startsWith(trimmed.toLowerCase()));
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

  pi.registerCommand("web", {
    description: "Inspect or configure native web_search/web_fetch (status|on|off|auto|provider)",
    getArgumentCompletions: getWebArgumentCompletions,
    handler: async (args, ctx) => {
      const parsed = parseWebCommandPatch(args);
      if (parsed.kind === "usage") {
        ctx.ui.notify(WEB_USAGE, "warning");
        return;
      }
      if (parsed.kind === "status") {
        const avail = evaluateAndSyncWebTools(pi, ctx, env, false);
        ctx.ui.notify(formatWebStatusMessage(avail), avail.status === "error" ? "warning" : "info");
        return;
      }
      const localPath = resolveLocalConfigPath(resolveTeaHome(env));
      const saved = await persistWebConfig(localPath, parsed.patch);
      if (!saved.ok) {
        ctx.ui.notify(`Failed to save web config: ${saved.error}`, "warning");
        return;
      }
      const avail = evaluateAndSyncWebTools(pi, ctx, env, false);
      ctx.ui.notify(formatWebStatusMessage(avail), avail.status === "error" ? "warning" : "info");
    },
  });
}
