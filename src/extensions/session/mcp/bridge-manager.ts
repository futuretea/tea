import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type NativeMcpExposure,
  type NativeMcpServerConfig,
  type NativeMcpServerEntry,
  loadNativeMcpConfig,
  patchMcpServerConfig,
  resolveMcpConfigValue,
} from "../../../core/config/mcp/config.js";
import {
  type TeaMcpOAuthLoginHandle,
  type TeaMcpServerMetadata,
  closeTeaMcpSession,
  ensureTeaMcpSession,
  logoutTeaMcpOAuth,
  readTeaMcpSessionLogs,
  startTeaMcpOAuthLogin,
} from "../../../core/config/mcp/bridge-cli.js";
import { buildEnsureInputFromEntry, resolveBridgeSessionName } from "../../../core/config/mcp/session-key.js";
import {
  type McpCallToolWireResult,
  type McpReadResourceResult,
  TeaMcpStdioClient,
} from "../../../core/config/mcp/stdio-client.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import {
  type ManagedMcpServer,
  type ManagedMcpState,
  createMcpNamespaceName,
  createMcpToolRegistryState,
  ensureDiscoveryToolsActive,
  hideManagedServerTools,
  registerManagedServerTools,
  syncManagedResourceTools,
} from "./tool-adapter.js";

export type { ManagedMcpServer, ManagedMcpState };

export class TeaMcpBridgeManager {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly registry = createMcpToolRegistryState();
  private readonly listeners = new Set<() => void>();
  private servers: ManagedMcpServer[] = [];
  private configErrors: string[] = [];
  private configWarnings: string[] = [];
  private projectConfig?: string;
  private autoEnableCodemode = true;
  private cwd = process.cwd();
  private teaHome: string;
  private sessionAbort = new AbortController();
  private startEpoch = 0;
  private startPromise: Promise<void> | null = null;
  private getProviderToken?: (provider: string) => Promise<string | undefined>;

  constructor(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env) {
    this.pi = pi;
    this.env = env;
    this.teaHome = resolveTeaHome(env);
    this.sessionAbort.abort();
  }

  getServers(): readonly ManagedMcpServer[] { return this.servers; }
  getConfigErrors(): readonly string[] { return this.configErrors; }
  getConfigWarnings(): readonly string[] { return this.configWarnings; }
  getProjectConfigPath(): string | undefined { return this.projectConfig; }
  getAutoEnableCodemode(): boolean { return this.autoEnableCodemode; }
  findServer(name: string): ManagedMcpServer | undefined { return this.servers.find((s) => s.entry.name === name); }
  getToolOwnerServer(toolName: string): string | undefined { return this.registry.toolOwners.get(toolName)?.split("\0", 1)[0]; }
  ensureDiscoveryActive(ctx?: ExtensionContext): void { ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode, ctx); }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitChange(): void {
    for (const listener of this.listeners) listener();
  }

  startSession(ctx: ExtensionContext, projectTrusted = true): Promise<void> {
    const epoch = ++this.startEpoch;
    const prevClients = this.servers.map((s) => s.client).filter((c): c is TeaMcpStdioClient => Boolean(c));
    this.sessionAbort.abort();
    const abort = new AbortController();
    this.sessionAbort = abort;
    this.cwd = ctx.cwd || process.cwd();
    this.teaHome = resolveTeaHome(this.env);
    const reg = (ctx as { modelRegistry?: { getApiKeyForProvider?: (p: string) => Promise<string | undefined> } }).modelRegistry;
    this.getProviderToken = reg && typeof reg.getApiKeyForProvider === "function"
      ? (provider) => reg.getApiKeyForProvider!(provider)
      : undefined;

    const loaded = loadNativeMcpConfig({ teaHome: this.teaHome, cwd: this.cwd, projectTrusted });
    this.configErrors = [...loaded.errors];
    this.configWarnings = [...loaded.warnings];
    this.autoEnableCodemode = loaded.autoEnableCodemode;
    this.projectConfig = loaded.projectConfig;

    const merged = this.mergeExtensionRegisteredServers(loaded.servers);
    this.servers = merged.map((entry) => ({
      entry,
      sessionName: resolveBridgeSessionName(entry, this.cwd),
      state: entry.config.enabled === false ? "disabled" : "starting",
      tools: [],
      hasResources: false,
    }));
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode, ctx);
    this.emitChange();

    const task = (async () => {
      if (prevClients.length > 0) {
        await Promise.allSettled(prevClients.map((c) => c.close()));
      }
      if (epoch !== this.startEpoch || abort.signal.aborted) return;
      for (const server of this.servers) {
        if (server.entry.config.enabled !== false) {
          this.connectServerInBackground(server);
        }
      }
    })();
    this.startPromise = task;
    return task;
  }

  syncExtensionRegisteredServers(ctx?: ExtensionContext): void {
    if (this.sessionAbort.signal.aborted) return;
    const configured = this.servers.filter((s) => s.entry.scope !== "extension").map((s) => s.entry);
    const merged = this.mergeExtensionRegisteredServers(configured);
    const mergedNames = new Set(merged.map((e) => e.name));
    const existingByName = new Map(this.servers.map((s) => [s.entry.name, s]));

    for (const prev of this.servers) {
      if (prev.entry.scope === "extension" && !mergedNames.has(prev.entry.name)) {
        prev.attempt = undefined;
        void prev.client?.close();
        prev.client = undefined;
        hideManagedServerTools(this.pi, this.registry, prev.entry.name);
      }
    }

    const next: ManagedMcpServer[] = [];
    for (const entry of merged) {
      const prev = existingByName.get(entry.name);
      if (prev && (entry.scope !== "extension" || JSON.stringify(prev.entry.config) === JSON.stringify(entry.config))) {
        next.push(prev);
        continue;
      }
      if (prev) {
        prev.attempt = undefined;
        void prev.client?.close();
        prev.client = undefined;
        hideManagedServerTools(this.pi, this.registry, prev.entry.name);
      }
      const created: ManagedMcpServer = {
        entry,
        sessionName: resolveBridgeSessionName(entry, this.cwd),
        state: entry.config.enabled === false ? "disabled" : "starting",
        tools: [],
        hasResources: false,
      };
      next.push(created);
      if (entry.config.enabled !== false) this.connectServerInBackground(created);
    }
    this.servers = next;
    this.syncResources();
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode, ctx);
    this.emitChange();
  }

  private mergeExtensionRegisteredServers(configured: readonly NativeMcpServerEntry[]): NativeMcpServerEntry[] {
    const out = [...configured];
    const configuredNamespaces = new Set(configured.map((e) => createMcpNamespaceName(e.name)));
    const registered = typeof this.pi.getMcpServers === "function" ? this.pi.getMcpServers() : [];
    for (const item of registered) {
      if (configuredNamespaces.has(createMcpNamespaceName(item.name))) continue;
      out.push({
        name: item.name,
        config: item.config as NativeMcpServerConfig,
        source: item.extensionPath,
        scope: "extension",
      });
    }
    return out;
  }

  async waitForDirectServers(timeoutMs = 10_000, signal?: AbortSignal): Promise<void> {
    if (this.startPromise) await this.startPromise;
    const direct = this.servers.filter((s) => {
      if (s.entry.config.enabled === false) return false;
      const exps = new Set([s.entry.config.exposure ?? "codemode", ...Object.values(s.entry.config.toolExposure ?? {})]);
      return exps.has("direct");
    });
    await this.waitForServers(direct, timeoutMs, signal);
  }

  async waitForAllEnabled(timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (this.startPromise) await this.startPromise;
    const enabled = this.servers.filter((s) => s.entry.config.enabled !== false);
    await this.waitForServers(enabled, timeoutMs, signal);
  }

  async waitForServersMatching(
    predicate: (server: ManagedMcpServer) => boolean,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.startPromise) await this.startPromise;
    const targets = this.servers.filter((s) => s.entry.config.enabled !== false && predicate(s));
    await this.waitForServers(targets, timeoutMs, signal);
  }

  private async waitForServers(
    targets: readonly ManagedMcpServer[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const pending = targets.map((s) => s.ready).filter((p): p is Promise<void> => Boolean(p));
    if (pending.length === 0 || signal?.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolvePromise) => {
          timer = setTimeout(resolvePromise, timeoutMs);
          timer.unref?.();
          if (signal) {
            onAbort = () => resolvePromise();
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private async attachManagedClient(
    server: ManagedMcpServer,
    sessionName: string,
    ensuredMetadata: TeaMcpServerMetadata,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ): Promise<void> {
    if (server.client) await server.client.close();
    const client = new TeaMcpStdioClient({
      teaHome: this.teaHome,
      sessionName,
      env: this.env,
      defaultTimeoutMs: (server.entry.config.timeout ?? 60) * 1000,
    });
    client.onClose(() => {
      if (!isCurrent()) return;
      if (server.client === client && server.state === "connected") {
        server.state = "disconnected";
        this.emitChange();
      }
    });
    client.onNotification((method) => {
      if (method === "notifications/tools/list_changed" && isCurrent() && client.isConnected) {
        void this.refreshToolsForServer(server, client, isCurrent);
      }
    });
    const init = await client.start(signal);
    if (!isCurrent()) {
      await client.close();
      return;
    }
    server.client = client;
    server.instructions = init.instructions ?? (typeof ensuredMetadata.instructions === "string" ? ensuredMetadata.instructions : undefined);
    server.hasResources = Boolean(ensuredMetadata.hasResources ?? init.capabilities?.resources);
    await this.refreshToolsForServer(server, client, isCurrent);
    if (!isCurrent()) return;
    server.state = "connected";
    this.emitChange();
  }

  private connectServerInBackground(server: ManagedMcpServer): void {
    const attempt = Symbol();
    server.attempt = attempt;
    const { signal } = this.sessionAbort;
    const isCurrent = () => !signal.aborted && server.attempt === attempt && server.entry.config.enabled !== false;

    server.ready = (async () => {
      server.state = "connecting";
      server.error = undefined;
      server.hint = undefined;
      this.emitChange();

      try {
        const provider = "url" in server.entry.config ? server.entry.config.auth?.provider : undefined;
        const providerToken = provider && this.getProviderToken ? await this.getProviderToken(provider) : undefined;
        const { sessionName, input } = buildEnsureInputFromEntry(server.entry, this.cwd, this.env, providerToken);
        server.sessionName = sessionName;

        const ensured = await ensureTeaMcpSession({ teaHome: this.teaHome, input, env: this.env, signal });
        if (!isCurrent()) return;
        if (!ensured.ok) {
          server.state = ensured.needsAuth ? "needs-auth" : "failed";
          const rawMsg = ensured.unsupportedCommand
            ? "tea-mcp binary does not support 'session ensure/attach'; upgrade @futuretea/tea-mcp or unset TEA_MCP_BIN."
            : ensured.message;
          server.error = redactHighConfidenceSecrets(rawMsg).text;
          server.hint = ensured.hint ? redactHighConfidenceSecrets(ensured.hint).text : undefined;
          this.emitChange();
          return;
        }
        await this.attachManagedClient(server, sessionName, ensured.metadata, signal, isCurrent);
      } catch (err) {
        if (!isCurrent()) return;
        server.state = "failed";
        const msg = err instanceof Error ? err.message : String(err);
        server.error = redactHighConfidenceSecrets(msg).text;
        this.emitChange();
      }
    })();
  }

  private async refreshToolsForServer(
    server: ManagedMcpServer,
    client: TeaMcpStdioClient,
    isCurrent: () => boolean,
  ): Promise<void> {
    const tools = await client.listTools(this.sessionAbort.signal);
    if (!isCurrent()) return;
    server.tools = tools;
    registerManagedServerTools({
      pi: this.pi,
      state: this.registry,
      server,
      callTool: (serverName, toolName, args, signal) => this.executeToolCall(serverName, toolName, args, signal),
    });
    this.syncResources();
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode);
    this.emitChange();
  }

  private syncResources(): void {
    syncManagedResourceTools({
      pi: this.pi,
      state: this.registry,
      getResourceServers: () =>
        this.servers.filter(
          (s) => s.hasResources && s.state === "connected" && s.entry.config.enabled !== false && (s.entry.config.exposure ?? "codemode") !== "hidden",
        ),
      readResource: (serverName, uri, signal) => this.executeReadResource(serverName, uri, signal),
    });
  }

  private async ensureAttachedClient(serverName: string, signal?: AbortSignal): Promise<TeaMcpStdioClient> {
    if (this.startPromise) await this.startPromise;
    const server = this.findServer(serverName);
    if (!server || server.entry.config.enabled === false) {
      throw new Error(`MCP server "${serverName}" is disabled.`);
    }
    if (server.ready) await this.waitForServers([server], (server.entry.config.timeout ?? 60) * 1000, signal);
    if (server.state === "needs-auth") {
      throw new Error(`MCP server "${serverName}" requires sign-in. Run /mcp or 'tea mcp login ${serverName}'.`);
    }
    if (server.client?.isConnected) return server.client;
    if (server.state !== "connecting") {
      this.connectServerInBackground(server);
    }
    if (server.ready) await this.waitForServers([server], (server.entry.config.timeout ?? 60) * 1000, signal);
    if (server.client?.isConnected) return server.client;
    const safeErr = server.error ? redactHighConfidenceSecrets(server.error).text : undefined;
    throw new Error(safeErr || `MCP server "${serverName}" is not connected.`);
  }

  private async executeToolCall(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallToolWireResult> {
    const client = await this.ensureAttachedClient(serverName, signal);
    return await client.callTool(toolName, args, { signal });
  }

  private async executeReadResource(
    serverName: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<McpReadResourceResult> {
    const client = await this.ensureAttachedClient(serverName, signal);
    return await client.readResource(uri, { signal });
  }

  async reconnect(serverName: string): Promise<string | undefined> {
    const server = this.findServer(serverName);
    if (!server) return `MCP server "${serverName}" not found.`;
    if (server.entry.config.enabled === false) return `MCP server "${serverName}" is disabled.`;
    this.connectServerInBackground(server);
    if (server.ready) await server.ready;
    return server.state === "connected" ? undefined : server.error ?? `State: ${server.state}`;
  }

  startOAuthSignIn(
    serverName: string,
    callbacks: { readonly onAuthorizationUrl?: (url: string) => void; readonly signal?: AbortSignal },
  ): TeaMcpOAuthLoginHandle | { readonly error: string } {
    const server = this.findServer(serverName);
    if (!server || !("url" in server.entry.config)) {
      return { error: `MCP server "${serverName}" does not use OAuth.` };
    }
    const cfg = server.entry.config;
    let clientSecret: string | undefined;
    if (cfg.oauth?.clientSecret) {
      try {
        clientSecret = resolveMcpConfigValue(cfg.oauth.clientSecret, this.env, `MCP server "${serverName}" oauth.clientSecret`);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
    const combinedSignal = callbacks.signal
      ? AbortSignal.any([this.sessionAbort.signal, callbacks.signal])
      : this.sessionAbort.signal;
    return startTeaMcpOAuthLogin({
      teaHome: this.teaHome,
      serverUrl: cfg.url,
      profile: cfg.profile ?? "default",
      scope: cfg.oauth?.scope,
      clientId: cfg.oauth?.clientId,
      clientSecret,
      clientName: cfg.oauth?.clientName,
      callbackPort: cfg.oauth?.callbackPort,
      insecure: cfg.insecure,
      env: this.env,
      signal: combinedSignal,
      onAuthorizationUrl: callbacks.onAuthorizationUrl,
    });
  }

  async signOut(serverName: string): Promise<string | undefined> {
    const server = this.findServer(serverName);
    if (!server || !("url" in server.entry.config)) {
      return `MCP server "${serverName}" does not use OAuth.`;
    }
    const res = await logoutTeaMcpOAuth({
      teaHome: this.teaHome,
      serverUrl: server.entry.config.url,
      profile: server.entry.config.profile ?? "default",
      env: this.env,
    });
    await server.client?.close();
    server.client = undefined;
    await closeTeaMcpSession({ teaHome: this.teaHome, sessionName: server.sessionName, env: this.env });
    server.state = "needs-auth";
    hideManagedServerTools(this.pi, this.registry, serverName);
    this.syncResources();
    this.emitChange();
    return res.ok ? undefined : res.message;
  }

  async setEnabled(serverName: string, enabled: boolean, inProject = false): Promise<string | undefined> {
    const server = this.findServer(serverName);
    if (!server) return `MCP server "${serverName}" not found.`;
    if (server.entry.scope !== "extension") {
      const targetFile = inProject ? this.projectConfig : server.entry.override ?? server.entry.source;
      if (!targetFile) return "Project mcp.json is unavailable.";
      const res = await patchMcpServerConfig(targetFile, serverName, { enabled }, { override: inProject || server.entry.override !== undefined });
      if (!res.ok) return res.error;
      server.entry = {
        ...server.entry,
        ...(inProject && this.projectConfig ? { override: this.projectConfig } : {}),
        config: { ...server.entry.config, enabled },
      };
    } else {
      server.entry = { ...server.entry, config: { ...server.entry.config, enabled } };
    }
    if (!enabled) {
      server.attempt = undefined;
      await server.client?.close();
      server.client = undefined;
      server.state = "disabled";
      hideManagedServerTools(this.pi, this.registry, serverName);
      this.syncResources();
      this.emitChange();
      return undefined;
    }
    this.connectServerInBackground(server);
    return undefined;
  }

  async setExposure(serverName: string, exposure: NativeMcpExposure): Promise<string | undefined> {
    const server = this.findServer(serverName);
    if (!server) return `MCP server "${serverName}" not found.`;
    if (server.entry.scope !== "extension") {
      const targetFile = server.entry.override ?? server.entry.source;
      const res = await patchMcpServerConfig(targetFile, serverName, { exposure }, { override: server.entry.override !== undefined });
      if (!res.ok) return res.error;
    }
    server.entry = { ...server.entry, config: { ...server.entry.config, exposure } };
    if (server.state === "connected") {
      registerManagedServerTools({
        pi: this.pi,
        state: this.registry,
        server,
        callTool: (sName, tName, args, signal) => this.executeToolCall(sName, tName, args, signal),
        deactivateNonDirect: true,
      });
      this.syncResources();
    }
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode);
    this.emitChange();
    return undefined;
  }

  async readLogs(serverName: string, lines = 40): Promise<string> {
    const server = this.findServer(serverName);
    if (!server) return `MCP server "${serverName}" not found.`;
    return await readTeaMcpSessionLogs({
      teaHome: this.teaHome,
      sessionName: server.sessionName,
      lines,
      env: this.env,
    });
  }

  async shutdown(): Promise<void> {
    this.sessionAbort.abort();
    const clients = this.servers.map((s) => s.client).filter((c): c is TeaMcpStdioClient => Boolean(c));
    for (const s of this.servers) s.client = undefined;
    // Cleanly close stdio attach processes while leaving detached bridges alive for reuse.
    await Promise.allSettled(clients.map((c) => c.close()));
  }
}
