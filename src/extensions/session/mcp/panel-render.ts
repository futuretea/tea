import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { type ActionHintItem, computeBoundedListWindow } from "../../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../../core/tui/tui-primitives.js";
import {
  formatListServerMeta,
  formatServerAuthSummary,
  formatServerTarget,
  formatStateTone,
  formatToolAnnotationTag,
  renderMcpListNotices,
} from "./bridge-auth-ops.js";
import type { ManagedMcpServer } from "./tool-adapter.js";

export function renderMcpPanelListBody(params: {
  readonly servers: readonly ManagedMcpServer[];
  readonly selectedIndex: number;
  readonly teaHome: string;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly probeErrors: readonly string[];
  readonly width: number;
  readonly bodyBudget: number;
  readonly theme: FooterThemeAdapter;
}): string[] {
  const { servers, selectedIndex, teaHome, warnings, errors, probeErrors, width, bodyBudget, theme } = params;
  const notices = renderMcpListNotices({ teaHome, warnings, errors, probeErrors, width, theme });
  const listBudget = Math.max(3, bodyBudget - notices.length);
  const lines: string[] = [];
  if (servers.length === 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("muted", "No MCP servers configured in mcp.json.")}`, width, "…"));
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", "Press c to browse/add an MCP Registry (e.g. Obot), or run: tea mcp add <name> --url <url>")}`, width, "…"));
    return [...lines, ...notices];
  }
  const win = computeBoundedListWindow(servers.length, selectedIndex, listBudget);
  if (win.start > 0) lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${win.start} above`)}`, width, "…"));
  for (let i = win.start; i < win.end; i += 1) {
    const s = servers[i]!;
    const marker = i === selectedIndex ? theme.fg("accent", "▸") : " ";
    const safeName = sanitizeTerminalInlineText(s.entry.name);
    const name = i === selectedIndex ? theme.bold(safeName) : safeName;
    const badge = theme.fg(formatStateTone(s.state), `[${s.state}]`);
    const meta = theme.fg("muted", formatListServerMeta(s));
    lines.push(truncateAnsiToWidth(` ${marker} ${name} ${badge} ${meta}`, width, "…"));
  }
  if (win.end < servers.length) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `… ${servers.length - win.end} below`)}`, width, "…"));
  }
  return [...lines, ...notices];
}

export function renderMcpPanelDetailBody(params: {
  readonly server: ManagedMcpServer | undefined;
  readonly detailCursor: number;
  readonly width: number;
  readonly bodyBudget: number;
  readonly theme: FooterThemeAdapter;
}): string[] {
  const { server, detailCursor, width, bodyBudget, theme } = params;
  if (!server) return [truncateAnsiToWidth(`  ${theme.fg("muted", "No server selected.")}`, width, "…")];
  const authLabel = formatServerAuthSummary(server);
  const lines: string[] = [
    truncateAnsiToWidth(`  ${theme.bold(sanitizeTerminalInlineText(server.entry.name))} ${theme.fg(formatStateTone(server.state), `[${server.state}]`)}`, width, "…"),
    truncateAnsiToWidth(`  ${theme.fg("muted", `Target: ${sanitizeTerminalInlineText(formatServerTarget(server))}`)}`, width, "…"),
    truncateAnsiToWidth(
      `  ${theme.fg("muted", `Session: ${server.sessionName} · Exposure: ${server.entry.config.exposure ?? "codemode"} · Scope: ${server.entry.override ? "global+project" : server.entry.scope}`)}`,
      width,
      "…",
    ),
  ];
  if (authLabel) lines.push(truncateAnsiToWidth(`  ${theme.fg("muted", `Auth: ${authLabel}`)}`, width, "…"));
  if (server.error) lines.push(truncateAnsiToWidth(`  ${theme.fg("error", `Error: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(server.error).text)}`)}`, width, "…"));
  if (server.hint) lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", `Hint: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(server.hint).text)}`)}`, width, "…"));
  if (server.tools.length === 0) {
    lines.push(truncateAnsiToWidth(`  ${theme.fg("dim", "Tools: none loaded")}`, width, "…"));
    return lines;
  }
  lines.push(truncateAnsiToWidth(`  ${theme.fg("accent", `Tools (${server.tools.length}):`)}`, width, "…"));
  const toolBudget = Math.max(2, bodyBudget - lines.length);
  const win = computeBoundedListWindow(server.tools.length, detailCursor, toolBudget);
  for (let i = win.start; i < win.end; i += 1) {
    const tool = server.tools[i]!;
    const mark = i === detailCursor ? theme.fg("accent", "▸") : " ";
    const tag = formatToolAnnotationTag(tool.annotations);
    const desc = tool.description ? ` — ${sanitizeTerminalInlineText(tool.description)}` : "";
    lines.push(truncateAnsiToWidth(`  ${mark} ${sanitizeTerminalInlineText(tool.name)}${theme.fg("dim", tag)}${theme.fg("muted", desc)}`, width, "…"));
  }
  return lines;
}

export function renderMcpPanelLogsBody(params: {
  readonly logLines: readonly string[];
  readonly logScroll: number;
  readonly width: number;
  readonly bodyBudget: number;
  readonly theme: FooterThemeAdapter;
}): string[] {
  const { logLines, logScroll, width, bodyBudget, theme } = params;
  const start = Math.max(0, Math.min(logScroll, Math.max(0, logLines.length - 1)));
  return logLines.slice(start, start + Math.max(3, bodyBudget)).map((l) => truncateAnsiToWidth(`  ${theme.fg("muted", l)}`, width, "…"));
}

export function buildMcpMainHints(params: {
  readonly mode: "list" | "detail";
  readonly server: ManagedMcpServer | undefined;
  readonly hasProjectConfig: boolean;
}): ActionHintItem[] {
  const { mode, server, hasProjectConfig } = params;
  const isHttp = Boolean(server && "url" in server.entry.config);
  const canUninstall = Boolean(server && server.entry.scope !== "extension");
  const canProjectToggle = Boolean(server && hasProjectConfig && server.entry.scope === "global");
  const toggleLabel = server?.entry.config.enabled === false ? "enable" : "disable";
  return [
    ...(mode === "list"
      ? [{ key: "Enter", label: "details" }, { key: "c", label: "catalog" }]
      : [{ key: "Esc", label: "back" }]),
    ...(isHttp ? [{ key: "l", label: "sign in" }, { key: "o", label: "sign out", priority: "secondary" as const }] : []),
    { key: "r", label: "reconnect" },
    { key: "e", label: "exposure", priority: "secondary" as const },
    { key: "d", label: toggleLabel, priority: "secondary" as const },
    ...(canUninstall ? [{ key: "x", label: "uninstall", priority: "secondary" as const }] : []),
    ...(canProjectToggle ? [{ key: "p", label: "project toggle", priority: "optional" as const }] : []),
    { key: "v", label: "logs", priority: "optional" as const },
    { key: "q", label: "close" },
  ];
}
