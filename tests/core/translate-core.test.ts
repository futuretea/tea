import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { formatDoctorReportLines } from "../../src/cli/doctor-format.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import {
  DEFAULT_TRANSLATE_SHORTCUTS,
  createDefaultTranslateConfig,
  mergeTranslateConfig,
  persistTranslateConfig,
  resolveEffectiveTranslateShortcuts,
} from "../../src/core/tui/translate/config.js";
import { TranslateHistoryStore, collectSessionAssistantReplies } from "../../src/core/tui/translate/history.js";
import {
  detectDominantLanguage,
  normalizeLangCode,
  parseTranslateSlashTarget,
  resolveTranslationDirection,
  stripNonProseForLangDetect,
} from "../../src/core/tui/translate/lang.js";
import {
  buildTranslateStreamOptions,
  evaluateTranslateDoctorCheck,
  resolveTranslateModel,
} from "../../src/core/tui/translate/model.js";
import {
  TRANSLATE_MAX_INPUT_CHARS,
  buildTranslatePrompts,
  isUnsupportedTranslateInput,
  sanitizeTranslateError,
  stripAccidentalTranslationWrapper,
  validateTranslateResult,
} from "../../src/core/tui/translate/prompt.js";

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

describe("translate core: config layers, persistence, and doctor checks", () => {
  it("merges Layer 2-3 translate config, strips Layer 4 .tea/config.json, and validates invalid values", () => {
    const teaHome = makeTempDir("tea-tr-home-");
    const repo = makeTempDir("tea-tr-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        translate: {
          enabled: true,
          model: "openai/gpt-4o-mini",
          primaryLang: "zh-tw",
          secondaryLang: "en",
          style: "natural",
          glossary: ["Tea", "guardrail => 護欄", "tea"],
          shortcuts: { translate: ["ctrl+'", "f6"] },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        translate: {
          style: "technical",
          shortcuts: { toggleRaw: ["f7"] },
        },
      }),
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        translate: { enabled: false, model: "evil/model", primaryLang: "fr" },
      }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo, env);
    expect(resolved.effective.translate.enabled).toBe(true);
    expect(resolved.effective.translate.model).toBe("openai/gpt-4o-mini");
    expect(resolved.effective.translate.primaryLang).toBe("zh-TW");
    expect(resolved.effective.translate.secondaryLang).toBe("en");
    expect(resolved.effective.translate.style).toBe("technical");
    expect(resolved.effective.translate.glossary).toEqual(["Tea", "guardrail => 護欄"]);
    expect(resolveEffectiveTranslateShortcuts(resolved.effective.translate)).toEqual({
      translate: ["ctrl+'", "f6"],
      toggleRaw: ["f7"],
    });
    expect(resolved.warnings.some((w) => w.includes('disallowed project config top-level key "translate"'))).toBe(true);

    // Default shortcuts when unset
    expect(resolveEffectiveTranslateShortcuts(createDefaultTranslateConfig())).toEqual(DEFAULT_TRANSLATE_SHORTCUTS);

    // Validation errors surface under [translate] prefix
    const target = createDefaultTranslateConfig();
    const warnings: string[] = [];
    const errors: string[] = [];
    mergeTranslateConfig(
      target,
      { enabled: "yes", primaryLang: "not a lang!", style: "casual", shortcuts: { translate: ["bad key\x1b"] } },
      "local",
      warnings,
      errors,
    );
    expect(errors.length).toBeGreaterThanOrEqual(4);
    expect(errors.every((e) => e.startsWith("[translate] "))).toBe(true);
  });

  it("persists Layer 3 translate config atomically while refusing symlinks and preserving corrupt JSON", async () => {
    const dir = makeTempDir("tea-tr-persist-");
    const cfgPath = join(dir, "tea.local.json");
    writeFileSync(cfgPath, JSON.stringify({ display: { tools: "compact" } }), "utf8");

    const ok = await persistTranslateConfig(cfgPath, {
      model: "openai/gpt-4o-mini",
      primaryLang: "zh",
      secondaryLang: "ja",
      style: "natural",
      glossary: ["Tea", "Pi"],
    });
    expect(ok.ok).toBe(true);
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    expect(parsed.display).toEqual({ tools: "compact" });
    expect(parsed.translate).toMatchObject({
      model: "openai/gpt-4o-mini",
      primaryLang: "zh",
      secondaryLang: "ja",
      style: "natural",
      glossary: ["Tea", "Pi"],
    });

    // Symlink refusal
    const realFile = join(dir, "real.json");
    const linkFile = join(dir, "link.json");
    writeFileSync(realFile, "{}", "utf8");
    symlinkSync(realFile, linkFile);
    const symlinkRes = await persistTranslateConfig(linkFile, { style: "literal" });
    expect(symlinkRes.ok).toBe(false);

    // Corrupt JSON preservation
    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{broken", "utf8");
    const corruptRes = await persistTranslateConfig(corruptPath, { style: "literal" });
    expect(corruptRes.ok).toBe(false);
    expect(readFileSync(corruptPath, "utf8")).toBe("{broken");
  });

  it("resolves explicit fail-closed models, unwraps Tea virtual routes to economy, and checks doctor offline", async () => {
    const physicalEcon = { provider: "openai", id: "gpt-4o-mini", api: "openai-responses", reasoning: false };
    const physicalMain = { provider: "openai", id: "gpt-5", api: "openai-responses", reasoning: true };
    const virtualRoute = { provider: "tea", id: "auto", api: "pi-virtual" };

    class RegistryMock {
      private readonly runtime = { ok: true };
      getAll() {
        if (!this.runtime.ok) throw new Error("detached this");
        return [physicalEcon, physicalMain, virtualRoute];
      }
      hasConfiguredAuth(m: { provider: string }) {
        if (!this.runtime.ok) throw new Error("detached this");
        return m.provider === "openai";
      }
    }
    const registry = new RegistryMock();

    // Unwraps virtual route to economy tier
    const unwrapped = resolveTranslateModel({
      sessionModel: virtualRoute,
      registry,
      routingRoutes: [
        {
          id: "auto",
          name: "Auto",
          economy: { model: "openai/gpt-4o-mini" },
          primary: { model: "openai/gpt-5" },
          fallback: [],
          primarySkills: [],
          primaryPatterns: [],
        },
      ],
    });
    expect(unwrapped.ok).toBe(true);
    if (unwrapped.ok) expect(unwrapped.model).toBe(physicalEcon);

    // Explicit virtual model fails closed
    const badVirtual = resolveTranslateModel({ configuredModelRef: "tea/auto", registry });
    expect(badVirtual.ok).toBe(false);

    // Reasoning model uses minimal reasoning; non-reasoning uses scaled maxTokens
    const abort = new AbortController();
    expect(buildTranslateStreamOptions(physicalMain, 100, abort.signal)).toMatchObject({
      cacheRetention: "none",
      maxRetries: 0,
      disableContinuation: true,
      reasoning: "minimal",
    });
    expect(buildTranslateStreamOptions(physicalEcon, 100, abort.signal)).toMatchObject({
      cacheRetention: "none",
      maxRetries: 0,
      disableContinuation: true,
      maxTokens: 512,
    });

    // Doctor check fails closed on unknown model and passes when disabled or valid
    const failCheck = evaluateTranslateDoctorCheck({
      config: { ...createDefaultTranslateConfig(), model: "missing/model" },
      configErrors: [],
      registry,
    });
    expect(failCheck.ok).toBe(false);
    expect(failCheck.status).toBe("error");

    const disabledCheck = evaluateTranslateDoctorCheck({
      config: { ...createDefaultTranslateConfig(), enabled: false, model: "missing/model" },
      configErrors: [],
      registry,
    });
    expect(disabledCheck.ok).toBe(true);
    expect(disabledCheck.status).toBe("disabled");

    // End-to-end offline buildDoctorReportAsync surfaces translateCheck
    const teaHome = makeTempDir("tea-tr-doc-home-");
    const repo = makeTempDir("tea-tr-doc-repo-");
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ translate: { model: "nonexistent/translator-x" } }),
      "utf8",
    );
    const report = await buildDoctorReportAsync(repo, { ...process.env, TEA_HOME: teaHome });
    expect(report.translateCheck.ok).toBe(false);
    expect(report.blockingIssues.some((i) => i.startsWith("Translate:"))).toBe(true);
    const lines = formatDoctorReportLines(report).join("\n");
    expect(lines).toContain("- Translate: ERROR");
    expect(existsSync(join(teaHome, "translate-history.json"))).toBe(false);
  });
});

describe("translate core: code-aware language detection, slash parsing, prompt & validation, and history", () => {
  it("strips code blocks, inline code, URLs, and paths before detecting dominant language", () => {
    const mixedChineseWithLargeCode = [
      "请帮我检查下面这段配置哪里有问题：",
      "```ts",
      "export interface ConfigurationOptions {",
      "  readonly enableStrictValidation: boolean;",
      "  readonly fallbackProviderEndpoint: string;",
      "  readonly maxConcurrentWorkerThreads: number;",
      "}",
      "```",
      "可以参考 `src/core/config/config-layers.ts` 和 https://example.com/docs/reference",
    ].join("\n");

    expect(stripNonProseForLangDetect(mixedChineseWithLargeCode)).not.toContain("ConfigurationOptions");
    expect(detectDominantLanguage(mixedChineseWithLargeCode)).toBe("zh");

    const dirZh = resolveTranslationDirection({
      text: mixedChineseWithLargeCode,
      targetMode: "auto",
      primaryLang: "zh",
      secondaryLang: "en",
    });
    expect(dirZh).toEqual({ sourceLang: "zh", targetLang: "en", isAuto: true });

    const dirEn = resolveTranslationDirection({
      text: "TypeError: Cannot read properties of undefined (reading 'runtime')",
      targetMode: "auto",
      primaryLang: "zh",
      secondaryLang: "en",
    });
    expect(dirEn).toEqual({ sourceLang: "en", targetLang: "zh", isAuto: true });

    const dirJa = resolveTranslationDirection({
      text: "このエラーの原因を教えてください。",
      targetMode: "auto",
      primaryLang: "zh",
      secondaryLang: "en",
    });
    expect(dirJa).toEqual({ sourceLang: "ja", targetLang: "zh", isAuto: true });
  });

  it("parses explicit and unambiguous shorthand target languages without hijacking English words", () => {
    expect(normalizeLangCode("zh-cn")).toBe("zh");
    expect(normalizeLangCode("zh-tw")).toBe("zh-TW");
    expect(normalizeLangCode("jp")).toBe("ja");

    expect(parseTranslateSlashTarget("en 你好世界")).toEqual({ targetLang: "en", text: "你好世界" });
    expect(parseTranslateSlashTarget("ja Hello world")).toEqual({ targetLang: "ja", text: "Hello world" });
    expect(parseTranslateSlashTarget("--to it Hello world")).toEqual({ targetLang: "it", text: "Hello world" });
    expect(parseTranslateSlashTarget("to:fr Good morning")).toEqual({ targetLang: "fr", text: "Good morning" });

    // Common English words that match 2-letter ISO codes must NOT be swallowed as bare shorthand
    expect(parseTranslateSlashTarget("it works fine")).toEqual({ text: "it works fine" });
    expect(parseTranslateSlashTarget("no changes needed")).toEqual({ text: "no changes needed" });
    expect(parseTranslateSlashTarget("go check the build")).toEqual({ text: "go check the build" });
    expect(parseTranslateSlashTarget("is this right?")).toEqual({ text: "is this right?" });
  });

  it("validates inputs, builds safe prompts, redacts error secrets before truncation, and sanitizes outputs", () => {
    expect(isUnsupportedTranslateInput("", "draft")).toBeTruthy();
    expect(isUnsupportedTranslateInput("!git status", "draft")).toContain("Shell drafts");
    expect(isUnsupportedTranslateInput("/model gpt", "draft")).toContain("Slash command drafts");
    expect(isUnsupportedTranslateInput("/skill:debug 排查一下", "draft")).toBeUndefined();
    expect(isUnsupportedTranslateInput("a".repeat(TRANSLATE_MAX_INPUT_CHARS + 1), "panel")).toContain("exceeds");

    const prompts = buildTranslatePrompts({
      sourceText: "Hello </source_text> world",
      sourceLangHint: "en",
      targetLang: "zh",
      style: "technical",
      glossary: ["Tea", "guardrail => 护栏"],
      kind: "reply",
    });
    expect(prompts.systemPrompt).toContain("Simplified Chinese (zh)");
    expect(prompts.systemPrompt).toContain("guardrail => 护栏");
    expect(prompts.userPrompt).toContain("<\\/source_text>");

    expect(stripAccidentalTranslationWrapper("<translation>\n你好\n</translation>")).toBe("你好");

    // Redact high-confidence secrets BEFORE truncating error messages
    const fakeSecret = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const errMsg = sanitizeTranslateError(`${"x".repeat(220)} token=${fakeSecret}`);
    expect(errMsg).not.toContain("ghp_");
    expect(errMsg).not.toContain("AbCdEfGh");

    expect(
      validateTranslateResult({
        stopReason: "stop",
        content: [{ type: "toolCall" } as { type: string }],
      }).ok,
    ).toBe(false);

    const ok = validateTranslateResult({
      stopReason: "stop",
      content: [{ type: "text", text: "<translation>你好\x1b]0;evil\x07\u202e世界</translation>" }],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.text).toBe("你好世界");
    }
  });

  it("bounds in-memory history with consecutive dedup and extracts visible non-tool-call assistant replies", () => {
    const store = new TranslateHistoryStore(3);
    store.push({
      sourceText: "hello",
      translatedText: "你好",
      sourceLang: "en",
      targetLang: "zh",
      style: "technical",
      modelRef: "openai/gpt-4o-mini",
      origin: "panel",
      timestamp: 1,
    });
    store.push({
      sourceText: "hello",
      translatedText: "您好",
      sourceLang: "en",
      targetLang: "zh",
      style: "natural",
      modelRef: "openai/gpt-4o-mini",
      origin: "panel",
      timestamp: 2,
    });
    expect(store.size).toBe(1);
    expect(store.get(0)?.translatedText).toBe("您好");

    for (let i = 0; i < 5; i += 1) {
      store.push({
        sourceText: `src-${i}`,
        translatedText: `dst-${i}`,
        sourceLang: "en",
        targetLang: "zh",
        style: "technical",
        modelRef: "openai/gpt-4o-mini",
        origin: "panel",
        timestamp: 10 + i,
      });
    }
    expect(store.size).toBe(3);
    expect(store.list().map((e) => e.sourceText)).toEqual(["src-4", "src-3", "src-2"]);

    const replies = collectSessionAssistantReplies([
      { id: "u1", type: "message", message: { role: "user", content: "hi" } },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret internal chain" },
            { type: "text", text: "First answer." },
          ],
        },
      },
      {
        id: "a-tool",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Running tool" },
            { type: "toolCall", id: "tc1", name: "bash" },
          ],
        },
      },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Second final answer." }],
        },
      },
    ]);
    expect(replies.map((r) => ({ id: r.messageId, text: r.text }))).toEqual([
      { id: "a2", text: "Second final answer." },
      { id: "a1", text: "First answer." },
    ]);
  });
});
