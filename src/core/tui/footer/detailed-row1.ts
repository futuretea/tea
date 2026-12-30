import type { EffectsDisplayMode, EffectsPreset } from "../../config-schema.js";
import { type VirtualRouteFooterInfo, formatVirtualRouteFooterModel } from "../../config/routing/config.js";
import { alignRow } from "../row-layout.js";
import {
  type FooterThemeAdapter,
  measureVisibleWidth,
  truncateAnsiToWidth,
} from "../tui-primitives.js";
import { renderStyledEffortPill, styleDeckHoverText } from "./deck-effects.js";
import type { FooterEffectFrame, FooterHitBox, FooterHoverTarget } from "./effects.js";

export interface DetailedRow1Helpers {
  readonly formatFooterCwd: (cwd: string, homeDir?: string) => string;
  readonly sanitizePlainText: (text: string) => string;
  readonly stylePathSegments: (rawPath: string, theme: FooterThemeAdapter) => string;
  readonly truncatePathPreservingLeaf: (rawPath: string, maxWidth: number) => string;
  readonly maybeHyperlinkCwd: (styledCwd: string, cwd: string, enableHyperlinks?: boolean) => string;
  readonly fitRouteLabel: (route: VirtualRouteFooterInfo, budget: number, theme: FooterThemeAdapter) => string;
  readonly fitModelLabel: (label: string, budget: number, theme: FooterThemeAdapter) => string;
}

export interface DetailedRow1Input {
  readonly width: number;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly gitBranch: string | null;
  readonly sessionName?: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly modelSupportsReasoning?: boolean;
  readonly thinkingLevel?: string;
  readonly virtualRoute?: VirtualRouteFooterInfo;
  readonly availableProviderCount?: number;
  readonly enableHyperlinks?: boolean;
}

export interface DetailedDeckFx {
  readonly mode: EffectsDisplayMode;
  readonly preset: EffectsPreset | undefined;
  readonly hovered: FooterHoverTarget | null;
  readonly frame: FooterEffectFrame;
}

interface Row1RightLayout {
  readonly text: string;
  readonly modelText: string;
  readonly effortText: string;
  readonly sepWidth: number;
}

function fitModelWithEffort(params: {
  readonly fullModel: string;
  readonly modelStyled: string;
  readonly showProvider: boolean;
  readonly effortText: string;
  readonly budget: number;
  readonly theme: FooterThemeAdapter;
  readonly helpers: DetailedRow1Helpers;
}): Row1RightLayout {
  const { fullModel, modelStyled, showProvider, effortText, budget, theme, helpers } = params;
  const sep = theme.fg("border", " │ ");
  const sepW = 3;
  const effortW = measureVisibleWidth(effortText);

  if (measureVisibleWidth(fullModel) + sepW + effortW <= budget) {
    return { text: `${fullModel}${sep}${effortText}`, modelText: fullModel, effortText, sepWidth: sepW };
  }
  if (showProvider && measureVisibleWidth(modelStyled) + sepW + effortW <= budget) {
    return { text: `${modelStyled}${sep}${effortText}`, modelText: modelStyled, effortText, sepWidth: sepW };
  }
  const modelBudget = budget - sepW - effortW;
  if (modelBudget >= 6) {
    const fittedModel = helpers.fitModelLabel(modelStyled, modelBudget, theme);
    if (fittedModel) {
      return { text: `${fittedModel}${sep}${effortText}`, modelText: fittedModel, effortText, sepWidth: sepW };
    }
  }
  const fittedModelOnly = helpers.fitModelLabel(modelStyled, budget, theme);
  return { text: fittedModelOnly, modelText: fittedModelOnly, effortText: "", sepWidth: 0 };
}

function buildRow1Right(
  input: DetailedRow1Input,
  budget: number,
  theme: FooterThemeAdapter,
  fx: DetailedDeckFx,
  helpers: DetailedRow1Helpers,
): Row1RightLayout {
  if (budget <= 0) return { text: "", modelText: "", effortText: "", sepWidth: 0 };

  if (input.virtualRoute) {
    const raw = formatVirtualRouteFooterModel(input.virtualRoute, theme);
    const fitted = measureVisibleWidth(raw) <= budget ? raw : helpers.fitRouteLabel(input.virtualRoute, budget, theme);
    const styled = fx.hovered === "model" ? theme.bold(fitted) : fitted;
    return { text: styled, modelText: styled, effortText: "", sepWidth: 0 };
  }

  const modelId = helpers.sanitizePlainText(input.modelId || "") || "no-model";
  const provider = helpers.sanitizePlainText(input.provider ?? "");
  const showProvider = (input.availableProviderCount ?? 0) > 1 && Boolean(provider);
  const modelHovered = fx.hovered === "model";
  const modelStyled = styleDeckHoverText({
    text: modelId, baseColor: "accent", hovered: modelHovered,
    theme, effectsMode: fx.mode, effectsPreset: fx.preset,
  });
  const fullModel = showProvider ? `${theme.fg(modelHovered ? "muted" : "dim", `${provider}/`)}${modelStyled}` : modelStyled;

  if (!input.modelSupportsReasoning) {
    const fitted = helpers.fitModelLabel(fullModel, budget, theme);
    return { text: fitted, modelText: fitted, effortText: "", sepWidth: 0 };
  }

  const effortText = renderStyledEffortPill({
    level: helpers.sanitizePlainText(input.thinkingLevel || "") || "off",
    theme, hovered: fx.hovered === "effort", effectsMode: fx.mode, effectsPreset: fx.preset, frame: fx.frame,
  });
  return fitModelWithEffort({ fullModel, modelStyled, showProvider, effortText, budget, theme, helpers });
}

function styleClippedCwd(
  cwdRaw: string,
  budget: number,
  input: DetailedRow1Input,
  theme: FooterThemeAdapter,
  helpers: DetailedRow1Helpers,
): string {
  const clipped = helpers.truncatePathPreservingLeaf(cwdRaw, budget);
  return helpers.maybeHyperlinkCwd(helpers.stylePathSegments(clipped, theme), input.cwd, input.enableHyperlinks);
}

function tryInlineStatusLeft(params: {
  readonly cwdRaw: string;
  readonly fullCwd: string;
  readonly branchPart: string;
  readonly sessionPart: string;
  readonly statusPart: string;
  readonly maxLeftWidth: number;
  readonly input: DetailedRow1Input;
  readonly theme: FooterThemeAdapter;
  readonly helpers: DetailedRow1Helpers;
}): string | null {
  const { cwdRaw, fullCwd, branchPart, sessionPart, statusPart, maxLeftWidth, input, theme, helpers } = params;
  if (!statusPart) return null;
  const suffix = `${branchPart}${sessionPart}${statusPart}`;
  if (measureVisibleWidth(`${fullCwd}${suffix}`) <= maxLeftWidth) return `${fullCwd}${suffix}`;
  const cwdBudget = maxLeftWidth - measureVisibleWidth(suffix);
  if (cwdBudget >= 8) return `${styleClippedCwd(cwdRaw, cwdBudget, input, theme, helpers)}${suffix}`;
  return null;
}

function clipRow1BaseLeft(params: {
  readonly cwdRaw: string;
  readonly fullCwd: string;
  readonly branchPart: string;
  readonly sessionName: string;
  readonly sessionPart: string;
  readonly maxLeftWidth: number;
  readonly input: DetailedRow1Input;
  readonly theme: FooterThemeAdapter;
  readonly helpers: DetailedRow1Helpers;
}): string {
  const { cwdRaw, fullCwd, branchPart, sessionName, sessionPart, maxLeftWidth, input, theme, helpers } = params;
  const suffix = `${branchPart}${sessionPart}`;
  if (measureVisibleWidth(`${fullCwd}${suffix}`) <= maxLeftWidth) return `${fullCwd}${suffix}`;

  const cwdBudget = maxLeftWidth - measureVisibleWidth(suffix);
  if (cwdBudget >= 5) return `${styleClippedCwd(cwdRaw, cwdBudget, input, theme, helpers)}${suffix}`;

  if (sessionPart && measureVisibleWidth(`${fullCwd}${sessionPart}`) <= maxLeftWidth) {
    return `${fullCwd}${sessionPart}`;
  }
  if (!sessionPart) {
    const branchCwdBudget = maxLeftWidth - measureVisibleWidth(branchPart);
    if (branchCwdBudget >= 6) return `${styleClippedCwd(cwdRaw, branchCwdBudget, input, theme, helpers)}${branchPart}`;
    return truncateAnsiToWidth(`${fullCwd}${branchPart}`, maxLeftWidth);
  }
  if (measureVisibleWidth(sessionName) <= maxLeftWidth) {
    const prefixBudget = maxLeftWidth - measureVisibleWidth(sessionPart);
    if (prefixBudget >= 3) return `${truncateAnsiToWidth(`${fullCwd}${branchPart}`, prefixBudget)}${sessionPart}`;
    return theme.fg("muted", truncateAnsiToWidth(sessionName, maxLeftWidth));
  }
  return truncateAnsiToWidth(`${fullCwd}${branchPart}`, maxLeftWidth);
}

function buildRow1Left(
  input: DetailedRow1Input,
  maxLeftWidth: number,
  statusText: string,
  theme: FooterThemeAdapter,
  helpers: DetailedRow1Helpers,
): { readonly left: string; readonly statusInlined: boolean } {
  if (maxLeftWidth <= 0) return { left: "", statusInlined: false };
  const branch = input.gitBranch ? helpers.sanitizePlainText(input.gitBranch) : "";
  const sessionName = input.sessionName ? helpers.sanitizePlainText(input.sessionName) : "";
  const divider = theme.fg("border", " │ ");
  const branchPart = branch ? `${divider}${theme.fg("accent", branch)}` : "";
  const sessionPart = sessionName ? `${branch ? theme.fg("dim", " · ") : divider}${theme.fg("muted", sessionName)}` : "";
  const statusPart = statusText ? `${divider}${statusText}` : "";
  const cwdRaw = helpers.sanitizePlainText(helpers.formatFooterCwd(input.cwd, input.homeDir));
  const fullCwd = helpers.maybeHyperlinkCwd(helpers.stylePathSegments(cwdRaw, theme), input.cwd, input.enableHyperlinks);

  const inlined = tryInlineStatusLeft({
    cwdRaw, fullCwd, branchPart, sessionPart, statusPart, maxLeftWidth, input, theme, helpers,
  });
  if (inlined !== null) return { left: inlined, statusInlined: true };
  return {
    left: clipRow1BaseLeft({ cwdRaw, fullCwd, branchPart, sessionName, sessionPart, maxLeftWidth, input, theme, helpers }),
    statusInlined: false,
  };
}

function appendRow1HitBoxes(
  right: Row1RightLayout,
  leftW: number,
  padX: number,
  innerWidth: number,
  hitBoxes: FooterHitBox[],
): void {
  const rightW = measureVisibleWidth(right.text);
  const rendered = rightW > 0 && (leftW === 0 || leftW + 2 + rightW <= innerWidth || rightW + 2 < innerWidth);
  if (!rendered) return;
  const rightEdge = padX + innerWidth;
  const effortW = measureVisibleWidth(right.effortText);
  if (effortW > 0) {
    const effortStart = Math.max(padX, rightEdge - effortW);
    hitBoxes.push({ row: 0, startX: effortStart, endX: rightEdge, value: "effort" });
    const modelW = measureVisibleWidth(right.modelText);
    if (modelW > 0) {
      const modelEnd = Math.max(padX, effortStart - right.sepWidth);
      const modelStart = Math.max(padX, modelEnd - modelW);
      if (modelEnd > modelStart) hitBoxes.push({ row: 0, startX: modelStart, endX: modelEnd, value: "model" });
    }
    return;
  }
  const modelStart = Math.max(padX, rightEdge - rightW);
  hitBoxes.push({ row: 0, startX: modelStart, endX: rightEdge, value: "model" });
}

export function renderDetailedRow1(params: {
  readonly input: DetailedRow1Input;
  readonly innerWidth: number;
  readonly padX: number;
  readonly statusText: string;
  readonly theme: FooterThemeAdapter;
  readonly fx: DetailedDeckFx;
  readonly helpers: DetailedRow1Helpers;
  readonly hitBoxes: FooterHitBox[];
}): { readonly line: string; readonly statusInlined: boolean } {
  const { input, innerWidth, padX, statusText, theme, fx, helpers, hitBoxes } = params;
  const maxRightBudget = input.width < 48 ? innerWidth : Math.max(24, Math.floor(innerWidth * 0.65));
  const right = buildRow1Right(input, maxRightBudget, theme, fx, helpers);
  const rightW = measureVisibleWidth(right.text);
  const leftBudget = rightW > 0 ? Math.max(0, innerWidth - rightW - 2) : innerWidth;
  const { left, statusInlined } = buildRow1Left(input, leftBudget, statusText, theme, helpers);
  appendRow1HitBoxes(right, measureVisibleWidth(left), padX, innerWidth, hitBoxes);
  const aligned = alignRow(left, right.text, innerWidth);
  return { line: padX > 0 ? ` ${aligned} ` : aligned, statusInlined };
}
