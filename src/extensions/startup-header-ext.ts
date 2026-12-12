import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveMountedAgents } from "../core/agent-cards.js";
import { resolveEffectiveConfig, resolveTeaHome } from "../core/config-layers.js";
import { type FooterThemeAdapter, truncateAnsiToWidth } from "../core/tui-footer.js";

const STEAM_FRAMES = ["  ~     ", " ~  ~   ", "  ~  ~  ", " ~  ~   ", "  ~ ~   ", "  ~  ~  "] as const;
const STEAM_FRAME_MS = 400;
const ART_MIN_WIDTH = 56;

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
  } catch {
    return "0.2.0";
  }
  return "0.2.0";
}

function shortenCwd(cwd: string, homeDir: string | undefined): string {
  if (homeDir && cwd.startsWith(homeDir)) {
    return cwd === homeDir ? "~" : `~${cwd.slice(homeDir.length)}`;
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

export function renderTeaStartupHeaderLines(
  snapshot: StartupHeaderSnapshot,
  width: number,
  theme: FooterThemeAdapter,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const frame = STEAM_FRAMES[Math.min(Math.max(0, snapshot.frameIndex), STEAM_FRAMES.length - 1)] ?? STEAM_FRAMES[0];
  const warming = snapshot.frameIndex === 0;
  const brand = `${theme.bold(theme.fg(warming ? "dim" : "accent", "tea"))} ${theme.fg("dim", `v${snapshot.version}`)}`;
  const workspaceLine = formatWorkspaceSummary(snapshot, theme);
  const commandsLine = theme.fg("muted", "/effort  /tools  /subagent  /readonly  /plan");
  const keysLine = theme.fg("dim", "Ctrl+O expand  Ctrl+T thinking  Shift+Tab effort");

  if (safeWidth < ART_MIN_WIDTH) {
    return [
      truncateAnsiToWidth(`${brand}  ${workspaceLine}`, safeWidth),
      truncateAnsiToWidth(commandsLine, safeWidth),
      truncateAnsiToWidth(keysLine, safeWidth),
    ];
  }

  const steamColor = snapshot.frameIndex % 2 === 1 ? "accent" : "dim";
  const cupColor = warming ? "dim" : "borderMuted";
  const teaFill = theme.fg(warming ? "dim" : "success", "░░");
  const art = [
    ` ${theme.fg(steamColor, frame)} `,
    ` ${theme.fg(cupColor, "╭────╮┐")}  `,
    ` ${theme.fg(cupColor, "│")} ${teaFill} ${theme.fg(cupColor, "│┘")}  `,
    ` ${theme.fg(cupColor, "╰────╯")}   `,
  ];

  return [
    truncateAnsiToWidth(`${art[0]}${brand}`, safeWidth),
    truncateAnsiToWidth(`${art[1]}${workspaceLine}`, safeWidth),
    truncateAnsiToWidth(`${art[2]}${commandsLine}`, safeWidth),
    truncateAnsiToWidth(`${art[3]}${keysLine}`, safeWidth),
  ];
}

function collectStartupSnapshot(cwd: string, env: NodeJS.ProcessEnv): Omit<StartupHeaderSnapshot, "frameIndex"> {
  let agentCount = 0;
  let enabledGateCount = 0;
  try {
    const teaHome = resolveTeaHome(env);
    const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
    enabledGateCount = effective.gates.filter((g) => g.enabled).length;
    agentCount = resolveMountedAgents(effective.mounts.agents ?? [], effective.subagents, cwd).agents.length;
  } catch {
    agentCount = 0;
    enabledGateCount = 0;
  }
  return {
    version: readTeaVersion(),
    cwd,
    homeDir: env.HOME || env.USERPROFILE || homedir(),
    agentCount,
    enabledGateCount,
  };
}

function installStartupHeader(ctx: ExtensionContext, env: NodeJS.ProcessEnv): void {
  if (!ctx.hasUI) return;
  const ui = ctx.ui as UiWithHeader;
  if (typeof ui.setHeader !== "function") return;
  const baseSnapshot = collectStartupSnapshot(ctx.cwd, env);

  ui.setHeader((tui, theme) => {
    let frameIndex = 0;
    let timer: ReturnType<typeof setInterval> | null = setInterval(() => {
      if (frameIndex >= STEAM_FRAMES.length - 1) {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        return;
      }
      frameIndex += 1;
      tui.requestRender();
      if (frameIndex >= STEAM_FRAMES.length - 1 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }, STEAM_FRAME_MS);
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
