import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { formatAgentProfileBadge, resolveMountedAgents, resolveSubagentModel } from "../core/agent-cards.js";
import {
  type BundledExtensionsConfig,
  resolveEffectiveConfig,
  resolveTeaHome,
  type SubagentCapability,
  type SubagentEffort,
  type SubagentsConfig,
} from "../core/config-layers.js";
import {
  resolveBundledToolBinary,
  resolveBundledToolCommandOverride,
  withBundledToolsPath,
} from "../core/config/bundled-tools.js";
import {
  collectRoutingDoctorTargets,
  resolvePhysicalRouteModel,
  type RoutingConfig,
} from "../core/config/routing/config.js";
import {
  type DoctorWebCheck,
  evaluateWebDoctorCheck,
} from "../core/config/web/auth.js";
import type { WebConfig } from "../core/config-schema.js";
import { resolveGateExecutionCwd, verifyGateTrust } from "../core/gate-engine.js";
import { type SkillBudgetReport, resolveExternalMounts } from "../core/mounts.js";
import { listTrustedProjects } from "../core/trust-ledger.js";
import { hasConfiguredAuthFile } from "./init.js";
import { resolvePiExecutable } from "./pi-runner.js";
import { installHerdrPiIntegration } from "./herdr-integration.js";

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
    teaWorkflow: { available: boolean; source?: string };
  };
  config: { sources: string[]; warnings: string[]; errors: string[] };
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
  subagentModelChecks: DoctorSubagentModelCheck[];
  routingModelChecks: DoctorRoutingModelCheck[];
  webCheck: DoctorWebCheck;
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
  return gates.map((gate) => {
    const execCwd = resolveGateExecutionCwd(gate, cwd);
    return {
      id: gate.id,
      enabled: gate.enabled,
      onMissing: gate.onMissing,
      requiresTrust: gate.requiresTrust,
      trustStatus: gate.requiresTrust ? verifyGateTrust(teaHome, cwd, execCwd).status : undefined,
      binaryFound: probeBinaryOnPath(resolveBundledToolCommandOverride(gate.command[0] ?? "", env), execCwd, env),
    };
  });
}

function collectModelAndWebBlockingIssues(args: {
  subagentModelChecks: readonly DoctorSubagentModelCheck[];
  routingModelChecks: readonly DoctorRoutingModelCheck[];
  webCheck?: DoctorWebCheck;
}): string[] {
  const issues: string[] = [];
  for (const check of args.subagentModelChecks) {
    if (!check.ok) issues.push(`Subagent model '${check.role}' (${check.model}): ${check.error ?? "unresolved"}`);
  }
  for (const check of args.routingModelChecks) {
    if (!check.ok) issues.push(`Routing model '${check.routeId}.${check.role}' (${check.model}): ${check.error ?? "unresolved"}`);
  }
  if (args.webCheck && !args.webCheck.ok && !args.webCheck.fromConfigError) {
    issues.push(`Web search: ${args.webCheck.error ?? "misconfigured"}`);
  }
  return issues;
}

function collectBlockingIssues(args: {
  nodeOk: boolean;
  piOk: boolean;
  trustCorrupt: boolean;
  configErrors: readonly string[];
  gates: DoctorReport["gates"];
  subagentModelChecks: readonly DoctorSubagentModelCheck[];
  routingModelChecks: readonly DoctorRoutingModelCheck[];
  webCheck?: DoctorWebCheck;
}): string[] {
  const issues: string[] = [];
  if (!args.nodeOk) issues.push("Node.js version must be >= 22.19.0.");
  if (!args.piOk) issues.push("Pi runtime (>= 1.9.0) is unavailable.");
  if (args.trustCorrupt) issues.push("Project trust ledger (trust.json) is corrupted.");
  for (const err of args.configErrors) issues.push(`Config error: ${err}`);
  for (const g of args.gates) {
    if (g.enabled && g.onMissing === "block" && !g.binaryFound) {
      issues.push(`Required gate '${g.id}' binary not found (onMissing=block).`);
    }
  }
  issues.push(...collectModelAndWebBlockingIssues(args));
  return issues;
}

function collectConfiguredSubagentModels(subagents: SubagentsConfig): Array<{ role: string; model: string }> {
  const targets: Array<{ role: string; model: string }> = [];
  if (subagents.defaultModel) targets.push({ role: "default", model: subagents.defaultModel });
  for (const [role, profile] of Object.entries(subagents.profiles)) {
    if (profile.model) targets.push({ role: `@${role}`, model: profile.model });
  }
  return targets;
}

const READONLY_EMPTY_CREDENTIALS = {
  read: async () => undefined,
  list: async () => [],
  modify: async () => {
    throw new Error("tea doctor credential store is read-only");
  },
  delete: async () => {},
};

const READONLY_EMPTY_MODELS_STORE = {
  read: async () => undefined,
  write: async () => {},
  delete: async () => {},
};

async function checkConfiguredModels(
  teaHome: string,
  subagents: SubagentsConfig,
  routing: RoutingConfig,
  web: WebConfig,
  configErrors: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{
  subagentModelChecks: DoctorSubagentModelCheck[];
  routingModelChecks: DoctorRoutingModelCheck[];
  webCheck: DoctorWebCheck;
}> {
  const subagentTargets = collectConfiguredSubagentModels(subagents);
  const routingTargets = collectRoutingDoctorTargets(routing);
  const authPath = join(teaHome, "auth.json");
  const modelsPath = join(teaHome, "models.json");
  const modelsStorePath = join(teaHome, "models-store.json");
  const hasAuthFile = existsSync(authPath);
  const hasModelsFile = existsSync(modelsPath);
  const hasModelsStoreFile = existsSync(modelsStorePath);
  const needsWebRegistry = web.enabled !== false && (hasAuthFile || hasModelsFile);
  if (subagentTargets.length === 0 && routingTargets.length === 0 && !needsWebRegistry) {
    return {
      subagentModelChecks: [],
      routingModelChecks: [],
      webCheck: evaluateWebDoctorCheck(web, configErrors, undefined, env),
    };
  }
  try {
    const runtime = await ModelRuntime.create({
      ...(hasAuthFile ? { authPath } : { credentials: READONLY_EMPTY_CREDENTIALS }),
      ...(hasModelsFile ? { modelsPath } : { modelsPath: null }),
      ...(hasModelsStoreFile ? { modelsStorePath } : { modelsStore: READONLY_EMPTY_MODELS_STORE }),
      allowModelNetwork: false,
      signal: AbortSignal.timeout(5_000),
    });
    const registry = new ModelRegistry(runtime);
    const subagentModelChecks = subagentTargets.map((t) => {
      const resolved = resolveSubagentModel(t.model, registry as never);
      return resolved.ok
        ? { role: t.role, model: t.model, ok: true }
        : { role: t.role, model: t.model, ok: false, error: resolved.error };
    });
    const routingModelChecks = routingTargets.map((t) => {
      const resolved = resolvePhysicalRouteModel(t.model, registry as never, `Route "${t.routeId}" ${t.role}`);
      return resolved.ok
        ? { routeId: t.routeId, role: t.role, model: t.model, ok: true }
        : { routeId: t.routeId, role: t.role, model: t.model, ok: false, error: resolved.error };
    });
    const webCheck = evaluateWebDoctorCheck(web, configErrors, registry, env);
    return { subagentModelChecks, routingModelChecks, webCheck };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      subagentModelChecks: subagentTargets.map((t) => ({ role: t.role, model: t.model, ok: false, error: message })),
      routingModelChecks: routingTargets.map((t) => ({ routeId: t.routeId, role: t.role, model: t.model, ok: false, error: message })),
      webCheck: evaluateWebDoctorCheck(web, configErrors, undefined, env),
    };
  }
}

function probePiRuntime(teaHome: string, cwd: string, env: NodeJS.ProcessEnv): DoctorReport["pi"] {
  const piExec = resolvePiExecutable(env);
  const piProbe = spawnSync(piExec.command, [...piExec.prefixArgs, "--version"], {
    cwd,
    env: { ...env, PI_CODING_AGENT_DIR: teaHome },
    shell: false,
    encoding: "utf8",
    timeout: 10_000,
  });
  const version = piProbe.status === 0 ? piProbe.stdout.trim() : null;
  return {
    source: piExec.source,
    path: piExec.displayPath,
    version,
    ok: version !== null && isVersionAtLeast(version, [1, 9, 0]),
  };
}

function probeBundledTools(cwd: string, env: NodeJS.ProcessEnv): DoctorReport["bundledTools"] {
  const probe = (tool: "tea-mcp" | "tea-guard" | "tea-workflow") => {
    const resolved = resolveBundledToolBinary(tool, env);
    if (!resolved) return { available: false };
    const available = resolved.source === "bundled-native" ? true : probeBinaryOnPath(resolved.command, cwd, env);
    return { available, source: resolved.source };
  };
  return { teaMcp: probe("tea-mcp"), teaGuard: probe("tea-guard"), teaWorkflow: probe("tea-workflow") };
}

function buildDoctorMountsReport(
  effective: ReturnType<typeof resolveEffectiveConfig>["effective"],
  cwd: string,
): DoctorReport["mounts"] {
  const mounts = resolveExternalMounts(effective.mounts, cwd);
  const mountedAgents = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    cwd,
    undefined,
    effective.mounts.packs,
  );
  return {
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
  };
}

function buildDoctorReportInternal(
  cwd: string,
  env: NodeJS.ProcessEnv,
): {
  report: DoctorReport;
  teaHome: string;
  subagents: ReturnType<typeof resolveEffectiveConfig>["effective"]["subagents"];
  routing: RoutingConfig;
  web: WebConfig;
} {
  const teaHome = resolveTeaHome(env);
  const nodeVersion = process.versions.node;
  const nodeOk = isVersionAtLeast(nodeVersion, [22, 19, 0]);
  const pi = probePiRuntime(teaHome, cwd, env);
  const { effective, sources, warnings: configWarnings, errors: configErrors } = resolveEffectiveConfig(teaHome, cwd, env);
  const ledgerInfo = listTrustedProjects(teaHome);
  const probeEnv = withBundledToolsPath(env, effective.bundledExtensions);
  const gates = buildGateReports(effective.gates, teaHome, cwd, probeEnv);
  const blockingIssues = collectBlockingIssues({
    nodeOk,
    piOk: pi.ok,
    trustCorrupt: ledgerInfo.corrupt,
    configErrors,
    gates,
    subagentModelChecks: [],
    routingModelChecks: [],
  });

  const report: DoctorReport = {
    ok: blockingIssues.length === 0,
    blockingIssues,
    node: { version: nodeVersion, ok: nodeOk },
    pi,
    profile: {
      teaHome,
      settingsExists: existsSync(join(teaHome, "settings.json")),
      authConfigured: hasConfiguredAuthFile(join(teaHome, "auth.json")),
    },
    bundledExtensions: effective.bundledExtensions,
    bundledTools: probeBundledTools(cwd, env),
    config: { sources, warnings: configWarnings, errors: configErrors },
    mounts: buildDoctorMountsReport(effective, cwd),
    guardrails: {
      readonly: effective.guardrails.readonly,
      gitWriteAuth: effective.guardrails.gitWriteAuth,
      secretDrop: effective.guardrails.secretDrop,
      protectedPathsCount: effective.guardrails.protectedPaths?.length ?? 0,
    },
    gates,
    subagentModelChecks: [],
    routingModelChecks: [],
    webCheck: evaluateWebDoctorCheck(effective.web, configErrors, undefined, env),
    trustLedger: {
      entriesCount: ledgerInfo.entries.filter((e) => e.decision).length,
      corrupt: ledgerInfo.corrupt,
    },
  };
  return { report, teaHome, subagents: effective.subagents, routing: effective.routing, web: effective.web };
}

export function buildDoctorReport(cwd: string, env: NodeJS.ProcessEnv = process.env): DoctorReport {
  return buildDoctorReportInternal(cwd, env).report;
}

export async function buildDoctorReportAsync(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<DoctorReport> {
  const { report, teaHome, subagents, routing, web } = buildDoctorReportInternal(cwd, env);
  const { subagentModelChecks, routingModelChecks, webCheck } = await checkConfiguredModels(
    teaHome,
    subagents,
    routing,
    web,
    report.config.errors,
    env,
  );
  const blockingIssues = collectBlockingIssues({
    nodeOk: report.node.ok,
    piOk: report.pi.ok,
    trustCorrupt: report.trustLedger.corrupt,
    configErrors: report.config.errors,
    gates: report.gates,
    subagentModelChecks,
    routingModelChecks,
    webCheck,
  });
  return { ...report, subagentModelChecks, routingModelChecks, webCheck, blockingIssues, ok: blockingIssues.length === 0 };
}

function formatMountsLine(mounts: DoctorReport["mounts"]): string {
  const packPart = mounts.packsCount > 0 ? `packs=${mounts.packsCount} | ` : "";
  const skillPart = `skills(always=${mounts.skills.always}, manual=${mounts.skills.manual}, disabled=${mounts.skills.disabled})`;
  return `- Mounts: ${packPart}rules=${mounts.rulesCount} | ${skillPart} | agents=${mounts.agents.length} | alwaysChars=${mounts.budget.alwaysChars}/${mounts.budget.maxAlwaysChars} (~${mounts.budget.estimatedTokens} tok)`;
}

const DOCTOR_USAGE =
  "Usage: tea doctor [--json] [--install-herdr]\n\n" +
  "Verify Node, Pi runtime, profile isolation, config layers, mounts, guardrails, gates, and project trust.\n\n" +
  "Options:\n" +
  "  --json            Output machine-readable JSON report\n" +
  "  --install-herdr   Install Herdr's official Pi status integration into <TEA_HOME>/extensions and exit\n" +
  "  -h, --help        Show this help message\n";

function parseDoctorArgs(args: readonly string[]): { help: boolean; json: boolean; installHerdr: boolean; unknown?: string } {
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

function formatWebDoctorLine(webCheck: DoctorWebCheck): string {
  if (webCheck.status === "active") {
    return `- Web Search: active (provider=${webCheck.provider}, source=${webCheck.source}, baseUrl=${webCheck.baseUrl})`;
  }
  if (webCheck.status === "disabled") return "- Web Search: disabled (web.enabled=false)";
  if (webCheck.status === "unconfigured") return "- Web Search: inactive (unconfigured)";
  return `- Web Search: ERROR (${webCheck.error ?? "misconfigured"})`;
}

function formatDoctorHeaderLines(report: DoctorReport): string[] {
  const g = report.guardrails;
  const onOff = (flag: boolean) => (flag ? "on" : "off");
  return [
    `tea doctor (${report.ok ? "OK" : "ISSUES DETECTED"})`,
    `- Node: ${report.node.version} (${report.node.ok ? "ok" : "requires >=22.19.0"})`,
    `- Pi: ${report.pi.version ?? "unavailable"} [${report.pi.source}] (${report.pi.ok ? "ok" : "requires >=1.9.0"})`,
    `- Bundled tools: tea-mcp=${report.bundledTools.teaMcp.available ? `ok [${report.bundledTools.teaMcp.source}]` : "missing"} | tea-guard=${report.bundledTools.teaGuard.available ? `ok [${report.bundledTools.teaGuard.source}]` : "missing"} | tea-workflow=${report.bundledTools.teaWorkflow.available ? `ok [${report.bundledTools.teaWorkflow.source}]` : "missing"}`,
    `- Profile (TEA_HOME): ${report.profile.teaHome} | settings=${report.profile.settingsExists ? "yes" : "no"} | auth=${report.profile.authConfigured ? "configured" : "missing"}`,
    `- Config sources: ${report.config.sources.length > 0 ? report.config.sources.join(", ") : "defaults only"}`,
    formatMountsLine(report.mounts),
    `- Guardrails: readonly=${onOff(g.readonly)} | gitWriteAuth=${onOff(g.gitWriteAuth)} | secretDrop=${onOff(g.secretDrop)} | protectedPaths=${g.protectedPathsCount}`,
    formatWebDoctorLine(report.webCheck),
    `- Trust Ledger: ${report.trustLedger.corrupt ? "CORRUPT (fail-closed)" : `${report.trustLedger.entriesCount} approved entries`}`,
  ];
}

function formatDoctorModelCheckLines(report: DoctorReport): string[] {
  const lines: string[] = [];
  for (const check of report.subagentModelChecks) {
    lines.push(`  * subagent model ${check.role}: ${check.model} (${check.ok ? "ok" : `error: ${check.error ?? "unresolved"}`})`);
  }
  for (const check of report.routingModelChecks) {
    lines.push(`  * routing model ${check.routeId}.${check.role}: ${check.model} (${check.ok ? "ok" : `error: ${check.error ?? "unresolved"}`})`);
  }
  return lines;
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
  lines.push(...formatDoctorModelCheckLines(report));
  for (const issue of report.blockingIssues) {
    lines.push(`  x blocking: ${issue}`);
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
  if (parsed.installHerdr) {
    if (parsed.json) {
      process.stderr.write(`[tea doctor] --install-herdr cannot be combined with --json\n${DOCTOR_USAGE}`);
      return 1;
    }
    const result = installHerdrPiIntegration({ teaHome: resolveTeaHome(env), cwd, env });
    if (!result.ok) {
      process.stderr.write(`[tea doctor] ${result.error}\n`);
      return 1;
    }
    process.stdout.write(`Installed Herdr Pi integration: ${result.path}\n`);
    return 0;
  }

  const report = await buildDoctorReportAsync(cwd, env);
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  process.stdout.write(`${formatDoctorReportLines(report).join("\n")}\n`);
  return report.ok ? 0 : 1;
}
