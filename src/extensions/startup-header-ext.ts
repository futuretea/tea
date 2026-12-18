import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isInteractiveTuiMode } from "./session/branch-state.js";
import { resolveMountedAgents } from "../core/agent-cards.js";
import { resolveEffectiveConfig, resolveTeaHome } from "../core/config-layers.js";
import { type FooterThemeAdapter, type FooterThemeColor, truncateAnsiToWidth } from "../core/tui-footer.js";

const LETTER_TOP = ["▀█▀", "█▀▀", "▄▀█"] as const;
const LETTER_BOT = [" █ ", "██▄", "█▀█"] as const;
const SWEEP_FRAME_COUNT = 6;
const SWEEP_FRAME_MS = 110;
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
  const parts: string[] = [theme.fg("text", shortenCwd(snapshot.cwd, snapshot.homeDir))];
  if (snapshot.agentCount > 0) {
    parts.push(theme.fg("dim", `${snapshot.agentCount} ${snapshot.agentCount === 1 ? "agent" : "agents"}`));
  }
  if (snapshot.enabledGateCount > 0) {
    parts.push(theme.fg("dim", `${snapshot.enabledGateCount} ${snapshot.enabledGateCount === 1 ? "gate" : "gates"}`));
  }
  return parts.join("  ");
}

function styleWordmarkLetter(glyph: string, letterIdx: number, frameIndex: number, theme: FooterThemeAdapter): string {
  if (frameIndex >= SWEEP_FRAME_COUNT - 1) {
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
  const versionTag = theme.fg("dim", `v${snapshot.version}`);
  const workspaceLine = formatWorkspaceSummary(snapshot, theme);
  const commandsLine = theme.fg("muted", "/effort  /tools  /subagent  /btw  /readonly  /gate  /plan  /goal");

  if (safeWidth < WORDMARK_MIN_WIDTH) {
    const compactBrand = `${theme.bold(theme.fg("accent", "tea"))} ${versionTag}`;
    return [
      truncateAnsiToWidth(` ${compactBrand}  ${workspaceLine}`, safeWidth),
      truncateAnsiToWidth(` ${commandsLine}`, safeWidth),
    ];
  }

  const topWordmark = renderWordmarkRow(LETTER_TOP, snapshot.frameIndex, theme);
  const botWordmark = renderWordmarkRow(LETTER_BOT, snapshot.frameIndex, theme);
  const padCol = " ".repeat(15);

  return [
    truncateAnsiToWidth(`${topWordmark}${versionTag}`, safeWidth),
    truncateAnsiToWidth(`${botWordmark}${workspaceLine}`, safeWidth),
    truncateAnsiToWidth(`${padCol}${commandsLine}`, safeWidth),
  ];
}

function collectStartupSnapshot(cwd: string, env: NodeJS.ProcessEnv): Omit<StartupHeaderSnapshot, "frameIndex"> {
  const homeDir = env.HOME || env.USERPROFILE || homedir();
  let agentCount = 0;
  let enabledGateCount = 0;
  try {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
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

  ui.setHeader((tui, theme) => {
    let frameIndex = 0;
    let timer: ReturnType<typeof setInterval> | null = setInterval(() => {
      if (frameIndex >= SWEEP_FRAME_COUNT - 1) {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        return;
      }
      frameIndex += 1;
      tui.requestRender();
      if (frameIndex >= SWEEP_FRAME_COUNT - 1 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }, SWEEP_FRAME_MS);
    timer.unref?.();

    return {
      invalidate() {},
      dispose() {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      },
      render(width: number): string[] {
        return renderTeaStartupHeaderLines({ ...baseSnapshot, frameIndex }, width, theme);
      },
    };
  });
}

export function registerStartupHeaderExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  pi.on("session_start", (_event, ctx) => {
    installStartupHeader(ctx, env);
  });
}
