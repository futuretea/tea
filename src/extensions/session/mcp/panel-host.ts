import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { NativeMcpExposure } from "../../../core/config/mcp/config.js";
import { type TeaMcpRegistryRecord, normalizeComparableUrl } from "../../../core/config/mcp/registry-cli.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolveListNavigationIndex,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../branch-state.js";
import { formatMcpPlainStatusFromSnapshot, formatShortServerError } from "./bridge-auth-ops.js";
import type { ManagedMcpServer, TeaMcpBridgeManager } from "./bridge-manager.js";
import { type McpAuthTarget, McpAuthSubView } from "./panel-auth.js";
import { McpCatalogSubView } from "./panel-catalog.js";
import { McpConfirmSubView, type McpUninstallConfirmTarget } from "./panel-confirm.js";
import {
  buildMcpMainHints,
  renderMcpPanelDetailBody,
  renderMcpPanelListBody,
  renderMcpPanelLogsBody,
} from "./panel-render.js";

const EXPOSURE_CYCLE: readonly NativeMcpExposure[] = ["codemode", "deferred", "direct", "hidden"];

export interface PanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export type PanelMode = "list" | "detail" | "auth" | "oauth" | "confirm" | "catalog" | "logs";

export interface OpenTeaMcpPanelOptions {
  readonly initialMode?: PanelMode;
  readonly initialServer?: string;
  readonly initialRegistry?: string;
  readonly teaHome: string;
}

export function formatMcpPlainStatus(manager: TeaMcpBridgeManager, teaHome: string): string {
  return formatMcpPlainStatusFromSnapshot({
    servers: manager.getServers(),
    warnings: manager.getConfigWarnings(),
    errors: manager.getConfigErrors(),
    probeErrors: manager.getProbeErrors?.() ?? [],
    teaHome,
  });
}

export class TeaMcpPanel {
  focused = false;
  readonly capturesViewportInput = true;
  private mode: Exclude<PanelMode, "oauth"> = "list";
  private returnMode: "list" | "detail" | "catalog" = "detail";
  private selectedIndex = 0;
  private detailCursor = 0;
  private logLines: string[] = [];
  private logScroll = 0;
  private lastBodyBudget = 8;
  private logsRequestEpoch = 0;
  private signOutRequestEpoch = 0;
  private installWatchEpoch = 0;
  private statusBanner = "";
  private readonly authView: McpAuthSubView;
  private readonly confirmView: McpConfirmSubView;
  private readonly catalogView: McpCatalogSubView;
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(
    private readonly manager: TeaMcpBridgeManager,
    private readonly tui: PanelTuiLike,
    private readonly theme: FooterThemeAdapter,
    private readonly teaHome: string,
    private readonly onDone: () => void,
    options?: { initialMode?: PanelMode; initialServer?: string; initialRegistry?: string },
  ) {
    const servers = this.manager.getServers();
    let initialServerFound = true;
    if (options?.initialServer) {
      const idx = servers.findIndex((s) => s.entry.name === options.initialServer);
      if (idx >= 0) this.selectedIndex = idx;
      else initialServerFound = false;
    }
    this.authView = this.createAuthView();
    this.confirmView = this.createConfirmView();
    this.catalogView = this.createCatalogView();
    this.unsubscribe = this.manager.subscribe(() => { if (!this.closed) this.tui.requestRender(); });
    this.applyInitialMode(options, servers.length, initialServerFound);
  }

  private createAuthView(): McpAuthSubView {
    return new McpAuthSubView({
      teaHome: this.teaHome,
      env: this.manager.getEnv(),
      requestRender: () => { if (!this.closed) this.tui.requestRender(); },
      onAuthDone: (res) => { this.handleAuthCompleted(res); },
      onAuthCancelled: () => {
        this.mode = this.returnMode;
        this.setBanner("Sign-in cancelled.");
      },
    });
  }

  private createConfirmView(): McpConfirmSubView {
    return new McpConfirmSubView({
      requestRender: () => { if (!this.closed) this.tui.requestRender(); },
      onConfirmOriginLogout: (target) => {
        this.mode = this.returnMode;
        void this.manager.signOutOrigin(target.origin, target.profile).then((err) => {
          if (!this.closed) {
            this.setBanner(err ? `Origin sign-out failed: ${err}` : `Signed out shared origin ${target.origin} (profile "${target.profile}").`);
          }
        });
      },
      onCancelOriginLogout: () => { this.mode = this.returnMode; this.setBanner("Kept shared origin credential unchanged."); },
      onConfirmUninstall: (target) => { this.executeUninstall(target); },
      onCancelUninstall: () => { this.mode = this.returnMode; this.setBanner("Uninstall cancelled."); },
    });
  }

  private createCatalogView(): McpCatalogSubView {
    return new McpCatalogSubView({
      teaHome: this.teaHome,
      env: this.manager.getEnv(),
      canInstallProject: () => Boolean(this.manager.getProjectConfigPath()),
      getInstalledServersByUrl: () => {
        const map = new Map<string, ManagedMcpServer>();
        for (const s of this.manager.getServers()) {
          if ("url" in s.entry.config) map.set(normalizeComparableUrl(s.entry.config.url), s);
        }
        return map;
      },
      requestRender: () => { if (!this.closed) this.tui.requestRender(); },
      setBanner: (msg) => { this.setBanner(msg); },
      onRequestRegistryAuth: (reg) => { this.beginAuthForRegistry(reg); },
      onInstallServer: async (params) => await this.manager.installServerFromCatalog(params),
      onServerInstalled: (name) => { this.watchInstalledServer(name); },
      onManageInstalledServer: (srv) => { this.manageInstalledFromCatalog(srv); },
      onRequestUninstallServer: (srv) => { this.beginUninstallServer(srv, "catalog"); },
      onBack: () => { this.mode = "list"; this.tui.requestRender(); },
      onClose: () => { this.close(); },
    });
  }

  private applyInitialMode(
    options: { initialMode?: PanelMode; initialServer?: string; initialRegistry?: string } | undefined,
    serverCount: number,
    initialServerFound: boolean,
  ): void {
    const mode = options?.initialMode;
    if (mode === "catalog") { this.mode = "catalog"; this.catalogView.open(options?.initialRegistry); return; }
    if (!initialServerFound && options?.initialServer) {
      this.setBanner(`MCP server "${options.initialServer}" not found.`);
      return;
    }
    if (mode === "oauth") { this.beginAuthForSelected("oauth"); return; }
    if (mode === "auth") { this.beginAuthForSelected("choose"); return; }
    if (mode === "logs") { void this.openLogsForSelected(); return; }
    if (mode === "detail" && serverCount > 0) this.mode = "detail";
  }

  private getSelectedServer(): ManagedMcpServer | undefined {
    const servers = this.manager.getServers();
    if (servers.length === 0) return undefined;
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, servers.length - 1));
    return servers[this.selectedIndex];
  }

  private selectServerByName(name: string): ManagedMcpServer | undefined {
    const servers = this.manager.getServers();
    const idx = servers.findIndex((s) => s.entry.name === name);
    if (idx < 0) return undefined;
    this.selectedIndex = idx;
    return servers[idx];
  }

  private setBanner(text: string): void {
    this.statusBanner = sanitizeTerminalInlineText(redactHighConfidenceSecrets(text).text);
    this.tui.requestRender();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.installWatchEpoch += 1;
    this.authView.dispose();
    this.confirmView.clear();
    this.catalogView.dispose();
    this.unsubscribe();
  }

  private close(): void {
    if (this.closed) return;
    this.dispose();
    this.onDone();
  }

  private canAutoNavigate(): boolean {
    return this.mode !== "auth" && this.mode !== "confirm" && this.mode !== "logs" && !(this.mode === "catalog" && this.catalogView.isTyping());
  }

  private watchInstalledServer(name: string): void {
    const epoch = ++this.installWatchEpoch;
    const srv = this.manager.getServers().find((s) => s.entry.name === name);
    if (!srv?.ready) return;
    void srv.ready.then(() => {
      if (this.closed || this.installWatchEpoch !== epoch) return;
      const cur = this.manager.getServers().find((s) => s.entry.name === name);
      if (!cur || cur.removed) return;
      if (cur.state === "connected") { this.setBanner(`Installed & connected "${name}" (${cur.tools.length} tools ready).`); return; }
      if (cur.state === "needs-auth" && "url" in cur.entry.config) {
        if (this.canAutoNavigate()) {
          this.selectServerByName(name);
          this.openAuthForServer(cur, "choose", "detail");
          this.setBanner(`Installed "${name}" — sign-in required. Choose an auth method:`);
        } else {
          this.setBanner(`Installed "${name}" — sign-in required (select it and press l).`);
        }
        return;
      }
      if (cur.state === "failed") {
        if (this.canAutoNavigate()) { this.selectServerByName(name); this.mode = "detail"; this.detailCursor = 0; }
        this.setBanner(`Installed "${name}", connection failed: ${formatShortServerError(cur.error, 80)} (press v for logs, r to retry).`);
      }
    });
  }

  private manageInstalledFromCatalog(server: ManagedMcpServer): void {
    this.selectServerByName(server.entry.name);
    if (server.state === "needs-auth" && "url" in server.entry.config) {
      this.openAuthForServer(server, "choose", "detail");
      this.setBanner(`"${server.entry.name}" requires sign-in. Choose an auth method:`);
      return;
    }
    this.mode = "detail";
    this.detailCursor = 0;
    this.tui.requestRender();
  }

  private openAuthForServer(server: ManagedMcpServer, initial: "choose" | "oauth", returnTo: "list" | "detail" | "catalog"): void {
    if (!("url" in server.entry.config)) {
      this.setBanner(`"${server.entry.name}" is a stdio server and does not use HTTP auth.`);
      return;
    }
    this.returnMode = returnTo;
    const target: McpAuthTarget = {
      kind: "server",
      label: server.entry.name,
      serverUrl: server.entry.config.url,
      profile: server.entry.config.profile ?? "default",
      insecure: server.entry.config.insecure,
      defaultProvider: server.entry.config.credentialProvider ?? server.authProvider,
      startOAuth: (callbacks) => this.manager.startOAuthSignIn(server.entry.name, callbacks),
    };
    this.mode = "auth";
    if (initial === "oauth") this.authView.openOAuth(target);
    else this.authView.openChooser(target);
  }

  private handleAuthCompleted(res: { readonly ok: boolean; readonly target: McpAuthTarget; readonly message?: string }): void {
    if (this.closed) return;
    this.mode = this.returnMode;
    if (!res.ok) {
      this.setBanner(res.message ? `Sign-in failed: ${res.message}` : "Sign-in cancelled.");
      return;
    }
    if (res.target.kind === "registry") {
      this.setBanner(`Signed in to registry "${res.target.label}". Refreshing catalog…`);
      this.catalogView.refreshAfterAuth();
      return;
    }
    this.setBanner(`Signed in "${res.target.label}" (Keychain). Reconnecting bridge…`);
    void this.manager.reconnect(res.target.label).then((err) => {
      if (this.closed) return;
      if (err) { this.setBanner(`Signed in, reconnect failed: ${err}`); return; }
      const srv = this.manager.getServers().find((s) => s.entry.name === res.target.label);
      const toolsNote = srv && srv.state === "connected" ? ` (${srv.tools.length} tools ready)` : "";
      this.setBanner(`Signed in and connected "${res.target.label}"${toolsNote}.`);
    });
  }

  private beginAuthForSelected(initial: "choose" | "oauth"): void {
    const server = this.getSelectedServer();
    if (!server) { this.setBanner("No MCP server selected."); return; }
    this.openAuthForServer(server, initial, this.mode === "list" ? "list" : "detail");
  }

  private beginAuthForRegistry(registry: TeaMcpRegistryRecord): void {
    this.returnMode = "catalog";
    this.mode = "auth";
    this.authView.openChooser({
      kind: "registry",
      label: registry.name,
      baseUrl: registry.baseUrl,
      profile: registry.profile ?? "default",
      insecure: registry.insecure,
      defaultProvider: registry.credentialProvider ?? undefined,
    });
  }

  private beginUninstallServer(server: ManagedMcpServer, returnTo: "list" | "detail" | "catalog"): void {
    if (server.entry.scope === "extension") {
      this.setBanner(`"${server.entry.name}" is extension-registered and cannot be uninstalled; press d to disable.`);
      return;
    }
    this.returnMode = returnTo;
    this.mode = "confirm";
    const httpCfg = "url" in server.entry.config ? server.entry.config : undefined;
    this.confirmView.openUninstallConfirm({
      serverName: server.entry.name,
      configPath: server.entry.source,
      isHttp: Boolean(httpCfg),
      ...(httpCfg ? { serverUrl: httpCfg.url, ...(httpCfg.profile ? { profile: httpCfg.profile } : {}) } : {}),
      scope: server.entry.scope,
    });
  }

  private executeUninstall(target: McpUninstallConfirmTarget): void {
    this.mode = this.returnMode === "detail" ? "list" : this.returnMode;
    this.setBanner(`Uninstalling "${target.serverName}"…`);
    void this.manager.uninstallServer(target.serverName).then((res) => {
      if (this.closed) return;
      if (!res.ok) { this.setBanner(`Uninstall failed: ${res.error}`); return; }
      const remaining = this.manager.getServers().length;
      this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, remaining - 1)));
      const credNote = res.isHttp ? " (Keychain credentials kept)" : "";
      const warnNote = res.bridgeWarning ? ` [bridge warning: ${res.bridgeWarning}]` : "";
      this.setBanner(`Uninstalled "${target.serverName}"${credNote}.${warnNote}`);
    });
  }

  private async openLogsForSelected(): Promise<void> {
    const server = this.getSelectedServer();
    if (!server) return;
    const epoch = ++this.logsRequestEpoch;
    this.mode = "logs";
    this.logScroll = 0;
    this.logLines = ["Loading session logs…"];
    this.tui.requestRender();
    const raw = await this.manager.readLogs(server.entry.name, 80);
    if (this.closed || this.logsRequestEpoch !== epoch || this.mode !== "logs") return;
    const redacted = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(raw).text);
    this.logLines = redacted ? redacted.split("\n") : ["(no logs yet)"];
    this.logScroll = Math.max(0, this.logLines.length - this.lastBodyBudget);
    this.tui.requestRender();
  }

  private cycleExposure(): void {
    const server = this.getSelectedServer();
    if (!server) return;
    const cur = server.entry.config.exposure ?? "codemode";
    const next = EXPOSURE_CYCLE[(EXPOSURE_CYCLE.indexOf(cur) + 1) % EXPOSURE_CYCLE.length]!;
    void this.manager.setExposure(server.entry.name, next).then((err) => {
      if (!this.closed) this.setBanner(err ? `Exposure update failed: ${err}` : `${server.entry.name}: exposure -> ${next}`);
    });
  }

  private toggleEnabled(inProject: boolean): void {
    const server = this.getSelectedServer();
    if (!server) return;
    const next = server.entry.config.enabled === false;
    void this.manager.setEnabled(server.entry.name, next, inProject).then((err) => {
      if (!this.closed) {
        const label = next ? "enabled" : "disabled";
        const scope = inProject ? " (project override)" : "";
        this.setBanner(err ? `Toggle failed: ${err}` : `${server.entry.name}: ${label}${scope}`);
      }
    });
  }

  private handleReconnectSelected(server: ManagedMcpServer): void {
    this.setBanner(`Reconnecting "${server.entry.name}"…`);
    void this.manager.reconnect(server.entry.name).then((err) => {
      if (this.closed) return;
      const cur = this.manager.getServers().find((s) => s.entry.name === server.entry.name);
      const toolsNote = !err && cur ? ` (${cur.tools.length} tools ready)` : "";
      this.setBanner(err ? `Reconnect failed: ${err}` : `Connected "${server.entry.name}"${toolsNote}.`);
    });
  }

  private handleSignOutSelected(): void {
    const server = this.getSelectedServer();
    if (!server) return;
    const epoch = ++this.signOutRequestEpoch;
    void this.manager.signOut(server.entry.name).then((res) => {
      if (this.closed || this.signOutRequestEpoch !== epoch) return;
      if (res.sharedOrigin) {
        if (this.mode !== "list" && this.mode !== "detail") return;
        this.returnMode = this.mode;
        this.mode = "confirm";
        this.confirmView.openLogoutConfirm({ serverName: server.entry.name, ...res.sharedOrigin });
        return;
      }
      this.setBanner(res.ok ? `Signed out "${server.entry.name}" (Keychain cleared).` : `Sign-out failed: ${res.message ?? "unknown error"}`);
    });
  }

  private handleCommonServerAction(data: string): boolean {
    const server = this.getSelectedServer();
    if (!server) return false;
    const actions: Record<string, () => void> = {
      r: () => this.handleReconnectSelected(server),
      l: () => this.beginAuthForSelected("choose"),
      o: () => this.handleSignOutSelected(),
      e: () => this.cycleExposure(),
      d: () => this.toggleEnabled(false),
      x: () => this.beginUninstallServer(server, this.mode === "list" ? "list" : "detail"),
      v: () => { void this.openLogsForSelected(); },
    };
    const action = actions[data];
    if (action) { action(); return true; }
    if (data === "p" && this.manager.getProjectConfigPath() && server.entry.scope === "global") {
      this.toggleEnabled(true);
      return true;
    }
    return false;
  }

  private handleLogsInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) { this.close(); return; }
    if (matchesKey(data, "escape") || data === "b" || data === "q") { this.mode = "detail"; this.tui.requestRender(); return; }
    if (data === "r") { void this.openLogsForSelected(); return; }
    const next = resolveListNavigationIndex(data, this.logScroll, Math.max(1, this.logLines.length), this.lastBodyBudget);
    if (next !== undefined) { this.logScroll = next; this.tui.requestRender(); }
  }

  private handleDetailInput(data: string): void {
    if (matchesKey(data, "ctrl+c") || data === "q") { this.close(); return; }
    if (matchesKey(data, "escape") || data === "b") { this.mode = "list"; this.tui.requestRender(); return; }
    const toolsCount = this.getSelectedServer()?.tools.length ?? 0;
    const next = resolveListNavigationIndex(data, this.detailCursor, toolsCount, Math.max(2, this.lastBodyBudget - 5));
    if (next !== undefined) { this.detailCursor = next; this.tui.requestRender(); return; }
    this.handleCommonServerAction(data);
  }

  private handleListInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "ctrl+c")) { this.close(); return; }
    if (data === "c" || matchesKey(data, "tab")) { this.mode = "catalog"; this.catalogView.open(); return; }
    const servers = this.manager.getServers();
    if (matchesKey(data, "enter") && servers.length > 0) { this.mode = "detail"; this.detailCursor = 0; this.tui.requestRender(); return; }
    const next = resolveListNavigationIndex(data, this.selectedIndex, servers.length, this.lastBodyBudget);
    if (next !== undefined) { this.selectedIndex = next; this.tui.requestRender(); return; }
    this.handleCommonServerAction(data);
  }

  handleInput(data: string): void {
    if (this.mode === "confirm") { this.confirmView.handleInput(data); return; }
    if (this.mode === "auth") { this.authView.handleInput(data); return; }
    if (this.mode === "catalog") { this.catalogView.handleInput(data); return; }
    if (this.mode === "logs") { this.handleLogsInput(data); return; }
    if (this.mode === "detail") { this.handleDetailInput(data); return; }
    this.handleListInput(data);
  }

  private buildHints(): ActionHintItem[] {
    if (this.mode === "confirm") return this.confirmView.buildHints();
    if (this.mode === "auth") return this.authView.buildHints();
    if (this.mode === "catalog") return this.catalogView.buildHints();
    if (this.mode === "logs") {
      return [{ key: "↑↓", label: "scroll" }, { key: "r", label: "refresh" }, { key: "Esc", label: "back" }];
    }
    return buildMcpMainHints({
      mode: this.mode,
      server: this.getSelectedServer(),
      hasProjectConfig: Boolean(this.manager.getProjectConfigPath()),
    });
  }

  private renderActiveBody(safeWidth: number, bodyBudget: number): string[] {
    if (this.mode === "confirm") return this.confirmView.render(safeWidth, this.theme);
    if (this.mode === "auth") return this.authView.render(safeWidth, this.theme);
    if (this.mode === "catalog") return this.catalogView.render(safeWidth, bodyBudget, this.theme);
    if (this.mode === "logs") {
      return renderMcpPanelLogsBody({ logLines: this.logLines, logScroll: this.logScroll, width: safeWidth, bodyBudget, theme: this.theme });
    }
    if (this.mode === "detail") {
      return renderMcpPanelDetailBody({ server: this.getSelectedServer(), detailCursor: this.detailCursor, width: safeWidth, bodyBudget, theme: this.theme });
    }
    return renderMcpPanelListBody({
      servers: this.manager.getServers(), selectedIndex: this.selectedIndex, teaHome: this.teaHome,
      warnings: this.manager.getConfigWarnings(), errors: this.manager.getConfigErrors(),
      probeErrors: this.manager.getProbeErrors?.() ?? [], width: safeWidth, bodyBudget, theme: this.theme,
    });
  }

  private renderTitle(): string {
    if (this.mode === "logs") return `MCP Logs · ${sanitizeTerminalInlineText(this.getSelectedServer()?.entry.name ?? "")}`;
    if (this.mode === "confirm") return this.confirmView.getTitle();
    if (this.mode === "auth") return this.authView.getTitle();
    if (this.mode === "catalog") return this.catalogView.getTitle();
    return "MCP Servers (tea-mcp)";
  }

  render(width: number): string[] {
    const safeWidth = Math.max(20, Math.floor(width));
    const rows = resolvePositiveTerminalRows(this.tui.terminal?.rows);
    this.lastBodyBudget = resolveAdaptivePanelViewport({
      terminalRows: rows, chromeRows: 5, ratio: 0.55, minRows: 6, maxRows: 18, defaultRows: 12,
    });
    const title = sanitizeTerminalInlineText(this.renderTitle());
    const lines = [renderPanelDivider(title, safeWidth, this.theme), ...this.renderActiveBody(safeWidth, this.lastBodyBudget)];
    if (this.statusBanner) lines.push(truncateAnsiToWidth(`  ${this.theme.fg("accent", this.statusBanner)}`, safeWidth, "…"));
    lines.push(renderFittedActionHints(this.buildHints(), safeWidth, this.theme), renderPanelBottomRule(safeWidth, this.theme));
    return lines;
  }

  invalidate(): void {}
}

export async function openTeaMcpPanel(
  manager: TeaMcpBridgeManager,
  ctx: ExtensionContext,
  options: OpenTeaMcpPanelOptions & { readonly registerCloser?: (closer: (() => void) | null) => void },
): Promise<void> {
  if (ctx.signal?.aborted) return;
  if (!isInteractiveTuiMode(ctx) || typeof ctx.ui?.custom !== "function") {
    ctx.ui?.notify?.(formatMcpPlainStatus(manager, options.teaHome), "info");
    return;
  }
  const handle: { panel: TeaMcpPanel | null; done: (() => void) | null; aborted: boolean } = { panel: null, done: null, aborted: false };
  const closeNow = () => { handle.aborted = true; handle.panel?.dispose(); handle.done?.(); };
  ctx.signal?.addEventListener("abort", closeNow, { once: true });
  options.registerCloser?.(closeNow);
  try {
    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
      handle.done = () => done(undefined);
      handle.panel = new TeaMcpPanel(
        manager, tui as unknown as PanelTuiLike, theme as unknown as FooterThemeAdapter, options.teaHome,
        () => done(undefined),
        { initialMode: options.initialMode, initialServer: options.initialServer, initialRegistry: options.initialRegistry },
      );
      if (handle.aborted || ctx.signal?.aborted) queueMicrotask(() => closeNow());
      return handle.panel;
    });
  } finally {
    ctx.signal?.removeEventListener("abort", closeNow);
    options.registerCloser?.(null);
    handle.panel?.dispose();
  }
}
