import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
  discoverUndisclosedNestedAgentsFiles,
  extractAccessedPathsFromToolEvent,
  formatNestedAgentsReminder,
} from "../../src/core/guard/context/nested-agents-md.js";
import { sanitizeOutboundContextMessages } from "../../src/core/guard/context/message-sanitizer.js";
import {
  BG_ACTIVE_NOTICE_MESSAGE_TYPE,
  DATE_NOTICE_MESSAGE_TYPE,
  INTERRUPTION_NOTICE_MESSAGE_TYPE,
  buildPostCompactionActiveBgNotice,
  buildUserInterruptionNotice,
  resolveDateTimeZoneNotice,
} from "../../src/core/guard/context/session-reminders.js";
import { hasAnsiCNulEscape, isBareGitRepoDir, readAnsiCSingleQuoted } from "../../src/core/guard/shell/shell-safety.js";
import { RepeatedIdenticalToolCallGuard } from "../../src/core/guard/stream-loop-guard.js";
import { hasUnsafeShellChars } from "../../src/core/guard/terminal-sanitize.js";
import { detectGitWriteSubcommand, evaluateToolCallGuardrail, isShellMutatingCommand } from "../../src/core/guardrails.js";
import {
  findProtectedPathHitForFile,
  findProtectedPathHitInCommand,
  hasDanglingSymlinkInChain,
} from "../../src/core/protected-paths.js";
import { createInitialSubagentTracker, createSubagentPolicyExtension } from "../../src/core/subagent/policy-hooks.js";
import { formatSubagentPartialBody } from "../../src/core/subagent/run-history.js";
import { BgProcessManager, formatIncrementalBgLogsBody } from "../../src/core/tui/bg-process-manager.js";
import { formatTodoToolSummary } from "../../src/core/tui/todo/graph.js";
import { applyOptionalPostToolGuards, createOptionalGuardsState } from "../../src/extensions/guard/tool-output-guard.js";
import { registerSessionRemindersExtension } from "../../src/extensions/session/reminders/index.js";
import { registerBgTasksExtension } from "../../src/extensions/tui/bg-tasks-ext.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForBgCondition(
  mgr: BgProcessManager,
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  if (predicate()) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for background process condition.`));
    }, timeoutMs);
    const unsub = mgr.subscribe(() => {
      if (!predicate()) return;
      clearTimeout(timer);
      unsub();
      resolve();
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Slice B: Append-Only Session Reminders & On-Demand Nested AGENTS.md", () => {
  it("discovers nested AGENTS.md/CLAUDE.md on demand, skips root and self-known reads, and resets after compaction", () => {
    const root = makeTempDir("tea-nested-agents-");
    mkdirSync(join(root, "packages", "auth", "src"), { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "root instructions (loaded at startup)");
    writeFileSync(join(root, "packages", "auth", "AGENTS.md"), "Always validate JWT exp and aud.");
    writeFileSync(join(root, "packages", "auth", "src", "login.ts"), "export const x = 1;");

    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const branchEntries: unknown[] = [];
    const pi = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry(customType: string, data: unknown) {
        branchEntries.push({ type: "custom", customType, data });
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: root,
      sessionManager: {
        getBranch: () => branchEntries,
      },
    } as unknown as ExtensionContext;

    registerSessionRemindersExtension(pi, process.env);
    const toolResultHandler = handlers.get("tool_result")![0]!;

    // First read in packages/auth/src/login.ts discovers packages/auth/AGENTS.md (not root AGENTS.md).
    const first = toolResultHandler(
      {
        toolName: "read",
        input: { path: "packages/auth/src/login.ts" },
        isError: false,
        content: [{ type: "text", text: "export const x = 1;" }],
        structuredContent: { ok: true },
      },
      ctx,
    ) as { content: Array<{ text: string }>; structuredContent?: unknown } | undefined;

    expect(first).toBeDefined();
    expect(first?.structuredContent).toEqual({ ok: true });
    expect(first?.content.at(-1)?.text).toContain("packages/auth/AGENTS.md");
    expect(first?.content.at(-1)?.text).toContain("Always validate JWT exp and aud.");
    expect(first?.content.at(-1)?.text).not.toContain("root instructions");

    // Second read in the same package does NOT re-inject the already disclosed file.
    const second = toolResultHandler(
      {
        toolName: "bash",
        input: { command: "cd packages/auth && ls src" },
        isError: false,
        content: [{ type: "text", text: "login.ts" }],
      },
      ctx,
    );
    expect(second).toBeUndefined();

    // After a compaction boundary, branch fold resets and re-discovers when accessed again!
    branchEntries.push({ type: "compaction", id: "cmp-1" });
    const third = toolResultHandler(
      {
        toolName: "read",
        input: { path: "packages/auth/src/login.ts" },
        isError: false,
        content: [{ type: "text", text: "export const x = 1;" }],
      },
      ctx,
    ) as { content: Array<{ text: string }> } | undefined;
    expect(third?.content.at(-1)?.text).toContain("packages/auth/AGENTS.md");

    // Directly reading CLAUDE.md (or via bash `cat`) marks it self-known without echoing redundantly.
    writeFileSync(join(root, "packages", "auth", "CLAUDE.md"), "Direct read file");
    const directRead = toolResultHandler(
      {
        toolName: "read",
        input: { path: "packages/auth/CLAUDE.md" },
        isError: false,
        content: [{ type: "text", text: "Direct read file" }],
      },
      ctx,
    );
    expect(directRead).toBeUndefined();
    mkdirSync(join(root, "packages", "billing"), { recursive: true });
    writeFileSync(join(root, "packages", "billing", "AGENTS.md"), "Billing rules");
    const bashCatDirect = toolResultHandler(
      {
        toolName: "bash",
        input: { command: "cat packages/billing/AGENTS.md" },
        isError: false,
        content: [{ type: "text", text: "Billing rules" }],
      },
      ctx,
    );
    expect(bashCatDirect).toBeUndefined();
    expect(
      branchEntries.some(
        (e) =>
          typeof e === "object" &&
          e !== null &&
          (e as { customType?: unknown }).customType === NESTED_AGENTS_DISCLOSED_ENTRY_TYPE,
      ),
    ).toBe(true);

    // Pure helper sanity check for bash path extraction & symlink refusal outside root.
    const outside = makeTempDir("tea-outside-agents-");
    writeFileSync(join(outside, "AGENTS.md"), "SECRET OUTSIDE");
    symlinkSync(join(outside, "AGENTS.md"), join(root, "packages", "auth", "src", "AGENTS.md"));
    const extracted = extractAccessedPathsFromToolEvent({
      toolName: "bash",
      input: { command: "cd packages/auth/src && ls" },
      cwd: root,
    });
    const escaped = discoverUndisclosedNestedAgentsFiles({
      accessedPaths: extracted.accessedPaths,
      cwd: root,
      disclosedCanonicalPaths: new Set(),
    });
    expect(formatNestedAgentsReminder(escaped)).not.toContain("SECRET OUTSIDE");
  });

  it("emits KV-cache-safe date/timezone rollover, user-interruption, and post-compaction active-bg reminders", () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const branchEntries: unknown[] = [];
    let currentDay = new Date("2026-12-25T10:00:00Z");
    let runningTasks: Array<{ id: string; kind: "process" | "subagent"; label: string }> = [];

    const pi = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: "/tmp",
      sessionManager: { getBranch: () => branchEntries },
    } as unknown as ExtensionContext;

    registerSessionRemindersExtension(pi, process.env, {
      getActiveBackgroundTasks: () => runningTasks,
      now: () => currentDay,
      timeZone: () => "UTC",
    });

    const beforeStart = handlers.get("before_agent_start")![0]!;
    const agentSettled = handlers.get("agent_settled")![0]!;
    const sessionCompact = handlers.get("session_compact")![0]!;

    // Turn 1 emits initial date/timezone reminder.
    const t1 = beforeStart({ messageType: "user" }, ctx) as {
      message?: { customType: string; content: string; display: false; details?: unknown };
    };
    expect(t1?.message?.customType).toBe(DATE_NOTICE_MESSAGE_TYPE);
    expect(t1?.message?.content).toContain("2026-12-25");
    expect(t1?.message?.display).toBe(false);
    branchEntries.push({
      type: "custom_message",
      customType: t1.message!.customType,
      details: t1.message!.details,
    });

    // Turn 2 on same date emits nothing (zero noise, zero cache bust).
    expect(beforeStart({ messageType: "user" }, ctx)).toBeUndefined();

    // User abort arms one-shot interruption notice on next turn.
    agentSettled({ aborted: true }, ctx);
    const t3 = beforeStart({ messageType: "user" }, ctx) as {
      message?: { customType: string; content: string };
    };
    expect(t3?.message?.customType).toBe(INTERRUPTION_NOTICE_MESSAGE_TYPE);
    expect(t3?.message?.content).toContain("interrupted before completion");
    expect(beforeStart({ messageType: "user" }, ctx)).toBeUndefined();

    // Midnight rollover emits updated date notice.
    currentDay = new Date("2026-12-26T00:05:00Z");
    const t4 = beforeStart({ messageType: "user" }, ctx) as {
      message?: { content: string; details?: unknown };
    };
    expect(t4?.message?.content).toContain("2026-12-26");
    branchEntries.push({ type: "custom_message", customType: DATE_NOTICE_MESSAGE_TYPE, details: t4.message!.details });

    // Post-compaction with running background task emits active-bg reminder + refreshed date.
    branchEntries.push({ type: "compaction", id: "c1" });
    runningTasks = [{ id: "sh-1", kind: "process", label: "pnpm dev" }];
    sessionCompact({}, ctx);
    const t5 = beforeStart({ messageType: "user" }, ctx) as { message?: { content: string } };
    expect(t5?.message?.content).toContain("2026-12-26");
    expect(t5?.message?.content).toContain("sh-1");
    expect(t5?.message?.content).toContain("pnpm dev");

    expect(resolveDateTimeZoneNotice({ lastDisclosed: { localDate: "2026-12-26", timeZone: "UTC" }, now: currentDay, timeZone: "UTC" })).toBeNull();
    expect(buildUserInterruptionNotice()).toContain("interrupted");
    expect(buildPostCompactionActiveBgNotice([])).toBeNull();
    expect(BG_ACTIVE_NOTICE_MESSAGE_TYPE).toBe("tea-bg-active-notice");

    // Secret redaction happens BEFORE slicing in buildPostCompactionActiveBgNotice (even across 120-char boundary):
    const secretToken = `sk-ant-api03-${"A".repeat(48)}`;
    const secretLabel = `${"x".repeat(100)} ${secretToken} tail`;
    const redactedNotice = buildPostCompactionActiveBgNotice([{ id: "sh-9", kind: "process", label: secretLabel }]);
    expect(redactedNotice).not.toBeNull();
    expect(redactedNotice!).not.toContain("sk-ant-api03-");
    expect(redactedNotice!).not.toContain("AAAAAAAA");
  });
});

describe("Slice B: Progressive Output-Aware Repeat-Breaker, Incremental Bg Logs, Subagent & Todo Hints", () => {
  it("escalates nudges at streaks 3, 5, 8 and aborts at 20 while preserving polling immunity", () => {
    const guard = new RepeatedIdenticalToolCallGuard();
    // Evolving output (polling) never triggers a nudge:
    for (let i = 1; i <= 10; i += 1) {
      expect(
        guard.observeProgressive({ toolName: "bash", input: { command: "poll" }, isError: false, output: `line-${i}` }).kind,
      ).toBe("none");
    }

    guard.reset();
    const state = createOptionalGuardsState();
    const guardrails = {
      readonly: false,
      gitWriteAuth: false,
      secretDrop: true,
      protectedPaths: [],
      protectWorkflowState: true,
      streamLoopGuard: true,
    };
    let aborted = false;
    const mockCtx = {
      cwd: "/tmp",
      hasUI: true,
      ui: { notify: () => {} },
      abort: () => { aborted = true; },
    } as unknown as ExtensionContext;

    const observedNudges: number[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const res = applyOptionalPostToolGuards(
        {
          toolName: "grep",
          input: { pattern: "missing" },
          isError: false,
          content: [{ type: "text", text: "no matches" }],
          structuredContent: { count: 0 },
        },
        guardrails,
        mockCtx,
        state,
      );
      if (res?.content.some((p) => p.text?.includes("<system-reminder>"))) {
        observedNudges.push(i);
        expect(res.structuredContent).toEqual({ count: 0 });
      }
    }
    expect(observedNudges).toEqual([3, 5, 8]);
    expect(aborted).toBe(true);

    // Subagent policy-hooks also wire progressive nudges (3, 5, 8) + structuredContent preservation + hard abort (20):
    const subHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const subPi = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = subHandlers.get(event) ?? [];
        list.push(fn);
        subHandlers.set(event, list);
      },
    } as unknown as ExtensionAPI;
    let subAborted = false;
    const tracker = createInitialSubagentTracker(Date.now() + 60_000);
    createSubagentPolicyExtension(
      { prompt: "audit", cwd: "/tmp", agentDir: "/tmp" },
      "readonly",
      new Set(["grep"]),
      guardrails,
      undefined,
      tracker,
      () => { subAborted = true; },
    )(subPi);
    const subToolResult = subHandlers.get("tool_result")![0]!;
    const subNudges: number[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const out = subToolResult({
        toolCallId: `sub-${i}`,
        toolName: "grep",
        input: { pattern: "same" },
        isError: false,
        content: [{ type: "text", text: "empty" }],
        structuredContent: { matches: 0 },
      }) as { content?: Array<{ text?: string }>; structuredContent?: unknown } | undefined;
      if (out?.content?.some((p) => p.text?.includes("<system-reminder>"))) {
        subNudges.push(i);
        expect(out.structuredContent).toEqual({ matches: 0 });
      }
    }
    expect(subNudges).toEqual([3, 5, 8]);
    expect(subAborted).toBe(true);
    expect(tracker.loopTripError).toContain("same grep call");
  });

  it("tracks incremental background log cursors, ring-buffer eviction, session_compact cursor reset, subagent hints, and todo tips", async () => {
    const mgr = new BgProcessManager();
    const gateDir = makeTempDir("tea-bg-cursor-");
    const gateFile = join(gateDir, "release-line-3");
    const cursorScript =
      "const fs = require('node:fs'); console.log('line-1'); console.log('line-2'); " +
      "const t = setInterval(() => { if (fs.existsSync(process.env.TEA_TEST_GATE)) { clearInterval(t); console.log('line-3'); } }, 10); " +
      "setTimeout(() => { clearInterval(t); process.exit(1); }, 10000).unref();";
    const rec = mgr.start({
      command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(cursorScript)}`,
      cwd: process.cwd(),
      env: { ...process.env, TEA_TEST_GATE: gateFile },
      label: "cursor-test",
    });
    try {
      await waitForBgCondition(mgr, () => (mgr.getLogs(rec.id)?.lines.includes("line-2") ?? false));
      const first = mgr.getIncrementalLogs(rec.id, undefined, 80);
      expect(first?.usedCursor).toBe(false);
      expect(first?.newLines).toContain("line-1");
      expect(first?.newLines).toContain("line-2");

      // Immediate second poll before releasing gate emits "(no new output since last check)"
      const second = mgr.getIncrementalLogs(rec.id, first?.nextCursor, 80);
      expect(formatIncrementalBgLogsBody(second!)).toBe("(no new output since last check)");

      writeFileSync(gateFile, "go");
      await waitForBgCondition(mgr, () => mgr.get(rec.id)?.status === "exited");
      const third = mgr.getIncrementalLogs(rec.id, second?.nextCursor, 80);
      expect(third?.newLines).toContain("line-3");
      const formatted = formatIncrementalBgLogsBody(third!);
      expect(formatted).toContain("[new_output]");
      expect(formatted).toContain("line-3");

      // Ring-buffer eviction (> 500 lines) surfaces omittedLines in incremental body:
      const flood = mgr.start({
        command: `${JSON.stringify(process.execPath)} -e "for (let i = 1; i <= 540; i++) console.log('row-' + i)"`,
        cwd: process.cwd(),
        label: "evict-test",
      });
      await waitForBgCondition(mgr, () => mgr.get(flood.id)?.status === "exited");
      const evicted = mgr.getIncrementalLogs(flood.id, 1, 80);
      expect(evicted?.omittedLines).toBeGreaterThan(0);
      expect(formatIncrementalBgLogsBody(evicted!)).toContain("earlier unread line(s) omitted");

      // bg-tasks-ext clears logCursors on session_compact so post-compaction logs return full tail:
      const extHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
      let bgTool: { execute: (...args: unknown[]) => Promise<{ details?: Record<string, unknown> }> } | undefined;
      const extPi = {
        on(event: string, fn: (...args: unknown[]) => unknown) {
          const list = extHandlers.get(event) ?? [];
          list.push(fn);
          extHandlers.set(event, list);
        },
        registerTool(def: unknown) {
          bgTool = def as typeof bgTool;
        },
        registerCommand() {},
        registerMessageRenderer() {},
      } as unknown as ExtensionAPI;
      const extCtx = { cwd: process.cwd(), hasUI: false, mode: "print", ui: { notify: () => {} } } as unknown as ExtensionContext;
      registerBgTasksExtension(extPi, process.env, mgr);
      const r1 = await bgTool!.execute("c1", { action: "logs", id: rec.id }, undefined, undefined, extCtx);
      expect(r1.details?.usedCursor).toBe(false);
      const r2 = await bgTool!.execute("c2", { action: "logs", id: rec.id }, undefined, undefined, extCtx);
      expect(r2.details?.usedCursor).toBe(true);
      for (const fn of extHandlers.get("session_compact") ?? []) fn({}, extCtx);
      const r3 = await bgTool!.execute("c3", { action: "logs", id: rec.id }, undefined, undefined, extCtx);
      expect(r3.details?.usedCursor).toBe(false);
    } finally {
      mgr.forceKillAllSync();
    }

    const abortedBody = formatSubagentPartialBody("aborted", "partial text", undefined);
    expect(abortedBody).toContain("Do NOT restart it automatically");
    const timeoutBody = formatSubagentPartialBody("timeout", "halfway", undefined);
    expect(timeoutBody).toContain('resume="<runId>"');

    const noActiveTip = formatTodoToolSummary({
      revision: 1,
      tasks: [{ id: "t1", title: "Write tests", status: "pending" }],
    });
    expect(noActiveTip).toContain("mark the task you are actively working on as in_progress");

    const lastOpenTip = formatTodoToolSummary({
      revision: 2,
      tasks: [
        { id: "t1", title: "Step 1", status: "done" },
        { id: "t2", title: "Step 2", status: "in_progress" },
      ],
    });
    expect(lastOpenTip).toContain("last open task");
  });
});

describe("Slice B: Surgical Shell, Protected-Path & Outbound Message Sanitizer Hardening", () => {
  it("decodes ANSI-C $'...' escapes, handles $'\\'' quote state & NUL truncation, blocks C0/BiDi/bare-git under readonly & plan, and hardens protectedPaths", () => {
    expect(readAnsiCSingleQuoted("$'.env\\x2flocal'", 0).text).toBe(".env/local");
    expect(readAnsiCSingleQuoted("$'\\141\\142c'", 0).text).toBe("abc");
    const nulDecoded = readAnsiCSingleQuoted("$'.env\\x00.txt'", 0);
    expect(nulDecoded.text).toBe(".env");
    expect(nulDecoded.hadNul).toBe(true);
    expect(hasAnsiCNulEscape("rm $'.env\\x00.txt'")).toBe(true);
    expect(hasAnsiCNulEscape("echo '$\\x00'")).toBe(false);

    const rules = [{ glob: ".env*", reason: "secret env", sourceLayer: "shared" as const }];
    expect(findProtectedPathHitInCommand("echo x > $'.env'", rules, "/tmp")).not.toBeNull();
    expect(findProtectedPathHitInCommand("rm $'\\x2eenv.prod'", rules, "/tmp")).not.toBeNull();
    // P0 regression: escaped quote inside $'...' MUST NOT desync quote state:
    expect(isShellMutatingCommand("echo $'\\'' ; rm -rf /")).toBe(true);
    expect(findProtectedPathHitInCommand("echo $'\\'' > .env", rules, "/tmp")).not.toBeNull();
    // P0 regression: ANSI-C NUL truncation fails closed across mutating, git-write, and protectedPaths (including nested):
    expect(isShellMutatingCommand("ls $'foo\\x00bar'")).toBe(true);
    expect(detectGitWriteSubcommand("git status $'a\\0b'").isGitWrite).toBe(true);
    expect(findProtectedPathHitInCommand("rm $'.env\\x00.txt'", rules, "/tmp")).not.toBeNull();
    expect(findProtectedPathHitInCommand("bash -c \"rm \\$'.env\\\\x00.txt'\"", rules, "/tmp")).not.toBeNull();

    // Unsafe C0/BiDi/lone-surrogate control chars rejected fail-closed in shell checks.
    expect(hasUnsafeShellChars("git status")).toBe(false);
    expect(hasUnsafeShellChars("git\tstatus\n")).toBe(false);
    expect(hasUnsafeShellChars("git status\u202e")).toBe(true);
    expect(hasUnsafeShellChars("git status\x00")).toBe(true);
    expect(hasUnsafeShellChars(`git status${String.fromCharCode(0xd800)}`)).toBe(true);
    expect(isShellMutatingCommand("ls \u202e")).toBe(true);
    expect(detectGitWriteSubcommand("git status \u202e").isGitWrite).toBe(true);
    expect(findProtectedPathHitInCommand("echo hi \u202e", rules, "/tmp")).not.toBeNull();

    // Bare git repository indicator blocks direct AND nested `git` commands in BOTH /readonly AND /plan modes.
    const bareDir = makeTempDir("tea-bare-git-");
    writeFileSync(join(bareDir, "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(bareDir, "objects"));
    expect(isBareGitRepoDir(bareDir)).toBe(true);
    const guardCfg = { readonly: false, gitWriteAuth: false, secretDrop: true, protectedPaths: [], protectWorkflowState: true };
    expect(
      evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: "git status" }, cwd: bareDir },
        guardCfg,
        { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
      ).action,
    ).toBe("block");
    expect(
      evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: 'bash -c "git status"' }, cwd: bareDir },
        guardCfg,
        { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
      ).action,
    ).toBe("block");
    expect(
      evaluateToolCallGuardrail(
        { toolName: "bash", input: { command: 'bash -c "git status"' }, cwd: bareDir },
        guardCfg,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false, planMode: { active: true, allowPlanFileWrite: true, teaHome: "/tmp/tea" } },
      ).action,
    ).toBe("block");

    // Dangling symlink fails closed against active protectedPaths; normal missing file still resolves cleanly.
    const ws = makeTempDir("tea-dangling-");
    symlinkSync(join(ws, "does-not-exist-target"), join(ws, "dangling-link"));
    expect(hasDanglingSymlinkInChain(join(ws, "dangling-link"))).toBe(true);
    expect(hasDanglingSymlinkInChain(join(ws, "normal-new-file.ts"))).toBe(false);
    expect(findProtectedPathHitForFile("dangling-link", rules, ws)).not.toBeNull();
    expect(findProtectedPathHitForFile("normal-new-file.ts", rules, ws)).toBeNull();

    // NFD decomposed filename matches NFC protectedPath rule (macOS APFS/HFS+ bypass guard).
    const cafeNfcRule = [{ glob: "caf\u00e9.env", reason: "nfc rule", sourceLayer: "shared" as const }];
    const cafeNfdPath = "cafe\u0301.env";
    expect(findProtectedPathHitForFile(cafeNfdPath, cafeNfcRule, ws)).not.toBeNull();
  });

  it("preserves per-turn reused toolCallIds while dropping in-round duplicates, post-compaction orphans, and vacuous messages", () => {
    const clean = [
      { role: "user", content: [{ type: "text", text: "turn 1" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "read", arguments: { path: "a" } }] },
      { role: "toolResult", toolCallId: "call_0", content: [{ type: "text", text: "ok1" }] },
      { role: "user", content: [{ type: "text", text: "turn 2" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "read", arguments: { path: "b" } }] },
      { role: "toolResult", toolCallId: "call_0", content: [{ type: "text", text: "ok2" }] },
    ];
    // Per-turn reused IDs ("call_0") MUST be preserved zero-allocation!
    expect(sanitizeOutboundContextMessages(clean).messages).toBe(clean);

    const messy = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "   \n  " }] }, // vacuous
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } }] },
      { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "first" }] },
      { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "dup" }] }, // duplicate in same round
      { role: "compactionSummary", summary: "compacted" },
      { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "post-compact-orphan" }] }, // orphan after boundary
    ];
    const sanitized = sanitizeOutboundContextMessages(messy);
    expect(sanitized.droppedVacuousMessages).toBe(1);
    expect(sanitized.droppedDuplicateToolResults).toBe(1);
    expect(sanitized.droppedOrphanToolResults).toBe(1);
    expect(sanitized.messages).toHaveLength(4);
  });
});
