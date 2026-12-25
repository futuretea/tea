import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveMountedAgents } from "../../core/agent-cards.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { expandMountPacks } from "../../core/mounts.js";
import { discoverUnifiedSessionSkills } from "../../core/native-skills.js";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import {
  type DiscoveredWorkflow,
  discoverWorkflowCatalog,
  readWorkflowSourceText,
} from "../../core/workflow/catalog.js";
import {
  type WorkflowParamHint,
  extractRequestParamHintsFromSource,
  parseRunCompletionTail,
} from "../../core/workflow/launch-plan.js";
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
  handleWorkflowAmendSubcommand,
  handleWorkflowAnswerSubcommand,
  handleWorkflowResumeSubcommand,
  handleWorkflowRunSubcommand,
  handleWorkflowStopSubcommand,
} from "./workflow-run-commands.js";
import { type WorkflowPanelAction, openWorkflowDashboardOverlay } from "./workflow-panel.js";

const WORKFLOW_SUBCOMMAND_COMPLETIONS: ReadonlyArray<{ value: string; label: string; description: string }> = [
  { value: "list", label: "list", description: "List discovered workflows ([project] > [user] > [pack] > [builtin])" },
  { value: "show", label: "show", description: "Inspect workflow contract or raw .twl (--raw)" },
  { value: "run", label: "run", description: "Initialize & start a workflow run" },
  { value: "new", label: "new", description: "Dynamically generate, validate & save a .twl workflow" },
  { value: "save", label: "save", description: "Crystallize current session into a reusable workflow" },
  { value: "status", label: "status", description: "Show active workflow run status" },
  { value: "answer", label: "answer", description: "Answer a pending workflow decision" },
  { value: "amend", label: "amend", description: "Expand authorized write scope with audit note" },
  { value: "resume", label: "resume", description: "Recover and resume an unfinished workflow run" },
  { value: "stop", label: "stop", description: "Stop active workflow run cleanly" },
  { value: "attach", label: "attach", description: "Pin passive observer to an existing run.json" },
  { value: "detach", label: "detach", description: "Detach passive workflow observer" },
  { value: "help", label: "help", description: "Show /workflow usage" },
];

interface WorkflowCompletionCache {
  cwd: string;
  atMs: number;
  entries: DiscoveredWorkflow[];
  paramHints?: Map<string, readonly WorkflowParamHint[]>;
}

const COMPLETION_CACHE_TTL_MS = 2_000;

function loadWorkflowCatalogOnly(cwd: string, env: NodeJS.ProcessEnv): DiscoveredWorkflow[] {
  const teaHome = resolveTeaHome(env);
  const { effective } = resolveEffectiveConfigCached(teaHome, cwd, env);
  const expanded = expandMountPacks(effective.mounts, cwd);
  return discoverWorkflowCatalog({ cwd, teaHome, packWorkflowDirs: expanded.workflows });
}

function loadCachedCatalogEntries(
  cwd: string,
  env: NodeJS.ProcessEnv,
  cache?: WorkflowCompletionCache,
): DiscoveredWorkflow[] {
  const now = Date.now();
  if (cache && cache.cwd === cwd && now - cache.atMs < COMPLETION_CACHE_TTL_MS) {
    return cache.entries;
  }
  const entries = loadWorkflowCatalogOnly(cwd, env);
  if (cache) {
    cache.cwd = cwd;
    cache.atMs = now;
    cache.entries = entries;
    cache.paramHints = new Map();
  }
  return entries;
}

function loadCachedParamHints(
  entry: DiscoveredWorkflow,
  cache?: WorkflowCompletionCache,
): readonly WorkflowParamHint[] {
  const key = entry.filePath ?? `${entry.source}:${entry.name}`;
  const cached = cache?.paramHints?.get(key);
  if (cached) return cached;
  const sourceText = readWorkflowSourceText(entry);
  const hints = sourceText ? extractRequestParamHintsFromSource(sourceText) : [];
  if (cache) {
    cache.paramHints ??= new Map();
    cache.paramHints.set(key, hints);
  }
  return hints;
}

function describeParamHint(hint: WorkflowParamHint): string {
  const requirement = hint.required ? (hint.hasDefault ? "default" : "required") : (hint.hasDefault ? "default" : "optional");
  return `${sanitizeSingleLine(hint.typeLabel)} · ${requirement}`;
}

function completeRunParamArgs(
  prefix: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  cache?: WorkflowCompletionCache,
): Array<{ value: string; label: string; description: string }> | null {
  const match = /^\s*run\s+(\S+)\s+([\s\S]*)$/i.exec(prefix);
  if (!match?.[1]) return null;
  const wfName = match[1];
  const rawAfterName = match[2] ?? "";
  const entry = loadCachedCatalogEntries(cwd, env, cache).find((item) => item.name === wfName);
  if (!entry) return null;

  const tail = parseRunCompletionTail(rawAfterName);
  if (tail.inValue) return null;

  const needle = tail.partial.toLowerCase();
  const hints = loadCachedParamHints(entry, cache);
  const candidates: Array<{ key: string; description: string }> = [
    ...hints.map((hint) => ({ key: hint.key, description: describeParamHint(hint) })),
    { key: "scope", description: "list<path> · optional write scope" },
  ];
  const hits = candidates
    .filter((item) => !tail.usedKeys.has(item.key) && item.key.toLowerCase().startsWith(needle))
    .map((item) => ({
      value: `run ${entry.name} ${tail.prefixBeforePartial}${item.key}=`,
      label: `${sanitizeSingleLine(item.key)}=`,
      description: item.description,
    }));
  return hits.length > 0 ? hits : null;
}

function completeShowRawFlag(
  tokens: readonly string[],
  endsWithSpace: boolean,
): Array<{ value: string; label: string; description: string }> | null {
  const rawNeedle = endsWithSpace ? "" : (tokens[2] ?? "").toLowerCase();
  if (!"--raw".startsWith(rawNeedle)) return null;
  return [{ value: `${tokens[0]} ${tokens[1]} --raw`, label: "--raw", description: "Show raw .twl source" }];
}

function isTeaWorkflowEnabledForCompletion(cwd: string | null, env: NodeJS.ProcessEnv): boolean {
  if (!cwd) return true;
  const { effective } = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env);
  return effective.bundledExtensions.teaWorkflow !== false;
}

function sanitizeSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ");
}

function notifySafe(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
  ctx.ui.notify(sanitizeCardText(message), level);
}

function completeWorkflowNameArg(
  sub: string,
  nameNeedle: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  cache?: WorkflowCompletionCache,
): Array<{ value: string; label: string; description: string }> | null {
  const hits = loadCachedCatalogEntries(cwd, env, cache)
    .filter((entry) => entry.name.toLowerCase().startsWith(nameNeedle))
    .map((entry) => ({
      value: `${sub} ${entry.name}`,
      label: sanitizeSingleLine(entry.name),
      description: `[${entry.source}] ${sanitizeSingleLine(entry.description)}`,
    }));
  return hits.length > 0 ? hits : null;
}

function completeSubcommandArg(needle: string): Array<{ value: string; label: string; description: string }> | null {
  const hits = WORKFLOW_SUBCOMMAND_COMPLETIONS.filter((item) => item.value.startsWith(needle));
  return hits.length > 0 ? hits : null;
}

export function getWorkflowArgumentCompletions(
  prefix: string,
  cwd: string | null,
  env: NodeJS.ProcessEnv,
  cache?: WorkflowCompletionCache,
): Array<{ value: string; label: string; description: string }> | null {
  if (!isTeaWorkflowEnabledForCompletion(cwd, env)) return null;
  const trimmed = prefix.trim();
  const endsWithSpace = /\s$/.test(prefix);
  const tokens = trimmed ? trimmed.split(/\s+/) : [];
  const argSlot = tokens.length + (endsWithSpace ? 1 : 0);

  if (argSlot <= 1) return completeSubcommandArg((tokens[0] ?? "").toLowerCase());
  const sub = tokens[0]!.toLowerCase();
  if (sub !== "run" && sub !== "show") return null;

  if (argSlot === 2) {
    if (!cwd) return null;
    return completeWorkflowNameArg(sub, (endsWithSpace ? "" : tokens[1] ?? "").toLowerCase(), cwd, env, cache);
  }
  if (sub === "run") return cwd ? completeRunParamArgs(prefix, cwd, env, cache) : null;
  return argSlot === 3 ? completeShowRawFlag(tokens, endsWithSpace) : null;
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
      ctx.ui.notify(`Workflow "${name}" not found. Run /wf list to see available workflows.`, "error");
      return;
    }
    const sourceText = readWorkflowSourceText(entry);
    ctx.ui.notify(sourceText ? sanitizeCardText(sourceText) : `Unable to read workflow "${entry.name}".`, sourceText ? "info" : "error");
    return;
  }
  const { mountedSkillNames, mountedAgents, catalog } = loadCatalogContext(ctx.cwd, env);
  const entry = catalog.find((item) => item.name === name);
  if (!entry) {
    ctx.ui.notify(`Workflow "${name}" not found. Run /wf list to see available workflows.`, "error");
    return;
  }
  const sourceText = readWorkflowSourceText(entry);
  if (!sourceText) {
    ctx.ui.notify(`Unable to read workflow "${entry.name}".`, "error");
    return;
  }
  const compiled = await compileDiscoveredWorkflow(entry, sourceText, ctx.cwd, env);
  if (!compiled.ok) {
    ctx.ui.notify(`Workflow "${sanitizeSingleLine(entry.name)}" failed compile-def:\n${sanitizeCardText(compiled.error)}`, "error");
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
    ctx.ui.notify(`Unable to read valid twl.run.v1 file at: ${targetPath}`, "error");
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
  if (!sourceText) return `Unable to read workflow "${entry.name}".`;
  if (mode === "raw") return sourceText;
  const compiled = await compileDiscoveredWorkflow(entry, sourceText, cwd, env, signal);
  if (!compiled.ok) return `Workflow "${sanitizeSingleLine(entry.name)}" failed compile-def:\n${sanitizeCardText(compiled.error)}`;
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
        notifySafe(ctx, `Unable to read valid workflow run at: ${sanitizeSingleLine(runPath)}`, "error");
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
    ...catalog.map((e) => `${sanitizeSingleLine(e.name)} [${e.source}] — ${sanitizeSingleLine(e.description)}`),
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
      registerCloser: (closer) => observer.registerActivePanelCloser?.(closer),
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
    ctx.ui.notify(`Unknown /workflow subcommand "${sub}".\n${WORKFLOW_USAGE}`, "warning");
    return;
  }
  await route();
}
