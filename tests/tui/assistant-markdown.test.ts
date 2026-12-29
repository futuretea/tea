import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type AgentSession,
  AssistantMessageComponent,
  createAgentSession,
  DefaultResourceLoader,
  getMarkdownTheme,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { getCapabilities, getOsc8LinkAtColumn, Markdown, setCapabilities, stripTerminalSequences } from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resolveBundledThemesDir } from "../../src/core/config/bundled-themes.js";
import { registerCompactToolsExtension } from "../../src/extensions/compact-tools-ext.js";
import { renderAssistantMarkdown, resolveAssistantLinkUrl } from "../../src/extensions/tui/markdown/assistant.js";

const original = getCapabilities();
const codeBlockIndent = "    ";
let session: AgentSession;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "tea-assistant-"));
  const settingsManager = SettingsManager.inMemory({ markdown: { codeBlockIndent } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
    noThemes: true, noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [(pi) => registerCompactToolsExtension(pi)],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  ({ session } = await createAgentSession({
    cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir), settingsManager,
    resourceLoader, modelRuntime, model: modelRuntime.getModels()[0]!, noTools: "all",
  }));
  await session.bindExtensions({ mode: "tui", uiContext: session.extensionRunner.createContext().ui });
  return () => {
    session.dispose();
    rmSync(dir, { recursive: true, force: true });
  };
});

beforeEach(() => {
  setCapabilities({ trueColor: true, images: null, hyperlinks: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", dirname(resolveBundledThemesDir()));
});

afterEach(() => vi.unstubAllEnvs());
afterAll(() => {
  setCapabilities(original);
  initTheme();
});

function select(name: string) {
  initTheme(name);
  const theme = session.extensionRunner.createContext().ui.theme;
  expect(theme.name).toBe(name);
  return theme;
}

function component(source: string, theme: Theme, codeBlockIndent?: string) {
  const base = { ...getMarkdownTheme(), codeBlockIndent };
  return new Markdown(source, 1, 0, base, undefined, {
    transform: (text, width) => renderAssistantMarkdown(text, width, theme, codeBlockIndent),
  });
}

// Compare effective terminal colors, not the presence of a possibly overridden ANSI sequence.
async function colors(lines: readonly string[], width: number) {
  const term = new xterm.Terminal({ cols: width + 1, rows: lines.length, allowProposedApi: true });
  try {
    await new Promise<void>((done) => term.write(lines.join("\x1b[0m\r\n"), done));
    const cells = lines.flatMap((_, y) => {
      const row = term.buffer.active.getLine(y)!;
      return Array.from({ length: width }, (_, x) => row.getCell(x)!).filter((c) => c.getChars().trim());
    });
    const text = cells.map((c) => c.getChars()).join("");
    return (word: string, color: number | null, span = word.length) => {
      const index = text.indexOf(word);
      expect(index, word).toBeGreaterThanOrEqual(0);
      for (const c of cells.slice(index, index + span)) {
        expect(c.isFgDefault() ? null : c.getFgColor(), word).toBe(color);
      }
    };
  } finally {
    term.dispose();
  }
}

it("keeps partial replies native and colors only the settled assistant display across reload", async () => {
  select("tea-dark");
  const { sessionManager, model } = session;
  if (!model) throw new Error("Missing offline fixture model");
  const text = "## Reply\n\n**Result** with inline code\n\n~~~ts\nconst n = 3;\n~~~";
  const message = {
    role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: "text" as const, text }], stopReason: "stop" as const,
  };
  const base = { ...getMarkdownTheme(), codeBlockIndent };
  const native = new AssistantMessageComponent(undefined, false, base);
  const transforms = session.extensionRunner.getMarkdownTransformers();
  expect(transforms).toHaveLength(1);
  const live = new AssistantMessageComponent(undefined, false, base, undefined, 1, transforms);
  for (const partial of ["## Rep", "## Reply\n\n**Res", text]) {
    const update = { ...message, content: [{ type: "text" as const, text: partial }] };
    live.updateContent(update, true);
    native.updateContent(update, true);
    expect(live.render(40)).toEqual(native.render(40));
  }
  native.updateContent(message, false);
  live.updateContent(message, false);
  const id = sessionManager.appendMessage(message);
  for (const width of [40, 80, 28, 40]) {
    const colored = live.render(width);
    expect(colored).not.toEqual(native.render(width));
    expect(colored.map(stripTerminalSequences)).toEqual(native.render(width).map(stripTerminalSequences));
  }
  const settled = live.render(40);
  const check = await colors(settled, 40);
  check("Result", 0xc6a8f4);
  expect(transforms[0]!("**Note**", { messageType: "assistant-thinking", isStreaming: false, availableWidth: 40 })).toContain("> **▾ Thought**");
  await session.reload();
  const restored = new AssistantMessageComponent(message, false, base, undefined, 1, session.extensionRunner.getMarkdownTransformers(), id);
  expect(restored.render(40)).toEqual(settled);
  expect(sessionManager.buildSessionContext().messages).toEqual([message]);
  expect(message.content[0]!.text).toBe(text);
});

it.each([true, false])("preserves every Pi row, including blank rows, literal fences and links (OSC 8: %s)", (hyperlinks) => {
  setCapabilities({ ...getCapabilities(), hyperlinks });
  const theme = select("tea-dark");
  const cases = [
    "## 标题\n**段落**之后：\n- 第一项\n- 第二项\n\n**段落**\n### 小节\n正文。  \n下一行",
    "> ### 标题 `id` 接续\n>\n> | 很长的表头 | 说明 |\n> |---|---|\n> | **包含 `a│b` 的粗体** | A│B |\n\n尾段",
    "- ## 小节\n\n  | 标题 | 配置 |\n  |---|---|\n  | **结论** | `value` |\n\n- 组合 é 👩‍💻 ✅",
    "正文**句子。**后文，`**原样**` 与 ``a`b``\n\n```ts\nconst s = '```';\n\n// ### **literal**\n```",
    "标题\n===\n\n[说明][ref] 及 $x^2$\n\n[ref]: https://example.org/path\n\n<!-- invisible -->",
    "**Result: thisIsALongIdentifier**", "- **Result: thisIsALongIdentifier**", "> **Result: thisIsALongIdentifier**",
    "| Head | V |\n| - | - |\n| **Result: thisIsALongIdentifier** | a |",
    "\n\n", "<!-- empty -->", ">", "```\n┌───┐\n│ A │\n└───┘\n```",
  ];
  for (const source of cases) {
    const native = new Markdown(source, 1, 0, { ...getMarkdownTheme(), codeBlockIndent });
    const colored = component(source, theme, codeBlockIndent);
    for (const width of [120, 160, 100, 80, 60, 40, 18, 17, 11, 9, 8, 80]) {
      const rows = colored.render(width);
      expect(rows.map(stripTerminalSequences), `${width}: ${source}`).toEqual(native.render(width).map(stripTerminalSequences));
    }
  }
  const [link] = component("[link](https://example.org)", theme).render(80);
  expect(getOsc8LinkAtColumn(link!, 1)).toBe(hyperlinks ? "https://example.org" : undefined);
});

it("colors six levels, nested emphasis and grid columns without recoloring literal glyphs or code", async () => {
  const source = [
    "# One", "## Two", "### Three", "#### Four", "##### Five", "###### Six",
    "plain **bold `id` tail** normal", "> **before [link](https://example.org) after** quote",
    "- bullet",
    "> | Key | Value |\n> |---|---|\n> | A│B | **strong** `a│b` body |",
    "```\n┌────┐\n│fake│\n└────┘\n```", "End",
  ].join("\n\n");
  const palettes = [
    {
      name: "tea-dark",
      h1: 0x63d6b6, h2: 0x86cbdc, h3: 0x8ebffc, h4: 0xa5cf83, h5: 0xf39d70, h6: 0x96a4ae,
      strong: 0xc6a8f4, quote: 0xb2bec8, quoteRail: 0x63d6b6, link: 0x8ebffc, code: 0xf4be6a,
      bullet: 0x86cbdc, body: 0xe0e9eb, header: 0xa5cf83, border: 0x586a76, codeBlock: 0xcfdae2, codeBorder: 0x96a4ae,
    },
    {
      name: "tea-light",
      h1: 0x006e5d, h2: 0x176678, h3: 0x295e9f, h4: 0x406c1c, h5: 0xa34417, h6: 0x5e6667,
      strong: 0x754ba1, quote: 0x4c5455, quoteRail: 0x006e5d, link: 0x295e9f, code: 0x895400,
      bullet: 0x176678, body: 0x292f31, header: 0x406c1c, border: 0x7d939d, codeBlock: 0x292f31, codeBorder: 0x5e6667,
    },
    {
      name: "tea-ember-light",
      h1: 0xc91e1b, h2: 0xc91e1b, h3: 0x961a26, h4: 0x8c4718, h5: 0xa84116, h6: 0x746061,
      strong: 0x961a26, quote: 0x5c494a, quoteRail: 0xc86a63, link: 0x961a26, code: 0x8c4718,
      bullet: 0xc91e1b, body: 0x261b1c, header: 0x2e6d3e, border: 0xc86a63, codeBlock: 0x312324, codeBorder: 0x746061,
    },
  ] as const;

  for (const p of palettes) {
    const theme = select(p.name);
    const rendered = component(source, theme).render(80);
    const native = new Markdown(source, 1, 0, getMarkdownTheme()).render(80);
    expect(rendered.map(stripTerminalSequences), p.name).toEqual(native.map(stripTerminalSequences));
    const check = await colors(rendered, 80);
    check("One", p.h1);
    check("Two", p.h2);
    check("###Three", p.h3);
    check("####Four", p.h4);
    check("#####Five", p.h5);
    check("######Six", p.h6);
    for (const word of ["bold", "tail", "before", "after", "strong"]) check(word, p.strong);
    for (const word of ["plain", "normal", "End"]) check(word, null);
    check("quote", p.quote);
    check("│before", p.quoteRail, 1);
    check("link", p.link);
    check("id", p.code);
    check("a│b", p.code);
    check("-bullet", p.bullet, 1);
    check("A│B", p.body);
    check("body", p.body);
    check("Key", p.header);
    check("Value", p.header);
    for (const border of ["┌", "┬", "┼", "┘"]) check(border, p.border);
    check("│fake│", p.codeBlock);
    check("```", p.codeBorder);
  }
});

it("preserves nested link colors and literal Markdown-like text", async () => {
  const theme = select("tea-dark");
  const source = [
    "[before **bold** after](https://example.org)",
    "**start `inner code` and [two words](https://example.org) end**",
    "`┌───┐`  \n**Next**",
    "# ### `id`",
    "## #### `x`",
    "## `id`### `n` tail",
    "`┌─────┐`  \n│ **Bar** │",
  ].join("\n\n");
  const check = await colors(component(source, theme).render(50), 50);
  check("before", 0x8ebffc);
  check("bold", 0xc6a8f4);
  check("after", 0x8ebffc);
  check("innercode", 0xf4be6a);
  check("twowords", 0x8ebffc);
  check("end", 0xc6a8f4);
  check("┌───┐", 0xf4be6a);
  check("###", 0x63d6b6);
  check("####", 0x86cbdc);
  check("tail", 0x86cbdc);
  check("┌─────┐", 0xf4be6a);
  check("Bar", 0xc6a8f4);
});

it("retains header and body colors on wrapped rows of a quoted table", async () => {
  const theme = select("tea-dark");
  const text = "> | **LongHeaderThatMustWrap** | V |\n> | --- | --- |\n> | `code` and this long wrapped text | v |";
  const check = await colors(component(text, theme).render(22), 22);
  for (const word of ["LongHeader", "ThatMustWr", "ap"]) check(word, 0xa5cf83);
  for (const word of ["and", "thislong", "wrapped", "text"]) check(word, 0xe0e9eb);
  check("code", 0xf4be6a);
});

it("keeps wrapped heading levels across style changes and follows the selected palette", async () => {
  const source = "#### the quick brown fox `id` tail of the text\n\n> ### LongHeadingWithManyWords\n\n## Next";
  for (const [name, h2, h3, h4] of [["tea-dark", 0x86cbdc, 0x8ebffc, 0xa5cf83], ["tea-light", 0x176678, 0x295e9f, 0x406c1c], ["tea-terminal", 6, 4, 2]] as const) {
    const check = await colors(component(source, select(name)).render(20), 20);
    check("####thequickbrownfox", h4);
    check("tailofthetext", h4);
    check("LongHeadingWithM", h3);
    check("anyWords", h3);
    check("Next", h2);
  }
});

it("leaves upstream ANSI diagrams to Pi and prevents input controls from becoming display roles", () => {
  const theme = select("tea-dark");
  const diagram = "`" + theme.fg("border", "┌──┐") + "`  \n`" + theme.fg("text", "│OK│") + "`";
  expect(renderAssistantMarkdown(diagram, 80, theme)).toBe(diagram);
  const [line] = component("**start**\u0001\u009b\u202eend", theme).render(40);
  expect(stripTerminalSequences(line!).trim()).toBe("startend");
});

it("preserves Pi 1.12.0 clickable file:// links, unresolvable link fallbacks, and live markdown.showLinkUrls", () => {
  const prevCapabilities = getCapabilities();
  setCapabilities({ ...prevCapabilities, hyperlinks: true });
  try {
    const theme = select("tea-dark");
    const cwd = session.sessionManager.getCwd();
    const sampleFile = join(cwd, "notes.ts");
    writeFileSync(sampleFile, "export const n = 1;\n", "utf8");
    const expectedFileUrl = pathToFileURL(sampleFile).href;
    const expectedOsc8Open = `\x1b]8;;${expectedFileUrl}\x1b\\`;

    expect(resolveAssistantLinkUrl("notes.ts", cwd)).toBe(expectedFileUrl);
    expect(resolveAssistantLinkUrl("notes.ts:12:4", cwd)).toBe(expectedFileUrl);
    expect(resolveAssistantLinkUrl("notes.ts#L1-L5", cwd)).toBe(expectedFileUrl);
    expect(resolveAssistantLinkUrl("missing.ts", cwd)).toBeUndefined();
    expect(resolveAssistantLinkUrl("https://example.org", cwd)).toBe("https://example.org");

    const source = "See [notes](notes.ts:1), [missing](missing.ts), and [site](https://example.org).";
    const resolveLink = (href: string) => resolveAssistantLinkUrl(href, cwd);

    // Default showLinkUrls=false: existing file link stays clickable file:// OSC 8; missing file falls back to plain text + target
    const nativeDefault = new Markdown(source, 1, 0, { ...getMarkdownTheme(), codeBlockIndent, resolveLink, showLinkUrls: false });
    const settledDefault = new Markdown(source, 1, 0, { ...getMarkdownTheme(), codeBlockIndent, resolveLink, showLinkUrls: false }, undefined, {
      transform: (text, width) => renderAssistantMarkdown(text, width, theme, { codeBlockIndent, cwd, showLinkUrls: false }),
    });
    const rowsDefault = settledDefault.render(100);
    expect(rowsDefault.map(stripTerminalSequences)).toEqual(nativeDefault.render(100).map(stripTerminalSequences));
    expect(rowsDefault[0]).toContain(expectedOsc8Open);
    expect(rowsDefault[0]).not.toContain("\x1b]8;;missing.ts");
    expect(stripTerminalSequences(rowsDefault[0]!)).toContain("missing (missing.ts)");
    expect(rowsDefault[0]).not.toContain("(notes.ts:1)");
    expect(rowsDefault[0]).not.toContain("(https://example.org)");

    // showLinkUrls=true: prints link targets alongside clickable links and matches live session transformer settings
    const nativeShowUrls = new Markdown(source, 1, 0, { ...getMarkdownTheme(), codeBlockIndent, resolveLink, showLinkUrls: true });
    const settledShowUrls = new Markdown(source, 1, 0, { ...getMarkdownTheme(), codeBlockIndent, resolveLink, showLinkUrls: true }, undefined, {
      transform: (text, width) => renderAssistantMarkdown(text, width, theme, { codeBlockIndent, cwd, showLinkUrls: true }),
    });
    const rowsShowUrls = settledShowUrls.render(120);
    expect(rowsShowUrls.map(stripTerminalSequences)).toEqual(nativeShowUrls.render(120).map(stripTerminalSequences));
    expect(rowsShowUrls[0]).toContain(expectedOsc8Open);
    expect(rowsShowUrls[0]).toContain("(notes.ts:1)");
    expect(rowsShowUrls[0]).toContain("(https://example.org)");

    // Live settings toggle on session.settingsManager flows directly into registered transformer without session restart
    session.settingsManager.setShowLinkUrls(true);
    try {
      const [transform] = session.extensionRunner.getMarkdownTransformers();
      const transformed = transform!(source, { messageType: "assistant", isStreaming: false, availableWidth: 120 });
      expect(transformed).toContain(expectedOsc8Open);
      expect(transformed).toContain("(notes.ts:1)");
      expect(transformed).toContain("(https://example.org)");
    } finally {
      session.settingsManager.setShowLinkUrls(false);
    }
  } finally {
    setCapabilities(prevCapabilities);
  }
});
