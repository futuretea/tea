import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../tui-footer.js";
import {
  type ActionHintItem,
  renderFittedActionHints,
  renderPanelBottomRule,
  renderPanelDivider,
  resolveAdaptivePanelViewport,
} from "../action-hint.js";
import type { SnakeDirection, SnakeGameEngine, SnakeStatus } from "./engine.js";

export interface SnakePanelRenderOptions {
  readonly terminalRows?: number;
}

const HEAD_GLYPHS: Readonly<Record<SnakeDirection, string>> = {
  up: "▲ ",
  down: "▼ ",
  left: "◀ ",
  right: "▶ ",
};

const SNAKE_HINTS: readonly ActionHintItem[] = [
  { key: "↑↓←→/WASD", compactKey: "WASD", label: "move", priority: "primary" },
  { key: "Space", label: "pause", priority: "primary" },
  { key: "r", label: "restart", priority: "secondary" },
  { key: "Esc", label: "quit", priority: "primary" },
];

export function computeSnakeBoardSize(width: number, terminalRows?: number): { readonly boardW: number; readonly boardH: number } {
  const safeWidth = Math.max(20, Math.floor(width));
  const maxColsByWidth = Math.floor((safeWidth - 8) / 2);
  const boardW = Math.max(10, Math.min(26, maxColsByWidth));
  const bodyBudget = resolveAdaptivePanelViewport({
    terminalRows,
    chromeRows: 8,
    ratio: 0.55,
    minRows: 6,
    maxRows: 16,
    defaultRows: 12,
  });
  const boardH = Math.max(6, Math.min(14, bodyBudget));
  return { boardW, boardH };
}

function formatStatusBadge(status: SnakeStatus, theme: FooterThemeAdapter): string {
  switch (status) {
    case "ready":
      return theme.fg("accent", "READY · press arrow/WASD or Space");
    case "running":
      return theme.fg("success", "PLAYING");
    case "paused":
      return theme.fg("warning", "PAUSED");
    case "gameover":
      return theme.fg("error", "GAME OVER · press r to restart");
    case "won":
      return theme.fg("success", "BOARD CLEARED · press r to replay");
  }
}

function overlayCenterBanner(innerWidth: number, label: string, color: "warning" | "error" | "success" | "accent", theme: FooterThemeAdapter): string {
  const padded = ` ${label} `;
  const visW = measureVisibleWidth(padded);
  if (visW >= innerWidth) return truncateAnsiToWidth(theme.bold(theme.fg(color, padded)), innerWidth, "");
  const leftPad = Math.floor((innerWidth - visW) / 2);
  const rightPad = innerWidth - visW - leftPad;
  return `${" ".repeat(leftPad)}${theme.bold(theme.fg(color, padded))}${" ".repeat(rightPad)}`;
}

interface BoardBanner {
  readonly text: string;
  readonly color: "warning" | "error" | "success";
}

function resolveBoardBanner(status: SnakeStatus, score: number): BoardBanner | null {
  if (status === "paused") return { text: "PAUSED · Space to resume", color: "warning" };
  if (status === "gameover") return { text: `GAME OVER · Score ${score}`, color: "error" };
  if (status === "won") return { text: `YOU WIN · Score ${score}`, color: "success" };
  return null;
}

function renderBoardRow(params: {
  readonly y: number;
  readonly engine: SnakeGameEngine;
  readonly bodySet: ReadonlySet<string>;
  readonly theme: FooterThemeAdapter;
}): string {
  const { y, engine, bodySet, theme } = params;
  const head = engine.getBody()[0];
  const food = engine.getFood();
  const headGlyph = HEAD_GLYPHS[engine.getDirection()];
  let inner = "";
  for (let x = 0; x < engine.width; x += 1) {
    if (head && head.x === x && head.y === y) {
      inner += theme.bold(theme.fg("success", headGlyph));
    } else if (bodySet.has(`${x},${y}`)) {
      inner += theme.fg("accent", "▪ ");
    } else if (food && food.x === x && food.y === y) {
      inner += theme.bold(theme.fg("warning", "◆ "));
    } else {
      inner += theme.fg("borderMuted", "· ");
    }
  }
  return inner;
}

export function renderSnakePanel(
  engine: SnakeGameEngine,
  width: number,
  theme: FooterThemeAdapter,
  _options: SnakePanelRenderOptions = {},
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const lines: string[] = [];
  const status = engine.getStatus();
  const title = `Snake · Score ${engine.getScore()} · Best ${engine.getBestScore()}`;

  lines.push(renderPanelDivider(title, safeWidth, theme, status === "gameover" ? "warning" : "accent"));
  lines.push("");

  const meta = `  ${formatStatusBadge(status, theme)}  ${theme.fg("dim", `spd ${engine.getSpeedLevel()}x`)}`;
  lines.push(truncateAnsiToWidth(meta, safeWidth, ""));

  const body = engine.getBody();
  const bodySet = new Set<string>();
  for (let i = 1; i < body.length; i += 1) {
    bodySet.add(`${body[i]!.x},${body[i]!.y}`);
  }

  const innerCharW = engine.width * 2;
  const borderColor = status === "gameover" ? "error" : status === "paused" ? "warning" : "border";
  lines.push(truncateAnsiToWidth(`  ${theme.fg(borderColor, `╭${"─".repeat(innerCharW)}╮`)}`, safeWidth, ""));

  const midRow = Math.floor(engine.height / 2);
  const banner = resolveBoardBanner(status, engine.getScore());

  for (let y = 0; y < engine.height; y += 1) {
    const inner =
      banner && y === midRow
        ? overlayCenterBanner(innerCharW, banner.text, banner.color, theme)
        : renderBoardRow({ y, engine, bodySet, theme });
    const row = `  ${theme.fg(borderColor, "│")}${inner}${theme.fg(borderColor, "│")}`;
    lines.push(truncateAnsiToWidth(row, safeWidth, ""));
  }

  lines.push(truncateAnsiToWidth(`  ${theme.fg(borderColor, `╰${"─".repeat(innerCharW)}╯`)}`, safeWidth, ""));
  lines.push("");
  lines.push(renderFittedActionHints(SNAKE_HINTS, safeWidth, theme));
  lines.push(renderPanelBottomRule(safeWidth, theme));
  return lines;
}
