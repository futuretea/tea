import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import {
  PasteBurstDetector,
  evaluateIdleCacheHint,
  evaluateTmuxExtendedKeys,
  normalizeCapsLockedCtrl,
  resolveSlashCommandSyntaxHint,
} from "../../src/core/tui/terminal-ux.js";
import { PlanReviewPanelState, renderPlanReviewPanel } from "../../src/core/tui/plan-panel.js";
import { registerPlanExtension } from "../../src/extensions/plan/index.js";
import {
  PLAN_NOTICE_MESSAGE_TYPE,
  PLAN_SPARSE_REFRESH_TURNS,
  PLAN_STATE_ENTRY_TYPE,
  buildPlanApprovalPrompt,
  buildPlanTransitionNotice,
  countPlanningAssistantTurnsSinceLastNotice,
  formatPlanNonTuiReviewText,
  normalizePlanSubmitOptions,
  resolvePlanApproveOptionArg,
} from "../../src/extensions/plan/plan-state.js";
import { ComposerHintController, formatComposerHintLines } from "../../src/extensions/tui/composer-hints.js";
import { registerTerminalUxExtension } from "../../src/extensions/tui/terminal-ux/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const plainTheme = {
  fg: (_c: string, text: string) => text,
  bg: (_c: string, text: string) => text,
  bold: (text: string) => text,
};

describe("Slice C: Terminal Micro-UX Primitives", () => {
  it("normalizes Kitty CSI-u Caps Lock + Ctrl uppercase codepoints for real pi-tui matchesKey", () => {
    // Kitty CSI-u: Ctrl(4) | CapsLock(64) = 68 => param 69; 'C' = 67, 'L' = 76, 'O' = 79
    const capsCtrlC = "\x1b[67;69u";
    const capsCtrlL = "\x1b[76;69u";
    const capsCtrlO = "\x1b[79;69u";

    // Prove the real bug in pi-tui@1.9.1 keys.js before normalization:
    expect(matchesKey(capsCtrlC, "ctrl+c")).toBe(false);
    // After normalizeCapsLockedCtrl, pi-tui matchesKey succeeds:
    expect(normalizeCapsLockedCtrl(capsCtrlC)).toBe("\x1b[99;5u");
    expect(matchesKey(normalizeCapsLockedCtrl(capsCtrlC), "ctrl+c")).toBe(true);
    expect(matchesKey(normalizeCapsLockedCtrl(capsCtrlL), "ctrl+l")).toBe(true);
    expect(matchesKey(normalizeCapsLockedCtrl(capsCtrlO), "ctrl+o")).toBe(true);

    // Preserves Kitty :event suffixes (:1/:2/:3) and flag-4 alternate/base key subfields:
    expect(normalizeCapsLockedCtrl("\x1b[67;69:3u")).toBe("\x1b[99;5:3u");
    expect(normalizeCapsLockedCtrl("\x1b[67::99;69u")).toBe("\x1b[99::99;5u");
    expect(normalizeCapsLockedCtrl("\x1b[67:67:99;69:3u")).toBe("\x1b[99:67:99;5:3u");

    // Shift + Ctrl + CapsLock (mod = 4+64+1 = 69 => param 70) MUST stay untouched:
    expect(normalizeCapsLockedCtrl("\x1b[67;70u")).toBe("\x1b[67;70u");
    // Plain text stays untouched:
    expect(normalizeCapsLockedCtrl("hello")).toBe("hello");
  });

  it("suppresses accidental Enter submission during rapid non-bracketed PasteBurst while allowing normal typing", () => {
    let clock = 1_000;
    const detector = new PasteBurstDetector(() => clock);

    // Normal human typing (50ms intervals) does NOT arm paste burst:
    for (const ch of "hello world") {
      clock += 50;
      expect(detector.observe(ch)).toBe("normal");
    }
    clock += 50;
    expect(detector.observe("\r")).toBe("normal");

    // Rapid char-by-char paste (2ms intervals, >= 8 chars) arms burst and turns Enter into newline:
    for (const ch of "const x = 1;") {
      clock += 2;
      expect(detector.observe(ch)).toBe("normal");
    }
    clock += 5;
    expect(detector.observe("\r")).toBe("newline");
    clock += 10;
    expect(detector.observe("\r")).toBe("newline");

    // Once > 120ms passes, Enter returns to normal submit:
    clock += 200;
    expect(detector.observe("\r")).toBe("normal");
  });

  it("evaluates tmux diagnostics, idle cache hints, and live slash-command syntax hints", () => {
    expect(evaluateTmuxExtendedKeys("on", "csi-u")).toBeUndefined();
    expect(evaluateTmuxExtendedKeys("always", "csi-u")).toBeUndefined();
    expect(evaluateTmuxExtendedKeys("off", "csi-u")).toContain("extended-keys on");
    expect(evaluateTmuxExtendedKeys("on", "xterm")).toContain("extended-keys-format csi-u");

    expect(
      evaluateIdleCacheHint({ lastAssistantAtMs: 1_000, nowMs: 1_000 + 5 * 60_000, contextTokens: 50_000 }),
    ).toBeUndefined();
    expect(
      evaluateIdleCacheHint({ lastAssistantAtMs: 1_000, nowMs: 1_000 + 20 * 60_000, contextTokens: 5_000 }),
    ).toBeUndefined();
    const hint = evaluateIdleCacheHint({
      lastAssistantAtMs: 1_000,
      nowMs: 1_000 + 15 * 60_000,
      contextTokens: 45_000,
    });
    expect(hint).toContain("15m");
    expect(hint).toContain("~45k tokens");

    expect(resolveSlashCommandSyntaxHint("/model sonnet")).toBe("/model [query]");
    expect(resolveSlashCommandSyntaxHint("/plan start")).toContain("/plan [start|show");
    expect(resolveSlashCommandSyntaxHint("/skill:debug")).toBeUndefined();

    const hints = new ComposerHintController();
    hints.onDraftChange("/model son");
    const rendered = formatComposerHintLines(hints.getSnapshot(), 100, plainTheme);
    expect(rendered[0]).toContain("/model [query]");
  });

  it.each([
    ["/gate status", '/gate [run|status|bypass --once "<reason>"|bypass clear]'],
    ["/ref list", "/ref [query|<id> [prompt]|list|remove <id>|clear|help]"],
    ["/effort help", "/effort [<level>|status|help]"],
  ])("shows supported syntax and keeps Enter visible for %s", (draft, syntax) => {
    const hints = new ComposerHintController();
    hints.onDraftChange(draft);
    for (const width of [80, 120]) {
      const [line] = formatComposerHintLines(hints.getSnapshot(), width, plainTheme);
      expect(line).toContain(syntax);
      expect(line).toContain("Enter run");
      expect(line).toHaveLength(width);
    }
  });

  it("wires global CapsLock+Ctrl normalization via onTerminalInput, silent tmux error handling, idle cache hint, and session_tree cleanup", async () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const inputSlot: { fn: ((data: string) => { consume?: boolean; data?: string } | undefined) | null } = { fn: null };
    const notifications: string[] = [];
    const nowMs = 1_000_000_000;

    const pi = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd: "/tmp",
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      getContextUsage: () => ({ tokens: 35_000 }),
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "user", timestamp: nowMs - 25 * 60_000 } },
          { type: "message", message: { role: "assistant", timestamp: nowMs - 20 * 60_000 } },
        ],
      },
      ui: {
        notify: (msg: string) => notifications.push(msg),
        onTerminalInput: (fn: (data: string) => { consume?: boolean; data?: string } | undefined) => {
          inputSlot.fn = fn;
          return () => { inputSlot.fn = null; };
        },
      },
    } as unknown as ExtensionContext;

    registerTerminalUxExtension(pi, { ...process.env, TMUX: "/tmp/tmux-1000/default,123,0" }, {
      now: () => nowMs,
      queryTmuxOption: async (opt) => (opt === "extended-keys" ? "off" : "xterm"),
    });

    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    await new Promise((r) => setTimeout(r, 20));

    // Startup tmux warning + idle cache expiry hint both surfaced cleanly:
    expect(notifications.some((m) => m.includes("extended-keys"))).toBe(true);
    expect(notifications.some((m) => m.includes("prompt cache likely expired"))).toBe(true);

    // Global onTerminalInput normalizer rewrites CapsLock+Ctrl CSI-u across all Pi shortcuts:
    expect(inputSlot.fn?.("\x1b[67;69u")).toEqual({ data: "\x1b[99;5u" });
    expect(inputSlot.fn?.("plain")).toBeUndefined();

    // Leaving TUI mode on session_tree detaches input listener cleanly:
    for (const fn of handlers.get("session_tree") ?? []) fn({}, { ...ctx, hasUI: false, mode: "print" });
    expect(inputSlot.fn).toBeNull();

    // Re-attach on session_start and verify session_shutdown cleanup:
    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    expect(inputSlot.fn).not.toBeNull();
    for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
    expect(inputSlot.fn).toBeNull();

    // tmux exec error/timeout (queryTmuxOption -> null) emits ZERO false warnings:
    const errNotes: string[] = [];
    const handlers2 = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const pi2 = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers2.get(event) ?? [];
        list.push(fn);
        handlers2.set(event, list);
      },
    } as unknown as ExtensionAPI;
    registerTerminalUxExtension(pi2, { ...process.env, TMUX: "/tmp/tmux-1000/default,123,0" }, {
      now: () => nowMs,
      queryTmuxOption: async () => null,
    });
    for (const fn of handlers2.get("session_start") ?? []) {
      fn({}, {
        ...ctx,
        sessionManager: { getBranch: () => [] },
        ui: { notify: (m: string) => errNotes.push(m) },
      });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(errNotes).toEqual([]);
  });
});

describe("Slice C: Multi-Option /plan Review & Sparse 5-Turn Planning Refresh", () => {
  it("normalizes mutually exclusive plan options, supports keyboard/number selection, and injects selected approach on approval", () => {
    const opts = normalizePlanSubmitOptions([
      { label: "Minimal wrapper", description: "Fastest, lowest risk" },
      { label: "Full rewrite", description: "Cleaner long term" },
      { label: "Minimal wrapper", description: "duplicate ignored" },
    ]);
    expect(opts).toHaveLength(2);
    expect(normalizePlanSubmitOptions([{ label: "Only one" }])).toBeUndefined();

    const state = new PlanReviewPanelState({
      title: "Plan Review",
      planPath: "/tmp/plan.md",
      content: "# Plan\nDetails here.",
      mode: "review",
      revision: 1,
      options: opts,
    });

    let hitMap: { optionHits?: ReadonlyArray<{ row: number; value: number }> } | undefined;
    const lines = renderPlanReviewPanel(state, 80, plainTheme, {
      terminalRows: 30,
      onHitMap: (m) => { hitMap = m; },
    });
    expect(lines.some((l) => l.includes("Approaches"))).toBe(true);
    expect(lines.some((l) => l.includes("1. Minimal wrapper"))).toBe(true);
    expect(lines.some((l) => l.includes("2. Full rewrite"))).toBe(true);
    expect(hitMap?.optionHits).toHaveLength(2);

    // Short terminal panes (compactChrome) MUST still show the selected approach indicator at every height:
    const shortLines = renderPlanReviewPanel(state, 80, plainTheme, { terminalRows: 12 });
    expect(shortLines.some((l) => l.includes("Approach 1/2:") && l.includes("Minimal wrapper"))).toBe(true);
    const twoRowLines = renderPlanReviewPanel(state, 80, plainTheme, { terminalRows: 3 });
    expect(twoRowLines.some((l) => l.includes("[1/2: Minimal wrapper]"))).toBe(true);
    const oneRowLines = renderPlanReviewPanel(state, 80, plainTheme, { terminalRows: 2 });
    expect(oneRowLines.some((l) => l.includes("[1/2: Minimal wrapper]"))).toBe(true);

    // Quick-pick "2" selects option 2, Enter approves with selectedOptionLabel:
    expect(state.handleInput("2")).toBeNull();
    expect(state.snapshot.selectedOptionIdx).toBe(1);
    expect(state.handleInput("\r")).toEqual({ kind: "approve", selectedOptionLabel: "Full rewrite" });

    // Non-TUI / headless option formatting & /plan approve [1..N | label] resolution:
    const nonTuiText = formatPlanNonTuiReviewText("# Plan", opts, true);
    expect(nonTuiText).toContain("1. Minimal wrapper");
    expect(nonTuiText).toContain("2. Full rewrite");
    expect(nonTuiText).toContain("/plan approve [1..2]");
    expect(resolvePlanApproveOptionArg("2", opts)).toEqual({ ok: true, selectedOption: "Full rewrite" });
    expect(resolvePlanApproveOptionArg("minimal wrapper", opts)).toEqual({ ok: true, selectedOption: "Minimal wrapper" });
    expect(resolvePlanApproveOptionArg("9", opts).ok).toBe(false);

    const prompt = buildPlanApprovalPrompt("Full rewrite");
    expect(prompt).toContain("Selected approach: Full rewrite. Execute ONLY the selected approach.");

    const execNotice = buildPlanTransitionNotice(
      { phase: "executing", planId: "plan-123", revision: 1, approvedRevision: 1, selectedOption: "Full rewrite" },
      "/tmp/nonexistent-tea-home",
      "reviewing:plan-123:1",
    );
    expect(execNotice.message?.content).toContain("Selected approach: Full rewrite. Execute ONLY the selected approach.");
  });

  it("supports /plan approve <index> in non-TUI mode and rejects invalid option arguments", async () => {
    const teaHome = mkdtempSync(join(tmpdir(), "tea-plan-approve-"));
    const cwd = mkdtempSync(join(tmpdir(), "tea-plan-cwd-"));
    tempDirs.push(teaHome, cwd);
    const planId = "20261225-120000-abcdef";
    const planDir = join(teaHome, "plans", planId);
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, "plan.md"), "# Plan\nChoose an approach.");

    const entries: unknown[] = [
      {
        type: "custom",
        customType: PLAN_STATE_ENTRY_TYPE,
        data: {
          phase: "reviewing",
          planId,
          revision: 1,
          options: [
            { label: "Fast patch", description: "Minimal diff" },
            { label: "Clean refactor", description: "Long-term clarity" },
          ],
        },
      },
    ];
    const sentMessages: string[] = [];
    const notifications: Array<{ msg: string; level?: string }> = [];
    let planCmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> } | undefined;

    const pi = {
      on() {},
      registerTool() {},
      registerCommand(_name: string, def: unknown) {
        planCmd = def as typeof planCmd;
      },
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      sendUserMessage(msg: string) {
        sentMessages.push(msg);
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd,
      hasUI: false,
      mode: "print",
      sessionManager: { getBranch: () => entries },
      ui: {
        notify: (msg: string, level?: string) => notifications.push({ msg, level }),
        setStatus: () => {},
      },
    } as unknown as ExtensionContext;

    registerPlanExtension(pi, { ...process.env, TEA_HOME: teaHome });

    // Non-TUI /plan show includes numbered approaches + /plan approve [1..2]:
    await planCmd!.handler("show", ctx);
    expect(notifications.at(-1)?.msg).toContain("2. Clean refactor");
    expect(notifications.at(-1)?.msg).toContain("/plan approve [1..2]");

    // Invalid option number warns without approving:
    await planCmd!.handler("approve 9", ctx);
    expect(notifications.at(-1)?.level).toBe("warning");
    expect(sentMessages).toHaveLength(0);

    // Valid `/plan approve 2` approves with Selected approach: Clean refactor:
    await planCmd!.handler("approve 2", ctx);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain("Selected approach: Clean refactor. Execute ONLY the selected approach.");
  });

  it("emits a sparse planning reminder after 5 assistant turns since the last plan notice", () => {
    const planId = "plan-123456";
    const branchEntries = [
      { type: "custom_message", customType: PLAN_NOTICE_MESSAGE_TYPE, details: { key: `planning:${planId}:0`, phase: "planning" } },
      ...Array.from({ length: PLAN_SPARSE_REFRESH_TURNS }, () => ({ type: "message", message: { role: "assistant" } })),
    ];
    const ctx = {
      sessionManager: { getBranch: () => branchEntries },
    } as unknown as ExtensionContext;

    const turns = countPlanningAssistantTurnsSinceLastNotice(ctx);
    expect(turns).toBe(PLAN_SPARSE_REFRESH_TURNS);

    const noRefresh = buildPlanTransitionNotice(
      { phase: "planning", planId, revision: 0 },
      "/tmp/tea",
      `planning:${planId}:0`,
      PLAN_SPARSE_REFRESH_TURNS - 1,
    );
    expect(noRefresh.message).toBeUndefined();

    const sparse = buildPlanTransitionNotice(
      { phase: "planning", planId, revision: 0 },
      "/tmp/tea",
      `planning:${planId}:0`,
      turns,
    );
    expect(sparse.message?.details.sparse).toBe(true);
    expect(sparse.message?.content).toContain("Plan mode is still ACTIVE");
  });
});
