import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveTeaHome } from "../../core/config-layers.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import {
  type SessionListItem,
  SessionRefService,
  createDefaultSessionRefService,
} from "../../core/tui/session-ref/service.js";
import type { AttachedSessionRef } from "../../core/tui/session-ref/types.js";
import { isInteractiveTuiMode } from "./branch-state.js";
import { openSessionRefPanel } from "./session-ref-panel-host.js";
import {
  READ_REFERENCED_SESSION_TOOL,
  SESSION_REF_NOTICE_MESSAGE_TYPE,
  computeRefsDigest,
  persistBranchSessionRefs,
  readBranchSessionRefs,
  restoreLastAnnouncedRefDigest,
  syncSessionRefDockWidget,
  syncSessionRefToolActivation,
} from "./session-ref-state.js";

const REF_SUBCOMMANDS = [
  { value: "list", label: "list", description: "List sessions currently referenced in this branch" },
  { value: "remove", label: "remove", description: "Detach a referenced session by id or prefix" },
  { value: "clear", label: "clear", description: "Detach all referenced sessions from this branch" },
] as const;

const ReadReferencedSessionParams = Type.Object({
  ref: Type.String({
    description: "Exact session ID (or unique prefix) from the user's explicitly referenced sessions.",
  }),
  action: Type.Union([Type.Literal("outline"), Type.Literal("read_turns"), Type.Literal("search")], {
    description: "Inspection mode: 'outline' for turn-by-turn TOC, 'search' for keyword hits, 'read_turns' for bounded turn content.",
  }),
  startTurn: Type.Optional(Type.Number({ description: "1-based start turn index for 'read_turns' (defaults to 1)." })),
  endTurn: Type.Optional(Type.Number({ description: "1-based inclusive end turn index for 'read_turns' (defaults to startTurn + 4)." })),
  query: Type.Optional(Type.String({ description: "Case-insensitive keyword or phrase to search for when action is 'search'." })),
  includeToolResults: Type.Optional(
    Type.Boolean({ description: "Whether to include toolResult outputs in 'read_turns' or 'search' (default false)." }),
  ),
  maxChars: Type.Optional(Type.Number({ description: "Optional character budget for 'read_turns' (default 12000, max 24000)." })),
});

interface SessionRefRuntime {
  sessionEpoch: number;
  lastAnnouncedDigest: string;
  activeCloser: (() => void) | null;
  panelOpen: boolean;
}

interface SessionManagerDirProbe {
  getSessionId?: () => string;
  getSessionDir?: () => string;
  getCustomSessionDir?: () => string | undefined;
}

function safeShortId(id: string): string {
  return sanitizeTerminalInlineText(id).slice(0, 8) || "session";
}

function getSessionProbe(ctx: ExtensionContext): { currentSessionId?: string; sessionDir?: string } {
  const sm = ctx.sessionManager as unknown as SessionManagerDirProbe | undefined;
  const currentSessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  const customDir = typeof sm?.getCustomSessionDir === "function" ? sm.getCustomSessionDir() : undefined;
  const sessionDir = customDir ?? (typeof sm?.getSessionDir === "function" ? sm.getSessionDir() : undefined);
  return { currentSessionId, sessionDir };
}

function isRefManagementInput(rawText: string): boolean {
  const trimmed = rawText.trimStart();
  return trimmed === "/ref" || trimmed.startsWith("/ref ");
}

function applyRefsUpdate(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  refs: readonly AttachedSessionRef[],
  openPicker: (c: ExtensionContext) => void,
): void {
  persistBranchSessionRefs(pi, refs);
  syncSessionRefToolActivation(pi, refs);
  syncSessionRefDockWidget(ctx, refs, () => openPicker(ctx));
}

function prependUnavailableAttachedItems(
  discovered: readonly SessionListItem[],
  attachedRefs: readonly AttachedSessionRef[],
  brokenKeys: ReadonlySet<string>,
): readonly SessionListItem[] {
  if (attachedRefs.length === 0 || brokenKeys.size === 0) return discovered;
  const presentKeys = new Set(discovered.map((i) => i.refKey));
  const missing: SessionListItem[] = [];
  for (const ref of attachedRefs) {
    if (!brokenKeys.has(ref.refKey) || presentKeys.has(ref.refKey)) continue;
    missing.push({
      refKey: ref.refKey,
      source: ref.source,
      id: ref.id,
      locator: ref.locator,
      cwd: ref.cwd,
      title: `[unavailable] ${sanitizeTerminalInlineText(ref.title) || safeShortId(ref.id)}`,
      createdAtMs: ref.attachedAtMs,
      updatedAtMs: ref.attachedAtMs,
      sourceMtimeMs: 0,
      sourceSizeBytes: 0,
      turnCount: 0,
      messageCount: 0,
      filesTouched: [],
      recentTopics: ["Source file missing or corrupted — press Enter to detach"],
      isCurrentProject: true,
    });
  }
  return missing.length > 0 ? [...missing, ...discovered] : discovered;
}

function reconcileSelectedRefs(
  service: SessionRefService,
  existingRefs: readonly AttachedSessionRef[],
  selectedKeys: readonly string[],
  itemsByKey: ReadonlyMap<string, SessionListItem>,
): { ok: true; refs: AttachedSessionRef[]; added: number; removed: number } | { ok: false; error: string } {
  const existingByKey = new Map(existingRefs.map((r) => [r.refKey, r]));
  const selectedSet = new Set(selectedKeys);
  const nextRefs = existingRefs.filter((ref) => selectedSet.has(ref.refKey));
  const removed = existingRefs.length - nextRefs.length;
  let added = 0;

  for (const key of selectedKeys) {
    if (existingByKey.has(key)) continue;
    const item = itemsByKey.get(key);
    if (!item) return { ok: false, error: `Selected session "${sanitizeTerminalInlineText(key)}" is no longer available.` };
    const prepared = service.prepareAttachedFromCatalogItem(item);
    if (!prepared.ok) return { ok: false, error: sanitizeTerminalInlineText(prepared.error) };
    nextRefs.push(prepared.ref);
    added += 1;
  }

  return { ok: true, refs: nextRefs, added, removed };
}

function formatAttachedListNotice(refs: readonly AttachedSessionRef[]): string {
  if (refs.length === 0) return "No historical sessions are referenced in this branch. Run /ref to attach one.";
  const lines = [`Referenced sessions (${refs.length}):`];
  for (const ref of refs) {
    lines.push(`- ${safeShortId(ref.id)} · ${sanitizeTerminalInlineText(ref.title)} (${sanitizeTerminalInlineText(ref.cwd || "unknown")})`);
  }
  return lines.join("\n");
}

function handleRemoveSubcommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  targetRaw: string,
  openPicker: (c: ExtensionContext) => void,
): void {
  const needle = targetRaw.trim();
  const refs = readBranchSessionRefs(ctx);
  if (!needle) {
    ctx.ui.notify("Usage: /ref remove <session-id-or-prefix>", "warning");
    return;
  }
  const lower = needle.toLowerCase();
  const exact = refs.find((r) => r.id === needle || r.refKey === needle);
  const matches = exact ? [exact] : refs.filter((r) => r.id.toLowerCase().startsWith(lower));
  if (matches.length === 0) {
    ctx.ui.notify(`No attached session matches "${sanitizeTerminalInlineText(needle)}".`, "warning");
    return;
  }
  if (matches.length > 1) {
    ctx.ui.notify(`Prefix "${sanitizeTerminalInlineText(needle)}" matches ${matches.length} attached sessions. Use a longer prefix.`, "warning");
    return;
  }
  const victim = matches[0]!;
  applyRefsUpdate(pi, ctx, refs.filter((r) => r.refKey !== victim.refKey), openPicker);
  ctx.ui.notify(`Detached session ${safeShortId(victim.id)} (${sanitizeTerminalInlineText(victim.title)}).`, "info");
}

async function handleDirectAttach(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  queryId: string;
  followUpPrompt: string;
  openPicker: (c: ExtensionContext) => void;
}): Promise<void> {
  const { pi, ctx, service, runtime, queryId, followUpPrompt, openPicker } = params;
  const startEpoch = runtime.sessionEpoch;
  if (ctx.signal?.aborted) return;

  const probe = getSessionProbe(ctx);
  let resolved;
  try {
    resolved = await service.resolveAndPrepareRef({
      queryId,
      cwd: ctx.cwd,
      currentSessionId: probe.currentSessionId,
      sessionDir: probe.sessionDir,
      signal: ctx.signal,
    });
  } catch (err) {
    if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return;
    const msg = err instanceof Error ? err.message : String(err);
    ctx.ui.notify(`Failed to attach session: ${sanitizeTerminalInlineText(msg)}`, "error");
    return;
  }
  if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return;

  if (!resolved.ok) {
    const suffix =
      resolved.code === "ambiguous" && resolved.candidates?.length
        ? `\nCandidates: ${resolved.candidates.map((c) => sanitizeTerminalInlineText(c.id).slice(0, 12)).join(", ")}`
        : "";
    ctx.ui.notify(`${sanitizeTerminalInlineText(resolved.error)}${suffix}`, "error");
    return;
  }

  const existing = readBranchSessionRefs(ctx);
  const already = existing.some((r) => r.refKey === resolved.ref.refKey);
  if (!already) applyRefsUpdate(pi, ctx, [...existing, resolved.ref], openPicker);
  const safeTitle = sanitizeTerminalInlineText(resolved.ref.title);
  const shortId = safeShortId(resolved.ref.id);
  ctx.ui.notify(
    already ? `Session ${shortId} (${safeTitle}) is already referenced.` : `Referenced session ${shortId} (${safeTitle}).`,
    "info",
  );
  if (followUpPrompt && typeof pi.sendUserMessage === "function") {
    pi.sendUserMessage(followUpPrompt, { deliverAs: "followUp" });
  }
}

async function runPickerFlow(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  openFromDock: (c: ExtensionContext) => void;
}): Promise<void> {
  const { pi, ctx, service, runtime, openFromDock } = params;
  if (runtime.panelOpen) return;
  runtime.panelOpen = true;
  const startEpoch = runtime.sessionEpoch;
  try {
    const probe = getSessionProbe(ctx);
    const attachedRefs = readBranchSessionRefs(ctx);
    const verifiedAttached = service.verifyAttachedRefs(attachedRefs);
    const brokenKeys = new Set(verifiedAttached.ok ? [] : verifiedAttached.failures.map((f) => f.ref.refKey));
    const discoveredCurrent = await service.listSessions({
      cwd: ctx.cwd,
      scope: "current",
      currentSessionId: probe.currentSessionId,
      sessionDir: probe.sessionDir,
      signal: ctx.signal,
    });
    if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return;
    const currentItems = prependUnavailableAttachedItems(discoveredCurrent, attachedRefs, brokenKeys);
    const outcome = await openSessionRefPanel({
      ctx,
      currentItems,
      attachedRefs,
      loadAllSessions: async (sig) =>
        prependUnavailableAttachedItems(
          await service.listSessions({
            cwd: ctx.cwd,
            scope: "all",
            currentSessionId: probe.currentSessionId,
            sessionDir: probe.sessionDir,
            signal: sig,
          }),
          attachedRefs,
          brokenKeys,
        ),
      signal: ctx.signal,
      getEpoch: () => runtime.sessionEpoch,
      setActiveCloser: (c) => {
        runtime.activeCloser = c;
      },
      clearActiveCloser: (c) => {
        if (runtime.activeCloser === c) runtime.activeCloser = null;
      },
    });
    if (outcome.kind !== "apply" || runtime.sessionEpoch !== startEpoch) return;
    const reconciled = reconcileSelectedRefs(service, attachedRefs, outcome.selectedKeys, outcome.itemsByKey);
    if (!reconciled.ok) {
      ctx.ui.notify(sanitizeTerminalInlineText(reconciled.error), "error");
      return;
    }
    if (reconciled.added === 0 && reconciled.removed === 0) return;
    applyRefsUpdate(pi, ctx, reconciled.refs, openFromDock);
    ctx.ui.notify(
      `Session references updated (${reconciled.refs.length} attached: +${reconciled.added} / -${reconciled.removed}).`,
      "info",
    );
  } catch (err) {
    if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return;
    const msg = err instanceof Error ? err.message : String(err);
    ctx.ui.notify(`Failed to open session picker: ${sanitizeTerminalInlineText(msg)}`, "error");
  } finally {
    runtime.panelOpen = false;
  }
}

function registerReadReferencedSessionTool(pi: ExtensionAPI, service: SessionRefService): void {
  pi.registerTool({
    name: READ_REFERENCED_SESSION_TOOL,
    label: "Read Referenced Session",
    description:
      "Read-only on-demand inspector for historical sessions explicitly attached by the user via /ref. Supports 'outline' (turn TOC), 'search' (keyword hits), and 'read_turns' (bounded turn window).",
    promptSnippet: "Inspect explicitly referenced historical sessions on demand (`outline`, `search`, `read_turns`).",
    parameters: ReadReferencedSessionParams,
    defaultActive: false,
    executionMode: "parallel",
    annotations: { readOnlyHint: true, idempotentHint: true },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Aborted." }], details: { ok: false, aborted: true } };
      const res = service.inspectAuthorizedRef(readBranchSessionRefs(ctx), params);
      if (!res.ok) {
        return { content: [{ type: "text", text: res.error }], isError: true, details: { ok: false, error: res.error } };
      }
      return {
        content: [{ type: "text", text: res.text }],
        details: { ok: true, ref: res.ref.id, action: params.action, summary: res.summary },
      };
    },
  });
}

async function handleRefCommand(params: {
  args: string;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  openFromDock: (c: ExtensionContext) => void;
}): Promise<void> {
  const { args, pi, ctx, service, runtime, openFromDock } = params;
  const trimmed = args.trim();
  if (!trimmed) {
    await runPickerFlow({ pi, ctx, service, runtime, openFromDock });
    return;
  }
  const spaceIdx = trimmed.search(/\s/);
  const first = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).trim();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const lower = first.toLowerCase();

  if (lower === "list" || lower === "ls") {
    ctx.ui.notify(formatAttachedListNotice(readBranchSessionRefs(ctx)), "info");
    return;
  }
  if (lower === "clear") {
    const current = readBranchSessionRefs(ctx);
    if (current.length === 0) {
      ctx.ui.notify("No referenced sessions to clear.", "info");
      return;
    }
    applyRefsUpdate(pi, ctx, [], openFromDock);
    ctx.ui.notify(`Cleared ${current.length} referenced session${current.length === 1 ? "" : "s"}.`, "info");
    return;
  }
  if (lower === "remove" || lower === "rm" || lower === "detach") {
    handleRemoveSubcommand(pi, ctx, rest, openFromDock);
    return;
  }
  await handleDirectAttach({ pi, ctx, service, runtime, queryId: first, followUpPrompt: rest, openPicker: openFromDock });
}

function handleRefInputGuard(
  service: SessionRefService,
  event: { text?: unknown; images?: unknown },
  ctx: ExtensionContext,
): { action: "continue" | "handled" } {
  const rawText = typeof event.text === "string" ? event.text : "";
  const hasImages = Array.isArray(event.images) && event.images.length > 0;
  if ((!rawText.trim() && !hasImages) || isRefManagementInput(rawText)) return { action: "continue" };
  const refs = readBranchSessionRefs(ctx);
  if (refs.length === 0) return { action: "continue" };

  const verified = service.verifyAttachedRefs(refs);
  if (verified.ok) return { action: "continue" };

  const detailLines = verified.failures.map(
    (f) => `- ${safeShortId(f.ref.id)} (${sanitizeTerminalInlineText(f.ref.title)}): ${sanitizeTerminalInlineText(f.error)}`,
  );
  const recovery =
    verified.failures.length === 1
      ? `Run /ref remove ${safeShortId(verified.failures[0]!.ref.id)} or /ref clear to recover.`
      : "Run /ref or /ref clear to remove broken references.";
  const fullMessage = `Blocked send: referenced source session is unavailable.\n${detailLines.join("\n")}\n${recovery}`;
  ctx.ui.notify(fullMessage, "error");
  if (!ctx.hasUI) process.stderr.write(`${fullMessage}\n`);

  if (rawText && isInteractiveTuiMode(ctx) && typeof ctx.ui.setEditorText === "function") {
    const existingDraft = typeof ctx.ui.getEditorText === "function" ? ctx.ui.getEditorText() : "";
    if (!existingDraft) ctx.ui.setEditorText(rawText);
  }
  return { action: "handled" };
}

function handleBeforeAgentStart(
  pi: ExtensionAPI,
  service: SessionRefService,
  runtime: SessionRefRuntime,
  ctx: ExtensionContext,
) {
  const refs = readBranchSessionRefs(ctx);
  syncSessionRefToolActivation(pi, refs);
  const digest = computeRefsDigest(refs);
  if (digest === runtime.lastAnnouncedDigest) return undefined;
  runtime.lastAnnouncedDigest = digest;
  return {
    message: {
      customType: SESSION_REF_NOTICE_MESSAGE_TYPE,
      content: service.buildCatalogNoticeContent(refs),
      display: false,
      details: { digest, refKeys: refs.map((r) => r.refKey) },
    },
  };
}

export function registerSessionRefExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  serviceOverride?: SessionRefService,
): void {
  const service = serviceOverride ?? createDefaultSessionRefService(resolveTeaHome(env));
  const runtime: SessionRefRuntime = { sessionEpoch: 0, lastAnnouncedDigest: "", activeCloser: null, panelOpen: false };
  const openFromDock = (ctx: ExtensionContext): void => {
    void runPickerFlow({ pi, ctx, service, runtime, openFromDock }).catch((err: unknown) => {
      void err;
    });
  };
  const syncFromBranch = (ctx: ExtensionContext): void => {
    const refs = readBranchSessionRefs(ctx);
    runtime.lastAnnouncedDigest = restoreLastAnnouncedRefDigest(ctx);
    syncSessionRefToolActivation(pi, refs);
    syncSessionRefDockWidget(ctx, refs, () => openFromDock(ctx));
  };
  const resetTransient = (): void => {
    runtime.sessionEpoch += 1;
    runtime.activeCloser?.();
    runtime.activeCloser = null;
  };

  registerReadReferencedSessionTool(pi, service);
  pi.registerCommand("ref", {
    description: "Reference historical sessions on demand (/ref [id [prompt] | list | remove <id> | clear])",
    getArgumentCompletions(prefix) {
      const needle = prefix.trim().toLowerCase();
      const hits = REF_SUBCOMMANDS.filter((item) => item.value.startsWith(needle));
      return hits.length > 0 ? hits.map((h) => ({ ...h })) : null;
    },
    async handler(args, ctx) {
      await handleRefCommand({ args, pi, ctx, service, runtime, openFromDock });
    },
  });
  pi.on("input", (event, ctx) => handleRefInputGuard(service, event, ctx));
  pi.on("before_agent_start", (_event, ctx) => handleBeforeAgentStart(pi, service, runtime, ctx));
  pi.on("session_start", (_event, ctx) => {
    resetTransient();
    syncFromBranch(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    resetTransient();
    syncFromBranch(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    syncFromBranch(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    resetTransient();
    runtime.lastAnnouncedDigest = "";
    syncSessionRefDockWidget(ctx, [], () => {});
  });
}
