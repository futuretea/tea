import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type NativeMcpExposure,
  type NativeMcpHttpConfig,
  loadNativeMcpConfig,
  patchMcpServerConfig,
} from "../../../core/config/mcp/config.js";
import {
  type TeaMcpOAuthLoginHandle,
  closeTeaMcpSessionDetailed,
  logoutTeaMcpOAuth,
  readTeaMcpSessionLogs,
} from "../../../core/config/mcp/bridge-cli.js";
import { resolveBridgeSessionName } from "../../../core/config/mcp/session-key.js";
import {
  type McpCallToolWireResult,
  type McpReadResourceResult,
  type TeaMcpStdioClient,
} from "../../../core/config/mcp/stdio-client.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import {
  type McpSignOutResult,
  formatShortServerError,
  matchesSharedOriginProfile,
  persistCatalogServerEntry,
  resetManagedServerAuthState,
  signOutManagedServer,
  startManagedServerOAuth,
} from "./bridge-auth-ops.js";
import { runManagedServerConnectAttempt } from "./bridge-connect.js";
import {
  type McpUninstallResult,
  buildConfigReconcilePlan,
  captureMcpConfigFingerprint,
  closeDisabledServerBridge,
  hasDirectMcpExposure,
  mergeExtensionMcpServers,
  probeExternalMcpRecovery,
  removeConfiguredServerFiles,
  waitForManagedServers,
} from "./bridge-reconcile.js";
import { syncManagedResourceTools } from "./resource-tools.js";
import {
  type ManagedMcpServer,
  type ManagedMcpState,
  createMcpToolRegistryState,
  ensureDiscoveryToolsActive,
  hideManagedServerTools,
  registerManagedPendingNamespace,
  registerManagedServerTools,
} from "./tool-adapter.js";

export type { ManagedMcpServer, ManagedMcpState, McpSignOutResult, McpUninstallResult };

export class TeaMcpBridgeManager {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly registry = createMcpToolRegistryState();
  private readonly listeners = new Set<() => void>();
  private readonly authSnapshots = new Map<string, string>();
  private readonly liveSessionSnapshots = new Map<string, string>();
  private servers: ManagedMcpServer[] = [];
  private configErrors: string[] = [];
  private configWarnings: string[] = [];
  private probeErrors: string[] = [];
  private projectConfig?: string;
  private projectTrusted = false;
  private configFingerprint = "";
  private autoEnableCodemode = true;
  private cwd = process.cwd();
  private teaHome: string;
  private sessionAbort = new AbortController();
  private startEpoch = 0;
  private startPromise: Promise<void> | null = null;
  private reconciling: Promise<boolean> | null = null;
  private getProviderToken?: (provider: string) => Promise<string | undefined>;
  private onAttention?: (message: string, level: "warning" | "error") => void;

  constructor(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env) {
    this.pi = pi;
    this.env = env;
    this.teaHome = resolveTeaHome(env);
    this.sessionAbort.abort();
  }

  getServers(): readonly ManagedMcpServer[] { return this.servers; }
  getConfigErrors(): readonly string[] { return this.configErrors; }
  getConfigWarnings(): readonly string[] { return this.configWarnings; }
  getProbeErrors(): readonly string[] { return this.probeErrors; }
  getProjectConfigPath(): string | undefined { return this.projectConfig; }
  getTeaHome(): string { return this.teaHome; }
  getEnv(): NodeJS.ProcessEnv { return this.env; }
  getAutoEnableCodemode(): boolean { return this.autoEnableCodemode; }
  findServer(name: string): ManagedMcpServer | undefined { return this.servers.find((s) => s.entry.name === name); }
  getToolOwnerServer(toolName: string): string | undefined { return this.registry.toolOwners.get(toolName)?.split("\0", 1)[0]; }
  ensureDiscoveryActive(ctx?: ExtensionContext): void { ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode, ctx); }
  setAttentionHandler(handler?: (message: string, level: "warning" | "error") => void): void { this.onAttention = handler; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitChange(): void {
    for (const listener of this.listeners) listener();
  }

  private refreshConfigFingerprint(): void {
    this.configFingerprint = captureMcpConfigFingerprint(this.teaHome, this.cwd, this.projectTrusted);
  }

  startSession(ctx: ExtensionContext, projectTrusted = false): Promise<void> {
    const epoch = ++this.startEpoch;
    const prevClients = this.servers.map((s) => s.client).filter((c): c is TeaMcpStdioClient => Boolean(c));
    this.sessionAbort.abort();
    const abort = new AbortController();
    this.sessionAbort = abort;
    this.cwd = ctx.cwd || process.cwd();
    this.teaHome = resolveTeaHome(this.env);
    this.projectTrusted = projectTrusted;
    this.authSnapshots.clear();
    this.liveSessionSnapshots.clear();
    this.probeErrors = [];
    const reg = (ctx as { modelRegistry?: { getApiKeyForProvider?: (p: string) => Promise<string | undefined> } }).modelRegistry;
    this.getProviderToken = reg && typeof reg.getApiKeyForProvider === "function"
      ? (provider) => reg.getApiKeyForProvider!(provider)
      : undefined;

    const loaded = loadNativeMcpConfig({ teaHome: this.teaHome, cwd: this.cwd, projectTrusted });
    this.refreshConfigFingerprint();
    this.configErrors = [...loaded.errors];
    this.configWarnings = [...loaded.warnings];
    this.autoEnableCodemode = loaded.autoEnableCodemode;
    this.projectConfig = loaded.projectConfig;

    const merged = mergeExtensionMcpServers(this.pi, loaded.servers);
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
      if (prevClients.length > 0) await Promise.allSettled(prevClients.map((c) => c.close()));
      if (epoch !== this.startEpoch || abort.signal.aborted) return;
      for (const server of this.servers) {
        if (server.entry.config.enabled !== false) this.connectServerInBackground(server);
      }
    })();
    this.startPromise = task;
    return task;
  }

  syncExtensionRegisteredServers(ctx?: ExtensionContext): void {
    if (this.sessionAbort.signal.aborted) return;
    const configured = this.servers.filter((s) => s.entry.scope !== "extension").map((s) => s.entry);
    const plan = buildConfigReconcilePlan(this.servers, mergeExtensionMcpServers(this.pi, configured), this.cwd);
    for (const prev of plan.removed) void this.teardownServer(prev, "disabled");
    for (const prev of plan.disabled) void this.teardownServer(prev, "disabled");
    this.servers = plan.nextServers;
    for (const s of plan.toConnect) this.connectServerInBackground(s);
    this.syncResources();
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode, ctx);
    this.emitChange();
  }

  async reconcileExternalState(
    ctx?: ExtensionContext,
    options?: { readonly forceProbe?: boolean; readonly waitTimeoutMs?: number },
  ): Promise<void> {
    while (!this.sessionAbort.signal.aborted && !ctx?.signal?.aborted) {
      if (this.reconciling) {
        if ((await this.reconciling) && !options?.forceProbe) return;
        continue;
      }
      const task = this.runReconcilePass(ctx, options);
      this.reconciling = task;
      try { await task; return; } finally { if (this.reconciling === task) this.reconciling = null; }
    }
  }

  private reconcileConfigFiles(ctx?: ExtensionContext): ManagedMcpServer[] {
    const nextFp = captureMcpConfigFingerprint(this.teaHome, this.cwd, this.projectTrusted);
    if (nextFp === this.configFingerprint) return [];
    const loaded = loadNativeMcpConfig({ teaHome: this.teaHome, cwd: this.cwd, projectTrusted: this.projectTrusted });
    this.configFingerprint = nextFp;
    this.configErrors = [...loaded.errors];
    this.configWarnings = [...loaded.warnings];
    this.autoEnableCodemode = loaded.autoEnableCodemode;
    this.projectConfig = loaded.projectConfig;

    const plan = buildConfigReconcilePlan(this.servers, mergeExtensionMcpServers(this.pi, loaded.servers), this.cwd);
    for (const prev of plan.removed) {
      prev.removed = true;
      this.authSnapshots.delete(prev.entry.name);
      this.liveSessionSnapshots.delete(prev.entry.name);
      void this.teardownServer(prev, "disabled");
    }
    for (const prev of plan.disabled) void this.teardownServer(prev, "disabled");
    this.servers = plan.nextServers;
    for (const srv of plan.exposureUpdated) {
      registerManagedServerTools({
        pi: this.pi, state: this.registry, server: srv,
        callTool: (sName, tName, args, sig) => this.executeToolCall(sName, tName, args, sig),
        deactivateNonDirect: true,
      });
    }
    for (const srv of plan.toConnect) this.connectServerInBackground(srv);
    this.syncResources();
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode, ctx);
    this.emitChange();
    return [...plan.toConnect];
  }

  private async runReconcilePass(
    ctx?: ExtensionContext,
    options?: { readonly forceProbe?: boolean; readonly waitTimeoutMs?: number },
  ): Promise<boolean> {
    if (this.startPromise) await this.startPromise;
    if (this.sessionAbort.signal.aborted || ctx?.signal?.aborted) return false;
    const started = this.reconcileConfigFiles(ctx);
    const signal = ctx?.signal ? AbortSignal.any([this.sessionAbort.signal, ctx.signal]) : this.sessionAbort.signal;
    const probe = await probeExternalMcpRecovery({
      servers: this.servers, authSnapshots: this.authSnapshots, liveSessionSnapshots: this.liveSessionSnapshots,
      teaHome: this.teaHome, env: this.env, signal, forceProbe: options?.forceProbe,
    });
    if (this.sessionAbort.signal.aborted || ctx?.signal?.aborted) return false;
    const errorsChanged = JSON.stringify(this.probeErrors) !== JSON.stringify(probe.probeErrors);
    this.probeErrors = probe.probeErrors;
    for (const srv of probe.serversToReconnect) {
      if (!started.includes(srv) && srv.state !== "connecting") {
        this.connectServerInBackground(srv);
        started.push(srv);
      }
    }
    if (errorsChanged) this.emitChange();
    if (started.length > 0) await waitForManagedServers(started, options?.waitTimeoutMs ?? 8_000, ctx?.signal);
    return !this.sessionAbort.signal.aborted && !ctx?.signal?.aborted;
  }

  async waitForDirectServers(timeoutMs = 10_000, signal?: AbortSignal): Promise<void> {
    if (this.startPromise) await this.startPromise;
    await waitForManagedServers(
      this.servers.filter((s) => s.entry.config.enabled !== false && hasDirectMcpExposure(s.entry)),
      timeoutMs,
      signal,
    );
  }

  async waitForAllEnabled(timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (this.startPromise) await this.startPromise;
    await waitForManagedServers(this.servers.filter((s) => s.entry.config.enabled !== false), timeoutMs, signal);
  }

  async waitForServersMatching(predicate: (server: ManagedMcpServer) => boolean, timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (this.startPromise) await this.startPromise;
    await waitForManagedServers(this.servers.filter((s) => s.entry.config.enabled !== false && predicate(s)), timeoutMs, signal);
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
    server.tools = [];
    server.hasResources = false;
    hideManagedServerTools(this.pi, this.registry, server.entry.name);
    return client ? client.close() : Promise.resolve();
  }

  private async clearFailedServerClient(server: ManagedMcpServer): Promise<void> {
    const client = server.client;
    server.client = undefined;
    server.tools = [];
    server.hasResources = false;
    hideManagedServerTools(this.pi, this.registry, server.entry.name);
    this.syncResources();
    if (client) await client.close().catch(() => undefined);
  }

  private notifyServerAttention(server: ManagedMcpServer): void {
    if (server.state === "needs-auth") {
      this.onAttention?.(`MCP "${server.entry.name}" requires sign-in — run /mcp login ${server.entry.name} or open /mcp.`, "warning");
    } else if (server.state === "failed") {
      this.onAttention?.(`MCP "${server.entry.name}" failed to connect: ${formatShortServerError(server.error, 120)} (run /mcp logs ${server.entry.name}).`, "error");
    }
  }

  private connectServerInBackground(server: ManagedMcpServer, options?: { readonly notifyOnSettle?: boolean }): void {
    const prevAbort = server.attemptAbort;
    const attempt = Symbol();
    const attemptAbort = new AbortController();
    server.attempt = attempt;
    server.attemptAbort = attemptAbort;
    const signal = AbortSignal.any([this.sessionAbort.signal, attemptAbort.signal]);
    const isCurrent = () => !signal.aborted && server.attempt === attempt && server.entry.config.enabled !== false;

    server.ready = runManagedServerConnectAttempt({
      server, signal, isCurrent, notifyOnSettle: options?.notifyOnSettle === true,
      deps: {
        teaHome: this.teaHome, cwd: this.cwd, env: this.env, getProviderToken: this.getProviderToken,
        refreshTools: (srv, client, cur, sig) => this.refreshToolsForServer(srv, client, cur, sig),
        clearFailedClient: (srv) => this.clearFailedServerClient(srv),
        onConnected: (srv) => { this.authSnapshots.delete(srv.entry.name); this.liveSessionSnapshots.delete(srv.entry.name); },
        onEmitChange: () => { this.emitChange(); },
        onAttention: (srv) => { this.notifyServerAttention(srv); },
      },
    });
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
      pi: this.pi, state: this.registry, server,
      callTool: (serverName, toolName, args, sig) => this.executeToolCall(serverName, toolName, args, sig),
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
    if (!server || server.entry.config.enabled === false) throw new Error(`MCP server "${serverName}" is disabled.`);
    if (server.ready) await waitForManagedServers([server], (server.entry.config.timeout ?? 60) * 1000, signal);
    if (server.state === "needs-auth") {
      throw new Error(`MCP server "${serverName}" requires sign-in. Run /mcp or 'tea mcp login ${serverName}'.`);
    }
    if (server.client?.isConnected) return server.client;
    if (server.state !== "connecting") this.connectServerInBackground(server);
    if (server.ready) await waitForManagedServers([server], (server.entry.config.timeout ?? 60) * 1000, signal);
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
      server: this.findServer(serverName), serverName, teaHome: this.teaHome, env: this.env,
      sessionSignal: this.sessionAbort.signal, ...callbacks,
    });
  }

  async signOut(serverName: string): Promise<McpSignOutResult> {
    const server = this.findServer(serverName);
    const res = await signOutManagedServer({ server, serverName, teaHome: this.teaHome, env: this.env });
    if (!res.ok || !server) return res;
    const closeErr = await this.disconnectSignedOutServer(server);
    this.syncResources();
    this.emitChange();
    return closeErr ? { ok: false, removed: res.removed, message: `Signed out, but failed to close bridge: ${closeErr}` } : res;
  }

  async signOutOrigin(originUrl: string, profile = "default"): Promise<string | undefined> {
    const res = await logoutTeaMcpOAuth({ teaHome: this.teaHome, serverUrl: originUrl, profile, env: this.env });
    if (!res.ok) return res.message ?? "Sign-out failed.";
    const closeErrors: string[] = [];
    for (const server of this.servers) {
      if (matchesSharedOriginProfile(server, originUrl, profile)) {
        const err = await this.disconnectSignedOutServer(server);
        if (err) closeErrors.push(`${server.entry.name}: ${err}`);
      }
    }
    this.syncResources();
    this.emitChange();
    return closeErrors.length > 0 ? `Signed out origin, but failed to close bridge(s): ${closeErrors.join("; ")}` : undefined;
  }

  private async disconnectSignedOutServer(server: ManagedMcpServer): Promise<string | undefined> {
    this.authSnapshots.delete(server.entry.name);
    this.liveSessionSnapshots.delete(server.entry.name);
    await this.teardownServer(server, "needs-auth");
    const closeRes = await closeTeaMcpSessionDetailed({ teaHome: this.teaHome, sessionName: server.sessionName, env: this.env });
    resetManagedServerAuthState(server);
    return closeRes.ok ? undefined : closeRes.message;
  }

  async uninstallServer(serverName: string): Promise<McpUninstallResult> {
    const server = this.findServer(serverName);
    if (!server) return { ok: false, error: `MCP server "${serverName}" not found.` };
    const removed = await removeConfiguredServerFiles({ entry: server.entry, projectConfig: this.projectConfig });
    if (!removed.ok) return removed;
    const httpCfg = "url" in server.entry.config ? server.entry.config : undefined;
    server.removed = true;
    await this.teardownServer(server, "disabled");
    this.servers = this.servers.filter((s) => s !== server);
    this.authSnapshots.delete(serverName);
    this.liveSessionSnapshots.delete(serverName);
    this.refreshConfigFingerprint();
    this.syncResources();
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode);
    this.emitChange();
    const closeRes = await closeTeaMcpSessionDetailed({ teaHome: this.teaHome, sessionName: server.sessionName, env: this.env });
    return {
      ok: true, removedPath: removed.removedPath, bridgeClosed: closeRes.ok && closeRes.closed, isHttp: Boolean(httpCfg),
      ...(httpCfg ? { serverUrl: httpCfg.url, ...(httpCfg.profile ? { profile: httpCfg.profile } : {}) } : {}),
      ...(closeRes.ok ? {} : { bridgeWarning: closeRes.message }),
    };
  }

  async installServerFromCatalog(params: {
    readonly name: string;
    readonly config: NativeMcpHttpConfig;
    readonly scope: "global" | "project";
  }): Promise<string | undefined> {
    const persisted = await persistCatalogServerEntry({
      ...params, teaHome: this.teaHome, projectConfig: this.projectConfig, existingServers: this.servers,
    });
    if (!persisted.ok) return persisted.error;
    const existingIdx = this.servers.findIndex((s) => s.entry.name === params.name);
    if (existingIdx >= 0) await this.teardownServer(this.servers[existingIdx]!, "disabled");
    const created: ManagedMcpServer = {
      entry: persisted.entry, sessionName: resolveBridgeSessionName(persisted.entry, this.cwd),
      state: "starting", tools: [], hasResources: false,
    };
    if (existingIdx >= 0) this.servers[existingIdx] = created;
    else this.servers.push(created);
    this.refreshConfigFingerprint();
    ensureDiscoveryToolsActive(this.pi, this.servers, this.autoEnableCodemode);
    this.emitChange();
    this.connectServerInBackground(created, { notifyOnSettle: true });
    return undefined;
  }

  async setEnabled(serverName: string, enabled: boolean, inProject = false): Promise<string | undefined> {
    const server = this.findServer(serverName);
    if (!server) return `MCP server "${serverName}" not found.`;
    const wasConnected = server.state === "connected" || server.state === "disconnected";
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
      this.refreshConfigFingerprint();
    } else {
      server.entry = { ...server.entry, config: { ...server.entry.config, enabled } };
    }
    if (!enabled) {
      await this.teardownServer(server, "disabled");
      this.syncResources();
      this.emitChange();
      return await closeDisabledServerBridge({
        server, inProject, wasConnected, teaHome: this.teaHome, env: this.env,
        sessionSignal: this.sessionAbort.signal, onAttention: this.onAttention,
      });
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
      this.refreshConfigFingerprint();
    }
    server.entry = { ...server.entry, config: { ...server.entry.config, exposure } };
    if (server.state === "connected") {
      registerManagedServerTools({
        pi: this.pi, state: this.registry, server,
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
    await Promise.allSettled(clients.map((c) => c.close()));
  }
}
