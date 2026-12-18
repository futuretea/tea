import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ParallelReadonlySubagentsResult } from "../../src/core/subagent-parallel.js";
import type { SubagentResult } from "../../src/core/subagent-policy.js";
import { renderParallelResultLines, renderSubagentResultLines } from "../../src/core/subagent-render.js";
import {
  type FooterThemeAdapter,
  type FooterThemeColor,
  extractSessionUsageTotals,
  renderTeaFooterLines,
} from "../../src/core/tui-footer.js";
import { TeaBtwOverlay } from "../../src/extensions/btw/overlay.js";
import {
  type ToolGroupNode,
  formatGroupedToolBulletLine,
} from "../../src/extensions/tool-timeline-group.js";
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

    for (const cols of [60, 120]) {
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
        },
        ANSI_THEME,
      );

      const rendered = await renderInVirtualTerminal(lines, { cols });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows.length).toBe(lines.length);
      const joined = rendered.rows.join("\n");
      expect(joined).toContain("feat/batch3-xterm");
      expect(joined).toContain("↑2.0k");
      expect(joined).toContain("↓400");
      if (cols === 120) expect(joined).toContain("$0.020");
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

  it("renders TeaBtwOverlay with Markdown content, focus cursor marker, and Alt+W width toggle without wrapping", async () => {
    let widthMode: "window" | "full" = "window";
    const overlay = new TeaBtwOverlay(
      { requestRender() {}, terminal: { rows: 30 } },
      ANY_ANSI_THEME,
      "readonly",
      {
        onSubmit() {},
        onAbortOrClose() {},
        onUnfocus() {},
        onToggleWidth() {
          widthMode = widthMode === "window" ? "full" : "window";
        },
        getWidthMode: () => widthMode,
        getMetaLabel: () => "gpt-5 · medium",
        isBusy: () => false,
      },
      [
        {
          user: "Summarize the architecture",
          assistant: "## Overview\n\n- Guardrails are fail-closed\n- Mounts are frozen\n\n```ts\nconst ok = true;\n```",
        },
      ],
    );
    overlay.focused = true;
    overlay.handleInput("hello");

    for (const cols of [60, 120]) {
      const lines = overlay.render(cols);
      expect(lines.some((l) => l.includes(CURSOR_MARKER))).toBe(true);
      const sanitized = lines.map((l) => l.replaceAll(CURSOR_MARKER, ""));
      const rendered = await renderInVirtualTerminal(sanitized, { cols, rows: Math.max(30, lines.length + 4) });
      expect(rendered.wrappedRows).toEqual([]);
      expect(rendered.rows.length).toBe(lines.length);
      const joined = rendered.rows.join("\n");
      expect(joined).toContain("BTW · read-only");
      expect(joined).toContain("Guardrails are fail-closed");
      expect(joined).toContain("const ok = true;");
      expect(joined).toContain("hello");
    }

    // Alt+W triggers width toggle callback cleanly
    overlay.handleInput("\x1bw");
    expect(widthMode).toBe("full");
    overlay.dispose();
  });
});
