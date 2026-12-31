import { join } from "node:path";
import { formatAgentProfileBadge } from "../core/agent-cards.js";
import type { BundledExtensionsConfig, PromptSuggestionConfig, PromptSuggestionSwitchMode, SubagentCapability, SubagentEffort } from "../core/config-schema.js";
import { resolveEffectivePromptSuggestionMode } from "../core/config/prompt-suggestion-config.js";
import type { DoctorTeamModelCheck } from "../core/config/routing/team-resolver.js";
import type { DoctorWebCheck } from "../core/config/web/auth.js";
import type { DoctorTranslateCheck } from "../core/tui/translate/model.js";
import type { DoctorVoiceCheck } from "../core/tui/voice/stt-auth.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import type { SkillBudgetReport } from "../core/mounts.js";
import type { DoctorLensWorkspaceReport } from "./doctor-lens.js";
import type { DoctorMcpReport } from "./doctor-mcp.js";

export interface DoctorSubagentModelCheck {
  role: string;
  model: string;
  ok: boolean;
  error?: string;
}

export interface DoctorRoutingModelCheck {
  routeId: string;
  role: string;
  model: string;
  ok: boolean;
  error?: string;
}

export type { DoctorTeamModelCheck };

export interface DoctorReport {
  ok: boolean;
  blockingIssues: string[];
  node: { version: string; ok: boolean };
  pi: { source: "TEA_PI_BIN" | "bundled"; path: string; version: string | null; ok: boolean };
  profile: { teaHome: string; settingsExists: boolean; authConfigured: boolean };
  bundledExtensions: BundledExtensionsConfig;
  bundledTools: {
    teaMcp: { available: boolean; source?: string };
    teaGuard: { available: boolean; source?: string };
    teaMemory: { available: boolean; source?: string };
    teaWorkflow: { available: boolean; source?: string };
    teaLens: { available: boolean; source?: string; workspace?: DoctorLensWorkspaceReport };
    teaHtml: { available: boolean; source?: string };
  };
  mcp: DoctorMcpReport;
  config: { sources: string[]; warnings: string[]; errors: string[] };
  promptSuggestion: { mode: PromptSuggestionSwitchMode; source: "env" | "config"; model?: string };
  mounts: {
    packsCount: number;
    rulesCount: number;
    skills: { always: number; manual: number; disabled: number };
    agents: Array<{ name: string; capability: SubagentCapability; model?: string; effort?: SubagentEffort; filePath: string }>;
    budget: SkillBudgetReport;
    warnings: string[];
  };
  guardrails: {
    readonly: boolean;
    gitWriteAuth: boolean;
    secretDrop: boolean;
    protectedPathsCount: number;
    prefixRulesCount: number;
  };
  gates: Array<{
    id: string;
    enabled: boolean;
    onMissing: "warn" | "block";
    requiresTrust: boolean;
    trustStatus?: string;
    binaryFound: boolean;
  }>;
  subagentModelChecks: DoctorSubagentModelCheck[];
  routingModelChecks: DoctorRoutingModelCheck[];
  teamModelChecks: DoctorTeamModelCheck[];
  webCheck: DoctorWebCheck;
  voiceCheck: DoctorVoiceCheck;
  translateCheck: DoctorTranslateCheck;
  trustLedger: { entriesCount: number; corrupt: boolean };
}

export const DOCTOR_USAGE =
  "Usage: tea doctor [--json] [--install-herdr]\n\n" +
  "Verify Node, Pi runtime, profile isolation, config layers, mounts, guardrails, gates, and project trust.\n\n" +
  "Options:\n" +
  "  --json            Output machine-readable JSON report\n" +
  "  --install-herdr   Install Herdr's official Pi status integration into <TEA_HOME>/extensions and exit\n" +
  "  -h, --help        Show this help message\n";

export function buildDoctorPromptSuggestionReport(
  config: PromptSuggestionConfig,
  env: NodeJS.ProcessEnv,
): DoctorReport["promptSuggestion"] {
  const resolved = resolveEffectivePromptSuggestionMode(config, env);
  return { mode: resolved.mode, source: resolved.source, ...(config.model ? { model: config.model } : {}) };
}

export function parseDoctorArgs(args: readonly string[]): {
  help: boolean;
  json: boolean;
  installHerdr: boolean;
  unknown?: string;
} {
  let json = false;
  let installHerdr = false;
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") return { help: true, json: false, installHerdr: false };
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--install-herdr") {
      installHerdr = true;
      continue;
    }
    return { help: false, json: false, installHerdr: false, unknown: arg };
  }
  return { help: false, json, installHerdr };
}

function formatMountsLine(mounts: DoctorReport["mounts"]): string {
  const packPart = mounts.packsCount > 0 ? `packs=${mounts.packsCount} | ` : "";
  const skillPart = `skills(always=${mounts.skills.always}, manual=${mounts.skills.manual}, disabled=${mounts.skills.disabled})`;
  return `- Mounts: ${packPart}rules=${mounts.rulesCount} | ${skillPart} | agents=${mounts.agents.length} | alwaysChars=${mounts.budget.alwaysChars}/${mounts.budget.maxAlwaysChars} (~${mounts.budget.estimatedTokens} tok)`;
}

function formatLocalBinTrustTip(lens: DoctorLensWorkspaceReport, language: string): string {
  if (lens.workspaceBinsTrusted) return "";
  const lower = language.toLowerCase();
  if (lower === "typescript" && lens.localTsBinAvailable) {
    return " (or run 'tea trust approve' to use local node_modules/.bin)";
  }
  if (lower === "python" && lens.localPythonBinAvailable) {
    return " (or run 'tea trust approve' to use local .venv/bin)";
  }
  if (lower === "php" && lens.localPhpBinAvailable) {
    return " (or run 'tea trust approve' to use local vendor/bin)";
  }
  return "";
}

function collectLensDoctorNextSteps(lens: DoctorLensWorkspaceReport | undefined): string[] {
  if (!lens) return [];
  const steps: string[] = [];
  for (const b of lens.backends) {
    if (b.binary || !b.installHint) continue;
    const lang = sanitizeTerminalInlineText(b.language);
    const hint = sanitizeTerminalInlineText(b.installHint);
    const localTip = formatLocalBinTrustTip(lens, b.language);
    steps.push(`Optional LSP for ${lang} (tea-lens L3): ${hint}${localTip}.`);
  }
  return steps;
}

function collectModelAndServiceNextSteps(report: DoctorReport): string[] {
  const steps: string[] = [];
  if (report.teamModelChecks.some((c) => !c.ok)) {
    steps.push("Fix failing team model refs via '/team' or tea.config.json (team.*).");
  }
  if (report.subagentModelChecks.some((c) => !c.ok)) {
    steps.push("Update failing subagent profile model refs via '/agents model @<role>' or tea.config.json (subagents.profiles).");
  }
  if (report.routingModelChecks.some((c) => !c.ok)) {
    steps.push("Fix failing smart-routing model refs via '/team' (Routes tab) or tea.config.json (routing.routes), or run '/login'.");
  }
  if (!report.webCheck.ok) {
    steps.push("Configure web search credentials (DEEPSEEK_API_KEY / MOONSHOT_API_KEY / ZAI_API_KEY or '/login') or run '/web off'.");
  }
  if (!report.voiceCheck.ok) {
    steps.push("Fix voice configuration via '/voice setup' / '/polish model reset' or set STT credentials in env / '/login'.");
  }
  if (!report.translateCheck.ok) {
    steps.push("Fix translate configuration via '/tr model reset' or update translate.* in tea.config.json / tea.local.json.");
  }
  return steps;
}

function collectDoctorNextSteps(report: DoctorReport): string[] {
  const steps: string[] = [];
  if (!report.profile.settingsExists) {
    steps.push("Run 'tea init' to initialize your isolated profile.");
  }
  if (!report.profile.authConfigured) {
    steps.push("Run 'tea auth login <provider> [--api-key]' (or launch 'tea' and run '/login').");
  }
  if (report.gates.some((g) => g.requiresTrust && g.trustStatus && g.trustStatus !== "trusted")) {
    steps.push("Run 'tea trust approve' to authorize repository gates in this project.");
  }
  const missingBlockGates = report.gates.filter((g) => g.enabled && g.onMissing === "block" && !g.binaryFound);
  if (missingBlockGates.length > 0) {
    const names = missingBlockGates.map((g) => sanitizeTerminalInlineText(g.id)).join(", ");
    steps.push(`Install missing blocking gate binary (gates: ${names}) or adjust gate onMissing/enabled in tea.config.json.`);
  }
  steps.push(...collectModelAndServiceNextSteps(report));
  if (report.mcp.errors.length > 0) {
    steps.push("Fix MCP server configuration errors in mcp.json (run 'tea mcp list' or '/mcp').");
  }
  if (report.trustLedger.corrupt) {
    steps.push(`Inspect or repair corrupted trust store at ${sanitizeTerminalInlineText(join(report.profile.teaHome, "trust.json"))}.`);
  }
  steps.push(...collectLensDoctorNextSteps(report.bundledTools.teaLens.workspace));
  return steps;
}

function formatWebDoctorLine(webCheck: DoctorWebCheck): string {
  if (webCheck.status === "active") {
    return `- Web Search: active (provider=${sanitizeTerminalInlineText(webCheck.provider ?? "")}, source=${sanitizeTerminalInlineText(webCheck.source ?? "")}, baseUrl=${sanitizeTerminalInlineText(webCheck.baseUrl ?? "")})`;
  }
  if (webCheck.status === "disabled") return "- Web Search: disabled (web.enabled=false)";
  if (webCheck.status === "unconfigured") return "- Web Search: inactive (unconfigured)";
  return `- Web Search: ERROR (${sanitizeTerminalInlineText(webCheck.error ?? "misconfigured")})`;
}

function formatVoiceDoctorLine(voiceCheck: DoctorVoiceCheck): string {
  const rec = voiceCheck.recorderAvailable
    ? `recorder=${sanitizeTerminalInlineText(voiceCheck.recorderLabel ?? "ok")}`
    : `recorder=missing (${sanitizeTerminalInlineText(voiceCheck.recorderHint ?? "install sox/ffmpeg")})`;
  const polish = voiceCheck.polishModel ? `, polishModel=${sanitizeTerminalInlineText(voiceCheck.polishModel)}` : "";
  if (voiceCheck.status === "active") {
    const presetPart = voiceCheck.preset ? `${sanitizeTerminalInlineText(voiceCheck.preset)}:` : "";
    return `- Voice: active (stt=${presetPart}${sanitizeTerminalInlineText(voiceCheck.model ?? "")}, source=${sanitizeTerminalInlineText(voiceCheck.source ?? "")}${polish}, ${rec})`;
  }
  if (voiceCheck.status === "disabled") return "- Voice: disabled (voice.enabled=false)";
  if (voiceCheck.status === "unconfigured") return `- Voice: polish-ready, STT unconfigured (${rec}${polish})`;
  return `- Voice: ERROR (${sanitizeTerminalInlineText(voiceCheck.error ?? "misconfigured")})`;
}

function formatTranslateDoctorLine(translateCheck: DoctorTranslateCheck): string {
  const pair = `${sanitizeTerminalInlineText(translateCheck.primaryLang)}↔${sanitizeTerminalInlineText(translateCheck.secondaryLang)}`;
  const model = translateCheck.model ? `, model=${sanitizeTerminalInlineText(translateCheck.model)}` : ", model=session";
  if (translateCheck.status === "disabled") return "- Translate: disabled (translate.enabled=false)";
  if (translateCheck.status === "active") {
    return `- Translate: active (${pair}, style=${sanitizeTerminalInlineText(translateCheck.style)}${model})`;
  }
  return `- Translate: ERROR (${sanitizeTerminalInlineText(translateCheck.error ?? "misconfigured")})`;
}

function formatMcpDoctorLine(mcp: DoctorMcpReport): string {
  if (mcp.errors.length > 0) {
    return `- MCP (mcp.json): ERROR (${mcp.errors.length} config issue${mcp.errors.length === 1 ? "" : "s"})`;
  }
  if (mcp.enabledCount === 0 && mcp.disabledCount === 0) {
    return "- MCP (mcp.json): unconfigured (use 'tea mcp add' or '/mcp')";
  }
  const ex = mcp.exposures;
  const parts = [`codemode=${ex.codemode}`, `deferred=${ex.deferred}`, `direct=${ex.direct}`];
  if (ex.hidden > 0) parts.push(`hidden=${ex.hidden}`);
  const disabledPart = mcp.disabledCount > 0 ? ` | ${mcp.disabledCount} disabled` : "";
  return `- MCP (mcp.json): ${mcp.enabledCount} enabled (${parts.join(", ")})${disabledPart}`;
}

function formatBundledToolEntry(name: string, entry: { available: boolean; source?: string }): string {
  return `${name}=${entry.available ? `ok [${entry.source}]` : "missing"}`;
}

function formatBundledToolsLine(tools: DoctorReport["bundledTools"]): string {
  const parts = [
    formatBundledToolEntry("tea-mcp", tools.teaMcp),
    formatBundledToolEntry("tea-guard", tools.teaGuard),
    formatBundledToolEntry("tea-memory", tools.teaMemory),
    formatBundledToolEntry("tea-workflow", tools.teaWorkflow),
    formatBundledToolEntry("tea-lens", tools.teaLens),
    formatBundledToolEntry("tea-html", tools.teaHtml),
  ];
  return `- Bundled tools: ${parts.join(" | ")}`;
}

function formatLensWorkspaceLine(lens: DoctorLensWorkspaceReport | undefined): string | null {
  if (!lens || lens.backends.length === 0) return null;
  const parts = lens.backends.map((b) => {
    const lang = sanitizeTerminalInlineText(b.language);
    if (b.binary) return `${lang}=ready (${sanitizeTerminalInlineText(b.binary)})`;
    return `${lang}=L1 only (missing LSP)`;
  });
  return `- Code Intelligence (tea-lens): ${parts.join(" | ")}`;
}

function formatPromptSuggestionDoctorLine(ps: DoctorReport["promptSuggestion"]): string {
  const src = ps.source === "env" ? " via TEA_PROMPT_SUGGESTIONS" : "";
  const model = ps.model ? ` | model=${sanitizeTerminalInlineText(ps.model)}` : "";
  return `- Prompt Suggestions: ${ps.mode}${src}${model}`;
}

function formatDoctorHeaderLines(report: DoctorReport): string[] {
  const g = report.guardrails;
  const onOff = (flag: boolean) => (flag ? "on" : "off");
  const safeSources = report.config.sources.map((s) => sanitizeTerminalInlineText(s));
  const lensLine = formatLensWorkspaceLine(report.bundledTools.teaLens.workspace);
  return [
    `tea doctor (${report.ok ? "OK" : "ISSUES DETECTED"})`,
    `- Node: ${sanitizeTerminalInlineText(report.node.version)} (${report.node.ok ? "ok" : "requires >=22.19.0"})`,
    `- Pi: ${sanitizeTerminalInlineText(report.pi.version ?? "unavailable")} [${report.pi.source}] (${report.pi.ok ? "ok" : "requires >=1.12.0"})`,
    formatBundledToolsLine(report.bundledTools),
    ...(lensLine ? [lensLine] : []),
    `- Profile (TEA_HOME): ${sanitizeTerminalInlineText(report.profile.teaHome)} | settings=${report.profile.settingsExists ? "yes" : "no"} | auth=${report.profile.authConfigured ? "configured" : "missing"}`,
    `- Config sources: ${safeSources.length > 0 ? safeSources.join(", ") : "defaults only"}`,
    formatPromptSuggestionDoctorLine(report.promptSuggestion),
    formatMountsLine(report.mounts),
    `- Guardrails: readonly=${onOff(g.readonly)} | gitWriteAuth=${onOff(g.gitWriteAuth)} | secretDrop=${onOff(g.secretDrop)} | protectedPaths=${g.protectedPathsCount}${g.prefixRulesCount > 0 ? ` | prefixRules=${g.prefixRulesCount}` : ""}`,
    formatWebDoctorLine(report.webCheck),
    formatVoiceDoctorLine(report.voiceCheck),
    formatTranslateDoctorLine(report.translateCheck),
    formatMcpDoctorLine(report.mcp),
    `- Trust Ledger: ${report.trustLedger.corrupt ? "CORRUPT (fail-closed)" : `${report.trustLedger.entriesCount} approved entries`}`,
  ];
}

function formatDoctorModelCheckLines(report: DoctorReport): string[] {
  const lines: string[] = [];
  for (const check of report.teamModelChecks) {
    const label = check.profileId ? `${check.profileId}.${check.role}` : check.role;
    lines.push(`  * team ${sanitizeTerminalInlineText(label)}: ${sanitizeTerminalInlineText(check.model)} (${check.ok ? "ok" : `error: ${sanitizeTerminalInlineText(check.error ?? "unresolved")}`})`);
  }
  for (const check of report.subagentModelChecks) {
    lines.push(`  * subagent model ${sanitizeTerminalInlineText(check.role)}: ${sanitizeTerminalInlineText(check.model)} (${check.ok ? "ok" : `error: ${sanitizeTerminalInlineText(check.error ?? "unresolved")}`})`);
  }
  for (const check of report.routingModelChecks) {
    lines.push(`  * routing model ${sanitizeTerminalInlineText(check.routeId)}.${sanitizeTerminalInlineText(check.role)}: ${sanitizeTerminalInlineText(check.model)} (${check.ok ? "ok" : `error: ${sanitizeTerminalInlineText(check.error ?? "unresolved")}`})`);
  }
  return lines;
}

export function formatDoctorReportLines(report: DoctorReport): string[] {
  const lines = formatDoctorHeaderLines(report);
  if (report.mounts.agents.length > 0) {
    lines.push(`  * agents: ${report.mounts.agents.map((a) => `${sanitizeTerminalInlineText(a.name)}[${sanitizeTerminalInlineText(formatAgentProfileBadge(a))}]`).join(", ")}`);
  }
  if (report.mounts.budget.exceeded && report.mounts.budget.warning) {
    lines.push(`  ! advisory: ${sanitizeTerminalInlineText(report.mounts.budget.warning)}`);
  }
  for (const gate of report.gates) {
    const trustPart = gate.trustStatus ? ` trust=${sanitizeTerminalInlineText(gate.trustStatus)}` : "";
    lines.push(`  * gate ${sanitizeTerminalInlineText(gate.id)}: enabled=${gate.enabled} onMissing=${gate.onMissing} bin=${gate.binaryFound ? "found" : "missing"}${trustPart}`);
  }
  lines.push(...formatDoctorModelCheckLines(report));
  for (const issue of report.blockingIssues) {
    lines.push(`  x blocking: ${sanitizeTerminalInlineText(issue)}`);
  }
  for (const w of [...report.config.warnings, ...report.mounts.warnings, ...report.mcp.warnings]) {
    lines.push(`  ! warning: ${sanitizeTerminalInlineText(w)}`);
  }
  for (const step of collectDoctorNextSteps(report)) {
    lines.push(`  > next: ${step}`);
  }
  return lines;
}
