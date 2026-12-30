import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURSOR_MARKER, foregroundAnsi } from "@earendil-works/pi-tui";
import { DefaultResourceLoader, type ExtensionAPI, type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { syncGlobalPiSettings } from "../../src/core/config-layers.js";
import { DEFAULT_TEA_THEME_SETTING, resolveBundledThemePaths } from "../../src/core/config/bundled-themes.js";
import type { ParallelReadonlySubagentsResult } from "../../src/core/subagent-parallel.js";
import type { SubagentResult } from "../../src/core/subagent-policy.js";
import { makeCachedLinesComponent, renderParallelResultLines, renderSubagentResultLines } from "../../src/core/subagent-render.js";
import { formatActionHintItems, formatExpandCue } from "../../src/core/tui/action-hint.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  extractSessionUsageTotals,
  renderTeaFooterLines,
  stripAnsi,
} from "../../src/core/tui-footer.js";
import { TeaBtwOverlay } from "../../src/extensions/btw/overlay.js";
import { registerCompactToolsExtension } from "../../src/extensions/compact-tools-ext.js";
import { TeaPromptEditor, formatTurnHeaderLines } from "../../src/extensions/prompt-editor-ext.js";
import { registerTuiFooterExtension } from "../../src/extensions/tui-footer-ext.js";
import {
  type ToolGroupNode,
  ToolTimelineGroupTracker,
  formatCompactThinkingLine,
  formatEpochToolLines,
  formatFoldedActionsLine,
  formatGroupedToolBulletLine,
} from "../../src/extensions/tool-timeline-group.js";
import {
  ComposerHintController,
  classifyComposerIntent,
  formatComposerHintLines,
} from "../../src/extensions/tui/composer-hints.js";
import { formatTurnTimingLines, formatWorkingStatusMessage } from "../../src/extensions/working-status-ext.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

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

const ANY_ANSI_THEME = {
  fg(color: string, text: string) {
    const code = COLOR_CODES[color as FooterThemeColor] ?? "37";
    return `\x1b[${code}m${text}\x1b[0m`;
  },
  bold(text: string) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

describe("@xterm/headless virtual terminal rendering verification", () => {
  it("renders tea footer cleanly with UsageEntry totals and context bar at 60 and 120 cols without wrapping", async () => {
    const usageTotals = extractSessionUsageTotals([
      {
        type: "message",
        message: { role: "assistant", usage: { input: 1500, output: 300, cacheRead: 1000, cacheWrite: 200, cost: { total: 0.012 } } },
      },
      {
        type: "usage",
        usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.008 } },
      },
    ]);

    for (const cols of [60, 80, 120, 160]) {
      const lines = renderTeaFooterLines(
        {
          width: cols,
          cwd: "/workspace/demo-repo",
          homeDir: "/workspace",
          gitBranch: "feat/batch3-xterm",
          provider: "anthropic",
          modelId: "claude-sonnet-4-5",
          modelSupportsReasoning: true,
          thinkingLevel: "high",
          usageTotals,
          contextUsage: { tokens: 45_000, contextWindow: 200_000, percent: 22.5 },
          tokenRate: { active: false, tokensPerSec: 64.2, estimated: false, ttftMs: 420 },
          extensionStatuses: new Map([["tea-readonly", "[READONLY]"]]),
          layout: "detailed",
        },
        ANSI_THEME,
      );

      const rendered = await renderInVirtualTerminal(lines, { cols });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows.length).toBe(lines.length);
      const joined = rendered.rows.join("\n");
      expect(joined).toContain("feat/batch3-xterm");
      expect(joined).toContain("in 3.2k");
      expect(joined).toContain("37%");
      expect(joined).toContain("out 400");
      if (cols >= 80) {
        expect(joined).toContain("$0.020");
        expect(joined).toContain("Cache 37%");
      }
      if (cols >= 120) {
        expect(joined).toContain("155k free");
        expect(joined).toContain("side 17%");
      }
      expect(joined).toContain("[READONLY]");
    }
  });

  it("renders compact tool timeline bullets with diff stats and custom expandHint without wrapping", async () => {
    const editNode: ToolGroupNode = {
      id: "tc-1",
      toolName: "edit",
      category: "edit",
      epoch: 0,
      label: "config-layers.ts",
      diffStats: { added: 18, removed: 4 },
      isPartial: false,
      isError: false,
      expanded: false,
      groupId: 1,
    };
    const failedNode: ToolGroupNode = {
      id: "tc-2",
      toolName: "bash",
      category: "run",
      epoch: 0,
      label: "pnpm test",
      isPartial: false,
      isError: true,
      expanded: false,
      groupId: 2,
    };

    for (const cols of [60, 120]) {
      const editLine = formatGroupedToolBulletLine([editNode], cols, 1, ANY_ANSI_THEME);
      const failLine = formatGroupedToolBulletLine([failedNode], cols, 1, ANY_ANSI_THEME, {
        showExpandHint: true,
        expandHint: "ctrl+e to expand",
      });
      const rendered = await renderInVirtualTerminal([editLine, failLine], { cols });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows).toHaveLength(2);
      expect(rendered.rows[0]).toContain("config-layers.ts");
      expect(rendered.rows[0]).toContain("+18");
      expect(rendered.rows[0]).toContain("-4");
      expect(rendered.rows[1]).toContain("failed (ctrl+e to expand)");
    }

    const single = { ...failedNode, toolName: "read", category: "explore" as const, isError: false, label: "a" };
    for (const width of [30, 31, 32, 41]) {
      const [line] = formatEpochToolLines([[single]], width, 1, ANY_ANSI_THEME);
      expect(stripAnsi(line!)).toContain("Explored 1 file (a)");
    }
    const narrow = await renderInVirtualTerminal([
      ...formatEpochToolLines([[{ ...editNode, label: "测试面板.ts" }]], 40, 1, ANY_ANSI_THEME),
      ...formatEpochToolLines([[failedNode]], 40, 1, ANY_ANSI_THEME, { expandHint: "Ctrl+E to expand" }),
      formatFoldedActionsLine([[editNode], [failedNode]], 40, 1, ANY_ANSI_THEME),
    ], { cols: 40 });
    expect(narrow.wrappedRows).toEqual([]);
    expect(narrow.rows[0]).toContain("(测试面板.ts +18 -4)");
    expect(narrow.rows[1]).toContain("(pnpm test) failed (ctrl+e)");
    expect(narrow.rows[2]).toContain("2 more actions · 1 failed");
    expect(stripAnsi(formatFoldedActionsLine([[failedNode]], 12, 1, ANY_ANSI_THEME))).toContain("1 failed");
  });

  it("renders single and parallel subagent tree cards cleanly at 60 and 120 cols without wrapping", async () => {
    const singleDetails: SubagentResult = {
      status: "completed",
      agent: "reviewer",
      capability: "readonly",
      model: "openai/gpt-5",
      effort: "high",
      turnsUsed: 2,
      durationMs: 1450,
      summary: "No P0 or P1 findings.",
      toolsAllowed: ["read", "grep", "find", "ls"],
      loadedSkills: [],
      mutated: false,
      usage: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
      runId: "sa-1",
    };

    const parallelDetails: ParallelReadonlySubagentsResult = {
      total: 2,
      completed: 2,
      failed: 0,
      durationMs: 2100,
      maxConcurrency: 2,
      mutated: false,
      results: [
        {
          id: "t1",
          skippedSkills: [],
          result: { ...singleDetails, agent: "reviewer", durationMs: 900, summary: "Looks good", runId: undefined },
        },
        {
          id: "t2",
          skippedSkills: [],
          result: { ...singleDetails, agent: "research", durationMs: 1200, summary: "Verified", runId: undefined },
        },
      ],
    };

    for (const cols of [60, 120]) {
      const singleLines = renderSubagentResultLines(
        { content: [{ type: "text", text: singleDetails.summary }], details: singleDetails },
        { expanded: false, isPartial: false, expandHint: "ctrl+e to expand" },
        cols,
        ANSI_THEME,
      );
      const singleRendered = await renderInVirtualTerminal(singleLines, { cols });
      expect(singleRendered.wrappedRows).toEqual([]);
      expect(singleRendered.rows.join("\n")).toContain("reviewer");

      const parallelLines = renderParallelResultLines(
        { content: [{ type: "text", text: "Done" }], details: parallelDetails },
        { expanded: false, isPartial: false },
        cols,
        ANSI_THEME,
      );
      const parallelRendered = await renderInVirtualTerminal(parallelLines, { cols });
      expect(parallelRendered.wrappedRows).toEqual([]);
      expect(parallelRendered.rows.join("\n")).toContain("Ran 2 agents");

      const expandedParallelLines = renderParallelResultLines(
        { content: [{ type: "text", text: "Done" }], details: parallelDetails },
        { expanded: true, isPartial: false },
        cols,
        ANSI_THEME,
      );
      const expandedRendered = await renderInVirtualTerminal(expandedParallelLines, { cols });
      expect(expandedRendered.wrappedRows).toEqual([]);
      const expandedJoined = expandedRendered.rows.join("\n");
      expect(expandedJoined).toContain("t1");
      expect(expandedJoined).toContain("t2");
    }
  });

  it("renders docked TeaBtwOverlay with Markdown content, ghost suggestion, focus cursor marker, and Shift+Tab height toggle without wrapping", async () => {
    let sizeMode: "compact" | "expanded" = "compact";
    let suggestion: string | null = "Inspect the guardrails test next";
    const overlay = new TeaBtwOverlay(
      { requestRender() {}, terminal: { rows: 30 } },
      ANY_ANSI_THEME,
      "readonly",
      {
        onSubmit() {},
        onAbortOrClose() {},
        onUnfocus() {},
        onToggleSize() {
          sizeMode = sizeMode === "compact" ? "expanded" : "compact";
        },
        getSizeMode: () => sizeMode,
        getMetaLabel: () => "gpt-5 · medium",
        isBusy: () => false,
        getSuggestion: () => suggestion,
        onDismissSuggestion: () => { suggestion = null; },
      },
      [
        {
          user: "Summarize the architecture",
          assistant: "## Overview\n\n- Guardrails are fail-closed\n- Mounts are frozen\n\n```ts\nconst ok = true;\n```",
        },
      ],
    );
    overlay.focused = true;

    // Ghost suggestion renders cleanly in virtual terminal without wrapping
    const ghostLines = overlay.render(80);
    const ghostRendered = await renderInVirtualTerminal(
      ghostLines.map((l) => l.replaceAll(CURSOR_MARKER, "").replaceAll("\x1b_pi:fc\x07", "").replaceAll("\x1b_pi:/fc\x07", "")),
      { cols: 80, rows: 30 },
    );
    expect(ghostRendered.wrappedRows).toEqual([]);
    expect(ghostRendered.rows.join("\n")).toContain("Inspect the guardrails test next");
    expect(ghostRendered.rows.join("\n")).toContain("Tab/→ accept");

    overlay.handleInput("hello");
    expect(suggestion).toBeNull();

    let compactHeight = 0;
    for (const cols of [60, 120]) {
      const lines = overlay.render(cols);
      compactHeight = lines.length;
      expect(lines.some((l) => l.includes(CURSOR_MARKER))).toBe(true);
      const sanitized = lines.map((l) => l.replaceAll(CURSOR_MARKER, ""));
      const rendered = await renderInVirtualTerminal(sanitized, { cols, rows: Math.max(30, lines.length + 4) });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows.length).toBe(lines.length);
      const joined = rendered.rows.join("\n");
      expect(joined).toContain("─".repeat(20));
      expect(joined).not.toContain("╭");
      expect(joined).toContain("BTW · read-only");
      expect(joined).toContain("Guardrails are fail-closed");
      expect(joined).toContain("const ok = true;");
      expect(joined).toContain("hello");
    }

    // Shift+Tab toggles drawer height cleanly without remounting
    expect(overlay.capturesViewportInput).toBe(true);
    overlay.handleInput("\x1b[Z");
    expect(sizeMode).toBe("expanded");
    expect(overlay.render(120).length).toBeGreaterThan(compactHeight);
    overlay.dispose();
  });

  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("formats operable keycap hints, flat epoch bullet chains, compact edit diffs, redacted error tails, and streaming thinking tails", async () => {
    const taggedTheme = {
      fg: (c: string, s: string) => `<${c}>${s}</${c}>`,
      bold: (s: string) => `<b>${s}</b>`,
    };
    expect(formatExpandCue("ctrl+o to expand", taggedTheme)).toBe("<dim>(ctrl+o to expand)</dim>");
    expect(formatExpandCue("Ctrl+O to expand", taggedTheme)).toBe("<dim>(ctrl+o to expand)</dim>");
    expect(formatExpandCue("\x1b[38:2::1:2:3mCtrl+O\x1b[0m\tto  expand", taggedTheme)).toBe("<dim>(ctrl+o to expand)</dim>");
    expect(formatExpandCue("Ctrl+O", taggedTheme)).toBe("<dim>(ctrl+o)</dim>");
    expect(formatExpandCue(" \x1b[2m \x1b[0m ", taggedTheme)).toBe("");
    expect(formatActionHintItems([{ key: "Enter", label: "send" }, { key: "Tab", label: "complete" }], taggedTheme)).toContain(
      "<b><text>Enter</text></b> <muted>send</muted><dim> · </dim><b><text>Tab</text></b> <muted>complete</muted>",
    );

    const readNodes: ToolGroupNode[] = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map((label, i) => ({
      id: `r${i}`, toolName: "read", category: "explore", epoch: 1, label,
      isPartial: false, isError: false, expanded: false, groupId: 1,
    }));
    const runNode: ToolGroupNode = {
      id: "b1", toolName: "bash", category: "run", epoch: 1, label: "pnpm test",
      isPartial: false, isError: false, expanded: false, groupId: 2,
    };
    const bulletLines = formatEpochToolLines([readNodes, [runNode]], 80, 1, ANY_ANSI_THEME);
    const bulletRendered = await renderInVirtualTerminal(bulletLines, { cols: 80 });
    expect(bulletRendered.wrappedRows).toEqual([]);
    expect(bulletRendered.rows[0]).toContain("● Explored 5 files (a.ts, b.ts, c.ts, +2)");
    expect(bulletRendered.rows[1]).toContain("● Ran (pnpm test) (ctrl+o to expand)");
    for (const row of bulletRendered.rows) {
      expect(row).not.toMatch(/[┌├└│]/);
    }

    // Long epochs (> 5 groups) fold middle actions cleanly without tree rails or wrapping
    const longGroups: ToolGroupNode[][] = [
      [{ id: "g1", toolName: "read", category: "explore", epoch: 2, label: "first.ts", isPartial: false, isError: false, expanded: false, groupId: 1 }],
      [{ id: "g2", toolName: "edit", category: "edit", epoch: 2, label: "second.ts", isPartial: false, isError: false, expanded: false, groupId: 2 }],
      [
        { id: "g3a", toolName: "read", category: "explore", epoch: 2, label: "m1.ts", isPartial: false, isError: false, expanded: false, groupId: 3 },
        { id: "g3b", toolName: "read", category: "explore", epoch: 2, label: "m2.ts", isPartial: false, isError: false, expanded: false, groupId: 3 },
      ],
      [{ id: "g4", toolName: "edit", category: "edit", epoch: 2, label: "m3.ts", isPartial: false, isError: false, expanded: false, groupId: 4 }],
      [{ id: "g5", toolName: "bash", category: "run", epoch: 2, label: "pnpm test", isPartial: false, isError: true, expanded: false, groupId: 5 }],
      [{ id: "g6", toolName: "edit", category: "edit", epoch: 2, label: "penult.ts", isPartial: false, isError: false, expanded: false, groupId: 6 }],
      [{ id: "g7", toolName: "bash", category: "run", epoch: 2, label: "git status -s", isPartial: false, isError: false, expanded: false, groupId: 7 }],
    ];
    for (const cols of [60, 120]) {
      const folded = formatEpochToolLines(longGroups, cols, 1, ANY_ANSI_THEME);
      expect(folded).toHaveLength(5);
      const foldedVt = await renderInVirtualTerminal(folded, { cols });
      expect(foldedVt.wrappedRows).toEqual([]);
      expect(foldedVt.rows[0]).toContain("● Explored 1 file (first.ts)");
      expect(foldedVt.rows[1]).toContain("● Edited 1 file (second.ts)");
      expect(foldedVt.rows[2]).toContain("… 4 more actions (2 reads, 1 edit, 1 command: 1 failed)");
      expect(foldedVt.rows[3]).toContain("● Edited 1 file (penult.ts)");
      expect(foldedVt.rows[4]).toContain("● Ran (git status -s) (ctrl+o to expand)");
      for (const row of foldedVt.rows) {
        expect(row).not.toMatch(/[┌├└│]/);
      }
    }

    // /btw overlay uses the same flat bullet + top-3,+N + middle-folding timeline without (ctrl+o to expand)
    const btwOverlay = new TeaBtwOverlay(
      { requestRender: () => {}, terminal: { rows: 30 } },
      ANY_ANSI_THEME,
      "contextual",
      {
        onSubmit: () => {},
        onAbortOrClose: () => {},
        onUnfocus: () => {},
        onToggleSize: () => {},
        getSizeMode: () => "expanded",
        getMetaLabel: () => "openai/gpt-5",
        isBusy: () => false,
      },
    );
    btwOverlay.pushStreamEvent({ kind: "user", text: "audit files" });
    const btwCalls: Array<[string, string, Record<string, unknown>, boolean?]> = [
      ["t1", "read", { path: "one.ts" }],
      ["t2", "read", { path: "two.ts" }],
      ["t3", "read", { path: "three.ts" }],
      ["t4", "read", { path: "four.ts" }],
      ["t5", "edit", { path: "a.ts" }],
      ["t6", "read", { path: "mid1.ts" }],
      ["t7", "edit", { path: "mid2.ts" }],
      ["t8", "bash", { command: "pnpm test" }, true],
      ["t9", "edit", { path: "tail1.ts" }],
      ["t10", "bash", { command: "git status" }],
    ];
    for (const [id, name, args, isError] of btwCalls) {
      btwOverlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: id, toolName: name, args } });
      btwOverlay.pushStreamEvent({ kind: "tool", tool: { kind: "tool_end", toolCallId: id, toolName: name, args, isError } });
    }
    const btwLines = btwOverlay.render(80);
    const btwVt = await renderInVirtualTerminal(btwLines, { cols: 80, rows: btwLines.length + 2 });
    expect(btwVt.wrappedRows).toEqual([]);
    const btwText = btwVt.rows.join("\n");
    expect(btwText).toContain("● Explored 4 files (one.ts, two.ts, three.ts, +1)");
    expect(btwText).toContain("… 3 more actions (1 read, 1 edit, 1 command: 1 failed) …");
    expect(btwText).toContain("● Ran (git status)");
    expect(btwText).not.toMatch(/[┌├└│]/);
    expect(btwText).not.toContain("ctrl+o to expand");

    // /btw leading whitespace text_delta still bumps epoch so earlier tools do not reorder below assistant narration
    const btwOrder = new TeaBtwOverlay(
      { requestRender: () => {}, terminal: { rows: 30 } },
      ANY_ANSI_THEME,
      "contextual",
      {
        onSubmit: () => {},
        onAbortOrClose: () => {},
        onUnfocus: () => {},
        onToggleSize: () => {},
        getSizeMode: () => "expanded",
        getMetaLabel: () => "openai/gpt-5",
        isBusy: () => false,
      },
    );
    btwOrder.pushStreamEvent({ kind: "user", text: "check order" });
    btwOrder.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: "o1", toolName: "read", args: { path: "before.ts" } } });
    btwOrder.pushStreamEvent({ kind: "tool", tool: { kind: "tool_end", toolCallId: "o1", toolName: "read", args: { path: "before.ts" } } });
    btwOrder.pushStreamEvent({ kind: "text_delta", text: "\n" });
    btwOrder.pushStreamEvent({ kind: "text_delta", text: "Middle narration" });
    btwOrder.pushStreamEvent({ kind: "tool", tool: { kind: "tool_start", toolCallId: "o2", toolName: "read", args: { path: "after.ts" } } });
    btwOrder.pushStreamEvent({ kind: "tool", tool: { kind: "tool_end", toolCallId: "o2", toolName: "read", args: { path: "after.ts" } } });
    const orderText = btwOrder.render(80).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    expect(orderText.indexOf("before.ts")).toBeGreaterThan(-1);
    expect(orderText.indexOf("Middle narration")).toBeGreaterThan(orderText.indexOf("before.ts"));
    expect(orderText.indexOf("after.ts")).toBeGreaterThan(orderText.indexOf("Middle narration"));

    // formatFoldedActionsLine strictly respects narrow widths even when width <= padX
    for (const width of [1, 2, 4, 12]) {
      for (const padX of [1, 2]) {
        const line = formatFoldedActionsLine(longGroups.slice(2, -2), width, padX, ANY_ANSI_THEME);
        expect(line.replace(/\x1b\[[0-9;]*m/g, "").length).toBeLessThanOrEqual(width);
      }
    }

    // Streaming thinking shows up to 3 tail lines, then collapses to 1 line on settle
    const thinking = "Step one\nStep two\nStep three\nStep four";
    const streaming = formatCompactThinkingLine(thinking, { isStreaming: true, durationMs: 2400, availableWidth: 80 });
    expect(streaming.split("\n")).toHaveLength(4);
    expect(streaming).toContain("○ Thinking for 2.4s");
    expect(streaming).toContain("│ Step four");
    expect(streaming).not.toContain("Step one");
    const settled = formatCompactThinkingLine(thinking, { isStreaming: false, durationMs: 2400, availableWidth: 80 });
    expect(settled.split("\n")).toHaveLength(1);
    expect(settled).toContain("○ Thought for 2.4s");
  });

  it("classifies composer intent, auto-hides above-editor hints during work, debounces working elapsed to 1.5s, and renders 1-row compact footer with OSC 8", async () => {
    expect(classifyComposerIntent("")).toBe("empty");
    expect(classifyComposerIntent("hello")).toBe("prompt");
    expect(classifyComposerIntent("!git status")).toBe("bash");
    expect(classifyComposerIntent("/tools")).toBe("command");
    expect(classifyComposerIntent("/skill:debug fix")).toBe("skill");
    expect(classifyComposerIntent("帮我用 /skill:debug 和 /skill:tdd 修一下")).toBe("skill");
    expect(classifyComposerIntent("see `/skill:debug` and https://a.dev/skill:tdd")).toBe("prompt");

    const idleLines = formatComposerHintLines({ intent: "empty", isWorking: false }, 120, ANY_ANSI_THEME);
    expect(idleLines).toEqual([]);
    expect(formatComposerHintLines({ intent: "prompt", isWorking: false }, 120, ANY_ANSI_THEME)).toEqual([]);
    expect(formatComposerHintLines({ intent: "empty", isWorking: true }, 120, ANY_ANSI_THEME)).toEqual([]);
    expect(formatComposerHintLines({ intent: "empty", isWorking: false, isPromptActive: true }, 120, ANY_ANSI_THEME)).toEqual([]);

    const command = { intent: "command", commandSyntax: "/model [query]", isWorking: false } as const;
    const narrowHint = stripAnsi(formatComposerHintLines(command, 40, ANY_ANSI_THEME)[0]!);
    expect(narrowHint).toMatch(/^ Command · \/model \[query\] +Enter run $/);
    expect(narrowHint).toHaveLength(40);
    expect(stripAnsi(formatComposerHintLines(command, 80, ANY_ANSI_THEME)[0]!)).toContain("Enter run · Tab complete");
    const shellLines = formatComposerHintLines({ intent: "bash", isWorking: false }, 80, ANY_ANSI_THEME);
    const shellRendered = await renderInVirtualTerminal(shellLines, { cols: 80 });
    expect(shellRendered.rows[0]).toContain("Shell");

    // ComposerHintController mounts, updates intent/working state, and cleans up on dispose
    const ctrl = new ComposerHintController();
    let renders = 0;
    let mountedFactory: ((tui: { requestRender(): void }, theme: typeof ANY_ANSI_THEME) => { render(w: number): string[]; dispose?(): void }) | undefined;
    const fakeCtx = {
      mode: "tui",
      hasUI: true,
      ui: {
        setWidget: (_key: string, factory: typeof mountedFactory) => { mountedFactory = factory; },
      },
    };
    ctrl.mount(fakeCtx as never);
    expect(mountedFactory).toBeTypeOf("function");
    const comp = mountedFactory!({ requestRender: () => { renders += 1; } }, ANY_ANSI_THEME);
    ctrl.onDraftChange("/skill:debug");
    expect(renders).toBe(1);
    expect(comp.render(80)[0]).toContain("Skill");
    ctrl.setWorking(true);
    expect(comp.render(80)).toEqual([]);
    ctrl.dispose(fakeCtx as never);
    expect(mountedFactory).toBeUndefined();

    // Working status 1.5s debounce + Esc stop cue
    expect(formatWorkingStatusMessage({ phase: "starting", activeToolLabels: [], elapsedMs: 1200, includeInterruptHint: true })).toBe("Brewing");
    expect(formatWorkingStatusMessage({ phase: "starting", activeToolLabels: [], elapsedMs: 1600, includeInterruptHint: true })).toBe(
      "Brewing · 1s · Esc stop",
    );

    // 1-row /footer compact + OSC 8 workspace hyperlink
    for (const cols of [48, 80, 120]) {
      const compactLines = renderTeaFooterLines(
        {
          width: cols,
          cwd: "/workspace/project/tea",
          homeDir: "/workspace",
          gitBranch: "main",
          modelId: "gpt-5",
          modelSupportsReasoning: true,
          thinkingLevel: "high",
          usageTotals: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
          contextUsage: { tokens: 12_000, contextWindow: 100_000, percent: 12 },
          tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
          extensionStatuses: new Map([["tea-readonly", "[READONLY]"]]),
          layout: "compact",
          enableHyperlinks: cols === 120,
        },
        ANSI_THEME,
      );
      expect(compactLines).toHaveLength(1);
      if (cols === 120) {
        expect(compactLines[0]).toContain("\x1b]8;;file://");
      }
      const rendered = await renderInVirtualTerminal(compactLines, { cols });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows[0]).toContain("gpt-5");
      expect(rendered.rows[0]).toContain("[READONLY]");
    }

    // 80-col realistic compact footer preserves [READONLY] safety badge even with long cwd/branch/model
    const tight80 = renderTeaFooterLines(
      {
        width: 80,
        cwd: "/workspace/org/tea",
        homeDir: "/workspace",
        gitBranch: "feat/tui-polish",
        modelId: "claude-sonnet-4-5",
        modelSupportsReasoning: true,
        thinkingLevel: "high",
        usageTotals: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
        contextUsage: { tokens: 25_000, contextWindow: 100_000, percent: 25 },
        tokenRate: { active: false, tokensPerSec: null, estimated: false, ttftMs: null },
        extensionStatuses: new Map([["tea-readonly", "[READONLY]"]]),
        layout: "compact",
      },
      ANSI_THEME,
    );
    const tight80Rendered = await renderInVirtualTerminal(tight80, { cols: 80 });
    expect(tight80Rendered.wrappedRows).toEqual([]);
    expect(tight80Rendered.rows[0]).toContain("[READONLY]");

    // Inset hairline borders on TeaPromptEditor (non-embedded working status keeps top border continuous) and dashed turn dividers render cleanly without wrapping
    const fakeEditorTui = { terminal: { rows: 30, columns: 80 }, requestRender: () => {} };
    const fakeEditorTheme = {
      borderColor: (s: string) => s,
      selectList: {
        selectedPrefix: (s: string) => s,
        selectedText: (s: string) => s,
        description: (s: string) => s,
        scrollInfo: (s: string) => s,
        noMatch: (s: string) => s,
      },
    };
    const promptEditor = new TeaPromptEditor(
      fakeEditorTui as never,
      fakeEditorTheme as never,
      { matches: () => false } as never,
      () => ANY_ANSI_THEME,
    );
    promptEditor.setWorkingStatusIndicator({
      renderInBorder: () => "⠋ Brewing · 2s",
      renderSpinnerInBorder: () => "⠋",
    } as never);
    promptEditor.setText("!git status");
    const shellEditor = promptEditor.render(40);
    expect(shellEditor[0]).toContain(ANY_ANSI_THEME.fg("warning", "╶" + "─".repeat(36) + "╴"));
    expect(shellEditor[2]).toContain(ANY_ANSI_THEME.fg("borderMuted", "╶" + "─".repeat(36) + "╴"));
    promptEditor.setText("check borders");
    for (const cols of [60, 120]) {
      const editorLines = promptEditor.render(cols);
      const turnLines = formatTurnHeaderLines("hello turn", cols, ANY_ANSI_THEME);
      const combined = [...turnLines, ...editorLines].map((line) => line.replace(/\x1b_[^\x07]*\x07/g, ""));
      const rendered = await renderInVirtualTerminal(combined, { cols });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows[0]).toBe("");
      expect(rendered.rows[1]).toContain("┃ hello turn");
      expect(rendered.rows[1]).not.toContain("You");
      expect(rendered.rows[2]).toBe(` ╶${"─".repeat(cols - 4)}╴ `);
      expect(rendered.rows[4]).toBe(` ╶${"─".repeat(cols - 4)}╴ `);
    }
  });

  it("ships valid bundled tea-dark, tea-ember, tea-ember-light, tea-light, and tea-terminal themes and seeds tea-light/tea-dark default without clobbering user settings", async () => {
    const paths = resolveBundledThemePaths();
    expect(paths).toHaveLength(5);

    const dir = mkdtempSync(join(tmpdir(), "tea-themes-test-"));
    tempDirs.push(dir);
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalThemePaths: paths,
    });
    await loader.reload();
    const loadedThemes = loader.getThemes();
    expect(loadedThemes.diagnostics).toEqual([]);
    expect(loadedThemes.themes.map((t) => t.name).sort()).toEqual([
      "tea-dark",
      "tea-ember",
      "tea-ember-light",
      "tea-light",
      "tea-terminal",
    ]);

    for (const { name, colors } of loadedThemes.themes) {
      if (name === "tea-terminal") continue;
      const ink = (role: "text" | "accent" | "muted" | "dim" | "mdHeading" | "mdLink" | "mdCode" | "mdCodeBlockBorder" | "mdQuoteBorder" | "mdListBullet") =>
        foregroundAnsi(colors[role], "256color");
      expect(ink("text"), name).not.toBe(ink("accent"));
      expect(ink("muted"), name).not.toBe(ink("dim"));
      if (name === "tea-light" || name === "tea-dark") {
        expect(ink("mdHeading"), name).toBe(ink("accent"));
        expect(ink("mdQuoteBorder"), name).toBe(ink("accent"));
        expect(ink("mdCode"), name).not.toBe(ink("mdLink"));
        expect(ink("mdCodeBlockBorder"), name).toBe(ink("dim"));
        expect(ink("mdListBullet"), name).not.toBe(ink("dim"));
      }
    }

    // Fresh TEA_HOME gets tea-light/tea-dark default
    const teaHome = mkdtempSync(join(tmpdir(), "tea-theme-default-"));
    tempDirs.push(teaHome);
    const firstSync = await syncGlobalPiSettings(teaHome, {});
    expect(firstSync.syncedKeys).toContain("theme");
    expect(JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")).theme).toBe(DEFAULT_TEA_THEME_SETTING);

    // Explicit user choice in settings.json is never overwritten
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({ theme: "dark" }), "utf8");
    const secondSync = await syncGlobalPiSettings(teaHome, {});
    expect(secondSync.syncedKeys).not.toContain("theme");
    expect(JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")).theme).toBe("dark");
  });

  it("caches line components by width/key, isolates per-epoch render keys, and scans large thinking tails in bounded time", () => {
    let renderCalls = 0;
    let forwardedInvalidations = 0;
    let dynamicKey = "v1";
    const comp = makeCachedLinesComponent(
      (width) => {
        renderCalls += 1;
        return [`w=${width}:${dynamicKey}`];
      },
      () => dynamicKey,
      () => {
        forwardedInvalidations += 1;
      },
    );

    expect(comp.render(80)).toEqual(["w=80:v1"]);
    expect(comp.render(80)).toEqual(["w=80:v1"]);
    expect(renderCalls).toBe(1);

    // Width change or key change invalidates cache
    expect(comp.render(100)).toEqual(["w=100:v1"]);
    expect(renderCalls).toBe(2);
    dynamicKey = "v2";
    expect(comp.render(100)).toEqual(["w=100:v2"]);
    expect(renderCalls).toBe(3);

    // Explicit invalidate() clears cache and forwards to inner component
    comp.invalidate();
    expect(forwardedInvalidations).toBe(1);
    expect(comp.render(100)).toEqual(["w=100:v2"]);
    expect(renderCalls).toBe(4);

    // Per-epoch keys keep settled historic epochs immutable across new epochs and blink ticks
    const tracker = new ToolTimelineGroupTracker();
    tracker.upsert({ id: "t1", toolName: "edit", label: "a.ts", isPartial: false, isError: false, expanded: false });
    const settledKeyBefore = tracker.getEpochRenderKey("t1", false);
    expect(tracker.getEpochRenderKey("t1", true)).toBe(settledKeyBefore);

    tracker.bumpEpoch();
    tracker.upsert({ id: "t2", toolName: "bash", label: "pnpm test", isPartial: true, isError: false, expanded: false });
    expect(tracker.getEpochRenderKey("t1", false)).toBe(settledKeyBefore);
    expect(tracker.getEpochRenderKey("t1", true)).toBe(settledKeyBefore);
    expect(tracker.getEpochRenderKey("t2", false)).not.toBe(tracker.getEpochRenderKey("t2", true));

    // Large streaming & settled thinking keeps exact tail/head output without scanning entire body
    const filler = Array.from({ length: 6000 }, (_, i) => `step ${i}: analyzing internal branch`).join("\n");
    const largeThinking = `# Initial plan summary\n\n${filler}\n- tail alpha\n> tail beta\n* tail gamma\n\n`;
    const streamed = formatCompactThinkingLine(largeThinking, { isStreaming: true, durationMs: 1800, availableWidth: 80 });
    expect(streamed).toContain("○ Thinking for 1.8s");
    expect(streamed).toContain("│ tail alpha");
    expect(streamed).toContain("│ tail beta");
    expect(streamed).toContain("│ tail gamma");

    const settled = formatCompactThinkingLine(largeThinking, { isStreaming: false, durationMs: 1800, availableWidth: 80 });
    expect(settled).toContain("○ Thought for 1.8s (Initial plan summary");
  });

  it("renders user hero banner and 2-line turn telemetry closing bar at 60, 80, and 120 cols without wrapping", async () => {
    const startedAt = new Date(2026, 11, 20, 17, 42, 2).getTime();
    const finishedAt = new Date(2026, 11, 20, 17, 42, 20).getTime();
    const telemetry = {
      durationMs: 17_900,
      ttftMs: 1_200,
      steps: 6,
      toolCalls: 5,
      outcome: "completed" as const,
      finishedAt,
      tokensPerSec: 48.2,
      usage: {
        input: 1_200,
        output: 840,
        reasoning: 320,
        cacheRead: 18_400,
        cacheWrite: 2_100,
        cost: 0.024,
      },
    };

    for (const cols of [60, 80, 120]) {
      const lines = [
        ...formatTurnHeaderLines("Fix Linux libc and release 0.5.1", cols, ANY_ANSI_THEME, startedAt, { showRule: true }),
        ...formatTurnTimingLines(telemetry, cols, ANSI_THEME),
      ];
      const rendered = await renderInVirtualTerminal(lines, { cols });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows.length).toBe(lines.length);
      const joined = rendered.rows.join("\n");
      // Banner prompt text, end clock, and row-2 tokens all align vertically on column 3
      expect(rendered.rows[0]).toBe("");
      expect(rendered.rows[1]?.indexOf("Fix Linux libc")).toBe(3);
      expect(rendered.rows[1]).not.toContain("You");
      expect(rendered.rows[2]?.indexOf("17:42:20")).toBe(3);
      expect(rendered.rows[3]?.indexOf("in 22k")).toBe(3);
      expect(joined).toContain("17.9s");
      expect(joined).toContain("TTFT 1.2s");
      expect(joined).toContain("in 22k");
      expect(joined).toContain("85%");
      if (cols === 120) {
        expect(joined).toContain("out 840 (think 320)");
        expect(joined).toContain("cache R 18k / W 2.1k (85%)");
        expect(joined).toContain("48.2 tok/s");
        expect(joined).toContain("$0.024");
      }

      // Default turn header shows Hero Callout Banner + minimal single-line timing without wrapping
      const defaultLines = [
        ...formatTurnHeaderLines("Fix Linux libc and release 0.5.1", cols, ANY_ANSI_THEME, startedAt),
        ...formatTurnTimingLines(telemetry, cols, ANSI_THEME, { minimal: true }),
      ];
      const defaultVt = await renderInVirtualTerminal(defaultLines, { cols });
      expect(defaultVt.wrappedRows).toEqual([]);
      expect(defaultVt.rows[0]).toBe("");
      expect(defaultVt.rows[1]).toContain("┃ Fix Linux libc");
      expect(defaultVt.rows[1]).not.toContain("┃ You");
      expect(defaultVt.rows[2]).toContain("17.9s");
      expect(defaultVt.rows[2]).not.toContain("TTFT");

      const noRuleLines = formatTurnHeaderLines("Fix Linux libc and release 0.5.1", cols, ANY_ANSI_THEME, startedAt, { showRule: false });
      expect(noRuleLines[0]).toContain("┃");
      expect(noRuleLines[0]).toContain("Fix Linux libc");
      expect(noRuleLines[0]).not.toContain("You");

      // Custom outputPad shifts transcript header & timing consistently, and non-finite/fractional pads fall back safely
      const paddedHeader = formatTurnHeaderLines("Fix Linux libc", cols, ANY_ANSI_THEME, startedAt, { showRule: false, outputPad: 2 });
      const paddedTiming = formatTurnTimingLines(telemetry, cols, ANSI_THEME, { minimal: true, outputPad: 2 });
      expect(stripAnsi(paddedHeader[0] ?? "")).toMatch(/^  ┃ Fix Linux libc/);
      expect(stripAnsi(paddedTiming[0] ?? "")).toMatch(/^  17\.9s/);
      expect(stripAnsi(formatTurnHeaderLines("Fix", cols, ANY_ANSI_THEME, startedAt, { showRule: false, outputPad: Number.NaN })[0] ?? "")).toMatch(/^ ┃ Fix/);
      expect(stripAnsi(formatTurnTimingLines(telemetry, cols, ANSI_THEME, { minimal: true, outputPad: Number.POSITIVE_INFINITY })[0] ?? "")).toMatch(/^ 17\.9s/);
    }
  });

  it("resyncs tea-footer-mode and tea-tools-display on session_tree, persists /tools default thinking, and handles /tools copy", async () => {
    const teaHome = mkdtempSync(join(tmpdir(), "tea-tui-ext-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "tea-tui-ext-cwd-"));
    tempDirs.push(teaHome, cwd);
    const env = { ...process.env, TEA_HOME: teaHome };

    // 1) tui-footer-ext session_tree resyncs enabled/layout from active branch
    const footerHandlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => void>>();
    const footerPi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
        const list = footerHandlers.get(ev) ?? [];
        list.push(fn);
        footerHandlers.set(ev, list);
      },
      registerCommand() {},
      appendEntry() {},
    } as unknown as ExtensionAPI;
    registerTuiFooterExtension(footerPi, env);

    let footerBranch: Array<Record<string, unknown>> = [
      { type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "detailed" } },
    ];
    let lastFooterFactory: unknown = "unset";
    const footerCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: {
        getSessionId: () => "s1",
        getBranch: () => footerBranch,
        getEntries: () => footerBranch,
      },
      getContextUsage: () => undefined,
      ui: {
        setFooter(factory: unknown) {
          lastFooterFactory = factory;
        },
        notify() {},
      },
    } as unknown as ExtensionContext;
    for (const fn of footerHandlers.get("session_start") ?? []) fn({}, footerCtx);
    expect(typeof lastFooterFactory).toBe("function");
    const detailedRender = (
      lastFooterFactory as (
        tui: { requestRender(): void },
        theme: FooterThemeAdapter,
        data: { getGitBranch(): null; getExtensionStatuses(): Map<string, string>; getAvailableProviderCount(): number; onBranchChange(): () => void },
      ) => { render(w: number): string[] }
    )(
      { requestRender() {} },
      ANSI_THEME,
      { getGitBranch: () => null, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
    );
    expect(detailedRender.render(100)).toHaveLength(3);

    // Switch branch to enabled: false -> setFooter(undefined)
    footerBranch = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: false, layout: "compact" } }];
    for (const fn of footerHandlers.get("session_tree") ?? []) fn({}, footerCtx);
    expect(lastFooterFactory).toBeUndefined();

    // Switch branch back to enabled: true, layout: compact -> 1-line footer restored
    footerBranch = [{ type: "custom", customType: "tea-footer-mode", data: { enabled: true, layout: "compact" } }];
    for (const fn of footerHandlers.get("session_tree") ?? []) fn({}, footerCtx);
    expect(typeof lastFooterFactory).toBe("function");
    const compactRender = (
      lastFooterFactory as (
        tui: { requestRender(): void },
        theme: FooterThemeAdapter,
        data: { getGitBranch(): null; getExtensionStatuses(): Map<string, string>; getAvailableProviderCount(): number; onBranchChange(): () => void },
      ) => { render(w: number): string[] }
    )(
      { requestRender() {} },
      ANSI_THEME,
      { getGitBranch: () => null, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
    );
    expect(compactRender.render(100)).toHaveLength(1);

    // 2) compact-tools-ext: session_tree resyncs compact<->expanded + clears clipboard history,
    //    /tools default thinking persists to tea.local.json + settings.json, and /tools copy handles empty history
    const toolsHandlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => void>>();
    const toolsCmds = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    let toolRendererFactory: ((name: string, next: () => unknown) => { renderCall?: Function; renderResult?: Function } | undefined) | undefined;
    const toolsPi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
        const list = toolsHandlers.get(ev) ?? [];
        list.push(fn);
        toolsHandlers.set(ev, list);
      },
      registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        toolsCmds.set(name, spec);
      },
      registerToolRenderer(fn: typeof toolRendererFactory) {
        toolRendererFactory = fn;
      },
      registerMessageRenderer() {},
      appendEntry() {},
    } as unknown as ExtensionAPI;
    registerCompactToolsExtension(toolsPi, env);

    let toolsBranch: Array<Record<string, unknown>> = [
      { type: "custom", customType: "tea-tools-display", data: { compact: false } },
    ];
    const toolsNotices: Array<{ msg: string; level: string }> = [];
    const toolsCtx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: {
        getBranch: () => toolsBranch,
        getEntries: () => toolsBranch,
        getLeafId: () => "leaf-1",
      },
      ui: {
        notify(msg: string, level = "info") {
          toolsNotices.push({ msg, level });
        },
        setHiddenThinkingLabel() {},
      },
    } as unknown as ExtensionContext;

    for (const fn of toolsHandlers.get("session_start") ?? []) fn({}, toolsCtx);
    const wrapped = toolRendererFactory?.("bash", () => ({ renderCall: () => ({ render: () => ["base"], invalidate() {} }) }));
    const expandedOut = wrapped?.renderCall?.(
      { command: "echo hi" },
      ANSI_THEME,
      { toolCallId: "t1", args: { command: "echo hi" }, state: {}, outputPad: 1, isPartial: false, expanded: false, isError: false },
    ).render(80).join("\n") as string;
    expect(expandedOut).toContain("╭─ ");

    // session_tree switches branch back to compact: true and clears clipboard history
    toolsBranch = [{ type: "custom", customType: "tea-tools-display", data: { compact: true } }];
    for (const fn of toolsHandlers.get("session_tree") ?? []) fn({}, toolsCtx);

    // /tools copy right after session_tree proves clipboard history was cleared
    toolsNotices.length = 0;
    await toolsCmds.get("tools")!.handler("copy output", toolsCtx);
    expect(toolsNotices.some((n) => n.level === "warning" && n.msg.includes("No tool calls recorded"))).toBe(true);

    // /tools copy rejects unknown sub-mode with usage warning
    toolsNotices.length = 0;
    await toolsCmds.get("tools")!.handler("copy bogus", toolsCtx);
    expect(toolsNotices.some((n) => n.level === "warning" && n.msg.includes("Usage: /tools copy"))).toBe(true);

    const compactOut = wrapped?.renderCall?.(
      { command: "echo hi" },
      ANSI_THEME,
      { toolCallId: "t2", args: { command: "echo hi" }, state: {}, outputPad: 1, isPartial: false, expanded: false, isError: false },
    ).render(80).join("\n") as string;
    expect(stripAnsi(compactOut)).toContain("● Ran");

    // After recording a call without output, /tools copy output reports missing output cleanly
    toolsNotices.length = 0;
    await toolsCmds.get("tools")!.handler("copy output", toolsCtx);
    expect(toolsNotices.some((n) => n.level === "warning" && n.msg.includes("has no output to copy"))).toBe(true);

    // /tools default thinking expanded & collapsed persist to tea.local.json and sync settings.json
    await toolsCmds.get("tools")!.handler("default thinking expanded", toolsCtx);
    const localAfterExpanded = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as {
      display?: { thinking?: string };
    };
    const settingsAfterExpanded = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as {
      hideThinkingBlock?: boolean;
    };
    expect(localAfterExpanded.display?.thinking).toBe("expanded");
    expect(settingsAfterExpanded.hideThinkingBlock).toBe(false);

    await toolsCmds.get("tools")!.handler("default thinking collapsed", toolsCtx);
    const localAfterCollapsed = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as {
      display?: { thinking?: string };
    };
    const settingsAfterCollapsed = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as {
      hideThinkingBlock?: boolean;
    };
    expect(localAfterCollapsed.display?.thinking).toBe("collapsed");
    expect(settingsAfterCollapsed.hideThinkingBlock).toBe(true);
  });
});
