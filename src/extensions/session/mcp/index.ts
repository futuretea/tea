import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { listTeaMcpRegistries } from "../../../core/config/mcp/registry-cli.js";
import { launchedTeaMcp, shouldUseTeaMcp } from "../../../core/config/mcp/session-key.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import { verifyProjectTrust } from "../../../core/trust-ledger.js";
import { isInteractiveTuiMode } from "../branch-state.js";
import { TeaMcpBridgeManager } from "./bridge-manager.js";
import { formatMcpPlainStatus, openTeaMcpPanel } from "./panel-host.js";
import { createMcpNamespaceName, renderMcpServersPromptSection } from "./tool-adapter.js";

const RESOURCE_TOOL_NAMES = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

const MCP_SUBCOMMANDS = [
  "status",
  "reconnect",
  "enable",
  "disable",
  "remove",
  "uninstall",
  "login",
  "logout",
  "logs",
  "catalog",
];

const SERVER_TARGET_SUBCOMMANDS = new Set([
  "reconnect",
  "enable",
  "disable",
  "remove",
  "uninstall",
  "login",
  "logout",
  "logs",
]);

function comparableName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function reachesServer(reach: "all" | readonly string[], serverName: string): boolean {
  if (reach === "all") return true;
  const ns = comparableName(createMcpNamespaceName(serverName));
  return reach.some((word) => comparableName(word).includes(ns));
}

function safeNotifyError(err: string): string {
  return sanitizeTerminalInlineText(redactHighConfidenceSecrets(err).text);
}

async function handleMcpToggleAction(
  enabled: boolean,
  target: string | undefined,
  ctx: ExtensionContext,
  manager: TeaMcpBridgeManager,
): Promise<void> {
  if (!target) {
    ctx.ui.notify(`Usage: /mcp ${enabled ? "enable" : "disable"} <server>`, "warning");
    return;
  }
  await manager.reconcileExternalState(ctx, { waitTimeoutMs: 1_000 });
  const safeTarget = sanitizeTerminalInlineText(target);
  const err = await manager.setEnabled(target, enabled);
  if (err) {
    ctx.ui.notify(`${enabled ? "Enable" : "Disable"} "${safeTarget}" failed: ${safeNotifyError(err)}`, "error");
    return;
  }
  if (!enabled) {
    ctx.ui.notify(`Disabled "${safeTarget}" (tools hidden).`, "info");
    return;
  }
  const srv = manager.findServer(target);
  if (srv?.ready) await srv.ready;
  if (srv?.state === "connected") {
    ctx.ui.notify(`Enabled and connected "${safeTarget}" (${srv.tools.length} tools ready).`, "info");
  } else if (srv?.state === "needs-auth") {
    ctx.ui.notify(`Enabled "${safeTarget}", sign-in required — run /mcp login ${safeTarget}.`, "warning");
  } else {
    ctx.ui.notify(
      `Enabled "${safeTarget}", but connection failed: ${safeNotifyError(srv?.error ?? srv?.state ?? "unknown")}`,
      "error",
    );
  }
}

async function handleMcpUninstallAction(
  target: string | undefined,
  ctx: ExtensionContext,
  manager: TeaMcpBridgeManager,
): Promise<void> {
  if (!target) {
    ctx.ui.notify("Usage: /mcp uninstall <server>", "warning");
    return;
  }
  await manager.reconcileExternalState(ctx, { waitTimeoutMs: 1_000 });
  const safeTarget = sanitizeTerminalInlineText(target);
  const res = await manager.uninstallServer(target);
  if (!res.ok) {
    ctx.ui.notify(`Uninstall "${safeTarget}" failed: ${safeNotifyError(res.error)}`, "error");
    return;
  }
  const profileFlag = res.profile && res.profile !== "default" ? ` --profile ${sanitizeTerminalInlineText(res.profile)}` : "";
  const credNote = res.isHttp
    ? res.serverUrl
      ? `; Keychain credentials kept (run 'tea mcp logout ${sanitizeTerminalInlineText(res.serverUrl)}${profileFlag}' to revoke)`
      : "; Keychain credentials kept (run 'tea mcp logout <url>' to revoke)"
    : "";
  const warnNote = res.bridgeWarning ? ` [bridge close warning: ${safeNotifyError(res.bridgeWarning)}]` : "";
  ctx.ui.notify(
    `Uninstalled "${safeTarget}" from ${sanitizeTerminalInlineText(res.removedPath)} (tools hidden${credNote}).${warnNote}`,
    res.bridgeWarning ? "warning" : "info",
  );
}

async function handleMcpTargetAction(
  sub: "login" | "logout" | "logs",
  target: string | undefined,
  ctx: ExtensionContext,
  manager: TeaMcpBridgeManager,
  teaHome: string,
  registerCloser: (closer: (() => void) | null) => void,
): Promise<void> {
  if (!target) {
    ctx.ui.notify(`Usage: /mcp ${sub} <server>`, "warning");
    return;
  }
  await manager.reconcileExternalState(ctx, { waitTimeoutMs: 1_000 });
  const safeTarget = sanitizeTerminalInlineText(target);
  if (sub === "logout") {
    const res = await manager.signOut(target);
    if (res.sharedOrigin) {
      const safeOrigin = sanitizeTerminalInlineText(res.sharedOrigin.origin);
      ctx.ui.notify(
        `"${safeTarget}" uses a shared origin bearer token (${safeOrigin}). Open /mcp to confirm shared-origin sign-out or run 'tea mcp logout ${safeOrigin}'.`,
        "warning",
      );
      return;
    }
    ctx.ui.notify(
      res.ok
        ? `Signed out "${safeTarget}" and closed shared bridge.`
        : `Sign-out failed: ${safeNotifyError(res.message ?? "unknown error")}`,
      res.ok ? "info" : "error",
    );
    return;
  }
  if (!manager.findServer(target)) {
    ctx.ui.notify(`MCP server "${safeTarget}" not found.`, "warning");
    return;
  }
  if (isInteractiveTuiMode(ctx)) {
    const mode = sub === "login" ? "auth" : "logs";
    await openTeaMcpPanel(manager, ctx, { teaHome, initialMode: mode, initialServer: target, registerCloser });
    return;
  }
  if (sub === "login") {
    ctx.ui.notify(`Run 'tea mcp login ${safeTarget}' in an interactive terminal to sign in.`, "info");
    return;
  }
  const logs = await manager.readLogs(target, 60);
  ctx.ui.notify(sanitizeTerminalMultilineText(redactHighConfidenceSecrets(logs).text) || "(no logs)", "info");
}

async function handleMcpReconnectCommand(
  target: string | undefined,
  ctx: ExtensionContext,
  manager: TeaMcpBridgeManager,
  teaHome: string,
): Promise<void> {
  await manager.reconcileExternalState(ctx, { waitTimeoutMs: 1_000 });
  if (target) {
    const err = await manager.reconnect(target);
    const safeTarget = sanitizeTerminalInlineText(target);
    const srv = manager.findServer(target);
    if (!err && srv) {
      ctx.ui.notify(`Reconnected "${safeTarget}" (${srv.tools.length} tools ready).`, "info");
    } else if (srv?.state === "needs-auth") {
      ctx.ui.notify(`"${safeTarget}" requires sign-in — run /mcp login ${safeTarget}.`, "warning");
    } else {
      ctx.ui.notify(`Reconnect "${safeTarget}" failed: ${safeNotifyError(err ?? "unknown error")}`, "error");
    }
    return;
  }
  const enabled = manager.getServers().filter((s) => s.entry.config.enabled !== false);
  await Promise.allSettled(enabled.map((s) => manager.reconnect(s.entry.name)));
  ctx.ui.notify(formatMcpPlainStatus(manager, teaHome), "info");
}

async function handleMcpCatalogCommand(
  target: string | undefined,
  ctx: ExtensionContext,
  manager: TeaMcpBridgeManager,
  teaHome: string,
  registerCloser: (closer: (() => void) | null) => void,
): Promise<void> {
  if (isInteractiveTuiMode(ctx)) {
    await openTeaMcpPanel(manager, ctx, { teaHome, initialMode: "catalog", initialRegistry: target, registerCloser });
    return;
  }
  const listed = await listTeaMcpRegistries({ teaHome, env: manager.getEnv(), signal: ctx.signal });
  if (!listed.ok) {
    ctx.ui.notify(`Registry catalog unavailable: ${safeNotifyError(listed.message)}`, "error");
    return;
  }
  if (listed.registries.length === 0) {
    ctx.ui.notify("No MCP registries configured. Run 'tea mcp registry add obot <url>' to add one.", "info");
    return;
  }
  const summary = listed.registries
    .map((r) => `- ${sanitizeTerminalInlineText(r.name)} -> ${sanitizeTerminalInlineText(r.baseUrl)}`)
    .join("\n");
  ctx.ui.notify(`Configured MCP registries:\n${summary}\nUse 'tea mcp registry search' or 'tea mcp add --from-registry <alias>/<server>'.`, "info");
}

async function handleMcpSlashCommand(
  args: string,
  ctx: ExtensionContext,
  manager: TeaMcpBridgeManager,
  teaHome: string,
  registerCloser: (closer: (() => void) | null) => void,
): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = parts[0]?.toLowerCase();
  const target = parts[1];

  if (!sub) {
    await manager.reconcileExternalState(ctx, { forceProbe: true, waitTimeoutMs: 2_000 });
    await openTeaMcpPanel(manager, ctx, { teaHome, registerCloser });
    return;
  }
  if (sub === "status" || sub === "list") {
    await manager.reconcileExternalState(ctx, { forceProbe: true, waitTimeoutMs: 2_000 });
    ctx.ui.notify(formatMcpPlainStatus(manager, teaHome), "info");
    return;
  }
  if (sub === "reconnect") { await handleMcpReconnectCommand(target, ctx, manager, teaHome); return; }
  if (sub === "enable" || sub === "disable") { await handleMcpToggleAction(sub === "enable", target, ctx, manager); return; }
  if (sub === "remove" || sub === "uninstall") { await handleMcpUninstallAction(target, ctx, manager); return; }
  if (sub === "catalog") { await handleMcpCatalogCommand(target, ctx, manager, teaHome, registerCloser); return; }
  if (sub === "login" || sub === "logout" || sub === "logs") {
    await handleMcpTargetAction(sub, target, ctx, manager, teaHome, registerCloser);
    return;
  }
  ctx.ui.notify(
    "Usage: /mcp [status|catalog [registry]|reconnect [server]|enable <server>|disable <server>|uninstall <server>|login <server>|logout <server>|logs <server>]",
    "warning",
  );
}

function getMcpCommandCompletions(prefix: string, manager: TeaMcpBridgeManager): Array<{ value: string; label: string }> {
  const trimmed = prefix.trimStart();
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx === -1) {
    return MCP_SUBCOMMANDS.filter((c) => c.startsWith(trimmed.toLowerCase())).map((value) => ({ value, label: value }));
  }
  const sub = trimmed.slice(0, spaceIdx).toLowerCase();
  if (!SERVER_TARGET_SUBCOMMANDS.has(sub)) return [];
  const argPrefix = trimmed.slice(spaceIdx + 1).trim().toLowerCase();
  return manager
    .getServers()
    .map((s) => s.entry.name)
    .filter((name) => name.toLowerCase().startsWith(argPrefix))
    .map((name) => ({ value: `${sub} ${name}`, label: name }));
}

async function waitForToolCallMcpReadiness(
  pi: ExtensionAPI,
  manager: TeaMcpBridgeManager,
  event: { readonly toolName: string; readonly input?: unknown },
  signal?: AbortSignal,
): Promise<void> {
  const tool =
    typeof pi.getAllTools === "function"
      ? pi.getAllTools().find((candidate) => candidate.name === event.toolName)
      : undefined;
  const toolInput = (event.input && typeof event.input === "object" ? event.input : {}) as Record<string, unknown>;
  const reach = typeof tool?.reachesTools === "function" ? tool.reachesTools(toolInput) : undefined;
  if (reach !== undefined) {
    if (reach === "all" || reach.length > 0) {
      await manager.waitForServersMatching((s) => reachesServer(reach, s.entry.name), 15_000, signal);
    }
    return;
  }
  if (RESOURCE_TOOL_NAMES.has(event.toolName)) {
    await manager.waitForAllEnabled(15_000, signal);
    return;
  }
  if (event.toolName.startsWith("mcp__")) {
    const owner = manager.getToolOwnerServer(event.toolName);
    if (owner) await manager.waitForServersMatching((s) => s.entry.name === owner, 15_000, signal);
    else await manager.waitForAllEnabled(15_000, signal);
  }
}

function collectCodemodeListedNamespaces(
  pi: ExtensionAPI,
  sections: Record<string, string | undefined> | undefined,
): Set<string> {
  if (sections?.codemode === undefined) return new Set();
  const names = new Set<string>();
  if (typeof pi.getAllTools === "function") {
    for (const tool of pi.getAllTools()) {
      if ((tool.exposure === "codemode" || tool.exposure === "deferred") && tool.namespace?.name) {
        names.add(tool.namespace.name);
      }
    }
  }
  if (typeof pi.getPendingNamespaces === "function") {
    for (const { namespace } of pi.getPendingNamespaces()) names.add(namespace.name);
  }
  return names;
}

async function prepareMcpBeforeAgentStart(
  pi: ExtensionAPI,
  manager: TeaMcpBridgeManager,
  event: unknown,
  ctx: ExtensionContext,
): Promise<undefined> {
  const sections = (event as { systemPromptOptions?: { sections?: Record<string, string | undefined> } })
    .systemPromptOptions?.sections;
  // Capture codemode's snapshot BEFORE reconciling so any newly connected server is announced in sections.mcp_servers on this turn.
  const listedInCodemode = collectCodemodeListedNamespaces(pi, sections);
  await manager.reconcileExternalState(ctx, { waitTimeoutMs: 8_000 });
  await manager.waitForDirectServers(10_000, ctx.signal);
  manager.ensureDiscoveryActive(ctx);
  if (sections) {
    const rendered = renderMcpServersPromptSection(
      manager.getServers().filter((s) => !listedInCodemode.has(createMcpNamespaceName(s.entry.name))),
    );
    if (rendered) sections.mcp_servers = rendered;
    else delete sections.mcp_servers;
  }
  return undefined;
}

/**
 * Registers Tea's unified `tea-mcp`-backed Pi MCP extension synchronously.
 * Bundled Pi shares its launch decision; other hosts probe the bridge here.
 */
export function registerTeaMcpExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
): { readonly active: boolean; readonly manager?: TeaMcpBridgeManager } {
  const active = launchedTeaMcp(env) ?? shouldUseTeaMcp(
    resolveEffectiveConfigCached(resolveTeaHome(env), process.cwd(), env).effective.bundledExtensions,
    env,
  );
  if (!active) return { active: false };

  const manager = new TeaMcpBridgeManager(pi, env);
  let activePanelCloser: (() => void) | null = null;
  let activeSessionCtx: ExtensionContext | null = null;
  const registerCloser = (closer: (() => void) | null) => { activePanelCloser = closer; };
  const closeActivePanel = () => {
    const closer = activePanelCloser;
    activePanelCloser = null;
    closer?.();
  };

  manager.setAttentionHandler((message, level) => {
    if (activePanelCloser !== null || !activeSessionCtx) return;
    activeSessionCtx.ui?.notify?.(safeNotifyError(message), level);
  });

  pi.registerCommand("mcp", {
    description: "Manage MCP servers, OS Keychain OAuth login, exposure, lifecycle, and live tea-mcp bridges",
    getArgumentCompletions: (prefix) => getMcpCommandCompletions(prefix, manager),
    async handler(args, ctx) {
      await handleMcpSlashCommand(args, ctx, manager, resolveTeaHome(env), registerCloser);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    closeActivePanel();
    activeSessionCtx = ctx;
    const trusted = verifyProjectTrust(resolveTeaHome(env), ctx.cwd).status === "trusted";
    void manager.startSession(ctx, trusted);
  });

  pi.on("session_tree", () => {
    closeActivePanel();
  });

  pi.on("before_agent_start", (event, ctx) => prepareMcpBeforeAgentStart(pi, manager, event, ctx));

  pi.on("turn_start", async (event, ctx) => {
    // Turn 0 is already reconciled in before_agent_start; avoid spawning duplicate probe subprocesses.
    if ((event as { turnIndex?: number }).turnIndex === 0) return;
    await manager.reconcileExternalState(ctx, { waitTimeoutMs: 8_000 });
  });

  pi.on("tool_call", async (event, ctx) => {
    await waitForToolCallMcpReadiness(pi, manager, event, ctx.signal);
    return undefined;
  });

  pi.on("mcp_servers_change", (_event, ctx) => {
    manager.syncExtensionRegisteredServers(ctx);
  });

  pi.on("session_shutdown", async () => {
    activeSessionCtx = null;
    closeActivePanel();
    await manager.shutdown();
  });

  return { active: true, manager };
}
