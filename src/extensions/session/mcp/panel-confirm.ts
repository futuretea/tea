import { matchesKey } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { ActionHintItem } from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";

export interface McpLogoutConfirmTarget {
  readonly serverName: string;
  readonly origin: string;
  readonly profile: string;
}

export interface McpUninstallConfirmTarget {
  readonly serverName: string;
  readonly configPath: string;
  readonly isHttp: boolean;
  readonly serverUrl?: string;
  readonly profile?: string;
  readonly scope: "global" | "project";
}

type ConfirmState =
  | { readonly kind: "logout"; readonly target: McpLogoutConfirmTarget }
  | { readonly kind: "uninstall"; readonly target: McpUninstallConfirmTarget };

export class McpConfirmSubView {
  private state?: ConfirmState;

  constructor(
    private readonly deps: {
      readonly requestRender: () => void;
      readonly onConfirmOriginLogout: (target: McpLogoutConfirmTarget) => void;
      readonly onCancelOriginLogout: () => void;
      readonly onConfirmUninstall: (target: McpUninstallConfirmTarget) => void;
      readonly onCancelUninstall: () => void;
    },
  ) {}

  getTitle(): string {
    return this.state?.kind === "uninstall" ? "Confirm Uninstall MCP Server" : "Confirm Shared Origin Sign-Out";
  }

  openLogoutConfirm(target: McpLogoutConfirmTarget): void {
    this.state = { kind: "logout", target };
    this.deps.requestRender();
  }

  openUninstallConfirm(target: McpUninstallConfirmTarget): void {
    this.state = { kind: "uninstall", target };
    this.deps.requestRender();
  }

  clear(): void {
    this.state = undefined;
  }

  handleInput(data: string): void {
    const cur = this.state;
    if (!cur) return;
    if (data === "y" || data === "Y") {
      this.state = undefined;
      if (cur.kind === "logout") this.deps.onConfirmOriginLogout(cur.target);
      else this.deps.onConfirmUninstall(cur.target);
      return;
    }
    if (
      data === "n" ||
      data === "N" ||
      matchesKey(data, "escape") ||
      matchesKey(data, "enter") ||
      matchesKey(data, "ctrl+c")
    ) {
      this.state = undefined;
      if (cur.kind === "logout") this.deps.onCancelOriginLogout();
      else this.deps.onCancelUninstall();
    }
  }

  buildHints(): ActionHintItem[] {
    if (this.state?.kind === "uninstall") {
      return [{ key: "y", label: "uninstall" }, { key: "n/Esc", label: "cancel" }];
    }
    return [{ key: "y", label: "sign out shared origin" }, { key: "n/Esc", label: "cancel" }];
  }

  render(width: number, theme: FooterThemeAdapter): string[] {
    const cur = this.state;
    if (!cur) return [];
    if (cur.kind === "logout") {
      const { serverName, origin, profile } = cur.target;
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
    const { serverName, configPath, isHttp, serverUrl, profile } = cur.target;
    const lines = [
      truncateAnsiToWidth(
        `  ${theme.bold(`Uninstall MCP server "${sanitizeTerminalInlineText(serverName)}"?`)}`,
        width,
        "…",
      ),
      truncateAnsiToWidth(
        `  ${theme.fg("muted", `Config: ${sanitizeTerminalInlineText(configPath)}`)}`,
        width,
        "…",
      ),
      truncateAnsiToWidth(
        `  ${theme.fg("muted", "Removes config entry, stops its tea-mcp bridge, and hides its tools immediately.")}`,
        width,
        "…",
      ),
    ];
    if (isHttp) {
      const profileFlag = profile && profile !== "default" ? ` --profile ${sanitizeTerminalInlineText(profile)}` : "";
      const logoutCmd = serverUrl
        ? `tea mcp logout ${sanitizeTerminalInlineText(serverUrl)}${profileFlag}`
        : "tea mcp logout <url>";
      lines.push(
        truncateAnsiToWidth(
          `  ${theme.fg("warning", `OS Keychain credentials are kept (press o first or run '${logoutCmd}' to revoke).`)}`,
          width,
          "…",
        ),
      );
    }
    return lines;
  }
}
