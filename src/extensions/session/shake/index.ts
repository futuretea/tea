import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { ShakeCacheImpact, ShakeMode, ShakePlan } from "../../../core/guard/shake/types.js";
import {
  executeSessionShake,
  executeSessionShakeUndo,
  previewSessionShake,
} from "./executor.js";

const SHAKE_SUBCOMMANDS: readonly { readonly value: string; readonly description: string }[] = [
  { value: "preview", description: "Dry-run shake plan with cache break-even analysis" },
  { value: "auto", description: "Run progressive surgical shake (default)" },
  { value: "dead", description: "Drop only dead weight (superseded reads, resolved errors, redundant listings)" },
  { value: "tools", description: "Compact/elide older tool outputs and collapse bloated tool calls" },
  { value: "thinking", description: "Drop older thinking blocks without touching text or tools" },
  { value: "images", description: "Replace older inline images with placeholders" },
  { value: "undo", description: "Losslessly undo the last /shake on this branch" },
  { value: "status", description: "Show active shake deltas and prompt-cache warmth" },
  { value: "help", description: "Show /shake usage and modes" },
];

const SHAKE_HELP = [
  "Usage: /shake [preview|auto|dead|tools|thinking|images|undo|status|help]",
  "  /shake            Run progressive surgical context shake (zero LLM calls)",
  "  /shake preview    Dry-run what would be shaken + warm/cold cache impact",
  "  /shake dead       Drop superseded reads, resolved errors, redundant listings only",
  "  /shake tools      Compact/elide older tool results & collapse bloated tool calls",
  "  /shake thinking   Strip older thinking blocks",
  "  /shake images     Replace older inline images with placeholders",
  "  /shake undo       Losslessly restore the last shake on this branch",
  "  /shake status     Show active shake deltas & cache state",
  "Tip: Use /context shake to interactively pick regions in the Context Viewer.",
].join("\n");

function formatTok(tokens: number): string {
  return tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}k` : String(tokens);
}

function summarizeCategories(plan: ShakePlan): string {
  const parts: string[] = [];
  if (plan.deadWeightDropped > 0) parts.push(`${plan.deadWeightDropped} dead`);
  if (plan.toolResultsCompacted > 0) parts.push(`${plan.toolResultsCompacted} compacted`);
  if (plan.toolResultsElided > 0) parts.push(`${plan.toolResultsElided} elided`);
  if (plan.exchangesCollapsed > 0) parts.push(`${plan.exchangesCollapsed} collapsed`);
  if (plan.blocksCompacted + plan.blocksElided > 0) {
    parts.push(`${plan.blocksCompacted + plan.blocksElided} blocks`);
  }
  if (plan.proseCompacted + plan.proseElided > 0) {
    parts.push(`${plan.proseCompacted + plan.proseElided} prose`);
  }
  if (plan.thinkingTurnsDropped > 0) parts.push(`${plan.thinkingTurnsDropped} thinking`);
  if (plan.imagesDropped > 0) parts.push(`${plan.imagesDropped} images`);
  return parts.join(", ") || "none";
}

function formatCacheLine(impact: ShakeCacheImpact): string {
  if (impact.recommendation === "noop") return "Cache: no change";
  if (!impact.prefixWarm) {
    return `Cache: COLD (${impact.warmReason}) — shakes for free`;
  }
  const verdict = impact.recommendation === "worthwhile" ? "worthwhile" : "cache-expensive";
  return `Cache: WARM (${impact.warmReason}) — invalidates ~${formatTok(impact.invalidatedPrefixTokens)} tok, break-even ~${impact.breakEvenTurns} turn(s) [${verdict}]`;
}

function formatPreviewReport(plan: ShakePlan, impact: ShakeCacheImpact, activeCount: number): string {
  if (plan.items.length === 0) {
    return `Shake preview (${plan.mode}): nothing eligible to shake (~${formatTok(plan.tokensBefore)} tok, ${plan.protectedCount} protected, ${activeCount} active delta(s)).`;
  }
  const pct = Math.round((plan.tokensFreed / Math.max(1, plan.tokensBefore)) * 100);
  const lines: string[] = [
    `Shake preview (${plan.mode}): ~${formatTok(plan.tokensBefore)} → ~${formatTok(plan.tokensAfter)} tok (saves ~${formatTok(plan.tokensFreed)}, -${pct}%)`,
    `Breakdown: ${summarizeCategories(plan)} (${plan.protectedCount} protected)`,
    formatCacheLine(impact),
  ];
  const top = [...plan.items].sort((a, b) => b.savedTokens - a.savedTokens).slice(0, 5);
  if (top.length > 0) {
    lines.push("Top targets:");
    for (const item of top) {
      const tag = item.region.deadWeightReason ? `dead:${item.region.deadWeightReason}` : item.level;
      lines.push(`  - [${tag}] ${sanitizeTerminalInlineText(item.region.label)} (-~${formatTok(item.savedTokens)} tok)`);
    }
  }
  lines.push("Run /shake to apply, /shake dead for zero-loss cleanup, or /context shake for visual selection.");
  return lines.join("\n");
}

function formatApplyReport(plan: ShakePlan, impact: ShakeCacheImpact, archivePath?: string): string {
  const pct = Math.round((plan.tokensFreed / Math.max(1, plan.tokensBefore)) * 100);
  const lines: string[] = [
    `Shaken (${plan.mode}): ~${formatTok(plan.tokensBefore)} → ~${formatTok(plan.tokensAfter)} tok (freed ~${formatTok(plan.tokensFreed)}, -${pct}%)`,
    `Applied: ${summarizeCategories(plan)}`,
    formatCacheLine(impact),
  ];
  if (archivePath) {
    lines.push(`Recovery archive: ${sanitizeTerminalInlineText(archivePath)}`);
  }
  lines.push("Run /shake undo to restore losslessly.");
  return lines.join("\n");
}

function parseModeToken(token: string): ShakeMode | undefined {
  if (token === "auto" || token === "dead" || token === "tools" || token === "thinking" || token === "images") {
    return token;
  }
  return undefined;
}

function handleShakeStatus(ctx: ExtensionContext, env: NodeJS.ProcessEnv): void {
  const preview = previewSessionShake(ctx, env, { mode: "auto" });
  const totalFreed = preview.activeDeltas.reduce((sum, d) => sum + d.tokensFreed, 0);
  const lines = [
    `Shake status: ${preview.activeDeltas.length} active delta(s) on this branch (cumulative ~${formatTok(totalFreed)} tok freed)`,
    `Current projected context: ~${formatTok(preview.plan.tokensBefore)} tok (${preview.plan.candidates.length} shakeable candidates, ${preview.plan.protectedCount} protected)`,
    formatCacheLine(preview.cacheImpact),
  ];
  if (preview.activeDeltas.length > 0) {
    const latest = preview.activeDeltas.at(-1)!;
    lines.push(
      `Latest delta: ${sanitizeTerminalInlineText(latest.deltaId)} (${latest.mode}/${latest.reason}, -~${formatTok(latest.tokensFreed)} tok) — /shake undo to revert`,
    );
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

function handleShakeCommand(pi: ExtensionAPI, env: NodeJS.ProcessEnv, args: string, ctx: ExtensionContext): void {
  const tokens = args.trim().split(/\s+/).filter(Boolean).map((t) => t.toLowerCase());
  const first = tokens[0] ?? "auto";

  if (first === "help" || first === "-h" || first === "--help") {
    ctx.ui.notify(SHAKE_HELP, "info");
    return;
  }
  if (first === "status") {
    handleShakeStatus(ctx, env);
    return;
  }
  if (first === "undo") {
    const undone = executeSessionShakeUndo(pi, ctx);
    if (!undone.undone || !undone.target) {
      ctx.ui.notify("No active /shake deltas to undo on this branch.", "info");
      return;
    }
    ctx.ui.notify(
      `Undid shake ${sanitizeTerminalInlineText(undone.target.deltaId)} (${undone.target.mode}, restored ~${formatTok(undone.target.tokensFreed)} tok; ${undone.remainingCount} active delta(s) left).`,
      "info",
    );
    return;
  }
  if (first === "preview") {
    const mode = parseModeToken(tokens[1] ?? "auto");
    if (!mode) {
      ctx.ui.notify(`Unknown shake preview mode "${sanitizeTerminalInlineText(tokens[1] ?? "")}".\n${SHAKE_HELP}`, "warning");
      return;
    }
    const preview = previewSessionShake(ctx, env, { mode });
    ctx.ui.notify(formatPreviewReport(preview.plan, preview.cacheImpact, preview.activeDeltas.length), "info");
    return;
  }

  const mode = parseModeToken(first);
  if (!mode) {
    ctx.ui.notify(`Unknown /shake argument "${sanitizeTerminalInlineText(first)}".\n${SHAKE_HELP}`, "warning");
    return;
  }
  const result = executeSessionShake(pi, ctx, env, { mode, reason: "manual" });
  if (!result.applied) {
    ctx.ui.notify(
      `Nothing eligible to shake in "${mode}" mode (~${formatTok(result.plan.tokensBefore)} tok, ${result.plan.protectedCount} protected).`,
      "info",
    );
    return;
  }
  ctx.ui.notify(formatApplyReport(result.plan, result.cacheImpact, result.archivePath), "info");
}

function getShakeCompletions(prefix: string): AutocompleteItem[] | null {
  const lower = prefix.trim().toLowerCase();
  const items = SHAKE_SUBCOMMANDS
    .filter((cmd) => !lower || cmd.value.startsWith(lower))
    .map((cmd) => ({ value: cmd.value, label: cmd.value, description: cmd.description }));
  return items.length > 0 ? items : null;
}

/**
 * Registers the top-level `/shake` command for surgical zero-LLM context reduction,
 * dry-run previews, cache break-even visibility, and lossless branch-scoped undo.
 */
export function registerShakeExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  pi.registerCommand("shake", {
    description: "Surgically compact/drop stale context (zero LLM calls, reversible via /shake undo)",
    getArgumentCompletions: getShakeCompletions,
    handler: async (args, ctx) => {
      handleShakeCommand(pi, env, args, ctx);
    },
  });
}
