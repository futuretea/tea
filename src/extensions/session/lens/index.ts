import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { TeaLensClient, TeaLensError } from "../../../core/config/lens/client.js";
import {
  detectSupportedLensWorkspace,
  hasLocalPhpWorkspaceLspBin,
  hasLocalPythonWorkspaceLspBin,
  hasLocalTsWorkspaceLspBin,
  isLensWorkspaceBinsTrusted,
  resolveTeaLensExecutable,
} from "../../../core/config/lens/env.js";
import { type LensFooterState, formatLensFooterBadge } from "../../../core/config/lens/format.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../../core/guard/terminal-sanitize.js";
import { createDelayedLensDiagnosticsController } from "./delayed-diagnostics.js";
import { LENS_TOOL_NAME, createLensToolDefinition } from "./tool.js";

export const TEA_WORKSPACE_REWOUND_EVENT = "tea:workspace-rewound";
const LENS_STATUS_KEY = "tea-lens";
const LENS_SUBCOMMANDS = ["status", "warm", "reload", "doctor", "pause", "resume"] as const;

export interface TeaLensRuntimeHandle {
  readonly getClient: () => TeaLensClient;
  readonly isPaused: () => boolean;
}

interface LensRuntimeState {
  sessionEpoch: number;
  branchEpoch: number;
  sessionId: string;
  active: boolean;
  paused: boolean;
  activeCwd: string;
  backendLabel?: string;
  missingLanguages: string[];
  lastErrorCount: number;
  abortController: AbortController;
  activeCtx: ExtensionContext | null;
}

function safeNotify(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): void {
  const safe = sanitizeTerminalMultilineText(redactHighConfidenceSecrets(msg).text);
  ctx.ui?.notify?.(safe, level);
}

function syncLensActiveTool(pi: ExtensionAPI, shouldBeActive: boolean): void {
  if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  const current = pi.getActiveTools();
  if (shouldBeActive) {
    if (!current.includes(LENS_TOOL_NAME)) pi.setActiveTools([...current, LENS_TOOL_NAME]);
    return;
  }
  const filtered = current.filter((name) => name !== LENS_TOOL_NAME);
  if (filtered.length !== current.length) pi.setActiveTools(filtered);
}

function syncFooterStatus(ctx: ExtensionContext | null, state: LensFooterState): void {
  ctx?.ui?.setStatus?.(LENS_STATUS_KEY, formatLensFooterBadge(state));
}

function syncCurrentFooter(state: LensRuntimeState): void {
  if (!state.active) {
    syncFooterStatus(state.activeCtx, { phase: "off" });
    return;
  }
  if (state.paused) {
    syncFooterStatus(state.activeCtx, { phase: "paused" });
    return;
  }
  if (!state.backendLabel) {
    if (state.missingLanguages.length > 0) {
      syncFooterStatus(state.activeCtx, { phase: "l1", missingLanguages: state.missingLanguages });
      return;
    }
    syncFooterStatus(state.activeCtx, { phase: "off" });
    return;
  }
  syncFooterStatus(state.activeCtx, { phase: "ready", backend: state.backendLabel, errorCount: state.lastErrorCount });
}

function combineAbortSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
  if (!b) return a;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  return a.aborted ? a : b;
}

function resolveSessionId(ctx: ExtensionContext): string {
  const sm = ctx.sessionManager as { getSessionId?: () => string | undefined } | undefined;
  const raw = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  return raw && raw.trim() ? raw.trim() : `tea-${randomUUID().slice(0, 12)}`;
}

function formatStatusReport(
  state: LensRuntimeState,
  daemonStatus: Awaited<ReturnType<TeaLensClient["status"]>>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): string {
  const bin = resolveTeaLensExecutable(env);
  const trusted = isLensWorkspaceBinsTrusted(resolveTeaHome(env), cwd);
  const lines = [
    `tea-lens: ${state.active ? (state.paused ? "active (post-edit paused)" : "active") : "standby"}`,
    `- binary: ${bin ? `${sanitizeTerminalInlineText(bin.command)} [${bin.source}]` : "not found"}`,
    `- session: ${sanitizeTerminalInlineText(state.sessionId)}`,
    `- workspace bins (node_modules/.bin, .venv/bin, vendor/bin): ${trusted ? "enabled (trusted repo)" : "disabled (run 'tea trust approve' to allow local workspace LSP bins)"}`,
  ];
  if (state.missingLanguages.length > 0) {
    const langs = state.missingLanguages.map((l) => sanitizeTerminalInlineText(l)).join(", ");
    lines.push(`- missing LSP: ${langs} (run '/lens doctor' for install commands)`);
  }
  if (!daemonStatus) {
    lines.push("- daemon: stopped");
  } else {
    lines.push(`- daemon: running (pid=${daemonStatus.pid ?? "?"}, workers=${daemonStatus.workers.length})`);
    for (const w of daemonStatus.workers) {
      lines.push(`  * [${sanitizeTerminalInlineText(w.state)}] ${sanitizeTerminalInlineText(w.language)} (${sanitizeTerminalInlineText(w.backend)}) docs=${w.opened_docs} idle=${w.idle_secs}s`);
    }
  }
  return lines.join("\n");
}

const LOCAL_WORKSPACE_BIN_TIPS: Readonly<
  Record<string, { readonly key: "ts" | "python" | "php"; readonly msg: string }>
> = {
  typescript: {
    key: "ts",
    msg: "      tip: local node_modules/.bin TS LSP found — run 'tea trust approve' then '/lens warm' to use it.",
  },
  python: {
    key: "python",
    msg: "      tip: local .venv/bin Python LSP found — run 'tea trust approve' then '/lens warm' to use it.",
  },
  php: {
    key: "php",
    msg: "      tip: local vendor/bin PHP LSP found — run 'tea trust approve' then '/lens warm' to use it.",
  },
};

function formatDoctorBackendLines(
  b: Record<string, unknown>,
  trusted: boolean,
  localBins: { readonly ts: boolean; readonly python: boolean; readonly php: boolean },
): string[] {
  const lang = sanitizeTerminalInlineText(String(b.language ?? ""));
  const status = sanitizeTerminalInlineText(String(b.status ?? ""));
  const bin = b.resolved_binary ? ` (${sanitizeTerminalInlineText(String(b.resolved_binary))})` : "";
  const detected = b.detected_in_workspace === true;
  const out = [`  * ${lang}: ${status}${bin}${detected ? " [detected]" : ""}`];
  if (!detected || b.resolved_binary) return out;
  if (typeof b.install_hint === "string" && b.install_hint.trim()) {
    out.push(`      install: ${sanitizeTerminalInlineText(b.install_hint.trim())}`);
  }
  const tip = !trusted ? LOCAL_WORKSPACE_BIN_TIPS[lang.toLowerCase()] : undefined;
  if (tip && localBins[tip.key]) out.push(tip.msg);
  return out;
}

function formatDoctorReport(raw: Record<string, unknown>, teaHome: string, cwd: string): string {
  const backends = Array.isArray(raw.backends) ? (raw.backends as Array<Record<string, unknown>>) : [];
  const trusted = isLensWorkspaceBinsTrusted(teaHome, cwd);
  const localBins = {
    ts: hasLocalTsWorkspaceLspBin(cwd),
    python: hasLocalPythonWorkspaceLspBin(cwd),
    php: hasLocalPhpWorkspaceLspBin(cwd),
  };
  const lines = [
    `tea-lens doctor: l1=${sanitizeTerminalInlineText(String(raw.l1_tree_sitter ?? "ok"))} | daemon=${raw.daemon_running ? "running" : "stopped"}`,
    `- state_dir: ${sanitizeTerminalInlineText(String(raw.state_dir ?? ""))}`,
    `- workspace bins (node_modules/.bin, .venv/bin, vendor/bin): ${trusted ? "enabled (trusted repo)" : "disabled (untrusted repo)"}`,
  ];
  for (const b of backends) {
    lines.push(...formatDoctorBackendLines(b, trusted, localBins));
  }
  return lines.join("\n");
}

function isStaleLensCall(state: LensRuntimeState, epoch: number, signal: AbortSignal): boolean {
  return state.sessionEpoch !== epoch || signal.aborted;
}

function formatLensSubcommandError(err: unknown): string {
  if (err instanceof TeaLensError) return `[${err.category}] ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

async function runLensWarmSubcommand(
  ctx: ExtensionContext,
  state: LensRuntimeState,
  client: TeaLensClient,
  epoch: number,
  signal: AbortSignal,
): Promise<void> {
  if (!state.paused) syncFooterStatus(state.activeCtx ?? ctx, { phase: "warming" });
  const warmed = await client.warm(ctx.cwd, signal);
  if (isStaleLensCall(state, epoch, signal)) {
    if (state.sessionEpoch === epoch) syncCurrentFooter(state);
    return;
  }
  const started = warmed.started.map((s) => `${s.language}:${s.backend}`);
  state.backendLabel = warmed.started[0]?.backend ?? undefined;
  state.missingLanguages = [...warmed.skipped_missing_lsp];
  syncCurrentFooter(state);
  const msg =
    started.length > 0
      ? `Warmed tea-lens workers: ${started.join(", ")}`
      : state.missingLanguages.length > 0
        ? `No installed LSP backends for ${state.missingLanguages.join(", ")} (using L1 syntax mode). Run '/lens doctor' for install commands.`
        : "No installed LSP backends detected for this workspace.";
  safeNotify(state.activeCtx ?? ctx, msg);
}

async function runLensReloadSubcommand(
  ctx: ExtensionContext,
  state: LensRuntimeState,
  client: TeaLensClient,
  epoch: number,
  signal: AbortSignal,
): Promise<void> {
  const res = await client.reload(ctx.cwd, signal);
  if (isStaleLensCall(state, epoch, signal)) return;
  state.lastErrorCount = 0;
  syncCurrentFooter(state);
  safeNotify(state.activeCtx ?? ctx, `Reloaded ${res.reloaded_workers} tea-lens worker(s) and cleared diagnostic baselines.`);
}

async function runLensDaemonSubcommand(
  sub: "warm" | "reload" | "doctor",
  ctx: ExtensionContext,
  state: LensRuntimeState,
  client: TeaLensClient,
  teaHome: string,
): Promise<void> {
  const epoch = state.sessionEpoch;
  const signal = combineAbortSignals(state.abortController.signal, ctx.signal);
  try {
    if (sub === "warm") {
      await runLensWarmSubcommand(ctx, state, client, epoch, signal);
      return;
    }
    if (sub === "reload") {
      await runLensReloadSubcommand(ctx, state, client, epoch, signal);
      return;
    }
    const doc = await client.doctor(ctx.cwd, signal);
    if (isStaleLensCall(state, epoch, signal)) return;
    safeNotify(state.activeCtx ?? ctx, formatDoctorReport(doc.data, teaHome, ctx.cwd));
  } catch (err) {
    if (state.sessionEpoch === epoch) syncCurrentFooter(state);
    if (isStaleLensCall(state, epoch, signal)) return;
    safeNotify(state.activeCtx ?? ctx, `tea-lens ${sub} failed: ${formatLensSubcommandError(err)}`, "warning");
  }
}

async function handleLensSlashCommand(
  args: string,
  ctx: ExtensionContext,
  state: LensRuntimeState,
  client: TeaLensClient,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, ctx.cwd, env);
  if (effective.bundledExtensions.teaLens === false) {
    safeNotify(ctx, "Bundled tea-lens is disabled (bundledExtensions.teaLens = false).", "warning");
    return;
  }
  const sub = (args.trim().split(/\s+/)[0] || "status").toLowerCase();
  if (sub === "pause") {
    state.paused = true;
    syncCurrentFooter(state);
    safeNotify(ctx, "Paused automatic post-edit tea-lens delta diagnostics for this session.");
    return;
  }
  if (sub === "resume") {
    state.paused = false;
    syncCurrentFooter(state);
    safeNotify(ctx, "Resumed automatic post-edit tea-lens delta diagnostics.");
    return;
  }
  if (sub === "status") {
    const epoch = state.sessionEpoch;
    const signal = combineAbortSignals(state.abortController.signal, ctx.signal);
    const status = resolveTeaLensExecutable(env) ? await client.status(ctx.cwd, signal) : null;
    if (state.sessionEpoch !== epoch || signal.aborted) return;
    safeNotify(state.activeCtx ?? ctx, formatStatusReport(state, status, env, ctx.cwd));
    return;
  }
  if (sub === "warm" || sub === "reload" || sub === "doctor") {
    await runLensDaemonSubcommand(sub, ctx, state, client, teaHome);
    return;
  }
  safeNotify(ctx, "Usage: /lens [status | warm | reload | doctor | pause | resume]", "warning");
}

function startBackgroundWarmup(
  ctx: ExtensionContext,
  state: LensRuntimeState,
  client: TeaLensClient,
): void {
  const epoch = state.sessionEpoch;
  const signal = state.abortController.signal;
  syncFooterStatus(ctx, { phase: "warming" });
  void client
    .warm(ctx.cwd, signal)
    .then((warmed) => {
      if (state.sessionEpoch !== epoch || signal.aborted) return;
      state.backendLabel = warmed.started[0]?.backend;
      state.missingLanguages = [...warmed.skipped_missing_lsp];
      syncCurrentFooter(state);
    })
    .catch(() => {
      if (state.sessionEpoch !== epoch || signal.aborted) return;
      syncCurrentFooter(state);
    });
}

function resetSessionForStart(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: LensRuntimeState,
  client: TeaLensClient,
  env: NodeJS.ProcessEnv,
): void {
  state.abortController.abort();
  state.abortController = new AbortController();
  state.sessionEpoch += 1;
  state.branchEpoch += 1;
  state.activeCtx = ctx;
  state.activeCwd = ctx.cwd;
  state.sessionId = resolveSessionId(ctx);
  state.paused = false;
  state.backendLabel = undefined;
  state.missingLanguages = [];
  state.lastErrorCount = 0;

  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  const enabled = effective.bundledExtensions.teaLens !== false;
  const supportedRepo = enabled && resolveTeaLensExecutable(env) !== undefined && detectSupportedLensWorkspace(ctx.cwd);
  state.active = supportedRepo;
  syncLensActiveTool(pi, supportedRepo);

  if (supportedRepo) startBackgroundWarmup(ctx, state, client);
  else syncFooterStatus(ctx, { phase: "off" });
}

function createInitialLensState(): LensRuntimeState {
  return {
    sessionEpoch: 0,
    branchEpoch: 0,
    sessionId: "default",
    active: false,
    paused: false,
    activeCwd: process.cwd(),
    missingLanguages: [],
    lastErrorCount: 0,
    abortController: new AbortController(),
    activeCtx: null,
  };
}

function registerLensCommand(
  pi: ExtensionAPI,
  state: LensRuntimeState,
  getClient: () => TeaLensClient,
  env: NodeJS.ProcessEnv,
): void {
  pi.registerCommand("lens", {
    description: "Inspect or control tea-lens semantic daemon (status|warm|reload|doctor|pause|resume)",
    getArgumentCompletions: (prefix) => {
      const lower = prefix.trimStart().toLowerCase();
      return LENS_SUBCOMMANDS.filter((c) => c.startsWith(lower)).map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      await handleLensSlashCommand(args, ctx, state, getClient(), env);
    },
  });
}

function registerLensLifecycleHooks(args: {
  readonly pi: ExtensionAPI;
  readonly env: NodeJS.ProcessEnv;
  readonly state: LensRuntimeState;
  readonly delayedDiagnostics: ReturnType<typeof createDelayedLensDiagnosticsController>;
  readonly getClient: () => TeaLensClient;
  readonly rebuildClient: () => TeaLensClient;
}): void {
  const { pi, env, state, delayedDiagnostics, getClient, rebuildClient } = args;
  let unsubRewind: (() => void) | null = null;
  const subscribeRewind = () => {
    unsubRewind?.();
    unsubRewind =
      typeof pi.events?.on === "function"
        ? pi.events.on(TEA_WORKSPACE_REWOUND_EVENT, () => {
            if (!state.active) return;
            delayedDiagnostics.resetBranch();
            state.branchEpoch += 1;
            state.lastErrorCount = 0;
            syncCurrentFooter(state);
            void getClient().resetBaseline(state.activeCwd, state.sessionId, [], state.abortController.signal);
          })
        : null;
  };
  subscribeRewind();

  pi.on("session_start", (_event, ctx) => {
    const nextClient = rebuildClient();
    subscribeRewind();
    resetSessionForStart(pi, ctx, state, nextClient, env);
    delayedDiagnostics.resetSession();
  });
  pi.on("session_tree", (_event, ctx) => {
    state.activeCtx = ctx;
    state.activeCwd = ctx.cwd;
    delayedDiagnostics.resetBranch();
    state.branchEpoch += 1;
    if (!state.active) return;
    state.lastErrorCount = 0;
    syncCurrentFooter(state);
    void getClient().resetBaseline(ctx.cwd, state.sessionId, [], state.abortController.signal);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    state.abortController.abort();
    state.sessionEpoch += 1;
    state.branchEpoch += 1;
    state.active = false;
    state.paused = false;
    state.activeCtx = null;
    delayedDiagnostics.dispose();
    unsubRewind?.();
    unsubRewind = null;
    syncFooterStatus(ctx, { phase: "off" });
  });
  pi.on("tool_result", (event, ctx) => {
    state.activeCtx = ctx;
    return delayedDiagnostics.handleToolResult(event, ctx, getClient());
  });
  pi.on("agent_before_settle", (event) => delayedDiagnostics.handleBeforeSettle(event));
}

export function registerTeaLensExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly clientFactory?: (teaHome: string, env: NodeJS.ProcessEnv) => TeaLensClient;
    readonly fastPostEditWaitMs?: number;
    readonly followUpPostEditWaitMs?: number;
  },
): TeaLensRuntimeHandle {
  const createClient = options?.clientFactory ?? ((home, procEnv) => new TeaLensClient(home, procEnv));
  let client = createClient(resolveTeaHome(env), env);
  const state = createInitialLensState();
  const delayedDiagnostics = createDelayedLensDiagnosticsController({
    pi,
    getSessionId: () => state.sessionId,
    getBranchKey: () => `b${state.branchEpoch}`,
    getSessionEpoch: () => state.sessionEpoch,
    getSessionSignal: () => state.abortController.signal,
    getActiveCtx: () => state.activeCtx,
    isActiveAndUnpaused: () => state.active && !state.paused,
    onDiagnosticsObserved: (errorCount, backend) => {
      state.lastErrorCount = errorCount;
      if (backend) state.backendLabel = backend;
      syncCurrentFooter(state);
    },
    ...(options?.fastPostEditWaitMs !== undefined ? { fastWaitMs: options.fastPostEditWaitMs } : {}),
    ...(options?.followUpPostEditWaitMs !== undefined ? { followUpWaitMs: options.followUpPostEditWaitMs } : {}),
  });

  pi.registerTool(
    createLensToolDefinition({
      getClient: () => client,
      getSessionId: () => state.sessionId,
      env,
      onDiagnosticsObserved: (errorCount, backend) => {
        state.lastErrorCount = errorCount;
        if (backend) state.backendLabel = backend;
        if (state.active && !state.paused && state.backendLabel) {
          syncFooterStatus(state.activeCtx, { phase: "ready", backend: state.backendLabel, errorCount });
        }
      },
    }),
  );

  registerLensLifecycleHooks({
    pi,
    env,
    state,
    delayedDiagnostics,
    getClient: () => client,
    rebuildClient: () => {
      client = createClient(resolveTeaHome(env), env);
      return client;
    },
  });
  registerLensCommand(pi, state, () => client, env);
  return { getClient: () => client, isPaused: () => state.paused };
}
