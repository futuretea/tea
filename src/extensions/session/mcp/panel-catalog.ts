import { matchesKey } from "@earendil-works/pi-tui";
import type { NativeMcpHttpConfig } from "../../../core/config/mcp/config.js";
import {
  type TeaMcpRegistryRecord,
  type TeaMcpRegistrySearchItem,
  addTeaMcpRegistry,
  listTeaMcpRegistries,
  normalizeComparableUrl,
  searchTeaMcpRegistry,
  showTeaMcpRegistryServer,
} from "../../../core/config/mcp/registry-cli.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  computeBoundedListWindow,
  resolveListNavigationIndex,
} from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";
import {
  buildCatalogInstallConfig,
  formatCatalogItemBadge,
  inspectCatalogItemRemote,
  parseAddRegistryInput,
} from "./bridge-auth-ops.js";
import { unwrapTerminalPaste } from "./panel-auth-exec.js";
import type { ManagedMcpServer } from "./tool-adapter.js";

type CatalogSubMode = "browse" | "filter" | "add-registry";

export class McpCatalogSubView {
  private subMode: CatalogSubMode = "browse";
  private registries: TeaMcpRegistryRecord[] = [];
  private activeRegistryIdx = 0;
  private items: TeaMcpRegistrySearchItem[] = [];
  private selectedIdx = 0;
  private nextCursor: string | null = null;
  private filterQuery = "";
  private inputDraft = "";
  private loading = false;
  private needsAuth = false;
  private errorText = "";
  private hintText = "";
  private loadedOnce = false;
  private lastListBudget = 6;
  private pendingAbort?: AbortController;
  private disposed = false;

  constructor(
    private readonly deps: {
      readonly teaHome: string;
      readonly env: NodeJS.ProcessEnv;
      readonly canInstallProject: () => boolean;
      readonly getInstalledServersByUrl: () => ReadonlyMap<string, ManagedMcpServer>;
      readonly requestRender: () => void;
      readonly setBanner: (msg: string) => void;
      readonly onRequestRegistryAuth: (registry: TeaMcpRegistryRecord) => void;
      readonly onInstallServer: (params: {
        readonly name: string;
        readonly config: NativeMcpHttpConfig;
        readonly scope: "global" | "project";
      }) => Promise<string | undefined>;
      readonly onServerInstalled?: (name: string, scope: "global" | "project") => void;
      readonly onManageInstalledServer?: (server: ManagedMcpServer) => void;
      readonly onRequestUninstallServer?: (server: ManagedMcpServer) => void;
      readonly onBack: () => void;
      readonly onClose: () => void;
    },
  ) {}

  isTyping(): boolean {
    return this.subMode !== "browse";
  }

  getTitle(): string {
    if (this.subMode === "add-registry") return "Add MCP Registry";
    if (this.subMode === "filter") return "Filter Registry Catalog";
    const active = this.getActiveRegistry();
    return active ? `MCP Registry Catalog · ${sanitizeTerminalInlineText(active.name)}` : "MCP Registry Catalog";
  }

  getActiveRegistry(): TeaMcpRegistryRecord | undefined {
    if (this.registries.length === 0) return undefined;
    this.activeRegistryIdx = Math.max(0, Math.min(this.activeRegistryIdx, this.registries.length - 1));
    return this.registries[this.activeRegistryIdx];
  }

  private getSelectedInstalledServer(): ManagedMcpServer | undefined {
    const item = this.items[this.selectedIdx];
    const active = this.getActiveRegistry();
    if (!item || !active) return undefined;
    const remote = inspectCatalogItemRemote(item, active.baseUrl);
    if (!remote.connectable) return undefined;
    return this.deps.getInstalledServersByUrl().get(normalizeComparableUrl(remote.url));
  }

  open(initialRegistry?: string): void {
    this.subMode = "browse";
    if (!this.loadedOnce || initialRegistry) {
      void this.loadRegistriesAndSearch(initialRegistry);
    } else {
      this.deps.requestRender();
    }
  }

  refreshAfterAuth(): void {
    this.needsAuth = false;
    this.errorText = "";
    this.hintText = "";
    void this.searchActiveRegistry({ append: false });
  }

  dispose(): void {
    this.disposed = true;
    this.pendingAbort?.abort();
    this.pendingAbort = undefined;
  }

  private resetAbort(): AbortController {
    this.pendingAbort?.abort();
    const abort = new AbortController();
    this.pendingAbort = abort;
    return abort;
  }

  private async loadRegistriesAndSearch(selectName?: string): Promise<void> {
    const abort = this.resetAbort();
    this.loading = true;
    this.errorText = "";
    this.hintText = "";
    this.needsAuth = false;
    this.deps.requestRender();

    const listed = await listTeaMcpRegistries({
      teaHome: this.deps.teaHome,
      env: this.deps.env,
      signal: abort.signal,
    });
    if (this.disposed || this.pendingAbort !== abort) return;
    this.loadedOnce = true;

    if (!listed.ok) {
      this.loading = false;
      this.registries = [];
      this.items = [];
      this.errorText = sanitizeTerminalInlineText(redactHighConfidenceSecrets(listed.message).text);
      this.hintText = listed.hint ? sanitizeTerminalInlineText(redactHighConfidenceSecrets(listed.hint).text) : "";
      this.deps.requestRender();
      return;
    }

    this.registries = listed.registries;
    if (selectName) {
      const idx = this.registries.findIndex((r) => r.name === selectName);
      if (idx >= 0) this.activeRegistryIdx = idx;
    }
    if (this.registries.length === 0) {
      this.loading = false;
      this.items = [];
      this.deps.requestRender();
      return;
    }
    await this.searchActiveRegistry({ append: false });
  }

  private async searchActiveRegistry(options: { readonly append: boolean }): Promise<void> {
    const active = this.getActiveRegistry();
    if (!active) {
      this.loading = false;
      this.items = [];
      this.deps.requestRender();
      return;
    }
    const abort = this.resetAbort();
    this.loading = true;
    this.needsAuth = false;
    this.errorText = "";
    this.hintText = "";
    if (!options.append) {
      this.items = [];
      this.selectedIdx = 0;
      this.nextCursor = null;
    }
    this.deps.requestRender();

    const res = await searchTeaMcpRegistry({
      teaHome: this.deps.teaHome,
      registry: active.name,
      query: this.filterQuery || undefined,
      cursor: options.append ? (this.nextCursor ?? undefined) : undefined,
      limit: 25,
      env: this.deps.env,
      signal: abort.signal,
    });
    if (this.disposed || this.pendingAbort !== abort) return;
    this.loading = false;

    if (!res.ok) {
      this.needsAuth = res.needsAuth;
      this.errorText = sanitizeTerminalInlineText(redactHighConfidenceSecrets(res.message).text);
      this.hintText = res.hint ? sanitizeTerminalInlineText(redactHighConfidenceSecrets(res.hint).text) : "";
      this.deps.requestRender();
      return;
    }

    this.items = options.append ? [...this.items, ...res.servers] : res.servers;
    this.nextCursor = res.nextCursor ?? null;
    if (this.selectedIdx >= this.items.length) this.selectedIdx = Math.max(0, this.items.length - 1);
    this.deps.requestRender();
  }

  private async submitAddRegistry(): Promise<void> {
    const parsed = parseAddRegistryInput(this.inputDraft);
    if (!parsed) {
      this.deps.setBanner("Enter a registry URL (e.g. https://obot.example.com) or `<alias> <url>`.");
      return;
    }
    const abort = this.resetAbort();
    this.subMode = "browse";
    this.loading = true;
    this.deps.requestRender();

    const added = await addTeaMcpRegistry({
      teaHome: this.deps.teaHome,
      name: parsed.name,
      url: parsed.url,
      env: this.deps.env,
      signal: abort.signal,
    });
    if (this.disposed || this.pendingAbort !== abort) return;
    if (!added.ok) {
      this.loading = false;
      this.deps.setBanner(`Add registry failed: ${added.message}`);
      this.deps.requestRender();
      return;
    }
    this.inputDraft = "";
    this.filterQuery = "";
    this.deps.setBanner(`Added registry "${added.registry.name}" (${added.registry.baseUrl}).`);
    await this.loadRegistriesAndSearch(added.registry.name);
  }

  private async verifyCatalogItemViaShow(
    item: TeaMcpRegistrySearchItem,
    active: TeaMcpRegistryRecord,
    signal: AbortSignal,
  ): Promise<{ readonly ok: true; readonly verified: TeaMcpRegistrySearchItem; readonly url: string } | { readonly ok: false; readonly message: string }> {
    const shown = await showTeaMcpRegistryServer({
      teaHome: this.deps.teaHome,
      server: item.name,
      registry: active.name,
      env: this.deps.env,
      signal,
    });
    if (!shown.ok) return { ok: false, message: `Verify "${item.title || item.name}" failed: ${shown.message}` };
    const remote = inspectCatalogItemRemote(shown.server, active.baseUrl);
    if (!remote.connectable) {
      return { ok: false, message: `"${item.title || item.name}" blocked after DNS/remote check (${remote.reason}).` };
    }
    return { ok: true, verified: shown.server, url: remote.url };
  }

  private async installSelected(scope: "global" | "project"): Promise<void> {
    const item = this.items[this.selectedIdx];
    const active = this.getActiveRegistry();
    if (!item || !active) return;
    const preCheck = inspectCatalogItemRemote(item, active.baseUrl);
    if (!preCheck.connectable) {
      this.deps.setBanner(`"${item.title || item.name}": ${preCheck.reason}.`);
      return;
    }
    const abort = this.resetAbort();
    const label = item.title || item.name;
    this.deps.setBanner(`Verifying "${label}" via registry…`);
    const verified = await this.verifyCatalogItemViaShow(item, active, abort.signal);
    if (this.disposed || this.pendingAbort !== abort) return;
    if (!verified.ok) {
      this.deps.setBanner(verified.message);
      this.deps.requestRender();
      return;
    }
    const config = buildCatalogInstallConfig(verified.verified, active, verified.url);
    const name = verified.verified.suggestedName || item.suggestedName || "mcp";
    const err = await this.deps.onInstallServer({ name, config, scope });
    if (this.disposed) return;
    const targetLabel = scope === "project" ? ".pi/mcp.json" : "mcp.json";
    if (err) {
      this.deps.setBanner(`Install failed: ${err}`);
    } else {
      this.deps.setBanner(`Installed "${name}" into ${targetLabel} and connecting…`);
      this.deps.onServerInstalled?.(name, scope);
    }
    this.deps.requestRender();
  }

  private trySwitchRegistryTab(data: string): boolean {
    if (this.registries.length <= 1) return false;
    const delta = matchesKey(data, "tab") || matchesKey(data, "right")
      ? 1
      : matchesKey(data, "shift+tab") || matchesKey(data, "left")
        ? -1
        : 0;
    if (delta === 0) return false;
    this.activeRegistryIdx = (this.activeRegistryIdx + delta + this.registries.length) % this.registries.length;
    this.filterQuery = "";
    void this.searchActiveRegistry({ append: false });
    return true;
  }

  private tryHandleBrowseCommand(data: string): boolean {
    if (data === "a") { this.subMode = "add-registry"; this.inputDraft = ""; this.deps.requestRender(); return true; }
    if (data === "/" && this.registries.length > 0) {
      this.subMode = "filter";
      this.inputDraft = this.filterQuery;
      this.deps.requestRender();
      return true;
    }
    if (data === "l") {
      const active = this.getActiveRegistry();
      if (active) this.deps.onRequestRegistryAuth(active);
      return true;
    }
    if (data === "r") { void this.loadRegistriesAndSearch(this.getActiveRegistry()?.name); return true; }
    if (data === "n" && this.nextCursor && !this.loading) { void this.searchActiveRegistry({ append: true }); return true; }
    if (data === "x") {
      const installed = this.getSelectedInstalledServer();
      if (installed) this.deps.onRequestUninstallServer?.(installed);
      return Boolean(installed);
    }
    return false;
  }

  private tryHandleSelectionAction(data: string): boolean {
    if (this.items.length === 0) return false;
    if (matchesKey(data, "enter")) {
      const installed = this.getSelectedInstalledServer();
      if (installed && this.deps.onManageInstalledServer) {
        this.deps.onManageInstalledServer(installed);
        return true;
      }
      void this.installSelected("global");
      return true;
    }
    if (data === "i") { void this.installSelected("global"); return true; }
    if (data === "P" && this.deps.canInstallProject()) { void this.installSelected("project"); return true; }
    return false;
  }

  handleInput(data: string): void {
    if (this.subMode !== "browse") { this.handleTextInput(data); return; }
    if (matchesKey(data, "ctrl+c") || data === "q") { this.deps.onClose(); return; }
    if (matchesKey(data, "escape") || data === "b") { this.deps.onBack(); return; }
    if (this.tryHandleBrowseCommand(data) || this.trySwitchRegistryTab(data) || this.tryHandleSelectionAction(data)) return;
    const next = resolveListNavigationIndex(data, this.selectedIdx, this.items.length, Math.max(1, this.lastListBudget));
    if (next !== undefined) { this.selectedIdx = next; this.deps.requestRender(); }
  }

  private handleTextInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.subMode = "browse";
      this.inputDraft = "";
      this.deps.requestRender();
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.subMode === "filter") {
        this.filterQuery = this.inputDraft.trim();
        this.subMode = "browse";
        void this.searchActiveRegistry({ append: false });
      } else {
        void this.submitAddRegistry();
      }
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.inputDraft = this.inputDraft.slice(0, -1);
      this.deps.requestRender();
      return;
    }
    const clean = unwrapTerminalPaste(data);
    if (clean && !clean.includes("\x1b")) {
      this.inputDraft += clean;
      this.deps.requestRender();
    }
  }

  buildHints(): ActionHintItem[] {
    if (this.subMode === "filter") return [{ key: "Enter", label: "search" }, { key: "Esc", label: "cancel" }];
    if (this.subMode === "add-registry") return [{ key: "Enter", label: "save registry" }, { key: "Esc", label: "cancel" }];
    if (this.registries.length === 0) {
      return [{ key: "a", label: "add registry" }, { key: "Esc", label: "back" }, { key: "q", label: "close" }];
    }
    if (this.needsAuth) {
      return [
        { key: "l", label: "sign in" },
        ...(this.registries.length > 1 ? [{ key: "Tab", label: "switch registry" }] : []),
        { key: "r", label: "retry", priority: "secondary" as const },
        { key: "Esc", label: "back" },
      ];
    }
    const installed = this.getSelectedInstalledServer();
    const enterHint: ActionHintItem[] =
      this.items.length === 0
        ? []
        : installed
          ? [
              { key: "Enter", label: installed.state === "needs-auth" ? "sign in" : "manage" },
              { key: "x", label: "uninstall" },
            ]
          : [
              { key: "Enter", label: "install" },
              ...(this.deps.canInstallProject() ? [{ key: "P", label: "install project", priority: "secondary" as const }] : []),
            ];
    return [
      ...enterHint,
      { key: "/", label: "filter" },
      { key: "l", label: "registry auth", priority: "secondary" as const },
      { key: "a", label: "add registry", priority: "optional" as const },
      ...(this.registries.length > 1 ? [{ key: "Tab", label: "registry", priority: "secondary" as const }] : []),
      ...(this.nextCursor ? [{ key: "n", label: "next page", priority: "secondary" as const }] : []),
      { key: "Esc", label: "back" },
    ];
  }

  private renderRegistryTabsLine(width: number, theme: FooterThemeAdapter): string {
    const tabs = this.registries
      .map((r, i) => {
        const safe = sanitizeTerminalInlineText(r.name);
        return i === this.activeRegistryIdx ? theme.bold(`[${safe}]`) : theme.fg("muted", safe);
      })
      .join("  ");
    const filterTag = this.filterQuery ? theme.fg("accent", ` · filter: ${sanitizeTerminalInlineText(this.filterQuery)}`) : "";
    return truncateAnsiToWidth(`  Registries: ${tabs}${filterTag}`, width, "…");
  }

  private renderEmptyOrErrorState(width: number, theme: FooterThemeAdapter): string[] | null {
    if (this.loading) return [truncateAnsiToWidth(`  ${theme.fg("warning", "Loading registry catalog…")}`, width, "…")];
    if (this.registries.length === 0) {
      if (this.errorText) {
        return [
          truncateAnsiToWidth(`  ${theme.fg("error", this.errorText)}`, width, "…"),
          ...(this.hintText ? [truncateAnsiToWidth(`  ${theme.fg("dim", this.hintText)}`, width, "…")] : []),
        ];
      }
      return [
        truncateAnsiToWidth(`  ${theme.fg("muted", "No MCP registries configured yet.")}`, width, "…"),
        truncateAnsiToWidth(`  ${theme.fg("dim", "Press a to add one (e.g. Obot) or run: tea mcp registry add obot <url>")}`, width, "…"),
      ];
    }
    if (this.needsAuth) {
      const activeReg = this.getActiveRegistry();
      const regName = sanitizeTerminalInlineText(activeReg?.name ?? "");
      const methodHint = activeReg?.credentialProvider
        ? `provider "${sanitizeTerminalInlineText(activeReg.credentialProvider)}", OAuth 2.1, or API Key`
        : "OAuth 2.1 or API Key";
      return [
        truncateAnsiToWidth(`  ${theme.fg("warning", this.errorText || "Registry requires authentication.")}`, width, "…"),
        truncateAnsiToWidth(`  ${theme.fg("accent", `Press l to sign in to "${regName}" (${methodHint}).`)}`, width, "…"),
        ...(this.hintText ? [truncateAnsiToWidth(`  ${theme.fg("dim", this.hintText)}`, width, "…")] : []),
      ];
    }
    if (this.errorText) {
      return [
        truncateAnsiToWidth(`  ${theme.fg("error", this.errorText)}`, width, "…"),
        ...(this.hintText ? [truncateAnsiToWidth(`  ${theme.fg("dim", this.hintText)}`, width, "…")] : []),
      ];
    }
    if (this.items.length === 0) {
      return [truncateAnsiToWidth(`  ${theme.fg("muted", "No servers matched.")}`, width, "…")];
    }
    return null;
  }

  private renderServerRows(width: number, listBudget: number, theme: FooterThemeAdapter): string[] {
    const active = this.getActiveRegistry();
    const regBase = active?.baseUrl ?? "";
    const installedByUrl = this.deps.getInstalledServersByUrl();
    const rowBudget = Math.max(2, listBudget - 1);
    this.lastListBudget = rowBudget;
    const win = computeBoundedListWindow(this.items.length, this.selectedIdx, rowBudget);
    const rows: string[] = [];
    if (win.start > 0) rows.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${win.start} above`)}`, width, "…"));
    for (let i = win.start; i < win.end; i += 1) {
      const item = this.items[i]!;
      const mark = i === this.selectedIdx ? theme.fg("accent", "▸") : " ";
      const title = sanitizeTerminalInlineText(item.title || item.name);
      const styledTitle = i === this.selectedIdx ? theme.bold(title) : title;
      const badge = formatCatalogItemBadge(item, regBase, installedByUrl, theme);
      const desc = item.description ? ` — ${sanitizeTerminalInlineText(item.description)}` : "";
      rows.push(truncateAnsiToWidth(` ${mark} ${styledTitle} ${badge}${theme.fg("muted", desc)}`, width, "…"));
    }
    if (win.end < this.items.length) {
      rows.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${this.items.length - win.end} below`)}`, width, "…"));
    }
    const sel = this.items[this.selectedIdx];
    if (sel) {
      const remote = inspectCatalogItemRemote(sel, regBase);
      const preview = remote.connectable
        ? `Target: ${sanitizeTerminalInlineText(remote.url)}`
        : `Target: ${sanitizeTerminalInlineText(remote.reason)}`;
      rows.push(truncateAnsiToWidth(`  ${theme.fg("dim", preview)}`, width, "…"));
    }
    return rows;
  }

  render(width: number, bodyBudget: number, theme: FooterThemeAdapter): string[] {
    if (this.subMode === "add-registry") {
      const shown = sanitizeTerminalInlineText(this.inputDraft);
      return [
        truncateAnsiToWidth(`  ${theme.fg("muted", "Enter an MCP Registry URL (e.g. https://obot.example.com) or `<alias> <url>`:")}`, width, "…"),
        "",
        truncateAnsiToWidth(`  Registry: ${shown || theme.fg("dim", "https://obot.example.com")}`, width, "…"),
      ];
    }
    const lines = this.registries.length > 0 ? [this.renderRegistryTabsLine(width, theme)] : [];
    if (this.subMode === "filter") {
      lines.push(
        truncateAnsiToWidth(
          `  Search: ${sanitizeTerminalInlineText(this.inputDraft) || theme.fg("dim", "(empty clears filter)")}`,
          width,
          "…",
        ),
      );
      return lines;
    }
    const statusLines = this.renderEmptyOrErrorState(width, theme);
    if (statusLines) return [...lines, ...statusLines];
    return [...lines, ...this.renderServerRows(width, Math.max(3, bodyBudget - lines.length), theme)];
  }
}
