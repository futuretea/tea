import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type ToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SubagentCapability } from "../../config-schema.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";
import { TeaLensClient, TeaLensError } from "./client.js";
import {
  detectSupportedLensWorkspace,
  isSupportedLensFilePath,
  resolveTeaLensExecutable,
} from "./env.js";
import { formatLensToolResult, formatPostEditDeltaBlock } from "./format.js";

export const LENS_TOOL_NAME = "lens";
export const POST_EDIT_LENS_WAIT_MS = 800;
export const POST_EDIT_LENS_MAX_ITEMS = 10;

export type LensToolMode = "full" | "readonly-shell" | "readonly";

const LENS_ACTION_UNION_FULL = Type.Union(
  [
    Type.Literal("outline"),
    Type.Literal("inspect"),
    Type.Literal("impact"),
    Type.Literal("check"),
    Type.Literal("rename"),
  ],
  {
    description:
      "Operation: outline (fast L1 AST map), inspect (symbol definition+sig+refs), impact (grouped callers/impls/tests), check (delta or workspace diagnostics), or rename (dry-run by default; apply=true writes atomically).",
  },
);

const LENS_ACTION_UNION_READONLY_SHELL = Type.Union(
  [
    Type.Literal("outline"),
    Type.Literal("inspect"),
    Type.Literal("impact"),
    Type.Literal("check"),
    Type.Literal("rename"),
  ],
  {
    description:
      "Read-only operation: outline (fast L1 AST map), inspect (symbol definition+sig+refs), impact (grouped callers/impls/tests), check (delta or workspace diagnostics), or rename (dry-run preview only; never writes to disk).",
  },
);

const LENS_ACTION_UNION_READONLY = Type.Union(
  [
    Type.Literal("outline"),
    Type.Literal("inspect"),
    Type.Literal("impact"),
    Type.Literal("check"),
    Type.Literal("rename"),
  ],
  {
    description:
      "Read-only operation: outline (fast L1 AST map), inspect (symbol definition+sig+refs), impact (grouped callers/impls/tests), check (file-level LSP/L1 diagnostics), or rename (dry-run preview only; never writes to disk).",
  },
);

const LensCommonReadFields = {
  target: Type.Optional(
    Type.String({
      description:
        "Symbol target for inspect/impact/rename (e.g. `src/auth.ts::AuthService.verify` or unique bare `Symbol`).",
    }),
  ),
  path: Type.Optional(Type.String({ description: "File or directory path for outline (defaults to `.`)." })),
  files: Type.Optional(Type.Array(Type.String(), { description: "File paths for check (defaults to modified git files)." })),
  new_name: Type.Optional(Type.String({ description: "Replacement identifier name for rename." })),
  delta: Type.Optional(
    Type.Boolean({ description: "For check: report introduced/resolved diagnostics since previous check in this session." }),
  ),
  dependents: Type.Optional(Type.Boolean({ description: "For check: also check local L1 dependent files." })),
  exported: Type.Optional(Type.Boolean({ description: "For outline: include exported/public symbols only." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max items per group/file." })),
};

const LensWorkspaceField = {
  workspace: Type.Optional(
    Type.Boolean({ description: "For check: run native project compilers/typecheckers (go build, tsc, cargo check, dotnet build, swift build, etc.)." }),
  ),
};

const LensWriteRenameFields = {
  apply: Type.Optional(
    Type.Boolean({ description: "For rename: write edits atomically to disk (defaults to false dry-run preview)." }),
  ),
  force: Type.Optional(
    Type.Boolean({
      description: "For rename with apply=true: allow partial/warming confidence (protected paths are never bypassed).",
    }),
  ),
  expected_plan_hash: Type.Optional(
    Type.String({ description: "For rename with apply=true: preview plan_hash to reject concurrent drift." }),
  ),
};

export const LensToolParams = Type.Object({
  action: LENS_ACTION_UNION_FULL,
  ...LensCommonReadFields,
  ...LensWriteRenameFields,
  ...LensWorkspaceField,
});

export const LensReadonlyShellParams = Type.Object({
  action: LENS_ACTION_UNION_READONLY_SHELL,
  ...LensCommonReadFields,
  ...LensWorkspaceField,
});

export const LensReadonlyParams = Type.Object({
  action: LENS_ACTION_UNION_READONLY,
  ...LensCommonReadFields,
});

interface LensActionParams {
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
}

export interface LensToolCoreDeps {
  readonly mode?: LensToolMode;
  readonly defaultActive?: boolean;
  readonly getClient: () => TeaLensClient;
  readonly getSessionId: (ctx: Parameters<ToolDefinition["execute"]>[4]) => string;
  readonly isEnabled: (cwd: string) => boolean;
  readonly getProtectedGlobs: (cwd: string) => readonly string[];
  readonly checkWritePermission?: (ctx: Parameters<ToolDefinition["execute"]>[4], cwd: string) => string | null;
  readonly onDiagnosticsObserved?: (errorCount: number, backend?: string) => void;
}

export function extractEditedFilePath(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  if (typeof rec.path === "string") return rec.path.trim();
  return typeof rec.file_path === "string" ? rec.file_path.trim() : "";
}

export function resolveLensSessionIdFromContext(ctx: unknown, fallback: string): string {
  const sm = (ctx as { sessionManager?: { getSessionId?: () => string | undefined } } | undefined)?.sessionManager;
  const raw = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  return raw && raw.trim() ? raw.trim() : fallback;
}

export function resolveLensToolModeForCapability(capability: SubagentCapability): LensToolMode {
  if (capability === "write") return "full";
  if (capability === "readonly") return "readonly";
  return "readonly-shell";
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
  params: LensActionParams,
  protectedGlobs: readonly string[],
  mode: LensToolMode,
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
          workspace_mode: mode === "readonly" ? false : params.workspace === true,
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
      const allowApply = mode === "full";
      return await client.rename(
        cwd,
        {
          target: resolveTargetRelativeToCwd(cwd, target),
          new_name: newName,
          apply: allowApply && params.apply === true,
          force: allowApply && params.force === true,
          forbid_globs: protectedGlobs,
          expected_plan_hash: allowApply ? params.expected_plan_hash : undefined,
        },
        signal,
      );
    }
  }
}

function buildLensToolSuccess(
  action: "outline" | "inspect" | "impact" | "check" | "rename",
  isMutatingRename: boolean,
  env: Awaited<ReturnType<typeof executeLensAction>>,
  onDiagnosticsObserved: LensToolCoreDeps["onDiagnosticsObserved"],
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

function resolveLensToolPresentation(mode: LensToolMode) {
  if (mode === "full") {
    return {
      parameters: LensToolParams,
      description:
        "Symbol-first code intelligence for Go/TypeScript/JavaScript/Rust/Python/Java/Kotlin/Scala/Swift/PHP/Ruby/C#/C/C++/Lua: fast AST outline, single-shot symbol inspect, grouped impact analysis, incremental delta diagnostics, and safe atomic semantic rename.",
      promptSnippet: "Symbol-first outline, inspect, impact, delta check, and atomic semantic rename",
      executionMode: "sequential" as const,
      annotations: undefined,
    };
  }
  if (mode === "readonly-shell") {
    return {
      parameters: LensReadonlyShellParams,
      description:
        "Read-only symbol-first code intelligence for Go/TypeScript/JavaScript/Rust/Python/Java/Kotlin/Scala/Swift/PHP/Ruby/C#/C/C++/Lua: fast AST outline, single-shot symbol inspect, grouped impact analysis, incremental/workspace diagnostics, and dry-run rename preview (never writes files).",
      promptSnippet: "Read-only symbol-first outline, inspect, impact, check, and dry-run rename preview",
      executionMode: "parallel" as const,
      annotations: { readOnlyHint: true } as const,
    };
  }
  return {
    parameters: LensReadonlyParams,
    description:
      "Read-only symbol-first code intelligence for Go/TypeScript/JavaScript/Rust/Python/Java/Kotlin/Scala/Swift/PHP/Ruby/C#/C/C++/Lua: fast AST outline, single-shot symbol inspect, grouped impact analysis, file-level LSP/L1 diagnostics, and dry-run rename preview (never writes files or runs compilers).",
    promptSnippet: "Read-only symbol-first outline, inspect, impact, file check, and dry-run rename preview",
    executionMode: "parallel" as const,
    annotations: { readOnlyHint: true } as const,
  };
}

function validateLensModeConstraints(mode: LensToolMode, params: LensActionParams): string | null {
  if (mode !== "full" && params.action === "rename" && params.apply === true) {
    return '[guard-readonly] Blocked mutating "lens" rename (apply=true) in read-only lens mode. Use dry-run preview (apply=false) instead.';
  }
  if (mode === "readonly" && params.action === "check" && params.workspace === true) {
    return '[guard-readonly] Blocked "lens" workspace compiler check (workspace=true) in readonly mode without shell access.';
  }
  return null;
}

export function createLensToolDefinitionCore(deps: LensToolCoreDeps): ToolDefinition<any, any, any> {
  const mode = deps.mode ?? "full";
  const presentation = resolveLensToolPresentation(mode);
  return defineTool({
    name: LENS_TOOL_NAME,
    label: "Lens",
    description: presentation.description,
    promptSnippet: presentation.promptSnippet,
    parameters: presentation.parameters,
    ...(presentation.annotations ? { annotations: presentation.annotations } : {}),
    executionMode: presentation.executionMode,
    defaultActive: deps.defaultActive ?? false,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return makeToolError("[lens] Request aborted.");
      if (!deps.isEnabled(ctx.cwd)) {
        return makeToolError("[lens] Bundled tea-lens is disabled (bundledExtensions.teaLens = false).");
      }
      const typed = params as LensActionParams;
      const modeDeny = validateLensModeConstraints(mode, typed);
      if (modeDeny) return makeToolError(modeDeny);

      const isMutatingRename = mode === "full" && typed.action === "rename" && typed.apply === true;
      if (isMutatingRename && deps.checkWritePermission) {
        const deny = deps.checkWritePermission(ctx, ctx.cwd);
        if (deny) return makeToolError(deny);
      }
      const protectedGlobs = deps.getProtectedGlobs(ctx.cwd);
      try {
        const env = await executeLensAction(
          deps.getClient(),
          ctx.cwd,
          deps.getSessionId(ctx),
          typed,
          protectedGlobs,
          mode,
          signal,
        );
        return buildLensToolSuccess(typed.action, isMutatingRename, env, deps.onDiagnosticsObserved);
      } catch (err) {
        return makeToolError(formatLensError(err));
      }
    },
  });
}

export async function runLensPostEditDiagnostics(params: {
  readonly client: TeaLensClient;
  readonly cwd: string;
  readonly sessionId: string;
  readonly filePath: string;
  readonly signal?: AbortSignal;
  readonly onDiagnosticsObserved?: (errorCount: number, backend?: string) => void;
}): Promise<string | null> {
  const trimmed = params.filePath.trim();
  if (!trimmed || !isSupportedLensFilePath(trimmed) || params.signal?.aborted) return null;
  try {
    const res = await params.client.check(
      params.cwd,
      {
        files: [resolve(params.cwd, trimmed)],
        delta: true,
        quiet_when_clean: true,
        wait_ms: POST_EDIT_LENS_WAIT_MS,
        max_items: POST_EDIT_LENS_MAX_ITEMS,
        session_id: params.sessionId,
        autostart: false,
      },
      params.signal,
    );
    if (params.signal?.aborted) return null;
    params.onDiagnosticsObserved?.(res.data.error_count, res.backend);
    return formatPostEditDeltaBlock(res);
  } catch {
    return null;
  }
}

export interface ChildSessionLensArgs {
  readonly teaHome: string;
  readonly cwd: string;
  readonly capability: SubagentCapability;
  readonly enabled: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly client?: TeaLensClient;
  readonly getClient?: () => TeaLensClient;
  readonly getProtectedGlobs: (cwd: string) => readonly string[];
  readonly checkWritePermission?: (ctx: Parameters<ToolDefinition["execute"]>[4], cwd: string) => string | null;
  readonly isEnabled?: (cwd: string) => boolean;
}

export interface ActiveChildLensResult {
  readonly tool: ToolDefinition<any, any, any>;
  readonly client: TeaLensClient;
  readonly mode: LensToolMode;
}

/**
 * Creates a capability-scoped `lens` tool for isolated child subagents strictly when
 * `bundledExtensions.teaLens` is enabled, a `tea-lens` binary is available, and `cwd`
 * is a supported code workspace (0 tokens in non-code workspaces).
 */
export function createActiveLensToolForChildSession(args: ChildSessionLensArgs): ActiveChildLensResult | null {
  const env = args.env ?? process.env;
  if (!args.enabled || !resolveTeaLensExecutable(env) || !detectSupportedLensWorkspace(args.cwd)) {
    return null;
  }
  const client = args.client ?? args.getClient?.() ?? new TeaLensClient(args.teaHome, env);
  const mode = resolveLensToolModeForCapability(args.capability);
  const fallbackSessionId = `tea-sub-${randomUUID().slice(0, 12)}`;
  const tool = createLensToolDefinitionCore({
    mode,
    defaultActive: true,
    getClient: () => client,
    getSessionId: (ctx) => resolveLensSessionIdFromContext(ctx, fallbackSessionId),
    isEnabled: args.isEnabled ?? (() => args.enabled),
    getProtectedGlobs: args.getProtectedGlobs,
    checkWritePermission: mode === "full" ? args.checkWritePermission : undefined,
  });
  return { tool, client, mode };
}
