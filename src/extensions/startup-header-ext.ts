import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import { resolveMountedAgents } from "../core/agent-cards.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import { resolveEffectiveConfigCached } from "../core/config/config-cache.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { makeCachedLinesComponent } from "../core/tui/action-hint.js";
import { type FooterThemeAdapter, type FooterThemeColor, truncateAnsiToWidth } from "../core/tui/tui-primitives.js";

const LETTER_TOP = ["▀█▀", "█▀▀", "▄▀█"] as const;
const LETTER_BOT = [" █ ", "██▄", "█▀█"] as const;
const STATIC_WORDMARK_FRAME = 5;
const WORDMARK_MIN_WIDTH = 52;

export interface StartupHeaderSnapshot {
  readonly version: string;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly agentCount: number;
  readonly enabledGateCount: number;
  readonly frameIndex: number;
}

interface UiWithHeader {
  setHeader?: (
    factory:
      | ((
          tui: { requestRender(): void },
          theme: FooterThemeAdapter,
        ) => { render(width: number): string[]; invalidate(): void; dispose?(): void })
      | undefined,
  ) => void;
}

let cachedTeaVersion: string | undefined;

function readTeaVersion(): string {
  if (cachedTeaVersion) return cachedTeaVersion;
  try {
    const pkgPath = new URL("../../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      cachedTeaVersion = parsed.version.trim();
      return cachedTeaVersion;
    }
  } catch (err) {
    void err;
  }
  return "dev";
}

function normalizeHomeDir(homeDir: string): string {
  const trimmed = homeDir.replace(/[\\/]+$/, "");
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return "";
  return trimmed;
}

function shortenCwd(cwd: string, homeDir: string | undefined): string {
  if (!homeDir) return cwd;
  const normalizedHome = normalizeHomeDir(homeDir);
  if (!normalizedHome) return cwd;
  if (cwd === normalizedHome) return "~";
  if (cwd.startsWith(normalizedHome)) {
    const nextChar = cwd[normalizedHome.length];
    if (nextChar === "/" || nextChar === "\\") {
      return `~${cwd.slice(normalizedHome.length)}`;
    }
  }
  return cwd;
}

function formatWorkspaceSummary(snapshot: StartupHeaderSnapshot, theme: FooterThemeAdapter): string {
  const safeCwd = sanitizeTerminalInlineText(shortenCwd(snapshot.cwd, snapshot.homeDir));
  const parts: string[] = [theme.fg("text", safeCwd)];
  if (snapshot.agentCount > 0) {
    parts.push(theme.fg("dim", `${snapshot.agentCount} ${snapshot.agentCount === 1 ? "agent" : "agents"}`));
  }
  if (snapshot.enabledGateCount > 0) {
    parts.push(theme.fg("dim", `${snapshot.enabledGateCount} ${snapshot.enabledGateCount === 1 ? "gate" : "gates"}`));
  }
  return parts.join("  ");
}

function styleWordmarkLetter(glyph: string, letterIdx: number, frameIndex: number, theme: FooterThemeAdapter): string {
  if (frameIndex >= STATIC_WORDMARK_FRAME) {
    return theme.bold(theme.fg("accent", glyph));
  }
  const activeIdx = frameIndex - 1;
  let color: FooterThemeColor = "dim";
  let bold = false;
  if (letterIdx === activeIdx) {
    color = "accent";
    bold = true;
  } else if (letterIdx < activeIdx) {
    color = "text";
  }
  const colored = theme.fg(color, glyph);
  return bold ? theme.bold(colored) : colored;
}

function renderWordmarkRow(glyphs: readonly [string, string, string], frameIndex: number, theme: FooterThemeAdapter): string {
  const styled = glyphs.map((glyph, idx) => styleWordmarkLetter(glyph, idx, frameIndex, theme)).join(" ");
  return ` ${styled}   `;
}

export function renderTeaStartupHeaderLines(
  snapshot: StartupHeaderSnapshot,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeVersion = sanitizeTerminalInlineText(snapshot.version) || "dev";
  const versionTag = theme.fg("dim", `v${safeVersion}`);
  const workspaceLine = formatWorkspaceSummary(snapshot, theme);

  if (safeWidth < WORDMARK_MIN_WIDTH) {
    const compactBrand = `${theme.bold(theme.fg("accent", "tea"))} ${versionTag}`;
    return [truncateAnsiToWidth(` ${compactBrand}  ${workspaceLine}`, safeWidth)];
  }

  const topWordmark = renderWordmarkRow(LETTER_TOP, snapshot.frameIndex, theme);
  const botWordmark = renderWordmarkRow(LETTER_BOT, snapshot.frameIndex, theme);

  return [
    truncateAnsiToWidth(`${topWordmark}${versionTag}`, safeWidth),
    truncateAnsiToWidth(`${botWordmark}${workspaceLine}`, safeWidth),
  ];
}

function collectStartupSnapshot(cwd: string, env: NodeJS.ProcessEnv): Omit<StartupHeaderSnapshot, "frameIndex"> {
  const homeDir = env.HOME || env.USERPROFILE || homedir();
  let agentCount = 0;
  let enabledGateCount = 0;
  try {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
    enabledGateCount = effective.gates.filter((g) => g.enabled).length;
    agentCount = resolveMountedAgents(
      effective.mounts.agents ?? [],
      effective.subagents,
      cwd,
      homeDir,
      effective.mounts.packs,
    ).agents.length;
  } catch {
    agentCount = 0;
    enabledGateCount = 0;
  }
  return {
    version: readTeaVersion(),
    cwd,
    homeDir,
    agentCount,
    enabledGateCount,
  };
}

function installStartupHeader(ctx: ExtensionContext, env: NodeJS.ProcessEnv): void {
  if (!isInteractiveTuiMode(ctx)) return;
  const ui = ctx.ui as UiWithHeader;
  if (typeof ui.setHeader !== "function") return;
  const baseSnapshot = collectStartupSnapshot(ctx.cwd, env);

  const staticSnapshot: StartupHeaderSnapshot = { ...baseSnapshot, frameIndex: STATIC_WORDMARK_FRAME };

  ui.setHeader((_tui, theme) => ({
    ...makeCachedLinesComponent((width: number) => renderTeaStartupHeaderLines(staticSnapshot, width, theme)),
    dispose() {},
  }));
}

export function registerStartupHeaderExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  pi.on("session_start", (_event, ctx) => {
    installStartupHeader(ctx, env);
  });
}
