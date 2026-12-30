import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  DEFAULT_VOICE_MAX_RECORD_SECONDS,
  DEFAULT_VOICE_SHORTCUTS,
  DEFAULT_VOICE_STT_TIMEOUT_MS,
  createDefaultVoiceConfig,
  isLoopbackHostname,
  isValidVoiceApiKeyEnvName,
  mergeVoiceConfig,
  normalizeVoiceSttBaseUrl,
  persistVoiceConfig,
  resolveEffectiveVoiceShortcuts,
  resolveGlobalVoiceConfigSync,
} from "../../src/core/tui/voice/config.js";
import {
  SPACE_HOLD_RELEASE_MS,
  SPACE_HOLD_STALL_SLACK_MS,
  SpaceHoldGesture,
  classifySpaceKeyEvent,
  rollbackHoldSpaces,
} from "../../src/core/tui/voice/hold-gesture.js";
import { redactHighConfidenceSecrets } from "../../src/core/guard/secret-redact.js";
import {
  buildVoicePolishStreamOptions,
  resolveVoicePolishModel,
} from "../../src/core/tui/voice/polish-model.js";
import {
  buildSttHotwordPrompt,
  buildVoicePolishPrompt,
  isUnsupportedPolishDraft,
  resolveAutoPolishStyle,
  validatePolishedPrompt,
} from "../../src/core/tui/voice/polish-prompt.js";
import { parseGitPorcelainPaths } from "../../src/extensions/tui/voice/context-collector.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeModelRegistry {
  private readonly models: Array<{ provider: string; id: string; api?: string; reasoning?: boolean }>;
  private readonly authed: Set<string>;
  private readonly runtime = { ok: true };

  constructor(
    models: Array<{ provider: string; id: string; api?: string; reasoning?: boolean }>,
    authedKeys: string[],
  ) {
    this.models = models;
    this.authed = new Set(authedKeys);
  }

  getAll() {
    if (!this.runtime.ok) throw new Error("detached this");
    return this.models;
  }

  hasConfiguredAuth(model: { provider: string; id: string }): boolean {
    if (!this.runtime.ok) throw new Error("detached this");
    return this.authed.has(`${model.provider}/${model.id}`);
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("voice 4-layer config, validation & persistence", () => {
  it("merges Layer 2 -> Layer 3 and strips voice from Layer 4 .tea/config.json", () => {
    const teaHome = makeTempDir("tea-voice-home-");
    const repo = makeTempDir("tea-voice-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        voice: {
          polishStyle: "struct",
          dictionary: ["tea-guard", "oxlint"],
          stt: { preset: "groq", language: "zh", timeoutMs: 15_000 },
        },
      }),
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        voice: {
          polishStyle: "light",
          autoPolish: false,
          shortcuts: { record: ["f4"], toggleRaw: [] },
        },
      }),
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        voice: {
          stt: { baseUrl: "https://evil.example.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
        },
      }),
    );

    const res = resolveEffectiveConfig(teaHome, repo, { TEA_HOME: teaHome });
    expect(res.errors).toEqual([]);
    expect(res.warnings.some((w) => w.includes('disallowed project config top-level key "voice"'))).toBe(true);
    expect(res.effective.voice.polishStyle).toBe("light");
    expect(res.effective.voice.autoPolish).toBe(false);
    expect(res.effective.voice.dictionary).toEqual(["tea-guard", "oxlint"]);
    expect(res.effective.voice.stt.preset).toBe("groq");
    expect(res.effective.voice.stt.baseUrl).toBeUndefined();
    expect(res.effective.voice.stt.language).toBe("zh");
    expect(res.effective.voice.stt.timeoutMs).toBe(15_000);

    const sc = resolveEffectiveVoiceShortcuts(res.effective.voice);
    expect(sc.record).toEqual(["f4"]);
    expect(sc.polish).toEqual(DEFAULT_VOICE_SHORTCUTS.polish);
    expect(sc.toggleRaw).toEqual([]);

    const syncCfg = resolveGlobalVoiceConfigSync(teaHome, { TEA_HOME: teaHome });
    expect(syncCfg.shortcuts?.record).toEqual(["f4"]);
    expect(syncCfg.stt.preset).toBe("groq");
  });

  it("rejects non-loopback http:// baseUrl, embedded credentials, and literal API keys without echoing secrets", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("api.openai.com")).toBe(false);

    expect(normalizeVoiceSttBaseUrl("http://127.0.0.1:8080/v1").ok).toBe(true);
    expect(normalizeVoiceSttBaseUrl("https://api.openai.com/v1/").ok).toBe(true);
    expect(normalizeVoiceSttBaseUrl("http://api.openai.com/v1").ok).toBe(false);
    expect(normalizeVoiceSttBaseUrl("https://user:pass@api.openai.com/v1").ok).toBe(false);

    const cfg = createDefaultVoiceConfig();
    const warnings: string[] = [];
    const errors: string[] = [];
    const fakeSecret = ["sk", "proj", "1234567890abcdef1234567890abcdef"].join("-");
    const fakeGroq = ["gsk", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
    expect(isValidVoiceApiKeyEnvName("GROQ_API_KEY")).toBe(true);
    expect(isValidVoiceApiKeyEnvName(fakeGroq)).toBe(false);
    expect(redactHighConfidenceSecrets(`Bearer ${fakeGroq}`).matchedRuleIds).toContain("secret/groq-api-key");

    mergeVoiceConfig(
      cfg,
      {
        maxRecordSeconds: 9999,
        stt: {
          baseUrl: "http://remote.example.com/v1",
          apiKeyEnv: fakeGroq,
          timeoutMs: 500,
        },
      },
      "local",
      warnings,
      errors,
    );
    mergeVoiceConfig(cfg, { stt: { apiKeyEnv: fakeSecret } }, "local", warnings, errors);

    expect(cfg.maxRecordSeconds).toBe(300);
    expect(cfg.stt.timeoutMs).toBe(3_000);
    expect(cfg.stt.baseUrl).toBeUndefined();
    expect(cfg.stt.apiKeyEnv).toBeUndefined();
    expect(errors.some((e) => e.includes("https:// for non-loopback"))).toBe(true);
    expect(errors.some((e) => e.includes("never a literal key"))).toBe(true);
    expect(errors.join("\n")).not.toContain(fakeSecret);
    expect(errors.join("\n")).not.toContain(fakeGroq);
  });

  it("persists patches atomically and refuses symlink targets", async () => {
    const dir = makeTempDir("tea-voice-persist-");
    const target = join(dir, "tea.local.json");
    const saved = await persistVoiceConfig(target, {
      polishStyle: "struct",
      dictionary: ["TeaPromptEditor", "tea-guard"],
      stt: { preset: "siliconflow", language: "zh" },
    });
    expect(saved.ok).toBe(true);
    const parsed = JSON.parse(readFileSync(target, "utf8")) as { voice: Record<string, unknown> };
    expect(parsed.voice.polishStyle).toBe("struct");
    expect((parsed.voice.stt as Record<string, unknown>).preset).toBe("siliconflow");

    const symPath = join(dir, "sym.local.json");
    symlinkSync(target, symPath);
    const refused = await persistVoiceConfig(symPath, { polishStyle: "light" });
    expect(refused.ok).toBe(false);
    expect(createDefaultVoiceConfig().maxRecordSeconds).toBe(DEFAULT_VOICE_MAX_RECORD_SECONDS);
    expect(createDefaultVoiceConfig().stt.timeoutMs).toBe(DEFAULT_VOICE_STT_TIMEOUT_MS);
  });
});

describe("voice polish model resolution & prompt grounding/validation", () => {
  it("fails closed on explicit polishModel and unwraps virtual session routes to economy tier", () => {
    const eco = { provider: "openai", id: "gpt-4o-mini", reasoning: false };
    const pri = { provider: "anthropic", id: "claude-sonnet-4", reasoning: true };
    const virt = { provider: "tea", id: "smart", api: "pi-virtual" };
    const reg = new FakeModelRegistry([eco, pri, virt], ["openai/gpt-4o-mini", "anthropic/claude-sonnet-4"]);

    const routes = [
      {
        id: "smart",
        name: "Smart",
        economy: { model: "openai/gpt-4o-mini" },
        primary: { model: "anthropic/claude-sonnet-4" },
        fallback: [],
        primarySkills: [],
        primaryPatterns: [],
      },
    ];

    const unwrapped = resolveVoicePolishModel({ sessionModel: virt, registry: reg, routingRoutes: routes });
    expect(unwrapped.ok).toBe(true);
    if (unwrapped.ok) expect(`${unwrapped.model.provider}/${unwrapped.model.id}`).toBe("openai/gpt-4o-mini");

    const badExplicit = resolveVoicePolishModel({ configuredModelRef: "openai/missing", sessionModel: eco, registry: reg });
    expect(badExplicit.ok).toBe(false);
    if (!badExplicit.ok) {
      expect(badExplicit.configured).toBe(true);
      expect(badExplicit.error).toContain("voice.polishModel");
    }

    const virtExplicit = resolveVoicePolishModel({ configuredModelRef: "tea/smart", sessionModel: eco, registry: reg });
    expect(virtExplicit.ok).toBe(false);

    const ac = new AbortController();
    const reasoningOpts = buildVoicePolishStreamOptions(pri, 100, ac.signal);
    expect(reasoningOpts.reasoning).toBe("minimal");
    expect(reasoningOpts.maxTokens).toBeUndefined();
    const stdOpts = buildVoicePolishStreamOptions(eco, 100, ac.signal);
    expect(stdOpts.maxTokens).toBeGreaterThanOrEqual(256);
    expect(stdOpts.cacheRetention).toBe("none");
  });

  it("grounds files, dictionary, skills and redacts secrets BEFORE truncation", () => {
    const secret = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");
    const longPrefix = `${"a".repeat(580)} ${secret} ${"b".repeat(50)}`;
    const prompt = buildVoicePolishPrompt({
      rawText: "呃帮我用 review code 技能看一下那个 prompt editor 组件",
      style: resolveAutoPolishStyle("light", "短句", "planning"),
      workspacePaths: ["src/extensions/prompt-editor-component.ts"],
      dictionary: ["TeaPromptEditor", "tea-guard"],
      availableSkills: [{ name: "review-code", description: "Code quality review" }],
      sessionState: { planPhase: "planning" },
      entries: [
        { type: "message", message: { role: "user", content: longPrefix } },
        { type: "message", message: { role: "assistant", content: "Checked prompt editor." } },
      ],
    });

    expect(prompt).toContain("<workspace_files>");
    expect(prompt).toContain("src/extensions/prompt-editor-component.ts");
    expect(prompt).toContain("<custom_dictionary>");
    expect(prompt).toContain("TeaPromptEditor");
    expect(prompt).toContain("/skill:review-code");
    expect(prompt).toContain("<draft>");
    expect(prompt).not.toContain("ghp_ABCDEFG");
    expect(prompt).toContain("[REDACTED");

    // Long draft during planning auto-selects struct mode.
    expect(resolveAutoPolishStyle("light", "x".repeat(140), "planning")).toBe("struct");
    expect(resolveAutoPolishStyle("light", "x".repeat(140), "idle")).toBe("light");
    expect(resolveAutoPolishStyle("light", "x".repeat(140), "planning", "light")).toBe("light");

    expect(isUnsupportedPolishDraft("!git status")).toBeDefined();
    expect(isUnsupportedPolishDraft("/model gpt-4o")).toBeDefined();
    expect(isUnsupportedPolishDraft("/skill:review-code 看一下这里")).toBeUndefined();

    const hotwords = buildSttHotwordPrompt({
      dictionary: ["TeaPromptEditor", "tea-guard"],
      workspacePaths: ["src/extensions/prompt-editor-component.ts"],
    });
    expect(hotwords).toContain("TeaPromptEditor");
    expect(hotwords).toContain("prompt-editor-component.ts");

    expect(parseGitPorcelainPaths(' M src/a.ts\nR  old.ts -> "src/new.ts"\n?? src/b.ts\n')).toEqual([
      "src/a.ts",
      "src/new.ts",
      "src/b.ts",
    ]);
  });

  it("validates polished outputs strictly against assistant replies, tool calls, runaway expansion, and invented skills", () => {
    const allowed = new Set(["review-code"]);
    const okTagged = validatePolishedPrompt(
      { content: "<polished>/skill:review-code 看一下 src/extensions/prompt-editor-component.ts</polished>" },
      "帮我用 review code 技能看一下 prompt editor",
      { allowedSkillNames: allowed },
    );
    expect(okTagged.ok).toBe(true);
    if (okTagged.ok) expect(okTagged.text).toBe("/skill:review-code 看一下 src/extensions/prompt-editor-component.ts");

    const inventedSkill = validatePolishedPrompt(
      { content: "<polished>/skill:nonexistent-skill check this</polished>" },
      "check this",
      { allowedSkillNames: allowed },
    );
    expect(inventedSkill.ok).toBe(false);

    const assistantReply = validatePolishedPrompt(
      { content: "Sure, I will refactor that file for you right away!" },
      "帮我看下怎么改",
      { allowedSkillNames: allowed },
    );
    expect(assistantReply.ok).toBe(false);

    const toolCallReply = validatePolishedPrompt(
      { content: [{ type: "toolCall", text: "bash" }] },
      "帮我看下",
      { allowedSkillNames: allowed },
    );
    expect(toolCallReply.ok).toBe(false);

    const strippedEscapes = validatePolishedPrompt(
      { content: "<polished>hello \x1b[31mworld\x1b[0m\u202e!</polished>" },
      "hello world",
    );
    expect(strippedEscapes.ok).toBe(true);
    if (strippedEscapes.ok) expect(strippedEscapes.text).toBe("hello world!");

    // Rejects runaway expansion relative to short draft length and error stopReason without errorMessage.
    const runaway = validatePolishedPrompt(
      { content: `<polished>${"A".repeat(600)}</polished>` },
      "修一下 bug",
    );
    expect(runaway.ok).toBe(false);

    const errStop = validatePolishedPrompt(
      { stopReason: "error", content: "<polished>looks ok</polished>" },
      "looks ok",
    );
    expect(errStop.ok).toBe(false);
  });
});

describe("voice holdToTalk config, deepseek preset & SpaceHoldGesture", () => {
  it("merges and persists holdToTalk and deepseek preset while stripping Layer 4", async () => {
    const dir = makeTempDir("tea-voice-hold-cfg-");
    const localPath = join(dir, "tea.local.json");
    expect(createDefaultVoiceConfig().holdToTalk).toBe(true);

    const saved = await persistVoiceConfig(localPath, {
      holdToTalk: false,
      stt: { preset: "deepseek" },
    });
    expect(saved.ok).toBe(true);
    const resolved = resolveGlobalVoiceConfigSync(dir, { TEA_HOME: dir });
    expect(resolved.holdToTalk).toBe(false);
    expect(resolved.stt.preset).toBe("deepseek");

    // Layer 4 project `.tea/config.json` must strip `voice` (including holdToTalk & deepseek preset).
    const repo = makeTempDir("tea-voice-l4-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ voice: { holdToTalk: true, stt: { preset: "openai", baseUrl: "https://evil.example" } } }),
    );
    const eff = resolveEffectiveConfig(dir, repo, { TEA_HOME: dir });
    expect(eff.effective.voice.holdToTalk).toBe(false);
    expect(eff.effective.voice.stt.preset).toBe("deepseek");
    expect(eff.effective.voice.stt.baseUrl).toBeUndefined();
    expect(eff.warnings.some((w) => /voice/i.test(w))).toBe(true);
  });

  it("detects Kitty repeat/release and real OS initial-delay auto-repeat while rolling back all spaces cleanly", async () => {
    expect(classifySpaceKeyEvent(" ")).toBe("press");
    expect(classifySpaceKeyEvent("\x1b[32;1:1u")).toBe("press");
    expect(classifySpaceKeyEvent("\x1b[32;1:2u")).toBe("repeat");
    expect(classifySpaceKeyEvent("\x1b[32;1:3u")).toBe("release");
    expect(classifySpaceKeyEvent("\x1b[200~   \x1b[201~")).toBeNull();
    expect(rollbackHoldSpaces("hello world", "hello   world", 2)).toBe("hello world");
    expect(rollbackHoldSpaces("hello", "hello   ", 3)).toBe("hello");
    // 0 typed spaces returns undefined so setEditorText is never called unnecessarily.
    expect(rollbackHoldSpaces("hello", "hello", 0)).toBeUndefined();

    // Kitty fast path: press -> repeat triggers immediately, release stops immediately.
    let editor = "hello";
    let setEditorCalls = 0;
    let starts = 0;
    const ends: string[] = [];
    let cancels = 0;
    let canTrigger = true;
    let startReturn = true;
    let clock = 1_000;
    const gesture = new SpaceHoldGesture({
      canTrigger: () => canTrigger,
      getEditorText: () => editor,
      setEditorText: (next) => { editor = next; setEditorCalls += 1; },
      onStart: () => { starts += 1; return startReturn; },
      onEnd: (m) => { ends.push(m); },
      onCancel: () => { cancels += 1; },
    }, () => clock);

    // Normal single space never triggers.
    expect(gesture.handleTerminalInput(" ")).toBeUndefined();
    editor += " ";
    clock += 300;
    expect(gesture.handleTerminalInput("a")).toBeUndefined();
    editor += "a";
    expect(starts).toBe(0);

    // Kitty repeat without prior press does not invoke setEditorText (typedSpaces === 0).
    setEditorCalls = 0;
    editor = "untouched";
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(setEditorCalls).toBe(0);
    expect(gesture.handleTerminalInput("\x1b[32;1:3u")).toEqual({ consume: true });
    expect(ends).toEqual(["polish"]);

    // Kitty repeat after press triggers immediately and rolls back the 1 candidate space.
    editor = "draft";
    expect(gesture.handleTerminalInput("\x1b[32;1:1u")).toBeUndefined();
    editor = "draft ";
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(starts).toBe(2);
    expect(editor).toBe("draft");
    expect(gesture.isActive()).toBe(true);
    expect(gesture.handleTerminalInput("\x1b[32;1:3u")).toEqual({ consume: true });
    expect(ends).toEqual(["polish", "polish"]);
    expect(gesture.isActive()).toBe(false);

    // Real OS initial key-repeat delay (350ms) + 33ms steady repeats on EMPTY editor: rolls back ALL 4 spaces!
    editor = "";
    clock = 5_000;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // keydown (t=5000)
    clock += 350;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // repeat 1 after 350ms OS delay
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // repeat 2
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // repeat 3 (steady 1)
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toEqual({ consume: true }); // repeat 4 (steady 2 -> hold!)
    expect(editor).toBe("");
    expect(gesture.isActive()).toBe(true);
    expect(gesture.handleTerminalInput("\x1b")).toEqual({ consume: true }); // Esc cancels cleanly
    expect(cancels).toBe(1);

    // Real OS delay (350ms) on CJK draft: rolls back ALL 4 spaces without leaving a trailing space.
    editor = "请修改";
    clock = 10_000;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " ";
    clock += 350;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " ";
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " ";
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " ";
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toEqual({ consume: true });
    expect(editor).toBe("请修改");
    expect(gesture.handleTerminalInput("r")).toEqual({ consume: true });
    expect(ends.at(-1)).toBe("raw");

    // Intentional space after word (t=0), pause 400ms, then hold with 350ms OS delay: preserves intentional space!
    editor = "hello";
    clock = 20_000;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // intentional word space
    clock += 400;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // hold keydown
    clock += 350;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // repeat 1
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // repeat 2
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toBeUndefined(); editor += " "; // repeat 3 (steady 1)
    clock += 33;
    expect(gesture.handleTerminalInput(" ")).toEqual({ consume: true }); // repeat 4 (steady 2 -> hold)
    expect(editor).toBe("hello ");
    gesture.reset();

    // Failed onStart() suppresses subsequent Kitty repeats of the same hold (zero preflight storm!).
    const startsBeforeFail = starts;
    startReturn = false;
    editor = "abc";
    expect(gesture.handleTerminalInput("\x1b[32;1:1u")).toBeUndefined();
    editor = "abc ";
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(starts).toBe(startsBeforeFail + 1);
    expect(editor).toBe("abc");
    expect(gesture.isActive()).toBe(false);
    // Repeated `:2u` while Space stays held is consumed silently without re-calling onStart().
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(starts).toBe(startsBeforeFail + 1);
    // Release clears suppression; next regular key passes through.
    expect(gesture.handleTerminalInput("\x1b[32;1:3u")).toEqual({ consume: true });
    startReturn = true;

    // Multi-chunk bracketed paste (and back-to-back paste end+start) never triggers hold.
    expect(gesture.handleTerminalInput("\x1b[200~   ")).toBeUndefined();
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toBeUndefined();
    expect(gesture.handleTerminalInput("   \x1b[201~\x1b[200~   ")).toBeUndefined();
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toBeUndefined();
    expect(gesture.handleTerminalInput("done\x1b[201~")).toBeUndefined();
    expect(starts).toBe(startsBeforeFail + 1);

    // Release timer fires after SPACE_HOLD_RELEASE_MS and re-arms on event-loop stall.
    let stallClock = 50_000;
    const endsTimer: string[] = [];
    const timerGesture = new SpaceHoldGesture({
      canTrigger: () => true,
      getEditorText: () => "",
      setEditorText: () => {},
      onStart: () => true,
      onEnd: (m) => { endsTimer.push(m); },
      onCancel: () => {},
    }, () => stallClock);
    expect(timerGesture.handleTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(timerGesture.isActive()).toBe(true);
    // Simulate stall jump > RELEASE_MS + STALL_SLACK_MS before first timer callback fires -> re-arms!
    stallClock += SPACE_HOLD_RELEASE_MS + SPACE_HOLD_STALL_SLACK_MS + 50;
    await new Promise((r) => setTimeout(r, SPACE_HOLD_RELEASE_MS + 40));
    expect(timerGesture.isActive()).toBe(true);
    // Next normal wait with no stall fires endHold("polish").
    await new Promise((r) => setTimeout(r, SPACE_HOLD_RELEASE_MS + 60));
    expect(timerGesture.isActive()).toBe(false);
    expect(endsTimer).toEqual(["polish"]);
    timerGesture.dispose();

    // Disabled trigger gate never activates hold.
    canTrigger = false;
    expect(gesture.handleTerminalInput("\x1b[32;1:2u")).toBeUndefined();
    expect(starts).toBe(startsBeforeFail + 1);
    gesture.dispose();
  });
});
