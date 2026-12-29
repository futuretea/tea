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
