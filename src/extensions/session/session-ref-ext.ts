import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { extractSessionRefMentions } from "../../core/tui/session-ref/mention.js";
import type { SessionRefPanelTab, SessionRefToggleEvent } from "../../core/tui/session-ref/panel-state.js";
import {
  SessionRefService,
  createDefaultSessionRefService,
} from "../../core/tui/session-ref/service.js";
import type { AttachedSessionRef } from "../../core/tui/session-ref/types.js";
import { isInteractiveTuiMode } from "./branch-state.js";
import { attachSessionRefAutocompleteProvider, buildRefCommandCompletions } from "./session-ref-autocomplete.js";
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

const REF_HELP_TEXT = [
  "Session References (/ref & inline #):",
  "  #<query>                Type # anywhere in your prompt to pick & insert a session reference",
  "  /ref [query]            Open session manager (Attached pinned on top, Enter/click to toggle)",
  "  /ref <id> [prompt]      Attach a session by ID/prefix (and optionally send a prompt)",
  "  /ref list               List sessions currently attached to this branch",
  "  /ref remove <id>        Detach an attached session (Tab completes attached sessions)",
  "  /ref clear              Detach all referenced sessions",
].join("\n");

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
  activeCloser: (() => void) | null;
  panelToken: number | null;
  nextPanelToken: number;
  activeCtx?: ExtensionContext;
}

interface SessionManagerDirProbe {
  getSessionId?: () => string;
  getSessionDir?: () => string;
  getCustomSessionDir?: () => string | undefined;
}

function safeShortId(id: string): string {
  return sanitizeTerminalInlineText(id).slice(0, 8) || "session";
}

function getSessionProbe(ctx: ExtensionContext): { cwd: string; currentSessionId?: string; sessionDir?: string } {
  const sm = ctx.sessionManager as unknown as SessionManagerDirProbe | undefined;
  const currentSessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  const customDir = typeof sm?.getCustomSessionDir === "function" ? sm.getCustomSessionDir() : undefined;
  const sessionDir = customDir ?? (typeof sm?.getSessionDir === "function" ? sm.getSessionDir() : undefined);
  return { cwd: ctx.cwd, currentSessionId, sessionDir };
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

function formatAttachedListNotice(refs: readonly AttachedSessionRef[]): string {
  if (refs.length === 0) return "No historical sessions are referenced in this branch. Type # in prompt or run /ref to attach one.";
  const lines = [`Referenced sessions (${refs.length}):`];
  for (const ref of refs) {
    lines.push(`- ${safeShortId(ref.id)} · ${sanitizeTerminalInlineText(ref.title)} (${sanitizeTerminalInlineText(ref.cwd || "unknown")})`);
  }
  return lines.join("\n");
}

function restoreDraftAndReportBlock(ctx: ExtensionContext, rawText: string, message: string): void {
  ctx.ui.notify(message, "error");
  if (!ctx.hasUI) process.stderr.write(`${message}\n`);
  if (rawText && isInteractiveTuiMode(ctx) && typeof ctx.ui.setEditorText === "function") {
    const existingDraft = typeof ctx.ui.getEditorText === "function" ? ctx.ui.getEditorText() : "";
    if (!existingDraft) ctx.ui.setEditorText(rawText);
  }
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

function formatAttachFailureMessage(resolved: {
  readonly code: string;
  readonly error: string;
  readonly candidates?: ReadonlyArray<{ readonly id: string }>;
}): string {
  const suffix =
    resolved.code === "ambiguous" && resolved.candidates?.length
      ? `\nCandidates: ${resolved.candidates.map((c) => sanitizeTerminalInlineText(c.id).slice(0, 12)).join(", ")}`
      : "";
  return `${sanitizeTerminalInlineText(resolved.error)}${suffix}`;
}

function commitDirectAttach(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  ref: AttachedSessionRef;
  followUpPrompt: string;
  openPicker: (c: ExtensionContext, opts?: { initialQuery?: string; initialTab?: SessionRefPanelTab }) => void;
}): void {
  const { pi, ctx, ref, followUpPrompt, openPicker } = params;
  const existing = readBranchSessionRefs(ctx);
  const already = existing.some((r) => r.refKey === ref.refKey);
  if (!already) applyRefsUpdate(pi, ctx, [...existing, ref], (c) => openPicker(c));
  const safeTitle = sanitizeTerminalInlineText(ref.title);
  const shortId = safeShortId(ref.id);
  ctx.ui.notify(
    already ? `Session ${shortId} (${safeTitle}) is already referenced.` : `Referenced session ${shortId} (${safeTitle}).`,
    "info",
  );
  if (followUpPrompt && typeof pi.sendUserMessage === "function") {
    pi.sendUserMessage(followUpPrompt, { deliverAs: "followUp" });
  }
}

async function handleDirectAttach(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  queryId: string;
  followUpPrompt: string;
  rawArgs: string;
  openPicker: (c: ExtensionContext, opts?: { initialQuery?: string; initialTab?: SessionRefPanelTab }) => void;
}): Promise<void> {
  const { pi, ctx, service, runtime, queryId, followUpPrompt, rawArgs, openPicker } = params;
  const startEpoch = runtime.sessionEpoch;
  if (ctx.signal?.aborted) return;

  const probe = getSessionProbe(ctx);
  let resolved;
  try {
    resolved = await service.resolveAndPrepareRef({
      queryId,
      cwd: probe.cwd,
      currentSessionId: probe.currentSessionId,
      sessionDir: probe.sessionDir,
      signal: ctx.signal,
    });
  } catch (err) {
    if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return;
    ctx.ui.notify(`Failed to attach session: ${sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err))}`, "error");
    return;
  }
  if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return;

  if (!resolved.ok) {
    if (resolved.code === "not_found" && !followUpPrompt && isInteractiveTuiMode(ctx)) {
      await runPickerFlow({ pi, ctx, service, runtime, openFromDock: openPicker, initialQuery: rawArgs });
      return;
    }
    ctx.ui.notify(formatAttachFailureMessage(resolved), "error");
    return;
  }

  commitDirectAttach({ pi, ctx, ref: resolved.ref, followUpPrompt, openPicker });
}

function createLiveToggleHandler(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  startEpoch: number;
  sessionDir?: string;
  openFromDock: (c: ExtensionContext, opts?: { initialQuery?: string; initialTab?: SessionRefPanelTab }) => void;
}) {
  const { pi, ctx, service, runtime, startEpoch, sessionDir, openFromDock } = params;
  return (event: SessionRefToggleEvent): { ok: true } | { ok: false; error: string } => {
    if (runtime.sessionEpoch !== startEpoch) return { ok: false, error: "Session changed." };
    const current = readBranchSessionRefs(ctx);
    if (!event.nextAttached) {
      const next = current.filter((r) => r.refKey !== event.refKey);
      if (next.length !== current.length) applyRefsUpdate(pi, ctx, next, (c) => openFromDock(c));
      return { ok: true };
    }
    if (current.some((r) => r.refKey === event.refKey)) return { ok: true };
    const prepared = service.prepareAttachedFromCatalogItem(event.item, sessionDir);
    if (!prepared.ok) return { ok: false, error: sanitizeTerminalInlineText(prepared.error) };
    applyRefsUpdate(pi, ctx, [...current, prepared.ref], (c) => openFromDock(c));
    return { ok: true };
  };
}

async function runPickerFlow(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  openFromDock: (c: ExtensionContext, opts?: { initialQuery?: string; initialTab?: SessionRefPanelTab }) => void;
  initialQuery?: string;
  initialTab?: SessionRefPanelTab;
}): Promise<void> {
  const { pi, ctx, service, runtime, openFromDock, initialQuery, initialTab } = params;
  if (runtime.panelToken !== null) return;
  runtime.nextPanelToken += 1;
  const token = runtime.nextPanelToken;
  runtime.panelToken = token;
  const startEpoch = runtime.sessionEpoch;
  try {
    const probe = getSessionProbe(ctx);
    const attachedRefs = readBranchSessionRefs(ctx);
    const attachedKeys = new Set(attachedRefs.map((r) => r.refKey));
    const verifiedAttached = service.verifyAttachedRefs(attachedRefs, probe.sessionDir);
    const brokenKeys = new Set(verifiedAttached.ok ? [] : verifiedAttached.failures.map((f) => f.ref.refKey));
    const listOpts = { cwd: probe.cwd, currentSessionId: probe.currentSessionId, sessionDir: probe.sessionDir, includeRefKeys: attachedKeys };

    await openSessionRefPanel({
      ctx,
      currentItems: service.listCachedSessions({ cwd: probe.cwd, scope: "current", currentSessionId: probe.currentSessionId, includeRefKeys: attachedKeys }),
      attachedRefs,
      brokenKeys,
      initialQuery,
      initialTab,
      loadCurrentSessions: (sig) => service.listSessions({ ...listOpts, scope: "current", signal: sig }),
      loadAllSessions: (sig) => service.listSessions({ ...listOpts, scope: "all", signal: sig }),
      onToggle: createLiveToggleHandler({ pi, ctx, service, runtime, startEpoch, sessionDir: probe.sessionDir, openFromDock }),
      onClearAll: () => {
        if (runtime.sessionEpoch === startEpoch && readBranchSessionRefs(ctx).length > 0) {
          applyRefsUpdate(pi, ctx, [], (c) => openFromDock(c));
        }
      },
      loadOutline: (item) => service.getSessionOutlinePreview(item, probe.sessionDir),
      signal: ctx.signal,
      getEpoch: () => runtime.sessionEpoch,
      setActiveCloser: (c) => {
        if (runtime.panelToken === token) runtime.activeCloser = c;
      },
      clearActiveCloser: (c) => { if (runtime.activeCloser === c) runtime.activeCloser = null; },
    });
  } catch (err) {
    if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return;
    ctx.ui.notify(`Failed to open session picker: ${sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err))}`, "error");
  } finally {
    if (runtime.panelToken === token) runtime.panelToken = null;
  }
}

function registerReadReferencedSessionTool(pi: ExtensionAPI, service: SessionRefService): void {
  pi.registerTool({
    name: READ_REFERENCED_SESSION_TOOL,
    label: "Read Referenced Session",
    description:
      "Read-only on-demand inspector for historical sessions explicitly attached by the user via /ref or inline #ref: mentions. Supports 'outline' (turn TOC), 'search' (keyword hits), and 'read_turns' (bounded turn window).",
    promptSnippet: "Inspect explicitly referenced historical sessions on demand (`outline`, `search`, `read_turns`).",
    parameters: ReadReferencedSessionParams,
    defaultActive: false,
    executionMode: "parallel",
    annotations: { readOnlyHint: true, idempotentHint: true },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Aborted." }], details: { ok: false, aborted: true } };
      const probe = getSessionProbe(ctx);
      const res = service.inspectAuthorizedRef(readBranchSessionRefs(ctx), params, probe.sessionDir);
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
  openFromDock: (c: ExtensionContext, opts?: { initialQuery?: string; initialTab?: SessionRefPanelTab }) => void;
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

  if (lower === "help" || lower === "-h" || lower === "--help") {
    ctx.ui.notify(REF_HELP_TEXT, "info");
    return;
  }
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
    applyRefsUpdate(pi, ctx, [], (c) => openFromDock(c));
    ctx.ui.notify(`Cleared ${current.length} referenced session${current.length === 1 ? "" : "s"}.`, "info");
    return;
  }
  if (lower === "remove" || lower === "rm" || lower === "detach") {
    handleRemoveSubcommand(pi, ctx, rest, (c) => openFromDock(c));
    return;
  }
  await handleDirectAttach({
    pi,
    ctx,
    service,
    runtime,
    queryId: first,
    followUpPrompt: rest,
    rawArgs: trimmed,
    openPicker: openFromDock,
  });
}

async function resolveInlineMentionsOnInput(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  rawText: string;
  openPicker: (c: ExtensionContext) => void;
}): Promise<{ ok: true } | { ok: false }> {
  const { pi, ctx, service, runtime, rawText, openPicker } = params;
  const mentions = extractSessionRefMentions(rawText);
  if (mentions.length === 0) return { ok: true };
  if (ctx.signal?.aborted) return { ok: false };

  const startEpoch = runtime.sessionEpoch;
  const probe = getSessionProbe(ctx);
  const existing = readBranchSessionRefs(ctx);
  const merged = [...existing];
  const existingKeys = new Set(existing.map((r) => r.refKey));
  const errors: string[] = [];

  for (const mention of mentions) {
    let res;
    try {
      res = await service.resolveAndPrepareRef({
        queryId: mention.idQuery,
        cwd: probe.cwd,
        currentSessionId: probe.currentSessionId,
        sessionDir: probe.sessionDir,
        signal: ctx.signal,
      });
    } catch (err) {
      if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return { ok: false };
      errors.push(`- ${sanitizeTerminalInlineText(mention.raw)}: ${sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err))}`);
      continue;
    }
    if (ctx.signal?.aborted || runtime.sessionEpoch !== startEpoch) return { ok: false };
    if (!res.ok) {
      errors.push(`- ${sanitizeTerminalInlineText(mention.raw)}: ${sanitizeTerminalInlineText(res.error)}`);
      continue;
    }
    if (!existingKeys.has(res.ref.refKey)) {
      existingKeys.add(res.ref.refKey);
      merged.push(res.ref);
    }
  }

  if (errors.length > 0) {
    restoreDraftAndReportBlock(
      ctx,
      rawText,
      `Blocked send: invalid inline session reference.\n${errors.join("\n")}\nUse # to pick a valid session or edit your message.`,
    );
    return { ok: false };
  }

  if (merged.length !== existing.length) applyRefsUpdate(pi, ctx, merged, openPicker);
  return { ok: true };
}

async function handleRefInputGuard(params: {
  pi: ExtensionAPI;
  service: SessionRefService;
  runtime: SessionRefRuntime;
  event: { text?: unknown; images?: unknown };
  ctx: ExtensionContext;
  openPicker: (c: ExtensionContext) => void;
}): Promise<{ action: "continue" | "handled" }> {
  const { pi, service, runtime, event, ctx, openPicker } = params;
  const rawText = typeof event.text === "string" ? event.text : "";
  const hasImages = Array.isArray(event.images) && event.images.length > 0;
  if ((!rawText.trim() && !hasImages) || isRefManagementInput(rawText)) return { action: "continue" };

  if (rawText) {
    const inlineRes = await resolveInlineMentionsOnInput({ pi, ctx, service, runtime, rawText, openPicker });
    if (!inlineRes.ok) return { action: "handled" };
  }

  const refs = readBranchSessionRefs(ctx);
  if (refs.length === 0) return { action: "continue" };

  const verified = service.verifyAttachedRefs(refs, getSessionProbe(ctx).sessionDir);
  if (verified.ok) return { action: "continue" };

  const detailLines = verified.failures.map(
    (f) => `- ${safeShortId(f.ref.id)} (${sanitizeTerminalInlineText(f.ref.title)}): ${sanitizeTerminalInlineText(f.error)}`,
  );
  const recovery =
    verified.failures.length === 1
      ? `Run /ref remove ${safeShortId(verified.failures[0]!.ref.id)} or /ref clear to recover.`
      : "Run /ref or /ref clear to remove broken references.";
  restoreDraftAndReportBlock(
    ctx,
    rawText,
    `Blocked send: referenced source session is unavailable.\n${detailLines.join("\n")}\n${recovery}`,
  );
  return { action: "handled" };
}

function handleBeforeAgentStart(
  pi: ExtensionAPI,
  service: SessionRefService,
  ctx: ExtensionContext,
) {
  const refs = readBranchSessionRefs(ctx);
  syncSessionRefToolActivation(pi, refs);
  const digest = computeRefsDigest(refs);
  if (digest === restoreLastAnnouncedRefDigest(ctx)) return undefined;
  return {
    message: {
      customType: SESSION_REF_NOTICE_MESSAGE_TYPE,
      content: service.buildCatalogNoticeContent(refs, getSessionProbe(ctx).sessionDir),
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
  const runtime: SessionRefRuntime = { sessionEpoch: 0, activeCloser: null, panelToken: null, nextPanelToken: 0 };
  const openFromDock = (ctx: ExtensionContext, opts?: { initialQuery?: string; initialTab?: SessionRefPanelTab }): void => {
    void runPickerFlow({ pi, ctx, service, runtime, openFromDock, initialQuery: opts?.initialQuery, initialTab: opts?.initialTab }).catch((err: unknown) => {
      void err;
    });
  };
  const syncFromBranch = (ctx: ExtensionContext): void => {
    const refs = readBranchSessionRefs(ctx);
    syncSessionRefToolActivation(pi, refs);
    syncSessionRefDockWidget(ctx, refs, () => openFromDock(ctx));
  };
  const resetTransient = (): void => {
    runtime.sessionEpoch += 1;
    runtime.panelToken = null;
    const closer = runtime.activeCloser;
    runtime.activeCloser = null;
    closer?.();
  };

  registerReadReferencedSessionTool(pi, service);
  pi.registerCommand("ref", {
    description: "Reference historical sessions (/ref [query | id [prompt] | list | remove <id> | clear], or type # in prompt)",
    getArgumentCompletions: (prefix) =>
      buildRefCommandCompletions(prefix, runtime.activeCtx ? readBranchSessionRefs(runtime.activeCtx) : []),
    async handler(args, ctx) {
      runtime.activeCtx = ctx;
      await handleRefCommand({ args, pi, ctx, service, runtime, openFromDock });
    },
  });
  pi.on("input", (event, ctx) => handleRefInputGuard({ pi, service, runtime, event, ctx, openPicker: (c) => openFromDock(c) }));
  pi.on("before_agent_start", (_event, ctx) => handleBeforeAgentStart(pi, service, ctx));
  pi.on("session_start", (_event, ctx) => {
    resetTransient();
    runtime.activeCtx = ctx;
    attachSessionRefAutocompleteProvider(ctx, {
      service,
      getProbe: () => (runtime.activeCtx ? getSessionProbe(runtime.activeCtx) : undefined),
      getAttachedRefs: () => (runtime.activeCtx ? readBranchSessionRefs(runtime.activeCtx) : []),
    });
    syncFromBranch(ctx);
  });
  pi.on("session_tree", (_event, ctx) => { resetTransient(); runtime.activeCtx = ctx; syncFromBranch(ctx); });
  pi.on("session_compact", (_event, ctx) => { runtime.activeCtx = ctx; syncFromBranch(ctx); });
  pi.on("session_shutdown", (_event, ctx) => { resetTransient(); runtime.activeCtx = undefined; syncSessionRefDockWidget(ctx, [], () => {}); });
}
