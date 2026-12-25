import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../core/guard/terminal-sanitize.js";
import { formatExpandCue, makeToggleableLinesComponent } from "../../core/tui/action-hint.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: unknown } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"))
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("\n");
}

function renderGateCard(
  title: string,
  color: "warning" | "error",
  content: unknown,
  expanded: boolean,
  theme: FooterThemeAdapter,
  expandHint?: string,
) {
  const raw = sanitizeTerminalMultilineText(extractContentText(content)).trim();
  const rawLines = raw.split(/\r?\n/);
  const firstLine = sanitizeTerminalInlineText(rawLines[0] ?? title);

  return makeToggleableLinesComponent(expanded, (width: number, isExpanded: boolean): string[] => {
    const safeWidth = Math.max(12, Math.floor(width));
    const dot = theme.fg(color, "●");
    const styledTitle = theme.bold(theme.fg("text", title));
    if (!isExpanded) {
      const cue = formatExpandCue(expandHint, theme);
      const hint = cue ? ` ${cue}` : "";
      return [truncateAnsiToWidth(` ${dot} ${styledTitle} ${theme.fg("dim", firstLine)}${hint}`, safeWidth)];
    }
    const header = truncateAnsiToWidth(` ${dot} ${styledTitle}`, safeWidth);
    const body = rawLines.flatMap((line) =>
      wrapTextWithAnsi(theme.fg("muted", line), Math.max(8, safeWidth - 3)).map((wrapped) => `   ${wrapped}`),
    );
    return [header, ...body];
  });
}

function registerSingleGateRenderer(
  pi: ExtensionAPI,
  customType: string,
  title: string,
  color: "warning" | "error",
): void {
  pi.registerMessageRenderer(customType, (message, options, theme) => {
    const keyHintFn = (options as { keyHint?: (binding: string, desc: string) => string } | undefined)?.keyHint;
    const hint = typeof keyHintFn === "function" ? keyHintFn("app.tools.expand", "to expand") : "ctrl+o to expand";
    return renderGateCard(
      title,
      color,
      message.content,
      Boolean(options?.expanded),
      theme as unknown as FooterThemeAdapter,
      hint,
    );
  });
}

export function registerGateMessageRenderers(pi: ExtensionAPI): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  registerSingleGateRenderer(pi, "tea-gate-remediation", "Gate remediation", "warning");
  registerSingleGateRenderer(pi, "tea-gate-blocked", "Gate blocked", "error");
}
