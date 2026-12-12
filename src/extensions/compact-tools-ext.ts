import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { clipRedactedPreview } from "../core/subagent-activity.js";
import { formatSubagentDuration, makeLinesComponent } from "../core/subagent-render.js";
import { measureVisibleWidth, truncateAnsiToWidth } from "../core/tui-footer.js";

const TOOLS_DISPLAY_ENTRY_TYPE = "tea-tools-display";
const COMPACT_BUILTINS = new Set(["edit", "write", "grep", "find", "ls", "bash", "powershell"]);
const SKIP_TOOLS = new Set(["read", "subagent", "parallel_readonly_subagents"]);

interface CompactToolsState {
  compact: boolean;
}

interface ThemeLike {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
}

interface RenderResultLike {
  content: ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
}

interface RenderContextLike {
  args?: Record<string, unknown>;
  state: Record<string, unknown>;
  cwd: string;
  argsComplete: boolean;
  isPartial: boolean;
  expanded: boolean;
  isError: boolean;
  durationMs?: number;
  outputPad: number;
  lastComponent?: unknown;
}

function restoreCompactMode(ctx: ExtensionContext): boolean {
  let compact = true;
  try {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === TOOLS_DISPLAY_ENTRY_TYPE) {
        const data = entry.data as { compact?: unknown } | undefined;
        if (typeof data?.compact === "boolean") compact = data.compact;
      }
    }
  } catch {
    return compact;
  }
  return compact;
}

function extractResultText(result: RenderResultLike): string {
  return result.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n");
}

function countNonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
}

function formatDisplayPath(rawPath: unknown, cwd: string): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "(path)";
  const trimmed = rawPath.trim();
  if (isAbsolute(trimmed)) {
    const rel = relative(cwd, trimmed);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
    const home = homedir();
    if (home && trimmed.startsWith(home)) return `~${trimmed.slice(home.length)}`;
  }
  return trimmed;
}

export function countDiffLineStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

function formatTruncationSuffix(details: unknown): string {
  if (!details || typeof details !== "object") return "";
  const d = details as {
    truncation?: { truncated?: boolean };
    matchLimitReached?: number;
    resultLimitReached?: number;
    entryLimitReached?: number;
  };
  if (d.matchLimitReached || d.resultLimitReached || d.entryLimitReached || d.truncation?.truncated) {
    return " [truncated]";
  }
  return "";
}

function formatDurationSuffix(durationMs: number | undefined): string {
  return typeof durationMs === "number" && durationMs >= 200 ? ` · ${formatSubagentDuration(durationMs)}` : "";
}

function formatCountSummary(count: number, singular: string, plural: string, emptyText: string, trunc: string): string[] {
  if (count === 0) return [emptyText];
  return [`${count} ${count === 1 ? singular : plural}${trunc} (Ctrl+O to expand)`];
}

function formatGrepSummary(lines: readonly string[], trunc: string): string[] {
  if (lines.length === 0) return ["No matches"];
  const files = new Set(lines.map((l) => l.split(":")[0]).filter(Boolean));
  const fileLabel = files.size > 0 ? ` across ${files.size} ${files.size === 1 ? "file" : "files"}` : "";
  return [`${lines.length} ${lines.length === 1 ? "match" : "matches"}${fileLabel}${trunc} (Ctrl+O to expand)`];
}

function formatEditSummary(details: unknown): string[] {
  const diff = (details as { diff?: unknown } | undefined)?.diff;
  if (typeof diff === "string" && diff.length > 0) {
    const { added, removed } = countDiffLineStats(diff);
    return [`+${added} -${removed} lines (Ctrl+O for diff)`];
  }
  return ["Edited (Ctrl+O for diff)"];
}

function formatShellSummary(lines: readonly string[], isPartial: boolean, trunc: string, dur: string): string[] {
  if (isPartial) {
    return lines.length === 0 ? ["running..."] : lines.slice(-2).map((l) => clipRedactedPreview(l, 120));
  }
  if (lines.length === 0) return [`(no output)${dur}`];
  const tail = clipRedactedPreview(lines[lines.length - 1] ?? "", 100);
  if (lines.length === 1) return [`${tail}${trunc}${dur}`];
  return [`${tail} (+${lines.length - 1} lines${trunc}${dur} · Ctrl+O)`];
}

function formatGenericSummary(lines: readonly string[], trunc: string, dur: string): string[] {
  if (lines.length === 0) return ["(no output)"];
  const head = clipRedactedPreview(lines[0] ?? "", 100);
  if (lines.length === 1) return [`${head}${trunc}${dur}`];
  return [`${head} (+${lines.length - 1} lines${trunc}${dur} · Ctrl+O)`];
}

export function formatCompactToolSummary(
  toolName: string,
  result: RenderResultLike,
  options: { isPartial: boolean; durationMs?: number },
): string[] {
  const lines = countNonEmptyLines(extractResultText(result));
  const trunc = formatTruncationSuffix(result.details);
  const dur = formatDurationSuffix(options.durationMs);

  if (toolName === "grep") return formatGrepSummary(lines, trunc);
  if (toolName === "find") return formatCountSummary(lines.length, "file", "files", "No files found", trunc);
  if (toolName === "ls") return formatCountSummary(lines.length, "entry", "entries", "(empty directory)", trunc);
  if (toolName === "edit") return formatEditSummary(result.details);
  if (toolName === "bash" || toolName === "powershell") return formatShellSummary(lines, options.isPartial, trunc, dur);
  return formatGenericSummary(lines, trunc, dur);
}

function makeBgLineComponent(
  renderText: (width: number) => string,
  bgKey: "toolPendingBg" | "toolSuccessBg" | "toolErrorBg",
  padX: number,
  theme: ThemeLike,
) {
  return makeLinesComponent((width) => {
    const safeWidth = Math.max(1, Math.floor(width));
    const pad = " ".repeat(Math.max(0, padX));
    const innerWidth = Math.max(1, safeWidth - pad.length * 2);
    const content = truncateAnsiToWidth(renderText(innerWidth), innerWidth);
    const fillLen = Math.max(0, safeWidth - pad.length - measureVisibleWidth(content));
    const full = `${pad}${content}${" ".repeat(fillLen)}`;
    return [theme.bg ? theme.bg(bgKey, full) : full];
  });
}

function makeCompactSummaryLinesComponent(lines: readonly string[], theme: ThemeLike) {
  return makeLinesComponent((width) => {
    const safeWidth = Math.max(1, Math.floor(width));
    return lines.map((line) => truncateAnsiToWidth(`  ${theme.fg("dim", "⎿")} ${theme.fg("muted", line)}`, safeWidth));
  });
}

function delegateBaseCall(base: ToolRenderers | undefined, args: unknown, theme: ThemeLike, context: RenderContextLike) {
  if (!base?.renderCall) return undefined;
  const baseCtx = { ...context, lastComponent: context.state.__teaBaseCallComp };
  const comp = (base.renderCall as (a: unknown, t: unknown, c: unknown) => unknown)(args, theme, baseCtx);
  context.state.__teaBaseCallComp = comp;
  return comp;
}

function delegateBaseResult(
  base: ToolRenderers | undefined,
  result: RenderResultLike,
  options: { expanded: boolean; isPartial: boolean },
  theme: ThemeLike,
  context: RenderContextLike,
) {
  if (!base?.renderResult) {
    const raw = extractResultText(result);
    const allLines = raw ? raw.split(/\r?\n/) : [];
    const color = context.isError ? "error" : "toolOutput";
    return makeLinesComponent((width) =>
      allLines.map((line) => truncateAnsiToWidth(theme.fg(color, line), Math.max(1, width))),
    );
  }
  const baseCtx = { ...context, lastComponent: context.state.__teaBaseResultComp };
  const comp = (base.renderResult as (r: unknown, o: unknown, t: unknown, c: unknown) => unknown)(result, options, theme, baseCtx);
  context.state.__teaBaseResultComp = comp;
  return comp;
}

function buildCompactEditRenderers(base: ToolRenderers, state: CompactToolsState): ToolRenderers {
  return {
    ...base,
    renderCall(args, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      if (!state.compact || ctx.expanded || ctx.isError) {
        return delegateBaseCall(base, args, theme as unknown as ThemeLike, ctx) as never;
      }
      const t = theme as unknown as ThemeLike;
      const rawPath = (args as Record<string, unknown> | undefined)?.file_path ?? (args as Record<string, unknown> | undefined)?.path;
      const pathLabel = formatDisplayPath(rawPath, ctx.cwd);
      const bgKey = ctx.isPartial ? "toolPendingBg" : "toolSuccessBg";
      return makeBgLineComponent(
        () => `${t.fg("toolTitle", t.bold("edit"))} ${t.fg("accent", pathLabel)}`,
        bgKey,
        ctx.outputPad,
        t,
      ) as never;
    },
    renderResult(result, options, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      if (!state.compact || options.expanded || ctx.isError) {
        return delegateBaseResult(base, result as RenderResultLike, options, theme as unknown as ThemeLike, ctx) as never;
      }
      const t = theme as unknown as ThemeLike;
      const summary = formatCompactToolSummary("edit", result as RenderResultLike, { isPartial: options.isPartial, durationMs: ctx.durationMs });
      return makeBgLineComponent(
        () => `  ${t.fg("dim", "⎿")} ${t.fg("muted", summary[0] ?? "Edited")}`,
        "toolSuccessBg",
        ctx.outputPad,
        t,
      ) as never;
    },
  };
}

function buildCompactWriteRenderers(base: ToolRenderers, state: CompactToolsState): ToolRenderers {
  return {
    ...base,
    renderCall(args, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      if (!state.compact || ctx.expanded || ctx.isError) {
        return delegateBaseCall(base, args, theme as unknown as ThemeLike, ctx) as never;
      }
      const t = theme as unknown as ThemeLike;
      const rec = (args as Record<string, unknown> | undefined) ?? {};
      const pathLabel = formatDisplayPath(rec.file_path ?? rec.path, ctx.cwd);
      const content = typeof rec.content === "string" ? rec.content : "";
      const lineCount = content ? content.split(/\r?\n/).length : 0;
      const detail = !ctx.argsComplete
        ? `(${lineCount} lines...)`
        : `(${lineCount} ${lineCount === 1 ? "line" : "lines"} · Ctrl+O to expand)`;
      return makeLinesComponent((width) => [
        truncateAnsiToWidth(`${t.fg("toolTitle", t.bold("write"))} ${t.fg("accent", pathLabel)}  ${t.fg("dim", detail)}`, Math.max(1, width)),
      ]) as never;
    },
    renderResult(result, options, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      if (!state.compact || options.expanded || ctx.isError) {
        return delegateBaseResult(base, result as RenderResultLike, options, theme as unknown as ThemeLike, ctx) as never;
      }
      return makeLinesComponent(() => []) as never;
    },
  };
}

function buildCompactResultOnlyRenderers(toolName: string, base: ToolRenderers | undefined, state: CompactToolsState): ToolRenderers {
  return {
    ...(base ?? {}),
    renderResult(result, options, theme, context) {
      const ctx = context as unknown as RenderContextLike;
      if (!state.compact || options.expanded || ctx.isError) {
        return delegateBaseResult(base, result as RenderResultLike, options, theme as unknown as ThemeLike, ctx) as never;
      }
      const summary = formatCompactToolSummary(toolName, result as RenderResultLike, {
        isPartial: options.isPartial,
        durationMs: ctx.durationMs,
      });
      return makeCompactSummaryLinesComponent(summary, theme as unknown as ThemeLike) as never;
    },
  };
}

function handleToolsDisplayCommand(pi: ExtensionAPI, state: CompactToolsState, args: string, ctx: ExtensionContext): void {
  const sub = args.trim().toLowerCase();
  if (sub === "status") {
    ctx.ui.notify(`Tool output display mode: ${state.compact ? "compact (1-2 lines, Ctrl+O to expand)" : "verbose (Pi default)"}.`, "info");
    return;
  }
  if (sub === "help" || sub === "-h" || sub === "--help") {
    ctx.ui.notify("Usage: /tools [compact | verbose | status]", "info");
    return;
  }
  if (sub !== "" && sub !== "compact" && sub !== "verbose" && sub !== "default") {
    ctx.ui.notify("Usage: /tools [compact | verbose | status]", "warning");
    return;
  }
  state.compact = sub === "compact" ? true : sub === "verbose" || sub === "default" ? false : !state.compact;
  pi.appendEntry(TOOLS_DISPLAY_ENTRY_TYPE, { compact: state.compact });
  ctx.ui.notify(
    state.compact
      ? "Tool output mode: compact (errors & Ctrl+O still show full output)."
      : "Tool output mode: verbose (Pi built-in previews).",
    "info",
  );
}

export function registerCompactToolsExtension(pi: ExtensionAPI): void {
  const state: CompactToolsState = { compact: true };

  pi.on("session_start", (_event, ctx) => {
    state.compact = restoreCompactMode(ctx);
  });

  if (typeof pi.registerToolRenderer === "function") {
    pi.registerToolRenderer((toolName, next) => {
      const base = next();
      if (SKIP_TOOLS.has(toolName)) return base;
      if (toolName === "edit" && base) return buildCompactEditRenderers(base, state);
      if (toolName === "write" && base) return buildCompactWriteRenderers(base, state);
      if (COMPACT_BUILTINS.has(toolName)) return buildCompactResultOnlyRenderers(toolName, base, state);
      if (!base?.renderResult) return buildCompactResultOnlyRenderers(toolName, base, state);
      return base;
    });
  }

  pi.registerCommand("tools", {
    description: "Toggle compact tool output previews (default: compact; Ctrl+O expands): /tools [compact|verbose|status]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const opts = [
        { value: "compact", label: "compact", description: "1-2 line tool summaries (default)" },
        { value: "verbose", label: "verbose", description: "Pi built-in multi-line previews" },
        { value: "status", label: "status", description: "Show current tool output mode" },
      ].filter((item) => item.value.startsWith(needle));
      return opts.length > 0 ? opts : null;
    },
    async handler(args, ctx) {
      handleToolsDisplayCommand(pi, state, args, ctx);
    },
  });
}
