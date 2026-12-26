import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  CODEBLOCK_COPY_ENTRY_TYPE,
  buildCodeBlockCopyEntryData,
  collectSessionCodeBlocks,
  extractAssistantMessageText,
  extractBlocksForCopyEntry,
  extractFencedCodeBlocks,
  parseCodeBlockCopyEntryData,
} from "../../src/core/tui/code-copy/extract.js";
import {
  CodeBlockPickerState,
  renderCodeBlockCopyBar,
  renderCodeBlockPicker,
} from "../../src/core/tui/code-copy/panel.js";
import { type FooterThemeAdapter, measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";
import {
  TeaCodeBlockPickerPanel,
  registerCodeBlockCopyExtension,
} from "../../src/extensions/tui/codeblock-copy-ext.js";

const THEME: FooterThemeAdapter = {
  fg: (color, text) => `\x1b[${color === "success" ? "32" : color === "accent" ? "36" : color === "dim" ? "2" : "37"}m${text}\x1b[0m`,
  bold: (text) => `\x1b[1m${text}\x1b[0m`,
};

describe("Assistant Markdown code block extraction, copy bar, and /code picker", () => {
  it("extracts CommonMark backtick/tilde fenced blocks including nested fences while skipping empty blocks and thinking", () => {
    const md = [
      "Here is TypeScript:",
      "```ts title=demo.ts",
      "const a = 1;",
      "console.log(a);",
      "```",
      "",
      "Nested markdown example:",
      "````markdown",
      "```bash",
      "echo inside",
      "```",
      "````",
      "",
      "Empty fence should be ignored:",
      "```txt",
      "   ",
      "```",
      "",
      "Tilde fence:",
      "~~~sh",
      "pnpm test",
      "~~~",
    ].join("\n");

    const blocks = extractFencedCodeBlocks(md);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toMatchObject({ index: 0, lang: "ts", code: "const a = 1;\nconsole.log(a);", lineCount: 2 });
    expect(blocks[1]).toMatchObject({ index: 1, lang: "markdown", code: "```bash\necho inside\n```", lineCount: 3 });
    expect(blocks[2]).toMatchObject({ index: 2, lang: "sh", code: "pnpm test", lineCount: 1 });

    // Thinking blocks are never extracted
    const assistantText = extractAssistantMessageText([
      { type: "thinking", thinking: "```bash\nrm -rf /secret\n```" },
      { type: "text", text: "Run:\n```bash\necho ok\n```" },
    ]);
    const extracted = extractFencedCodeBlocks(assistantText);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.code).toBe("echo ok");

    // Control/escape sequences containing whitespace in language tag are sanitized before splitting
    const evilBlocks = extractFencedCodeBlocks(
      "```ts\x1b]0;evil title\x07\u202e\nconst x = 1;\n```\n\n```\x1b]0;evil title\x07bash\necho hi\n```",
    );
    expect(evilBlocks.map((b) => b.lang)).toEqual(["ts", "bash"]);

    // CommonMark §4.5: indented fenced code blocks strip up to opening-fence indent from content lines
    const indented = [
      "- Example:",
      "  ```python",
      "  def f():",
      "      return 1",
      "  ```",
    ].join("\n");
    const indentedBlocks = extractFencedCodeBlocks(indented);
    expect(indentedBlocks).toHaveLength(1);
    expect(indentedBlocks[0]?.code).toBe("def f():\n    return 1");
  });

  it("renders width-safe inline copy bar with <= 3 direct buttons + [+N more…] overflow and hover/copied states", () => {
    const one = renderCodeBlockCopyBar({
      blocks: [{ lang: "ts", lineCount: 12 }],
      width: 80,
      theme: THEME,
    });
    expect(one.lines).toHaveLength(1);
    expect(stripAnsi(one.lines[0]!)).toBe(" [copy ts · 12L]");
    expect(one.hits).toHaveLength(1);
    expect(one.hits[0]?.value).toEqual({ kind: "copy", index: 0 });

    const five = renderCodeBlockCopyBar({
      blocks: [
        { lang: "ts", lineCount: 12 },
        { lang: "bash", lineCount: 3 },
        { lang: "json", lineCount: 8 },
        { lang: "sql", lineCount: 5 },
        { lang: "", lineCount: 2 },
      ],
      width: 80,
      copiedIndex: 1,
      theme: THEME,
    });
    const plainFive = stripAnsi(five.lines[0]!);
    expect(plainFive).toContain("[copy #1 ts · 12L]");
    expect(plainFive).toContain("[copied #2 ✓]");
    expect(plainFive).toContain("[copy #3 json · 8L]");
    expect(plainFive).toContain("[+2 more…]");
    expect(five.hits.some((h) => h.value.kind === "more")).toBe(true);

    // Narrow 38-col pane overflows extra direct buttons into [+N more…] without exceeding width
    const narrow = renderCodeBlockCopyBar({
      blocks: [
        { lang: "typescript", lineCount: 12 },
        { lang: "bash", lineCount: 3 },
        { lang: "json", lineCount: 8 },
      ],
      width: 38,
      theme: THEME,
    });
    expect(narrow.lines.every((l) => measureVisibleWidth(l) <= 38)).toBe(true);
    expect(stripAnsi(narrow.lines[0]!)).toContain("[+2 more…]");
  });

  it("extracts blocks for reload via branch entry walk and supports /code picker hover, keyboard, and click copy", () => {
    const branch = [
      { id: "u1", type: "message", message: { role: "user", content: "show code" } },
      {
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "```ts\nconst old = 1;\n```" }] },
      },
      { id: "c1", type: "custom", customType: CODEBLOCK_COPY_ENTRY_TYPE, data: { count: 1, langs: ["ts"], lineCounts: [1] } },
      { id: "u2", type: "message", message: { role: "user", content: "more" } },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "```bash\necho one\n```\n\n```json\n{\"ok\":true}\n```" }],
        },
      },
      { id: "c2", type: "custom", customType: CODEBLOCK_COPY_ENTRY_TYPE, data: { count: 2, langs: ["bash", "json"], lineCounts: [1, 1] } },
    ];

    expect(extractBlocksForCopyEntry(branch, "c1").map((b) => b.code)).toEqual(["const old = 1;"]);
    expect(extractBlocksForCopyEntry(branch, "c2").map((b) => b.code)).toEqual(["echo one", '{"ok":true}']);
    // Exact messageId lookup resolves the owning assistant message even when toolResults sit between assistant & copy entry
    const multiStepBranch = [
      { id: "u1", type: "message", message: { role: "user", content: "run" } },
      { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "```ts\nconst wrong = 0;\n```" }] } },
      { id: "t1", type: "message", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } },
      { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "```ts\nconst right = 2;\n```" }] } },
      { id: "t2", type: "message", message: { role: "toolResult", content: [{ type: "text", text: "done" }] } },
      { id: "c_a2", type: "custom", customType: CODEBLOCK_COPY_ENTRY_TYPE, data: { count: 1, langs: ["ts"], lineCounts: [1], messageId: "a2" } },
    ];
    expect(extractBlocksForCopyEntry(multiStepBranch, "c_a2", "a2").map((b) => b.code)).toEqual(["const right = 2;"]);

    const collected = collectSessionCodeBlocks(branch);
    // Short terminal (rows=8) never overflows body budget
    const shortState = new CodeBlockPickerState(collected);
    expect(renderCodeBlockPicker(shortState, 60, THEME, { terminalRows: 8 }).length).toBeLessThanOrEqual(7);
    for (const width of [1, 2]) {
      const preview = renderCodeBlockPicker(shortState, width, THEME, { terminalRows: 24 });
      expect(preview.every((line) => measureVisibleWidth(line) <= width)).toBe(true);
    }
    expect(collected.map((b) => ({ lang: b.lang, msg: b.messageIndex }))).toEqual([
      { lang: "bash", msg: 0 },
      { lang: "json", msg: 0 },
      { lang: "ts", msg: 1 },
    ]);

    let doneAction: unknown = null;
    const panel = new TeaCodeBlockPickerPanel(
      collected,
      "Code Blocks",
      { requestRender: () => {}, terminal: { rows: 24 } },
      THEME,
      (action) => { doneAction = action; },
    );
    const lines = panel.render(80).map(stripAnsi);
    expect(lines.every((l) => measureVisibleWidth(l) <= 80)).toBe(true);
    expect(lines.join("\n")).toContain("echo one"); // preview of selected block #1

    // Hovering block #2 moves › cursor and updates preview without copying yet
    const jsonRow = lines.findIndex((l) => l.includes("json"));
    expect(jsonRow).toBeGreaterThan(0);
    expect(panel.handleMouse({ type: "move", button: "none", x: 8, y: jsonRow })).toEqual({ handled: true, render: true });
    expect(panel.state.snapshot.selectedIndex).toBe(1);
    expect(panel.render(80).map(stripAnsi).join("\n")).toContain('{"ok":true}');
    expect(doneAction).toBeNull();

    // Clicking block #2 copies it
    expect(panel.handleMouse({ type: "click", button: "left", x: 8, y: jsonRow })).toEqual({ handled: true });
    expect(doneAction).toMatchObject({ kind: "copy_one", block: { lang: "json", code: '{"ok":true}' } });

    // Enter follows the preview, while 'a' still targets the newest reply with code.
    const state = new CodeBlockPickerState(collected);
    state.handleInput("G");
    for (const width of [60, 80, 120]) {
      const hint = stripAnsi(renderCodeBlockPicker(state, width, THEME).at(-2)!);
      expect(hint).toContain("a copy latest (2)");
      expect(hint).toContain("Enter copy selected");
      expect(hint).toContain("Esc close");
    }
    expect(state.handleInput("\r")).toMatchObject({ kind: "copy_one", block: { code: "const old = 1;" } });
    expect(state.handleInput("a")).toMatchObject({
      kind: "copy_all",
      blocks: [
        { lang: "bash", code: "echo one" },
        { lang: "json", code: '{"ok":true}' },
      ],
    });
    expect(renderCodeBlockPicker(state, 60, THEME).every((l) => measureVisibleWidth(l) <= 60)).toBe(true);

    const singleReply = new CodeBlockPickerState(collected.slice(0, 2));
    expect(stripAnsi(renderCodeBlockPicker(singleReply, 80, THEME).at(-2)!)).toContain("a copy all (2)");
    const oneLatest = new CodeBlockPickerState(collected.slice(1));
    expect(stripAnsi(renderCodeBlockPicker(oneLatest, 80, THEME).at(-2)!)).toContain("a copy latest (1)");
  });

  it("appends lightweight copy entry on turn_end with messageEntryId, handles reload/sync-error/flash-render, and cleans up on compact/shutdown", async () => {
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const entryRenderers = new Map<string, Function>();
    const appended: Array<{ type: string; data: unknown }> = [];
    const copied: string[] = [];
    const notices: Array<{ msg: string; level?: string }> = [];
    let statusRenders = 0;
    let shouldThrowSync = false;

    const pi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, def);
      },
      registerEntryRenderer(type: string, fn: Function) {
        entryRenderers.set(type, fn);
      },
      appendEntry(type: string, data: unknown) {
        appended.push({ type, data });
      },
    } as unknown as ExtensionAPI;

    registerCodeBlockCopyExtension(pi, (text) => {
      if (shouldThrowSync) throw new Error("clipboard boom");
      copied.push(text);
    });

    const assistantMsg = {
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "One:\n```ts\nconst x = 42;\n```\nTwo:\n```bash\necho hi\n```" }],
      },
    };
    const branchEntries: unknown[] = [assistantMsg];
    const ctx = {
      mode: "tui",
      hasUI: true,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: {
        notify: (msg: string, level?: string) => notices.push({ msg, level }),
        setStatus: () => { statusRenders += 1; },
        custom: async (factory: Function) =>
          await new Promise((resolve) => {
            const panel = factory({ requestRender: () => {}, terminal: { rows: 24 } }, THEME, {}, resolve) as TeaCodeBlockPickerPanel;
            panel.handleInput("2"); // quick-copy #2
          }),
      },
    } as unknown as ExtensionContext;

    // turn_end fires after assistant message persistence with messageEntryId
    for (const fn of handlers.get("turn_end") ?? []) {
      await fn({ message: assistantMsg.message, messageEntryId: "a1" }, ctx);
    }
    expect(appended).toHaveLength(1);
    expect(appended[0]?.type).toBe(CODEBLOCK_COPY_ENTRY_TYPE);
    expect(parseCodeBlockCopyEntryData(appended[0]?.data)).toEqual(
      buildCodeBlockCopyEntryData(
        [
          { index: 0, lang: "ts", code: "const x = 42;", lineCount: 1, previewLine: "const x = 42;" },
          { index: 1, lang: "bash", code: "echo hi", lineCount: 1, previewLine: "echo hi" },
        ],
        "a1",
      ),
    );
    // Entry data stores lightweight metadata only, never raw code strings
    expect(JSON.stringify(appended[0]?.data)).not.toContain("const x = 42;");

    // Simulate reload: fresh plain-cloned entry.data (not in liveEntryBlocks WeakMap) resolves lazily via messageId
    const reloadedData = JSON.parse(JSON.stringify(appended[0]?.data));
    branchEntries.push({ id: "c1", type: "custom", customType: CODEBLOCK_COPY_ENTRY_TYPE, data: reloadedData });
    const renderer = entryRenderers.get(CODEBLOCK_COPY_ENTRY_TYPE)!;
    const barComp = renderer({ id: "c1", data: reloadedData }, { expanded: false, outputPad: 1 }, THEME) as {
      render(w: number): string[];
      handleMouse(e: unknown): unknown;
    };
    const barLines = barComp.render(80).map(stripAnsi);
    const btn2X = barLines[0]!.indexOf("[copy #2 bash");
    expect(btn2X).toBeGreaterThan(0);

    // Hover highlights button, click copies block #2 and switches label to [copied #2 ✓]
    expect(barComp.handleMouse({ type: "move", button: "none", x: btn2X + 2, y: 0 })).toEqual({ handled: true, render: true });
    expect(barComp.handleMouse({ type: "click", button: "left", x: btn2X + 2, y: 0 })).toEqual({ handled: true, render: true });
    await Promise.resolve();
    expect(copied).toEqual(["echo hi"]);
    expect(stripAnsi(barComp.render(80)[0]!)).toContain("[copied #2 ✓]");

    // Synchronous copyFn throw is caught cleanly, clears [copied] state, triggers re-render, and notifies error
    shouldThrowSync = true;
    const prevRenders = statusRenders;
    expect(barComp.handleMouse({ type: "click", button: "left", x: btn2X + 2, y: 0 })).toEqual({ handled: true, render: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(stripAnsi(barComp.render(80)[0]!)).not.toContain("[copied");
    expect(statusRenders).toBeGreaterThan(prevRenders);
    expect(notices.some((n) => n.level === "error" && n.msg.includes("clipboard boom"))).toBe(true);
    shouldThrowSync = false;

    // /code 1, /code all, and /code interactive panel
    await commands.get("code")!.handler("1", ctx);
    expect(copied.at(-1)).toBe("const x = 42;");
    await commands.get("code")!.handler("all", ctx);
    expect(copied.at(-1)).toBe("const x = 42;\n\necho hi");
    await commands.get("code")!.handler("", ctx);
    expect(copied.at(-1)).toBe("echo hi");
    expect(notices.some((n) => n.msg.includes("Copied"))).toBe(true);

    // Non-TUI turn_end does not append UI entries
    const prevLen = appended.length;
    for (const fn of handlers.get("turn_end") ?? []) {
      await fn({ message: assistantMsg.message, messageEntryId: "a1" }, { ...ctx, mode: "print" } as unknown as ExtensionContext);
    }
    expect(appended).toHaveLength(prevLen);

    // session_compact and session_shutdown clean up cleanly
    for (const fn of handlers.get("session_compact") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
  });
});
