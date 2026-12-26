import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import type { WorkflowParamFieldSpec } from "../../core/workflow/launch-plan.js";
import {
  type CompiledTwlWorkflow,
  coerceSingleTwlParam,
  coerceTwlRequestParams,
} from "../../core/workflow/twl-cli.js";

export type FieldPromptOutcome =
  | { readonly status: "value"; readonly value: unknown }
  | { readonly status: "cleared" }
  | { readonly status: "cancelled" };

type SheetAction =
  | { readonly kind: "start" }
  | { readonly kind: "scope" }
  | { readonly kind: "cancel" }
  | { readonly kind: "field"; readonly field: WorkflowParamFieldSpec };

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ").trim();
}

function notifySafe(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
  ctx.ui.notify(sanitizeCardText(message), level);
}

export function isMissingFieldValue(
  field: WorkflowParamFieldSpec,
  values: Readonly<Record<string, unknown>>,
): boolean {
  if (!field.required || field.hasDefault) return false;
  const val = values[field.key];
  return val === undefined || val === "";
}

export async function promptSingleFieldOnce(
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

export async function promptSingleFieldWithRetry(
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

function buildFlowTitle(name: string, ir: CompiledTwlWorkflow): string {
  const safeName = sanitizeSingleLine(name);
  const nodeIds = Object.keys(ir.nodes ?? {}).map(sanitizeSingleLine);
  if (nodeIds.length === 0) return `Launch workflow: ${safeName}`;
  const flow = nodeIds.length <= 4 ? nodeIds.join(" -> ") : `${nodeIds.slice(0, 3).join(" -> ")} -> ... (+${nodeIds.length - 3})`;
  return `Launch workflow: ${safeName} (${flow})`;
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

export async function runWorkflowLaunchSheet(args: {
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
