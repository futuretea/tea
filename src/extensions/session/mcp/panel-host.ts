import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { NativeMcpExposure } from "../../../core/config/mcp/config.js";
import { type TeaMcpRegistryRecord, normalizeComparableUrl } from "../../../core/config/mcp/registry-cli.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import {
  sanitizeTerminalInlineText,
  sanitizeTerminalMultilineText,
} from "../../../core/guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
  resolveListNavigationIndex,
  resolvePositiveTerminalRows,
} from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";
import { isInteractiveTuiMode } from "../branch-state.js";
import {
  formatMcpPlainStatusFromSnapshot,
  formatServerAuthSummary,
  formatServerTarget,
  formatStateTone,
  formatToolAnnotationTag,
  renderMcpListNotices,
} from "./bridge-auth-ops.js";
import type { ManagedMcpServer, TeaMcpBridgeManager } from "./bridge-manager.js";
import { type McpAuthTarget, McpAuthSubView } from "./panel-auth.js";
import { McpCatalogSubView } from "./panel-catalog.js";

const EXPOSURE_CYCLE: readonly NativeMcpExposure[] = ["codemode", "deferred", "direct", "hidden"];

export interface PanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

export type PanelMode = "list" | "detail" | "auth" | "oauth" | "catalog" | "logs";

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
    teaHome,
  });
}

export class TeaMcpPanel {
  focused = false;
  readonly capturesViewportInput = true;
  private mode: Exclude<PanelMode, "oauth"> = "list";
  private returnModeAfterAuth: "list" | "detail" | "catalog" = "detail";
  private selectedIndex = 0;
  private detailCursor = 0;
  private logLines: string[] = [];
  private logScroll = 0;
  private lastBodyBudget = 8;
  private logsRequestEpoch = 0;
  private signOutRequestEpoch = 0;
  private statusBanner = "";
  private readonly authView: McpAuthSubView;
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
        this.mode = this.returnModeAfterAuth;
        this.setBanner("Sign-in cancelled.");
      },
      onConfirmOriginLogout: (target) => {
        this.mode = this.returnModeAfterAuth;
        void this.manager.signOutOrigin(target.origin, target.profile).then((err) => {
          if (!this.closed) {
            this.setBanner(
              err
                ? `Origin sign-out failed: ${err}`
                : `Signed out shared origin ${target.origin} (profile "${target.profile}").`,
            );
          }
        });
      },
      onCancelOriginLogout: () => {
        this.mode = this.returnModeAfterAuth;
        this.setBanner("Kept shared origin credential unchanged.");
      },
    });
  }

  private createCatalogView(): McpCatalogSubView {
    return new McpCatalogSubView({
      teaHome: this.teaHome,
      env: this.manager.getEnv(),
      canInstallProject: () => Boolean(this.manager.getProjectConfigPath()),
      getInstalledUrls: () =>
        new Set(
          this.manager
            .getServers()
            .filter((s) => "url" in s.entry.config)
            .map((s) => normalizeComparableUrl((s.entry.config as { url: string }).url)),
        ),
      requestRender: () => { if (!this.closed) this.tui.requestRender(); },
      setBanner: (msg) => { this.setBanner(msg); },
      onRequestRegistryAuth: (reg) => { this.beginAuthForRegistry(reg); },
      onInstallServer: async (params) => await this.manager.installServerFromCatalog(params),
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

  private setBanner(text: string): void {
    this.statusBanner = sanitizeTerminalInlineText(redactHighConfidenceSecrets(text).text);
    this.tui.requestRender();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.authView.dispose();
    this.catalogView.dispose();
    this.unsubscribe();
  }

  private close(): void {
    if (this.closed) return;
    this.dispose();
    this.onDone();
  }

  private handleAuthCompleted(res: { readonly ok: boolean; readonly target: McpAuthTarget; readonly message?: string }): void {
    if (this.closed) return;
    this.mode = this.returnModeAfterAuth;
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
      if (!this.closed) {
        this.setBanner(err ? `Signed in, reconnect failed: ${err}` : `Signed in and connected "${res.target.label}".`);
      }
    });
  }

  private beginAuthForSelected(initial: "choose" | "oauth"): void {
    const server = this.getSelectedServer();
    if (!server) {
      this.setBanner("No MCP server selected.");
      return;
    }
    if (!("url" in server.entry.config)) {
      this.setBanner(`"${server.entry.name}" is a stdio server and does not use HTTP auth.`);
      return;
    }
    this.returnModeAfterAuth = this.mode === "list" ? "list" : "detail";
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

  private beginAuthForRegistry(registry: TeaMcpRegistryRecord): void {
    this.returnModeAfterAuth = "catalog";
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

  private handleSignOutSelected(): void {
    const server = this.getSelectedServer();
    if (!server) return;
    const epoch = ++this.signOutRequestEpoch;
    void this.manager.signOut(server.entry.name).then((res) => {
      if (this.closed || this.signOutRequestEpoch !== epoch) return;
      if (res.sharedOrigin) {
        if (this.mode !== "list" && this.mode !== "detail") return;
        this.returnModeAfterAuth = this.mode;
        this.mode = "auth";
        this.authView.openLogoutConfirm({ serverName: server.entry.name, ...res.sharedOrigin });
        return;
      }
      this.setBanner(res.ok ? `Signed out "${server.entry.name}" (Keychain cleared).` : `Sign-out failed: ${res.message ?? "unknown error"}`);
    });
  }

  private handleCommonServerAction(data: string): boolean {
    const server = this.getSelectedServer();
    if (!server) return false;
    if (data === "r") {
      this.setBanner(`Reconnecting "${server.entry.name}"…`);
      void this.manager.reconnect(server.entry.name).then((err) => {
        if (!this.closed) this.setBanner(err ? `Reconnect failed: ${err}` : `Connected "${server.entry.name}".`);
      });
      return true;
    }
    if (data === "l") { this.beginAuthForSelected("choose"); return true; }
    if (data === "o") { this.handleSignOutSelected(); return true; }
    if (data === "e") { this.cycleExposure(); return true; }
    if (data === "d") { this.toggleEnabled(false); return true; }
    if (data === "p" && this.manager.getProjectConfigPath() && server.entry.scope === "global") {
      this.toggleEnabled(true);
      return true;
    }
    if (data === "v") { void this.openLogsForSelected(); return true; }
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
    if (this.mode === "auth") { this.authView.handleInput(data); return; }
    if (this.mode === "catalog") { this.catalogView.handleInput(data); return; }
    if (this.mode === "logs") { this.handleLogsInput(data); return; }
    if (this.mode === "detail") { this.handleDetailInput(data); return; }
    this.handleListInput(data);
  }

  private renderListBody(width: number, bodyBudget: number): string[] {
    const servers = this.manager.getServers();
    const notices = renderMcpListNotices({
      teaHome: this.teaHome,
      warnings: this.manager.getConfigWarnings(),
      errors: this.manager.getConfigErrors(),
      width,
      theme: this.theme,
    });
    const listBudget = Math.max(3, bodyBudget - notices.length);
    const lines: string[] = [];
    if (servers.length === 0) {
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("muted", "No MCP servers configured in mcp.json.")}`, width, "…"));
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("dim", "Press c to browse/add an MCP Registry (e.g. Obot), or run: tea mcp add <name> --url <url>")}`, width, "…"));
    } else {
      const win = computeBoundedListWindow(servers.length, this.selectedIndex, listBudget);
      if (win.start > 0) lines.push(truncateAnsiToWidth(`  ${this.theme.fg("dim", `… ${win.start} above`)}`, width, "…"));
      for (let i = win.start; i < win.end; i += 1) {
        const s = servers[i]!;
        const marker = i === this.selectedIndex ? this.theme.fg("accent", "▸") : " ";
        const name = i === this.selectedIndex ? this.theme.bold(sanitizeTerminalInlineText(s.entry.name)) : sanitizeTerminalInlineText(s.entry.name);
        const badge = this.theme.fg(formatStateTone(s.state), `[${s.state}]`);
        const meta = this.theme.fg("muted", `(${s.entry.config.exposure ?? "codemode"}, ${s.tools.length} tools)`);
        lines.push(truncateAnsiToWidth(` ${marker} ${name} ${badge} ${meta}`, width, "…"));
      }
      if (win.end < servers.length) {
        lines.push(truncateAnsiToWidth(`  ${this.theme.fg("dim", `… ${servers.length - win.end} below`)}`, width, "…"));
      }
    }
    return [...lines, ...notices];
  }

  private renderDetailBody(width: number, bodyBudget: number): string[] {
    const server = this.getSelectedServer();
    if (!server) return [`  ${this.theme.fg("muted", "No server selected.")}`];
    const authLabel = formatServerAuthSummary(server);
    const lines: string[] = [
      truncateAnsiToWidth(`  ${this.theme.bold(sanitizeTerminalInlineText(server.entry.name))} ${this.theme.fg(formatStateTone(server.state), `[${server.state}]`)}`, width, "…"),
      truncateAnsiToWidth(`  ${this.theme.fg("muted", `Target: ${sanitizeTerminalInlineText(formatServerTarget(server))}`)}`, width, "…"),
      truncateAnsiToWidth(
        `  ${this.theme.fg("muted", `Session: ${server.sessionName} · Exposure: ${server.entry.config.exposure ?? "codemode"} · Scope: ${server.entry.override ? "global+project" : server.entry.scope}`)}`,
        width,
        "…",
      ),
    ];
    if (authLabel) {
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("muted", `Auth: ${authLabel}`)}`, width, "…"));
    }
    if (server.error) {
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("error", `Error: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(server.error).text)}`)}`, width, "…"));
    }
    if (server.hint) {
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("dim", `Hint: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(server.hint).text)}`)}`, width, "…"));
    }
    if (server.tools.length === 0) {
      lines.push(`  ${this.theme.fg("dim", "Tools: none loaded")}`);
      return lines;
    }
    lines.push(`  ${this.theme.fg("accent", `Tools (${server.tools.length}):`)}`);
    const toolBudget = Math.max(2, bodyBudget - lines.length);
    const win = computeBoundedListWindow(server.tools.length, this.detailCursor, toolBudget);
    for (let i = win.start; i < win.end; i += 1) {
      const tool = server.tools[i]!;
      const mark = i === this.detailCursor ? this.theme.fg("accent", "▸") : " ";
      const tag = formatToolAnnotationTag(tool.annotations);
      const desc = tool.description ? ` — ${sanitizeTerminalInlineText(tool.description)}` : "";
      lines.push(truncateAnsiToWidth(`  ${mark} ${sanitizeTerminalInlineText(tool.name)}${this.theme.fg("dim", tag)}${this.theme.fg("muted", desc)}`, width, "…"));
    }
    return lines;
  }

  private renderLogsBody(width: number, bodyBudget: number): string[] {
    const start = Math.max(0, Math.min(this.logScroll, Math.max(0, this.logLines.length - 1)));
    const slice = this.logLines.slice(start, start + Math.max(3, bodyBudget));
    return slice.map((l) => truncateAnsiToWidth(`  ${this.theme.fg("muted", l)}`, width, "…"));
  }

  private buildHints(): ActionHintItem[] {
    if (this.mode === "auth") return this.authView.buildHints();
    if (this.mode === "catalog") return this.catalogView.buildHints();
    if (this.mode === "logs") {
      return [{ key: "↑↓", label: "scroll" }, { key: "r", label: "refresh" }, { key: "Esc", label: "back" }];
    }
    const server = this.getSelectedServer();
    const isHttp = server && "url" in server.entry.config;
    const canProjectToggle = Boolean(server && this.manager.getProjectConfigPath() && server.entry.scope === "global");
    return [
      ...(this.mode === "list"
        ? [{ key: "Enter", label: "details" }, { key: "c", label: "catalog" }]
        : [{ key: "Esc", label: "back" }]),
      ...(isHttp ? [{ key: "l", label: "sign in" }, { key: "o", label: "sign out", priority: "secondary" as const }] : []),
      { key: "r", label: "reconnect" },
      { key: "e", label: "exposure", priority: "secondary" as const },
      { key: "d", label: "toggle", priority: "secondary" as const },
      ...(canProjectToggle ? [{ key: "p", label: "project toggle", priority: "optional" as const }] : []),
      { key: "v", label: "logs", priority: "optional" as const },
      { key: "q", label: "close" },
    ];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(20, Math.floor(width));
    const rows = resolvePositiveTerminalRows(this.tui.terminal?.rows);
    const bodyBudget = resolveAdaptivePanelViewport({
      terminalRows: rows,
      chromeRows: 5,
      ratio: 0.55,
      minRows: 6,
      maxRows: 18,
      defaultRows: 12,
    });
    this.lastBodyBudget = bodyBudget;
    const title = sanitizeTerminalInlineText(
      this.mode === "logs"
        ? `MCP Logs · ${sanitizeTerminalInlineText(this.getSelectedServer()?.entry.name ?? "")}`
        : this.mode === "auth"
          ? this.authView.getTitle()
          : this.mode === "catalog"
            ? this.catalogView.getTitle()
            : "MCP Servers (tea-mcp)",
    );
    const body = this.mode === "auth"
      ? this.authView.render(safeWidth, this.theme)
      : this.mode === "catalog"
        ? this.catalogView.render(safeWidth, bodyBudget, this.theme)
        : this.mode === "logs"
          ? this.renderLogsBody(safeWidth, bodyBudget)
          : this.mode === "detail"
            ? this.renderDetailBody(safeWidth, bodyBudget)
            : this.renderListBody(safeWidth, bodyBudget);
    const lines = [renderPanelDivider(title, safeWidth, this.theme), ...body];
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
  const closeNow = () => {
    handle.aborted = true;
    handle.panel?.dispose();
    handle.done?.();
  };
  ctx.signal?.addEventListener("abort", closeNow, { once: true });
  options.registerCloser?.(closeNow);
  try {
    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
      handle.done = () => done(undefined);
      handle.panel = new TeaMcpPanel(
        manager,
        tui as unknown as PanelTuiLike,
        theme as unknown as FooterThemeAdapter,
        options.teaHome,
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
