import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { buildDoctorReport } from "../../src/cli/doctor.js";
import { formatDoctorReportLines } from "../../src/cli/doctor-format.js";
import {
  PROMPT_SUGGESTION_ENV_VAR,
  persistPromptSuggestionConfig,
  resolveEffectivePromptSuggestionMode,
} from "../../src/core/config/prompt-suggestion-config.js";
import { resolveSamePrefixSuggestionPlan } from "../../src/core/suggestion/same-prefix-suggestion.js";
import {
  PROMPT_SUGGESTION_BTW_INSTRUCTION,
  PROMPT_SUGGESTION_MAX_CHARS,
  PROMPT_SUGGESTION_MAX_OUTPUT_TOKENS,
  PROMPT_SUGGESTION_SKILL_INSTRUCTION,
  PROMPT_SUGGESTION_SKILLS_TOP_K,
  type PromptSuggestionEntryLike,
  buildPromptSuggestionStreamOptions,
  buildRecentConversationPromptFromEntries,
  cleanSuggestionLine,
  extractLastTurnActionFootprint,
  hasStoppedFinalAssistant,
  rankSkillsForSuggestion,
  resolvePromptSuggestionModel,
  sanitizeSuggestionText,
  validatePromptSuggestion,
  validatePromptSuggestions,
} from "../../src/core/suggestion/prompt-suggestion.js";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  ModeACacheMissTracker,
  PromptSuggestionResultCache,
  formatInlineGhostLine,
  matchPrefixSuggestionInList,
  resolveConversationAnchor,
} from "../../src/core/suggestion/suggestion-runtime.js";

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

  it("supports three-state on/manual/off config merging, persistence, and TEA_PROMPT_SUGGESTIONS env override", async () => {
    const teaHome = makeTempDir("tea-suggest-mode-home-");
    const repo = makeTempDir("tea-suggest-mode-repo-");
    const localPath = join(teaHome, "tea.local.json");

    // Layer 2 manual -> Layer 3 on/off overrides cleanly
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ promptSuggestion: { mode: "manual" } }), "utf8");
    const l2Manual = resolveEffectiveConfig(teaHome, repo, {});
    expect(l2Manual.effective.promptSuggestion).toEqual({ enabled: false, mode: "manual" });
    expect(resolveEffectivePromptSuggestionMode(l2Manual.effective.promptSuggestion, {})).toEqual({
      mode: "manual",
      source: "config",
    });

    // Env override takes highest precedence over config
    expect(
      resolveEffectivePromptSuggestionMode(l2Manual.effective.promptSuggestion, { [PROMPT_SUGGESTION_ENV_VAR]: "off" }),
    ).toEqual({ mode: "off", source: "env", envRaw: "off" });
    expect(
      resolveEffectivePromptSuggestionMode({ enabled: false }, { [PROMPT_SUGGESTION_ENV_VAR]: "on" }),
    ).toEqual({ mode: "on", source: "env", envRaw: "on" });
    expect(
      resolveEffectivePromptSuggestionMode({ enabled: true }, { [PROMPT_SUGGESTION_ENV_VAR]: "manual" }),
    ).toEqual({ mode: "manual", source: "env", envRaw: "manual" });

    // Persist manual -> off -> on atomically
    await persistPromptSuggestionConfig(localPath, "local", { mode: "manual" });
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      promptSuggestion: { enabled: false, mode: "manual" },
    });
    await persistPromptSuggestionConfig(localPath, "local", { mode: "off" });
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      promptSuggestion: { enabled: false },
    });
    const l3Off = resolveEffectiveConfig(teaHome, repo, {});
    expect(resolveEffectivePromptSuggestionMode(l3Off.effective.promptSuggestion, {})).toEqual({
      mode: "off",
      source: "config",
    });
    await persistPromptSuggestionConfig(localPath, "local", { mode: "on" });
    const l3On = resolveEffectiveConfig(teaHome, repo, {});
    expect(resolveEffectivePromptSuggestionMode(l3On.effective.promptSuggestion, {})).toEqual({
      mode: "on",
      source: "config",
    });

    // tea doctor surfaces promptSuggestion mode and env override
    const docCfg = buildDoctorReport(repo, { TEA_HOME: teaHome });
    expect(docCfg.promptSuggestion).toEqual({ mode: "on", source: "config" });
    expect(formatDoctorReportLines(docCfg).join("\n")).toContain("- Prompt Suggestions: on");
    const docEnv = buildDoctorReport(repo, { TEA_HOME: teaHome, [PROMPT_SUGGESTION_ENV_VAR]: "manual" });
    expect(docEnv.promptSuggestion).toEqual({ mode: "manual", source: "env" });
    expect(formatDoctorReportLines(docEnv).join("\n")).toContain("- Prompt Suggestions: manual via TEA_PROMPT_SUGGESTIONS");
  });
});

describe("prompt suggestion context builder and validator", () => {
  it("extracts last 3 plain-text turns with turn-1 task_goal anchor, strips injected tags, and checks stopped final assistant", () => {
    const entries: PromptSuggestionEntryLike[] = [
      { type: "message", message: { role: "user", content: "turn 1" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply 1" }], stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "turn 2" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply 2" }], stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "turn 3" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "calling tool" }, { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pnpm test" } }], stopReason: "toolUse" } },
      { type: "message", message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", isError: false, content: "tool output" } },
      { type: "message", message: { role: "user", content: "<system-reminder>hidden</system-reminder>steering note" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply 3 final" }], stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "<tea-runaway-hint>hint</tea-runaway-hint><skill name=\"x\">body</skill>run unit tests" } },
      { type: "message", message: { role: "assistant", content: [{ type: "thinking", text: "secret" }, { type: "text", text: "Tests passed; ready to commit." }], stopReason: "stop" } },
    ];

    expect(hasStoppedFinalAssistant(entries)).toBe(true);
    const built = buildRecentConversationPromptFromEntries(entries);
    expect(built.hasContext).toBe(true);
    expect(built.latestUserText).toBe("run unit tests");
    expect(built.prompt).toContain("<task_goal>\nturn 1\n</task_goal>");
    const conversationPart = built.prompt.slice(built.prompt.indexOf("<conversation>"));
    expect(conversationPart).not.toContain("turn 1");
    expect(conversationPart).not.toContain("reply 1");
    expect(conversationPart).toContain("turn 2");
    expect(conversationPart).toContain("steering note");
    expect(conversationPart).toContain("reply 3 final");
    expect(conversationPart).toContain("Tests passed; ready to commit.");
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
      ).toEqual({ ok: false, abstained: true, retryable: false });
    }

    // Pure closing fillers are rejected without retry; contextually meaningful short replies pass
    for (const text of ["谢谢", "收到", "不用了", "先这样", "好的，谢谢", "好的，先这样", "thanks!", "ok thanks", "got it", "bye"]) {
      expect(
        validatePromptSuggestion({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }, "hi"),
      ).toEqual({ ok: false, abstained: false, retryable: false });
    }
    for (const text of ["继续", "好的", "总结一下", "OK", "continue", "Sure, go ahead"]) {
      expect(
        validatePromptSuggestion({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }, "hi"),
      ).toEqual({ ok: true, text });
    }

    // Format / protocol violations stay retryable
    for (const text of ["line 1\nline 2", "x".repeat(PROMPT_SUGGESTION_MAX_CHARS + 1)]) {
      expect(
        validatePromptSuggestion({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }, "hi"),
      ).toEqual({ ok: false, abstained: false, retryable: true });
    }

    // Duplicate of latest user request
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Run pnpm test!" }] },
        "run pnpm test",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: false });

    // ANSI/control/implicit BiDi sanitization and outer quote stripping
    expect(sanitizeSuggestionText("\x1b[31mRun\x1b[0m tests\u202e\u061c\u200e\u200f now\x07")).toBe("Run tests now");
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '"Run pnpm test"' }] },
        "update config",
      ),
    ).toEqual({ ok: true, text: "Run pnpm test" });
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "“提交这次改动”" }] },
        "fix bug",
      ),
    ).toEqual({ ok: true, text: "提交这次改动" });
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '"none"' }] },
        "hi",
      ),
    ).toEqual({ ok: false, abstained: true, retryable: false });
    // Separate quoted/backticked spans must NOT be stripped
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "`pnpm test` and `pnpm build`" }] },
        "hi",
      ),
    ).toEqual({ ok: true, text: "`pnpm test` and `pnpm build`" });
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '"foo" vs "bar"' }] },
        "hi",
      ),
    ).toEqual({ ok: true, text: '"foo" vs "bar"' });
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

  it("includes high-relevance Top-3 skills only, omits unrelated skills, and enforces /skill: whitelist in validatePromptSuggestion", () => {
    const unrelatedEntries = [
      { type: "message", message: { role: "user", content: "Fix typo in auth.ts" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fixed typo." }] } },
    ];
    const skills = [
      { name: "review-code", description: "P0/P1/P2 code review" },
      { name: "review-code", description: "duplicate ignored" },
      { name: "write-plan", description: "Line one\nLine two\x1b[31m" },
    ];

    // Unrelated coding turn MUST NOT inject unrelated skills
    const withoutSkills = buildRecentConversationPromptFromEntries(unrelatedEntries, { availableSkills: skills });
    expect(withoutSkills.prompt).not.toContain("<available_skills>");
    expect(withoutSkills.prompt).not.toContain(PROMPT_SUGGESTION_SKILL_INSTRUCTION);

    // Relevant turn injects matched skills (deduped & sanitized), placed before <conversation> and instruction placed after
    const relevantEntries = [
      { type: "message", message: { role: "user", content: "Ready to review the auth changes and prepare a plan" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Edits are complete." }] } },
    ];
    const withSkills = buildRecentConversationPromptFromEntries(relevantEntries, { availableSkills: skills });
    expect(withSkills.prompt).toContain("<available_skills>");
    expect(withSkills.prompt).toContain("- /skill:review-code: P0/P1/P2 code review");
    expect(withSkills.prompt).toContain("- /skill:write-plan: Line one Line two");
    expect(withSkills.prompt.match(/\/skill:review-code/g)).toHaveLength(1);
    expect(withSkills.prompt).toContain(PROMPT_SUGGESTION_SKILL_INSTRUCTION);
    expect(withSkills.prompt.indexOf("<available_skills>")).toBeLessThan(withSkills.prompt.indexOf("<conversation>"));
    expect(withSkills.prompt.indexOf("</conversation>")).toBeLessThan(withSkills.prompt.indexOf(PROMPT_SUGGESTION_SKILL_INSTRUCTION));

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

    // Rejects unlisted, uppercase, malformed, or disallowed /skill: and hallucinated /command outputs
    const allowedCommands = new Set(["plan", "readonly", "gate"]);
    expect(
      validatePromptSuggestion(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "/plan approve" }] },
        "review the plan",
        { allowedSkillNames: allowed, allowedCommands },
      ),
    ).toEqual({ ok: true, text: "/plan approve" });

    for (const bad of ["/skill:nonexistent", "/SKILL:review-code", "/skill:", "/skill:review-code", "/commit", "/test", "/PLAN approve", "/clear"]) {
      const opts =
        bad === "/skill:review-code"
          ? undefined
          : { allowedSkillNames: allowed, allowedCommands };
      expect(
        validatePromptSuggestion(
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: bad }] },
          "hi",
          opts,
        ),
      ).toEqual({ ok: false, abstained: false, retryable: false });
    }
  });

  it("extracts redacted last-turn action footprint, injects <session_state>, ranks >12 skills by relevance, and separates btw mode & stream options", () => {
    const secret = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
    const entries: PromptSuggestionEntryLike[] = [
      { type: "message", message: { role: "user", content: "Fix auth and run tests" } },
      {
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "c1", name: "edit", arguments: { path: "src/auth.ts\x1b[31m" } },
            { type: "toolCall", id: "c2", name: "bash", arguments: { command: `TOKEN=${secret} pnpm test` } },
            { type: "toolCall", id: "c3", name: "subagent", arguments: { agent: "reviewer" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "edit", isError: false, content: "raw edit output" } },
      { type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "bash", isError: true, content: "raw failing stack trace" } },
      { type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "subagent", isError: false, content: "raw review body" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Tests failed on token check." }] } },
    ];

    const footprint = extractLastTurnActionFootprint(entries);
    expect(footprint?.editedPaths).toEqual(["src/auth.ts"]);
    expect(footprint?.shellCommands[0]).toContain("(failed)");
    expect(footprint?.shellCommands[0]).not.toContain(secret);
    expect(footprint?.subagents).toEqual(["@reviewer"]);

    // 4th failing shell command beyond MAX_SHELL_COMMANDS still surfaces via failedTools
    const fourShellEntries: PromptSuggestionEntryLike[] = [
      { type: "message", message: { role: "user", content: "Run checks" } },
      {
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "s1", name: "bash", arguments: { command: "echo 1" } },
            { type: "toolCall", id: "s2", name: "bash", arguments: { command: "echo 2" } },
            { type: "toolCall", id: "s3", name: "bash", arguments: { command: "echo 3" } },
            { type: "toolCall", id: "s4", name: "bash", arguments: { command: "pnpm test" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "s1", toolName: "bash", isError: false, content: "" } },
      { type: "message", message: { role: "toolResult", toolCallId: "s2", toolName: "bash", isError: false, content: "" } },
      { type: "message", message: { role: "toolResult", toolCallId: "s3", toolName: "bash", isError: false, content: "" } },
      { type: "message", message: { role: "toolResult", toolCallId: "s4", toolName: "bash", isError: true, content: "" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Test failed." }] } },
    ];
    expect(extractLastTurnActionFootprint(fourShellEntries)?.failedTools).toEqual(["bash"]);

    // Codemode nestedCalls unwrap into accurate readOnly / editedPaths / shellCommands / failedTools footprints
    const readonlyCodemode: PromptSuggestionEntryLike[] = [
      { type: "message", message: { role: "user", content: "Inspect auth files" } },
      { type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "cm-ro", name: "codemode", arguments: { code: "await tools.read({ path: 'a.ts' });" } }] } },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "cm-ro",
          toolName: "codemode",
          isError: false,
          nestedCalls: { calls: [{ name: "read", arguments: { path: "src/a.ts" }, status: "ok" }, { name: "grep", arguments: { pattern: "auth" }, status: "ok" }] },
        },
      },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Reviewed." }] } },
    ];
    expect(extractLastTurnActionFootprint(readonlyCodemode)?.readOnly).toBe(true);

    const mutatingCodemode: PromptSuggestionEntryLike[] = [
      { type: "message", message: { role: "user", content: "Edit and test via codemode" } },
      { type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "cm-rw", name: "codemode", arguments: { code: "await tools.edit();" } }] } },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "cm-rw",
          toolName: "codemode",
          isError: false,
          nestedCalls: {
            calls: [
              { name: "edit", arguments: { path: "src/x.ts" }, status: "ok" },
              { name: "bash", arguments: { command: "pnpm test" }, status: "error" },
            ],
          },
        },
      },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Test failed." }] } },
    ];
    const cmFootprint = extractLastTurnActionFootprint(mutatingCodemode);
    expect(cmFootprint?.readOnly).toBe(false);
    expect(cmFootprint?.editedPaths).toEqual(["src/x.ts"]);
    expect(cmFootprint?.shellCommands).toEqual(["pnpm test (failed)"]);

    const builtMain = buildRecentConversationPromptFromEntries(entries, {
      mode: "main",
      sessionState: { planPhase: "reviewing", readonlyMode: true, lastGateBlocked: true, lastInvokedSkills: ["review-code"] },
      allowedCommands: new Set(["plan", "readonly", "gate"]),
    });
    expect(builtMain.prompt).toContain("<session_state>");
    expect(builtMain.prompt).toContain("plan_phase: reviewing");
    expect(builtMain.prompt).toContain("readonly_mode: on");
    expect(builtMain.prompt).toContain("last_gate: blocked");
    expect(builtMain.prompt).toContain("edited_files: src/auth.ts");
    expect(builtMain.prompt).toContain("last_skill: review-code");
    expect(builtMain.prompt).not.toContain("raw failing stack trace");
    expect(builtMain.prompt).not.toContain(secret);
    expect(builtMain.prompt).toContain("/plan");

    // Truncated multi-line PEM private keys in tool call arguments MUST be fully redacted before newline flattening
    const truncatedPem = [
      ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7SUGGESTKEY1A",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7SUGGESTKEY2B",
    ].join("\n");
    const pemEntries: PromptSuggestionEntryLike[] = [
      { type: "message", message: { role: "user", content: "Check key handling" } },
      {
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "p1", name: "edit", arguments: { path: `src/${truncatedPem}` } },
            { type: "toolCall", id: "p2", name: "bash", arguments: { command: `\n${truncatedPem}\necho ok` } },
            { type: "toolCall", id: "p3", name: "subagent", arguments: { agent: truncatedPem } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "p1", toolName: "edit", isError: false, content: "" } },
      { type: "message", message: { role: "toolResult", toolCallId: "p2", toolName: "bash", isError: false, content: "" } },
      { type: "message", message: { role: "toolResult", toolCallId: "p3", toolName: "subagent", isError: false, content: "" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Checked." }] } },
    ];
    const pemFootprint = extractLastTurnActionFootprint(pemEntries);
    const pemBuilt = buildRecentConversationPromptFromEntries(pemEntries, { mode: "main" });
    const serializedPemFootprint = JSON.stringify(pemFootprint);
    expect(serializedPemFootprint).not.toContain("MIIEvQIBAD");
    expect(serializedPemFootprint).not.toContain("SUGGESTKEY1A");
    expect(serializedPemFootprint).not.toContain("SUGGESTKEY2B");
    expect(pemBuilt.prompt).not.toContain("MIIEvQIBAD");
    expect(pemBuilt.prompt).not.toContain("SUGGESTKEY1A");
    expect(pemBuilt.prompt).not.toContain("SUGGESTKEY2B");
    expect(pemFootprint?.editedPaths[0]).toBe("src/[REDACTED:secret/pem-private-key]");

    // Lexical Top-3 high-threshold skill ranking rescues matching skills and excludes 0-score filler
    const manySkills = [
      ...Array.from({ length: 45 }, (_, i) => ({
        name: `aaa-unrelated-${String(i).padStart(2, "0")}`,
        description: "Unrelated filler skill for padding",
      })),
      { name: "write-plan", description: "编写实现方案与技术计划" },
      { name: "verify-runtime", description: "运行时验证代码测试与行为" },
    ];
    const rankedBlock = rankSkillsForSuggestion(manySkills, "请帮我写实现方案并运行测试验证代码");
    expect(rankedBlock).toContain("/skill:write-plan");
    expect(rankedBlock).toContain("/skill:verify-runtime");
    expect(rankedBlock).not.toContain("aaa-unrelated-00");
    expect(rankedBlock.split("\n").filter((l) => l.startsWith("- /skill:")).length).toBeLessThanOrEqual(PROMPT_SUGGESTION_SKILLS_TOP_K);
    expect(rankSkillsForSuggestion(manySkills, "hello world good morning")).toBe("");

    // BTW mode uses dedicated read-only instruction and omits skills/session_state/task_goal
    const builtBtw = buildRecentConversationPromptFromEntries(entries, {
      mode: "btw",
      availableSkills: manySkills,
      sessionState: { planPhase: "reviewing" },
      allowedCommands: new Set(["plan"]),
    });
    expect(builtBtw.prompt).toContain(PROMPT_SUGGESTION_BTW_INSTRUCTION);
    expect(builtBtw.prompt).not.toContain("<available_skills>");
    expect(builtBtw.prompt).not.toContain("<session_state>");
    expect(builtBtw.prompt).not.toContain("/plan");

    // Stream options: maxTokens set on non-reasoning, omitted on reasoning; disableContinuation always true
    const ac = new AbortController();
    expect(buildPromptSuggestionStreamOptions({ reasoning: false }, ac.signal)).toEqual({
      maxRetries: 0,
      signal: ac.signal,
      cacheRetention: "none",
      disableContinuation: true,
      maxTokens: PROMPT_SUGGESTION_MAX_OUTPUT_TOKENS,
    });
    expect(buildPromptSuggestionStreamOptions({ reasoning: true }, ac.signal)).toEqual({
      maxRetries: 0,
      signal: ac.signal,
      cacheRetention: "none",
      disableContinuation: true,
      reasoning: "minimal",
    });
  });

  it("redacts high-confidence secrets in <task_goal> and <conversation> BEFORE truncation", () => {
    const boundarySecret = `${"ghp"}_${"1234567890abcdefghijklmnopqrstuvwxyz1234"}`;
    const assistantSecret = `${"sk-proj"}-${"abcdefghijklmnopqrstuvwxyz1234567890ABCD"}`;
    // Place secret straddling the 280-char <task_goal> boundary AND the head/tail truncation boundary
    const goalWithStraddlingSecret = `${"a".repeat(264)} ${boundarySecret} trailing goal text`;
    const userWithStraddlingSecret = `${"x".repeat(1485)} ${boundarySecret} ${"y".repeat(1600)}`;
    const assistantWithSecret = `Here is the leaked key ${assistantSecret} and more text.`;

    const entries = [
      { type: "message", message: { role: "user", content: goalWithStraddlingSecret } },
      { type: "message", message: { role: "assistant", content: "ack 1", stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "turn 2" } },
      { type: "message", message: { role: "assistant", content: "ack 2", stopReason: "stop" } },
      { type: "message", message: { role: "user", content: "turn 3" } },
      { type: "message", message: { role: "assistant", content: "ack 3", stopReason: "stop" } },
      { type: "message", message: { role: "user", content: userWithStraddlingSecret } },
      { type: "message", message: { role: "assistant", content: assistantWithSecret, stopReason: "stop" } },
    ];

    const built = buildRecentConversationPromptFromEntries(entries, { mode: "main" });
    expect(built.hasContext).toBe(true);
    expect(built.prompt).not.toContain("ghp_1234567890");
    expect(built.prompt).not.toContain("sk-proj-abcdefgh");
    expect(built.prompt).toContain("[REDACTED");
  });

  it("cleans stray formatting safely, validates 1..3 multi-alternative suggestions, and tracks conversation anchor, LRU cache, and Mode A misses", () => {
    // CleanReply strips bullets, numbers, bold, quotes, and sentence-final periods while keeping git add . / ellipsis / multi-backticks
    expect(cleanSuggestionLine("1. **Run pnpm test.**")).toBe("Run pnpm test");
    expect(cleanSuggestionLine("- “提交这次改动。”")).toBe("提交这次改动");
    expect(cleanSuggestionLine("git add .")).toBe("git add .");
    expect(cleanSuggestionLine("Keep debugging...")).toBe("Keep debugging...");
    expect(cleanSuggestionLine("`pnpm test` and `pnpm build`")).toBe("`pnpm test` and `pnpm build`");

    // Multi-candidate parser: drops colon preamble, strips list markers, deduplicates, filters fillers & disallowed commands, caps at 3
    const parsed = validatePromptSuggestions(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: [
              "Next steps:",
              "1. Run pnpm test.",
              "- run pnpm test",
              "2. thanks",
              "3. /clear",
              "4. **Commit the fix**",
              "5. /plan approve",
              "6. Extra fourth candidate",
            ].join("\n"),
          },
        ],
      },
      "update auth",
      { allowedCommands: new Set(["plan"]) },
    );
    expect(parsed).toEqual({ ok: true, texts: ["Run pnpm test", "Commit the fix", "/plan approve"] });

    // First-line abstention aborts ALL candidates cleanly without retry
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "NO_PREDICTION\nRun pnpm test" }] },
        "hi",
      ),
    ).toEqual({ ok: false, abstained: true, retryable: false });

    // Rejects fenced code blocks, assistant-voice prose, and runaway multi-line replies as retryable so Mode A falls back cleanly to Mode B
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "```ts\nconst x = 1;\n```" }] },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Sure, here is the fix:\nLet me update src/auth.ts" }] },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "I've reviewed the diff and looks solid" }] },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "好的，我来帮你修复这个问题" }] },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });
    for (const assistantConfused of [
      "Sure. I'll check src/auth.ts",
      "Sure. Let me fix that",
      "好的！我来帮你修复这个问题",
      "好的。我来帮你检查",
      "Sure!\nI'll check src/auth.ts and fix the edge case.",
      "OK!\nLet me check src/auth.ts.",
      "好的！\n我来帮你检查 auth.ts。",
      "Got it.\nLet me check src/auth.ts right away.",
      "明白了。\n我来帮你排查 auth.ts 的边界问题。",
      `收到。\n${"x".repeat(130)}`,
      `好的！\n${"x".repeat(130)}`,
    ]) {
      expect(
        validatePromptSuggestions(
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: assistantConfused }] },
          "fix auth",
        ),
      ).toEqual({ ok: false, abstained: false, retryable: true });
    }
    expect(
      validatePromptSuggestions(
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "a\nb\nc\nd\ne\nf\ng\nh\ni" }],
        },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });
    expect(
      validatePromptSuggestions(
        {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: `${"x".repeat(130)}\nRun pnpm test`,
            },
          ],
        },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });

    // formatInlineGhostLine: never leaks raw "[0m" SGR fragments or overflows width at available === 1 or typedWidth >= contentWidth
    const theme = { fg: (_c: string, t: string) => `\x1b[2m${t}\x1b[0m` };
    for (const sample of [
      { typed: "abcdefghi", suffix: "jklmnop", innerWidth: 10 }, // available === 1 (ASCII)
      { typed: "abcdefghi", suffix: "测试文本", innerWidth: 10 }, // available === 1 (CJK)
      { typed: "abcde", suffix: "fghijklmnop", innerWidth: 10 }, // available === 5
      { typed: "abcdefghijkl", suffix: "more", innerWidth: 10 }, // typedWidth > contentWidth
    ]) {
      const line = formatInlineGhostLine({ ...sample, paddingX: 0, focused: true, theme });
      const plain = stripTerminalSequences(line);
      expect(plain).not.toContain("[0m");
      expect(visibleWidth(plain)).toBeLessThanOrEqual(sample.innerWidth);
    }

    // Prefix matching disambiguates multi-candidates by typed prefix
    expect(matchPrefixSuggestionInList(["Run pnpm test", "Commit the fix"], "")).toEqual({
      fullText: "Run pnpm test",
      suffix: "Run pnpm test",
      index: 0,
      total: 2,
    });
    expect(matchPrefixSuggestionInList(["Run pnpm test", "Commit the fix"], "Com")).toEqual({
      fullText: "Commit the fix",
      suffix: "mit the fix",
      index: 1,
      total: 2,
    });
    expect(matchPrefixSuggestionInList(["Run pnpm test", "Commit the fix"], "Commit the fix")).toBeUndefined();
    expect(matchPrefixSuggestionInList(["Run pnpm test", "Commit the fix"], "   ")).toBeUndefined();

    // Conversation anchor ignores trailing custom/usage entries and updates on new conversational turns
    const baseEntries = [
      { type: "message", id: "u1", message: { role: "user", content: "Fix bug" } },
      { type: "message", id: "a1", message: { role: "assistant", content: "Fixed." } },
    ];
    const withCustom = [...baseEntries, { type: "custom", customType: "tea-usage", data: { tokens: 100 } }];
    expect(resolveConversationAnchor(baseEntries, "leaf-1")).toBe(resolveConversationAnchor(withCustom, "leaf-2"));
    const nextTurn = [...withCustom, { type: "message", id: "u2", message: { role: "user", content: "Test it" } }];
    expect(resolveConversationAnchor(nextTurn, "leaf-3")).not.toBe(resolveConversationAnchor(baseEntries, "leaf-1"));

    // PromptSuggestionResultCache: TTL expiry, LRU eviction, and answered-text retirement
    const cache = new PromptSuggestionResultCache({ ttlMs: 1_000, maxEntries: 2 });
    cache.set("scope-1", "s1", "a1", ["Run tests"], 100);
    cache.set("scope-1", "s1", "a2", ["Commit"], 200);
    expect(cache.get("scope-1", "s1", "a1", 500)).toEqual(["Run tests"]); // refreshes a1
    cache.set("scope-1", "s1", "a3", ["Build"], 600); // evicts oldest (a2)
    expect(cache.get("scope-1", "s1", "a2", 700)).toBeUndefined();
    expect(cache.get("scope-1", "s1", "a1", 700)).toEqual(["Run tests"]);
    expect(cache.get("scope-1", "s1", "a1", 1_200)).toBeUndefined(); // expired (> 1000ms)
    cache.retire("scope-1", "s1", "a3");
    expect(cache.get("scope-1", "s1", "a3", 700)).toBeUndefined();

    // ModeACacheMissTracker: ignores small prefixes, trips after 2 misses >= 4k, resets on cacheRead > 0
    const tracker = new ModeACacheMissTracker();
    tracker.record("m/1", { input: 2_000, cacheRead: 0 }, 2_000);
    tracker.record("m/1", { input: 2_000, cacheRead: 0 }, 2_000);
    expect(tracker.isBypassed("m/1")).toBe(false);
    tracker.record("m/1", { input: 6_000, cacheRead: 0 }, 6_000);
    expect(tracker.isBypassed("m/1")).toBe(false);
    tracker.record("m/1", { input: 6_000, cacheRead: 4_000 }, 6_000); // cache hit resets streak
    tracker.record("m/1", { input: 6_000, cacheRead: 0 }, 6_000);
    expect(tracker.isBypassed("m/1")).toBe(false);
    tracker.record("m/1", { input: 6_000, cacheRead: 0 }, 6_000);
    expect(tracker.isBypassed("m/1")).toBe(true);
  });

  it("hardens preamble sanitization, asymmetric quotes, and non-finite maxCandidates in validatePromptSuggestions", () => {
    // ANSI/BiDi/bold-wrapped assistant-voice colon preambles are rejected as retryable rather than stripped
    expect(
      validatePromptSuggestions(
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "\x1b[1mSure, here is the fix:\x1b[0m\nRun pnpm test" }],
        },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });
    expect(
      validatePromptSuggestions(
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "**Let me check:**\nRun pnpm test" }],
        },
        "fix auth",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });

    // Neutral bold/ANSI-styled colon preamble is cleanly stripped
    expect(
      validatePromptSuggestions(
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "**Next steps:**\n1. Run pnpm test" }],
        },
        "fix auth",
      ),
    ).toEqual({ ok: true, texts: ["Run pnpm test"] });

    // Unbalanced asymmetric smart quotes are preserved rather than mangled
    expect(cleanSuggestionLine("“foo “bar”")).toBe("“foo “bar”");

    // Non-finite maxCandidates falls back to default cap (3) and keeps runaway-line guard active
    const fourValid = ["Run pnpm test", "Run pnpm build", "Review git diff", "Deploy staging"].join("\n");
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: fourValid }] },
        "fix auth",
        { maxCandidates: Number.NaN },
      ),
    ).toEqual({ ok: true, texts: ["Run pnpm test", "Run pnpm build", "Review git diff"] });
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "a\nb\nc\nd\ne\nf\ng\nh\ni" }] },
        "fix auth",
        { maxCandidates: Number.POSITIVE_INFINITY },
      ),
    ).toEqual({ ok: false, abstained: false, retryable: true });
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: fourValid }] },
        "fix auth",
        { maxCandidates: 2.9 },
      ),
    ).toEqual({ ok: true, texts: ["Run pnpm test", "Run pnpm build"] });
  });

  it("allows contextually meaningful short replies, rejects pure closing chatter/meta-leaks/multi-sentence walls/duplicates without Mode B retry, and bypasses Mode A on high thinkingLevel", () => {
    // Contextually meaningful natural short replies now pass cleanly (no false validator rejection or Mode A -> B retry)
    for (const naturalShort of [
      "继续",
      "好的",
      "好",
      "总结一下",
      "详细讲讲",
      "检查一下有没有问题",
      "看看还有没有其他风险吗",
      "帮我优化一下代码",
      "Continue",
      "OK",
      "Looks good",
      "Summarize this",
      "Check for any other issues",
      "Sure, go ahead",
      "好的，按方案 A 改",
    ]) {
      expect(
        validatePromptSuggestions(
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: naturalShort }] },
          "fix auth",
        ),
      ).toEqual({ ok: true, texts: [naturalShort] });
    }

    // Pure closing chatter, meta-prompt leaks, multi-sentence walls, and disallowed slash commands reject WITHOUT Mode B retry
    for (const nonRetryable of [
      "谢谢",
      "多谢",
      "再见",
      "收到",
      "明白了",
      "不用了",
      "先这样",
      "好的，谢谢",
      "谢谢，好的",
      "好的，先这样",
      "先这样，好的",
      "ok thanks",
      "thanks, ok",
      "ok got it",
      "got it, ok",
      "You could ask: check auth.ts edge cases",
      "你可以问：auth.ts 的空输入怎么处理",
      "建议提问：排查同类问题",
      "先查第一个点。再改第二个点。最后跑第三个点。",
      "/commit",
      "/skill:disabled-skill",
    ]) {
      expect(
        validatePromptSuggestions(
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: nonRetryable }] },
          "fix auth",
          { allowedSkillNames: new Set(["review-code"]), allowedCommands: new Set(["plan"]) },
        ),
      ).toEqual({ ok: false, abstained: false, retryable: false });
    }

    // Concrete grounded prompts (including TS/code operators `?:`, `?.`, `??`, `!`, `!==`) pass cleanly
    for (const valid of [
      "先别改代码，查下 truncate_human 所有调用方有没有漏掉测试模块",
      "Check mode?: string and model?: string in config-schema.ts",
      "Does x?.a ?? y?.b handle undefined?",
      "Check why !a && !b skips validation and audit a !== b edge cases",
    ]) {
      expect(
        validatePromptSuggestions(
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: valid }] },
          "修一下 impact 分类",
        ),
      ).toEqual({ ok: true, texts: [valid] });
    }

    // Benign multi-line meta-headers strip cleanly while single-line meta-label leaks stay rejected
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Next prompt:\nCheck auth.ts edge cases" }] },
        "fix auth",
      ),
    ).toEqual({ ok: true, texts: ["Check auth.ts edge cases"] });
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "建议提问：\n查下 auth.ts 边界" }] },
        "fix auth",
      ),
    ).toEqual({ ok: true, texts: ["查下 auth.ts 边界"] });

    // skillQuery excludes - last_skill: and synthetic <session_state> prose so lastInvokedSkills and state labels never self-trigger skills
    const lastSkillTurn = buildRecentConversationPromptFromEntries(
      [
        { type: "message", message: { role: "user", content: "Check prefix and suffix handling" } },
        { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Handled." }] } },
      ],
      {
        mode: "main",
        availableSkills: [
          { name: "review-code", description: "P0/P1/P2 review" },
          { name: "write-plan", description: "Plan authoring" },
          { name: "fix", description: "Quick fix helper" },
          { name: "auto", description: "Autonomous loop" },
        ],
        sessionState: {
          planPhase: "planning",
          activeWorkflowRun: true,
          lastInvokedSkills: ["review-code"],
        },
      },
    );
    expect(lastSkillTurn.prompt).not.toContain("<available_skills>");
    expect(lastSkillTurn.skillQuery).not.toContain("last_skill");
    expect(lastSkillTurn.skillQuery).not.toContain("plan_phase");

    // Word-boundary exact match rejects substring collisions ("fix" in "prefix", "auto" in "automatic", "note" in "denoted")
    expect(
      rankSkillsForSuggestion(
        [
          { name: "fix", description: "Patch helper" },
          { name: "auto", description: "Loop runner" },
          { name: "note", description: "Journal keeper" },
        ],
        "automatic prefix denoted by suffix",
      ),
    ).toBe("");

    // Polite-prefix duplicate of latest user prompt is rejected without Mode B retry
    expect(
      validatePromptSuggestions(
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "请帮我运行 pnpm test" }] },
        "运行 pnpm test",
      ),
    ).toEqual({ ok: false, abstained: false, retryable: false });

    // Mode A instruction sanitizes allowedCommands consistently with Mode B
    const freshSnap = {
      sessionId: "sess-low",
      modelKey: "anthropic/claude-sonnet-4-5",
      thinkingLevel: "low",
      capturedAtMs: Date.now(),
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "fix bug" },
        { role: "assistant", content: [{ type: "text", text: "fixed" }] },
      ],
    };
    const lowPlan = resolveSamePrefixSuggestionPlan({
      snapshot: freshSnap,
      modelSource: "session",
      sessionModel: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000, reasoning: true },
      targetModel: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000, reasoning: true },
      sessionId: "sess-low",
      thinkingLevel: "low",
      allowedCommands: new Set(["plan", "bad cmd", "readonly"]),
    });
    expect(lowPlan.ok).toBe(true);
    if (lowPlan.ok) {
      expect(lowPlan.plan.instructionText).toContain("ONLY one of: /plan, /readonly (never invent other /commands).");
      expect(lowPlan.plan.instructionText).not.toContain("bad cmd");
      expect(lowPlan.plan.instructionText).not.toContain("badcmd");
    }

    // Mode A bypasses reasoning models at high/xhigh/max thinkingLevel so suggestions route to fast minimal Mode B
    const highSnap = {
      ...freshSnap,
      sessionId: "sess-hi",
      modelKey: "anthropic/claude-opus-4-6",
      thinkingLevel: "high",
    };
    expect(
      resolveSamePrefixSuggestionPlan({
        snapshot: highSnap,
        modelSource: "session",
        sessionModel: { provider: "anthropic", id: "claude-opus-4-6", contextWindow: 200_000, reasoning: true },
        targetModel: { provider: "anthropic", id: "claude-opus-4-6", contextWindow: 200_000, reasoning: true },
        sessionId: "sess-hi",
        thinkingLevel: "high",
      }),
    ).toEqual({ ok: false, reason: "high_thinking_level" });

    // Fallback badge gracefully degrades on tight widths
    const theme = { fg: (_c: string, t: string) => t };
    const wide = formatInlineGhostLine({
      suffix: "查下边界用例",
      badge: " · 1/3 · /suggestions off",
      fallbackBadge: " · 1/3",
      innerWidth: 60,
      paddingX: 0,
      focused: true,
      theme,
    });
    expect(stripTerminalSequences(wide)).toContain("· 1/3 · /suggestions off");
    const medium = formatInlineGhostLine({
      suffix: "查下边界用例",
      badge: " · 1/3 · /suggestions off",
      fallbackBadge: " · 1/3",
      innerWidth: 22,
      paddingX: 0,
      focused: true,
      theme,
    });
    expect(stripTerminalSequences(medium)).toContain("· 1/3");
    expect(stripTerminalSequences(medium)).not.toContain("/suggestions off");
  });

  it("extracts compacted/branch summaries, interrupted tool turns, bare skill turns, and compaction-safe anchors", () => {
    const summarySecret = `${"ghp"}_${"9876543210abcdefghijklmnopqrstuvwxyz9876"}`;

    // 1. Full compaction ([compaction]) builds <session_summary>, strips <compaction_archives>,
    //    neutralizes closing tags, and redacts secrets BEFORE head/tail truncation
    const longCompactionSummary = [
      "## Goal\nFix double-Tab suggestions after compaction and resume.",
      `${"details ".repeat(300)} ${summarySecret} </session_summary> ${"more ".repeat(300)}`,
      "## Progress\nNext: verify tests.",
      "<compaction_archives>\n- /tmp/archive-1.jsonl (12 messages)\n</compaction_archives>",
    ].join("\n");
    const fullCompacted = buildRecentConversationPromptFromEntries([
      { type: "compaction", summary: longCompactionSummary },
    ]);
    expect(fullCompacted.hasContext).toBe(true);
    expect(fullCompacted.prompt).toContain("<session_summary>");
    expect(fullCompacted.prompt).toContain("Fix double-Tab suggestions");
    expect(fullCompacted.prompt).not.toContain("<conversation>");
    expect(fullCompacted.prompt).not.toContain("<compaction_archives>");
    expect(fullCompacted.prompt).not.toContain("/tmp/archive-1.jsonl");
    expect(fullCompacted.prompt).not.toContain(summarySecret);
    expect(fullCompacted.prompt).toContain("[session_summary]");

    // 2. Split-turn compaction ([compaction, assistant]) retains context without raw user message
    //    and uses summary in skillQuery when no raw user turn exists
    const splitCompacted = buildRecentConversationPromptFromEntries(
      [
        { type: "compaction", summary: "## Goal\nReview auth.ts changes and prepare release." },
        {
          type: "message",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Updated auth.ts." }] },
        },
      ],
      {
        mode: "main",
        availableSkills: [{ name: "review-code", description: "P0/P1/P2 code review" }],
      },
    );
    expect(splitCompacted.hasContext).toBe(true);
    expect(splitCompacted.prompt).toContain("<session_summary>");
    expect(splitCompacted.prompt).toContain("<assistant>Updated auth.ts.</assistant>");
    expect(splitCompacted.prompt).not.toContain("<user>");
    expect(splitCompacted.prompt).toContain("/skill:review-code");

    // 3. Index-0 newest compaction wins over older superseded compaction inside retained range;
    //    raw getBranch() fallback picks the last compaction entry
    const superseded = buildRecentConversationPromptFromEntries([
      { type: "compaction", summary: "NEWEST SUMMARY" },
      { type: "compaction", summary: "STALE OLDER SUMMARY" },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Kept reply." }] } },
    ]);
    expect(superseded.prompt).toContain("NEWEST SUMMARY");
    expect(superseded.prompt).not.toContain("STALE OLDER SUMMARY");

    const rawBranch = buildRecentConversationPromptFromEntries([
      { type: "message", message: { role: "user", content: "old turn" } },
      { type: "compaction", summary: "OLDER BRANCH COMPACTION" },
      { type: "compaction", summary: "LATEST BRANCH COMPACTION" },
    ]);
    expect(rawBranch.prompt).toContain("LATEST BRANCH COMPACTION");
    expect(rawBranch.prompt).not.toContain("OLDER BRANCH COMPACTION");

    // 4. Branch summary alone and interrupted tool turn have context; empty / lone user stay false
    const branchSum = buildRecentConversationPromptFromEntries([
      { type: "branch_summary", summary: "Explored approach A; switching to approach B." },
    ]);
    expect(branchSum.hasContext).toBe(true);
    expect(branchSum.prompt).toContain("Explored approach A");

    const interruptedTool = buildRecentConversationPromptFromEntries([
      { type: "message", message: { role: "user", content: "Run tests and fix failures" } },
      {
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pnpm test" } }],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", isError: true, content: "fail" } },
    ]);
    expect(interruptedTool.hasContext).toBe(true);
    expect(interruptedTool.prompt).toContain("<user>Run tests and fix failures</user>");
    expect(interruptedTool.prompt).not.toContain("<assistant></assistant>");
    expect(interruptedTool.prompt).toContain("pnpm test (failed)");

    expect(buildRecentConversationPromptFromEntries([]).hasContext).toBe(false);
    expect(
      buildRecentConversationPromptFromEntries([{ type: "message", message: { role: "user", content: "hello" } }]).hasContext,
    ).toBe(false);

    // 5. Bare Pi-native <skill name="..."> user turn falls back to /skill:<name> instead of empty user text
    const bareSkill = buildRecentConversationPromptFromEntries([
      { type: "message", message: { role: "user", content: '<skill name="review-code" location="/x/SKILL.md">body</skill>' } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Reviewed." }] } },
    ]);
    expect(bareSkill.hasContext).toBe(true);
    expect(bareSkill.latestUserText).toBe("/skill:review-code");
    expect(bareSkill.prompt).not.toContain("<skill ");

    // 6. resolveConversationAnchor stays stable across trailing custom/usage after compaction or branch_summary
    //    and never collides between pre-compaction [u1, a1] and split-turn post-compaction [compaction, a1]
    const preCompactAnchor = resolveConversationAnchor(
      [
        { type: "message", id: "u1", message: { role: "user", content: "Fix bug" } },
        { type: "message", id: "a1", message: { role: "assistant", content: "Fixed." } },
      ],
      "a1",
    );
    const splitCompactAnchor = resolveConversationAnchor(
      [
        { type: "compaction", id: "c1", summary: "summary" },
        { type: "message", id: "a1", message: { role: "assistant", content: "Fixed." } },
      ],
      "c1",
    );
    expect(splitCompactAnchor).not.toBe(preCompactAnchor);
    expect(splitCompactAnchor).toBe("compaction:c1|1:a1");

    const fullCompactBase = resolveConversationAnchor([{ type: "compaction", id: "c1", summary: "summary" }], "c1");
    const fullCompactWithTrailing = resolveConversationAnchor(
      [
        { type: "compaction", id: "c1", summary: "summary" },
        { type: "custom", customType: "tea-compaction-cache-watermark" },
        { type: "usage" },
      ],
      "usage-99",
    );
    expect(fullCompactBase).toBe("compaction:c1|0");
    expect(fullCompactWithTrailing).toBe(fullCompactBase);

    const branchSumAnchor = resolveConversationAnchor([{ type: "branch_summary", id: "bs1", summary: "branch" }], "bs1");
    const branchSumTrailing = resolveConversationAnchor(
      [{ type: "branch_summary", id: "bs1", summary: "branch" }, { type: "usage" }],
      "usage-100",
    );
    expect(branchSumAnchor).toBe("1:bs1");
    expect(branchSumTrailing).toBe(branchSumAnchor);
  });
});
