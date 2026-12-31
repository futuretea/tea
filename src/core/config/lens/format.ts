import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type {
  LensCheckData,
  LensDiagnosticItem,
  LensRenameData,
  LensResponseEnvelope,
} from "./client.js";

const MAX_POST_EDIT_ITEMS = 8;
const MAX_LINE_CHARS = 240;

function safeInline(raw: string): string {
  // Always redact secrets BEFORE truncating/slicing.
  const redacted = redactHighConfidenceSecrets(raw).text;
  const clean = sanitizeTerminalInlineText(redacted);
  return clean.length > MAX_LINE_CHARS ? `${clean.slice(0, MAX_LINE_CHARS - 1)}…` : clean;
}

function formatDiagItem(item: LensDiagnosticItem): string {
  const sym = item.symbol ? ` [${safeInline(item.symbol)}]` : "";
  const code = item.code ? ` (${safeInline(item.code)})` : "";
  return `- ${item.severity} ${safeInline(item.file)}:${item.line}:${item.col}${sym}${code}: ${safeInline(item.message)}`;
}

/**
 * Formats a concise post-edit delta diagnostic block, or returns `null` when
 * no new diagnostics were introduced (zero-noise guarantee).
 */
export function formatPostEditDeltaBlock(env: LensResponseEnvelope<LensCheckData>): string | null {
  const data = env.data;
  if (!data || data.deferred || data.introduced.length === 0) return null;
  const lines: string[] = [
    `<tea-lens-diagnostics confidence="${env.confidence}" backend="${safeInline(env.backend ?? "lsp")}" introduced="${data.introduced.length}" remaining="${data.remaining_total}">`,
  ];
  const shown = data.introduced.slice(0, MAX_POST_EDIT_ITEMS);
  for (const item of shown) {
    lines.push(formatDiagItem(item));
  }
  if (data.introduced.length > shown.length) {
    lines.push(`- (+${data.introduced.length - shown.length} more introduced diagnostic(s))`);
  }
  lines.push("</tea-lens-diagnostics>");
  return lines.join("\n");
}

function formatHeader(action: string, env: LensResponseEnvelope<unknown>): string {
  const backend = env.backend ? safeInline(env.backend) : "none";
  return `lens ${action} [${env.confidence} · ${backend} · ${env.elapsed_ms}ms]`;
}

function formatOutlineItemLine(item: Record<string, unknown>): string {
  const container = item.container ? `${safeInline(String(item.container))}.` : "";
  const pub = item.exported ? " [pub]" : "";
  return `  L${String(item.start_line ?? 0)}-${String(item.end_line ?? 0)} ${safeInline(String(item.kind ?? ""))} ${container}${safeInline(String(item.name ?? ""))}${pub}`;
}

function formatOutlineOutput(env: LensResponseEnvelope<Record<string, unknown>>): { text: string; compactLabel: string } {
  const files = Array.isArray(env.data.files) ? (env.data.files as Array<Record<string, unknown>>) : [];
  const totalFiles = typeof env.data.total_files === "number" ? env.data.total_files : files.length;
  const lines: string[] = [`${formatHeader("outline", env)} files=${totalFiles}`];
  for (const f of files) {
    const items = Array.isArray(f.items) ? (f.items as Array<Record<string, unknown>>) : [];
    lines.push(`${safeInline(String(f.file ?? ""))} (${safeInline(String(f.language ?? ""))}, ${String(f.total_lines ?? 0)}L, items=${items.length})`);
    for (const item of items) lines.push(formatOutlineItemLine(item));
  }
  return { text: lines.join("\n"), compactLabel: `outline (${totalFiles} file${totalFiles === 1 ? "" : "s"}) [${env.confidence}]` };
}

function appendInspectBody(lines: string[], data: Record<string, unknown>): void {
  if (typeof data.signature === "string" && data.signature) lines.push(`sig: ${safeInline(data.signature)}`);
  if (typeof data.doc === "string" && data.doc) lines.push(`doc: ${safeInline(data.doc)}`);
  if (typeof data.snippet === "string" && data.snippet) {
    lines.push("snippet:");
    // Redact full multi-line text BEFORE splitting/slicing so multi-line PEM private keys cannot leak.
    const redactedSnippet = redactHighConfidenceSecrets(data.snippet).text;
    for (const ln of redactedSnippet.split(/\r?\n/).slice(0, 20)) lines.push(`  ${safeInline(ln)}`);
  }
}

function formatInspectOutput(env: LensResponseEnvelope<Record<string, unknown>>): { text: string; compactLabel: string } {
  const symbol = safeInline(String(env.data.symbol ?? ""));
  const def = (env.data.definition ?? env.data.resolved_at ?? {}) as Record<string, unknown>;
  const loc = `${safeInline(String(def.file ?? ""))}:${String(def.line ?? 0)}:${String(def.col ?? 0)}`;
  const refs = typeof env.data.reference_count === "number" ? String(env.data.reference_count) : "?";
  const impls = typeof env.data.total_implementations === "number" ? env.data.total_implementations : 0;
  const lines: string[] = [`${formatHeader("inspect", env)} ${symbol} @ ${loc} (refs=${refs}, impls=${impls})`];
  appendInspectBody(lines, env.data);
  return {
    text: appendWarnings(lines, env.warnings),
    compactLabel: `inspect ${symbol} → ${refs} refs [${env.confidence} · ${env.elapsed_ms}ms]`,
  };
}

function pushImpactGroup(lines: string[], label: string, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const group = raw as { total?: number; truncated?: boolean; items?: Array<Record<string, unknown>> };
  if (!group.total) return;
  lines.push(`${label} (${group.total}${group.truncated ? "+" : ""}):`);
  for (const hit of group.items ?? []) {
    lines.push(`  ${safeInline(String(hit.file ?? ""))}:${String(hit.line ?? 0)}:${String(hit.col ?? 0)} ${safeInline(String(hit.preview ?? ""))}`);
  }
}

function formatImpactOutput(env: LensResponseEnvelope<Record<string, unknown>>): { text: string; compactLabel: string } {
  const symbol = safeInline(String(env.data.symbol ?? ""));
  const total = typeof env.data.total_hits === "number" ? env.data.total_hits : 0;
  const lines: string[] = [`${formatHeader("impact", env)} ${symbol} total=${total}`];
  pushImpactGroup(lines, "implementations", env.data.implementations);
  pushImpactGroup(lines, "callers", env.data.callers);
  pushImpactGroup(lines, "tests", env.data.tests);
  pushImpactGroup(lines, "imports", env.data.imports);
  pushImpactGroup(lines, "references", env.data.references);
  return {
    text: appendWarnings(lines, env.warnings),
    compactLabel: `impact ${symbol} → ${total} hits [${env.confidence} · ${env.elapsed_ms}ms]`,
  };
}

function formatCheckOutput(env: LensResponseEnvelope<LensCheckData>): { text: string; compactLabel: string } {
  const d = env.data;
  const lines: string[] = [
    `${formatHeader("check", env)} mode=${safeInline(d.mode)} files=${d.checked_files.length} errors=${d.error_count} warnings=${d.warning_count} introduced=${d.introduced.length} resolved=${d.resolved.length} remaining=${d.remaining_total}${d.deferred ? " (deferred)" : ""}`,
  ];
  if (d.introduced.length > 0) {
    lines.push("introduced:");
    for (const item of d.introduced) lines.push(`  ${formatDiagItem(item)}`);
  }
  if (d.remaining.length > 0) {
    lines.push("remaining:");
    for (const item of d.remaining) lines.push(`  ${formatDiagItem(item)}`);
  }
  for (const sec of d.compiler_sections ?? []) {
    lines.push(`compiler ${safeInline(sec.language)} [${sec.ok ? "ok" : "fail"} exit=${sec.exit_code}] ${safeInline(sec.command)}`);
    if (!sec.ok && sec.output) {
      const redactedOut = redactHighConfidenceSecrets(sec.output).text;
      for (const ln of redactedOut.split(/\r?\n/).slice(0, 20)) lines.push(`  ${safeInline(ln)}`);
    }
  }
  return {
    text: appendWarnings(lines, env.warnings),
    compactLabel: `check ${safeInline(d.mode)} → ${d.error_count} err, ${d.warning_count} warn [${env.confidence}]`,
  };
}

function formatRenameOutput(env: LensResponseEnvelope<LensRenameData>): { text: string; compactLabel: string } {
  const d = env.data;
  const mode = d.applied ? "APPLIED" : "DRY-RUN";
  const lines: string[] = [
    `${formatHeader("rename", env)} ${mode} ${safeInline(d.old_name)} -> ${safeInline(d.new_name)} (${d.total_edits} edits across ${d.total_files} files, plan_hash=${safeInline(d.plan_hash)})`,
  ];
  if (d.blocked_paths && d.blocked_paths.length > 0) {
    lines.push(`blocked_paths: ${d.blocked_paths.map(safeInline).join(", ")}`);
  }
  if (d.mutated_files && d.mutated_files.length > 0) {
    lines.push(`mutated_files: ${d.mutated_files.map(safeInline).join(", ")}`);
  }
  for (const f of d.files) {
    lines.push(`  ${safeInline(f.file)} (${f.edits} edit${f.edits === 1 ? "" : "s"})`);
    for (const s of f.samples) lines.push(`    ${safeInline(s)}`);
  }
  if (!d.applied) {
    lines.push(`hint: pass apply=true and expected_plan_hash="${safeInline(d.plan_hash)}" to write atomically.`);
  }
  return {
    text: appendWarnings(lines, env.warnings),
    compactLabel: `rename ${safeInline(d.old_name)} → ${safeInline(d.new_name)} (${mode}, ${d.total_files}f) [${env.confidence}]`,
  };
}

function appendWarnings(lines: string[], warnings: readonly string[] | undefined): string {
  for (const w of warnings ?? []) {
    lines.push(`warning: ${safeInline(w)}`);
  }
  return lines.join("\n");
}

export function formatLensToolResult(
  action: "outline" | "inspect" | "impact" | "check" | "rename",
  env: LensResponseEnvelope<unknown>,
): { readonly text: string; readonly compactLabel: string } {
  if (action === "outline") return formatOutlineOutput(env as LensResponseEnvelope<Record<string, unknown>>);
  if (action === "inspect") return formatInspectOutput(env as LensResponseEnvelope<Record<string, unknown>>);
  if (action === "impact") return formatImpactOutput(env as LensResponseEnvelope<Record<string, unknown>>);
  if (action === "check") return formatCheckOutput(env as LensResponseEnvelope<LensCheckData>);
  return formatRenameOutput(env as LensResponseEnvelope<LensRenameData>);
}

export interface LensFooterState {
  readonly phase: "warming" | "ready" | "l1" | "paused" | "off";
  readonly backend?: string;
  readonly errorCount?: number;
  readonly missingLanguages?: readonly string[];
}

function shortLensLangLabel(lang: string): string {
  const norm = sanitizeTerminalInlineText(lang).trim().toLowerCase();
  if (norm === "typescript") return "ts";
  if (norm === "javascript") return "js";
  if (norm === "python") return "py";
  if (norm === "csharp") return "c#";
  if (norm === "cpp") return "c/c++";
  return norm;
}

export function formatLensFooterBadge(state: LensFooterState): string | undefined {
  if (state.phase === "off") return undefined;
  if (state.phase === "paused") return "lens: paused";
  if (state.phase === "warming") return "lens: warming…";
  if (state.phase === "l1") {
    const langs = [...new Set((state.missingLanguages ?? []).map(shortLensLangLabel).filter(Boolean))];
    if (langs.length > 0) {
      return `lens: L1 (no ${langs.join("/")} lsp · /lens doctor)`;
    }
    return "lens: L1 (/lens doctor)";
  }
  const label = state.backend ? sanitizeTerminalInlineText(state.backend) : "lsp";
  if (typeof state.errorCount === "number" && state.errorCount > 0) {
    return `lens: ${label} (${state.errorCount} err)`;
  }
  return `lens: ${label} ✓`;
}
