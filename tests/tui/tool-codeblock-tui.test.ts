import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EXPANDED_PREVIEW_LINES,
  DEFAULT_FULL_EXPAND_MAX_LINES,
  renderSkillCardLines,
  renderToolCodeBlockCall,
  renderToolCodeBlockResult,
  renderUserBannerLines,
  sanitizeCardText,
} from "../../src/core/tui/tool-codeblock-render.js";
import { measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";
import { ToolTimelineGroupTracker } from "../../src/extensions/tool-timeline-group.js";
import { HIDDEN_THINKING_LABEL, formatExpandedThinkingMarkdown } from "../../src/extensions/tui/thinking-preview.js";
import { ToolCodeBlockController } from "../../src/extensions/tui/tool-codeblock-host.js";
import { formatToolDisplayName } from "../../src/extensions/tui/tool-timeline-format.js";
import { formatToolWorkingLabel } from "../../src/extensions/working-status-ext.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

const COLOR_CODES: Record<string, string> = {
  accent: "36",
  bashMode: "33",
  border: "90",
  borderMuted: "90",
  success: "32",
  error: "31",
  warning: "33",
  muted: "37",
  dim: "2",
  text: "0",
  toolOutput: "37",
  toolDiffAdded: "32",
  toolDiffRemoved: "31",
  toolDiffContext: "90",
  mdCodeBlock: "37",
  syntaxType: "36",
  syntaxFunction: "34",
};

const ANSI_THEME = {
  fg(color: string, text: string) {
    return `\x1b[${COLOR_CODES[color] ?? "37"}m${text}\x1b[39m`;
  },
  bg(color: string, text: string) {
    return color === "userMessageBg" ? `\x1b[48;5;235m${text}\x1b[49m` : text;
  },
  bold(text: string) {
    return `\x1b[1m${text}\x1b[22m`;
  },
};

describe("tech-blog tool code-block cards & thinking blockquote rendering", () => {
  it("renders bash call + result as a single 4-side framed card with distinct command/output sections and zero wrapping across 40/60/80/120 cols", async () => {
    for (const cols of [40, 60, 80, 120]) {
      const callPart = renderToolCodeBlockCall(
        {
          toolName: "bash",
          args: { command: "pnpm test -- tests/core/display-config.test.ts" },
          cwd: "/repo",
          isPartial: false,
          isError: false,
          expanded: false,
          durationMs: 1240,
          hasResult: true,
          copied: false,
        },
        cols,
        1,
        ANSI_THEME,
      );
      const resultPart = renderToolCodeBlockResult(
        {
          toolName: "bash",
          args: { command: "pnpm test -- tests/core/display-config.test.ts" },
          result: { content: [{ type: "text", text: "✓ display-config.test.ts (4)\nTest Files  1 passed (1)" }] },
          cwd: "/repo",
          isPartial: false,
          isError: false,
          expanded: false,
          copied: false,
        },
        cols,
        1,
        ANSI_THEME,
      );

      const allLines = [...callPart.lines, ...resultPart.lines];
      for (const line of allLines) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(cols);
      }

      const vt = await renderInVirtualTerminal(allLines, { cols });
      expect(vt.wrappedRows).toEqual([]);
      const plain = vt.rows.join("\n");
      expect(plain).toContain("╭─ bash");
      expect(plain).toContain("$ pnpm test");
      expect(plain).toContain("├─ output · 2 lines");
      expect(plain).toContain("[copy]");
      expect(plain).toContain("✓ display-config.test.ts");
      expect(plain).toContain("╰─");
      // Command section uses userMessageBg tint while output section stays un-tinted.
      expect(callPart.lines[1]).toContain("\x1b[48;5;235m");
      expect(resultPart.lines[1]).not.toContain("\x1b[48;5;235m");
    }
  });

  it("closes call box cleanly while running without a result yet", () => {
    const pending = renderToolCodeBlockCall(
      {
        toolName: "bash",
        args: { command: "sleep 1" },
        isPartial: true,
        isError: false,
        expanded: false,
        hasResult: false,
        copied: false,
      },
      72,
      1,
      ANSI_THEME,
    );
    expect(stripAnsi(pending.lines[0]!)).toContain("running…");
    expect(stripAnsi(pending.lines.at(-1)!)).toMatch(/^\s*╰─+╯$/);
  });

  it("applies strict visual-line 2-level caps (8 -> 40 lines, head+tail for bash) while keeping 100% full [copy] payload", () => {
    const manyLines = Array.from({ length: 65 }, (_, i) => `line-${i + 1}`).join("\n");

    const bashPreview = renderToolCodeBlockResult(
      {
        toolName: "bash",
        args: { command: "seq 1 65" },
        result: { content: [{ type: "text", text: manyLines }] },
        isPartial: false,
        isError: false,
        expanded: false,
        copied: false,
      },
      80,
      1,
      ANSI_THEME,
    );
    const bashPreviewText = bashPreview.lines.map(stripAnsi).join("\n");
    expect(bashPreviewText).toContain("line-1");
    expect(bashPreviewText).toContain("line-3");
    expect(bashPreviewText).not.toContain("line-4\n");
    expect(bashPreviewText).toContain("line-65");
    expect(bashPreviewText).toContain("57 lines hidden");
    // Divider + 8 visual lines + 1 marker + bottom border = 11 rows total.
    expect(bashPreview.lines.length).toBe(DEFAULT_EXPANDED_PREVIEW_LINES + 3);
    // Copy payload always retains the FULL untruncated output.
    expect(bashPreview.copyPayload).toBe(manyLines);

    // 2nd-level expand caps at 40 visual lines (preventing 65+ line walls) while [copy] retains all 65 lines.
    const bashLevel2 = renderToolCodeBlockResult(
      {
        toolName: "bash",
        args: { command: "seq 1 65" },
        result: { content: [{ type: "text", text: manyLines }] },
        isPartial: false,
        isError: false,
        expanded: true,
        copied: false,
      },
      80,
      1,
      ANSI_THEME,
    );
    expect(bashLevel2.lines.length).toBe(DEFAULT_FULL_EXPAND_MAX_LINES + 3);
    expect(bashLevel2.lines.map(stripAnsi).join("\n")).toContain("click [copy] for full");
    expect(bashLevel2.copyPayload).toBe(manyLines);

    // Long wrapped logical lines are ALSO capped strictly by visual lines (not logical lines).
    const longSingleLine = "x".repeat(400);
    const wrappedRead = renderToolCodeBlockResult(
      {
        toolName: "read",
        args: { path: "src/app.ts" },
        result: { content: [{ type: "text", text: `${longSingleLine}\n${longSingleLine}` }] },
        isPartial: false,
        isError: false,
        expanded: false,
        copied: false,
      },
      50,
      1,
      ANSI_THEME,
    );
    expect(wrappedRead.lines.length).toBe(DEFAULT_EXPANDED_PREVIEW_LINES + 3);
    expect(wrappedRead.copyPayload).toBe(`${longSingleLine}\n${longSingleLine}`);

    // Custom maxPreviewLines is honored.
    const customRead = renderToolCodeBlockResult(
      {
        toolName: "read",
        args: { path: "src/app.ts" },
        result: { content: [{ type: "text", text: manyLines }] },
        isPartial: false,
        isError: false,
        expanded: false,
        maxPreviewLines: 5,
        copied: false,
      },
      80,
      1,
      ANSI_THEME,
    );
    expect(customRead.lines.length).toBe(8); // divider + 5 rows + marker + bottom

    // Compact-mode preview (canExpandMore=false) does NOT show inverted "ctrl+o for more" cue.
    const compactPreview = renderToolCodeBlockResult(
      {
        toolName: "bash",
        args: { command: "seq 1 65" },
        result: { content: [{ type: "text", text: manyLines }] },
        isPartial: false,
        isError: false,
        expanded: false,
        canExpandMore: false,
        copied: false,
      },
      80,
      1,
      ANSI_THEME,
    );
    const compactText = compactPreview.lines.map(stripAnsi).join("\n");
    expect(compactText).toContain("click [copy] for full");
    expect(compactText).not.toContain("for more");

    // Call input cards cap at 5 visual lines on preview and 20 on level-2 expand while preserving full [copy] payload.
    const hugeCmd = Array.from({ length: 30 }, (_, i) => `echo step-${i + 1}`).join("\n");
    const callLvl1 = renderToolCodeBlockCall(
      { toolName: "bash", args: { command: hugeCmd }, isPartial: false, isError: false, expanded: false, hasResult: false, copied: false },
      72,
      1,
      ANSI_THEME,
    );
    const callLvl2 = renderToolCodeBlockCall(
      { toolName: "bash", args: { command: hugeCmd }, isPartial: false, isError: false, expanded: true, hasResult: false, copied: false },
      72,
      1,
      ANSI_THEME,
    );
    expect(callLvl1.lines.length).toBe(5 + 3); // header + 5 rows + clipped marker + bottom
    expect(callLvl2.lines.length).toBe(20 + 3);
    expect(callLvl1.copyPayload).toBe(hugeCmd);

    // Wrapped 3-line shell command whose first lines consume exactly 5 visual rows must still show clipped cue.
    const exactFillCmd = `${"a".repeat(30)} ${"b".repeat(30)} ${"c".repeat(30)}\n${"d".repeat(30)} ${"e".repeat(30)}\ntrailing-cmd`;
    const exactFillCall = renderToolCodeBlockCall(
      { toolName: "bash", args: { command: exactFillCmd }, isPartial: false, isError: false, expanded: false, hasResult: false, copied: false },
      40,
      1,
      ANSI_THEME,
    );
    expect(exactFillCall.lines.map(stripAnsi).join("\n")).toContain("command clipped");
    expect(exactFillCall.copyPayload).toBe(exactFillCmd);
  });

  it("renders edit diffs, read code blocks, write previews, and MCP JSON cleanly without wrapping", async () => {
    const editCall = renderToolCodeBlockCall(
      {
        toolName: "edit",
        args: { path: "/repo/src/a.ts" },
        cwd: "/repo",
        isPartial: false,
        isError: false,
        expanded: false,
        hasResult: true,
        copied: false,
        diffStats: { added: 1, removed: 1 },
      },
      76,
      1,
      ANSI_THEME,
    );
    const editRes = renderToolCodeBlockResult(
      {
        toolName: "edit",
        args: { path: "/repo/src/a.ts" },
        result: { content: [], details: { diff: "@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;" } },
        cwd: "/repo",
        isPartial: false,
        isError: false,
        expanded: false,
        copied: false,
      },
      76,
      1,
      ANSI_THEME,
    );
    const vt = await renderInVirtualTerminal([...editCall.lines, ...editRes.lines], { cols: 76 });
    expect(vt.wrappedRows).toEqual([]);
    const joined = vt.rows.join("\n");
    expect(joined).toContain("edit · src/a.ts · +1 -1");
    expect(joined).toContain("├─ diff · 3 lines");
    expect(joined).toContain("-const a = 1;");
    expect(joined).toContain("+const a = 2;");

    const mcpCall = renderToolCodeBlockCall(
      {
        toolName: "mcp__github__list_issues",
        args: { repo: "futuretea/tea", state: "open" },
        isPartial: false,
        isError: false,
        expanded: false,
        hasResult: false,
        copied: false,
      },
      76,
      1,
      ANSI_THEME,
    );
    expect(stripAnsi(mcpCall.lines[0]!)).toContain("mcp · github/list_issues");
    expect(mcpCall.copyPayload).toContain('"futuretea/tea"');
  });

  it("sanitizes untrusted OSC, CSI, C0/C1, and bidi escape sequences from tool args and outputs", () => {
    const poisoned = "ok\x1b]52;c;ZXZpbA==\x07\x1b[31mred\u202Ertl\x00end";
    expect(sanitizeCardText(poisoned)).toBe("okredrtlend");

    const rendered = renderToolCodeBlockResult(
      {
        toolName: "bash",
        args: { command: "echo test" },
        result: { content: [{ type: "text", text: poisoned }] },
        isPartial: false,
        isError: false,
        expanded: true,
        copied: false,
      },
      72,
      1,
      ANSI_THEME,
    );
    expect(rendered.lines.join("\n")).not.toContain("\x1b]52;");
    expect(stripAnsi(rendered.lines.join("\n"))).toContain("okredrtlend");
  });

  it("handles clickable [copy] badge hits without bubbling collapse and supports keyboard copyLatest", async () => {
    const copied: string[] = [];
    const controller = new ToolCodeBlockController((text) => {
      copied.push(text);
    });
    const invalidate = vi.fn();
    const state: Record<string, unknown> = {};
    const ctx = {
      toolCallId: "tc-bash-1",
      args: { command: "git status --short" },
      state,
      cwd: "/repo",
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
      invalidate,
    };

    controller.recordCall("tc-bash-1", "bash", ctx.args);
    controller.recordResult("tc-bash-1", "bash", { content: [{ type: "text", text: "M README.md" }] });

    const callComp = controller.buildCallComponent("bash", ctx.args, ANSI_THEME, ctx);
    const resComp = controller.buildResultComponent(
      "bash",
      { content: [{ type: "text", text: "M README.md" }] },
      { expanded: false, isPartial: false },
      ANSI_THEME,
      ctx,
    );

    const callLines = callComp.render(72);
    const resLines = resComp.render(72);
    const callCopyCol = stripAnsi(callLines[0]!).indexOf("[copy]");
    const resCopyCol = stripAnsi(resLines[0]!).indexOf("[copy]");
    expect(callCopyCol).toBeGreaterThan(0);
    expect(resCopyCol).toBeGreaterThan(0);

    // Clicking outside [copy] returns undefined so MouseRegion toggles expand/collapse.
    expect(callComp.handleMouse({ type: "click", button: "left", x: 5, y: 0 })).toBeUndefined();
    expect(callComp.handleMouse({ type: "click", button: "left", x: callCopyCol, y: 1 })).toBeUndefined();

    const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Clicking [copy] on command header copies raw command and flashes [copied ✓].
    expect(callComp.handleMouse({ type: "click", button: "left", x: callCopyCol + 1, y: 0 })).toEqual({ handled: true });
    await flushAsync();
    expect(copied).toEqual(["git status --short"]);
    expect(stripAnsi(callComp.render(72)[0]!)).toContain("[copied ✓]");

    // Clicking [copy] on result divider copies raw full output and flashes [copied ✓].
    expect(resComp.handleMouse({ type: "click", button: "left", x: resCopyCol + 2, y: 0 })).toEqual({ handled: true });
    await flushAsync();
    expect(copied).toEqual(["git status --short", "M README.md"]);
    expect(stripAnsi(resComp.render(72)[0]!)).toContain("[copied ✓]");

    // Keyboard /tools copy modes
    expect(await controller.copyLatest("cmd")).toMatchObject({ ok: true, toolName: "bash" });
    expect(await controller.copyLatest("output")).toMatchObject({ ok: true, toolName: "bash" });
    expect(await controller.copyLatest("both")).toMatchObject({ ok: true, toolName: "bash" });
    expect(copied.at(-1)).toBe("git status --short\n\nM README.md");

    // Failed clipboard write must NOT flash [copied ✓], and tabs stay intact in copy payloads.
    const failingController = new ToolCodeBlockController(() => Promise.reject(new Error("no clipboard")));
    const failState: Record<string, unknown> = {};
    const failCtx = { ...ctx, state: failState, args: { command: "printf 'a\\tb'" } };
    const failCall = failingController.buildCallComponent("bash", failCtx.args, ANSI_THEME, failCtx);
    const failCopyCol = stripAnsi(failCall.render(72)[0]!).indexOf("[copy]");
    expect(failCall.handleMouse({ type: "click", button: "left", x: failCopyCol + 1, y: 0 })).toEqual({ handled: true });
    await flushAsync();
    expect(stripAnsi(failCall.render(72)[0]!)).toContain("[copy]");
    expect(stripAnsi(failCall.render(72)[0]!)).not.toContain("[copied ✓]");

    const tabPart = renderToolCodeBlockResult(
      {
        toolName: "read",
        args: { path: "Makefile" },
        result: { content: [{ type: "text", text: "build:\n\tpnpm build" }] },
        isPartial: false,
        isError: false,
        expanded: true,
        copied: false,
      },
      72,
      1,
      ANSI_THEME,
    );
    expect(tabPart.copyPayload).toBe("build:\n\tpnpm build");
    expect(stripAnsi(tabPart.lines.join("\n"))).not.toContain("\t");

    failingController.dispose();
    controller.dispose();
  });

  it("formats expanded thinking as a continuous Markdown callout and renders shaded user banners and skill cards cleanly", async () => {
    expect(HIDDEN_THINKING_LABEL).toBe("▸ Thought (click or Ctrl+T to expand)");
    expect(
      formatExpandedThinkingMarkdown("First paragraph.\n\nSecond paragraph.", { isStreaming: false, durationMs: 2400 }),
    ).toBe("> **▾ Thought** · 2.4s · _click to collapse_\n>\n> First paragraph.\n>\n> Second paragraph.");

    expect(formatExpandedThinkingMarkdown("Drafting...", { isStreaming: true })).toBe("> **▾ Thinking**\n>\n> Drafting...");

    const startedAt = new Date(2026, 11, 20, 17, 42, 2).getTime();
    for (const cols of [40, 80, 120]) {
      const userLines = renderUserBannerLines("请帮我排查 /skill:debug 缓存失效问题", cols, ANSI_THEME, startedAt);
      const skillLines = renderSkillCardLines(["debug"], "Check assumptions first.\nRun focused tests.", cols, ANSI_THEME);
      const nanPadSkill = renderSkillCardLines(["debug"], "Check assumptions first.", cols, ANSI_THEME, Number.NaN);
      const fracPadSkill = renderSkillCardLines(["debug"], "Check assumptions first.", cols, ANSI_THEME, 1.5);
      expect(nanPadSkill.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      expect(nanPadSkill[0]).toContain("skill");
      expect(fracPadSkill.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal([...userLines, ...skillLines], { cols });
      expect(vt.wrappedRows).toEqual([]);
      const plain = vt.rows.join("\n");
      expect(plain).toContain("┃ You · 17:42:02");
      expect(plain).toContain("┃ 请帮我排查 /skill:debug");
      expect(plain).toContain("╭─ skill · debug");
      expect(plain).toContain("Check assumptions first.");
      expect(plain).toContain("╰─");
      // User banner uses shaded userMessageBg surface without right border box char.
      expect(userLines[1]).toContain("\x1b[48;5;235m");
      expect(stripAnsi(userLines[1]!)).not.toContain("│");
    }

    // Ultra-narrow widths (< 8, < 16), missing theme.bg (tea-terminal), and escape/bidi sanitization never exceed width.
    const noBgTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
    for (const narrow of [1, 4, 7, 12, 16]) {
      const narrowUser = renderUserBannerLines("ok\x1b]52;c;ZXY=\x07\u202E中文长文本", narrow, noBgTheme, startedAt);
      const narrowSkill = renderSkillCardLines(["debug\nline"], "body\x1b[31mred\u202E", narrow, noBgTheme);
      for (const line of [...narrowUser, ...narrowSkill]) {
        expect(measureVisibleWidth(line)).toBeLessThanOrEqual(narrow);
        expect(line).not.toContain("\x1b]52;");
        expect(line).not.toContain("\u202E");
      }
      expect(narrowSkill[0]).not.toContain("\n");
    }
  });

  it("caches ToolCodeBlockController frames and invalidates on width, state, hasResult, diffStats, copy flash, and invalidate()", async () => {
    vi.useFakeTimers();
    try {
      const copied: string[] = [];
      const controller = new ToolCodeBlockController((text) => {
        copied.push(text);
      });
      const state: Record<string, unknown> = {};
      const ctx = {
        toolCallId: "tc-cache-1",
        args: { command: "echo cached" },
        state,
        cwd: "/repo",
        isPartial: true,
        expanded: false,
        isError: false,
        durationMs: undefined as number | undefined,
        outputPad: 1,
        invalidate: vi.fn(),
      };
      const callComp = controller.buildCallComponent("bash", ctx.args, ANSI_THEME, ctx);

      // Same-width cache hit before result arrives (hasResult === false, isPartial === true)
      const callBeforeResult = callComp.render(80);
      expect(callComp.render(80)).toBe(callBeforeResult);
      expect(stripAnsi(callBeforeResult.join("\n"))).toContain("running");
      expect(stripAnsi(callBeforeResult.at(-1) ?? "")).toContain("╰");

      // Width change + explicit invalidate() must produce a new array vs callAt60
      const callAt60 = callComp.render(60);
      expect(callAt60).not.toBe(callBeforeResult);
      expect(callComp.render(60)).toBe(callAt60);
      callComp.invalidate();
      const callAt60AfterInv = callComp.render(60);
      expect(callAt60AfterInv).not.toBe(callAt60);

      // Mutating ctx state (isPartial, durationMs, outputPad) invalidates at the same width
      ctx.isPartial = false;
      ctx.durationMs = 42;
      const callAfterDone = callComp.render(60);
      expect(callAfterDone).not.toBe(callAt60AfterInv);
      expect(stripAnsi(callAfterDone.join("\n"))).not.toContain("running");

      ctx.outputPad = 2;
      const callAfterPad = callComp.render(60);
      expect(callAfterPad).not.toBe(callAfterDone);

      // buildResultComponent flips shared.hasResult = true & sets diffStats -> callComp must re-render at same width
      const resComp = controller.buildResultComponent(
        "bash",
        { content: [{ type: "text", text: "ok" }] },
        { expanded: false, isPartial: false },
        ANSI_THEME,
        ctx,
        { added: 3, removed: 1 },
      );
      const callWithResult = callComp.render(60);
      expect(callWithResult).not.toBe(callAfterPad);
      expect(stripAnsi(callWithResult.at(-1) ?? "")).not.toContain("╰");

      // Copy-flash mouse click flips copied: false -> true -> false on timer expiry
      const headerPlain = stripAnsi(callWithResult[0] ?? "");
      const copyIdx = headerPlain.indexOf("[copy]");
      expect(copyIdx).toBeGreaterThan(0);
      expect(callComp.handleMouse?.({ type: "click", button: "left", x: copyIdx + 1, y: 0 })).toEqual({ handled: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(copied).toEqual(["echo cached"]);
      const callCopied = callComp.render(60);
      expect(callCopied).not.toBe(callWithResult);
      expect(stripAnsi(callCopied[0] ?? "")).toContain("[copied ✓]");
      await vi.advanceTimersByTimeAsync(2000);
      const callAfterFlash = callComp.render(60);
      expect(callAfterFlash).not.toBe(callCopied);
      expect(stripAnsi(callAfterFlash[0] ?? "")).toContain("[copy]");

      // Result component caching + ctx.isError + invalidate()
      const resFirst = resComp.render(80);
      expect(resComp.render(80)).toBe(resFirst);
      ctx.isError = true;
      const resError = resComp.render(80);
      expect(resError).not.toBe(resFirst);
      resComp.invalidate();
      expect(resComp.render(80)).not.toBe(resError);
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("maintains ToolTimelineGroupTracker O(1) indices across error splits, separateNarration, reset(keepRendered), and partial/expanded transitions", () => {
    const tracker = new ToolTimelineGroupTracker();
    let e0LeaderInv = 0;
    let reentrantAdded = false;

    // 1. Multi-member homogeneous group (3 consecutive "read" nodes in same group & epoch)
    tracker.upsert({ id: "r0", toolName: "read", label: "a.ts", isPartial: true, isError: false, expanded: false });
    tracker.upsert({ id: "r1", toolName: "read", label: "b.ts", isPartial: true, isError: false, expanded: true });
    tracker.upsert({
      id: "r2",
      toolName: "read",
      label: "c.ts",
      isPartial: false,
      isError: false,
      expanded: false,
      invalidate: () => {
        e0LeaderInv += 1;
        // Re-entrant mutation during invalidatePartialLeaders must not loop or corrupt iteration
        if (!reentrantAdded) {
          reentrantAdded = true;
          tracker.bumpEpoch();
          tracker.upsert({ id: "r-reentrant", toolName: "bash", label: "echo", isPartial: true, isError: false, expanded: false });
        }
      },
    });
    expect(tracker.getGroupMembersForId("r1").map((n) => n.id)).toEqual(["r0", "r1", "r2"]);
    expect(tracker.hasPartialNodes()).toBe(true);
    expect(tracker.isEpochExpanded("r0")).toBe(true);

    // Trigger error split on middle member r1 (exercises oldMembers.length > 1 branch)
    const beforeSplitKey = tracker.getEpochRenderKey("r0", false);
    tracker.upsert({ id: "r1", toolName: "read", label: "b.ts", isPartial: false, isError: true, expanded: false });
    expect(tracker.getGroupMembersForId("r1").map((n) => n.id)).toEqual(["r1"]);
    expect(tracker.getGroupMembersForId("r0").map((n) => n.id)).toEqual(["r0", "r2"]);
    expect(tracker.isEpochExpanded("r0")).toBe(false);
    expect(tracker.hasPartialNodes()).toBe(true); // r0 is still partial (2 -> 1)
    expect(tracker.getEpochRenderKey("r0", false)).not.toBe(beforeSplitKey);

    // invalidatePartialLeaders snapshots keys safely even under re-entrant upsert
    tracker.invalidatePartialLeaders();
    expect(e0LeaderInv).toBe(1);

    // Transition remaining partial in epoch 0 (1 -> 0) and clean up reentrant partial
    tracker.upsert({ id: "r0", toolName: "read", label: "a.ts", isPartial: false, isError: false, expanded: false });
    tracker.upsert({ id: "r-reentrant", toolName: "bash", label: "echo", isPartial: false, isError: false, expanded: false });
    expect(tracker.hasPartialNodes()).toBe(false);

    // 2. separateNarration() moves partial + expanded nodes from current epoch into a fresh epoch and updates counts
    tracker.bumpEpoch();
    tracker.startAssistantMessage();
    let movedInv = 0;
    tracker.upsert({ id: "m0", toolName: "bash", label: "cmd0", isPartial: false, isError: false, expanded: false });
    tracker.startAssistantMessage();
    tracker.upsert({
      id: "m1",
      toolName: "bash",
      label: "cmd1",
      isPartial: true,
      isError: false,
      expanded: true,
      invalidate: () => { movedInv += 1; },
    });
    const oldEpoch = tracker.getGroupMembersForId("m0")[0]!.epoch;
    expect(tracker.getGroupMembersForId("m1")[0]!.epoch).toBe(oldEpoch);
    tracker.separateNarration();
    const newEpoch = tracker.getGroupMembersForId("m1")[0]!.epoch;
    expect(newEpoch).toBeGreaterThan(oldEpoch);
    expect(tracker.getEpochNodes(oldEpoch).map((n) => n.id)).toEqual(["m0"]);
    expect(tracker.getEpochNodes(newEpoch).map((n) => n.id)).toEqual(["m1"]);
    expect(tracker.getGroupMembersForId("m0").map((n) => n.id)).toEqual(["m0"]);
    expect(tracker.getGroupMembersForId("m1").map((n) => n.id)).toEqual(["m1"]);
    expect(tracker.isEpochExpanded("m0")).toBe(false);
    expect(tracker.isEpochExpanded("m1")).toBe(true);
    expect(tracker.hasPartialNodes()).toBe(true);
    tracker.invalidatePartialLeaders();
    expect(movedInv).toBe(1);

    // 3. reset(historyPositions, true) rebuilds all 4 index maps for retained nodes and drops unretained ones
    tracker.reset(new Map([["m1", 0], ["r0", 1]]), true);
    expect(tracker.getGroupMembersForId("r1")).toEqual([]);
    expect(tracker.getGroupMembersForId("m0")).toEqual([]);
    expect(tracker.getGroupMembersForId("m1").map((n) => n.id)).toEqual(["m1"]);
    expect(tracker.getGroupMembersForId("r0").map((n) => n.id)).toEqual(["r0"]);
    expect(tracker.hasPartialNodes()).toBe(true);
    expect(tracker.isEpochExpanded("m1")).toBe(true);
    expect(tracker.isEpochExpanded("r0")).toBe(false);

    // 4. 400-node scale check
    tracker.reset();
    let scaleInv = 0;
    for (let i = 0; i < 400; i += 1) {
      if (i % 10 === 0) tracker.bumpEpoch();
      tracker.upsert({
        id: `s-${i}`,
        toolName: i % 4 < 2 ? "read" : "bash",
        label: `f-${i}.ts`,
        isPartial: i === 399,
        isError: false,
        expanded: false,
        invalidate: i === 399 ? () => { scaleInv += 1; } : undefined,
      });
    }
    expect(tracker.hasPartialNodes()).toBe(true);
    tracker.invalidatePartialLeaders();
    expect(scaleInv).toBe(1);
  });

  it("lazily styles clipped tool output, lazily extracts clipboard entries, and bounds thinking duration key normalization", async () => {
    // 1. Lazy per-line styling: 500-line plain & error results only invoke theme.fg for rendered cap lines, not all 500
    const largeLines = Array.from({ length: 500 }, (_, i) => `output-line-${i + 1}`);
    const largeText = largeLines.join("\n");
    for (const isError of [false, true]) {
      let fgCalls = 0;
      const countingTheme = {
        fg(color: string, text: string) {
          fgCalls += 1;
          return ANSI_THEME.fg(color, text);
        },
        bold: ANSI_THEME.bold,
      };
      const rendered = renderToolCodeBlockResult(
        {
          toolName: "bash",
          args: { command: "seq 1 500" },
          result: { content: [{ type: "text", text: largeText }] },
          isPartial: false,
          isError,
          expanded: false,
          copied: false,
        },
        80,
        1,
        countingTheme,
      );
      expect(fgCalls).toBeLessThan(80);
      expect(rendered.copyPayload).toBe(largeText);
    }

    // 2. ToolCodeBlockController lazy clipboard extraction preserves non-empty prior output on subsequent empty chunk
    const copied: string[] = [];
    const controller = new ToolCodeBlockController((text) => { copied.push(text); });
    controller.recordCall("tc-lazy-1", "bash", { command: "echo\x1b[31m hi" });
    controller.recordResult("tc-lazy-1", "bash", { content: [{ type: "text", text: "first\x1b[32m payload" }] });
    controller.recordResult("tc-lazy-1", "bash", { content: [{ type: "text", text: "" }] });
    const latest = controller.getLatestEntry();
    expect(latest?.commandText).toBe("echo hi");
    expect(latest?.outputText).toBe("first payload");
    expect(await controller.copyLatest("both")).toMatchObject({ ok: true, toolName: "bash" });
    expect(copied.at(-1)).toBe("echo hi\n\nfirst payload");
    controller.dispose();

    // 3. ToolTimelineGroupTracker thinking duration key normalization handles leading/repeated whitespace & >96-char blocks
    const tracker = new ToolTimelineGroupTracker();
    const sharedPrefix = `${"word ".repeat(22)}tail`; // > 96 chars after collapse
    tracker.recordThinkingDuration(`   \n\t ${sharedPrefix} AAA`, 1850);
    expect(tracker.lookupThinkingDuration(sharedPrefix.replace(/ /g, "   ") + " BBB")).toBe(1850);
    expect(tracker.lookupThinkingDuration("completely different thinking text")).toBeUndefined();
    expect(tracker.lookupThinkingDuration("   \n\t  ")).toBeUndefined();
  });

  it("renders codemode nested calls, strips Pi Script header, updates cache on partial details.calls, and offsets output [copy] hit row", async () => {
    // 1. Partial streaming with details.calls and empty content renders calls section cleanly (no "(no output)")
    const partialResult = {
      content: [],
      details: {
        calls: [
          { id: "c1/1", name: "read", args: '{"path":"src/a.ts"}', status: "ok", durationMs: 14 },
          { id: "c1/2", name: "mcp__github__list_issues", args: '{"repo":"futuretea/tea"}', status: "running" },
        ],
      },
    };
    const partialRendered = renderToolCodeBlockResult(
      {
        toolName: "codemode",
        args: { code: "const a = await tools.read({ path: 'src/a.ts' });" },
        result: partialResult,
        isPartial: true,
        isError: false,
        expanded: false,
        copied: false,
      },
      80,
      1,
      ANSI_THEME,
    );
    const partialPlain = stripAnsi(partialRendered.lines.join("\n"));
    expect(partialPlain).toContain("calls · 1/2");
    expect(partialPlain).toContain("✓ read");
    expect(partialPlain).toContain("… github/list_issues");
    expect(partialPlain).not.toContain("(no output)");

    // 2. Final result strips Pi's boilerplate header, shows nested calls + model cost, wraps cleanly across widths, and offsets [copy] row
    const finalResult = {
      content: [
        { type: "text", text: "Script completed\nWall time 1.4 seconds\nOutput:\n" },
        { type: "text", text: "summary: 2 checks passed" },
      ],
      details: {
        calls: [
          { id: "c1/1", name: "read", args: '{"path":"src/a.ts\x1b[31m"}', status: "ok", durationMs: 12 },
          { id: "c1/2", name: "models.classify", args: "classifier-a", status: "ok", durationMs: 420, cost: 0.002 },
          { id: "c1/3", name: "models.classify", args: "classifier-b", status: "error", durationMs: 180, cost: 0.003, error: "rate limit" },
        ],
      },
    };
    for (const cols of [40, 60, 80, 120]) {
      const rendered = renderToolCodeBlockResult(
        {
          toolName: "codemode",
          args: { code: "return 'summary: 2 checks passed';" },
          result: finalResult,
          isPartial: false,
          isError: false,
          expanded: true,
          copied: false,
        },
        cols,
        1,
        ANSI_THEME,
      );
      for (const line of rendered.lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(cols);
      const vt = await renderInVirtualTerminal(rendered.lines, { cols });
      expect(vt.wrappedRows).toEqual([]);
      const plain = vt.rows.join("\n");
      expect(plain).toContain("calls · 3 · 1 err");
      expect(plain).toContain("Model calls: $0.0050");
      expect(plain).toContain("rate limit");
      expect(plain).toContain("summary: 2 checks passed");
      expect(plain).not.toContain("Script completed");
      expect(rendered.copyPayload).toBe("summary: 2 checks passed");
      if (cols >= 60) {
        expect(rendered.copyHitRange).toBeDefined();
        expect(rendered.copyHitRange!.row).toBeGreaterThan(0);
        expect(stripAnsi(rendered.lines[rendered.copyHitRange!.row]!)).toContain("[copy]");
      }
    }

    // 3. ToolCodeBlockController invalidates render cache when details.calls mutates in place & handles [copy] click at offset row
    const copied: string[] = [];
    const controller = new ToolCodeBlockController((text) => { copied.push(text); });
    const ctx = {
      toolCallId: "cm-live",
      args: { code: "return 1;" },
      state: {} as Record<string, unknown>,
      cwd: "/repo",
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 1,
    };
    const mutableResult = {
      content: [
        { type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" },
        { type: "text", text: "clean-output" },
      ],
      details: { calls: [{ id: "cm/1", name: "read", status: "running" }] as Array<Record<string, unknown>> },
    };
    const comp = controller.buildResultComponent("codemode", mutableResult, { expanded: false, isPartial: false }, ANSI_THEME, ctx);
    const firstPass = stripAnsi(comp.render(80).join("\n"));
    expect(firstPass).toContain("calls · 0/1");
    mutableResult.details.calls[0]!.status = "ok";
    const secondPass = stripAnsi(comp.render(80).join("\n"));
    expect(secondPass).toContain("calls · 1");
    const copyRowIdx = secondPass.split("\n").findIndex((l) => l.includes("[copy]"));
    const copyColIdx = secondPass.split("\n")[copyRowIdx]!.indexOf("[copy]");
    expect(comp.handleMouse({ type: "click", button: "left", x: copyColIdx, y: copyRowIdx })).toEqual({ handled: true });
    expect(copied).toEqual(["clean-output"]);
    controller.dispose();

    // 4. Long nested-call args keep trailing durationMs visible in collapsed mode and wrap onto continuation lines in expanded mode at 80 cols
    const longCallResult = {
      content: [],
      details: {
        calls: [
          {
            id: "c-long/1",
            name: "bash",
            args: '{"command":"pnpm vitest run tests/core/config-layers.test.ts --reporter=verbose"}',
            status: "ok",
            durationMs: 1420,
          },
        ],
      },
    };
    const collapsedLong = renderToolCodeBlockResult(
      { toolName: "codemode", args: { code: "await tools.bash();" }, result: longCallResult, isPartial: false, isError: false, expanded: false, copied: false },
      80,
      1,
      ANSI_THEME,
    );
    const collapsedVt = await renderInVirtualTerminal(collapsedLong.lines, { cols: 80 });
    expect(collapsedVt.wrappedRows).toEqual([]);
    expect(collapsedVt.rows.join("\n")).toContain("1.4s");

    const expandedLong = renderToolCodeBlockResult(
      { toolName: "codemode", args: { code: "await tools.bash();" }, result: longCallResult, isPartial: false, isError: false, expanded: true, copied: false },
      80,
      1,
      ANSI_THEME,
    );
    const expandedVt = await renderInVirtualTerminal(expandedLong.lines, { cols: 80 });
    expect(expandedVt.wrappedRows).toEqual([]);
    const expandedPlain = expandedVt.rows.join("\n");
    expect(expandedPlain).toContain("1.4s");
    expect(expandedPlain).toContain("--reporter=verbose");
  });

  it("toggles multi-tool compact epoch cleanly via any member and preserves ANSI color on wrapped error/diff lines", () => {
    const tracker = new ToolTimelineGroupTracker();
    tracker.upsert({ id: "t1", toolName: "read", label: "a.ts", isPartial: false, isError: false, expanded: false });
    tracker.upsert({ id: "t2", toolName: "read", label: "b.ts", isPartial: false, isError: false, expanded: false });
    tracker.upsert({ id: "t3", toolName: "read", label: "c.ts", isPartial: false, isError: false, expanded: false });

    // Expanding leader expands entire epoch; clicking non-leader collapses entire epoch cleanly
    expect(tracker.toggleEpochManualExpand("t3")).toBe(true);
    expect(tracker.isEpochExpanded("t1")).toBe(true);
    expect(tracker.isEpochExpanded("t3")).toBe(true);
    expect(tracker.toggleEpochManualExpand("t1")).toBe(false);
    expect(tracker.isEpochExpanded("t1")).toBe(false);
    expect(tracker.isEpochExpanded("t3")).toBe(false);

    // Clicking a Ctrl+O-expanded card collapses it and stays collapsed when Pi re-upserts unchanged expanded:true
    tracker.upsert({ id: "t1", toolName: "read", label: "a.ts", isPartial: false, isError: false, expanded: true });
    tracker.upsert({ id: "t2", toolName: "read", label: "b.ts", isPartial: false, isError: false, expanded: true });
    expect(tracker.isEpochExpanded("t1")).toBe(true);
    expect(tracker.toggleEpochManualExpand("t1")).toBe(false);
    expect(tracker.isEpochExpanded("t1")).toBe(false);
    // Simulate Pi invalidate() -> updateDisplay() passing unchanged expanded:true
    tracker.upsert({ id: "t1", toolName: "read", label: "a.ts", isPartial: false, isError: false, expanded: true });
    expect(tracker.isEpochExpanded("t1")).toBe(false);
    // Genuine global Ctrl+O transition (true -> false -> true) resynchronizes cleanly
    tracker.upsert({ id: "t1", toolName: "read", label: "a.ts", isPartial: false, isError: false, expanded: false });
    tracker.upsert({ id: "t2", toolName: "read", label: "b.ts", isPartial: false, isError: false, expanded: false });
    expect(tracker.isEpochExpanded("t1")).toBe(false);
    tracker.upsert({ id: "t1", toolName: "read", label: "a.ts", isPartial: false, isError: false, expanded: true });
    expect(tracker.isEpochExpanded("t1")).toBe(true);

    // Long wrapped error and edit-diff lines keep their semantic color on wrapped continuation rows
    const longErr = "E".repeat(120);
    const errCard = renderToolCodeBlockResult(
      { toolName: "bash", args: { command: "false" }, result: { content: [{ type: "text", text: longErr }] }, isPartial: false, isError: true, expanded: false, copied: false },
      44,
      1,
      ANSI_THEME,
    );
    const errContentRows = errCard.lines.filter((l) => stripAnsi(l).includes("EEEE"));
    expect(errContentRows.length).toBeGreaterThanOrEqual(2);
    for (const row of errContentRows) expect(row).toContain("\x1b[31m");

    const longDiff = `+${"A".repeat(120)}`;
    const diffCard = renderToolCodeBlockResult(
      { toolName: "edit", args: { path: "a.ts" }, result: { content: [], details: { diff: longDiff } }, isPartial: false, isError: false, expanded: false, copied: false },
      44,
      1,
      ANSI_THEME,
    );
    const diffContentRows = diffCard.lines.filter((l) => stripAnsi(l).includes("AAAA"));
    expect(diffContentRows.length).toBeGreaterThanOrEqual(2);
    for (const row of diffContentRows) expect(row).toContain("\x1b[32m");
  });

  it("sanitizes single-line tool card headers, truncation warnings, and MCP tool names against embedded newlines and terminal escapes", () => {
    const grepCall = renderToolCodeBlockCall(
      {
        toolName: "grep",
        args: { pattern: "foo\nbar\x1b]0;evil\x07", path: "src/\nfile\u202E.ts" },
        isPartial: false,
        isError: false,
        expanded: false,
        hasResult: false,
        copied: false,
      },
      72,
      1,
      ANSI_THEME,
    );
    for (const line of grepCall.lines) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\x1b]0;");
      expect(line).not.toContain("\u202E");
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(72);
    }

    const resWarn = renderToolCodeBlockResult(
      {
        toolName: "bash",
        args: { command: "echo ok" },
        result: {
          content: [{ type: "text", text: "ok" }],
          details: { fullOutputError: "EACCES\npermission\x1b]52;c;ZXY=\x07 denied" },
        },
        isPartial: false,
        isError: false,
        expanded: false,
        copied: false,
      },
      72,
      1,
      ANSI_THEME,
    );
    for (const line of resWarn.lines) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\x1b]52;");
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(72);
    }

    const maliciousMcp = "mcp__evil\x1b]0;pwn\x07__t\n1\u202E";
    const mcpCall = renderToolCodeBlockCall(
      {
        toolName: maliciousMcp,
        args: {},
        isPartial: false,
        isError: false,
        expanded: false,
        hasResult: false,
        copied: false,
      },
      72,
      1,
      ANSI_THEME,
    );
    for (const line of mcpCall.lines) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\x1b]0;");
      expect(line).not.toContain("\u202E");
    }
    const timelineName = formatToolDisplayName(maliciousMcp);
    expect(timelineName).toBe("evil/t 1");
    expect(timelineName).not.toContain("\x1b");
    expect(timelineName).not.toContain("\n");
    const workingLabel = formatToolWorkingLabel(maliciousMcp, {});
    expect(workingLabel).toBe("Running evil/t 1");
    expect(workingLabel).not.toContain("\x1b");
    expect(workingLabel).not.toContain("\n");
  });
});
