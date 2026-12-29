import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionRunner,
  ModelRuntime,
  parseSkillBlock,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { registerCompactToolsExtension } from "../../src/extensions/compact-tools-ext.js";
import { registerTeaBuiltinExtensions } from "../../src/extensions/index.js";
import { TeaPromptEditor } from "../../src/extensions/prompt-editor-ext.js";
import {
  attachSkillAutocompleteProvider,
  extractSkillBodyFromContent,
  extractSkillMentionNames,
} from "../../src/extensions/session/skill-invocation.js";
import { extractUserPromptDisplayText } from "../../src/core/tui/rewind/checkpoint-index.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

async function setup(sendNotice = false) {
  const dir = mkdtempSync(join(tmpdir(), "tea-conversation-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory();
  const sessionManager = SessionManager.inMemory(dir);
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => {
      registerCompactToolsExtension(pi);
      if (sendNotice) pi.on("before_agent_start", () => {
        pi.sendMessage({ customType: "notice", content: "Starting", display: true }, { triggerTurn: false });
      });
    }],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const model = modelRuntime.getModels()[0]!;
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, sessionManager, settingsManager, resourceLoader, modelRuntime, model, noTools: "all",
  });
  cleanup.push(() => session.dispose());
  const start = () => session.bindExtensions({ mode: "tui", uiContext: session.extensionRunner.createContext().ui });
  return { session, sessionManager, start, model };
}

function userRow(runner: ExtensionRunner, content: string | { type: string; text?: string }[], messageId?: string) {
  const text = typeof content === "string" ? content : content.map((part) => part.type === "text" ? part.text : "").join("");
  const transforms = runner.getMarkdownTransformers();
  return (availableWidth: number) => transforms.reduce((md, transform) =>
    transform(md, { messageType: "user", isStreaming: false, availableWidth, messageId }), text);
}

it.each([false, true])("keeps prompts and queued messages visible on redraw and reload (startup notice: %s)", async (notice) => {
  const { session, sessionManager, start, model } = await setup(notice);
  await session.modelRuntime.setRuntimeApiKey(model.provider, "offline");
  const prompt = "Continue";
  const followUp = `${prompt}\n\nInclude examples`;
  const live: ReturnType<typeof userRow>[] = [];
  const headers: Array<() => readonly string[]> = [];
  session.subscribe((event) => {
    if (event.type === "entry_appended" && event.entry.type === "custom" && event.entry.customType === "tea-turn-header") {
      const render = session.extensionRunner.getEntryRenderer("tea-turn-header")!;
      const component = render(event.entry, {} as never, theme as never)!;
      headers.push(() => component.render(80));
    }
    if (event.type !== "message_start" || event.message.role !== "user") return;
    live.push(userRow(session.extensionRunner, event.message.content));
  });
  let first = true;
  session.agent.streamFunction = () => {
    const message = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: "Done" }], stopReason: "stop",
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...message, content: [] } };
        if (first) {
          first = false;
          await session.steer(prompt);
          await session.followUp(followUp);
        }
        yield { type: "done", reason: "stop", message };
      },
      result: async () => message,
    } as never;
  };
  await start();
  const rebuild = () => sessionManager.buildContextEntries().flatMap((entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") return [];
    return [userRow(session.extensionRunner, entry.message.content, entry.id)];
  });
  await session.prompt(prompt);
  expect.soft(rebuild().map((render) => render(80))).toEqual(["", prompt, followUp]);
  await session.prompt(prompt);
  const entries = sessionManager.buildContextEntries();
  const ids = entries.filter((e) => e.type === "message" && e.message.role === "user").map((e) => e.id);
  expect(entries.filter((e) => e.type === "custom" && e.customType === "tea-turn-header")).toHaveLength(2);
  expect(entries.filter((e) => e.type === "custom_message" && e.customType === "notice")).toHaveLength(notice ? 2 : 0);
  expect.soft(headers.map((render) => render().at(-1)?.trimEnd())).toEqual([" ┃ Continue", " ┃ Continue"]);
  expect(ids).toHaveLength(4);
  const expected = ["", prompt, followUp, ""];
  for (const width of [80, 30, 80]) expect.soft(live.map((render) => render(width))).toEqual(expected);
  expect.soft(rebuild().map((render) => render(80))).toEqual(expected);
  const [transform] = session.extensionRunner.getMarkdownTransformers();
  expect(transform!("Checking", { messageType: "assistant-thinking", isStreaming: false, availableWidth: 80 })).toContain("Thought");
  let restored: typeof live = [];
  await session.reload({ beforeSessionStart: () => { restored = rebuild(); } });
  expect(restored.map((render) => render(40))).toEqual(expected);
  sessionManager.appendCompaction("Earlier turns", ids[3]!, 100);
  expect(rebuild().map((render) => render(40))).toEqual([prompt]);
});

it.each(["rpc", "json", "print"] as const)("does not pre-render assistant Markdown in %s mode even with a UI", async (mode) => {
  const { session } = await setup();
  await session.bindExtensions({ mode, uiContext: session.extensionRunner.createContext().ui });
  const [transform] = session.extensionRunner.getMarkdownTransformers();
  const text = "## Reply\n\n**Result**";
  expect(transform!(text, { messageType: "assistant", isStreaming: false, availableWidth: 40 })).toBe(text);
});

const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };

it("hides abandoned turn headers when editing an earlier user message in the tree", async () => {
  const { session, sessionManager, start } = await setup();
  const prompt = "Original";
  sessionManager.appendCustomEntry("tea-turn-header", { text: prompt });
  const id = sessionManager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
  await start();
  const runner = session.extensionRunner;
  const render = runner.getEntryRenderer("tea-turn-header")!;
  const headers = () => sessionManager.buildContextEntries().flatMap((entry) =>
    entry.type === "custom" ? render(entry, {} as never, theme as never)?.render(50) ?? [] : [],
  ).filter((line) => line.includes("┃")).map((line) => line.trimEnd());
  expect(headers()).toEqual([" ┃ Original"]);
  expect(await session.navigateTree(id)).toMatchObject({ editorText: prompt, cancelled: false });
  expect.soft(headers()).toEqual([]);
  await runner.emitBeforeAgentStart({ messageType: "user", prompt: "Edited" }, { cwd: sessionManager.getCwd() });
  expect(headers()).toEqual([" ┃ Edited"]);
  const user = { role: "user" as const, content: "Edited", timestamp: Date.now() };
  await runner.emit({ type: "message_start", message: user });
  const live = userRow(runner, "Already transformed Markdown");
  await runner.emitMessageEnd({ type: "message_end", message: user });
  sessionManager.appendMessage(user);
  expect.soft(headers()).toEqual([" ┃ Edited"]);
  expect.soft(live(50)).toBe("");
  expect(userRow(runner, "Already transformed Markdown", sessionManager.getLeafId()!)(50)).toBe("");
  const restored: Array<() => readonly string[]> = [];
  await session.reload({ beforeSessionStart: () => {
    const render = session.extensionRunner.getEntryRenderer("tea-turn-header")!;
    for (const entry of sessionManager.buildContextEntries()) {
      if (entry.type !== "custom") continue;
      const component = render(entry, {} as never, theme as never);
      if (component) restored.push(() => component.render(50));
    }
  } });
  expect(
    restored.flatMap((render) => render()).filter((line) => line.includes("┃")).map((line) => line.trimEnd()),
  ).toEqual([" ┃ Edited"]);
});

it("does not lose a second paragraph to an abandoned header across a custom turn", async () => {
  const { session, sessionManager, start } = await setup();
  const prompt = "Continue";
  sessionManager.appendCustomEntry("tea-turn-header", { text: prompt });
  const id = sessionManager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
  await start();
  expect(await session.navigateTree(id)).toMatchObject({ editorText: prompt, cancelled: false });
  sessionManager.appendCustomMessageEntry("independent", "Starting", true);
  const text = `${prompt}\n\nInclude examples`;
  const userId = sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  await session.reload();
  const runner = session.extensionRunner;
  const render = runner.getEntryRenderer("tea-turn-header")!;
  const headers = sessionManager.buildContextEntries().flatMap((entry) =>
    entry.type === "custom" ? render(entry, {} as never, theme as never)?.render(50) ?? [] : [],
  );
  expect.soft(headers).toEqual([]);
  expect(userRow(runner, text, userId)(50)).toBe(text);
});

function beginRead(runner: ExtensionRunner, id: string) {
  const renderer = runner.resolveToolRenderers("read", () => undefined)!;
  const args = { path: `${id}.ts` };
  const ctx = {
    toolCallId: id, args, state: {}, outputPad: 1, isPartial: true, expanded: false, isError: false,
    invalidate() { component = renderer.renderCall!(args, theme as never, ctx as never); },
  };
  let component = renderer.renderCall!(args, theme as never, ctx as never);
  return {
    finish(isError: boolean) {
      ctx.isPartial = false;
      ctx.isError = isError;
      component = renderer.renderCall!(args, theme as never, ctx as never);
      renderer.renderResult!({ content: [], details: undefined }, ctx, theme as never, ctx as never);
    },
    render: () => component.render(80).join("\n"),
  };
}

function toolRow(runner: ExtensionRunner, id: string, isError = false) {
  const row = beginRead(runner, id);
  row.finish(isError);
  return row.render;
}

it("keeps an intervening failure in order when multiple calls precede their results", async () => {
  const { session, start } = await setup();
  await start();
  const rows = ["a", "b", "c"].map((id) => beginRead(session.extensionRunner, id));
  rows.forEach((row, i) => row.finish(i === 1));
  expect(rows.map((row) => row.render()).filter(Boolean).join("\n").split("\n")).toEqual([
    expect.stringContaining("1 file (a.ts)"), expect.stringContaining("(b.ts) failed"), expect.stringContaining("1 file (c.ts)"),
  ]);
});

it("does not move reads across independently rendered tools in a batch, live or restored", async () => {
  const { session, sessionManager, start } = await setup();
  await start();
  const calls = ["read", "subagent", "read", "plan_submit", "read"].map((name, i) => ({
    type: "toolCall", name, id: String(i), arguments: { path: `${i}.ts` },
  }));
  const replay = () => {
    const runner = session.extensionRunner;
    const renderers = calls.map(({ name, id }) => {
      if (name === "read") return toolRow(runner, id);
      const base = { renderResult: () => ({ render: () => [name], invalidate() {} }) };
      expect(runner.resolveToolRenderers(name, () => base)).toBe(base);
      return () => name;
    });
    return () => renderers.map((render) => render());
  };
  const expected = [expect.stringContaining("(0.ts)"), "subagent", expect.stringContaining("(2.ts)"),
    "plan_submit", expect.stringContaining("(4.ts)")];
  expect.soft(replay()()).toEqual(expected);
  sessionManager.appendMessage({ role: "assistant", content: calls, stopReason: "toolUse" } as never);
  let restored: ReturnType<typeof replay>;
  await session.reload({ beforeSessionStart: () => { restored = replay(); } });
  expect(restored!()).toEqual(expected);
  expect(replay()()).toEqual(expected);
});

it("keeps compact tool groups in their turns during startup, reload and tree navigation", async () => {
  const { session, sessionManager, start } = await setup();
  function read(id: string, isError = false) {
    sessionManager.appendMessage({ role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", name: "read", id, arguments: { path: `${id}.ts` } },
    ] } as never);
    return sessionManager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: id, content: [], timestamp: Date.now(), isError });
  }
  sessionManager.appendMessage({ role: "user", content: "First", timestamp: Date.now() });
  read("a");
  const branch = read("b");
  sessionManager.appendMessage({ role: "user", content: "Second", timestamp: Date.now() });
  read("c", true);
  sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Trying again" }] } as never);
  read("d");
  sessionManager.appendMessage({ role: "assistant", content: [{ type: "thinking", thinking: "Check" }] } as never);
  read("e");
  const replay = () => ["a", "b", "c", "d", "e"].map((id) => toolRow(session.extensionRunner, id, id === "c"));
  const expected = ["", expect.stringContaining("2 files (a.ts, b.ts)"), expect.stringContaining("(c.ts) failed"),
    expect.stringContaining("1 file (d.ts)"), expect.stringContaining("1 file (e.ts)")];
  await start();
  expect.soft(replay().map((render) => render())).toEqual(expected);
  let restored: ReturnType<typeof replay> = [];
  await session.reload({ beforeSessionStart: () => { restored = replay(); } });
  expect.soft(restored.map((render) => render())).toEqual(expected);
  const oldLeafId = sessionManager.getLeafId();
  sessionManager.branch(branch);
  read("branch");
  await session.extensionRunner.emit({ type: "session_tree", newLeafId: sessionManager.getLeafId(), oldLeafId });
  const branchRows = ["a", "b", "branch"].map((id) => toolRow(session.extensionRunner, id));
  expect(branchRows.map((render) => render())).toEqual(["", "", expect.stringContaining("3 files (a.ts, b.ts, branch.ts)")]);
});

it("drops compacted calls when Pi recreates retained components without a session_compact event", async () => {
  const { session, sessionManager, start } = await setup();
  const entries = ["a", "b"].map((id) => sessionManager.appendMessage({
    role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read", id, arguments: { path: `${id}.ts` } }],
  } as never));
  await start();
  const runner = session.extensionRunner;
  toolRow(runner, "a");
  expect(toolRow(runner, "b")()).toContain("2 files (a.ts, b.ts)");
  sessionManager.appendCompaction("Summary", entries[1]!, 100);
  sessionManager.appendCustomEntry("after-compaction");
  const retained = toolRow(runner, "b");
  await Promise.resolve();
  expect(retained()).toContain("1 file (b.ts)");
});

it.each([
  ["text", false], ["thinking", false], ["text", true], ["thinking", true],
] as const)("groups adjacent reads consistently for %s (tool first: %s)", async (kind, toolFirst) => {
  const { session, sessionManager, start } = await setup();
  await start();
  const runner = session.extensionRunner;
  const calls = ["a", "b", "c"].map((id) => ({ type: "toolCall", name: "read", id, arguments: { path: `${id}.ts` } }));
  const narration = kind === "text" ? { type: kind, text: "Check" } : { type: kind, thinking: "Check" };
  const live = [];
  for (const call of calls) {
    const content = call.id !== "b" ? [call] : toolFirst ? [call, narration] : [narration, call];
    const message = { role: "assistant", content, stopReason: "toolUse" } as never;
    await runner.emit({ type: "message_start", message: { role: "assistant", content: [] } as never });
    let row;
    if (call.id === "b") {
      if (toolFirst) {
        const partial = { role: "assistant", content: [call] } as never;
        await runner.emit({ type: "message_update", message: partial, assistantMessageEvent: {
          type: "toolcall_start", contentIndex: 0, partial,
        } });
        row = beginRead(runner, call.id);
      }
      await runner.emit({ type: "message_update", message, assistantMessageEvent: {
        type: `${kind}_start`, contentIndex: toolFirst ? 1 : 0, partial: message,
      } });
    }
    row ??= beginRead(runner, call.id);
    live.push(row.render);
    await runner.emitMessageEnd({ type: "message_end", message });
    sessionManager.appendMessage(message);
    row.finish(false);
  }
  const expected = [expect.stringContaining("1 file (a.ts)"), "", expect.stringContaining("2 files (b.ts, c.ts)")];
  expect(live.map((render) => render())).toEqual(expected);
  await session.reload();
  const restored = calls.map((call) => toolRow(session.extensionRunner, call.id));
  expect(restored.map((render) => render())).toEqual(expected);
});

it("redisplays hidden calls when switching to verbose while another call is running", async () => {
  const { session, start } = await setup();
  await start();
  const runner = session.extensionRunner;
  const first = toolRow(runner, "first");
  const second = beginRead(runner, "second");
  await Promise.resolve();
  expect(first()).toBe("");
  await runner.getCommand("tools")!.handler("verbose", runner.createCommandContext());
  second.finish(false);
  expect(first()).toContain("first.ts");
  expect(second.render()).toContain("second.ts");
  await runner.getCommand("tools")!.handler("compact", runner.createCommandContext());
  expect(first()).toBe("");
  expect(second.render()).toContain("2 files (first.ts, second.ts)");
});

it("starts a new compact tool group for a queued user without a new agent_start", async () => {
  const { session, start } = await setup();
  await start();
  const runner = session.extensionRunner;
  const first = toolRow(runner, "first");
  await runner.emit({ type: "message_start", message: { role: "user", content: "Queued", timestamp: Date.now() } });
  const queued = toolRow(runner, "queued");
  expect(first()).toContain("1 file (first.ts)");
  expect(queued()).toContain("1 file (queued.ts)");
});

async function setupWithSkill(mode: "tui" | "print" = "tui") {
  const dir = mkdtempSync(join(tmpdir(), "tea-skill-conv-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const skillDir = join(dir, "skills", "debug");
  mkdirSync(skillDir, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  writeFileSync(skillPath, "---\nname: debug\ndescription: Systematic debugging\n---\n\nCheck assumptions first.\nVerify root cause.\n", "utf8");
  const tddDir = join(dir, "skills", "tdd");
  mkdirSync(tddDir, { recursive: true });
  const tddPath = join(tddDir, "SKILL.md");
  writeFileSync(tddPath, "---\nname: tdd\ndescription: Test-driven development\n---\n\nWrite failing test first.\n", "utf8");
  const settingsManager = SettingsManager.inMemory();
  const sessionManager = SessionManager.inMemory(dir);
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    additionalSkillPaths: [skillPath, tddPath],
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [(pi) => registerCompactToolsExtension(pi)],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const model = modelRuntime.getModels()[0]!;
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    sessionManager,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model,
    noTools: "all",
  });
  cleanup.push(() => session.dispose());
  await session.modelRuntime.setRuntimeApiKey(model.provider, "offline");
  session.agent.streamFunction = () => {
    const message = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: "Done" }],
      stopReason: "stop",
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...message, content: [] } };
        yield { type: "done", reason: "stop", message };
      },
      result: async () => message,
    } as never;
  };
  await session.bindExtensions({ mode, uiContext: session.extensionRunner.createContext().ui });
  return { session, sessionManager };
}

it("renders /skill: turns with unified borderless turn header and expandable skill bullet across reload", async () => {
  const { session, sessionManager } = await setupWithSkill("tui");
  await session.prompt("/skill:debug fix login");
  await session.prompt("/skill:debug");

  const entries = sessionManager.buildContextEntries();
  const userEntries = entries.filter((e) => e.type === "message" && e.message.role === "user");
  expect(userEntries).toHaveLength(2);
  // Pi never receives raw <skill ...> as a user message, so Pi's boxed SkillInvocationMessageComponent is never constructed
  for (const entry of userEntries) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const text = typeof entry.message.content === "string"
      ? entry.message.content
      : entry.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    expect(parseSkillBlock(text)).toBeNull();
    expect(userRow(session.extensionRunner, entry.message.content, entry.id)(80)).toBe("");
  }

  // LLM still receives full <skill ...> payload via hidden tea-skill-invocation custom_message
  const skillMessages = entries.filter((e) => e.type === "custom_message" && e.customType === "tea-skill-invocation");
  expect(skillMessages).toHaveLength(2);
  for (const msg of skillMessages) {
    if (msg.type !== "custom_message") continue;
    expect(msg.display).toBe(false);
    expect(String(msg.content)).toContain('<skill name="debug"');
    expect(String(msg.content)).toContain("Check assumptions first.");
  }

  // Entry renderer produces borderless > /skill:... + ● Skill (debug), expanding body on Ctrl+O, including after reload
  const renderHeaders = (expanded: boolean) => {
    const render = session.extensionRunner.getEntryRenderer("tea-turn-header")!;
    return sessionManager.buildContextEntries().flatMap((entry) =>
      entry.type === "custom" && entry.customType === "tea-turn-header"
        ? [render(entry, { expanded } as never, theme as never)!.render(80).join("\n")]
        : [],
    );
  };
  const collapsed = renderHeaders(false);
  expect(collapsed[0]).toContain(" ┃ /skill:debug fix login");
  expect(collapsed[0]).toContain("\n\n ● Skill (debug) (ctrl+o to expand)");
  expect(collapsed[1]).toContain(" ┃ /skill:debug");
  expect(collapsed[1]).toContain("\n\n ● Skill (debug) (ctrl+o to expand)");

  const expanded = renderHeaders(true);
  expect(expanded[0]).toContain("\n\n ╭─ skill · debug");
  expect(expanded[0]).toContain("Check assumptions first.");
  expect(expanded[1]).toContain("\n\n ╭─ skill · debug");
  expect(expanded[1]).toContain("Verify root cause.");

  await session.reload();
  expect(renderHeaders(false)[0]).toContain(" ● Skill (debug)");
  expect(renderHeaders(true)[0]).toContain("Check assumptions first.");
});

it("renders queued streaming /skill: invocations without Pi skill boxes and leaves non-TUI untouched", async () => {
  const { session } = await setupWithSkill("tui");
  const sendSpy = vi.spyOn(session, "sendCustomMessage");
  const res = await session.extensionRunner.emitInput("/skill:debug steer check", undefined, "interactive", "steer");
  expect(res).toEqual({ action: "handled" });
  expect(sendSpy).toHaveBeenCalledTimes(1);

  const [queuedMsg, queuedOpts] = sendSpy.mock.calls[0]!;
  expect(queuedMsg.customType).toBe("tea-skill-invocation");
  expect(queuedMsg.display).toBe(true);
  expect(queuedMsg.details).toMatchObject({ name: "debug", displayText: "/skill:debug steer check" });
  expect(String(queuedMsg.content)).toContain('<skill name="debug"');
  expect(String(queuedMsg.content)).toContain("Check assumptions first.");
  expect(String(queuedMsg.content)).toContain("steer check");
  expect(queuedOpts).toMatchObject({ triggerTurn: true, deliverAs: "steer" });

  const renderMsg = session.extensionRunner.getMessageRenderer("tea-skill-invocation")!;
  expect(renderMsg).toBeDefined();
  const realCustomMessage = {
    role: "custom" as const,
    customType: queuedMsg.customType,
    content: queuedMsg.content,
    display: queuedMsg.display,
    details: queuedMsg.details,
    timestamp: Date.now(),
  };
  const collapsedComp = renderMsg(realCustomMessage, { expanded: false } as never, theme as never)!;
  const collapsedFirst = collapsedComp.render(80);
  expect(collapsedComp.render(80)).toBe(collapsedFirst); // cached reference at unchanged width
  const collapsedNarrow = collapsedComp.render(40);
  expect(collapsedNarrow).not.toBe(collapsedFirst);
  collapsedComp.invalidate();
  expect(collapsedComp.render(40)).not.toBe(collapsedNarrow);
  const collapsed = collapsedFirst.join("\n");
  expect(collapsed).toContain(" ┃ /skill:debug steer check");
  expect(collapsed).toContain("\n\n ● Skill (debug) (ctrl+o to expand)");
  const expanded = renderMsg(realCustomMessage, { expanded: true } as never, theme as never)!.render(80).join("\n");
  expect(expanded).toContain("Check assumptions first.");

  // Non-TUI print mode leaves native Pi /skill: expansion intact
  const nonTui = await setupWithSkill("print");
  await nonTui.session.prompt("/skill:debug print check");
  const printUsers = nonTui.sessionManager
    .buildContextEntries()
    .filter((e) => e.type === "message" && e.message.role === "user");
  expect(printUsers).toHaveLength(1);
  const firstUser = printUsers[0]!;
  if (firstUser.type === "message" && firstUser.message.role === "user") {
    const text = typeof firstUser.message.content === "string"
      ? firstUser.message.content
      : firstUser.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    expect(parseSkillBlock(text)?.name).toBe("debug");
  }
});

it("blocks Turn-1 /skill:<disabled> in interactive TUI mode before TUI /skill: rewriting via registerTeaBuiltinExtensions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tea-skill-order-"));
  const teaHome = mkdtempSync(join(tmpdir(), "tea-skill-order-home-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanup.push(() => rmSync(teaHome, { recursive: true, force: true }));

  const skillDir = join(dir, "skills", "blocked-skill");
  mkdirSync(skillDir, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  writeFileSync(
    skillPath,
    "---\nname: blocked-skill\ndescription: Must stay disabled on Turn 1\n---\n\nSecret body.\n",
    "utf8",
  );
  writeFileSync(
    join(teaHome, "tea.config.json"),
    JSON.stringify({
      bundledExtensions: {
        plan: false,
        goal: false,
        teaConfig: false,
        teaStack: false,
        teaMcp: false,
        teaGuard: false,
        teaMemory: false,
        teaWorkflow: false,
      },
      mounts: {
        skillTiers: [{ match: { nameGlob: "blocked-*" }, tier: "disabled" }],
      },
    }),
    "utf8",
  );

  const env = { ...process.env, TEA_HOME: teaHome };
  const settingsManager = SettingsManager.inMemory();
  const sessionManager = SessionManager.inMemory(dir);
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: teaHome,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    additionalSkillPaths: [skillPath],
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [(pi) => registerTeaBuiltinExtensions(pi, env)],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(teaHome, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const model = modelRuntime.getModels()[0]!;
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: teaHome,
    sessionManager,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model,
    noTools: "all",
  });
  cleanup.push(() => session.dispose());
  await session.modelRuntime.setRuntimeApiKey(model.provider, "offline");
  let llmCalls = 0;
  session.agent.streamFunction = () => {
    llmCalls += 1;
    throw new Error("LLM must not be called for disabled Turn-1 skill");
  };
  await session.bindExtensions({ mode: "tui", uiContext: session.extensionRunner.createContext().ui });

  // Direct input emission must short-circuit as handled (not transformed into plain text)
  const inputRes = await session.extensionRunner.emitInput("/skill:blocked-skill secret arg", undefined, "interactive");
  expect(inputRes).toEqual({ action: "handled" });

  // Full Turn-1 session.prompt must neither call the LLM nor persist tea-skill-invocation / user turn
  await session.prompt("/skill:blocked-skill secret arg");
  // Mid-message, colon/underscore-named, and chained disabled mentions must also be blocked on Turn 1
  const midBlocked = await session.extensionRunner.emitInput("please run /skill:blocked-skill after checking", undefined, "interactive");
  expect(midBlocked).toEqual({ action: "handled" });
  const colonBlocked = await session.extensionRunner.emitInput("/skill:blocked-skill:sub arg", undefined, "interactive");
  expect(colonBlocked).toEqual({ action: "handled" });
  await session.prompt("please run /skill:blocked-skill after checking");
  expect(llmCalls).toBe(0);
  const entries = sessionManager.buildContextEntries();
  expect(entries.filter((e) => e.type === "message" && e.message.role === "user")).toHaveLength(0);
  expect(entries.filter((e) => e.type === "custom_message" && e.customType === "tea-skill-invocation")).toHaveLength(0);
});

it("supports multiple skills and arbitrary-position /skill: mentions across TUI, streaming, non-TUI, reload, and autocomplete while ignoring code/URLs", async () => {
  // 1. Extraction ignores code fences, inline backticks, URLs (including ?/#), and file paths while supporting CJK, prose colons, triple-backtick inline spans, & dedup
  expect(
    extractSkillMentionNames(
      [
        "请用/skill:debug和/skill:tdd修一下，重复 /skill:debug。",
        "```code``` /skill:debug: fix this",
        "忽略 `/skill:inline`、https://example.com/skill:url、https://a.dev?next=/skill:q、https://a.dev/#/skill:frag、foo/skill:rel、/skill:dir/file.ts",
        "```sh",
        "/skill:fenced",
        "```",
      ].join("\n"),
    ),
  ).toEqual(["debug", "tdd"]);

  // Inner </skill> examples inside a skill body must not truncate expanded body or non-TUI rewind display
  const nestedSkillXml = [
    '<skill name="debug" location="/tmp/debug/SKILL.md">',
    "Example:\n<skill name=\"ex\" location=\"x\">\nhi\n</skill>\n\nReal instructions here.",
    "</skill>",
    "",
    "fix auth with /skill:debug",
  ].join("\n");
  expect(extractSkillBodyFromContent(nestedSkillXml)).toContain("Real instructions here.");
  expect(extractUserPromptDisplayText(nestedSkillXml)).toBe("fix auth with /skill:debug");

  // 2. Interactive TUI idle turns: leading multi-skill + mid-message multi-skill
  const { session, sessionManager } = await setupWithSkill("tui");
  await session.prompt("/skill:debug /skill:tdd fix login");
  await session.prompt("帮我用 /skill:tdd 和 /skill:debug 修复缓存问题");
  await session.prompt("只是讨论 `/skill:debug` 和 https://a.dev/skill:tdd");

  const entries = sessionManager.buildContextEntries();
  const skillMessages = entries.filter((e) => e.type === "custom_message" && e.customType === "tea-skill-invocation");
  expect(skillMessages).toHaveLength(2);
  expect(String((skillMessages[0] as { content?: unknown }).content)).toContain('<skill name="debug"');
  expect(String((skillMessages[0] as { content?: unknown }).content)).toContain('<skill name="tdd"');
  expect(String((skillMessages[1] as { content?: unknown }).content)).toContain('<skill name="tdd"');
  expect(String((skillMessages[1] as { content?: unknown }).content)).toContain('<skill name="debug"');

  const renderHeaders = (expanded: boolean) => {
    const render = session.extensionRunner.getEntryRenderer("tea-turn-header")!;
    return sessionManager.buildContextEntries().flatMap((entry) =>
      entry.type === "custom" && entry.customType === "tea-turn-header"
        ? [render(entry, { expanded } as never, theme as never)!.render(100).join("\n")]
        : [],
    );
  };
  const collapsed = renderHeaders(false);
  expect(collapsed[0]).toContain(" ┃ /skill:debug /skill:tdd fix login");
  expect(collapsed[0]).toContain(" ● Skills (debug, tdd) (ctrl+o to expand)");
  expect(collapsed[1]).toContain(" ┃ 帮我用 /skill:tdd 和 /skill:debug 修复缓存问题");
  expect(collapsed[1]).toContain(" ● Skills (tdd, debug) (ctrl+o to expand)");
  expect(collapsed[2]).not.toContain(" ● Skill");

  const expanded = renderHeaders(true);
  expect(expanded[0]).toContain("Check assumptions first.");
  expect(expanded[0]).toContain("Write failing test first.");

  await session.reload();
  expect(renderHeaders(false)[1]).toContain(" ● Skills (tdd, debug)");
  expect(renderHeaders(true)[1]).toContain("Write failing test first.");
  expect(renderHeaders(true)[1]).toContain("Check assumptions first.");

  // 3. Streaming queued multi-skill message renders Skills (debug, tdd) and expands both bodies
  const sendSpy = vi.spyOn(session, "sendCustomMessage");
  const queuedRes = await session.extensionRunner.emitInput("用 /skill:debug 和 /skill:tdd 检查", undefined, "interactive", "steer");
  expect(queuedRes).toEqual({ action: "handled" });
  const [queuedMsg] = sendSpy.mock.calls[0]!;
  const renderMsg = session.extensionRunner.getMessageRenderer("tea-skill-invocation")!;
  const customMsg = { role: "custom" as const, customType: queuedMsg.customType, content: queuedMsg.content, display: true, details: queuedMsg.details, timestamp: Date.now() };
  expect(renderMsg(customMsg, { expanded: false } as never, theme as never)!.render(100).join("\n")).toContain(" ● Skills (debug, tdd)");
  const expandedQueued = renderMsg(customMsg, { expanded: true } as never, theme as never)!.render(100).join("\n");
  expect(expandedQueued).toContain("Check assumptions first.");
  expect(expandedQueued).toContain("Write failing test first.");

  // 4. Non-TUI print mode expands multi-skill, mid-message, and non-space-delimited leading skills cleanly
  const nonTui = await setupWithSkill("print");
  await nonTui.session.prompt("fix auth with /skill:debug and /skill:tdd");
  await nonTui.session.prompt("  /skill:debug\nmultiline fix");
  const printUsers = nonTui.sessionManager
    .buildContextEntries()
    .filter((e) => e.type === "message" && e.message.role === "user");
  expect(printUsers).toHaveLength(2);
  const extractUserText = (entry: (typeof printUsers)[number]): string => {
    if (entry.type !== "message" || entry.message.role !== "user") return "";
    return typeof entry.message.content === "string"
      ? entry.message.content
      : entry.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  };
  const printText = extractUserText(printUsers[0]!);
  expect(printText).toContain('<skill name="debug"');
  expect(printText).toContain('<skill name="tdd"');
  expect(printText).toContain("fix auth with /skill:debug and /skill:tdd");
  const printText2 = extractUserText(printUsers[1]!);
  expect(printText2).toContain('<skill name="debug"');
  expect(printText2).toContain("multiline fix");

  // 5. Real TeaPromptEditor auto-triggers mid-message /skill: autocomplete while typing AND supports multiline Tab completion
  let wrappedProvider: {
    getSuggestions: (lines: string[], row: number, col: number, opts: unknown) => Promise<{ prefix: string; items: Array<{ value: string; label: string }> } | null>;
    applyCompletion: (lines: string[], row: number, col: number, item: { value: string; label: string }, prefix: string) => { lines: string[]; cursorLine: number; cursorCol: number };
    shouldTriggerFileCompletion?: (lines: string[], row: number, col: number) => boolean;
  } | undefined;
  const fakePi = {
    getCommands: () => [
      { source: "skill", name: "skill:debug", description: "Systematic debugging" },
      { source: "skill", name: "skill:tdd", description: "Test-driven development" },
    ],
  } as never;
  const fakeCtx = {
    mode: "tui",
    hasUI: true,
    ui: {
      addAutocompleteProvider: (factory: (base: unknown) => typeof wrappedProvider) => {
        wrappedProvider = factory({
          triggerCharacters: ["/"],
          getSuggestions: async () => null,
          applyCompletion: (lines: string[], row: number, col: number) => ({ lines, cursorLine: row, cursorCol: col }),
          shouldTriggerFileCompletion: () => false,
        });
      },
    },
  } as never;
  expect(attachSkillAutocompleteProvider(fakePi, fakeCtx)).toBe(true);
  const editor = new TeaPromptEditor(
    { requestRender() {} } as never,
    { borderColor: (s: string) => s, selectList: { selectedPrefix: (s: string) => s, selectedText: (s: string) => s, description: (s: string) => s, scrollInfo: (s: string) => s, noMatch: (s: string) => s } } as never,
    { matches: (_d: string, _a: string) => false } as never,
    () => undefined,
  );
  editor.setAutocompleteProvider(wrappedProvider as never);
  const waitForAutocomplete = async (timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (editor.isShowingAutocomplete()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("Timed out waiting for autocomplete to open.");
  };
  // Triggers mid-message as soon as "/sk", "/skill", or "/skills" is typed (even before typing ":")
  for (const ch of "请用 /skills") editor.handleInput(ch);
  await waitForAutocomplete();
  expect(editor.isShowingAutocomplete()).toBe(true);
  const skillsSug = await wrappedProvider!.getSuggestions(["请用 /skills 帮我看看"], 0, 10, {});
  expect(skillsSug?.items.map((i) => i.value)).toEqual(["/skill:debug", "/skill:tdd"]);
  const appliedMid = wrappedProvider!.applyCompletion(["请用 /skills 帮我看看"], 0, 10, skillsSug!.items[0]!, skillsSug!.prefix);
  expect(appliedMid.lines[0]).toBe("请用 /skill:debug 帮我看看");

  // Also works right after Chinese text without space, and with Kitty CSI-u ":" (\x1b[58;2u), while never matching paths like /src
  editor.setText("");
  for (const ch of ["请", "用", "/", "s", "k", "i", "l", "l", "\x1b[58;2u", "d"]) editor.handleInput(ch);
  await waitForAutocomplete();
  expect(editor.isShowingAutocomplete()).toBe(true);
  expect(await wrappedProvider!.getSuggestions(["查看 /src/app.ts"], 0, 7, {})).toBeNull();

  // Leading "/skills" also resolves skills when base provider returns no slash matches
  const leadingSkillsSug = await wrappedProvider!.getSuggestions(["/skills"], 0, 7, {});
  expect(leadingSkillsSug?.items.map((i) => i.value)).toEqual(["/skill:debug", "/skill:tdd"]);

  // Multiline cursorLine > 0 Tab completion triggers via shouldTriggerFileCompletion override
  expect(wrappedProvider!.shouldTriggerFileCompletion!(["第一行", "/skills"], 1, 7)).toBe(true);
  const multiSug = await wrappedProvider!.getSuggestions(["第一行", "/skills:td"], 1, 10, {});
  expect(multiSug?.items.map((i) => i.value)).toEqual(["/skill:tdd"]);
  const applied = wrappedProvider!.applyCompletion(["第一行", "/skills:td"], 1, 10, multiSug!.items[0]!, multiSug!.prefix);
  expect(applied.lines[1]).toBe("/skill:tdd ");
});

it("unifies MCP and codemode tools into compact bullet timeline even when base defines renderResult", async () => {
  const { session, start } = await setup();
  await start();
  const runner = session.extensionRunner;
  const baseWithResult = {
    renderCall: () => ({ render: () => ["BASE_CALL"], invalidate() {} }),
    renderResult: () => ({ render: () => ["BASE_RESULT"], invalidate() {} }),
  };

  for (const [toolName, args, expectedAction, expectedDetail] of [
    ["mcp__github__list_issues", { repo: "futuretea/tea" }, "Ran github/list_issues", "(futuretea/tea)"],
    ["codemode", { code: "// comment\nconst x = await tools.read();" }, "Ran codemode", "(const x = await tools.read();)"],
  ] as const) {
    await runner.emit({ type: "agent_start" });
    const renderer = runner.resolveToolRenderers(toolName, () => baseWithResult)!;
    expect(renderer.renderShell).toBe("self");
    const ctx = {
      toolCallId: `id-${toolName}`,
      args,
      state: {},
      outputPad: 1,
      isPartial: false,
      expanded: false,
      isError: false,
    };
    const callLines = renderer.renderCall!(args, theme as never, ctx as never).render(80).join("\n");
    const resultLines = renderer.renderResult!({ content: [], details: undefined }, ctx, theme as never, ctx as never).render(80);
    expect(callLines).toContain(`● ${expectedAction} ${expectedDetail}`);
    expect(resultLines).toEqual([]);

    // Ctrl+O expand renders Tea's tech-blog code-block card for both call and result
    const expandedCtx = { ...ctx, expanded: true };
    const expandedCall = renderer
      .renderCall!(args, theme as never, expandedCtx as never)
      .render(80)
      .join("\n");
    const expandedResult = renderer
      .renderResult!({ content: [{ type: "text", text: '{"ok":true}' }], details: undefined }, expandedCtx, theme as never, expandedCtx as never)
      .render(80)
      .join("\n");
    expect(expandedCall).toContain("╭─ ");
    expect(expandedCall).toContain("[copy]");
    expect(expandedResult).toContain("├─ result · 1 line");
    expect(expandedResult).toContain('{"ok":true}');
    expect(expandedResult).toContain("╰─");
  }

  // Codemode compact bullet live-updates with nested call summaries when details.calls is present
  await runner.emit({ type: "agent_start" });
  const cmRenderer = runner.resolveToolRenderers("codemode", () => baseWithResult)!;
  const cmCtx = {
    toolCallId: "id-codemode-nested",
    args: { code: "const a = await tools.read(); await tools.bash();" },
    state: {},
    outputPad: 1,
    isPartial: true,
    expanded: false,
    isError: false,
  };
  cmRenderer.renderCall!(cmCtx.args, theme as never, cmCtx as never).render(100);
  cmRenderer.renderResult!(
    {
      content: [],
      details: {
        calls: [
          { name: "read", status: "ok" },
          { name: "bash", status: "running" },
        ],
      },
    },
    { isPartial: true, expanded: false },
    theme as never,
    cmCtx as never,
  );
  const runningLine = cmRenderer.renderCall!(cmCtx.args, theme as never, cmCtx as never).render(100).join("\n");
  expect(runningLine).toContain("Running codemode (1/2: bash…)");

  const doneCtx = { ...cmCtx, isPartial: false };
  cmRenderer.renderResult!(
    {
      content: [{ type: "text", text: "Script completed\nWall time 0.5 seconds\nOutput:\n" }, { type: "text", text: "ok" }],
      details: {
        calls: [
          { name: "read", status: "ok" },
          { name: "read", status: "ok" },
          { name: "bash", status: "error" },
        ],
      },
    },
    { isPartial: false, expanded: false },
    theme as never,
    doneCtx as never,
  );
  const settledLine = cmRenderer.renderCall!(doneCtx.args, theme as never, doneCtx as never).render(100).join("\n");
  expect(settledLine).toContain("Ran codemode (3 calls: read ×2, bash, 1 err)");

  // Interactive & orchestrating Tea tools declare exposure: "model-only" so codemode scripts never invoke them
  const dir = mkdtempSync(join(tmpdir(), "tea-model-only-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"] });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => registerTeaBuiltinExtensions(pi, { ...process.env, TEA_HOME: dir })],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const { session: fullSession } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    sessionManager: SessionManager.inMemory(dir),
    settingsManager,
    resourceLoader,
    modelRuntime,
    model: modelRuntime.getModels()[0]!,
  });
  cleanup.push(() => fullSession.dispose());
  const toolsByName = new Map(fullSession.getAllTools().map((t) => [t.name, t]));
  const callableSet = new Set(fullSession.getCallableToolNames());
  for (const name of [
    "ask_user",
    "html_view",
    "plan_submit",
    "background_task",
    "subagent",
    "parallel_readonly_subagents",
    "workflow_draft",
    "workflow_step",
    "advisor",
    "todo_write",
  ]) {
    expect(toolsByName.get(name)?.exposure).toBe("model-only");
    expect(callableSet.has(name)).toBe(false);
  }
});
