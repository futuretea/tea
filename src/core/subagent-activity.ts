import { scanHighConfidenceSecrets } from "./guardrails.js";

export interface SubagentActivityEvent {
  kind: "turn_start" | "tool_call" | "tool_blocked" | "tool_result";
  turn: number;
  maxTurns: number;
  toolName?: string;
  detail?: string;
  isError?: boolean;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function clipPreview(raw: string, maxChars = 80): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  if (scanHighConfidenceSecrets(singleLine).length > 0) return "[redacted secret]";
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 3)}...` : singleLine;
}

export function summarizeSubagentToolInput(toolName: string, rawInput: unknown): string | undefined {
  if (typeof rawInput !== "object" || rawInput === null) return undefined;
  const input = rawInput as Record<string, unknown>;
  if (toolName === "bash" || toolName === "powershell") {
    const cmd = asNonEmptyString(input.command);
    return cmd ? clipPreview(cmd) : undefined;
  }
  if (toolName === "grep") {
    const pattern = asNonEmptyString(input.pattern);
    if (!pattern) return undefined;
    const pathPart = asNonEmptyString(input.path);
    return clipPreview(pathPart ? `/${pattern}/ ${pathPart}` : `/${pattern}/`);
  }
  const target = asNonEmptyString(input.path) ?? asNonEmptyString(input.pattern);
  return target ? clipPreview(target) : undefined;
}

export function formatSubagentActivity(event: SubagentActivityEvent): string {
  const prefix = `turn ${event.turn}/${event.maxTurns}`;
  if (event.kind === "turn_start") return `${prefix} · thinking...`;
  if (event.kind === "tool_blocked") {
    return `${prefix} · blocked ${event.toolName ?? "tool"}${event.detail ? `: ${clipPreview(event.detail, 90)}` : ""}`;
  }
  if (event.kind === "tool_result") {
    return `${prefix} · ${event.toolName ?? "tool"} ${event.isError ? "failed" : "done"}`;
  }
  return `${prefix} · ${event.toolName ?? "tool"}${event.detail ? ` ${event.detail}` : ""}`;
}
