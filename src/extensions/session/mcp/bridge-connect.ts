import {
  type TeaMcpServerMetadata,
  ensureTeaMcpSession,
} from "../../../core/config/mcp/bridge-cli.js";
import { buildEnsureInputFromEntry } from "../../../core/config/mcp/session-key.js";
import { TeaMcpStdioClient } from "../../../core/config/mcp/stdio-client.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { applyServerEnsureFailure, resetManagedServerAuthState } from "./bridge-auth-ops.js";
import type { ManagedMcpServer } from "./tool-adapter.js";

export interface RunServerConnectDeps {
  readonly teaHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly getProviderToken?: (provider: string) => Promise<string | undefined>;
  readonly refreshTools: (
    server: ManagedMcpServer,
    client: TeaMcpStdioClient,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly clearFailedClient: (server: ManagedMcpServer) => Promise<void>;
  readonly onConnected: (server: ManagedMcpServer) => void;
  readonly onEmitChange: () => void;
  readonly onAttention?: (server: ManagedMcpServer) => void;
}

async function attachManagedClient(
  server: ManagedMcpServer,
  sessionName: string,
  ensuredMetadata: TeaMcpServerMetadata,
  signal: AbortSignal,
  isCurrent: () => boolean,
  deps: RunServerConnectDeps,
): Promise<void> {
  if (server.client) await server.client.close();
  const client = new TeaMcpStdioClient({
    teaHome: deps.teaHome,
    sessionName,
    env: deps.env,
    defaultTimeoutMs: (server.entry.config.timeout ?? 60) * 1000,
  });
  client.onClose(() => {
    if (!isCurrent()) return;
    if (server.client === client && server.state === "connected") {
      server.state = "disconnected";
      deps.onEmitChange();
    }
  });
  client.onNotification((method) => {
    if (method === "notifications/tools/list_changed" && isCurrent() && client.isConnected) {
      void deps.refreshTools(server, client, isCurrent, signal).catch(() => {});
    }
  });
  const init = await client.start(signal);
  if (!isCurrent()) {
    await client.close();
    return;
  }
  server.client = client;
  server.instructions =
    init.instructions ?? (typeof ensuredMetadata.instructions === "string" ? ensuredMetadata.instructions : undefined);
  server.hasResources = Boolean(ensuredMetadata.hasResources ?? init.capabilities?.resources);
  await deps.refreshTools(server, client, isCurrent, signal);
  if (!isCurrent()) return;
  server.state = "connected";
  deps.onConnected(server);
  deps.onEmitChange();
}

export async function runManagedServerConnectAttempt(params: {
  readonly server: ManagedMcpServer;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly notifyOnSettle: boolean;
  readonly deps: RunServerConnectDeps;
}): Promise<void> {
  const { server, signal, isCurrent, notifyOnSettle, deps } = params;
  server.state = "connecting";
  server.error = undefined;
  server.hint = undefined;
  resetManagedServerAuthState(server);
  deps.onEmitChange();
  try {
    const provider = "url" in server.entry.config ? server.entry.config.auth?.provider : undefined;
    const providerToken = provider && deps.getProviderToken ? await deps.getProviderToken(provider) : undefined;
    const { sessionName, input } = buildEnsureInputFromEntry(server.entry, deps.cwd, deps.env, providerToken);
    server.sessionName = sessionName;

    const ensured = await ensureTeaMcpSession({ teaHome: deps.teaHome, input, env: deps.env, signal });
    if (!isCurrent()) return;
    if (!ensured.ok) {
      applyServerEnsureFailure(server, ensured);
      await deps.clearFailedClient(server);
      deps.onEmitChange();
      if (notifyOnSettle) deps.onAttention?.(server);
      return;
    }
    server.authGrant = ensured.authGrant ?? undefined;
    server.authProvider = ensured.authProvider ?? undefined;
    server.authServerUrl = ensured.authServerUrl ?? undefined;
    server.authOriginFallback = ensured.authOriginFallback === true;
    server.authExpiresAt = ensured.authExpiresAt ?? undefined;
    await attachManagedClient(server, sessionName, ensured.metadata, signal, isCurrent, deps);
  } catch (err) {
    if (!isCurrent()) return;
    server.state = "failed";
    server.error = redactHighConfidenceSecrets(err instanceof Error ? err.message : String(err)).text;
    await deps.clearFailedClient(server);
    deps.onEmitChange();
    if (notifyOnSettle) deps.onAttention?.(server);
  }
}
