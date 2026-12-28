import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type ToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { TeaLensClient, TeaLensError } from "../../../core/config/lens/client.js";
import { formatLensToolResult } from "../../../core/config/lens/format.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import { isSessionPlanReadonlyActive } from "../../plan/plan-state.js";
import { readSessionReadonlyMode } from "../branch-state.js";

export const LENS_TOOL_NAME = "lens";

export const LensToolParams = Type.Object({
  action: Type.Union([
    Type.Literal("outline"),
    Type.Literal("inspect"),
    Type.Literal("impact"),
    Type.Literal("check"),
    Type.Literal("rename"),
  ], {
    description: "Operation: outline (fast L1 AST map), inspect (symbol definition+sig+refs), impact (grouped callers/impls/tests), check (delta or workspace diagnostics), or rename (dry-run by default; apply=true writes atomically).",
  }),
  target: Type.Optional(Type.String({ description: "Symbol target for inspect/impact/rename (e.g. `src/auth.ts::AuthService.verify` or unique bare `Symbol`)." })),
  path: Type.Optional(Type.String({ description: "File or directory path for outline (defaults to `.`)." })),
  files: Type.Optional(Type.Array(Type.String(), { description: "File paths for check (defaults to modified git files)." })),
  new_name: Type.Optional(Type.String({ description: "Replacement identifier name for rename." })),
  apply: Type.Optional(Type.Boolean({ description: "For rename: write edits atomically to disk (defaults to false dry-run preview)." })),
  force: Type.Optional(Type.Boolean({ description: "For rename with apply=true: allow partial/warming confidence (protected paths are never bypassed)." })),
  expected_plan_hash: Type.Optional(Type.String({ description: "For rename with apply=true: preview plan_hash to reject concurrent drift." })),
  delta: Type.Optional(Type.Boolean({ description: "For check: report introduced/resolved diagnostics since previous check in this session." })),
  dependents: Type.Optional(Type.Boolean({ description: "For check: also check local L1 dependent files." })),
  workspace: Type.Optional(Type.Boolean({ description: "For check: run native project compilers (go build / tsc / cargo check)." })),
  exported: Type.Optional(Type.Boolean({ description: "For outline: include exported/public symbols only." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max items per group/file." })),
});

export interface LensToolDeps {
  readonly getClient: () => TeaLensClient;
  readonly getSessionId: () => string;
  readonly env: NodeJS.ProcessEnv;
  readonly onDiagnosticsObserved?: (errorCount: number, backend?: string) => void;
}

function makeToolError(message: string): { content: [{ type: "text"; text: string }]; details: { isError: true }; isError: true } {
  const safe = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(message).text);
  return { content: [{ type: "text", text: safe }], details: { isError: true }, isError: true };
}

function formatLensError(err: unknown): string {
  if (err instanceof TeaLensError) {
    return err.hint ? `[lens:${err.category}] ${err.message}\nhint: ${err.hint}` : `[lens:${err.category}] ${err.message}`;
  }
  return `[lens] ${err instanceof Error ? err.message : String(err)}`;
}

function resolvePathRelativeToCwd(cwd: string, rawPath: string): string {
  const candidate = resolve(cwd, rawPath);
  return existsSync(candidate) ? candidate : rawPath;
}

function resolveTargetRelativeToCwd(cwd: string, rawTarget: string): string {
  const sepIdx = rawTarget.indexOf("::");
  if (sepIdx <= 0) return rawTarget;
  const filePart = rawTarget.slice(0, sepIdx);
  const rest = rawTarget.slice(sepIdx);
  const lineMatch = /^(.+)(:\d+)$/.exec(filePart);
  const fileOnly = lineMatch ? lineMatch[1]! : filePart;
  const lineSuffix = lineMatch ? lineMatch[2]! : "";
  const candidate = resolve(cwd, fileOnly);
  return existsSync(candidate) ? `${candidate}${lineSuffix}${rest}` : rawTarget;
}

async function executeLensAction(
  client: TeaLensClient,
  cwd: string,
  sessionId: string,
  params: {
    readonly action: "outline" | "inspect" | "impact" | "check" | "rename";
    readonly target?: string;
    readonly path?: string;
    readonly files?: readonly string[];
    readonly new_name?: string;
    readonly apply?: boolean;
    readonly force?: boolean;
    readonly expected_plan_hash?: string;
    readonly delta?: boolean;
    readonly dependents?: boolean;
    readonly workspace?: boolean;
    readonly exported?: boolean;
    readonly limit?: number;
  },
  protectedGlobs: readonly string[],
  signal?: AbortSignal,
) {
  switch (params.action) {
    case "outline": {
      const rawPath = params.path?.trim();
      const resolvedPath = rawPath ? resolvePathRelativeToCwd(cwd, rawPath) : cwd;
      return await client.outline(cwd, { path: resolvedPath, exported: params.exported, max_items: params.limit }, signal);
    }
    case "inspect": {
      const target = params.target?.trim();
      if (!target) throw new TeaLensError({ category: "usage", message: "`target` is required for `lens inspect`." });
      return await client.inspect(cwd, { target: resolveTargetRelativeToCwd(cwd, target) }, signal);
    }
    case "impact": {
      const target = params.target?.trim();
      if (!target) throw new TeaLensError({ category: "usage", message: "`target` is required for `lens impact`." });
      return await client.impact(cwd, { target: resolveTargetRelativeToCwd(cwd, target), limit: params.limit }, signal);
    }
    case "check":
      return await client.check(
        cwd,
        {
          files: params.files?.map((f) => resolvePathRelativeToCwd(cwd, f)),
          delta: params.delta,
          dependents: params.dependents,
          workspace_mode: params.workspace,
          max_items: params.limit,
          session_id: sessionId,
        },
        signal,
      );
    case "rename": {
      const target = params.target?.trim();
      const newName = params.new_name?.trim();
      if (!target || !newName) {
        throw new TeaLensError({ category: "usage", message: "`target` and `new_name` are required for `lens rename`." });
      }
      return await client.rename(
        cwd,
        {
          target: resolveTargetRelativeToCwd(cwd, target),
          new_name: newName,
          apply: Boolean(params.apply),
          force: Boolean(params.force),
          forbid_globs: protectedGlobs,
          expected_plan_hash: params.expected_plan_hash,
        },
        signal,
      );
    }
  }
}

function checkRenameWritePermission(
  ctx: Parameters<ToolDefinition["execute"]>[4],
  effective: ReturnType<typeof resolveEffectiveConfigCached>["effective"],
  env: NodeJS.ProcessEnv,
): string | null {
  if (effective.guardrails.readonly || readSessionReadonlyMode(ctx)) {
    return "[guard-readonly] Blocked mutating lens rename while read-only mode is active.";
  }
  if (isSessionPlanReadonlyActive(ctx, env)) {
    return "[guard-plan-readonly] Blocked mutating lens rename while Plan mode is active.";
  }
  return null;
}

function buildLensToolSuccess(
  action: "outline" | "inspect" | "impact" | "check" | "rename",
  isMutatingRename: boolean,
  env: Awaited<ReturnType<typeof executeLensAction>>,
  onDiagnosticsObserved: LensToolDeps["onDiagnosticsObserved"],
) {
  const formatted = formatLensToolResult(action, env);
  if (action === "check" && onDiagnosticsObserved) {
    const checkData = env.data as { error_count?: unknown };
    if (typeof checkData?.error_count === "number") onDiagnosticsObserved(checkData.error_count, env.backend);
  }
  const renameData = action === "rename" ? (env.data as { applied?: unknown; mutated_files?: unknown }) : undefined;
  const workspaceRoot = typeof env.workspace === "string" && env.workspace.trim() ? env.workspace.trim() : "";
  const mutatedFiles = Array.isArray(renameData?.mutated_files)
    ? renameData.mutated_files
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        .map((f) => (workspaceRoot ? resolve(workspaceRoot, f) : f))
    : [];
  const mutated = Boolean(isMutatingRename && renameData?.applied === true && mutatedFiles.length > 0);
  return {
    content: [{ type: "text" as const, text: formatted.text }],
    details: {
      action,
      confidence: env.confidence,
      backend: env.backend,
      elapsedMs: env.elapsed_ms,
      compactLabel: formatted.compactLabel,
      ...(mutated ? { mutated: true, mutatedFiles } : {}),
    },
  };
}

export function createLensToolDefinition(deps: LensToolDeps): ToolDefinition<any, any, any> {
  return defineTool({
    name: LENS_TOOL_NAME,
    label: "Lens",
    description:
      "Symbol-first code intelligence for Go/TypeScript/JavaScript/Rust/Python/Java/C/C++: fast AST outline, single-shot symbol inspect, grouped impact analysis, incremental delta diagnostics, and safe atomic semantic rename.",
    promptSnippet: "Symbol-first outline, inspect, impact, delta check, and atomic semantic rename",
    parameters: LensToolParams,
    executionMode: "sequential",
    defaultActive: false,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return makeToolError("[lens] Request aborted.");
      const { effective } = resolveEffectiveConfigCached(resolveTeaHome(deps.env), ctx.cwd, deps.env);
      if (effective.bundledExtensions.teaLens === false) {
        return makeToolError("[lens] Bundled tea-lens is disabled (bundledExtensions.teaLens = false).");
      }
      const isMutatingRename = params.action === "rename" && params.apply === true;
      if (isMutatingRename) {
        const deny = checkRenameWritePermission(ctx, effective, deps.env);
        if (deny) return makeToolError(deny);
      }
      const protectedGlobs = (effective.guardrails.protectedPaths ?? []).map((p) => p.glob);
      try {
        const env = await executeLensAction(deps.getClient(), ctx.cwd, deps.getSessionId(), params, protectedGlobs, signal);
        return buildLensToolSuccess(params.action, isMutatingRename, env, deps.onDiagnosticsObserved);
      } catch (err) {
        return makeToolError(formatLensError(err));
      }
    },
  });
}
