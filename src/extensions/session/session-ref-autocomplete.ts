import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { truncateAnsiToWidth } from "../../core/tui/tui-primitives.js";
import {
  computeUniqueSessionRefPrefixes,
  extractSessionRefAutocompletePrefix,
  formatSessionRefToken,
  matchesSessionSearchTokens,
  tokenizeSessionSearchQuery,
} from "../../core/tui/session-ref/mention.js";
import { formatRelativeAge } from "../../core/tui/session-ref/panel-render.js";
import type { SessionListItem, SessionRefService } from "../../core/tui/session-ref/service.js";
import type { AttachedSessionRef } from "../../core/tui/session-ref/types.js";
import { isInteractiveTuiMode } from "./branch-state.js";

const SESSION_REF_PROVIDER_WRAPPED = Symbol.for("tea.sessionRefAutocompleteWrapped");
const TEA_AUTOCOMPLETE_BASE = Symbol.for("tea.autocompleteWrappedBase");
const AUTOCOMPLETE_CACHE_TTL_MS = 12_000;
const MAX_AUTOCOMPLETE_ITEMS = 25;

export interface SessionRefAutocompleteDeps {
  readonly service: SessionRefService;
  readonly getProbe: () =>
    | { readonly cwd: string; readonly currentSessionId?: string; readonly sessionDir?: string }
    | undefined;
  readonly getAttachedRefs: () => readonly AttachedSessionRef[];
}

function shortProjectName(cwd: string): string {
  const safe = sanitizeTerminalInlineText(cwd).replace(/[/\\]+$/, "");
  return safe ? basename(safe) || safe : "";
}

function scoreCandidate(
  item: SessionListItem,
  attachedSet: ReadonlySet<string>,
  tokens: readonly string[],
): number {
  let score = 0;
  if (attachedSet.has(item.refKey)) score += 40;
  if (item.isCurrentProject) score += 20;
  if (tokens.length > 0) {
    const first = tokens[0]!;
    if (item.id.toLowerCase().startsWith(first)) score += 30;
    else if (item.title.toLowerCase().startsWith(first)) score += 15;
  }
  return score;
}

function formatAutocompleteItems(
  items: readonly SessionListItem[],
  attachedRefs: readonly AttachedSessionRef[],
  needle: string,
  nowMs: number,
): AutocompleteItem[] {
  const attachedSet = new Set(attachedRefs.map((r) => r.refKey));
  const tokens = tokenizeSessionSearchQuery(needle);
  const matched = tokens.length > 0 ? items.filter((item) => matchesSessionSearchTokens(item, tokens)) : [...items];
  matched.sort((a, b) => {
    const diff = scoreCandidate(b, attachedSet, tokens) - scoreCandidate(a, attachedSet, tokens);
    return diff !== 0 ? diff : b.updatedAtMs - a.updatedAtMs;
  });

  const uniquePrefixes = computeUniqueSessionRefPrefixes(items);
  return matched.slice(0, MAX_AUTOCOMPLETE_ITEMS).map((item) => {
    const isAttached = attachedSet.has(item.refKey);
    const shortId = uniquePrefixes.get(item.id) ?? (sanitizeTerminalInlineText(item.id).slice(0, 8) || "session");
    const safeTitle = sanitizeTerminalInlineText(item.title) || shortId;
    const clippedTitle = truncateAnsiToWidth(safeTitle, 28, "…");
    const label = isAttached ? `● ${clippedTitle}` : clippedTitle;
    const proj = item.isCurrentProject ? "" : shortProjectName(item.cwd);
    const turns = item.turnCount > 0 ? `${item.turnCount}t` : "-";
    const age = formatRelativeAge(item.updatedAtMs, nowMs);
    const descParts = [isAttached ? "attached" : "", proj, turns, age, shortId].filter(Boolean);
    return {
      value: formatSessionRefToken(item, shortId),
      label,
      description: descParts.join(" · "),
    };
  });
}

function applySessionRefCompletion(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  item: AutocompleteItem,
  prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
  const line = lines[cursorLine] ?? "";
  const start = Math.max(0, cursorCol - prefix.length);
  const suffix = line.slice(cursorCol);
  const spacer = suffix.startsWith(" ") ? "" : " ";
  const nextLine = `${line.slice(0, start)}${item.value}${spacer}${suffix}`;
  const nextLines = [...lines];
  nextLines[cursorLine] = nextLine;
  return { lines: nextLines, cursorLine, cursorCol: start + item.value.length + 1 };
}

function makeAutocompleteScopeKey(probe: {
  readonly cwd: string;
  readonly currentSessionId?: string;
  readonly sessionDir?: string;
}): string {
  return `${probe.cwd}\0${probe.currentSessionId ?? ""}\0${probe.sessionDir ?? ""}`;
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => resolvePromise(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(val);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

class SessionRefCandidateCache {
  private readonly deps: SessionRefAutocompleteDeps;
  private cachedItems: readonly SessionListItem[] | null = null;
  private cachedScopeKey = "";
  private cachedAtMs = 0;
  private inFlight: Promise<readonly SessionListItem[]> | null = null;

  constructor(deps: SessionRefAutocompleteDeps) {
    this.deps = deps;
  }

  private refreshAsync(): Promise<readonly SessionListItem[]> {
    const probe = this.deps.getProbe();
    if (!probe) return Promise.resolve([]);
    const scopeKey = makeAutocompleteScopeKey(probe);
    if (this.inFlight && scopeKey === this.cachedScopeKey) return this.inFlight;
    const attachedKeys = new Set(this.deps.getAttachedRefs().map((r) => r.refKey));
    const task = this.deps.service
      .listSessions({
        cwd: probe.cwd,
        scope: "all",
        currentSessionId: probe.currentSessionId,
        sessionDir: probe.sessionDir,
        includeRefKeys: attachedKeys,
      })
      .then((items) => {
        const latestProbe = this.deps.getProbe();
        if (latestProbe && makeAutocompleteScopeKey(latestProbe) === scopeKey) {
          this.cachedItems = items;
          this.cachedScopeKey = scopeKey;
          this.cachedAtMs = Date.now();
        }
        return items;
      })
      .finally(() => {
        if (this.inFlight === task) this.inFlight = null;
      });
    this.cachedScopeKey = scopeKey;
    this.inFlight = task;
    return task;
  }

  async load(signal?: AbortSignal): Promise<readonly SessionListItem[]> {
    if (signal?.aborted) return [];
    const probe = this.deps.getProbe();
    if (!probe) {
      this.cachedItems = null;
      this.cachedAtMs = 0;
      this.cachedScopeKey = "";
      return [];
    }
    const scopeKey = makeAutocompleteScopeKey(probe);
    if (this.cachedScopeKey !== scopeKey) {
      this.cachedItems = null;
      this.cachedAtMs = 0;
      this.cachedScopeKey = scopeKey;
    }
    if (this.cachedItems && Date.now() - this.cachedAtMs < AUTOCOMPLETE_CACHE_TTL_MS) return this.cachedItems;
    if (this.cachedItems) {
      void this.refreshAsync().catch(() => undefined);
      return this.cachedItems;
    }
    const seeded = this.deps.service.listCachedSessions({
      cwd: probe.cwd,
      scope: "all",
      currentSessionId: probe.currentSessionId,
      includeRefKeys: new Set(this.deps.getAttachedRefs().map((r) => r.refKey)),
    });
    if (seeded.length > 0) {
      this.cachedItems = seeded;
      void this.refreshAsync().catch(() => undefined);
      return seeded;
    }
    try {
      return (await awaitWithSignal(this.refreshAsync(), signal)) ?? this.cachedItems ?? [];
    } catch {
      return this.cachedItems ?? [];
    }
  }
}

function createSessionRefCandidateLoader(deps: SessionRefAutocompleteDeps) {
  const cache = new SessionRefCandidateCache(deps);
  return (signal?: AbortSignal) => cache.load(signal);
}

function isProviderWrappedInChain(provider: AutocompleteProvider, marker: symbol): boolean {
  let cur: unknown = provider;
  const seen = new Set<unknown>();
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const rec = cur as Record<symbol, unknown>;
    if (rec[marker]) return true;
    cur = rec[TEA_AUTOCOMPLETE_BASE];
  }
  return false;
}

export function wrapSessionRefAutocompleteProvider(
  base: AutocompleteProvider,
  deps: SessionRefAutocompleteDeps,
): AutocompleteProvider {
  if (isProviderWrappedInChain(base, SESSION_REF_PROVIDER_WRAPPED)) return base;
  const loadCandidates = createSessionRefCandidateLoader(deps);
  const triggerCharacters = Array.from(new Set([...(base.triggerCharacters ?? []), "#"]));
  const wrapped: AutocompleteProvider & {
    [SESSION_REF_PROVIDER_WRAPPED]: true;
    [TEA_AUTOCOMPLETE_BASE]: AutocompleteProvider;
  } = {
    [SESSION_REF_PROVIDER_WRAPPED]: true,
    [TEA_AUTOCOMPLETE_BASE]: base,
    triggerCharacters,
    async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
      const hit = extractSessionRefAutocompletePrefix(lines[cursorLine] ?? "", cursorCol);
      if (!hit) return base.getSuggestions(lines, cursorLine, cursorCol, options);
      const candidates = await loadCandidates(options.signal);
      if (options.signal.aborted) return null;
      const items = formatAutocompleteItems(candidates, deps.getAttachedRefs(), hit.needle, Date.now());
      return items.length > 0 ? { prefix: hit.prefix, items } : null;
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      if (prefix.startsWith("#") && item.value.startsWith("#ref:")) {
        return applySessionRefCompletion(lines, cursorLine, cursorCol, item, prefix);
      }
      return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      if (extractSessionRefAutocompletePrefix(lines[cursorLine] ?? "", cursorCol)) return true;
      return base.shouldTriggerFileCompletion ? base.shouldTriggerFileCompletion(lines, cursorLine, cursorCol) : true;
    },
  };
  return wrapped;
}

const REF_SUBCOMMANDS = [
  { value: "list", label: "list", description: "List sessions currently referenced in this branch" },
  { value: "remove", label: "remove", description: "Detach a referenced session by id or prefix" },
  { value: "clear", label: "clear", description: "Detach all referenced sessions from this branch" },
  { value: "help", label: "help", description: "Show /ref and inline # session reference usage" },
] as const;

export function buildRefCommandCompletions(
  prefix: string,
  attachedRefs: readonly AttachedSessionRef[],
): AutocompleteItem[] | null {
  const trimmedStart = prefix.trimStart();
  const removeMatch = /^(remove|rm|detach)\s+(.*)$/i.exec(trimmedStart);
  if (removeMatch) {
    const verb = removeMatch[1]!;
    const argNeedle = (removeMatch[2] ?? "").trim().toLowerCase();
    const items = attachedRefs
      .filter((r) => !argNeedle || r.id.toLowerCase().startsWith(argNeedle) || r.title.toLowerCase().includes(argNeedle))
      .map((r) => {
        const safeId = sanitizeTerminalInlineText(r.id) || "session";
        const shortId = safeId.slice(0, 8);
        return {
          value: `${verb} ${safeId}`,
          label: shortId,
          description: sanitizeTerminalInlineText(r.title),
        };
      });
    return items.length > 0 ? items : null;
  }
  const needle = trimmedStart.toLowerCase();
  const hits = REF_SUBCOMMANDS.filter((item) => item.value.startsWith(needle));
  return hits.length > 0 ? hits.map((h) => ({ ...h })) : null;
}

export function attachSessionRefAutocompleteProvider(
  ctx: ExtensionContext,
  deps: SessionRefAutocompleteDeps,
): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const ui = ctx.ui as unknown as {
    addAutocompleteProvider?: (factory: (base: AutocompleteProvider) => AutocompleteProvider) => void;
  };
  if (typeof ui.addAutocompleteProvider !== "function") return false;
  ui.addAutocompleteProvider((base) => wrapSessionRefAutocompleteProvider(base, deps));
  return true;
}
