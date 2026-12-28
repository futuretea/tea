import { matchesKey } from "@earendil-works/pi-tui";
import { renderPanelBottomRule, renderPanelDivider } from "../../core/tui/action-hint.js";
import { type FooterThemeAdapter, measureVisibleWidth, truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import {
  WORKFLOW_PANEL_FLASH_DURATION_MS,
  type WorkflowCompletionEffect,
  type WorkflowEffectFrame,
  detectWorkflowCompletionEffect,
  evaluateWorkflowEffectFrame,
  formatWorkflowEffectCacheKey,
  getWorkflowEffectNextDelayMs,
  shouldClearExistingWorkflowEffect,
} from "../../core/workflow/effects.js";
import type { WorkflowCatalogRow } from "../../core/workflow/panel-render.js";
import type { WorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";

export type WorkflowPanelAction =
  | { readonly kind: "close" }
  | { readonly kind: "run"; readonly name: string }
  | { readonly kind: "new" }
  | { readonly kind: "save" }
  | { readonly kind: "attach"; readonly runPath: string }
  | { readonly kind: "answer" }
  | { readonly kind: "amend" }
  | { readonly kind: "resume"; readonly runPath?: string }
  | { readonly kind: "stop" }
  | { readonly kind: "detach" };

function workflowSnapshotFingerprint(snap: WorkflowRunSnapshot | null): string {
  if (!snap) return "none";
  return `${snap.runPath}:${snap.revision}:${snap.status}:${snap.updatedAt}:${snap.pendingDecisions.length}`;
}

export function workflowLiveStateFingerprint(
  activeRun: WorkflowRunSnapshot | null,
  discoveredRuns: readonly WorkflowRunSnapshot[],
): string {
  return `${workflowSnapshotFingerprint(activeRun)}|${discoveredRuns.map(workflowSnapshotFingerprint).join(",")}`;
}

export function resolveWorkflowDialogLayout(rawRows: unknown): {
  readonly dialogHeight: number;
  readonly compactChrome: boolean;
  readonly bodyHeight: number;
} {
  const rows = typeof rawRows === "number" && Number.isFinite(rawRows) && rawRows > 0 ? Math.floor(rawRows) : 30;
  const reservedOuter = rows >= 14 ? 4 : rows >= 10 ? 3 : rows >= 6 ? 2 : 1;
  const maxPanelRows = Math.max(1, rows - reservedOuter);
  const dialogHeight = Math.min(Math.max(17, Math.floor(rows * 0.72)), 24, maxPanelRows);
  const compactChrome = dialogHeight < 10;
  const bodyHeight = compactChrome ? Math.max(0, dialogHeight - 3) : Math.max(4, dialogHeight - 6);
  return { dialogHeight, compactChrome, bodyHeight };
}

export function clampWorkflowPanelRow(content: string, innerWidth: number): string {
  const clipped = truncateAnsiToWidth(content, innerWidth);
  const pad = " ".repeat(Math.max(0, innerWidth - measureVisibleWidth(clipped)));
  return `${clipped}${pad}`;
}

export function assembleWorkflowPanelFrame(params: {
  readonly dialogHeight: number;
  readonly compactChrome: boolean;
  readonly innerWidth: number;
  readonly header: string;
  readonly body: readonly string[];
  readonly footer: string;
  readonly theme: FooterThemeAdapter;
}): string[] {
  const { dialogHeight, compactChrome, innerWidth, header, body, footer, theme } = params;
  if (dialogHeight <= 1) return [footer];
  const topDivider = renderPanelDivider("Workflows", innerWidth, theme);
  if (dialogHeight === 2) return [topDivider, footer];
  if (compactChrome) return [topDivider, header, ...body, footer];
  return [topDivider, header, "", ...body, "", footer, renderPanelBottomRule(innerWidth, theme)];
}

export function resolveRunTabAction(data: string, run: WorkflowRunSnapshot): WorkflowPanelAction | null {
  const isEnter = matchesKey(data, "enter");
  if ((data === "a" || isEnter) && run.pendingDecisions.length > 0) return { kind: "answer" };
  if (data === "r" && run.status === "active") return { kind: "resume", runPath: run.runPath };
  if (data === "m" && run.status === "active") return { kind: "amend" };
  if (data === "x" && (run.status === "active" || run.status === "blocked")) return { kind: "stop" };
  if (data === "d") return { kind: "detach" };
  return null;
}

export function resolveCatalogShortcutAction(data: string, row: WorkflowCatalogRow | undefined): WorkflowPanelAction | null {
  if (data === "n") return { kind: "new" };
  if (data === "s") return { kind: "save" };
  if (!matchesKey(data, "enter") || !row) return null;
  return row.kind === "workflow" ? { kind: "run", name: row.entry.name } : { kind: "attach", runPath: row.run.runPath };
}

export class WorkflowPanelFlashController {
  private activeEffect: WorkflowCompletionEffect | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly now: () => number,
    private readonly onTick: () => void,
  ) {}

  observeTransition(prev: WorkflowRunSnapshot | null, next: WorkflowRunSnapshot | null, enabled: boolean): void {
    if (this.disposed) return;
    if (!enabled) {
      this.clear(false);
      return;
    }
    const effect = detectWorkflowCompletionEffect(prev, next, this.now());
    if (effect) {
      this.activeEffect = effect;
      this.scheduleTick();
      return;
    }
    if (this.activeEffect && shouldClearExistingWorkflowEffect(this.activeEffect, next)) {
      this.clear(false);
    }
  }

  getFrame(): WorkflowEffectFrame | null {
    return evaluateWorkflowEffectFrame(this.activeEffect, this.now(), WORKFLOW_PANEL_FLASH_DURATION_MS);
  }

  getCacheKey(): string {
    return formatWorkflowEffectCacheKey(this.activeEffect, this.now(), WORKFLOW_PANEL_FLASH_DURATION_MS);
  }

  clear(requestRender = true): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.activeEffect = null;
    if (requestRender && !this.disposed) this.onTick();
  }

  dispose(): void {
    this.disposed = true;
    this.clear(false);
  }

  private scheduleTick(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.disposed || !this.activeEffect) return;
    const delay = getWorkflowEffectNextDelayMs(this.activeEffect, this.now(), WORKFLOW_PANEL_FLASH_DURATION_MS);
    if (delay === null) {
      this.activeEffect = null;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      if (getWorkflowEffectNextDelayMs(this.activeEffect, this.now(), WORKFLOW_PANEL_FLASH_DURATION_MS) === null) {
        this.activeEffect = null;
      }
      this.onTick();
      if (this.activeEffect) this.scheduleTick();
    }, delay);
    this.timer.unref?.();
  }
}
