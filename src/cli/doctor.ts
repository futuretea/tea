import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { resolveMountedAgents, resolveSubagentModel } from "../core/agent-cards.js";
import { resolveEffectiveConfig } from "../core/config-layers.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import {
  resolveBundledToolBinary,
  resolveBundledToolCommandOverride,
  withBundledToolsPath,
} from "../core/config/bundled-tools.js";
import { resolveTeaLensExecutable } from "../core/config/lens/env.js";
import {
  type AdvisorConfig,
  collectAdvisorDoctorTargets,
  resolveAdvisorModel,
} from "../core/config/advisor/config.js";
import {
  collectRoutingDoctorTargets,
  resolvePhysicalRouteModel,
  type RoutingConfig,
} from "../core/config/routing/config.js";
import {
  type DoctorWebCheck,
  evaluateWebDoctorCheck,
} from "../core/config/web/auth.js";
import type { SubagentsConfig, TranslateConfig, VoiceConfig, WebConfig } from "../core/config-schema.js";
import { type DoctorTranslateCheck, evaluateTranslateDoctorCheck } from "../core/tui/translate/model.js";
import { type DoctorVoiceCheck, evaluateVoiceDoctorCheck } from "../core/tui/voice/stt-auth.js";
import { resolveGateExecutionCwd, verifyGateTrust } from "../core/gate-engine.js";
import { resolveExternalMounts } from "../core/mounts.js";
import { listTrustedProjects } from "../core/trust-ledger.js";
import {
  DOCTOR_USAGE,
  type DoctorAdvisorModelCheck,
  type DoctorReport,
  type DoctorRoutingModelCheck,
  type DoctorSubagentModelCheck,
  buildDoctorPromptSuggestionReport,
  formatDoctorReportLines,
  parseDoctorArgs,
} from "./doctor-format.js";
import { hasConfiguredAuthFile } from "./init.js";
import { inspectDoctorLensWorkspace } from "./doctor-lens.js";
import { inspectDoctorMcp } from "./doctor-mcp.js";
import { readBundledPiVersion, resolvePiExecutable } from "./pi-runner.js";
import { installHerdrPiIntegration } from "./herdr-integration.js";

export type {
  DoctorAdvisorModelCheck,
  DoctorReport,
  DoctorRoutingModelCheck,
  DoctorSubagentModelCheck,
};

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

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePathLookupExtensions(bin: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32") return [""];
  const exts = (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
  return exts.some((ext) => bin.toLowerCase().endsWith(ext.toLowerCase())) ? [""] : exts;
}

function probeBinaryOnPath(bin: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (!bin) return false;
  if (bin.includes("/") || bin.includes("\\")) {
    const target = resolve(cwd, bin);
    return resolvePathLookupExtensions(bin, env).some((ext) => isExecutableFile(`${target}${ext}`));
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  if (!pathEnv) return false;
  const candidates = resolvePathLookupExtensions(bin, env);
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const ext of candidates) {
      if (isExecutableFile(join(dir, `${bin}${ext}`))) return true;
    }
  }
  return false;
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

function collectVoiceAndWebBlockingIssues(
  webCheck?: DoctorWebCheck,
  voiceCheck?: DoctorVoiceCheck,
  translateCheck?: DoctorTranslateCheck,
): string[] {
  const issues: string[] = [];
  if (webCheck && !webCheck.ok && !webCheck.fromConfigError) {
    issues.push(`Web search: ${webCheck.error ?? "misconfigured"}`);
  }
  if (voiceCheck && !voiceCheck.ok && !voiceCheck.fromConfigError) {
    issues.push(`Voice: ${voiceCheck.error ?? "misconfigured"}`);
  }
  if (translateCheck && !translateCheck.ok && !translateCheck.fromConfigError) {
    issues.push(`Translate: ${translateCheck.error ?? "misconfigured"}`);
  }
  return issues;
}

function collectModelAndWebBlockingIssues(args: {
  subagentModelChecks: readonly DoctorSubagentModelCheck[];
  routingModelChecks: readonly DoctorRoutingModelCheck[];
  advisorModelChecks: readonly DoctorAdvisorModelCheck[];
  webCheck?: DoctorWebCheck;
  voiceCheck?: DoctorVoiceCheck;
  translateCheck?: DoctorTranslateCheck;
}): string[] {
  const issues: string[] = [];
  for (const check of args.subagentModelChecks) {
    if (!check.ok) issues.push(`Subagent model '${check.role}' (${check.model}): ${check.error ?? "unresolved"}`);
  }
  for (const check of args.routingModelChecks) {
    if (!check.ok) issues.push(`Routing model '${check.routeId}.${check.role}' (${check.model}): ${check.error ?? "unresolved"}`);
  }
  for (const check of args.advisorModelChecks) {
    if (!check.ok) issues.push(`Advisor ${check.role} (${check.model || "(unset)"}): ${check.error ?? "unresolved"}`);
  }
  return [...issues, ...collectVoiceAndWebBlockingIssues(args.webCheck, args.voiceCheck, args.translateCheck)];
}

function collectBlockingIssues(args: {
  nodeOk: boolean;
  piOk: boolean;
  trustCorrupt: boolean;
  configErrors: readonly string[];
  mcpErrors?: readonly string[];
  gates: DoctorReport["gates"];
  subagentModelChecks: readonly DoctorSubagentModelCheck[];
  routingModelChecks: readonly DoctorRoutingModelCheck[];
  advisorModelChecks: readonly DoctorAdvisorModelCheck[];
  webCheck?: DoctorWebCheck;
  voiceCheck?: DoctorVoiceCheck;
  translateCheck?: DoctorTranslateCheck;
}): string[] {
  const issues: string[] = [];
  if (!args.nodeOk) issues.push("Node.js version must be >= 22.19.0.");
  if (!args.piOk) issues.push("Pi runtime (>= 1.12.0) is unavailable.");
  if (args.trustCorrupt) issues.push("Project trust ledger (trust.json) is corrupted.");
  for (const err of args.configErrors) issues.push(`Config error: ${err}`);
  for (const err of args.mcpErrors ?? []) issues.push(`MCP config error: ${err}`);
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

function evaluateSubagentModelChecks(
  targets: readonly { role: string; model: string }[],
  registry: ModelRegistry,
): DoctorSubagentModelCheck[] {
  return targets.map((t) => {
    const resolved = resolveSubagentModel(t.model, registry);
    return resolved.ok
      ? { role: t.role, model: t.model, ok: true }
      : { role: t.role, model: t.model, ok: false, error: resolved.error };
  });
}

function evaluateRoutingModelChecks(
  targets: readonly { routeId: string; role: string; model: string }[],
  registry: ModelRegistry,
): DoctorRoutingModelCheck[] {
  return targets.map((t) => {
    const resolved = resolvePhysicalRouteModel(t.model, registry, `Route "${t.routeId}" ${t.role}`);
    return resolved.ok
      ? { routeId: t.routeId, role: t.role, model: t.model, ok: true }
      : { routeId: t.routeId, role: t.role, model: t.model, ok: false, error: resolved.error };
  });
}

function evaluateAdvisorModelChecks(
  targets: readonly { role: "model" | "summaryModel"; model: string }[],
  registry: ModelRegistry,
): DoctorAdvisorModelCheck[] {
  return targets.map((t) => {
    const label = t.role === "summaryModel" ? "Advisor summaryModel" : "Advisor";
    if (!t.model) {
      return { role: t.role, model: "", ok: false, error: "Advisor is enabled but advisor.model is not configured." };
    }
    const resolved = resolveAdvisorModel(t.model, registry, label);
    return resolved.ok
      ? { role: t.role, model: t.model, ok: true }
      : { role: t.role, model: t.model, ok: false, error: resolved.error };
  });
}

function needsDoctorModelRegistry(args: {
  targetCounts: number;
  webEnabled: WebConfig["enabled"];
  voice: VoiceConfig;
  translate: TranslateConfig;
  hasAuthOrModels: boolean;
}): boolean {
  if (args.targetCounts > 0) return true;
  if (args.voice.enabled && Boolean(args.voice.polishModel)) return true;
  if (args.translate.enabled && Boolean(args.translate.model)) return true;
  return args.hasAuthOrModels && (args.webEnabled !== false || args.voice.enabled);
}

function buildModelRegistryFailureResult(args: {
  readonly message: string;
  readonly subagentTargets: readonly { role: string; model: string }[];
  readonly routingTargets: readonly { routeId: string; role: string; model: string }[];
  readonly advisorTargets: readonly { role: "model" | "summaryModel"; model: string }[];
  readonly web: WebConfig;
  readonly voice: VoiceConfig;
  readonly translate: TranslateConfig;
  readonly configErrors: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}) {
  const { message, subagentTargets, routingTargets, advisorTargets, web, voice, translate, configErrors, env } = args;
  const baseVoice = evaluateVoiceDoctorCheck({ config: voice, configErrors, env });
  const voiceCheck = voice.enabled && voice.polishModel && baseVoice.ok
    ? { ...baseVoice, status: "error" as const, ok: false, polishModel: voice.polishModel, polishModelOk: false, polishModelError: message, error: message }
    : baseVoice;
  const baseTranslate = evaluateTranslateDoctorCheck({ config: translate, configErrors });
  const translateCheck = translate.enabled && translate.model && baseTranslate.ok
    ? { ...baseTranslate, status: "error" as const, ok: false, model: translate.model, modelOk: false, modelError: message, error: message }
    : baseTranslate;
  return {
    subagentModelChecks: subagentTargets.map((t) => ({ role: t.role, model: t.model, ok: false, error: message })),
    routingModelChecks: routingTargets.map((t) => ({ routeId: t.routeId, role: t.role, model: t.model, ok: false, error: message })),
    advisorModelChecks: advisorTargets.map((t) => ({ role: t.role, model: t.model, ok: false, error: message })),
    webCheck: evaluateWebDoctorCheck(web, configErrors, undefined, env),
    voiceCheck,
    translateCheck,
  };
}

async function checkConfiguredModels(
  teaHome: string,
  subagents: SubagentsConfig,
  routing: RoutingConfig,
  advisor: AdvisorConfig,
  web: WebConfig,
  voice: VoiceConfig,
  translate: TranslateConfig,
  configErrors: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{
  subagentModelChecks: DoctorSubagentModelCheck[];
  routingModelChecks: DoctorRoutingModelCheck[];
  advisorModelChecks: DoctorAdvisorModelCheck[];
  webCheck: DoctorWebCheck;
  voiceCheck: DoctorVoiceCheck;
  translateCheck: DoctorTranslateCheck;
}> {
  const subagentTargets = collectConfiguredSubagentModels(subagents);
  const routingTargets = collectRoutingDoctorTargets(routing);
  const advisorTargets = collectAdvisorDoctorTargets(advisor);
  const authPath = join(teaHome, "auth.json");
  const modelsPath = join(teaHome, "models.json");
  const modelsStorePath = join(teaHome, "models-store.json");
  const hasAuthFile = existsSync(authPath);
  const hasModelsFile = existsSync(modelsPath);
  const hasModelsStoreFile = existsSync(modelsStorePath);
  const needsRegistry = needsDoctorModelRegistry({
    targetCounts: subagentTargets.length + routingTargets.length + advisorTargets.length,
    webEnabled: web.enabled,
    voice,
    translate,
    hasAuthOrModels: hasAuthFile || hasModelsFile,
  });
  if (!needsRegistry) {
    return {
      subagentModelChecks: [], routingModelChecks: [], advisorModelChecks: [],
      webCheck: evaluateWebDoctorCheck(web, configErrors, undefined, env),
      voiceCheck: evaluateVoiceDoctorCheck({ config: voice, configErrors, env }),
      translateCheck: evaluateTranslateDoctorCheck({ config: translate, configErrors }),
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
    try {
      const registry = new ModelRegistry(runtime);
      return {
        subagentModelChecks: evaluateSubagentModelChecks(subagentTargets, registry),
        routingModelChecks: evaluateRoutingModelChecks(routingTargets, registry),
        advisorModelChecks: evaluateAdvisorModelChecks(advisorTargets, registry),
        webCheck: evaluateWebDoctorCheck(web, configErrors, registry, env),
        voiceCheck: evaluateVoiceDoctorCheck({ config: voice, configErrors, registry, env }),
        translateCheck: evaluateTranslateDoctorCheck({ config: translate, configErrors, registry }),
      };
    } finally {
      await runtime.dispose();
    }
  } catch (err) {
    return buildModelRegistryFailureResult({
      message: err instanceof Error ? err.message : String(err),
      subagentTargets, routingTargets, advisorTargets, web, voice, translate, configErrors, env,
    });
  }
}

function probePiRuntime(teaHome: string, cwd: string, env: NodeJS.ProcessEnv): DoctorReport["pi"] {
  const piExec = resolvePiExecutable(env);
  if (piExec.source === "bundled" && existsSync(piExec.displayPath)) {
    const bundledVersion = readBundledPiVersion();
    if (bundledVersion) {
      return {
        source: piExec.source,
        path: piExec.displayPath,
        version: bundledVersion,
        ok: isVersionAtLeast(bundledVersion, [1, 12, 0]),
      };
    }
  }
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
    ok: version !== null && isVersionAtLeast(version, [1, 12, 0]),
  };
}

function probeBundledTools(cwd: string, env: NodeJS.ProcessEnv): DoctorReport["bundledTools"] {
  const probe = (tool: "tea-mcp" | "tea-guard" | "tea-memory" | "tea-workflow") => {
    const resolved = resolveBundledToolBinary(tool, env);
    if (!resolved) return { available: false };
    const available = resolved.source === "bundled-native" ? true : probeBinaryOnPath(resolved.command, cwd, env);
    return { available, source: resolved.source };
  };
  const lensResolved = resolveTeaLensExecutable(env);
  const teaLens = lensResolved
    ? {
        available:
          lensResolved.source === "bundled-native" || lensResolved.source === "path"
            ? true
            : probeBinaryOnPath(lensResolved.command, cwd, env),
        source: lensResolved.source,
      }
    : { available: false };
  return {
    teaMcp: probe("tea-mcp"),
    teaGuard: probe("tea-guard"),
    teaMemory: probe("tea-memory"),
    teaWorkflow: probe("tea-workflow"),
    teaLens,
  };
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
  advisor: AdvisorConfig;
  web: WebConfig;
  voice: VoiceConfig;
  translate: TranslateConfig;
} {
  const teaHome = resolveTeaHome(env);
  const nodeVersion = process.versions.node;
  const nodeOk = isVersionAtLeast(nodeVersion, [22, 19, 0]);
  const pi = probePiRuntime(teaHome, cwd, env);
  const { effective, sources, warnings: configWarnings, errors: configErrors } = resolveEffectiveConfig(teaHome, cwd, env);
  const ledgerInfo = listTrustedProjects(teaHome);
  const probeEnv = withBundledToolsPath(env, effective.bundledExtensions);
  const gates = buildGateReports(effective.gates, teaHome, cwd, probeEnv);
  const mcp = inspectDoctorMcp(teaHome, cwd);
  const blockingIssues = collectBlockingIssues({
    nodeOk,
    piOk: pi.ok,
    trustCorrupt: ledgerInfo.corrupt,
    configErrors,
    mcpErrors: mcp.errors,
    gates,
    subagentModelChecks: [],
    routingModelChecks: [],
    advisorModelChecks: [],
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
    bundledTools: (() => {
      const tools = probeBundledTools(cwd, env);
      const workspace = inspectDoctorLensWorkspace(teaHome, cwd, env, effective.bundledExtensions.teaLens !== false);
      return workspace ? { ...tools, teaLens: { ...tools.teaLens, workspace } } : tools;
    })(),
    mcp,
    config: { sources, warnings: configWarnings, errors: configErrors },
    promptSuggestion: buildDoctorPromptSuggestionReport(effective.promptSuggestion, env),
    mounts: buildDoctorMountsReport(effective, cwd),
    guardrails: {
      readonly: effective.guardrails.readonly,
      gitWriteAuth: effective.guardrails.gitWriteAuth,
      secretDrop: effective.guardrails.secretDrop,
      protectedPathsCount: effective.guardrails.protectedPaths?.length ?? 0,
      prefixRulesCount: effective.guardrails.prefixRules?.length ?? 0,
    },
    gates,
    subagentModelChecks: [],
    routingModelChecks: [],
    advisorModelChecks: [],
    webCheck: evaluateWebDoctorCheck(effective.web, configErrors, undefined, env),
    voiceCheck: evaluateVoiceDoctorCheck({ config: effective.voice, configErrors, env }),
    translateCheck: evaluateTranslateDoctorCheck({ config: effective.translate, configErrors }),
    trustLedger: { entriesCount: ledgerInfo.entries.filter((e) => e.decision).length, corrupt: ledgerInfo.corrupt },
  };
  return { report, teaHome, subagents: effective.subagents, routing: effective.routing, advisor: effective.advisor, web: effective.web, voice: effective.voice, translate: effective.translate };
}

export function buildDoctorReport(cwd: string, env: NodeJS.ProcessEnv = process.env): DoctorReport {
  return buildDoctorReportInternal(cwd, env).report;
}

export async function buildDoctorReportAsync(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<DoctorReport> {
  const { report, teaHome, subagents, routing, advisor, web, voice, translate } = buildDoctorReportInternal(cwd, env);
  const { subagentModelChecks, routingModelChecks, advisorModelChecks, webCheck, voiceCheck, translateCheck } = await checkConfiguredModels(
    teaHome, subagents, routing, advisor, web, voice, translate, report.config.errors, env,
  );
  const blockingIssues = collectBlockingIssues({
    nodeOk: report.node.ok, piOk: report.pi.ok, trustCorrupt: report.trustLedger.corrupt,
    configErrors: report.config.errors, mcpErrors: report.mcp.errors, gates: report.gates,
    subagentModelChecks, routingModelChecks, advisorModelChecks, webCheck, voiceCheck, translateCheck,
  });
  return { ...report, subagentModelChecks, routingModelChecks, advisorModelChecks, webCheck, voiceCheck, translateCheck, blockingIssues, ok: blockingIssues.length === 0 };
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
