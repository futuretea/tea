import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type NativeMcpExposure,
  type NativeMcpHttpConfig,
  type NativeMcpServerConfig,
  type NativeMcpServerEntry,
  loadNativeMcpConfig,
  patchMcpServerConfig,
} from "../../../core/config/mcp/config.js";
import {
  type TeaMcpOAuthLoginHandle,
  type TeaMcpServerMetadata,
  closeTeaMcpSession,
  ensureTeaMcpSession,
  logoutTeaMcpOAuth,
  readTeaMcpSessionLogs,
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
  type McpSignOutResult,
  applyServerEnsureFailure,
  matchesSharedOriginProfile,
  persistCatalogServerEntry,
  resetManagedServerAuthState,
  signOutManagedServer,
  startManagedServerOAuth,
} from "./bridge-auth-ops.js";
import { syncManagedResourceTools } from "./resource-tools.js";
import {
  type ManagedMcpServer,
  type ManagedMcpState,
  createMcpNamespaceName,
  createMcpToolRegistryState,
  ensureDiscoveryToolsActive,
  hideManagedServerTools,
  registerManagedPendingNamespace,
  registerManagedServerTools,
} from "./tool-adapter.js";

export type { ManagedMcpServer, ManagedMcpState, McpSignOutResult };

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
  getTeaHome(): string { return this.teaHome; }
  getEnv(): NodeJS.ProcessEnv { return this.env; }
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

  startSession(ctx: ExtensionContext, projectTrusted = false): Promise<void> {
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
        void this.teardownServer(prev, "disabled");
      }
    }

    const next: ManagedMcpServer[] = [];
    for (const entry of merged) {
      const prev = existingByName.get(entry.name);
      if (prev && (entry.scope !== "extension" || JSON.stringify(prev.entry.config) === JSON.stringify(entry.config))) {
        next.push(prev);
        continue;
      }
      if (prev) void this.teardownServer(prev, "disabled");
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
    await this.waitForServers(
      this.servers.filter((s) => s.entry.config.enabled !== false && new Set([s.entry.config.exposure ?? "codemode", ...Object.values(s.entry.config.toolExposure ?? {})]).has("direct")),
      timeoutMs,
      signal,
    );
  }

  async waitForAllEnabled(timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (this.startPromise) await this.startPromise;
    await this.waitForServers(this.servers.filter((s) => s.entry.config.enabled !== false), timeoutMs, signal);
  }

  async waitForServersMatching(predicate: (server: ManagedMcpServer) => boolean, timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (this.startPromise) await this.startPromise;
    await this.waitForServers(this.servers.filter((s) => s.entry.config.enabled !== false && predicate(s)), timeoutMs, signal);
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
        void this.refreshToolsForServer(server, client, isCurrent, signal).catch(() => {});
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
    await this.refreshToolsForServer(server, client, isCurrent, signal);
    if (!isCurrent()) return;
    server.state = "connected";
    this.emitChange();
  }

  private cancelServerAttempt(server: ManagedMcpServer): void {
    server.attempt = undefined;
    server.attemptAbort?.abort();
    server.attemptAbort = undefined;
  }

  private teardownServer(server: ManagedMcpServer, nextState: "disabled" | "needs-auth"): Promise<void> {
    server.state = nextState;
    this.cancelServerAttempt(server);
    const client = server.client;
    server.client = undefined;
    hideManagedServerTools(this.pi, this.registry, server.entry.name);
    return client ? client.close() : Promise.resolve();
  }

  private connectServerInBackground(server: ManagedMcpServer): void {
    const prevAbort = server.attemptAbort;
    const attempt = Symbol();
    const attemptAbort = new AbortController();
    server.attempt = attempt;
    server.attemptAbort = attemptAbort;
    const signal = AbortSignal.any([this.sessionAbort.signal, attemptAbort.signal]);
    const isCurrent = () => !signal.aborted && server.attempt === attempt && server.entry.config.enabled !== false;

    server.ready = (async () => {
      server.state = "connecting";
      server.error = undefined;
      server.hint = undefined;
      resetManagedServerAuthState(server);
      this.emitChange();
      try {
        const provider = "url" in server.entry.config ? server.entry.config.auth?.provider : undefined;
        const providerToken = provider && this.getProviderToken ? await this.getProviderToken(provider) : undefined;
        const { sessionName, input } = buildEnsureInputFromEntry(server.entry, this.cwd, this.env, providerToken);
        server.sessionName = sessionName;

        const ensured = await ensureTeaMcpSession({ teaHome: this.teaHome, input, env: this.env, signal });
        if (!isCurrent()) return;
        if (!ensured.ok) {
          applyServerEnsureFailure(server, ensured);
          this.emitChange();
          return;
        }
        server.authGrant = ensured.authGrant ?? undefined;
        server.authProvider = ensured.authProvider ?? undefined;
        server.authServerUrl = ensured.authServerUrl ?? undefined;
        server.authOriginFallback = ensured.authOriginFallback === true;
        await this.attachManagedClient(server, sessionName, ensured.metadata, signal, isCurrent);
      } catch (err) {
        if (!isCurrent()) return;
        server.state = "failed";
        server.error = redactHighConfidenceSecrets(err instanceof Error ? err.message : String(err)).text;
        this.emitChange();
      }
    })();
    registerManagedPendingNamespace(this.pi, this.registry, server, server.ready, attempt);
    prevAbort?.abort();
  }

  private async refreshToolsForServer(
    server: ManagedMcpServer,
    client: TeaMcpStdioClient,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const tools = await client.listTools(signal);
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

  private async executeToolCall(serverName: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallToolWireResult> {
    return await (await this.ensureAttachedClient(serverName, signal)).callTool(toolName, args, { signal });
  }

  private async executeReadResource(serverName: string, uri: string, signal?: AbortSignal): Promise<McpReadResourceResult> {
    return await (await this.ensureAttachedClient(serverName, signal)).readResource(uri, { signal });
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
    return startManagedServerOAuth({
      server: this.findServer(serverName),
      serverName,
      teaHome: this.teaHome,
      env: this.env,
      sessionSignal: this.sessionAbort.signal,
      ...callbacks,
    });
  }

  async signOut(serverName: string): Promise<McpSignOutResult> {
    const server = this.findServer(serverName);
    const res = await signOutManagedServer({ server, serverName, teaHome: this.teaHome, env: this.env });
    if (!res.ok || !server) return res;
    await this.disconnectSignedOutServer(server);
    this.syncResources();
    this.emitChange();
    return res;
  }

  async signOutOrigin(originUrl: string, profile = "default"): Promise<string | undefined> {
    const res = await logoutTeaMcpOAuth({ teaHome: this.teaHome, serverUrl: originUrl, profile, env: this.env });
    if (!res.ok) return res.message ?? "Sign-out failed.";
    for (const server of this.servers) {
      if (matchesSharedOriginProfile(server, originUrl, profile)) await this.disconnectSignedOutServer(server);
    }
    this.syncResources();
    this.emitChange();
    return undefined;
  }

  private async disconnectSignedOutServer(server: ManagedMcpServer): Promise<void> {
    await this.teardownServer(server, "needs-auth");
    await closeTeaMcpSession({ teaHome: this.teaHome, sessionName: server.sessionName, env: this.env });
    resetManagedServerAuthState(server);
  }

  async installServerFromCatalog(params: {
    readonly name: string;
    readonly config: NativeMcpHttpConfig;
    readonly scope: "global" | "project";
  }): Promise<string | undefined> {
    const persisted = await persistCatalogServerEntry({
      ...params,
      teaHome: this.teaHome,
      projectConfig: this.projectConfig,
      existingServers: this.servers,
    });
    if (!persisted.ok) return persisted.error;
    const existingIdx = this.servers.findIndex((s) => s.entry.name === params.name);
    if (existingIdx >= 0) {
      await this.teardownServer(this.servers[existingIdx]!, "disabled");
    }
    const created: ManagedMcpServer = {
      entry: persisted.entry,
      sessionName: resolveBridgeSessionName(persisted.entry, this.cwd),
      state: "starting",
      tools: [],
      hasResources: false,
    };
    if (existingIdx >= 0) this.servers[existingIdx] = created;
    else this.servers.push(created);
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode);
    this.emitChange();
    this.connectServerInBackground(created);
    return undefined;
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
      await this.teardownServer(server, "disabled");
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
    return await readTeaMcpSessionLogs({ teaHome: this.teaHome, sessionName: server.sessionName, lines, env: this.env });
  }

  async shutdown(): Promise<void> {
    this.sessionAbort.abort();
    const clients = this.servers.map((s) => s.client).filter((c): c is TeaMcpStdioClient => Boolean(c));
    for (const s of this.servers) s.client = undefined;
    // Cleanly close stdio attach processes while leaving detached bridges alive for reuse.
    await Promise.allSettled(clients.map((c) => c.close()));
  }
}
