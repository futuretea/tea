import { matchesKey } from "@earendil-works/pi-tui";
import {
  type TeaMcpOAuthLoginHandle,
  loginTeaMcpBearer,
  startTeaMcpOAuthLogin,
} from "../../../core/config/mcp/bridge-cli.js";
import { listTeaMcpCredentialProviders } from "../../../core/config/mcp/provider-cli.js";
import { buildRegistryOAuthUrl, resolveOriginRoot } from "../../../core/config/mcp/registry-cli.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { type ActionHintItem, resolveListNavigationIndex } from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";
import {
  type ChooseMethodOption,
  McpExecAuthController,
  buildChooseMethods,
  unwrapTerminalPaste,
  wrapPlainLine,
} from "./panel-auth-exec.js";

export type McpAuthTarget =
  | {
      readonly kind: "server";
      readonly label: string;
      readonly serverUrl: string;
      readonly profile: string;
      readonly insecure?: boolean;
      readonly defaultProvider?: string;
      readonly startOAuth: (callbacks: {
        readonly onAuthorizationUrl?: (url: string) => void;
        readonly signal?: AbortSignal;
      }) => TeaMcpOAuthLoginHandle | { readonly error: string };
    }
  | {
      readonly kind: "registry";
      readonly label: string;
      readonly baseUrl: string;
      readonly profile: string;
      readonly insecure?: boolean;
      readonly defaultProvider?: string;
    };

export interface McpLogoutConfirmTarget {
  readonly serverName: string;
  readonly origin: string;
  readonly profile: string;
}

export type McpAuthSubMode = "choose" | "oauth" | "bearer" | "exec" | "logout-confirm";

export class McpAuthSubView {
  private subMode: McpAuthSubMode = "choose";
  private target?: McpAuthTarget;
  private logoutTarget?: McpLogoutConfirmTarget;
  private methodCursor = 0;
  private chooseMethods: ChooseMethodOption[] = buildChooseMethods(undefined, []);
  private providerLoadEpoch = 0;
  private providerAbort?: AbortController;
  private readonly execController: McpExecAuthController;
  private oauthUrl = "";
  private oauthStatus = "";
  private oauthRedirectInput = "";
  private oauthHandle?: TeaMcpOAuthLoginHandle;
  private bearerInput = "";
  private bearerShareOrigin = true;
  private bearerBusy = false;
  private bearerError = "";
  private activeAbort?: AbortController;
  private disposed = false;

  constructor(
    private readonly deps: {
      readonly teaHome: string;
      readonly env: NodeJS.ProcessEnv;
      readonly requestRender: () => void;
      readonly onAuthDone: (result: { readonly ok: boolean; readonly target: McpAuthTarget; readonly message?: string }) => void;
      readonly onAuthCancelled: (target: McpAuthTarget) => void;
      readonly onConfirmOriginLogout: (target: McpLogoutConfirmTarget) => void;
      readonly onCancelOriginLogout: () => void;
    },
  ) {
    this.execController = new McpExecAuthController({
      teaHome: deps.teaHome,
      env: deps.env,
      requestRender: deps.requestRender,
      onDone: (res) => { if (this.target) deps.onAuthDone({ ...res, target: this.target }); },
      onCancelled: () => { if (this.target) deps.onAuthCancelled(this.target); },
    });
  }

  getSubMode(): McpAuthSubMode {
    return this.subMode;
  }

  getTitle(): string {
    if (this.subMode === "logout-confirm") return "Confirm Shared Origin Sign-Out";
    if (this.subMode === "exec") return `MCP External Sign-In · ${this.execController.getProviderName()}`;
    if (this.subMode === "bearer") return "MCP Bearer / API Key Sign-In (Keychain)";
    if (this.subMode === "oauth") return "MCP OAuth 2.1 Sign-In (Keychain)";
    return "MCP Sign-In Method";
  }

  openChooser(target: McpAuthTarget): void {
    this.cancelPending();
    this.target = target;
    this.logoutTarget = undefined;
    this.methodCursor = 0;
    this.chooseMethods = buildChooseMethods(target.defaultProvider, []);
    this.subMode = "choose";
    const epoch = ++this.providerLoadEpoch;
    const providerAbort = new AbortController();
    this.providerAbort = providerAbort;
    this.deps.requestRender();
    void listTeaMcpCredentialProviders({
      teaHome: this.deps.teaHome,
      env: this.deps.env,
      signal: providerAbort.signal,
    }).then((res) => {
      if (this.providerAbort === providerAbort) this.providerAbort = undefined;
      if (this.disposed || this.providerLoadEpoch !== epoch || this.subMode !== "choose" || !res.ok) return;
      this.chooseMethods = buildChooseMethods(
        target.defaultProvider,
        res.providers.map((p) => p.name),
      );
      this.methodCursor = Math.min(this.methodCursor, Math.max(0, this.chooseMethods.length - 1));
      this.deps.requestRender();
    });
  }

  openOAuth(target: McpAuthTarget): void {
    this.cancelPending();
    this.target = target;
    this.logoutTarget = undefined;
    this.startOAuthFlow(target);
  }

  openBearer(target: McpAuthTarget): void {
    this.cancelPending();
    this.target = target;
    this.logoutTarget = undefined;
    this.startBearerFlow(target);
  }

  openExec(target: McpAuthTarget, providerName: string): void {
    this.cancelPending();
    this.target = target;
    this.logoutTarget = undefined;
    this.startExecFlow(target, providerName);
  }

  openLogoutConfirm(target: McpLogoutConfirmTarget): void {
    this.cancelPending();
    this.target = undefined;
    this.logoutTarget = target;
    this.subMode = "logout-confirm";
    this.deps.requestRender();
  }

  dispose(): void {
    this.disposed = true;
    this.execController.dispose();
    this.cancelPending();
  }

  private cancelPending(): void {
    this.providerLoadEpoch += 1;
    this.providerAbort?.abort();
    this.providerAbort = undefined;
    this.execController.cancel();
    this.activeAbort?.abort();
    this.activeAbort = undefined;
    this.oauthHandle = undefined;
    this.oauthUrl = "";
    this.oauthRedirectInput = "";
    this.bearerInput = "";
    this.bearerBusy = false;
    this.bearerError = "";
  }

  private getTargetExactUrl(target: McpAuthTarget): string {
    return target.kind === "server" ? target.serverUrl : buildRegistryOAuthUrl(target.baseUrl);
  }

  private getTargetOriginRoot(target: McpAuthTarget): string | undefined {
    return resolveOriginRoot(target.kind === "server" ? target.serverUrl : target.baseUrl);
  }

  private startOAuthFlow(target: McpAuthTarget): void {
    const abort = new AbortController();
    this.activeAbort = abort;
    this.subMode = "oauth";
    this.oauthUrl = "";
    this.oauthRedirectInput = "";
    this.oauthStatus = "Starting OAuth 2.1 login via tea-mcp (OS Keychain)…";
    this.deps.requestRender();

    const onAuthorizationUrl = (url: string) => {
      if (this.disposed || this.activeAbort !== abort) return;
      this.oauthUrl = sanitizeTerminalInlineText(url);
      this.oauthStatus = "Open the URL in your browser (or paste the redirected URL below for SSH/remote):";
      this.deps.requestRender();
    };

    const started =
      target.kind === "server"
        ? target.startOAuth({ signal: abort.signal, onAuthorizationUrl })
        : startTeaMcpOAuthLogin({
            teaHome: this.deps.teaHome,
            serverUrl: buildRegistryOAuthUrl(target.baseUrl),
            profile: target.profile,
            insecure: target.insecure,
            env: this.deps.env,
            signal: abort.signal,
            onAuthorizationUrl,
          });

    if ("error" in started) {
      this.activeAbort = undefined;
      this.deps.onAuthDone({ ok: false, target, message: started.error });
      return;
    }
    this.oauthHandle = started;
    void started.done.then((res) => {
      if (this.disposed || this.activeAbort !== abort) return;
      this.activeAbort = undefined;
      this.oauthHandle = undefined;
      this.deps.onAuthDone({ ok: res.ok, target, message: res.ok ? undefined : res.message });
    });
  }

  private startBearerFlow(target: McpAuthTarget): void {
    this.subMode = "bearer";
    this.bearerInput = "";
    this.bearerBusy = false;
    this.bearerError = "";
    const exactUrl = this.getTargetExactUrl(target);
    const originRoot = this.getTargetOriginRoot(target);
    this.bearerShareOrigin = target.kind === "registry" || Boolean(originRoot && originRoot !== exactUrl);
    this.deps.requestRender();
  }

  private async submitBearerToken(): Promise<void> {
    const target = this.target;
    const rawToken = this.bearerInput.trim();
    // Wipe in-memory token buffer immediately before awaiting child I/O.
    this.bearerInput = "";
    if (!target || !rawToken) {
      this.bearerError = "Token cannot be empty.";
      this.deps.requestRender();
      return;
    }
    const abort = new AbortController();
    this.activeAbort = abort;
    this.bearerBusy = true;
    this.bearerError = "";
    this.deps.requestRender();

    const exactUrl = this.getTargetExactUrl(target);
    const originRoot = this.getTargetOriginRoot(target);
    const storeUrl = this.bearerShareOrigin && originRoot ? originRoot : exactUrl;

    const res = await loginTeaMcpBearer({
      teaHome: this.deps.teaHome,
      serverUrl: storeUrl,
      token: rawToken,
      profile: target.profile,
      insecure: target.insecure,
      env: this.deps.env,
      signal: abort.signal,
    });
    if (this.disposed || this.activeAbort !== abort) return;
    this.activeAbort = undefined;
    this.bearerBusy = false;
    if (res.ok) {
      this.deps.onAuthDone({ ok: true, target });
      return;
    }
    this.bearerError = sanitizeTerminalInlineText(
      redactHighConfidenceSecrets(res.hint ? `${res.message} (${res.hint})` : res.message).text,
    );
    this.deps.requestRender();
  }

  private startExecFlow(target: McpAuthTarget, providerName: string): void {
    this.subMode = "exec";
    this.execController.start(
      { serverUrl: this.getTargetExactUrl(target), profile: target.profile, insecure: target.insecure },
      providerName,
    );
  }

  private launchMethod(target: McpAuthTarget, option: ChooseMethodOption): void {
    if (option.kind === "oauth") this.startOAuthFlow(target);
    else if (option.kind === "bearer") this.startBearerFlow(target);
    else this.startExecFlow(target, option.provider);
  }

  handleInput(data: string): void {
    if (this.subMode === "logout-confirm") { this.handleLogoutConfirmInput(data); return; }
    if (this.subMode === "choose") { this.handleChooseInput(data); return; }
    if (this.subMode === "exec") { this.execController.handleInput(data); return; }
    if (this.subMode === "oauth") { this.handleOAuthInput(data); return; }
    this.handleBearerInput(data);
  }

  private handleChooseInput(data: string): void {
    const target = this.target;
    if (!target) return;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "b") {
      this.cancelPending();
      this.deps.onAuthCancelled(target);
      return;
    }
    if (/^[1-9]$/.test(data)) {
      const picked = this.chooseMethods[Number(data) - 1];
      if (picked) this.launchMethod(target, picked);
      return;
    }
    if (matchesKey(data, "enter")) {
      const picked = this.chooseMethods[this.methodCursor];
      if (picked) this.launchMethod(target, picked);
      return;
    }
    const next = resolveListNavigationIndex(data, this.methodCursor, this.chooseMethods.length, this.chooseMethods.length);
    if (next !== undefined) {
      this.methodCursor = next;
      this.deps.requestRender();
    }
  }

  private handleOAuthInput(data: string): void {
    const target = this.target;
    if (!target) return;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.cancelPending();
      this.deps.onAuthCancelled(target);
      return;
    }
    if (matchesKey(data, "enter")) {
      const trimmed = this.oauthRedirectInput.trim();
      if (trimmed && this.oauthHandle) {
        this.oauthHandle.submitRedirectUrl(trimmed);
        this.oauthStatus = "Submitted redirect URL; completing token exchange…";
        this.oauthRedirectInput = "";
        this.deps.requestRender();
      }
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.oauthRedirectInput = this.oauthRedirectInput.slice(0, -1);
      this.deps.requestRender();
      return;
    }
    const clean = unwrapTerminalPaste(data);
    if (clean && !clean.includes("\x1b")) {
      this.oauthRedirectInput += clean;
      this.deps.requestRender();
    }
  }

  private handleBearerInput(data: string): void {
    const target = this.target;
    if (!target) return;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.cancelPending();
      this.deps.onAuthCancelled(target);
      return;
    }
    if (this.bearerBusy) return;
    if (matchesKey(data, "tab")) {
      const exactUrl = this.getTargetExactUrl(target);
      const originRoot = this.getTargetOriginRoot(target);
      if (originRoot && originRoot !== exactUrl) {
        this.bearerShareOrigin = !this.bearerShareOrigin;
        this.deps.requestRender();
      }
      return;
    }
    if (matchesKey(data, "enter")) {
      void this.submitBearerToken();
      return;
    }
    if (matchesKey(data, "ctrl+u")) {
      this.bearerInput = "";
      this.bearerError = "";
      this.deps.requestRender();
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.bearerInput = this.bearerInput.slice(0, -1);
      this.deps.requestRender();
      return;
    }
    const clean = unwrapTerminalPaste(data);
    if (clean && !clean.includes("\x1b")) {
      this.bearerInput += clean;
      this.bearerError = "";
      this.deps.requestRender();
    }
  }

  private handleLogoutConfirmInput(data: string): void {
    const target = this.logoutTarget;
    if (!target) return;
    if (data === "y" || data === "Y") {
      this.logoutTarget = undefined;
      this.deps.onConfirmOriginLogout(target);
      return;
    }
    if (data === "n" || data === "N" || matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "ctrl+c")) {
      this.logoutTarget = undefined;
      this.deps.onCancelOriginLogout();
    }
  }

  buildHints(): ActionHintItem[] {
    if (this.subMode === "logout-confirm") {
      return [{ key: "y", label: "sign out shared origin" }, { key: "n/Esc", label: "cancel" }];
    }
    if (this.subMode === "exec") return this.execController.buildHints();
    if (this.subMode === "choose") {
      return [
        { key: "Enter", label: "select" },
        { key: `1..${this.chooseMethods.length}`, label: "quick pick" },
        { key: "Esc", label: "cancel" },
      ];
    }
    if (this.subMode === "oauth") {
      return [{ key: "Enter", label: "submit redirect" }, { key: "Esc", label: "cancel" }];
    }
    const canToggle =
      this.target !== undefined &&
      this.getTargetOriginRoot(this.target) !== undefined &&
      this.getTargetOriginRoot(this.target) !== this.getTargetExactUrl(this.target);
    return [
      { key: "Enter", label: "save to Keychain" },
      ...(canToggle ? [{ key: "Tab", label: "toggle origin scope" }] : []),
      { key: "Ctrl+U", label: "clear", priority: "secondary" as const },
      { key: "Esc", label: "cancel" },
    ];
  }

  private renderLogoutConfirm(width: number, theme: FooterThemeAdapter): string[] {
    if (!this.logoutTarget) return [];
    const { serverName, origin, profile } = this.logoutTarget;
    return [
      truncateAnsiToWidth(
        `  ${theme.bold(`"${sanitizeTerminalInlineText(serverName)}" uses a shared origin bearer token.`)}`,
        width,
        "…",
      ),
      truncateAnsiToWidth(
        `  ${theme.fg("muted", `Origin: ${sanitizeTerminalInlineText(origin)} (profile "${sanitizeTerminalInlineText(profile)}")`)}`,
        width,
        "…",
      ),
      truncateAnsiToWidth(
        `  ${theme.fg("warning", "Signing out this origin will disconnect all servers sharing it on this host.")}`,
        width,
        "…",
      ),
    ];
  }

  private renderChooseBody(header: string, target: McpAuthTarget, width: number, theme: FooterThemeAdapter): string[] {
    const rawUrl = target.kind === "server" ? target.serverUrl : target.baseUrl;
    const lines = [
      header,
      truncateAnsiToWidth(`  ${theme.fg("muted", `Target: ${sanitizeTerminalInlineText(rawUrl)}`)}`, width, "…"),
      "",
    ];
    for (let i = 0; i < this.chooseMethods.length; i += 1) {
      const m = this.chooseMethods[i]!;
      const mark = i === this.methodCursor ? theme.fg("accent", "▸") : " ";
      const text = i === this.methodCursor ? theme.bold(`${i + 1}. ${m.label}`) : `${i + 1}. ${m.label}`;
      lines.push(truncateAnsiToWidth(`  ${mark} ${text}`, width, "…"));
    }
    return lines;
  }

  private renderOAuthBody(header: string, width: number, theme: FooterThemeAdapter): string[] {
    const lines = [
      header,
      truncateAnsiToWidth(`  ${theme.fg("muted", sanitizeTerminalInlineText(this.oauthStatus))}`, width, "…"),
    ];
    if (!this.oauthUrl) return lines;
    lines.push("");
    for (const wrapped of wrapPlainLine(this.oauthUrl, width)) {
      lines.push(truncateAnsiToWidth(theme.fg("accent", wrapped), width, "…"));
    }
    lines.push("");
    const shownInput = sanitizeTerminalInlineText(this.oauthRedirectInput);
    lines.push(
      truncateAnsiToWidth(
        `  Redirect URL: ${shownInput || theme.fg("dim", "(optional — paste callback URL if on SSH/remote)")}`,
        width,
        "…",
      ),
    );
    return lines;
  }

  private renderBearerBody(header: string, target: McpAuthTarget, width: number, theme: FooterThemeAdapter): string[] {
    const exactUrl = this.getTargetExactUrl(target);
    const originRoot = this.getTargetOriginRoot(target);
    const useOrigin = this.bearerShareOrigin && Boolean(originRoot);
    const scopeTarget = useOrigin ? originRoot! : exactUrl;
    const scopeText = `${useOrigin ? "[x] Share across origin" : "[ ] Exact URL only"} → ${sanitizeTerminalInlineText(scopeTarget)}`;
    const masked = this.bearerInput.length > 0
      ? `${"•".repeat(Math.min(this.bearerInput.length, 40))} (${this.bearerInput.length} chars)`
      : theme.fg("dim", "(paste API key / Bearer token — hidden from screen)");
    const tokenLine = this.bearerBusy ? theme.fg("warning", "Saving to encrypted Keychain…") : masked;
    const lines = [
      header,
      truncateAnsiToWidth(`  ${theme.fg("muted", `Scope: ${scopeText}`)}`, width, "…"),
      "",
      truncateAnsiToWidth(`  Token: ${tokenLine}`, width, "…"),
    ];
    if (this.bearerError) {
      lines.push(truncateAnsiToWidth(`  ${theme.fg("error", this.bearerError)}`, width, "…"));
    }
    return lines;
  }

  render(width: number, theme: FooterThemeAdapter): string[] {
    if (this.subMode === "logout-confirm") return this.renderLogoutConfirm(width, theme);
    const target = this.target;
    if (!target) return [];
    const header = truncateAnsiToWidth(
      `  ${theme.bold(`Sign in: ${sanitizeTerminalInlineText(target.label)}`)} ${theme.fg("dim", `(profile: ${sanitizeTerminalInlineText(target.profile)})`)}`,
      width,
      "…",
    );
    if (this.subMode === "choose") return this.renderChooseBody(header, target, width, theme);
    if (this.subMode === "exec") return this.execController.render(header, width, theme);
    if (this.subMode === "oauth") return this.renderOAuthBody(header, width, theme);
    return this.renderBearerBody(header, target, width, theme);
  }
}
