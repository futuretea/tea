import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { sanitizeCardText } from "../../core/guard/terminal-sanitize.js";
import { expandMountPacks } from "../../core/mounts.js";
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

export interface WorkflowCompletionCache {
  cwd: string;
  atMs: number;
  entries: DiscoveredWorkflow[];
  paramHints?: Map<string, readonly WorkflowParamHint[]>;
}

const COMPLETION_CACHE_TTL_MS = 2_000;

export function sanitizeWorkflowSingleLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ");
}

export function loadWorkflowCatalogOnly(cwd: string, env: NodeJS.ProcessEnv): DiscoveredWorkflow[] {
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
  return `${sanitizeWorkflowSingleLine(hint.typeLabel)} · ${requirement}`;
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
      label: `${sanitizeWorkflowSingleLine(item.key)}=`,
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
      label: sanitizeWorkflowSingleLine(entry.name),
      description: `[${entry.source}] ${sanitizeWorkflowSingleLine(entry.description)}`,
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
