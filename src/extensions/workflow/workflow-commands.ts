import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveMountedAgents } from "../../core/agent-cards.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { discoverUnifiedSessionSkills } from "../../core/native-skills.js";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import {
  type DiscoveredWorkflow,
  discoverWorkflowCatalog,
  readWorkflowSourceText,
} from "../../core/workflow/catalog.js";
import {
  buildWorkflowDraftPrompt,
  formatWorkflowCatalogList,
  formatWorkflowPreviewCard,
} from "../../core/workflow/preview-render.js";
import { formatWorkflowStatusReport } from "../../core/workflow/run-render.js";
import {
  type WorkflowRunDiscoveryCacheEntry,
  discoverActiveWorkflowRuns,
  readWorkflowRunSnapshot,
} from "../../core/workflow/run-snapshot.js";
import { compileTwlFileAsync, withTempTwlFileAsync } from "../../core/workflow/twl-cli.js";
import { type WorkflowObserverController, readSessionWorkflowRunPath } from "./active-run-state.js";
import { extractSessionWorkflowSummary, formatSessionWorkflowSummary } from "./session-summary.js";
import {
  getWorkflowArgumentCompletions,
  loadWorkflowCatalogOnly,
  sanitizeWorkflowSingleLine,
} from "./workflow-completions.js";
import {
  handleWorkflowAmendSubcommand,
  handleWorkflowAnswerSubcommand,
  handleWorkflowResumeSubcommand,
  handleWorkflowRunSubcommand,
  handleWorkflowStopSubcommand,
} from "./workflow-run-commands.js";
import { type WorkflowPanelAction, openWorkflowDashboardOverlay } from "./workflow-panel.js";

export { getWorkflowArgumentCompletions };

function notifySafe(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
  ctx.ui.notify(sanitizeCardText(message), level);
}

const WORKFLOW_USAGE = [
  "Usage: /wf (or /workflow) [subcommand]",
  "",
  "Catalog & authoring:",
  "  /wf                              Inspect active run or pick a workflow to run",
  "  /wf list                         List discovered workflows ([project] > [user] > [pack] > [builtin])",
  "  /wf show <name> [--raw]          Show human-readable workflow contract or raw .twl source",
  "  /wf new <goal>                   Dynamically generate, validate, preview & save a .twl workflow",
  "  /wf save [name]                  Crystallize current session into a reusable workflow (or Skill)",
  "",
  "Run control & observation:",
  "  /wf run <name> [goal | k=v ...]  Initialize & start a reusable workflow run (auto-binds free text or opens Launch Sheet)",
  "  /wf status                       Show active workflow run status",
  "  /wf answer <decision>            Answer pending decision and continue run",
  "  /wf amend <path> \"<reason>\"      Expand authorized write scope with audit note",
  "  /wf stop [reason]                Stop active run cleanly",
  "  /wf resume [run.json]            Recover/resume an unfinished workflow run",
  "  /wf attach <run.json> | detach   Pin or detach passive observer tracking",
].join("\n");

function loadCatalogContext(cwd: string, env: NodeJS.ProcessEnv) {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const unified = discoverUnifiedSessionSkills({ mountsConfig: effective.mounts, cwd, teaHome, env });
  const mountedSkillNames = Array.from(unified.byName.keys()).sort();
  const mountedAgents = resolveMountedAgents(
    effective.mounts.agents,
    effective.subagents,
    cwd,
    undefined,
    effective.mounts.packs,
    { includeBuiltinTeamRoles: true },
  ).agents;
  const catalog = discoverWorkflowCatalog({ cwd, teaHome, packWorkflowDirs: unified.mounts.workflowDirs });
  return { teaHome, effective, mountedSkillNames, mountedAgents, catalog };
}

async function compileDiscoveredWorkflow(
  entry: DiscoveredWorkflow,
  sourceText: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  return entry.filePath
    ? await compileTwlFileAsync(entry.filePath, cwd, env, signal)
    : await withTempTwlFileAsync(`${entry.name}.twl`, sourceText, (tmp) => compileTwlFileAsync(tmp, cwd, env, signal));
}

async function handleShowCommand(rawRest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const parts = rawRest.trim().split(/\s+/).filter(Boolean);
  const rawMode = parts.includes("--raw");
  const name = parts.find((p) => p !== "--raw");
  if (!name) {
    ctx.ui.notify("Usage: /wf show <name> [--raw]", "warning");
    return;
  }
  if (rawMode) {
    const entry = loadWorkflowCatalogOnly(ctx.cwd, env).find((item) => item.name === name);
    if (!entry) {
      notifySafe(ctx, `Workflow "${sanitizeWorkflowSingleLine(name)}" not found. Run /wf list to see available workflows.`, "error");
      return;
    }
    const sourceText = readWorkflowSourceText(entry);
    notifySafe(ctx, sourceText ? sourceText : `Unable to read workflow "${sanitizeWorkflowSingleLine(entry.name)}".`, sourceText ? "info" : "error");
    return;
  }
  const { mountedSkillNames, mountedAgents, catalog } = loadCatalogContext(ctx.cwd, env);
  const entry = catalog.find((item) => item.name === name);
  if (!entry) {
    notifySafe(ctx, `Workflow "${sanitizeWorkflowSingleLine(name)}" not found. Run /wf list to see available workflows.`, "error");
    return;
  }
  const sourceText = readWorkflowSourceText(entry);
  if (!sourceText) {
    notifySafe(ctx, `Unable to read workflow "${sanitizeWorkflowSingleLine(entry.name)}".`, "error");
    return;
  }
  const compiled = await compileDiscoveredWorkflow(entry, sourceText, ctx.cwd, env);
  if (!compiled.ok) {
    notifySafe(ctx, `Workflow "${sanitizeWorkflowSingleLine(entry.name)}" failed compile-def:\n${compiled.error}`, "error");
    return;
  }
  ctx.ui.notify(
    formatWorkflowPreviewCard({
      name: entry.name,
      ir: compiled.ir,
      sourceLabel: entry.source,
      savePath: entry.filePath,
      mountedSkillNames: new Set(mountedSkillNames),
      mountedAgents,
    }),
    "info",
  );
}

async function handleNewCommand(
  pi: ExtensionAPI,
  rawGoal: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  let goal = rawGoal.trim();
  if (!goal && ctx.hasUI) {
    const prompted = await ctx.ui.input("New workflow goal", "e.g. Implement feature with independent code review (max 3 reworks)", {
      signal: ctx.signal,
    });
    if (prompted === undefined) return false;
    goal = prompted.trim();
  }
  if (!goal) {
    ctx.ui.notify("Usage: /wf new <goal description>", "warning");
    return true;
  }
  const { mountedSkillNames, mountedAgents } = loadCatalogContext(ctx.cwd, env);
  pi.sendUserMessage(
    buildWorkflowDraftPrompt({
      mode: "create",
      requestText: goal,
      mountedSkills: mountedSkillNames,
      mountedAgents,
    }),
    { deliverAs: "followUp" },
  );
  return true;
}

function handleSaveCommand(
  pi: ExtensionAPI,
  rawName: string,
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
): void {
  const { mountedSkillNames, mountedAgents } = loadCatalogContext(ctx.cwd, env);
  const summary = formatSessionWorkflowSummary(extractSessionWorkflowSummary(ctx));
  const suggestedName = rawName.trim() || undefined;
  pi.sendUserMessage(
    buildWorkflowDraftPrompt({
      mode: "save",
      requestText: suggestedName ? `Crystallize session as "${suggestedName}"` : "Crystallize current session",
      suggestedName,
      mountedSkills: mountedSkillNames,
      mountedAgents,
      sessionSummary: summary,
    }),
    { deliverAs: "followUp" },
  );
}

function handleAttachCommand(rawTarget: string, ctx: ExtensionContext, observer: WorkflowObserverController): void {
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) {
    ctx.ui.notify("Usage: /wf attach <path/to/run.json>", "warning");
    return;
  }
  const targetPath = isAbsolute(cleaned) ? resolve(cleaned) : resolve(ctx.cwd, cleaned);
  const snap = readWorkflowRunSnapshot(targetPath);
  if (!snap) {
    notifySafe(ctx, `Unable to read valid twl.run.v1 file at: ${sanitizeWorkflowSingleLine(targetPath)}`, "error");
    return;
  }
  observer.pinRun(ctx, snap.runPath, false);
  ctx.ui.notify(formatWorkflowStatusReport(snap), "info");
}

function handleStatusCommand(ctx: ExtensionContext, observer: WorkflowObserverController): void {
  observer.syncFromBranchBash(ctx, false);
  if (!observer.getTrackedPath() && !readSessionWorkflowRunPath(ctx).pinned) {
    const discovered = discoverActiveWorkflowRuns(ctx.cwd, { maxRuns: 50 });
    if (discovered[0]) observer.pinRun(ctx, discovered[0].runPath, false);
  }
  const snap = observer.refreshRun(ctx, { notifyOnTerminal: false, force: true });
  if (!snap) {
    ctx.ui.notify(
      "No active TWL workflow run tracked in this session. Run /wf list, /wf run <name>, or /wf attach <run.json>.",
      "info",
    );
    return;
  }
  ctx.ui.notify(formatWorkflowStatusReport(snap), "info");
}

async function renderWorkflowEntryPreview(
  entry: DiscoveredWorkflow,
  mode: "card" | "raw",
  mountedSkillNames: ReadonlySet<string>,
  mountedAgents: ReturnType<typeof loadCatalogContext>["mountedAgents"],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  const sourceText = readWorkflowSourceText(entry);
  if (!sourceText) return `Unable to read workflow "${sanitizeWorkflowSingleLine(entry.name)}".`;
  if (mode === "raw") return sanitizeCardText(sourceText);
  const compiled = await compileDiscoveredWorkflow(entry, sourceText, cwd, env, signal);
  if (!compiled.ok) return `Workflow "${sanitizeWorkflowSingleLine(entry.name)}" failed compile-def:\n${sanitizeCardText(compiled.error)}`;
  return formatWorkflowPreviewCard({
    name: entry.name,
    ir: compiled.ir,
    sourceLabel: entry.source,
    savePath: entry.filePath,
    mountedSkillNames,
    mountedAgents,
  });
}

async function applyWorkflowPanelAction(
  action: WorkflowPanelAction,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<"done" | "reopen_run" | "reopen_catalog"> {
  const reopenOnCancel = (completed: boolean, tab: "reopen_run" | "reopen_catalog") => (completed ? "done" : tab);
  const handlers: Record<WorkflowPanelAction["kind"], () => Promise<"done" | "reopen_run" | "reopen_catalog">> = {
    close: async () => "done",
    run: async () => {
      const name = (action as Extract<WorkflowPanelAction, { kind: "run" }>).name;
      await handleWorkflowRunSubcommand(pi, name, ctx, observer, env, { preferLaunchSheet: true });
      return "done";
    },
    new: async () => reopenOnCancel(await handleNewCommand(pi, "", ctx, env), "reopen_catalog"),
    save: async () => { handleSaveCommand(pi, "", ctx, env); return "done"; },
    attach: async () => {
      const runPath = (action as Extract<WorkflowPanelAction, { kind: "attach" }>).runPath;
      const snap = readWorkflowRunSnapshot(runPath);
      if (!snap) {
        notifySafe(ctx, `Unable to read valid workflow run at: ${sanitizeWorkflowSingleLine(runPath)}`, "error");
        return "done";
      }
      observer.pinRun(ctx, snap.runPath, false);
      return "reopen_run";
    },
    answer: async () => reopenOnCancel(await handleWorkflowAnswerSubcommand(pi, "", ctx, observer, env), "reopen_run"),
    amend: async () => reopenOnCancel(await handleWorkflowAmendSubcommand("", ctx, observer, env), "reopen_run"),
    resume: async () => {
      const runPath = (action as Extract<WorkflowPanelAction, { kind: "resume" }>).runPath ?? "";
      return reopenOnCancel(await handleWorkflowResumeSubcommand(pi, runPath, ctx, observer, env), "reopen_run");
    },
    stop: async () => reopenOnCancel(await handleWorkflowStopSubcommand("", ctx, observer, env), "reopen_run"),
    detach: async () => {
      observer.detachRun(ctx);
      ctx.ui.notify("Detached workflow observer for this session.", "info");
      return "done";
    },
  };
  return await handlers[action.kind]();
}

async function runOverviewFallbackMenu(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
  catalog: readonly DiscoveredWorkflow[],
  activeSnap: ReturnType<typeof observer.refreshRun>,
  isStaleEpoch: () => boolean,
): Promise<void> {
  if (activeSnap && (activeSnap.status === "active" || activeSnap.status === "blocked")) {
    ctx.ui.notify(formatWorkflowStatusReport(activeSnap), "info");
    return;
  }
  if (!ctx.hasUI) {
    ctx.ui.notify(formatWorkflowCatalogList(catalog), "info");
    return;
  }
  const CREATE_LABEL = "+ Create new workflow (/wf new)";
  const SAVE_LABEL = "+ Crystallize current session (/wf save)";
  const options = [
    ...catalog.map((e) => `${sanitizeWorkflowSingleLine(e.name)} [${e.source}] — ${sanitizeWorkflowSingleLine(e.description)}`),
    CREATE_LABEL,
    SAVE_LABEL,
  ];
  const picked = await ctx.ui.select("Workflows (select to run or create)", options, { signal: ctx.signal });
  if (!picked || isStaleEpoch()) return;
  if (picked === CREATE_LABEL) { await handleNewCommand(pi, "", ctx, env); return; }
  if (picked === SAVE_LABEL) { handleSaveCommand(pi, "", ctx, env); return; }
  const wfName = picked.split(/\s+/)[0] ?? "";
  if (wfName) await handleWorkflowRunSubcommand(pi, wfName, ctx, observer, env, { preferLaunchSheet: true });
}

async function handleDefaultOverviewCommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const startEpoch = observer.getSessionEpoch?.() ?? 0;
  const isStaleEpoch = () => (observer.getSessionEpoch?.() ?? 0) !== startEpoch;
  observer.syncFromBranchBash(ctx, false);
  const { catalog, mountedSkillNames, mountedAgents } = loadCatalogContext(ctx.cwd, env);
  const skillSet = new Set(mountedSkillNames);
  const discoveryCache = new Map<string, WorkflowRunDiscoveryCacheEntry>();
  const loadLiveSnapshot = (force = false) => ({
    activeRun: observer.refreshRun(ctx, { notifyOnTerminal: false, force }),
    discoveredRuns: discoverActiveWorkflowRuns(ctx.cwd, { maxRuns: 20, includeBlocked: true, cache: discoveryCache }),
  });

  let initialTab: "run" | "catalog" | undefined;
  let activeSnap: ReturnType<typeof observer.refreshRun> = null;
  let openedOverlay = false;
  while (!ctx.signal?.aborted && !isStaleEpoch()) {
    const live = loadLiveSnapshot(true);
    activeSnap = live.activeRun;
    const panelAction = await openWorkflowDashboardOverlay(ctx, {
      activeRun: live.activeRun,
      discoveredRuns: live.discoveredRuns,
      catalog,
      initialTab,
      refreshSnapshot: () => loadLiveSnapshot(false),
      loadPreview: (entry, mode, signal) =>
        renderWorkflowEntryPreview(entry, mode, skillSet, mountedAgents, ctx.cwd, env, signal),
      signal: ctx.signal,
      registerCloser: (closer, expected) => observer.registerActivePanelCloser?.(closer, expected),
      registerClearEffect: (clearEffect, expected) => observer.registerActivePanelClearEffect?.(clearEffect, expected),
      isEffectsEnabled: () => observer.isEffectsEnabled?.() ?? false,
      now: observer.now ? () => observer.now!() : undefined,
    });
    if (panelAction === null || isStaleEpoch()) break;
    openedOverlay = true;
    const next = await applyWorkflowPanelAction(panelAction, pi, ctx, observer, env);
    if (next === "done" || isStaleEpoch()) return;
    initialTab = next === "reopen_run" ? "run" : "catalog";
  }
  if (openedOverlay || ctx.signal?.aborted || isStaleEpoch()) return;
  await runOverviewFallbackMenu(pi, ctx, observer, env, catalog, activeSnap, isStaleEpoch);
}

export async function dispatchWorkflowSlashCommand(
  pi: ExtensionAPI,
  rawArgs: string,
  ctx: ExtensionContext,
  observer: WorkflowObserverController,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!observer.isEnabled(ctx.cwd)) {
    observer.clearUi(ctx);
    ctx.ui.notify("Bundled tea-workflow is disabled (bundledExtensions.teaWorkflow = false).", "warning");
    return;
  }

  const trimmed = rawArgs.trim();
  if (!trimmed) {
    await handleDefaultOverviewCommand(pi, ctx, observer, env);
    return;
  }

  const firstSpace = trimmed.search(/\s/);
  const sub = (firstSpace >= 0 ? trimmed.slice(0, firstSpace) : trimmed).toLowerCase();
  const rest = firstSpace >= 0 ? trimmed.slice(firstSpace + 1).trim() : "";

  const routes: Record<string, () => Promise<unknown> | void> = {
    help: () => ctx.ui.notify(WORKFLOW_USAGE, "info"),
    "-h": () => ctx.ui.notify(WORKFLOW_USAGE, "info"),
    "--help": () => ctx.ui.notify(WORKFLOW_USAGE, "info"),
    list: () => ctx.ui.notify(formatWorkflowCatalogList(loadWorkflowCatalogOnly(ctx.cwd, env)), "info"),
    show: () => handleShowCommand(rest, ctx, env),
    new: () => handleNewCommand(pi, rest, ctx, env),
    save: () => handleSaveCommand(pi, rest, ctx, env),
    status: () => handleStatusCommand(ctx, observer),
    attach: () => handleAttachCommand(rest, ctx, observer),
    detach: () => {
      observer.detachRun(ctx);
      ctx.ui.notify("Detached workflow observer for this session.", "info");
    },
    run: () => handleWorkflowRunSubcommand(pi, rest, ctx, observer, env),
    answer: () => handleWorkflowAnswerSubcommand(pi, rest, ctx, observer, env),
    amend: () => handleWorkflowAmendSubcommand(rest, ctx, observer, env),
    stop: () => handleWorkflowStopSubcommand(rest, ctx, observer, env),
    resume: () => handleWorkflowResumeSubcommand(pi, rest, ctx, observer, env),
  };

  const route = routes[sub];
  if (!route) {
    notifySafe(ctx, `Unknown /workflow subcommand "${sanitizeWorkflowSingleLine(sub)}".\n${WORKFLOW_USAGE}`, "warning");
    return;
  }
  await route();
}
