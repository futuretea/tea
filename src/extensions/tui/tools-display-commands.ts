import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { syncGlobalPiSettings } from "../../core/config-layers.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  normalizeNarrationDisplayMode,
  normalizeThinkingDisplayMode,
  normalizeToolDisplayMode,
  persistDisplayConfig,
} from "../../core/config/display-config.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import type { NarrationDisplayMode, ThinkingDisplayMode, ToolDisplayMode } from "../../core/config-schema.js";
import { DEFAULT_EXPANDED_PREVIEW_LINES, DEFAULT_FULL_EXPAND_MAX_LINES } from "../../core/tui/tool-codeblock-render.js";
import type { ToolCodeBlockController } from "./tool-codeblock-host.js";

export const TOOLS_DISPLAY_ENTRY_TYPE = "tea-tools-display";

export const TOOLS_USAGE =
  "Usage: /tools [compact | expanded | default <compact|expanded> | default thinking <collapsed|expanded> | default narration <auto|openai|off> | copy [cmd|output|both] | status]";

export interface ToolsDisplayCommandState {
  compact: boolean;
  maxToolLines?: number;
}

export function resolveConfiguredDisplay(
  cwd: string,
  env: NodeJS.ProcessEnv,
): {
  tools: ToolDisplayMode;
  thinking: ThinkingDisplayMode;
  narration: NarrationDisplayMode;
  maxToolLines?: number;
} {
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return {
    tools: effective.display.tools,
    thinking: effective.display.thinking,
    narration: effective.display.narration ?? "auto",
    ...(effective.display.maxToolLines !== undefined ? { maxToolLines: effective.display.maxToolLines } : {}),
  };
}

async function handleDefaultThinkingSubcommand(
  localPath: string,
  teaHome: string,
  rawMode: string | undefined,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const mode = normalizeThinkingDisplayMode(rawMode);
  if (!mode) {
    ctx.ui.notify("Usage: /tools default thinking <collapsed|expanded>", "warning");
    return;
  }
  const saved = await persistDisplayConfig(localPath, "local", { thinking: mode });
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save display.thinking: ${saved.error}`, "error");
    return;
  }
  try {
    await syncGlobalPiSettings(teaHome, env);
  } catch (err) {
    ctx.ui.notify(
      `Saved display.thinking = "${mode}" to ${saved.configPath}, but failed to sync settings.json: ${err instanceof Error ? err.message : String(err)}`,
      "warning",
    );
    return;
  }
  ctx.ui.notify(`Saved default display.thinking = "${mode}" to ${saved.configPath} (takes effect on next session/reload; Ctrl+T toggles now).`, "info");
}

async function handleDefaultNarrationSubcommand(
  localPath: string,
  rawMode: string | undefined,
  ctx: ExtensionContext,
): Promise<void> {
  const mode = normalizeNarrationDisplayMode(rawMode);
  if (!mode) {
    ctx.ui.notify("Usage: /tools default narration <auto|openai|off>", "warning");
    return;
  }
  const saved = await persistDisplayConfig(localPath, "local", { narration: mode });
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save display.narration: ${saved.error}`, "error");
    return;
  }
  ctx.ui.notify(`Saved default display.narration = "${mode}" to ${saved.configPath} (takes effect on the next turn).`, "info");
}

async function handleDefaultSubcommand(
  pi: ExtensionAPI,
  state: ToolsDisplayCommandState,
  tokens: string[],
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  onDisableCompact: () => void,
): Promise<void> {
  const teaHome = resolveTeaHome(env);
  const localPath = resolveLocalConfigPath(teaHome);

  if (tokens[1] === "thinking") {
    await handleDefaultThinkingSubcommand(localPath, teaHome, tokens[2], ctx, env);
    return;
  }
  if (tokens[1] === "narration") {
    await handleDefaultNarrationSubcommand(localPath, tokens[2], ctx);
    return;
  }

  const toolMode = normalizeToolDisplayMode(tokens[1]);
  if (!toolMode) {
    ctx.ui.notify(
      "Usage: /tools default <compact|expanded> | /tools default thinking <collapsed|expanded> | /tools default narration <auto|openai|off>",
      "warning",
    );
    return;
  }
  const saved = await persistDisplayConfig(localPath, "local", { tools: toolMode });
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save display.tools: ${saved.error}`, "error");
    return;
  }
  state.compact = toolMode === "compact";
  if (!state.compact) onDisableCompact();
  pi.appendEntry(TOOLS_DISPLAY_ENTRY_TYPE, { compact: state.compact });
  ctx.ui.notify(`Saved default display.tools = "${toolMode}" to ${saved.configPath} and applied to this session.`, "info");
}

async function handleCopySubcommand(
  tokens: string[],
  ctx: ExtensionContext,
  controller: ToolCodeBlockController,
): Promise<void> {
  const rawMode = tokens[1] ?? "auto";
  const mode =
    rawMode === "cmd" || rawMode === "command" || rawMode === "input"
      ? "cmd"
      : rawMode === "output" || rawMode === "result"
        ? "output"
        : rawMode === "both"
          ? "both"
          : rawMode === "auto"
            ? "auto"
            : null;
  if (!mode) {
    ctx.ui.notify("Usage: /tools copy [cmd | output | both]", "warning");
    return;
  }
  const res = await controller.copyLatest(mode);
  if (!res.ok) {
    ctx.ui.notify(res.reason, "warning");
    return;
  }
  ctx.ui.notify(`Copied ${res.toolName} ${res.label} to clipboard (${res.chars} chars).`, "info");
}

function resolveNextCompactMode(sub: string, current: boolean): boolean | undefined {
  if (sub === "") return !current;
  if (sub === "compact") return true;
  if (sub === "expanded" || sub === "verbose") return false;
  return undefined;
}

export async function handleToolsDisplayCommand(
  pi: ExtensionAPI,
  state: ToolsDisplayCommandState,
  args: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  controller: ToolCodeBlockController,
  onDisableCompact: () => void,
): Promise<void> {
  const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sub = tokens[0] ?? "";
  if (sub === "status") {
    const cfg = resolveConfiguredDisplay(ctx.cwd, env);
    const maxLines = cfg.maxToolLines ?? DEFAULT_EXPANDED_PREVIEW_LINES;
    const level2Lines = Math.max(DEFAULT_FULL_EXPAND_MAX_LINES, maxLines * 5);
    ctx.ui.notify(
      `Tool display: ${state.compact ? "compact (grouped timeline; Ctrl+O preview)" : `expanded (code-block cards; Ctrl+O ${level2Lines}-line view)`} | defaults: tools=${cfg.tools}, thinking=${cfg.thinking}, narration=${cfg.narration}, maxToolLines=${maxLines}.`,
      "info",
    );
    return;
  }
  if (sub === "help" || sub === "-h" || sub === "--help") {
    ctx.ui.notify(TOOLS_USAGE, "info");
    return;
  }
  if (sub === "default") return handleDefaultSubcommand(pi, state, tokens, ctx, env, onDisableCompact);
  if (sub === "copy") return handleCopySubcommand(tokens, ctx, controller);

  const nextCompact = resolveNextCompactMode(sub, state.compact);
  if (nextCompact === undefined) {
    ctx.ui.notify(TOOLS_USAGE, "warning");
    return;
  }
  state.compact = nextCompact;
  if (!state.compact) onDisableCompact();
  pi.appendEntry(TOOLS_DISPLAY_ENTRY_TYPE, { compact: state.compact });
  const maxLines = state.maxToolLines ?? DEFAULT_EXPANDED_PREVIEW_LINES;
  const level2Lines = Math.max(DEFAULT_FULL_EXPAND_MAX_LINES, maxLines * 5);
  ctx.ui.notify(
    state.compact
      ? "Tool display mode: compact (grouped bullet timeline; Ctrl+O or click previews)."
      : `Tool display mode: expanded (code-block cards; Ctrl+O toggles ${level2Lines}-line view; [copy] copies full text).`,
    "info",
  );
}

export function getToolsCompletions(prefix: string): Array<{ value: string; label: string; description: string }> | null {
  const trimmed = prefix.trimStart().toLowerCase();
  if (trimmed.startsWith("default thinking ")) {
    const rest = trimmed.slice("default thinking ".length);
    return [
      { value: "default thinking collapsed", label: "collapsed", description: "Collapse thinking blocks by default" },
      { value: "default thinking expanded", label: "expanded", description: "Expand thinking blocks by default" },
    ].filter((o) => o.label.startsWith(rest));
  }
  if (trimmed.startsWith("default narration ")) {
    const rest = trimmed.slice("default narration ".length);
    return [
      { value: "default narration auto", label: "auto", description: "Enable concise pre-tool narration (OpenAI commentary + generic preamble)" },
      { value: "default narration openai", label: "openai", description: "Enable commentary narration only for OpenAI Responses models" },
      { value: "default narration off", label: "off", description: "Disable built-in progress narration instructions" },
    ].filter((o) => o.label.startsWith(rest));
  }
  if (trimmed.startsWith("default ")) {
    const rest = trimmed.slice("default ".length);
    return [
      { value: "default compact", label: "compact", description: "Persist compact bullet timeline as default" },
      { value: "default expanded", label: "expanded", description: "Persist code-block cards as default" },
      { value: "default thinking", label: "thinking", description: "Persist default thinking display (collapsed|expanded)" },
      { value: "default narration", label: "narration", description: "Persist default progress narration mode (auto|openai|off)" },
    ].filter((o) => o.label.startsWith(rest));
  }
  if (trimmed.startsWith("copy ")) {
    const rest = trimmed.slice("copy ".length);
    return [
      { value: "copy cmd", label: "cmd", description: "Copy latest tool command/input" },
      { value: "copy output", label: "output", description: "Copy latest tool full output" },
      { value: "copy both", label: "both", description: "Copy latest tool command and output" },
    ].filter((o) => o.label.startsWith(rest));
  }
  if (prefix.includes(" ")) return null;
  const opts = [
    { value: "compact", label: "compact", description: "Grouped single-line bullet timeline (default)" },
    { value: "expanded", label: "expanded", description: "Code-block cards with command/output split & [copy]" },
    { value: "default", label: "default", description: "Persist default display mode in tea.local.json" },
    { value: "copy", label: "copy", description: "Copy latest tool command or output to clipboard" },
    { value: "status", label: "status", description: "Show current tool/thinking/narration display settings" },
  ].filter((item) => item.value.startsWith(trimmed));
  return opts.length > 0 ? opts : null;
}
