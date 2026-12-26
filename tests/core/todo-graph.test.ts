import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSubagentTools } from "../../src/core/subagent/subagent-isolation.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  measureVisibleWidth,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import {
  MAX_TODO_TASKS,
  analyzeTodoGraph,
  buildTwlFromTodoTasks,
  formatTodoResumeNotice,
  validateAndNormalizeTodoTasks,
} from "../../src/core/tui/todo/graph.js";
import {
  renderTodoActiveWidgetLines,
  renderTodoPanel,
  renderTodoWriteResultLines,
} from "../../src/core/tui/todo/panel-render.js";
import { TodoPanelState } from "../../src/core/tui/todo/panel-state.js";
import { validateTwlTextAsync } from "../../src/core/workflow/twl-cli.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const COLOR_CODES: Record<FooterThemeColor, string> = {
  accent: "36",
  border: "90",
  borderAccent: "36",
  borderMuted: "90",
  success: "32",
  error: "31",
  warning: "33",
  muted: "37",
  dim: "2",
  text: "0",
};

const ANSI_THEME: FooterThemeAdapter = {
  fg(color, text) {
    return `\x1b[${COLOR_CODES[color] ?? "37"}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

describe("todo graph validation & DAG analysis", () => {
  it("validates tasks and rejects duplicate IDs, unknown deps, self-deps, cycles, and oversized lists", () => {
    expect(
      validateAndNormalizeTodoTasks([
        { id: "t1", title: "Step 1", status: "done" },
        { id: "t1", title: "Dup", status: "pending" },
      ]).ok,
    ).toBe(false);

    expect(
      validateAndNormalizeTodoTasks([
        { id: "bad id!", title: "Bad", status: "pending" },
      ]).ok,
    ).toBe(false);

    expect(
      validateAndNormalizeTodoTasks([
        { id: "t1", title: "   ", status: "pending" },
      ]).ok,
    ).toBe(false);

    expect(
      validateAndNormalizeTodoTasks([
        { id: "t1", title: "Self", status: "pending", blockedBy: ["t1"] },
      ]).ok,
    ).toBe(false);

    expect(
      validateAndNormalizeTodoTasks([
        { id: "t1", title: "Missing", status: "pending", blockedBy: ["ghost"] },
      ]).ok,
    ).toBe(false);

    const cycleRes = validateAndNormalizeTodoTasks([
      { id: "a", title: "A", status: "pending", blockedBy: ["c"] },
      { id: "b", title: "B", status: "pending", blockedBy: ["a"] },
      { id: "c", title: "C", status: "pending", blockedBy: ["b"] },
    ]);
    expect(cycleRes.ok).toBe(false);
    if (!cycleRes.ok) expect(cycleRes.error).toContain("cycle");

    const tooMany = Array.from({ length: MAX_TODO_TASKS + 1 }, (_, i) => ({
      id: `t${i + 1}`,
      title: `Task ${i + 1}`,
      status: "pending" as const,
    }));
    expect(validateAndNormalizeTodoTasks(tooMany).ok).toBe(false);

    // Malformed persisted non-object task elements must return an error rather than throwing TypeError.
    expect(validateAndNormalizeTodoTasks([null as unknown as never]).ok).toBe(false);
    expect(validateAndNormalizeTodoTasks(["bad" as unknown as never]).ok).toBe(false);
  });

  it("topologically orders DAG tasks and derives ready/waiting states accurately", () => {
    const validated = validateAndNormalizeTodoTasks([
      { id: "deploy", title: "Run final checks", status: "pending", blockedBy: ["impl", "tests"] },
      { id: "tests", title: "Write tests", status: "pending", blockedBy: ["spec"] },
      { id: "impl", title: "Implement module", status: "in_progress", blockedBy: ["spec"] },
      { id: "spec", title: "Define schema", status: "done" },
      { id: "opt", title: "Optional cleanup", status: "skipped" },
    ]);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const analysis = analyzeTodoGraph(validated.tasks);
    expect(analysis.ordered.map((e) => e.item.id)).toEqual(["spec", "tests", "impl", "deploy", "opt"]);
    expect(analysis.byId.get("spec")?.depth).toBe(0);
    expect(analysis.byId.get("tests")?.depth).toBe(1);
    expect(analysis.byId.get("deploy")?.depth).toBe(2);

    expect(analysis.byId.get("tests")?.readiness).toBe("ready");
    expect(analysis.byId.get("impl")?.readiness).toBe("active");
    expect(analysis.byId.get("deploy")?.readiness).toBe("waiting");
    expect(analysis.byId.get("deploy")?.unmetDependencies).toEqual(["impl", "tests"]);
    expect(analysis.readyIds).toEqual(["tests"]);
    expect(analysis.stats).toEqual({
      total: 5,
      done: 1,
      inProgress: 1,
      ready: 1,
      waiting: 1,
      blocked: 0,
      skipped: 1,
      remaining: 3,
    });
  });

  it("formats compaction resume notice with full task graph and ready IDs", () => {
    const notice = formatTodoResumeNotice({
      revision: 4,
      planRef: { planId: "plan-abc", revision: 2 },
      tasks: [
        { id: "1", title: "Read code", status: "done" },
        { id: "2", title: "Edit core", status: "in_progress", blockedBy: ["1"], note: "updating parser" },
        { id: "3", title: "Run tests", status: "pending", blockedBy: ["2"] },
      ],
    });
    expect(notice).toContain("rev 4");
    expect(notice).toContain("Plan rev 2");
    expect(notice).toContain("[done] 1: Read code");
    expect(notice).toContain("[in_progress] 2: Edit core [blockedBy: 1] — updating parser");
    expect(notice).toContain("[waiting] 3: Run tests [blockedBy: 2]");
  });
});

describe("todo -> TWL export", () => {
  it("linearizes non-skipped tasks into a valid .twl definition that compiles with tea-workflow", async () => {
    const built = buildTwlFromTodoTasks(
      [
        { id: "2", title: 'Implement "parser" & escape \\ path', status: "in_progress", blockedBy: ["1"], note: "careful\nline" },
        { id: "1", title: "Audit existing API", status: "done" },
        { id: "skip-me", title: "Dropped step", status: "skipped" },
        { id: "1-dup", title: "Run tests", status: "pending", blockedBy: ["2"] },
      ],
      { workflowName: "todo-export-check", planRef: { planId: "plan-1", revision: 1 } },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.skippedCount).toBe(1);
    expect(built.nodeIds).toEqual(["step_1", "step_2", "step_1_dup"]);
    expect(built.twlContent).toContain('workflow "todo-export-check"');
    expect(built.twlContent).toContain("on \"ok\"             -> step_2");
    expect(built.twlContent).toContain("on \"ok\"             -> finish");

    const dir = makeTempDir("tea-todo-twl-");
    const compiled = await validateTwlTextAsync(built.twlContent, dir, process.env);
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.ir.id).toBe("todo-export-check");
      expect(compiled.ir.entry).toEqual(["step_1"]);
      expect(Object.keys(compiled.ir.nodes).sort()).toEqual(["step_1", "step_1_dup", "step_2"]);
    }
  });

  it("escapes TWL reserved identifiers so exported workflows compile cleanly with tea-workflow", async () => {
    const built = buildTwlFromTodoTasks(
      [
        { id: "entry", title: "Entry setup", status: "done" },
        { id: "facts", title: "Collect facts", status: "in_progress", blockedBy: ["entry"] },
        { id: "outputs", title: "Write outputs", status: "pending", blockedBy: ["facts"] },
        { id: "pause", title: "Wait review", status: "pending", blockedBy: ["outputs"] },
        { id: "block", title: "Guard check", status: "pending", blockedBy: ["pause"] },
        { id: "executors", title: "Verify executors", status: "pending", blockedBy: ["block"] },
        { id: "finish", title: "Final check", status: "pending", blockedBy: ["executors"] },
      ],
      { workflowName: "reserved-ids-check" },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.nodeIds).toEqual([
      "step_entry",
      "step_facts",
      "step_outputs",
      "step_pause",
      "step_block",
      "step_executors",
      "step_finish",
    ]);

    const dir = makeTempDir("tea-todo-reserved-");
    const compiled = await validateTwlTextAsync(built.twlContent, dir, process.env);
    expect(compiled.ok).toBe(true);
  });

  it("refuses export when all tasks are skipped or empty", () => {
    expect(buildTwlFromTodoTasks([], { workflowName: "empty" }).ok).toBe(false);
    expect(
      buildTwlFromTodoTasks([{ id: "1", title: "Skip", status: "skipped" }], { workflowName: "only-skipped" }).ok,
    ).toBe(false);
  });
});

describe("todo TUI rendering & subagent isolation", () => {
  it("separates the focused title and status rail, dropping the rail before the title", () => {
    const state = {
      revision: 1,
      tasks: [
        { id: "read", title: "Inspect", status: "done" as const },
        { id: "ui", title: "调整任务状态与文字间距", status: "in_progress" as const },
        { id: "verify", title: "Verify", status: "pending" as const, blockedBy: ["ui"] },
        { id: "ship", title: "Release", status: "blocked" as const, note: "Awaiting approval" },
      ],
    };
    for (const width of [60, 80, 100, 120, 160]) {
      const [bar, blocked] = renderTodoActiveWidgetLines(state, width, ANSI_THEME).map(stripAnsi);
      expect(bar).toContain("/todo  1/4   ●  调整任务状态与文字间距");
      expect(bar?.match(/todo/gi)).toHaveLength(1);
      if (width >= 80) expect(bar).toContain("✓ read   ● ui   · verify   ◐ ship");
      else expect(bar).not.toContain("✓ read");
      expect(blocked).toContain("Blocked (ship)  Release: Awaiting approval");
    }
    const ready = { revision: 2, tasks: [{ id: "next", title: "Verify", status: "pending" as const }] };
    expect(stripAnsi(renderTodoActiveWidgetLines(ready, 80, ANSI_THEME)[0]!)).toContain("○  ready: Verify");
  });

  it("sanitizes ANSI/OSC/BiDi escapes and fits 60/80/120 columns without overflow", () => {
    const dirtyState = {
      revision: 2,
      tasks: [
        { id: "t1", title: "Clean \x1b]52;c;YWJj\x07\x1b[31mred\x1b[0m\u202espoof", status: "in_progress" as const },
        { id: "t2", title: "Blocked item", status: "blocked" as const, blockedBy: ["t1"], note: "\x9b31mwait\x07" },
      ],
    };

    for (const width of [60, 80, 120]) {
      const widgetLines = renderTodoActiveWidgetLines(dirtyState, width, ANSI_THEME);
      expect(widgetLines.length).toBe(2);
      for (const line of widgetLines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
        const plain = stripAnsi(line);
        expect(plain).not.toContain("\x1b]");
        expect(plain).not.toContain("\u202e");
        expect(plain).not.toContain("\x9b");
      }

      const panel = new TodoPanelState(dirtyState);
      const panelLines = renderTodoPanel(panel, width, ANSI_THEME, { terminalRows: 24 });
      for (const line of panelLines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
        expect(stripAnsi(line)).not.toContain("\u202e");
      }

      const cardLines = renderTodoWriteResultLines(dirtyState, "", width, true, ANSI_THEME);
      for (const line of cardLines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    // Collapsed in-progress updates return empty lines (aboveEditor widget is the live surface),
    // while expanded snapshots, terminal all-done/cleared states, and errors remain visible.
    expect(renderTodoWriteResultLines(dirtyState, "", 80, false, ANSI_THEME)).toEqual([]);
    expect(renderTodoWriteResultLines(dirtyState, "", 80, true, ANSI_THEME).length).toBeGreaterThan(1);

    const allDoneState = {
      revision: 3,
      tasks: [
        { id: "t1", title: "Done", status: "done" as const },
        { id: "t2", title: "Skipped", status: "skipped" as const },
      ],
    };
    const doneCollapsed = renderTodoWriteResultLines(allDoneState, "", 80, false, ANSI_THEME);
    expect(doneCollapsed).toHaveLength(1);
    expect(stripAnsi(doneCollapsed[0] ?? "")).toContain("✓ Todo finished · 1 done · 1 skipped");
    expect(stripAnsi(doneCollapsed[0] ?? "")).toContain("ctrl+o to expand");

    const clearedCollapsed = renderTodoWriteResultLines({ revision: 4, tasks: [] }, "", 80, false, ANSI_THEME);
    expect(clearedCollapsed).toHaveLength(1);
    expect(stripAnsi(clearedCollapsed[0] ?? "")).toContain("Todo list cleared");

    const errCollapsed = renderTodoWriteResultLines(undefined, "[todo_write] Duplicate task id", 80, false, ANSI_THEME);
    expect(errCollapsed).toHaveLength(1);
    expect(stripAnsi(errCollapsed[0] ?? "")).toContain("Duplicate task id");

    // Auto-hide widget once all tasks are done or skipped.
    expect(renderTodoActiveWidgetLines(allDoneState, 80, ANSI_THEME)).toEqual([]);
  });

  it.each([
    [["done", "done"], "2/2 done"],
    [["done", "skipped"], "1 done · 1 skipped"],
    [["skipped", "skipped"], "2 skipped"],
    [["done", "skipped", "in_progress"], "1/3 done · 1 skipped"],
  ] as const)("keeps the Todo panel and expanded snapshot counts consistent for %j", (statuses, counts) => {
    const tasks = statuses.map((status, i) => ({ id: String(i), title: `Step ${i}`, status }));
    const state = { revision: 1, tasks };
    const header = renderTodoPanel(new TodoPanelState(state), 60, ANSI_THEME)[1]!;
    const expanded = renderTodoWriteResultLines(state, "", 60, true, ANSI_THEME);
    expect(stripAnsi(header)).toContain(counts);
    expect(stripAnsi(expanded[0]!)).toContain(counts);
    expect(expanded).toHaveLength(tasks.length + 1);
  });

  it("handles TodoPanelState keyboard navigation and respects canExportTwl=false", () => {
    const state = {
      revision: 1,
      tasks: [
        { id: "1", title: "First", status: "done" as const },
        { id: "2", title: "Second", status: "in_progress" as const },
        { id: "3", title: "Third", status: "pending" as const },
      ],
    };
    const panelDisabled = new TodoPanelState(state, { canExportTwl: false });
    expect(panelDisabled.snapshot.selectedIndex).toBe(1);
    expect(panelDisabled.handleInput("e")).toBeUndefined();
    expect(panelDisabled.handleInput("j")).toBeUndefined();
    expect(panelDisabled.snapshot.selectedIndex).toBe(2);
    expect(panelDisabled.handleInput("g")).toBeUndefined();
    expect(panelDisabled.snapshot.selectedIndex).toBe(0);
    expect(panelDisabled.handleInput("G")).toBeUndefined();
    expect(panelDisabled.snapshot.selectedIndex).toBe(2);
    expect(panelDisabled.handleInput("c")).toEqual({ kind: "clear" });
    expect(panelDisabled.handleInput("q")).toEqual({ kind: "close" });

    const panelEnabled = new TodoPanelState(state, { canExportTwl: true });
    expect(panelEnabled.handleInput("e")).toEqual({ kind: "export" });
  });

  it("excludes todo_write from isolated subagents across all capability tiers", () => {
    for (const cap of ["readonly", "readonly-shell", "shell", "write"] as const) {
      expect(resolveSubagentTools(cap).excludedTools).toContain("todo_write");
    }
  });
});
