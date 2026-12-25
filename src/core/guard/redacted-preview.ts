import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "./terminal-sanitize.js";
import { redactHighConfidenceSecrets, scanHighConfidenceSecrets } from "./secret-redact.js";

export function sanitizeRedactedMultilineText(raw: string): string {
  return redactHighConfidenceSecrets(sanitizeTerminalMultilineText(raw, { tabReplacement: " " })).text;
}

export function clipRedactedPreview(raw: string, maxChars = 80): string {
  const singleLine = sanitizeTerminalInlineText(raw);
  if (!singleLine) return "";
  if (scanHighConfidenceSecrets(singleLine).length > 0) return "[redacted secret]";
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 3)}...` : singleLine;
}

export function clipRedactedTailPreview(raw: string, maxChars = 140): string {
  const singleLine = sanitizeTerminalInlineText(raw);
  if (!singleLine) return "";
  if (scanHighConfidenceSecrets(singleLine).length > 0) return "[redacted secret]";
  return singleLine.length > maxChars ? `...${singleLine.slice(-(maxChars - 3))}` : singleLine;
}
