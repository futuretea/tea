import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { formatAgentProfileBadge, resolveMountedAgents } from "../core/agent-cards.js";
import {
  resolveEffectiveConfig,
  resolveTeaHome,
  type SubagentCapability,
  type SubagentEffort,
} from "../core/config-layers.js";
import { type SkillBudgetReport, resolveExternalMounts } from "../core/mounts.js";
import { listTrustedProjects, verifyProjectTrust } from "../core/trust-ledger.js";
import { hasConfiguredAuthFile } from "./init.js";
import { resolvePiExecutable } from "./pi-runner.js";

export interface DoctorReport {
  ok: boolean;
  node: { version: string; ok: boolean };
  pi: { source: "TEA_PI_BIN" | "bundled"; path: string; version: string | null; ok: boolean };
  profile: { teaHome: string; settingsExists: boolean; authConfigured: boolean };
  config: { sources: string[]; warnings: string[] };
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
  };
  gates: Array<{
    id: string;
    enabled: boolean;
    onMissing: "warn" | "block";
    requiresTrust: boolean;
    trustStatus?: string;
    binaryFound: boolean;
  }>;
  trustLedger: { entriesCount: number; corrupt: boolean };
}

function parseSemver(raw: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function isVersionAtLeast(raw: string, min: [number, number, number]): boolean {
  const parsed = parseSemver(raw);
  if (!parsed) return false;
  for (let i = 0; i < 3; i += 1) {
    if ((parsed[i] ?? 0) > (min[i] ?? 0)) return true;
    if ((parsed[i] ?? 0) < (min[i] ?? 0)) return false;
  }
  return true;
}

function probeBinaryOnPath(bin: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (!bin) return false;
  if (bin.includes("/") || bin.includes("\\")) {
    return existsSync(bin) || existsSync(join(cwd, bin));
  }
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", [bin], {
    env,
    shell: false,
    encoding: "utf8",
  });
  return probe.status === 0;
}

function buildGateReports(
  gates: ReturnType<typeof resolveEffectiveConfig>["effective"]["gates"],
  teaHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): DoctorReport["gates"] {
  const projectTrustStatus = gates.some((g) => g.requiresTrust)
    ? verifyProjectTrust(teaHome, cwd).status
    : undefined;
  return gates.map((gate) => ({
    id: gate.id,
    enabled: gate.enabled,
    onMissing: gate.onMissing,
    requiresTrust: gate.requiresTrust,
    trustStatus: gate.requiresTrust ? projectTrustStatus : undefined,
    binaryFound: probeBinaryOnPath(gate.command[0] ?? "", cwd, env),
  }));
}

export function buildDoctorReport(cwd: string, env: NodeJS.ProcessEnv = process.env): DoctorReport {
  const teaHome = resolveTeaHome(env);
  const nodeVersion = process.versions.node;
  const nodeOk = isVersionAtLeast(nodeVersion, [22, 19, 0]);

  const piExec = resolvePiExecutable(env);
  const piProbe = spawnSync(piExec.command, [...piExec.prefixArgs, "--version"], {
    cwd,
    env: { ...env, PI_CODING_AGENT_DIR: teaHome },
    shell: false,
    encoding: "utf8",
    timeout: 10_000,
  });
  const piVersion = piProbe.status === 0 ? piProbe.stdout.trim() : null;
  const piOk = piVersion !== null && isVersionAtLeast(piVersion, [1, 9, 0]);

  const { effective, sources, warnings: configWarnings } = resolveEffectiveConfig(teaHome, cwd, env);
  const mounts = resolveExternalMounts(effective.mounts, cwd);
  const mountedAgents = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    cwd,
    undefined,
    effective.mounts.packs,
  );
  const ledgerInfo = listTrustedProjects(teaHome);
  const gates = buildGateReports(effective.gates, teaHome, cwd, env);

  const ok = nodeOk && piOk && !ledgerInfo.corrupt;
  return {
    ok,
    node: { version: nodeVersion, ok: nodeOk },
    pi: { source: piExec.source, path: piExec.displayPath, version: piVersion, ok: piOk },
    profile: {
      teaHome,
      settingsExists: existsSync(join(teaHome, "settings.json")),
      authConfigured: hasConfiguredAuthFile(join(teaHome, "auth.json")),
    },
    config: { sources, warnings: configWarnings },
    mounts: {
      packsCount: mounts.packsCount,
      rulesCount: mounts.rules.length,
      skills: {
        always: mounts.skills.always.length,
        manual: mounts.skills.manual.length,
        disabled: mounts.skills.disabled.length,
      },
      agents: mountedAgents.agents.map((a) => ({
        name: a.name,
        capability: a.capability,
        model: a.model,
        effort: a.effort,
        filePath: a.filePath,
      })),
      budget: mounts.budget,
      warnings: [...new Set([...mounts.warnings, ...mountedAgents.warnings])],
    },
    guardrails: {
      readonly: effective.guardrails.readonly,
      gitWriteAuth: effective.guardrails.gitWriteAuth,
      secretDrop: effective.guardrails.secretDrop,
      protectedPathsCount: effective.guardrails.protectedPaths?.length ?? 0,
    },
    gates,
    trustLedger: {
      entriesCount: ledgerInfo.entries.filter((e) => e.decision).length,
      corrupt: ledgerInfo.corrupt,
    },
  };
}

function formatMountsLine(mounts: DoctorReport["mounts"]): string {
  const packPart = mounts.packsCount > 0 ? `packs=${mounts.packsCount} | ` : "";
  const skillPart = `skills(always=${mounts.skills.always}, manual=${mounts.skills.manual}, disabled=${mounts.skills.disabled})`;
  return `- Mounts: ${packPart}rules=${mounts.rulesCount} | ${skillPart} | agents=${mounts.agents.length} | alwaysChars=${mounts.budget.alwaysChars}/${mounts.budget.maxAlwaysChars}`;
}

const DOCTOR_USAGE =
  "Usage: tea doctor [--json]\n\n" +
  "Verify Node, Pi runtime, profile isolation, config layers, mounts, guardrails, gates, and project trust.\n\n" +
  "Options:\n" +
  "  --json      Output machine-readable JSON report\n" +
  "  -h, --help  Show this help message\n";

function parseDoctorArgs(args: readonly string[]): { help: boolean; json: boolean; unknown?: string } {
  let json = false;
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") return { help: true, json: false };
    if (arg === "--json") {
      json = true;
      continue;
    }
    return { help: false, json: false, unknown: arg };
  }
  return { help: false, json };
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
  if (report.trustLedger.corrupt) {
    steps.push(`Inspect or repair corrupted trust store at ${join(report.profile.teaHome, "trust.json")}.`);
  }
  return steps;
}

function formatDoctorHeaderLines(report: DoctorReport): string[] {
  const g = report.guardrails;
  const onOff = (flag: boolean) => (flag ? "on" : "off");
  return [
    `tea doctor (${report.ok ? "OK" : "ISSUES DETECTED"})`,
    `- Node: ${report.node.version} (${report.node.ok ? "ok" : "requires >=22.19.0"})`,
    `- Pi: ${report.pi.version ?? "unavailable"} [${report.pi.source}] (${report.pi.ok ? "ok" : "requires >=1.9.0"})`,
    `- Profile (TEA_HOME): ${report.profile.teaHome} | settings=${report.profile.settingsExists ? "yes" : "no"} | auth=${report.profile.authConfigured ? "configured" : "missing"}`,
    `- Config sources: ${report.config.sources.length > 0 ? report.config.sources.join(", ") : "defaults only"}`,
    formatMountsLine(report.mounts),
    `- Guardrails: readonly=${onOff(g.readonly)} | gitWriteAuth=${onOff(g.gitWriteAuth)} | secretDrop=${onOff(g.secretDrop)} | protectedPaths=${g.protectedPathsCount}`,
    `- Trust Ledger: ${report.trustLedger.corrupt ? "CORRUPT (fail-closed)" : `${report.trustLedger.entriesCount} approved entries`}`,
  ];
}

function formatDoctorReportLines(report: DoctorReport): string[] {
  const lines = formatDoctorHeaderLines(report);
  if (report.mounts.agents.length > 0) {
    lines.push(`  * agents: ${report.mounts.agents.map((a) => `${a.name}[${formatAgentProfileBadge(a)}]`).join(", ")}`);
  }
  if (report.mounts.budget.exceeded && report.mounts.budget.warning) {
    lines.push(`  ! advisory: ${report.mounts.budget.warning}`);
  }
  for (const gate of report.gates) {
    const trustPart = gate.trustStatus ? ` trust=${gate.trustStatus}` : "";
    lines.push(`  * gate ${gate.id}: enabled=${gate.enabled} onMissing=${gate.onMissing} bin=${gate.binaryFound ? "found" : "missing"}${trustPart}`);
  }
  for (const w of [...report.config.warnings, ...report.mounts.warnings]) {
    lines.push(`  ! warning: ${w}`);
  }
  for (const step of collectDoctorNextSteps(report)) {
    lines.push(`  > next: ${step}`);
  }
  return lines;
}

export async function runDoctorCommand(
  args: readonly string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsed = parseDoctorArgs(args);
  if (parsed.help) {
    process.stdout.write(DOCTOR_USAGE);
    return 0;
  }
  if (parsed.unknown) {
    process.stderr.write(`[tea doctor] Unknown option: ${parsed.unknown}\n${DOCTOR_USAGE}`);
    return 1;
  }

  const report = buildDoctorReport(cwd, env);
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  process.stdout.write(`${formatDoctorReportLines(report).join("\n")}\n`);
  return report.ok ? 0 : 1;
}
