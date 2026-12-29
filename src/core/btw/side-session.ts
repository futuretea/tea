import {
  type AgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ModelRuntime,
  type ToolDefinition,
  type UsageRecord,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import {
  BTW_MAIN_SYNC_MESSAGE_TYPE,
  type BtwMainSessionSnapshot,
  BtwMainSyncTracker,
} from "./main-sync.js";
import {
  type BtwExchange,
  type BtwSideSession,
  type BtwStreamEvent,
  type BtwThreadMode,
  type BtwToolEvent,
  buildBtwSessionHandle,
  createInitialBtwRunState,
} from "./side-session-events.js";
import type { GuardrailsConfig } from "../config-schema.js";
import type { PlanModeGuardState } from "../guard/plan-guard.js";
import type { ToolGuardAnnotations } from "../guard/tool-call/mcp-readonly-guard.js";
import { sanitizeOutboundContextEvent } from "../guard/context/message-sanitizer.js";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  READONLY_SUBAGENT_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  WRITE_SUBAGENT_TOOLS,
  clampEphemeralCacheRetention,
  createSubagentIsolationSettings,
} from "../guard/session/session-isolation.js";
import { applyDefaultBashTimeout, detectGitWriteSubcommand, evaluateToolCallGuardrail } from "../guardrails.js";

export type { BtwExchange, BtwSideSession, BtwStreamEvent, BtwThreadMode, BtwToolEvent };

type BtwAgentStreamFn = AgentSession["agent"]["streamFunction"];

export interface BtwGuardPolicy {
  readonly guardrails: GuardrailsConfig;
  readonly readonlyModeEnabled: boolean;
  readonly planMode?: PlanModeGuardState;
  readonly activeWorkflowRunPaths?: readonly string[];
}

export interface CreateBtwSideSessionOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly mode: BtwThreadMode;
  readonly guardrails: GuardrailsConfig;
  readonly readonlyModeEnabled: boolean;
  readonly planMode?: PlanModeGuardState;
  readonly activeWorkflowRunPaths?: readonly string[];
  readonly resolvePolicy?: () => BtwGuardPolicy;
  readonly model?: unknown;
  readonly modelRuntime?: ModelRuntime;
  readonly streamFn?: (...args: any[]) => unknown;
  readonly thinkingLevel?: string;
  readonly extraReadonlyTools?: ReadonlyArray<ToolDefinition<any, any, any>>;
  readonly parentSessionId?: string;
  readonly toolOutputClearing?: boolean;
  readonly mainEntries?: ReadonlyArray<unknown>;
  readonly mainLeafId?: string | null;
  readonly readMainSession?: () => BtwMainSessionSnapshot;
  readonly onEvent?: (event: BtwStreamEvent) => void;
  readonly onUsage?: (record: UsageRecord) => void;
}

const BTW_SYSTEM_PROMPT = [
  "You are having a focused side conversation (BTW) with the user alongside their main working session.",
  "If main-session messages precede this conversation, treat them as read-only background context only.",
  "Answer concisely and directly. Do not claim to have completed main-session work unless asked.",
].join(" ");

const BTW_BOUNDARY_MESSAGE_TYPE = "tea-btw-boundary";

function evaluateBtwToolBlock(args: {
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  teaHome: string;
  mode: BtwThreadMode;
  allowedTools: ReadonlySet<string>;
  policy: BtwGuardPolicy;
  toolAnnotations?: ToolGuardAnnotations;
}): string | null {
  if (!args.allowedTools.has(args.toolName)) {
    return `[guard-btw-tool] Tool "${args.toolName}" is not permitted in BTW ${args.mode} mode.`;
  }
  const effectiveReadonly = args.mode === "readonly" || args.policy.readonlyModeEnabled;
  const decision = evaluateToolCallGuardrail(
    {
      toolName: args.toolName,
      input: args.input,
      cwd: args.cwd,
      ...(args.toolAnnotations ? { toolAnnotations: args.toolAnnotations } : {}),
    },
    args.policy.guardrails,
    {
      readonlyModeEnabled: effectiveReadonly,
      gitWriteAuthorizedOnce: false,
      activeWorkflowRunPaths: args.policy.activeWorkflowRunPaths,
      planMode: args.policy.planMode,
      teaHome: args.teaHome,
      ...(args.mode === "readonly" ? { readonlySource: "btw-readonly" as const } : {}),
    },
  );
  if (decision.action === "block") return decision.reason;
  if (args.toolName === "bash" || args.toolName === "powershell") {
    const cmd = typeof args.input.command === "string" ? args.input.command : "";
    if (cmd && detectGitWriteSubcommand(cmd).isGitCommit) {
      return '[guard-btw-git] Blocked "git commit" inside BTW side session.';
    }
  }
  return null;
}

function createBtwGuardExtension(options: {
  cwd: string;
  teaHome: string;
  mode: BtwThreadMode;
  modeNote: string;
  hasParentSystemPrefix: boolean;
  allowedTools: ReadonlySet<string>;
  getPolicy: () => BtwGuardPolicy;
  shouldSyncMainSession: () => boolean;
  consumeMainSessionDelta: () => string | null;
}): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI) => {
    pi.on("context", (event) => sanitizeOutboundContextEvent(event));
    let boundaryInjected = false;
    pi.on("before_agent_start", () => {
      const parts: string[] = [];
      let customType = BTW_MAIN_SYNC_MESSAGE_TYPE;
      if (options.hasParentSystemPrefix && !boundaryInjected) {
        boundaryInjected = true;
        customType = BTW_BOUNDARY_MESSAGE_TYPE;
        parts.push(`[tea-btw]\n${BTW_SYSTEM_PROMPT}\n${options.modeNote}`);
      }
      if (options.shouldSyncMainSession()) {
        const delta = options.consumeMainSessionDelta();
        if (delta) parts.push(delta);
      }
      if (parts.length === 0) return undefined;
      return {
        message: {
          customType,
          content: parts.join("\n\n"),
          display: false,
        },
      };
    });
    pi.on("tool_call", (event) => {
      const toolAnnotations =
        typeof pi.getAllTools === "function"
          ? (pi.getAllTools().find((t) => t.name === event.toolName)?.annotations as ToolGuardAnnotations | undefined)
          : undefined;
      const reason = evaluateBtwToolBlock({
        toolName: event.toolName,
        input: (event.input ?? {}) as Record<string, unknown>,
        cwd: options.cwd,
        teaHome: options.teaHome,
        mode: options.mode,
        allowedTools: options.allowedTools,
        policy: options.getPolicy(),
        toolAnnotations,
      });
      if (reason) return { block: true, reason };
      applyDefaultBashTimeout(event.toolName, event.input as Record<string, unknown> | undefined);
      return undefined;
    });
  };
}

function resolveParentCacheSessionId(
  mode: BtwThreadMode,
  hasParentSystemPrefix: boolean,
  parentSessionId?: string,
): string | undefined {
  if (mode === "tangent" || !hasParentSystemPrefix) return undefined;
  const trimmed = parentSessionId?.trim();
  return trimmed ? trimmed : undefined;
}

export function applyBtwStreamOptions(optionsArg: unknown, parentCacheSessionId?: string): unknown {
  const clamped = clampEphemeralCacheRetention(optionsArg) as Record<string, unknown>;
  if (!parentCacheSessionId || clamped.cacheRetention === "none") return clamped;
  return {
    ...clamped,
    sessionId: parentCacheSessionId,
    disableContinuation: true,
  };
}

function wrapBtwStreamFn(
  baseStreamFn: BtwAgentStreamFn | ((...args: any[]) => unknown),
  parentSystemMessageCount: number,
  parentCacheSessionId?: string,
): BtwAgentStreamFn {
  const invokeBase = baseStreamFn as (...args: unknown[]) => ReturnType<BtwAgentStreamFn>;
  return ((modelArg: unknown, contextArg: unknown, optionsArg?: unknown) => {
    const streamOptions = applyBtwStreamOptions(optionsArg, parentCacheSessionId);
    if (parentSystemMessageCount <= 0 || !contextArg || typeof contextArg !== "object") {
      return invokeBase(modelArg, contextArg, streamOptions);
    }
    const ctxObj = contextArg as { messages?: unknown };
    if (!Array.isArray(ctxObj.messages)) {
      return invokeBase(modelArg, contextArg, streamOptions);
    }
    // Preserve parent leading system message(s) (sections + tools) verbatim and drop child-synthesized
    // system diffs so providers hit the parent prompt cache instead of rewriting token 0.
    let seenSystem = 0;
    const preservedMessages = ctxObj.messages.filter((msg) => {
      if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "system") return true;
      seenSystem += 1;
      return seenSystem <= parentSystemMessageCount;
    });
    return invokeBase(modelArg, { ...ctxObj, messages: preservedMessages }, streamOptions);
  }) as unknown as BtwAgentStreamFn;
}

function resolveBtwToolLists(mode: BtwThreadMode): { tools: string[]; excludeTools: string[] } {
  if (mode === "readonly") {
    return {
      tools: [...READONLY_SUBAGENT_TOOLS],
      excludeTools: [...READONLY_SUBAGENT_EXCLUDED_TOOLS, "lens"],
    };
  }
  return {
    tools: [...WRITE_SUBAGENT_TOOLS],
    excludeTools: [...SUBAGENT_ALWAYS_EXCLUDED_TOOLS, "lens"],
  };
}

function resolveBtwModeNote(mode: BtwThreadMode, tools: readonly string[], hasParentSystemPrefix = false): string {
  if (mode === "readonly") {
    const cacheNote = hasParentSystemPrefix
      ? " Other tool declarations may remain visible solely for prompt-cache compatibility and will be rejected if called."
      : "";
    return `Mode: read-only (/btw ask). Only ${tools.join("/")} tools are available.${cacheNote}`;
  }
  if (mode === "tangent") return "Mode: contextless tangent (/btw tangent).";
  return "Mode: contextual side conversation (/btw).";
}

function createMainSnapshotReader(options: CreateBtwSideSessionOptions): () => BtwMainSessionSnapshot | undefined {
  return () => {
    if (options.readMainSession) return options.readMainSession();
    if (options.mainEntries !== undefined) {
      return { entries: options.mainEntries, leafId: options.mainLeafId ?? null };
    }
    return undefined;
  };
}

export async function createBtwSideSession(options: CreateBtwSideSessionOptions): Promise<BtwSideSession> {
  const settingsManager = createSubagentIsolationSettings();
  const { tools: baseTools, excludeTools } = resolveBtwToolLists(options.mode);
  const extraNames = (options.extraReadonlyTools ?? []).map((t) => t.name);
  const tools = extraNames.length > 0 ? [...baseTools, ...extraNames] : baseTools;
  const allowedTools = new Set<string>(tools);
  const getPolicy = (): BtwGuardPolicy =>
    options.resolvePolicy
      ? options.resolvePolicy()
      : {
          guardrails: options.guardrails,
          readonlyModeEnabled: options.readonlyModeEnabled,
          planMode: options.planMode,
          activeWorkflowRunPaths: options.activeWorkflowRunPaths,
        };
  const readMainSnapshot = createMainSnapshotReader(options);
  const syncTracker = new BtwMainSyncTracker(options.mode !== "tangent", options.toolOutputClearing ?? true);
  const seeded = syncTracker.seedSession(options.cwd, readMainSnapshot());
  const hasParentSystemPrefix = seeded.parentSystemMessageCount > 0;
  const modeNote = resolveBtwModeNote(options.mode, tools, hasParentSystemPrefix);
  const run = createInitialBtwRunState();

  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    appendSystemPrompt: [],
    appendSystemPromptOverride: () => (hasParentSystemPrefix ? [] : [`${BTW_SYSTEM_PROMPT}\n${modeNote}`]),
    extensionFactories: [
      createBtwGuardExtension({
        cwd: options.cwd,
        teaHome: options.agentDir,
        mode: options.mode,
        modeNote,
        hasParentSystemPrefix,
        allowedTools,
        getPolicy,
        shouldSyncMainSession: () => run.syncMainOnTurn,
        consumeMainSessionDelta: () => syncTracker.consumeDelta(readMainSnapshot()),
      }),
    ],
  });
  await loader.reload();

  type CreateSessionOpts = NonNullable<Parameters<typeof createAgentSession>[0]>;
  const created = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    modelRuntime: options.modelRuntime,
    model: options.model as CreateSessionOpts["model"],
    thinkingLevel: options.thinkingLevel as CreateSessionOpts["thinkingLevel"],
    tools,
    excludeTools,
    ...(options.extraReadonlyTools?.length ? { customTools: [...options.extraReadonlyTools] } : {}),
    resourceLoader: loader,
    sessionManager: seeded.sessionManager,
    settingsManager,
  });
  const parentCacheSessionId = resolveParentCacheSessionId(
    options.mode,
    hasParentSystemPrefix,
    options.parentSessionId,
  );
  created.session.agent.streamFunction = wrapBtwStreamFn(
    options.streamFn ?? created.session.agent.streamFunction,
    seeded.parentSystemMessageCount,
    parentCacheSessionId,
  );

  return buildBtwSessionHandle(created.session, options.mode, run, options.onEvent, options.onUsage, !options.modelRuntime);
}

export function formatBtwHandoffThread(exchanges: ReadonlyArray<BtwExchange>): string {
  return exchanges.map((ex) => `User: ${ex.user}\nAssistant: ${ex.assistant}`).join("\n\n---\n\n");
}
