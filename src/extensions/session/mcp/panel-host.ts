import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { NativeMcpExposure } from "../../../core/config/mcp/config.js";
import type { TeaMcpOAuthLoginHandle } from "../../../core/config/mcp/bridge-cli.js";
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
import type { ManagedMcpServer, TeaMcpBridgeManager } from "./bridge-manager.js";

const EXPOSURE_CYCLE: readonly NativeMcpExposure[] = ["codemode", "deferred", "direct", "hidden"];

interface PanelTuiLike {
  requestRender(): void;
  readonly terminal?: { readonly rows?: number };
}

type PanelMode = "list" | "detail" | "oauth" | "logs";

export interface OpenTeaMcpPanelOptions {
  readonly initialMode?: PanelMode;
  readonly initialServer?: string;
  readonly teaHome: string;
}

function formatServerTarget(server: ManagedMcpServer): string {
  const cfg = server.entry.config;
  return "url" in cfg ? cfg.url : [cfg.command, ...(cfg.args ?? [])].join(" ");
}

function formatStateTone(state: ManagedMcpServer["state"]): "success" | "warning" | "error" | "muted" {
  if (state === "connected") return "success";
  if (state === "needs-auth" || state === "connecting" || state === "starting") return "warning";
  if (state === "failed" || state === "disconnected") return "error";
  return "muted";
}

function wrapPlainLine(text: string, width: number, indent = "  "): string[] {
  const clean = sanitizeTerminalInlineText(text);
  const avail = Math.max(12, width - indent.length);
  if (clean.length <= avail) return [`${indent}${clean}`];
  const out: string[] = [];
  for (let i = 0; i < clean.length; i += avail) {
    out.push(`${indent}${clean.slice(i, i + avail)}`);
  }
  return out;
}

function formatToolAnnotationTag(ann: ManagedMcpServer["tools"][number]["annotations"]): string {
  if (!ann) return "";
  const tags: string[] = [];
  if (ann.readOnlyHint === true) tags.push("ro");
  else if (ann.readOnlyHint === false) tags.push("write");
  if (ann.destructiveHint === true) tags.push("destructive");
  return tags.length > 0 ? ` [${tags.join(",")}]` : "";
}

export function formatMcpPlainStatus(manager: TeaMcpBridgeManager, teaHome: string): string {
  const servers = manager.getServers();
  const lines: string[] = [];
  if (servers.length === 0) {
    lines.push("No MCP servers configured. Add one with: tea mcp add <name> --url <url>");
  } else {
    lines.push(`MCP servers (${servers.length}, backed by tea-mcp):`);
    for (const s of servers) {
      const exp = s.entry.config.exposure ?? "codemode";
      const toolsInfo = s.state === "connected" ? `, ${s.tools.length} tools` : "";
      const errInfo = s.error ? ` — ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(s.error).text)}` : "";
      lines.push(`- ${sanitizeTerminalInlineText(s.entry.name)} [${s.state}] (${exp}${toolsInfo}) ${sanitizeTerminalInlineText(formatServerTarget(s))}${errInfo}`);
    }
  }
  if (existsSync(join(teaHome, "mcp-auth.json"))) {
    lines.push("Note: Legacy plaintext mcp-auth.json detected; Tea stores MCP OAuth in OS Keychain via tea-mcp (/mcp or 'tea mcp login <server>').");
  }
  for (const warn of manager.getConfigWarnings()) lines.push(`warning: ${sanitizeTerminalInlineText(warn)}`);
  for (const err of manager.getConfigErrors()) lines.push(`error: ${sanitizeTerminalInlineText(err)}`);
  return lines.join("\n");
}

class TeaMcpPanel {
  focused = false;
  readonly capturesViewportInput = true;
  private mode: PanelMode = "list";
  private selectedIndex = 0;
  private detailCursor = 0;
  private logLines: string[] = [];
  private logScroll = 0;
  private statusBanner = "";
  private oauthServerName = "";
  private oauthUrl = "";
  private oauthStatus = "";
  private oauthRedirectInput = "";
  private oauthAbort?: AbortController;
  private oauthHandle?: TeaMcpOAuthLoginHandle;
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(
    private readonly manager: TeaMcpBridgeManager,
    private readonly tui: PanelTuiLike,
    private readonly theme: FooterThemeAdapter,
    private readonly teaHome: string,
    private readonly onDone: () => void,
    options?: { initialMode?: PanelMode; initialServer?: string },
  ) {
    const servers = this.manager.getServers();
    if (options?.initialServer) {
      const idx = servers.findIndex((s) => s.entry.name === options.initialServer);
      if (idx >= 0) this.selectedIndex = idx;
    }
    this.unsubscribe = this.manager.subscribe(() => {
      if (!this.closed) this.tui.requestRender();
    });
    if (options?.initialMode === "oauth") {
      this.beginOAuthForSelected();
    } else if (options?.initialMode === "logs") {
      void this.openLogsForSelected();
    } else if (options?.initialMode === "detail" && servers.length > 0) {
      this.mode = "detail";
    }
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
    this.oauthAbort?.abort();
    this.unsubscribe();
  }

  private close(): void {
    if (this.closed) return;
    this.dispose();
    this.onDone();
  }

  private beginOAuthForSelected(): void {
    const server = this.getSelectedServer();
    if (!server) {
      this.setBanner("No MCP server selected.");
      return;
    }
    if (!("url" in server.entry.config)) {
      this.setBanner(`"${server.entry.name}" is a stdio server and does not use OAuth.`);
      return;
    }
    this.oauthAbort?.abort();
    const abort = new AbortController();
    this.oauthAbort = abort;
    this.oauthServerName = server.entry.name;
    this.oauthUrl = "";
    this.oauthRedirectInput = "";
    this.oauthStatus = "Starting OAuth 2.1 login via tea-mcp (OS Keychain)…";
    this.mode = "oauth";

    const started = this.manager.startOAuthSignIn(server.entry.name, {
      signal: abort.signal,
      onAuthorizationUrl: (url) => {
        if (this.closed || this.oauthAbort !== abort) return;
        this.oauthUrl = sanitizeTerminalInlineText(url);
        this.oauthStatus = "Open the URL in your browser (or paste the redirected URL below for SSH/remote):";
        this.tui.requestRender();
      },
    });
    if ("error" in started) {
      this.mode = "detail";
      this.setBanner(`Sign-in failed: ${started.error}`);
      return;
    }
    this.oauthHandle = started;
    this.tui.requestRender();
    void started.done.then(async (res) => {
      if (this.closed || this.oauthAbort !== abort) return;
      this.oauthHandle = undefined;
      if (res.ok) {
        this.mode = "detail";
        this.setBanner(`Signed in "${server.entry.name}" (OS Keychain). Reconnecting bridge…`);
        const err = await this.manager.reconnect(server.entry.name);
        if (!this.closed) {
          this.setBanner(err ? `Signed in, reconnect failed: ${err}` : `Signed in and connected "${server.entry.name}".`);
        }
      } else {
        this.mode = "detail";
        this.setBanner(res.message ? `Sign-in failed: ${res.message}` : "Sign-in cancelled.");
      }
    });
  }

  private async openLogsForSelected(): Promise<void> {
    const server = this.getSelectedServer();
    if (!server) return;
    this.mode = "logs";
    this.logScroll = 0;
    this.logLines = ["Loading session logs…"];
    this.tui.requestRender();
    const raw = await this.manager.readLogs(server.entry.name, 80);
    if (this.closed) return;
    const redacted = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(raw).text);
    this.logLines = redacted ? redacted.split("\n") : ["(no logs yet)"];
    this.logScroll = Math.max(0, this.logLines.length - 12);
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

  private handleOAuthInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.oauthAbort?.abort();
      this.oauthHandle = undefined;
      this.mode = "detail";
      this.setBanner("OAuth sign-in cancelled.");
      return;
    }
    if (matchesKey(data, "enter")) {
      const trimmed = this.oauthRedirectInput.trim();
      if (trimmed && this.oauthHandle) {
        this.oauthHandle.submitRedirectUrl(trimmed);
        this.oauthStatus = "Submitted redirect URL; completing token exchange…";
        this.oauthRedirectInput = "";
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.oauthRedirectInput = this.oauthRedirectInput.slice(0, -1);
      this.tui.requestRender();
      return;
    }
    // Unwrap terminal bracketed-paste markers (\x1b[200~ ... \x1b[201~) before rejecting escape sequences.
    const unbracketed = data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");
    const clean = unbracketed.replace(/[\r\n]/g, "");
    if (clean && !clean.includes("\x1b")) {
      this.oauthRedirectInput += clean;
      this.tui.requestRender();
    }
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
    if (data === "l") { this.beginOAuthForSelected(); return true; }
    if (data === "o") {
      void this.manager.signOut(server.entry.name).then((err) => {
        if (!this.closed) this.setBanner(err ? `Sign-out failed: ${err}` : `Signed out "${server.entry.name}" (Keychain cleared).`);
      });
      return true;
    }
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
    if (matchesKey(data, "escape") || data === "b" || data === "q") {
      this.mode = "detail";
      this.tui.requestRender();
      return;
    }
    if (data === "r") { void this.openLogsForSelected(); return; }
    const next = resolveListNavigationIndex(data, this.logScroll, Math.max(1, this.logLines.length), 8);
    if (next !== undefined) { this.logScroll = next; this.tui.requestRender(); }
  }

  private handleDetailInput(data: string): void {
    if (matchesKey(data, "ctrl+c") || data === "q") { this.close(); return; }
    if (matchesKey(data, "escape") || data === "b") { this.mode = "list"; this.tui.requestRender(); return; }
    const toolsCount = this.getSelectedServer()?.tools.length ?? 0;
    const next = resolveListNavigationIndex(data, this.detailCursor, toolsCount, 6);
    if (next !== undefined) { this.detailCursor = next; this.tui.requestRender(); return; }
    this.handleCommonServerAction(data);
  }

  private handleListInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "ctrl+c")) {
      this.close();
      return;
    }
    const servers = this.manager.getServers();
    if (matchesKey(data, "enter") && servers.length > 0) {
      this.mode = "detail";
      this.detailCursor = 0;
      this.tui.requestRender();
      return;
    }
    const next = resolveListNavigationIndex(data, this.selectedIndex, servers.length, 6);
    if (next !== undefined) { this.selectedIndex = next; this.tui.requestRender(); return; }
    this.handleCommonServerAction(data);
  }

  handleInput(data: string): void {
    if (this.mode === "oauth") { this.handleOAuthInput(data); return; }
    if (this.mode === "logs") { this.handleLogsInput(data); return; }
    if (this.mode === "detail") { this.handleDetailInput(data); return; }
    this.handleListInput(data);
  }

  private renderListNotices(width: number): string[] {
    const notices: string[] = [];
    if (existsSync(join(this.teaHome, "mcp-auth.json"))) {
      notices.push(
        truncateAnsiToWidth(
          `  ${this.theme.fg("warning", "Legacy mcp-auth.json found — press l to sign into OS Keychain.")}`,
          width,
          "…",
        ),
      );
    }
    for (const warn of this.manager.getConfigWarnings().slice(0, 2)) {
      notices.push(truncateAnsiToWidth(`  ${this.theme.fg("warning", `Warning: ${sanitizeTerminalInlineText(warn)}`)}`, width, "…"));
    }
    for (const err of this.manager.getConfigErrors().slice(0, 2)) {
      notices.push(truncateAnsiToWidth(`  ${this.theme.fg("error", `Config error: ${sanitizeTerminalInlineText(err)}`)}`, width, "…"));
    }
    return notices;
  }

  private renderListBody(width: number, bodyBudget: number): string[] {
    const servers = this.manager.getServers();
    const notices = this.renderListNotices(width);
    const listBudget = Math.max(3, bodyBudget - notices.length);
    const lines: string[] = [];
    if (servers.length === 0) {
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("muted", "No MCP servers configured in mcp.json.")}`, width, "…"));
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("dim", "Run: tea mcp add <name> --url <url> or -- <cmd>")}`, width, "…"));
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
    const lines: string[] = [
      truncateAnsiToWidth(`  ${this.theme.bold(sanitizeTerminalInlineText(server.entry.name))} ${this.theme.fg(formatStateTone(server.state), `[${server.state}]`)}`, width, "…"),
      truncateAnsiToWidth(`  ${this.theme.fg("muted", `Target: ${sanitizeTerminalInlineText(formatServerTarget(server))}`)}`, width, "…"),
      truncateAnsiToWidth(`  ${this.theme.fg("muted", `Session: ${server.sessionName} · Exposure: ${server.entry.config.exposure ?? "codemode"} · Scope: ${server.entry.override ? "global+project" : server.entry.scope}`)}`, width, "…"),
    ];
    if (server.error) {
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("error", `Error: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(server.error).text)}`)}`, width, "…"));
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

  private renderOAuthBody(width: number): string[] {
    const lines: string[] = [
      truncateAnsiToWidth(`  ${this.theme.bold(`Sign in: ${sanitizeTerminalInlineText(this.oauthServerName)}`)}`, width, "…"),
      truncateAnsiToWidth(`  ${this.theme.fg("muted", sanitizeTerminalInlineText(this.oauthStatus))}`, width, "…"),
    ];
    if (this.oauthUrl) {
      lines.push("");
      for (const wrapped of wrapPlainLine(this.oauthUrl, width)) {
        lines.push(truncateAnsiToWidth(this.theme.fg("accent", wrapped), width, "…"));
      }
      lines.push("");
      const shownInput = sanitizeTerminalInlineText(this.oauthRedirectInput);
      lines.push(truncateAnsiToWidth(`  Redirect URL: ${shownInput || this.theme.fg("dim", "(optional — paste callback URL if on SSH/remote)")}`, width, "…"));
    }
    return lines;
  }

  private renderLogsBody(width: number, bodyBudget: number): string[] {
    const start = Math.max(0, Math.min(this.logScroll, Math.max(0, this.logLines.length - 1)));
    const slice = this.logLines.slice(start, start + Math.max(3, bodyBudget));
    return slice.map((l) => truncateAnsiToWidth(`  ${this.theme.fg("muted", l)}`, width, "…"));
  }

  private buildHints(): ActionHintItem[] {
    if (this.mode === "oauth") {
      return [{ key: "Enter", label: "submit redirect" }, { key: "Esc", label: "cancel" }];
    }
    if (this.mode === "logs") {
      return [{ key: "↑↓", label: "scroll" }, { key: "r", label: "refresh" }, { key: "Esc", label: "back" }];
    }
    const server = this.getSelectedServer();
    const isHttp = server && "url" in server.entry.config;
    const canProjectToggle = Boolean(server && this.manager.getProjectConfigPath() && server.entry.scope === "global");
    return [
      ...(this.mode === "list" ? [{ key: "Enter", label: "details" }] : [{ key: "Esc", label: "back" }]),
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
    const rawTitle = this.mode === "logs"
      ? `MCP Logs · ${sanitizeTerminalInlineText(this.getSelectedServer()?.entry.name ?? "")}`
      : this.mode === "oauth"
        ? "MCP OAuth Sign-In (Keychain)"
        : "MCP Servers (tea-mcp)";
    const title = sanitizeTerminalInlineText(rawTitle);
    const body = this.mode === "oauth"
      ? this.renderOAuthBody(safeWidth)
      : this.mode === "logs"
        ? this.renderLogsBody(safeWidth, bodyBudget)
        : this.mode === "detail"
          ? this.renderDetailBody(safeWidth, bodyBudget)
          : this.renderListBody(safeWidth, bodyBudget);
    const lines = [renderPanelDivider(title, safeWidth, this.theme), ...body];
    if (this.statusBanner) {
      lines.push(truncateAnsiToWidth(`  ${this.theme.fg("accent", this.statusBanner)}`, safeWidth, "…"));
    }
    lines.push(renderFittedActionHints(this.buildHints(), safeWidth, this.theme));
    lines.push(renderPanelBottomRule(safeWidth, this.theme));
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
  const handle: { panel: TeaMcpPanel | null; done: (() => void) | null } = { panel: null, done: null };
  const closeNow = () => {
    handle.panel?.dispose();
    handle.done?.();
  };
  const onAbort = () => closeNow();
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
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
        { initialMode: options.initialMode, initialServer: options.initialServer },
      );
      return handle.panel;
    });
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
    options.registerCloser?.(null);
    handle.panel?.dispose();
  }
}
