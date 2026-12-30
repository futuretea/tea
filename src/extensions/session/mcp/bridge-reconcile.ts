import { lstatSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type TeaMcpAuthProfileSummary,
  type TeaMcpSessionSummary,
  closeTeaMcpSessionDetailed,
  queryTeaMcpAuthProfiles,
  queryTeaMcpSessions,
} from "../../../core/config/mcp/bridge-cli.js";
import {
  type NativeMcpServerConfig,
  type NativeMcpServerEntry,
  removeMcpServerConfig,
  resolveGlobalMcpConfigPath,
  resolveProjectMcpConfigPath,
} from "../../../core/config/mcp/config.js";
import { resolveBridgeSessionName } from "../../../core/config/mcp/session-key.js";
import {
  computeAuthProfileSignature,
  resolveMatchingAuthProfile,
} from "../../../core/config/mcp/status.js";
import { type ManagedMcpServer, createMcpNamespaceName } from "./tool-adapter.js";

export type McpUninstallResult =
  | {
      readonly ok: true;
      readonly removedPath: string;
      readonly bridgeClosed: boolean;
      readonly isHttp: boolean;
      readonly serverUrl?: string;
      readonly profile?: string;
      readonly bridgeWarning?: string;
    }
  | { readonly ok: false; readonly error: string };

function statFingerprint(filePath: string): string {
  try {
    const st = lstatSync(filePath);
    return `1:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.isSymbolicLink() ? "l" : "f"}`;
  } catch {
    return "0";
  }
}

export function captureMcpConfigFingerprint(
  teaHome: string,
  cwd: string,
  projectTrusted: boolean,
): string {
  const globalFp = statFingerprint(resolveGlobalMcpConfigPath(teaHome));
  if (!projectTrusted) return `${globalFp}|untrusted`;
  const projectFp = statFingerprint(resolveProjectMcpConfigPath(cwd));
  return `${globalFp}|${projectFp}`;
}

export function getServerAuthSignature(
  server: ManagedMcpServer,
  profiles: readonly TeaMcpAuthProfileSummary[],
): string {
  if (!("url" in server.entry.config)) return "stdio";
  const matched = resolveMatchingAuthProfile(
    server.entry.config.url,
    server.entry.config.profile ?? "default",
    profiles,
  );
  return computeAuthProfileSignature(matched);
}

export interface ExternalProbeOutcome {
  readonly serversToReconnect: ManagedMcpServer[];
  readonly probeErrors: string[];
}

function shouldReconnectFromLiveSession(
  server: ManagedMcpServer,
  live: TeaMcpSessionSummary,
  liveSessionSnapshots: Map<string, string>,
  forceProbe: boolean,
): boolean {
  const liveSig = `${live.status}|${live.lastSeenAt ?? ""}|${live.target ?? ""}`;
  const prevSig = liveSessionSnapshots.get(server.entry.name);
  liveSessionSnapshots.set(server.entry.name, liveSig);
  if (server.state === "needs-auth" || server.state === "disconnected") return true;
  return forceProbe || prevSig !== liveSig;
}

function shouldReconnectFromAuthChange(
  server: ManagedMcpServer,
  profiles: readonly TeaMcpAuthProfileSummary[] | undefined,
  authSnapshots: Map<string, string>,
): boolean {
  if (!profiles || server.state !== "needs-auth" || !("url" in server.entry.config)) return false;
  const nextSig = getServerAuthSignature(server, profiles);
  const prevSig = authSnapshots.get(server.entry.name);
  authSnapshots.set(server.entry.name, nextSig);
  return prevSig !== undefined ? nextSig !== prevSig : nextSig !== "none";
}

function indexLiveSessions(sessions: readonly TeaMcpSessionSummary[]): Map<string, TeaMcpSessionSummary> {
  const map = new Map<string, TeaMcpSessionSummary>();
  for (const s of sessions) {
    if (s.status === "live") map.set(s.name, s);
  }
  return map;
}

export async function probeExternalMcpRecovery(params: {
  readonly servers: readonly ManagedMcpServer[];
  readonly authSnapshots: Map<string, string>;
  readonly liveSessionSnapshots: Map<string, string>;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly forceProbe?: boolean;
}): Promise<ExternalProbeOutcome> {
  const { servers, authSnapshots, liveSessionSnapshots, teaHome, env, signal, forceProbe = false } = params;
  const recoverable = servers.filter(
    (s) =>
      s.entry.config.enabled !== false &&
      (s.state === "needs-auth" || s.state === "disconnected" || s.state === "failed"),
  );
  if (recoverable.length === 0 && !forceProbe) {
    return { serversToReconnect: [], probeErrors: [] };
  }

  const [sessionsRes, profilesRes] = await Promise.all([
    queryTeaMcpSessions({ teaHome, env, signal }),
    queryTeaMcpAuthProfiles({ teaHome, env, signal }),
  ]);
  const probeErrors: string[] = [];
  if (!sessionsRes.ok) probeErrors.push(`tea-mcp session list failed: ${sessionsRes.message}`);
  if (!profilesRes.ok) probeErrors.push(`tea-mcp auth list failed: ${profilesRes.message}`);

  const liveByName = sessionsRes.ok ? indexLiveSessions(sessionsRes.sessions) : new Map<string, TeaMcpSessionSummary>();
  const profiles = profilesRes.ok ? profilesRes.profiles : undefined;
  const serversToReconnect: ManagedMcpServer[] = [];

  for (const server of recoverable) {
    const live = liveByName.get(server.sessionName);
    if (live) {
      if (shouldReconnectFromLiveSession(server, live, liveSessionSnapshots, forceProbe)) {
        serversToReconnect.push(server);
      }
      continue;
    }
    liveSessionSnapshots.delete(server.entry.name);
    if (shouldReconnectFromAuthChange(server, profiles, authSnapshots)) {
      serversToReconnect.push(server);
    }
  }
  return { serversToReconnect, probeErrors };
}

export async function removeConfiguredServerFiles(params: {
  readonly entry: NativeMcpServerEntry;
  readonly projectConfig: string | undefined;
}): Promise<{ readonly ok: true; readonly removedPath: string } | { readonly ok: false; readonly error: string }> {
  const { entry, projectConfig } = params;
  if (entry.scope === "extension") {
    return {
      ok: false,
      error: `MCP server "${entry.name}" is registered by an extension and cannot be uninstalled from mcp.json; disable it instead.`,
    };
  }
  const primary = await removeMcpServerConfig(entry.source, entry.name);
  if (!primary.ok) return { ok: false, error: primary.error };
  if (entry.override && entry.override !== entry.source) {
    const overrideRes = await removeMcpServerConfig(entry.override, entry.name);
    if (!overrideRes.ok) return { ok: false, error: overrideRes.error };
  } else if (entry.scope === "global" && projectConfig && projectConfig !== entry.source) {
    // Best-effort cleanup of any matching override in trusted .pi/mcp.json to avoid orphan warnings.
    await removeMcpServerConfig(projectConfig, entry.name).catch(() => undefined);
  }
  return { ok: true, removedPath: entry.source };
}

export function isOnlyExposureDiff(prev: NativeMcpServerEntry, next: NativeMcpServerEntry): boolean {
  if (prev.scope !== next.scope || prev.source !== next.source || prev.override !== next.override) {
    return false;
  }
  const stripExposure = (entry: NativeMcpServerEntry) => {
    const { exposure: _e, toolExposure: _te, ...rest } = entry.config;
    return JSON.stringify(rest);
  };
  return stripExposure(prev) === stripExposure(next);
}

export interface ConfigReconcilePlan {
  readonly nextServers: ManagedMcpServer[];
  readonly removed: ManagedMcpServer[];
  readonly disabled: ManagedMcpServer[];
  readonly exposureUpdated: ManagedMcpServer[];
  readonly toConnect: ManagedMcpServer[];
}

export function buildConfigReconcilePlan(
  prevServers: readonly ManagedMcpServer[],
  mergedEntries: readonly NativeMcpServerEntry[],
  cwd: string,
): ConfigReconcilePlan {
  const mergedNames = new Set(mergedEntries.map((e) => e.name));
  const prevByName = new Map(prevServers.map((s) => [s.entry.name, s]));
  const removed = prevServers.filter((s) => !mergedNames.has(s.entry.name));
  const nextServers: ManagedMcpServer[] = [];
  const disabled: ManagedMcpServer[] = [];
  const exposureUpdated: ManagedMcpServer[] = [];
  const toConnect: ManagedMcpServer[] = [];

  for (const entry of mergedEntries) {
    const prev = prevByName.get(entry.name);
    if (!prev) {
      const created: ManagedMcpServer = {
        entry,
        sessionName: resolveBridgeSessionName(entry, cwd),
        state: entry.config.enabled === false ? "disabled" : "starting",
        tools: [],
        hasResources: false,
      };
      nextServers.push(created);
      if (entry.config.enabled !== false) toConnect.push(created);
      continue;
    }
    if (JSON.stringify(prev.entry) === JSON.stringify(entry)) {
      nextServers.push(prev);
      continue;
    }
    const prevEntry = prev.entry;
    const onlyExposure = isOnlyExposureDiff(prevEntry, entry);
    prev.entry = entry;
    prev.sessionName = resolveBridgeSessionName(entry, cwd);
    nextServers.push(prev);
    if (entry.config.enabled === false) {
      disabled.push(prev);
    } else if (onlyExposure && prev.state === "connected") {
      exposureUpdated.push(prev);
    } else {
      toConnect.push(prev);
    }
  }
  return { nextServers, removed, disabled, exposureUpdated, toConnect };
}

export function mergeExtensionMcpServers(
  pi: ExtensionAPI,
  configured: readonly NativeMcpServerEntry[],
): NativeMcpServerEntry[] {
  const out = [...configured];
  const configuredNamespaces = new Set(configured.map((e) => createMcpNamespaceName(e.name)));
  const registered = typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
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

export function hasDirectMcpExposure(entry: NativeMcpServerEntry): boolean {
  return new Set([entry.config.exposure ?? "codemode", ...Object.values(entry.config.toolExposure ?? {})]).has("direct");
}

export async function waitForManagedServers(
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

export async function closeDisabledServerBridge(params: {
  readonly server: ManagedMcpServer;
  readonly inProject: boolean;
  readonly wasConnected: boolean;
  readonly teaHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionSignal: AbortSignal;
  readonly onAttention?: (message: string, level: "warning" | "error") => void;
}): Promise<string | undefined> {
  const { server, inProject, wasConnected, teaHome, env, sessionSignal, onAttention } = params;
  if (server.entry.scope === "extension" || inProject || server.entry.override) return undefined;
  const serverName = server.entry.name;
  if (wasConnected) {
    const closeRes = await closeTeaMcpSessionDetailed({ teaHome, sessionName: server.sessionName, env });
    return closeRes.ok ? undefined : `Disabled "${serverName}", but failed to close bridge: ${closeRes.message}`;
  }
  // Best-effort non-blocking close for connecting/starting/failed servers in case a detached bridge is live.
  void closeTeaMcpSessionDetailed({
    teaHome,
    sessionName: server.sessionName,
    env,
    signal: sessionSignal,
  }).then((res) => {
    if (!res.ok && !sessionSignal.aborted) {
      onAttention?.(`Disabled "${serverName}", but closing detached bridge failed: ${res.message}`, "warning");
    }
  });
  return undefined;
}
