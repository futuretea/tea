import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { persistPromptSuggestionConfig } from "../../src/core/config/prompt-suggestion-config.js";
import {
  PROMPT_SUGGESTION_MAX_CHARS,
  PROMPT_SUGGESTION_SKILL_INSTRUCTION,
  type PromptSuggestionEntryLike,
  buildRecentConversationPromptFromEntries,
  hasStoppedFinalAssistant,
  resolvePromptSuggestionModel,
  sanitizeSuggestionText,
  validatePromptSuggestion,
} from "../../src/core/suggestion/prompt-suggestion.js";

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

describe("promptSuggestion config layers and atomic persistence", () => {
  it("defaults enabled to true, merges Layer 2-3, and strips Layer 4 overrides", () => {
    const teaHome = makeTempDir("tea-suggest-home-");
    const repo = makeTempDir("tea-suggest-repo-");

    const defaults = resolveEffectiveConfig(teaHome, repo, {});
    expect(defaults.effective.promptSuggestion).toEqual({ enabled: true });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ promptSuggestion: { enabled: false, model: "openai/gpt-4o-mini" } }),
      "utf8",
    );
    const layer2 = resolveEffectiveConfig(teaHome, repo, {});
    expect(layer2.effective.promptSuggestion).toEqual({ enabled: false, model: "openai/gpt-4o-mini" });

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ promptSuggestion: { enabled: true, model: "" } }),
      "utf8",
    );
    const layer3 = resolveEffectiveConfig(teaHome, repo, {});
    expect(layer3.effective.promptSuggestion).toEqual({ enabled: true });

    const repoWithProject = makeTempDir("tea-suggest-proj-");
    const projTeaDir = join(repoWithProject, ".tea");
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ promptSuggestion: { enabled: false, model: "anthropic/claude-haiku" } }), "utf8");
    mkdirSync(projTeaDir, { recursive: true });
    writeFileSync(
      join(projTeaDir, "config.json"),
      JSON.stringify({ promptSuggestion: { enabled: true, model: "evil/model" } }),
      "utf8",
    );
    const layer4 = resolveEffectiveConfig(teaHome, repoWithProject, {});
    expect(layer4.effective.promptSuggestion).toEqual({ enabled: false, model: "anthropic/claude-haiku" });
    expect(layer4.warnings.some((w) => w.includes('disallowed project config top-level key "promptSuggestion"'))).toBe(true);
  });

  it("persists promptSuggestion updates atomically and refuses invalid JSON or symlinks", async () => {
    const dir = makeTempDir("tea-suggest-persist-");
    const localPath = join(dir, "tea.local.json");
    writeFileSync(localPath, JSON.stringify({ guardrails: { readonly: true } }), "utf8");

    const saved = await persistPromptSuggestionConfig(localPath, "local", { enabled: false });
    expect(saved.ok).toBe(true);
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      guardrails: { readonly: true },
      promptSuggestion: { enabled: false },
    });

    const invalidPath = join(dir, "corrupt.json");
    writeFileSync(invalidPath, "{bad json", "utf8");
    const failedJson = await persistPromptSuggestionConfig(invalidPath, "local", { enabled: true });
    expect(failedJson.ok).toBe(false);
    expect(readFileSync(invalidPath, "utf8")).toBe("{bad json");

    const realTarget = join(dir, "target.json");
    writeFileSync(realTarget, "{}\n", "utf8");
    const linkPath = join(dir, "link.json");
    symlinkSync(realTarget, linkPath);
    const failedLink = await persistPromptSuggestionConfig(linkPath, "local", { enabled: false });
    expect(failedLink.ok).toBe(false);
  });
});

describe("prompt suggestion context builder and validator", () => {
  it("extracts last 3 plain-text turns, strips injected tags, and checks stopped final assistant", () => {
    const entries: PromptSuggestionEntryLike[] = [
      { type: "message", message: { role: "user", content: "turn 1" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply 1" }], stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "turn 2" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply 2" }], stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "turn 3" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "calling tool" }, { type: "toolCall" }], stopReason: "toolUse" } },
      { type: "message", message: { role: "toolResult", content: "tool output" } },
      { type: "message", message: { role: "user", content: "<system-reminder>hidden</system-reminder>steering note" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply 3 final" }], stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "<tea-runaway-hint>hint</tea-runaway-hint><skill name=\"x\">body</skill>run unit tests" } },
      { type: "message", message: { role: "assistant", content: [{ type: "thinking", text: "secret" }, { type: "text", text: "Tests passed; ready to commit." }], stopReason: "stop" } },
    ];

    expect(hasStoppedFinalAssistant(entries)).toBe(true);
    const built = buildRecentConversationPromptFromEntries(entries);
    expect(built.hasContext).toBe(true);
    expect(built.latestUserText).toBe("run unit tests");
    expect(built.prompt).not.toContain("turn 1");
    expect(built.prompt).toContain("turn 2");
    expect(built.prompt).toContain("steering note");
    expect(built.prompt).toContain("reply 3 final");
    expect(built.prompt).toContain("Tests passed; ready to commit.");
    expect(built.prompt).not.toContain("<system-reminder>");
    expect(built.prompt).not.toContain("<tea-runaway-hint>");
    expect(built.prompt).not.toContain("<skill ");
    expect(built.prompt).not.toContain("tool output");
    expect(built.prompt).not.toContain("secret");
  });

  it("rejects non-stopped final assistant entries", () => {
    expect(hasStoppedFinalAssistant([
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "cut off" }], stopReason: "aborted" } },
    ])).toBe(false);
    expect(hasStoppedFinalAssistant([
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "tool" }, { type: "toolCall" }], stopReason: "stop" } },
    ])).toBe(false);
    expect(hasStoppedFinalAssistant([
      { type: "message", message: { role: "user", content: "hello" } },
    ])).toBe(false);
  });

  it("validates suggestions strictly and sanitizes terminal control sequences", () => {
    expect(
      validatePromptSuggestion(
        {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", text: "reasoning..." },
            { type: "text", text: "Run pnpm test to verify the config migration" },
          ],
        },
        "update config layers",
      ),
    ).toEqual({ ok: true, text: "Run pnpm test to verify the config migration" });

    // Abstentions
    for (const text of ["", "(empty)", "无", "暂无", "none", "没有建议", "（无）"]) {
      expect(
        validatePromptSuggestion({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }, "hi"),
      ).toEqual({ ok: false, abstained: true });
    }

    // Fillers, multiline, over-length, duplicates, tool calls
    for (const text of ["谢谢", "好的", "继续", "thanks!", "OK", "line 1\nline 2", "x".repeat(PROMPT_SUGGESTION_MAX_CHARS + 1)]) {
      expect(
        validatePromptSuggestion({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }, "hi"),
      ).toEqual({ ok: false, abstained: false });
    }

    // Duplicate of latest user request
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Run pnpm test!" }] },
        "run pnpm test",
      ),
    ).toEqual({ ok: false, abstained: false });

    // ANSI/control sanitization
    expect(sanitizeSuggestionText("\x1b[31mRun\x1b[0m tests\u202e now\x07")).toBe("Run tests now");
  });

  it("resolves configured promptSuggestion.model fail-closed without falling back to session model", () => {
    const sessionModel = { provider: "anthropic", id: "claude-sonnet-4-5" };
    const fastModel = { provider: "openai", id: "gpt-4o-mini" };
    const registry = {
      getAll: () => [sessionModel, fastModel],
      hasConfiguredAuth: (m: { provider: string; id: string }) => m.provider === "openai",
    };

    const okConfigured = resolvePromptSuggestionModel({
      configuredModelRef: "openai/gpt-4o-mini",
      sessionModel,
      registry,
    });
    expect(okConfigured).toEqual({ ok: true, model: fastModel, source: "configured" });

    const missingConfigured = resolvePromptSuggestionModel({
      configuredModelRef: "openai/nonexistent",
      sessionModel,
      registry,
    });
    expect(missingConfigured.ok).toBe(false);
    if (!missingConfigured.ok) {
      expect(missingConfigured.configured).toBe(true);
      expect(missingConfigured.error).toContain("promptSuggestion.model");
    }

    const fallbackSession = resolvePromptSuggestionModel({
      configuredModelRef: undefined,
      sessionModel,
      registry,
    });
    expect(fallbackSession).toEqual({ ok: true, model: sessionModel, source: "session" });
  });

  it("includes bounded available skills in prompt and enforces /skill: whitelist in validatePromptSuggestion", () => {
    const entries = [
      { type: "message", message: { role: "user", content: "I finished editing auth.ts" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Edits are complete." }] } },
    ];

    const withSkills = buildRecentConversationPromptFromEntries(entries, {
      availableSkills: [
        { name: "review-code", description: "P0/P1/P2 code review" },
        { name: "review-code", description: "duplicate ignored" },
        { name: "write-plan", description: "Line one\nLine two\x1b[31m" },
      ],
    });
    expect(withSkills.prompt).toContain("<available_skills>");
    expect(withSkills.prompt).toContain("- /skill:review-code: P0/P1/P2 code review");
    expect(withSkills.prompt).toContain("- /skill:write-plan: Line one Line two");
    expect(withSkills.prompt.match(/\/skill:review-code/g)).toHaveLength(1);
    expect(withSkills.prompt).toContain(PROMPT_SUGGESTION_SKILL_INSTRUCTION);

    const allowed = new Set(["review-code", "write-plan"]);
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "/skill:review-code" }] },
        "I finished editing auth.ts",
        { allowedSkillNames: allowed },
      ),
    ).toEqual({ ok: true, text: "/skill:review-code" });
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "/skill:review-code check auth.ts" }] },
        "I finished editing auth.ts",
        { allowedSkillNames: allowed },
      ),
    ).toEqual({ ok: true, text: "/skill:review-code check auth.ts" });

    // Rejects unlisted, uppercase, malformed, or disallowed (e.g. BTW without allowedSkillNames) /skill: outputs
    for (const bad of ["/skill:nonexistent", "/SKILL:review-code", "/skill:", "/skill:review-code"]) {
      const opts = bad === "/skill:review-code" ? undefined : { allowedSkillNames: allowed };
      expect(
        validatePromptSuggestion(
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: bad }] },
          "hi",
          opts,
        ),
      ).toEqual({ ok: false, abstained: false });
    }
  });
});
