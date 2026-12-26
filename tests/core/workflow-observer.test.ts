import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowDashboardOverlay } from "../../src/extensions/workflow/workflow-panel.js";
import type { FooterThemeAdapter } from "../../src/core/tui-footer.js";
import {
  renderWorkflowCatalogSection,
  renderWorkflowPreviewLines,
  renderWorkflowRunTabLines,
} from "../../src/core/workflow/panel-render.js";
import {
  formatWorkflowFooterBadge,
  formatWorkflowStatusReport,
  renderWorkflowActiveWidgetLines,
} from "../../src/core/workflow/run-render.js";
import {
  discoverActiveWorkflowRuns,
  extractWorkflowRunHintsFromBash,
  readWorkflowRunSnapshot,
} from "../../src/core/workflow/run-snapshot.js";
import { TURN_HEADER_ENTRY_TYPE } from "../../src/extensions/prompt-editor-ext.js";
import { SKILL_INVOCATION_MESSAGE_TYPE } from "../../src/extensions/session/skill-invocation.js";
import {
  extractSessionWorkflowSummary,
  formatSessionWorkflowSummary,
} from "../../src/extensions/workflow/session-summary.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const plainTheme: FooterThemeAdapter = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function makeRunJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: "twl.run.v1",
    workflow_id: "code-and-review",
    run_id: "run-01",
    run_ref: ".tea-workflow/runs/code-and-review/run-01/run.json",
    repo_root: "/tmp/repo",
    runs_dir: ".tea-workflow/runs",
    status: "active",
    revision: 4,
    finish_reached: false,
    budget: { used: 1, limit: 4 },
    nodes: {
      write: {
        id: "write",
        spec: { execution: "coordinator", skill: "coder", write_scope: ["src"], readonly: false },
        status: "done",
        attempts: [],
      },
      review: {
        id: "review",
        spec: { execution: "delegated", skill: "code-reviewer", readonly: true },
        status: "running",
        attempts: [
          {
            id: "review#1",
            node_id: "review",
            status: "bound",
            execution: { body: "code-reviewer-1", mode: "delegated" },
          },
        ],
      },
      gate: {
        id: "gate",
        spec: { execution: "coordinator" },
        status: "pending",
        attempts: [],
      },
    },
    updated_at: "2026-12-19T10:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflow run snapshot, discovery, bash hint extraction, and rendering", () => {
  it("parses valid twl.run.v1 snapshots including optional budget.limit and object decision prompts", () => {
    const dir = makeTempDir("tea-wf-snap-");
    const runPath = join(dir, "run.json");
    writeFileSync(
      runPath,
      JSON.stringify(
        makeRunJson({
          budget: { used: 2 },
          decisions: {
            "dec-1": {
              id: "dec-1",
              node_id: "gate",
              status: "pending",
              prompt: { question: "Approve migration?", options: ["yes", "no"] },
            },
          },
        }),
      ),
      "utf8",
    );

    const snap = readWorkflowRunSnapshot(runPath);
    expect(snap).not.toBeNull();
    expect(snap?.workflowId).toBe("code-and-review");
    expect(snap?.budget).toEqual({ used: 2 });
    expect(snap?.nodeStats).toEqual({ total: 3, done: 1, running: 1, ready: 0, waitingDecision: 0, pending: 1 });
    expect(snap?.activeAttempts).toHaveLength(1);
    expect(snap?.activeAttempts[0]?.executor).toBe("code-reviewer-1");
    expect(snap?.pendingDecisions).toHaveLength(1);
    expect(snap?.pendingDecisions[0]?.promptPreview).toContain("Approve migration?");

    expect(formatWorkflowFooterBadge(snap)).toBe("[WF:code-and-review DECISION]");
    const widgetLines = renderWorkflowActiveWidgetLines(snap, 100, plainTheme);
    expect(widgetLines).toHaveLength(2);
    expect(widgetLines[0]).toContain("budget 2");
    expect(widgetLines[0]).not.toContain("undefined");
    expect(widgetLines[1]).toContain("Waiting decision (dec-1) on gate");

    const report = formatWorkflowStatusReport(snap!);
    expect(report).toContain("Workflow: code-and-review (run: run-01)");
    expect(report).toContain("Pending decisions:");
  });

  it("rejects leaf symlinks, parent directory symlinks inside rootBoundary, malformed JSON, oversized >4MiB files, and non-twl JSON", () => {
    const dir = makeTempDir("tea-wf-sym-");
    const realDir = join(dir, "real");
    mkdirSync(realDir, { recursive: true });
    const realRun = join(realDir, "run.json");
    writeFileSync(realRun, JSON.stringify(makeRunJson()), "utf8");

    const leafSym = join(dir, "leaf-run.json");
    symlinkSync(realRun, leafSym);
    expect(readWorkflowRunSnapshot(leafSym)).toBeNull();

    const dirSym = join(dir, "linked-dir");
    symlinkSync(realDir, dirSym, "dir");
    expect(readWorkflowRunSnapshot(join(dirSym, "run.json"), { rootBoundary: dir })).toBeNull();

    const malformed = join(dir, "bad.json");
    writeFileSync(malformed, "{not-valid-json", "utf8");
    expect(readWorkflowRunSnapshot(malformed)).toBeNull();

    const oversized = join(dir, "huge.json");
    writeFileSync(oversized, `${" ".repeat(4 * 1024 * 1024 + 16)}{}`, "utf8");
    expect(readWorkflowRunSnapshot(oversized)).toBeNull();

    const nonTwl = join(dir, "other-run.json");
    writeFileSync(nonTwl, JSON.stringify({ schema_version: "other.v1" }), "utf8");
    expect(readWorkflowRunSnapshot(nonTwl)).toBeNull();
  });

  it("discovers newest active runs even behind >50 older completed runs and skips symlink dirs", () => {
    const repo = makeTempDir("tea-wf-disc-");
    const baseTime = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < 55; i += 1) {
      const id = `run-${String(i).padStart(3, "0")}`;
      const d = join(repo, ".tea-workflow", "runs", "wf-old", id);
      mkdirSync(d, { recursive: true });
      const p = join(d, "run.json");
      writeFileSync(p, JSON.stringify(makeRunJson({ workflow_id: "wf-old", run_id: id, status: "completed" })), "utf8");
      utimesSync(p, baseTime, baseTime);
    }

    const activeDir = join(repo, ".tea-workflow", "runs", "wf-z-active", "r999");
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(
      join(activeDir, "run.json"),
      JSON.stringify(makeRunJson({ workflow_id: "wf-z-active", run_id: "r999", updated_at: "2026-12-19T11:00:00Z" })),
      "utf8",
    );

    const outsideDir = makeTempDir("tea-wf-outside-");
    writeFileSync(join(outsideDir, "run.json"), JSON.stringify(makeRunJson({ workflow_id: "wf-sym", run_id: "r4" })), "utf8");
    symlinkSync(outsideDir, join(repo, ".tea-workflow", "runs", "wf-z-active", "r-sym"), "dir");

    const found = discoverActiveWorkflowRuns(repo);
    expect(found.map((s) => `${s.workflowId}/${s.runId}`)).toEqual(["wf-z-active/r999"]);
  });

  it("extracts run hints from nested JSON with leading warnings, spaced plain-text run_ref, cd, nested bash -c, and TEA_WORKFLOW_BIN", () => {
    const repo = makeTempDir("tea-wf-hints-");
    const subDir = join(repo, "subpkg");
    const customDir = join(subDir, "my runs", "v1", "my-flow", "r9");
    mkdirSync(customDir, { recursive: true });
    const runPath = join(customDir, "run.json");
    writeFileSync(runPath, JSON.stringify(makeRunJson({ workflow_id: "my-flow", run_id: "r9" })), "utf8");

    // Leading warning line before nested multi-line JSON
    const nestedJsonWithWarning = `warning: notice\n${JSON.stringify(
      {
        run_ref: "my runs/v1/my-flow/r9/run.json",
        next_begun: { attempt: { id: "a#1" }, envelope: { scope: ["src"] } },
      },
      null,
      2,
    )}`;
    const fromNested = extractWorkflowRunHintsFromBash(
      `cd subpkg && tea-workflow init --workflow wf.twl --repo-root . --run-id r9 --json`,
      nestedJsonWithWarning,
      repo,
    );
    expect(fromNested).toHaveLength(1);

    // Plain-text run_ref containing spaces
    const fromPlainSpaced = extractWorkflowRunHintsFromBash(
      `tea workflow init --workflow wf.twl --repo-root subpkg --run-id r9`,
      "workflow_id: my-flow\nrun_ref: my runs/v1/my-flow/r9/run.json\nrevision: 1\n",
      repo,
    );
    expect(fromPlainSpaced).toHaveLength(1);

    // Nested bash -c and custom TEA_WORKFLOW_BIN basename
    const fromNestedShell = extractWorkflowRunHintsFromBash(
      `bash -c 'my-custom-wf status --run "${runPath}" --json'`,
      "{}",
      repo,
      { ...process.env, TEA_WORKFLOW_BIN: "/opt/bin/my-custom-wf" },
    );
    expect(fromNestedShell).toHaveLength(1);

    // Unrelated echo does not match
    expect(
      extractWorkflowRunHintsFromBash(
        `echo "run_ref: my runs/v1/my-flow/r9/run.json"`,
        "run_ref: my runs/v1/my-flow/r9/run.json",
        subDir,
      ),
    ).toEqual([]);
  });

  it("truncates long workflow IDs in footer badge and hides completed/stopped badges and widgets", () => {
    const dir = makeTempDir("tea-wf-render-");
    const longPath = join(dir, "long.json");
    writeFileSync(
      longPath,
      JSON.stringify(makeRunJson({ workflow_id: "very-long-enterprise-delivery-pipeline-name" })),
      "utf8",
    );
    const snap = readWorkflowRunSnapshot(longPath);
    expect(formatWorkflowFooterBadge(snap)).toBe("[WF:very-long-enterpr… 1/3]");

    const donePath = join(dir, "done.json");
    writeFileSync(donePath, JSON.stringify(makeRunJson({ status: "completed" })), "utf8");
    const doneSnap = readWorkflowRunSnapshot(donePath);
    expect(formatWorkflowFooterBadge(doneSnap)).toBeUndefined();
    expect(renderWorkflowActiveWidgetLines(doneSnap, 80, plainTheme)).toEqual([]);

    const blockedPath = join(dir, "blocked.json");
    writeFileSync(
      blockedPath,
      JSON.stringify(makeRunJson({ status: "blocked", block_reason: "rework_budget_exceeded" })),
      "utf8",
    );
    const blockedSnap = readWorkflowRunSnapshot(blockedPath);
    expect(formatWorkflowFooterBadge(blockedSnap)).toBe("[WF:code-and-review BLOCKED]");
    const blockedLines = renderWorkflowActiveWidgetLines(blockedSnap, 80, plainTheme);
    expect(blockedLines).toHaveLength(2);
    expect(blockedLines[1]).toContain("rework_budget_exceeded");
  });

  it("strips OSC/CSI/C0/C1/bidi terminal escapes and collapses embedded newlines across workflow badge, widget, status report, and panel renderers", () => {
    const dir = makeTempDir("tea-wf-sanitize-");
    const runPath = join(dir, "run.json");
    const osc52 = "\x1b]52;c;cHdu\x07";
    const csiClear = "\x1b[2J\x1b[31m";
    const bidi = "\u202e";
    const c1 = "\x9b31m";

    writeFileSync(
      runPath,
      JSON.stringify(
        makeRunJson({
          workflow_id: `wf${osc52}${csiClear}${bidi}\nINJECT`,
          run_id: `run${osc52}\n01`,
          status: "blocked",
          block_reason: `bad${osc52}${c1}\nreason`,
          nodes: {
            [`step${csiClear}\n1`]: {
              id: `step${csiClear}\n1`,
              spec: { execution: "delegated", skill: `sk${osc52}`, readonly: true },
              status: "running",
              attempts: [
                {
                  id: `att${osc52}#1`,
                  node_id: `step${csiClear}\n1`,
                  status: "bound",
                  execution: { body: `exec${osc52}\n1`, mode: "delegated" },
                },
              ],
            },
          },
          decisions: {
            [`dec${osc52}1`]: {
              id: `dec${osc52}1`,
              node_id: `step${csiClear}\n1`,
              status: "pending",
              prompt: `Approve${osc52}${bidi}\nnow?`,
            },
          },
        }),
      ),
      "utf8",
    );

    const snap = readWorkflowRunSnapshot(runPath)!;
    const assertCleanSingleLines = (lines: readonly string[]) => {
      for (const line of lines) {
        expect(line).not.toContain("\x1b");
        expect(line).not.toContain("\x07");
        expect(line).not.toContain("\x9b");
        expect(line).not.toContain(bidi);
        expect(line).not.toContain("\n");
        expect(line).not.toContain("\r");
      }
    };

    const badge = formatWorkflowFooterBadge(snap)!;
    assertCleanSingleLines([badge]);
    expect(badge).toContain("wf INJECT");

    const widgetLines = renderWorkflowActiveWidgetLines(snap, 160, plainTheme);
    assertCleanSingleLines(widgetLines);
    expect(widgetLines[0]).toContain("wf INJECT");
    expect(widgetLines[0]).toContain("step 1");

    const statusLines = formatWorkflowStatusReport(snap).split("\n");
    assertCleanSingleLines(statusLines);
    expect(statusLines[0]).toContain("wf INJECT");

    const runTabLines = renderWorkflowRunTabLines(snap, 160, plainTheme);
    assertCleanSingleLines(runTabLines);
    expect(runTabLines.join(" ")).toContain("Approve now?");

    const catalogLines = renderWorkflowCatalogSection({
      rows: [
        {
          kind: "workflow",
          entry: {
            name: `evil${osc52}\nflow`,
            source: "project",
            description: `desc${osc52}${csiClear}${bidi}\nline2`,
            readOnly: false,
          },
        },
        { kind: "discovered_run", run: snap },
      ],
      selectedIndex: 0,
      maxListRows: 5,
      innerWidth: 160,
      theme: plainTheme,
    });
    assertCleanSingleLines(catalogLines);
    expect(catalogLines[0]).toContain("evil flow");
    expect(catalogLines[0]).toContain("desc line2");

    const preview = renderWorkflowPreviewLines({
      previewText: `line1${osc52}${csiClear}${bidi}\r\nline2\x00${c1}\tcol`,
      previewMode: "raw",
      loading: false,
      scrollOffset: 0,
      maxLines: 5,
      innerWidth: 120,
      theme: plainTheme,
    });
    assertCleanSingleLines(preview.lines);
    expect(preview.lines.join(" ")).not.toContain("\x00");
    expect(preview.lines.join(" ")).toContain("line1");
    expect(preview.lines.join(" ")).toContain("  col");
  });
});

describe("extractSessionWorkflowSummary & formatSessionWorkflowSummary", () => {
  it("extracts skills, user turns, subagents, edited dirs, and rework loops across TUI idle, streaming, and non-TUI Pi entries", () => {
    const repo = makeTempDir("tea-wf-summary-");
    const branchEntries: ReadonlyArray<Record<string, unknown>> = [
      // 1) Interactive TUI idle /skill:debug turn (tea-turn-header + transformed role:'user' + hidden custom_message)
      {
        id: "h1",
        type: "custom",
        customType: TURN_HEADER_ENTRY_TYPE,
        data: { text: "fix cache miss", displayText: "/skill:debug fix cache miss", skillName: "debug" },
      },
      { id: "u1", type: "message", message: { role: "user", content: "fix cache miss" } },
      {
        id: "s1",
        type: "custom_message",
        customType: SKILL_INVOCATION_MESSAGE_TYPE,
        content: `<skill name="debug" location="/tmp/debug/SKILL.md">\nbody\n</skill>`,
        display: false,
        details: { name: "debug", location: "/tmp/debug/SKILL.md" },
      },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", name: "edit", arguments: { path: "src/core/cache.ts" } },
            { type: "toolCall", name: "subagent", arguments: { agent: "reviewer" } },
          ],
        },
      },
      // 2) Interactive TUI queued streaming /skill:review-code turn (display: true custom_message, no role:'user')
      {
        id: "s2",
        type: "custom_message",
        customType: SKILL_INVOCATION_MESSAGE_TYPE,
        content: `<skill name="review-code" location="/tmp/review/SKILL.md">\nbody\n</skill>\n\ncheck edge cases`,
        display: true,
        details: { name: "review-code", location: "/tmp/review/SKILL.md", displayText: "/skill:review-code check edge cases" },
      },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", name: "parallel_readonly_subagents", arguments: {} },
            { type: "toolCall", name: "write", arguments: { file_path: join(repo, "tests", "cache.test.ts") } },
            // Out-of-cwd path must be ignored
            { type: "toolCall", name: "write", arguments: { path: "/tmp/outside-file.ts" } },
          ],
        },
      },
      // 3) Non-TUI Pi expanded <skill name="..."> user message (text-part array)
      {
        id: "u2",
        type: "message",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `<skill name="tdd" location="/tmp/tdd/SKILL.md">\nbody\n</skill>\n\nadd regression test`,
            },
          ],
        },
      },
      // 4) Raw /skill: user message fallback
      { id: "u3", type: "message", message: { role: "user", content: "/skill:git-workflow prepare commit" } },
    ];

    const ctx = {
      cwd: repo,
      sessionManager: { getBranch: () => branchEntries },
    } as unknown as ExtensionContext;

    const summary = extractSessionWorkflowSummary(ctx);
    expect(summary.userTurnCount).toBe(4);
    expect(summary.skillsUsed).toEqual(["debug", "review-code", "tdd", "git-workflow"]);
    expect(summary.subagentsUsed).toEqual(["reviewer", "parallel-readonly"]);
    expect(summary.editedDirs).toEqual(["src", "tests"]);
    expect(summary.hadReworkLoop).toBe(true);

    const formatted = formatSessionWorkflowSummary(summary);
    expect(formatted).toContain("- User turns analyzed: 4");
    expect(formatted).toContain("- Skills invoked: debug, review-code, tdd, git-workflow");
    expect(formatted).toContain("- Subagent roles dispatched: @reviewer, @parallel-readonly");
    expect(formatted).toContain("- Edited top-level paths: src, tests");
    expect(formatted).toContain("- Edit -> Review -> Edit rework loop observed: yes");
  });

  it("recovers skill name from custom_message XML content when details.name is absent and formats empty sessions cleanly", () => {
    const repo = makeTempDir("tea-wf-summary-empty-");
    const emptyCtx = { cwd: repo, sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
    const emptySummary = extractSessionWorkflowSummary(emptyCtx);
    expect(emptySummary).toEqual({
      userTurnCount: 0,
      skillsUsed: [],
      subagentsUsed: [],
      editedDirs: [],
      hadReworkLoop: false,
    });
    expect(formatSessionWorkflowSummary(emptySummary)).toContain("- Skills invoked: (none)");

    const fallbackCtx = {
      cwd: repo,
      sessionManager: {
        getBranch: () => [
          {
            id: "s1",
            type: "custom_message",
            customType: SKILL_INVOCATION_MESSAGE_TYPE,
            content: [{ type: "text", text: `<skill name="refactor" location="/tmp/SKILL.md">\nbody\n</skill>` }],
            display: true,
          },
        ],
      },
    } as unknown as ExtensionContext;
    const fallbackSummary = extractSessionWorkflowSummary(fallbackCtx);
    expect(fallbackSummary.userTurnCount).toBe(1);
    expect(fallbackSummary.skillsUsed).toEqual(["refactor"]);
  });

  it("caches WorkflowDashboardOverlay run-tab lines across scrolls and skips no-op live refresh redraws", () => {
    vi.useFakeTimers();
    try {
      const dir = makeTempDir("tea-wf-panel-cache-");
      const runPath = join(dir, "run.json");
      const nodes: Record<string, unknown> = {};
      for (let i = 1; i <= 30; i += 1) {
        nodes[`step-${i}`] = { id: `step-${i}`, spec: { execution: "coordinator" }, status: i === 1 ? "running" : "pending", attempts: [] };
      }
      writeFileSync(runPath, JSON.stringify(makeRunJson({ nodes })), "utf8");
      let activeSnap = readWorkflowRunSnapshot(runPath)!;

      let fgCalls = 0;
      const countingTheme: FooterThemeAdapter = {
        fg(_c, text) { fgCalls += 1; return text; },
        bold(text) { return text; },
      };
      let renderRequests = 0;
      const overlay = new WorkflowDashboardOverlay(
        { terminal: { rows: 24 }, requestRender: () => { renderRequests += 1; } },
        countingTheme,
        {
          activeRun: activeSnap,
          discoveredRuns: [],
          catalog: [],
          loadPreview: async () => "",
          refreshSnapshot: () => ({ activeRun: activeSnap, discoveredRuns: [] }),
        },
        () => {},
      );

      // Initial render builds all 30 node rows; scrolling reuses cached run-tab lines
      overlay.render(80);
      expect(fgCalls).toBeGreaterThan(80);
      const beforeScroll = fgCalls;
      overlay.handleInput("j");
      overlay.render(80);
      expect(fgCalls - beforeScroll).toBeLessThan(35);

      // Unchanged live refresh interval tick must NOT trigger redundant requestRender()
      const rendersBeforeTick = renderRequests;
      vi.advanceTimersByTime(1500);
      expect(renderRequests).toBe(rendersBeforeTick);

      // Revision update triggers live refresh + requestRender() and invalidates run-tab cache
      activeSnap = { ...activeSnap, revision: activeSnap.revision + 1 };
      const beforeUpdate = fgCalls;
      vi.advanceTimersByTime(1500);
      expect(renderRequests).toBe(rendersBeforeTick + 1);
      overlay.render(80);
      expect(fgCalls - beforeUpdate).toBeGreaterThan(80);

      // Explicit invalidate() forces rebuild
      const beforeInv = fgCalls;
      overlay.invalidate();
      overlay.render(80);
      expect(fgCalls - beforeInv).toBeGreaterThan(80);
      overlay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates bash hints resolved via cd + --repo-root and stops nested shell scanning past depth 3", () => {
    const dir = makeTempDir("tea-wf-hints-depth-");
    const subDir = join(dir, "sub");
    const runDir = join(dir, ".tea-workflow", "runs", "wf", "r1");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const runPath = join(runDir, "run.json");
    writeFileSync(runPath, JSON.stringify(makeRunJson()), "utf8");
    const expectedPath = readWorkflowRunSnapshot(runPath)!.runPath;

    // cd + --repo-root=.. + both plain run_ref and trailing JSON run_ref deduplicate to a single verified path
    const hints = extractWorkflowRunHintsFromBash(
      "cd sub && tea workflow status --repo-root=.. --run .tea-workflow/runs/wf/r1/run.json",
      `run_ref: .tea-workflow/runs/wf/r1/run.json\n${JSON.stringify({ run_ref: ".tea-workflow/runs/wf/r1/run.json" })}\n`,
      dir,
    );
    expect(hints).toEqual([expectedPath]);
    // JSON-only run_ref extraction without --run flag
    const jsonOnlyHints = extractWorkflowRunHintsFromBash(
      "cd sub && tea workflow start --repo-root=..",
      `booting...\n${JSON.stringify({ run_ref: ".tea-workflow/runs/wf/r1/run.json" })}\n`,
      dir,
    );
    expect(jsonOnlyHints).toEqual([expectedPath]);

    // Recursive POSIX single-quoting proves depth 3 succeeds while depth 4 stops fail-closed
    const wrapSh = (cmd: string) => `sh -c '${cmd.replace(/'/g, "'\\''")}'`;
    const inner = `tea-workflow status --run '${runPath.replace(/'/g, "'\\''")}'`;
    const depth3 = wrapSh(wrapSh(wrapSh(inner)));
    const depth4 = wrapSh(depth3);
    expect(extractWorkflowRunHintsFromBash(depth3, "", dir)).toEqual([expectedPath]);
    expect(extractWorkflowRunHintsFromBash(depth4, "", dir)).toEqual([]);
  });
});
