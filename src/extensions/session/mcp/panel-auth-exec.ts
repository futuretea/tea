import { matchesKey } from "@earendil-works/pi-tui";
import {
  type TeaMcpExecProgressEvent,
  isLoopbackTargetUrl,
  openExternalAuthUrl,
  startTeaMcpExecLogin,
} from "../../../core/config/mcp/provider-cli.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { ActionHintItem } from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";

export interface McpExecAuthTarget {
  readonly serverUrl: string;
  readonly profile: string;
  readonly insecure?: boolean;
}

export type ChooseMethodOption =
  | { readonly kind: "oauth"; readonly label: string }
  | { readonly kind: "bearer"; readonly label: string }
  | { readonly kind: "exec"; readonly provider: string; readonly label: string };

export function buildChooseMethods(
  defaultProvider: string | undefined,
  providerNames: readonly string[],
): ChooseMethodOption[] {
  const out: ChooseMethodOption[] = [];
  const added = new Set<string>();
  if (defaultProvider) {
    out.push({ kind: "exec", provider: defaultProvider, label: `External Provider: ${defaultProvider} (recommended)` });
    added.add(defaultProvider);
  }
  out.push({ kind: "oauth", label: "OAuth 2.1 (Browser / Redirect URL)" });
  out.push({ kind: "bearer", label: "Bearer / API Key (Encrypted Keychain)" });
  for (const name of providerNames) {
    if (!added.has(name)) {
      out.push({ kind: "exec", provider: name, label: `External Provider: ${name}` });
      added.add(name);
    }
  }
  return out;
}

export function wrapPlainLine(text: string, width: number, indent = "  "): string[] {
  const clean = sanitizeTerminalInlineText(text);
  const avail = Math.max(12, width - indent.length);
  if (clean.length <= avail) return [`${indent}${clean}`];
  const out: string[] = [];
  for (let i = 0; i < clean.length; i += avail) {
    out.push(`${indent}${clean.slice(i, i + avail)}`);
  }
  return out;
}

export function unwrapTerminalPaste(data: string): string {
  const unbracketed = data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");
  if (unbracketed.includes("\x1b")) return "";
  return unbracketed.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

export class McpExecAuthController {
  private providerName = "";
  private verificationUri = "";
  private userCode = "";
  private allowLoopbackHttp = false;
  private statusText = "";
  private errorText = "";
  private activeAbort?: AbortController;
  private active = false;
  private disposed = false;

  constructor(
    private readonly deps: {
      readonly teaHome: string;
      readonly env: NodeJS.ProcessEnv;
      readonly requestRender: () => void;
      readonly onDone: (result: { readonly ok: boolean; readonly message?: string }) => void;
      readonly onCancelled: () => void;
    },
  ) {}

  getProviderName(): string {
    return this.providerName;
  }

  cancel(): void {
    this.activeAbort?.abort();
    this.activeAbort = undefined;
    this.active = false;
    this.providerName = "";
    this.verificationUri = "";
    this.userCode = "";
    this.allowLoopbackHttp = false;
    this.statusText = "";
    this.errorText = "";
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  start(target: McpExecAuthTarget, providerName: string): void {
    this.cancel();
    const abort = new AbortController();
    this.activeAbort = abort;
    this.active = true;
    this.allowLoopbackHttp = isLoopbackTargetUrl(target.serverUrl);
    this.providerName = sanitizeTerminalInlineText(providerName);
    this.statusText = `Starting credential provider "${this.providerName}"…`;
    this.deps.requestRender();

    const handle = startTeaMcpExecLogin({
      teaHome: this.deps.teaHome,
      serverUrl: target.serverUrl,
      provider: providerName,
      profile: target.profile,
      insecure: target.insecure,
      noOpen: true,
      env: this.deps.env,
      signal: abort.signal,
      onProgress: (evt) => {
        if (this.disposed || this.activeAbort !== abort) return;
        this.applyProgress(evt);
      },
    });

    void handle.done.then((res) => {
      if (this.disposed || this.activeAbort !== abort) return;
      this.activeAbort = undefined;
      this.active = false;
      if (!res.ok && res.cancelled) {
        this.deps.onCancelled();
        return;
      }
      this.deps.onDone({
        ok: res.ok,
        message: res.ok
          ? undefined
          : sanitizeTerminalInlineText(redactHighConfidenceSecrets(res.message).text),
      });
    });
  }

  private applyProgress(evt: TeaMcpExecProgressEvent): void {
    if (evt.event === "device_code") {
      this.verificationUri = sanitizeTerminalInlineText(evt.verificationUri);
      this.userCode = sanitizeTerminalInlineText(evt.userCode);
      this.statusText = evt.message
        ? sanitizeTerminalInlineText(evt.message)
        : "Open the verification URL in your browser and enter the one-time code:";
      this.errorText = "";
    } else if (evt.event === "authorization_url") {
      this.verificationUri = sanitizeTerminalInlineText(evt.url);
      this.statusText = evt.message
        ? sanitizeTerminalInlineText(evt.message)
        : "Open the URL in your browser to complete sign-in:";
      this.errorText = "";
    } else if (evt.event === "status") {
      this.statusText = sanitizeTerminalInlineText(evt.message);
    }
    this.deps.requestRender();
  }

  handleInput(data: string): void {
    if (!this.active) return;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.cancel();
      this.deps.onCancelled();
      return;
    }
    if ((data === "o" || data === "O") && this.verificationUri) {
      const opened = openExternalAuthUrl(this.verificationUri, this.allowLoopbackHttp);
      this.statusText = opened
        ? "Opened browser. Waiting for authorization to complete…"
        : "Could not launch browser automatically — copy and open the URL above.";
      this.deps.requestRender();
    }
  }

  buildHints(): ActionHintItem[] {
    return [
      ...(this.verificationUri ? [{ key: "o", label: "open browser" }] : []),
      { key: "Esc", label: "cancel" },
    ];
  }

  render(header: string, width: number, theme: FooterThemeAdapter): string[] {
    const lines = [
      header,
      truncateAnsiToWidth(`  ${theme.fg("muted", `Provider: ${this.providerName}`)}`, width, "…"),
      truncateAnsiToWidth(`  ${theme.fg("muted", this.statusText || "Waiting for provider…")}`, width, "…"),
    ];
    if (this.userCode) {
      lines.push("");
      lines.push(
        truncateAnsiToWidth(
          `  ${theme.bold(`One-time code: ${theme.fg("accent", this.userCode)}`)}`,
          width,
          "…",
        ),
      );
    }
    if (this.verificationUri) {
      lines.push("");
      for (const wrapped of wrapPlainLine(`Verify URL: ${this.verificationUri}`, width)) {
        lines.push(truncateAnsiToWidth(theme.fg("accent", wrapped), width, "…"));
      }
    }
    if (this.errorText) {
      lines.push(truncateAnsiToWidth(`  ${theme.fg("error", this.errorText)}`, width, "…"));
    }
    return lines;
  }
}
