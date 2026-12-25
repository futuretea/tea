import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveMountedAgents } from "../../core/agent-cards.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { expandMountPacks } from "../../core/mounts.js";
import { discoverUnifiedSessionSkills } from "../../core/native-skills.js";
import { verifyProjectTrust } from "../../core/trust-ledger.js";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import {
  type DiscoveredWorkflow,
  readWorkflowSourceText,
  resolveWorkflowByName,
} from "../../core/workflow/catalog.js";
import {
  type WorkflowParamFieldSpec,
  buildWorkflowParamFields,
  extractWorkflowRunTarget,
  parseWorkflowRunArgs,
} from "../../core/workflow/launch-plan.js";
import {
  buildWorkflowRunKickoffPrompt,
  formatWorkflowLaunchConfirmCard,
} from "../../core/workflow/preview-render.js";
import { type WorkflowRunSnapshot, readWorkflowRunSnapshot } from "../../core/workflow/run-snapshot.js";
import {
  type CompiledTwlWorkflow,
  coerceSingleTwlParam,
  coerceTwlRequestParams,
  compileTwlFileAsync,
  generateSafeRunId,
  runTwlCommandAsync,
  validateRunsDirSafety,
  withTempTwlFileAsync,
} from "../../core/workflow/twl-cli.js";
import { isSessionPlanReadonlyActive } from "../plan/plan-state.js";
import { readSessionReadonlyMode } from "../session/branch-state.js";
import { type WorkflowObserverController, readSessionWorkflowRunPath } from "./active-run-state.js";

export type WorkflowMutationGuardResult =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly ruleId: "guard-plan-readonly" | "guard-readonly"; readonly reason: string };

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ").trim();
}

function notifySafe(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
  ctx.ui.notify(sanitizeCardText(message), level);
}

export function checkWorkflowMutationGuard(
  actionLabel: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): WorkflowMutationGuardResult {
  if (isSessionPlanReadonlyActive(ctx, env)) {
    return {
      blocked: true,
      ruleId: "guard-plan-readonly",
      reason: `[guard-plan-readonly] Blocked ${actionLabel} while Plan mode is active. Approve or exit /plan first.`,
    };
  }
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  if (effective.guardrails.readonly) {
    return {
      blocked: true,
      ruleId: "guard-readonly",
      reason: `[guard-readonly] Blocked ${actionLabel} while read-only mode is enabled by configuration (guardrails.readonly). Update tea.config.json/tea.local.json first.`,
    };
  }
  if (readSessionReadonlyMode(ctx)) {
    return {
      blocked: true,
      ruleId: "guard-readonly",
      reason: `[guard-readonly] Blocked ${actionLabel} while read-only mode is enabled. Run /readonly off first.`,
    };
  }
  return { blocked: false };
}

async function compileCatalogEntry(
  entry: DiscoveredWorkflow,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ ok: true; ir: CompiledTwlWorkflow } | { ok: false; error: string }> {
  if (entry.filePath) {
    return await compileTwlFileAsync(entry.filePath, cwd, env, signal);
  }
  const text = readWorkflowSourceText(entry);
  if (!text) return { ok: false, error: `Unable to read workflow source for "${entry.name}".` };
  return await withTempTwlFileAsync(`${entry.name}.twl`, text, (tmp) => compileTwlFileAsync(tmp, cwd, env, signal));
}

type PreparedLaunchGate =
  | {
      readonly ok: true;
      readonly entry: DiscoveredWorkflow;
      readonly ir: CompiledTwlWorkflow;
      readonly effective: ReturnType<typeof resolveEffectiveConfigCached>["effective"];
      readonly teaHome: string;
    }
  | { readonly ok: false; readonly error: string; readonly level: "warning" | "error" };

async function prepareWorkflowLaunchGate(
  workflowName: string,
  actionLabel: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<PreparedLaunchGate> {
  const guard = checkWorkflowMutationGuard(actionLabel, ctx, env);
  if (guard.blocked) return { ok: false, error: guard.reason, level: "warning" };

  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  const expanded = expandMountPacks(effective.mounts, ctx.cwd);
  const entry = resolveWorkflowByName(workflowName, { cwd: ctx.cwd, teaHome, packWorkflowDirs: expanded.workflows });
  if (!entry) return { ok: false, error: `Workflow "${sanitizeSingleLine(workflowName)}" not found. Run /wf list to see available workflows.`, level: "error" };
  const compiled = await compileCatalogEntry(entry, ctx.cwd, env, signal);
  if (!compiled.ok) return { ok: false, error: `Failed to compile workflow "${sanitizeSingleLine(entry.name)}":\n${compiled.error}`, level: "error" };
  const runsDirCheck = validateRunsDirSafety(compiled.ir.runs_dir, ctx.cwd, effective.guardrails.protectedPaths);
  if (!runsDirCheck.ok) return { ok: false, error: sanitizeSingleLine(runsDirCheck.error), level: "error" };
  if (entry.source === "project" && !ctx.hasUI && verifyProjectTrust(teaHome, ctx.cwd).status !== "trusted") {
    return { ok: false, error: "Project workflow blocked in non-TUI mode until project is trusted (run 'tea trust approve').", level: "error" };
  }
  return { ok: true, entry, ir: compiled.ir, effective, teaHome };
}

function buildConfirmCard(
  gate: Extract<PreparedLaunchGate, { ok: true }>,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  scope: readonly string[],
  params: Readonly<Record<string, unknown>>,
): string {
  const unified = discoverUnifiedSessionSkills({ mountsConfig: gate.effective.mounts, cwd: ctx.cwd, teaHome: gate.teaHome, env });
  const mountedSkillNames = new Set(unified.byName.keys());
  const mountedAgents = resolveMountedAgents(
    gate.effective.mounts.agents,
    gate.effective.subagents,
    ctx.cwd,
    undefined,
    gate.effective.mounts.packs,
  ).agents;
  return formatWorkflowLaunchConfirmCard({
    name: gate.entry.name,
    ir: gate.ir,
    sourceLabel: gate.entry.source,
    savePath: gate.entry.filePath,
    mountedSkillNames,
    mountedAgents,
    scope,
    params,
  });
}

type FieldPromptOutcome =
  | { readonly status: "value"; readonly value: unknown }
  | { readonly status: "cleared" }
  | { readonly status: "cancelled" };

async function promptSingleFieldOnce(
  field: WorkflowParamFieldSpec,
  ctx: ExtensionContext,
  options: { allowEmptyClear: boolean; signal?: AbortSignal },
): Promise<FieldPromptOutcome | { readonly status: "invalid"; readonly error: string }> {
  const safeKey = sanitizeSingleLine(field.key);
  const safeType = sanitizeSingleLine(field.typeLabel);
  if (options.signal?.aborted) return { status: "cancelled" };

  let raw: string | undefined;
  if (field.kind === "enum" && field.enumValues?.length && typeof ctx.ui.select === "function") {
    const cleanValues = field.enumValues.map(sanitizeSingleLine);
    raw = await ctx.ui.select(`Workflow parameter: ${safeKey} (${safeType})`, cleanValues, { signal: options.signal });
  } else if (field.kind === "bool" && typeof ctx.ui.select === "function") {
    raw = await ctx.ui.select(`Workflow parameter: ${safeKey} (bool)`, ["true", "false"], { signal: options.signal });
  } else {
    raw = await ctx.ui.input(`Workflow parameter: ${safeKey} (${safeType})`, `Enter ${safeKey}`, { signal: options.signal });
  }

  if (raw === undefined || options.signal?.aborted) return { status: "cancelled" };
  const trimmed = raw.trim();
  if (!trimmed) {
    if (options.allowEmptyClear && (!field.required || field.hasDefault)) return { status: "cleared" };
    if (options.allowEmptyClear) return { status: "invalid", error: `Parameter "${safeKey}" is required.` };
    return { status: "cancelled" };
  }
  const coerced = coerceSingleTwlParam(field.key, trimmed, field.rawType);
  return coerced.ok ? { status: "value", value: coerced.value } : { status: "invalid", error: coerced.error };
}

async function promptSingleFieldWithRetry(
  field: WorkflowParamFieldSpec,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<FieldPromptOutcome> {
  while (!signal?.aborted) {
    const outcome = await promptSingleFieldOnce(field, ctx, { allowEmptyClear: false, signal });
    if (outcome.status !== "invalid") return outcome;
    notifySafe(ctx, outcome.error, "warning");
  }
  return { status: "cancelled" };
}

function formatFieldSheetLabel(field: WorkflowParamFieldSpec, explicitValues: Readonly<Record<string, unknown>>): string {
  const safeKey = sanitizeSingleLine(field.key);
  const safeType = sanitizeSingleLine(field.typeLabel);
  if (Object.hasOwn(explicitValues, field.key) && explicitValues[field.key] !== undefined) {
    return `${safeKey} (${safeType}): ${sanitizeSingleLine(JSON.stringify(explicitValues[field.key]))}`;
  }
  if (field.hasDefault) {
    return `${safeKey} (${safeType}): ${sanitizeSingleLine(JSON.stringify(field.defaultValue))} (default)`;
  }
  return field.required ? `[REQUIRED] ${safeKey} (${safeType}): (missing)` : `${safeKey} (${safeType}): (optional)`;
}

type SheetAction =
  | { readonly kind: "start" }
  | { readonly kind: "scope" }
  | { readonly kind: "cancel" }
  | { readonly kind: "field"; readonly field: WorkflowParamFieldSpec };

function buildFlowTitle(name: string, ir: CompiledTwlWorkflow): string {
  const safeName = sanitizeSingleLine(name);
  const nodeIds = Object.keys(ir.nodes ?? {}).map(sanitizeSingleLine);
  if (nodeIds.length === 0) return `Launch workflow: ${safeName}`;
  const flow = nodeIds.length <= 4 ? nodeIds.join(" -> ") : `${nodeIds.slice(0, 3).join(" -> ")} -> ... (+${nodeIds.length - 3})`;
  return `Launch workflow: ${safeName} (${flow})`;
}

function isMissingFieldValue(field: WorkflowParamFieldSpec, values: Readonly<Record<string, unknown>>): boolean {
  if (!field.required || field.hasDefault) return false;
  const val = values[field.key];
  return val === undefined || val === "";
}

function buildLaunchSheetMenu(
  name: string,
  fields: readonly WorkflowParamFieldSpec[],
  values: Readonly<Record<string, unknown>>,
  scope: readonly string[],
): { options: string[]; actionMap: Map<string, SheetAction>; missingRequired: WorkflowParamFieldSpec[] } {
  const missingRequired = fields.filter((f) => isMissingFieldValue(f, values));
  const actionMap = new Map<string, SheetAction>();
  const options: string[] = [];
  const addOption = (label: string, action: SheetAction) => {
    let unique = label;
    while (actionMap.has(unique)) unique = `${unique} `;
    actionMap.set(unique, action);
    options.push(unique);
  };
  if (missingRequired.length === 0) addOption(`▶ Start workflow (${sanitizeSingleLine(name)})`, { kind: "start" });
  for (const field of fields) addOption(formatFieldSheetLabel(field, values), { kind: "field", field });
  addOption(`Scope: ${scope.map(sanitizeSingleLine).join(", ")}`, { kind: "scope" });
  addOption("Cancel", { kind: "cancel" });
  return { options, actionMap, missingRequired };
}

async function runWorkflowLaunchSheet(args: {
  name: string;
  ir: CompiledTwlWorkflow;
  fields: readonly WorkflowParamFieldSpec[];
  initialValues: Record<string, unknown>;
  initialScope: string[];
  ctx: ExtensionContext;
}): Promise<{ ok: true; params: Record<string, unknown>; scope: string[] } | { ok: false; missingKey?: string }> {
  const values: Record<string, unknown> = { ...args.initialValues };
  let scope = args.initialScope.length > 0 ? [...args.initialScope] : ["."];
  const signal = args.ctx.signal;
  const title = buildFlowTitle(args.name, args.ir);

  while (!signal?.aborted) {
    const { options, actionMap, missingRequired } = buildLaunchSheetMenu(args.name, args.fields, values, scope);
    const picked = await args.ctx.ui.select(title, options, { signal });
    const action = picked ? actionMap.get(picked) : undefined;
    if (!action || action.kind === "cancel" || signal?.aborted) {
      return { ok: false, missingKey: missingRequired[0]?.key };
    }
    if (action.kind === "start") {
      const coerced = coerceTwlRequestParams(values, args.ir.request);
      if (coerced.ok) return { ok: true, params: coerced.params, scope };
      notifySafe(args.ctx, coerced.error, "warning");
      continue;
    }
    if (action.kind === "scope") {
      const edited = await args.ctx.ui.input(
        "Workflow write scope (comma-separated repo-relative paths)",
        scope.map(sanitizeSingleLine).join(", "),
        { signal },
      );
      if (edited !== undefined) {
        const next = edited.split(",").map((s) => s.trim()).filter(Boolean);
        scope = next.length > 0 ? next : ["."];
      }
      continue;
    }
    const outcome = await promptSingleFieldOnce(action.field, args.ctx, { allowEmptyClear: true, signal });
    if (outcome.status === "value") values[action.field.key] = outcome.value;
    else if (outcome.status === "cleared") delete values[action.field.key];
    else if (outcome.status === "invalid") notifySafe(args.ctx, outcome.error, "warning");
  }
  return { ok: false };
}

async function initWorkflowRunCore(args: {
  entry: DiscoveredWorkflow;
  requestPayload: Record<string, unknown>;
  ctx: ExtensionContext;
  observer: WorkflowObserverController;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{ ok: true; snap: WorkflowRunSnapshot; runDirRel: string } | { ok: false; error: string }> {
  const runId = generateSafeRunId(args.entry.name);
  const runInitWithFile = async (wfFile: string) =>
    await runTwlCommandAsync(
      [
        "init",
        `--workflow=${wfFile}`,
        `--repo-root=${args.ctx.cwd}`,
        `--run-id=${runId}`,
        `--request=${JSON.stringify(args.requestPayload)}`,
        "--begin-next",
        "--json",
      ],
      { cwd: args.ctx.cwd, env: args.env, signal: args.signal },
    );

  const initRes = args.entry.filePath
    ? await runInitWithFile(args.entry.filePath)
    : await withTempTwlFileAsync(`${args.entry.name}.twl`, readWorkflowSourceText(args.entry) ?? "", runInitWithFile);
  if (!initRes.ok) {
    return { ok: false, error: `Failed to initialize workflow "${sanitizeSingleLine(args.entry.name)}": ${initRes.error}` };
  }
  const runRef = typeof initRes.data?.run_ref === "string" ? initRes.data.run_ref : "";
  if (!runRef) return { ok: false, error: "tea-workflow init succeeded but returned no run_ref." };
  const absRunPath = isAbsolute(runRef) ? resolve(runRef) : resolve(args.ctx.cwd, runRef);
  const snap = args.observer.pinRun(args.ctx, absRunPath, false);
  if (!snap) {
    return { ok: false, error: `Workflow initialized at ${sanitizeSingleLine(absRunPath)}, but snapshot could not be loaded.` };
  }
  return { ok: true, snap, runDirRel: `${snap.runsDir}/${snap.workflowId}/${snap.runId}` };
}

function validatePreSuppliedCliParams(
  rawParams: Readonly<Record<string, string>>,
  ir: CompiledTwlWorkflow,
): { ok: true; coerced: Record<string, unknown> } | { ok: false; error: string } {
  const types = ir.request?.types ?? {};
  const coerced: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(rawParams)) {
    const res = coerceSingleTwlParam(key, rawVal, types[key]);
    if (!res.ok) return res;
    coerced[key] = res.value;
  }
  return { ok: true, coerced };
}

function finalizeHeadlessParams(
  missingRequired: readonly WorkflowParamFieldSpec[],
  coercedProvided: Record<string, unknown>,
  ir: CompiledTwlWorkflow,
  scope: string[],
): { ok: true; params: Record<string, unknown>; scope: string[] } | { ok: false; error?: string } {
  const first = missingRequired[0];
  if (first) {
    const key = sanitizeSingleLine(first.key);
    return { ok: false, error: `Missing required parameter "${key}" (${sanitizeSingleLine(first.typeLabel)}). Pass ${key}=<value>.` };
  }
  const final = coerceTwlRequestParams(coercedProvided, ir.request);
  return final.ok ? { ok: true, params: final.params, scope } : { ok: false, error: final.error };
}

async function resolveCommandLaunchParams(args: {
  gate: Extract<PreparedLaunchGate, { ok: true }>;
  coercedProvided: Record<string, unknown>;
  initialScope: string[];
  preferLaunchSheet: boolean;
  ctx: ExtensionContext;
}): Promise<{ ok: true; params: Record<string, unknown>; scope: string[] } | { ok: false; error?: string }> {
  const fields = buildWorkflowParamFields(args.gate.ir.request);
  const missingRequired = fields.filter((f) => isMissingFieldValue(f, args.coercedProvided));
  if (!args.ctx.hasUI) {
    return finalizeHeadlessParams(missingRequired, args.coercedProvided, args.gate.ir, args.initialScope);
  }

  const wantsSheet = (args.preferLaunchSheet && fields.length > 0) || missingRequired.length >= 2;
  if (wantsSheet && typeof args.ctx.ui.select === "function") {
    const sheet = await runWorkflowLaunchSheet({
      name: args.gate.entry.name,
      ir: args.gate.ir,
      fields,
      initialValues: args.coercedProvided,
      initialScope: args.initialScope,
      ctx: args.ctx,
    });
    if (sheet.ok) return sheet;
    const error = sheet.missingKey ? `Cancelled: missing required parameter "${sanitizeSingleLine(sheet.missingKey)}".` : undefined;
    return { ok: false, error };
  }

  const filled = { ...args.coercedProvided };
  for (const field of missingRequired) {
    const outcome = await promptSingleFieldWithRetry(field, args.ctx, args.ctx.signal);
    if (outcome.status !== "value") {
      return { ok: false, error: `Cancelled: missing required parameter "${sanitizeSingleLine(field.key)}".` };
    }
    filled[field.key] = outcome.value;
  }
  const final = coerceTwlRequestParams(filled, args.gate.ir.request);
  return final.ok ? { ok: true, params: final.params, scope: args.initialScope } : { ok: false, error: final.error };
}

export async function launchWorkflowFromCommand(args: {
  pi: ExtensionAPI;
  rawRest: string;
  ctx: ExtensionContext;
  observer: WorkflowObserverController;
  env: NodeJS.ProcessEnv;
  preferLaunchSheet?: boolean;
}): Promise<void> {
  const { target, restTokens } = extractWorkflowRunTarget(args.rawRest);
  if (!target) {
    notifySafe(args.ctx, 'Usage: /wf run <name> [goal text | scope=src,docs param=value ...]', "warning");
    return;
  }

  const gate = await prepareWorkflowLaunchGate(target, "start a workflow run", args.ctx, args.env, args.ctx.signal);
  if (!gate.ok) { notifySafe(args.ctx, gate.error, gate.level); return; }

  const parsed = parseWorkflowRunArgs(restTokens, gate.ir.request);
  if (!parsed.ok) { notifySafe(args.ctx, parsed.error, "error"); return; }

  const preValidated = validatePreSuppliedCliParams(parsed.params, gate.ir);
  if (!preValidated.ok) { notifySafe(args.ctx, sanitizeSingleLine(preValidated.error), "error"); return; }

  const resolved = await resolveCommandLaunchParams({
    gate,
    coercedProvided: preValidated.coerced,
    initialScope: parsed.scope && parsed.scope.length > 0 ? parsed.scope : ["."],
    preferLaunchSheet: Boolean(args.preferLaunchSheet),
    ctx: args.ctx,
  });
  if (!resolved.ok) {
    if (resolved.error) notifySafe(args.ctx, resolved.error, "warning");
    return;
  }

  if (gate.entry.source === "project" && args.ctx.hasUI) {
    const card = buildConfirmCard(gate, args.ctx, args.env, resolved.scope, resolved.params);
    const approved = await args.ctx.ui.confirm("Run repository workflow?", card, {
      blockedKind: "permission",
      signal: args.ctx.signal,
    });
    if (!approved) { notifySafe(args.ctx, "Workflow run cancelled.", "info"); return; }
  }

  const sessionId = args.ctx.sessionManager.getSessionId?.() ?? "session";
  const initialized = await initWorkflowRunCore({
    entry: gate.entry,
    requestPayload: { owner: `tea-coordinator:${sessionId}`, scope: resolved.scope, params: resolved.params },
    ctx: args.ctx,
    observer: args.observer,
    env: args.env,
    signal: args.ctx.signal,
  });
  if (!initialized.ok) { notifySafe(args.ctx, initialized.error, "error"); return; }

  args.pi.sendUserMessage(
    buildWorkflowRunKickoffPrompt({
      workflowId: initialized.snap.workflowId,
      runPath: initialized.snap.runPath,
      snapshot: initialized.snap,
      runDirRel: initialized.runDirRel,
    }),
    { deliverAs: "followUp" },
  );
}

function toolResult(text: string, details: Record<string, unknown> = {}, isError = false) {
  return { content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}) };
}

function normalizeToolStartScope(rawScope: readonly string[] | undefined): string[] {
  if (!Array.isArray(rawScope)) return ["."];
  const cleaned = rawScope.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean);
  return cleaned.length > 0 ? cleaned : ["."];
}

function findTrackedActiveRunError(ctx: ExtensionContext, observer: WorkflowObserverController): string | null {
  const tracked = observer.getTrackedPath() ?? readSessionWorkflowRunPath(ctx).runPath;
  const existing = tracked ? readWorkflowRunSnapshot(tracked) : null;
  if (!existing || (existing.status !== "active" && existing.status !== "blocked")) return null;
  return `[workflow_step] Active workflow run "${sanitizeSingleLine(existing.workflowId)}" (${sanitizeSingleLine(existing.runId)}) is already tracked. Finish, stop, or /wf detach it before starting another run.`;
}

async function authorizeWorkflowStartTool(args: {
  gate: Extract<PreparedLaunchGate, { ok: true }>;
  scope: readonly string[];
  params: Readonly<Record<string, unknown>>;
  confirmed?: boolean;
  ctx: ExtensionContext;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{ ok: true } | { ok: false; text: string; cancelled?: boolean }> {
  if (args.ctx.hasUI) {
    const card = buildConfirmCard(args.gate, args.ctx, args.env, args.scope, args.params);
    const approved = await args.ctx.ui.confirm("Start workflow run?", card, {
      blockedKind: "permission",
      signal: args.signal,
    });
    return approved ? { ok: true } : { ok: false, text: "[workflow_step] Workflow start cancelled by user.", cancelled: true };
  }
  return args.confirmed === true
    ? { ok: true }
    : { ok: false, text: "[workflow_step] Headless workflow start requires explicit confirmed=true after user approval." };
}

export async function handleWorkflowStartToolAction(args: {
  params: { workflow?: string; params?: Record<string, unknown>; scope?: string[]; confirmed?: boolean };
  ctx: ExtensionContext;
  observer: WorkflowObserverController;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  if (!args.observer.isEnabled(args.ctx.cwd)) {
    return toolResult("[workflow_step] Bundled tea-workflow is disabled.", { mutated: false }, true);
  }
  const activeRunError = findTrackedActiveRunError(args.ctx, args.observer);
  if (activeRunError) return toolResult(activeRunError, { mutated: false }, true);

  const workflowName = args.params.workflow?.trim();
  if (!workflowName) {
    return toolResult('[workflow_step] action="start" requires a non-empty workflow name.', { mutated: false }, true);
  }
  const effectiveSignal = args.signal ?? args.ctx.signal;
  const gate = await prepareWorkflowLaunchGate(workflowName, 'workflow_step(action="start")', args.ctx, args.env, effectiveSignal);
  if (!gate.ok) return toolResult(`[workflow_step] ${gate.error}`, { mutated: false }, true);

  const coerced = coerceTwlRequestParams(args.params.params ?? {}, gate.ir.request);
  if (!coerced.ok) return toolResult(`[workflow_step] ${sanitizeSingleLine(coerced.error)}`, { mutated: false }, true);

  const scope = normalizeToolStartScope(args.params.scope);
  const auth = await authorizeWorkflowStartTool({
    gate,
    scope,
    params: coerced.params,
    confirmed: args.params.confirmed,
    ctx: args.ctx,
    env: args.env,
    signal: effectiveSignal,
  });
  if (!auth.ok) {
    return toolResult(auth.text, { mutated: false, ...(auth.cancelled ? { cancelled: true } : {}) }, true);
  }

  const sessionId = args.ctx.sessionManager.getSessionId?.() ?? "session";
  const initialized = await initWorkflowRunCore({
    entry: gate.entry,
    requestPayload: { owner: `tea-coordinator:${sessionId}`, scope, params: coerced.params },
    ctx: args.ctx,
    observer: args.observer,
    env: args.env,
    signal: effectiveSignal,
  });
  if (!initialized.ok) return toolResult(`[workflow_step] ${initialized.error}`, { mutated: false }, true);

  const kickoff = buildWorkflowRunKickoffPrompt({
    workflowId: initialized.snap.workflowId,
    runPath: initialized.snap.runPath,
    snapshot: initialized.snap,
    runDirRel: initialized.runDirRel,
  });
  return toolResult(kickoff, {
    mutated: false,
    runPath: initialized.snap.runPath,
    workflowId: initialized.snap.workflowId,
    runId: initialized.snap.runId,
    revision: initialized.snap.revision,
    status: initialized.snap.status,
  });
}
