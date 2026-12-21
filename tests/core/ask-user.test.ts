import { describe, expect, it } from "vitest";
import { formatAskUserModelResult, formatOptionDisplayLabel } from "../../src/core/ask-user/format.js";
import { AskUserPanelState } from "../../src/core/ask-user/panel-state.js";
import {
  ASK_USER_MAX_TEXT_LENGTH,
  type NormalizedAskUserRequest,
  normalizeAskUserRequest,
  sanitizeAskUserText,
} from "../../src/core/ask-user/schema.js";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
} from "../../src/core/subagent/subagent-isolation.js";

function makeSampleRequest(): NormalizedAskUserRequest {
  const parsed = normalizeAskUserRequest({
    title: "Project Setup",
    questions: [
      {
        id: "auth",
        header: "Auth",
        question: "Which authentication method should we support first?",
        description: "Controls login UX and credential storage.",
        options: [
          { id: "apikey", label: "API Key", description: "Simpler for scripts" },
          { id: "oauth", label: "OAuth2", description: "Browser login flow", recommended: true },
        ],
      },
      {
        id: "features",
        header: "Features",
        question: "Which extras should be enabled?",
        selectionMode: "multiple",
        options: [
          { id: "cache", label: "Cache" },
          { id: "metrics", label: "Metrics" },
          { id: "audit", label: "Audit Log" },
        ],
      },
    ],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.request;
}

describe("ask_user schema normalization and sanitization", () => {
  it("normalizes canonical questions, default IDs, duplicate IDs, and legacy wrappers", () => {
    const res = normalizeAskUserRequest({
      title: " \x1b[31mSetup\x1b[0m\r\n",
      steps: {
        item: [
          {
            id: "dup",
            question: "Pick one?",
            multiSelect: "true",
            options: {
              item: [
                { id: "same", label: "First", recommended: "true" },
                { id: "same", label: "Second", recommended: "false" },
              ],
            },
          },
          {
            id: "dup",
            question: "Pick another?",
            options: [{ label: "Alpha" }, { label: "Beta" }],
          },
        ],
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.request.title).toBe("Setup");
    expect(res.request.questions).toHaveLength(2);
    expect(res.request.questions[0]!.id).toBe("dup");
    expect(res.request.questions[0]!.selectionMode).toBe("multiple");
    expect(res.request.questions[0]!.options.map((o) => o.id)).toEqual(["same", "same_2"]);
    expect(res.request.questions[0]!.options[0]!.recommended).toBe(true);
    expect(res.request.questions[0]!.options[1]!.recommended).toBe(false);
    expect(res.request.questions[1]!.id).toBe("dup_2");
    expect(res.request.questions[1]!.options.map((o) => o.id)).toEqual(["opt1", "opt2"]);
  });

  it("supports flat single-question input and strips ANSI / control sequences", () => {
    const res = normalizeAskUserRequest({
      question: "Deploy \x1b]8;;https://evil.test\x07now\x1b]8;;\x07?\x00",
      options: [
        { label: "\x1b[1mYes\x1b[0m" },
        { label: "Later\tplease" },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.request.questions[0]!.question).toBe("Deploy now?");
    expect(res.request.questions[0]!.options.map((o) => o.label)).toEqual(["Yes", "Later please"]);
    expect(sanitizeAskUserText("a\r\nb\x07c\u009b31m\u202espoof\u2066")).toBe("a bc31mspoof");
  });

  it("rejects invalid question counts, option counts, and empty fields", () => {
    expect(normalizeAskUserRequest(null).ok).toBe(false);
    expect(normalizeAskUserRequest({ questions: [] }).ok).toBe(false);
    expect(
      normalizeAskUserRequest({
        questions: Array.from({ length: 5 }, (_, i) => ({
          question: `Q${i + 1}`,
          options: [{ label: "A" }, { label: "B" }],
        })),
      }).ok,
    ).toBe(false);
    expect(
      normalizeAskUserRequest({
        questions: [{ question: "Too few", options: [{ label: "Only one" }] }],
      }).ok,
    ).toBe(false);
    expect(
      normalizeAskUserRequest({
        questions: [{ question: "   ", options: [{ label: "A" }, { label: "B" }] }],
      }).ok,
    ).toBe(false);
    expect(
      normalizeAskUserRequest({
        questions: [{ question: "Blank label", options: [{ label: "A" }, { label: "\x1b[31m  \x1b[0m" }] }],
      }).ok,
    ).toBe(false);
  });

  it("avoids duplicating (Recommended) suffix in display labels", () => {
    expect(formatOptionDisplayLabel("OAuth2", true)).toBe("OAuth2 (Recommended)");
    expect(formatOptionDisplayLabel("OAuth2 (Recommended)", true)).toBe("OAuth2 (Recommended)");
    expect(formatOptionDisplayLabel("API Key", false)).toBe("API Key");
  });
});

describe("AskUserPanelState interactive state machine", () => {
  it("defaults single-select cursor to the recommended option and submits single question on Enter", () => {
    const req = normalizeAskUserRequest({
      questions: [
        {
          question: "Mode?",
          options: [
            { label: "Fast" },
            { label: "Balanced", recommended: true },
          ],
        },
      ],
    });
    if (!req.ok) throw new Error(req.error);
    const state = new AskUserPanelState(req.request);
    expect(state.snapshot.cursorIndex).toBe(1);
    const outcome = state.handleInput("\r");
    expect(outcome).toEqual({
      kind: "submitted",
      answers: [
        {
          questionId: "q1",
          question: "Mode?",
          selectedOptionIds: ["opt2"],
          selectedLabels: ["Balanced"],
        },
      ],
    });
  });

  it("supports multi-question flow, multi-select + Other custom text, and Tab revision before auto-submit", () => {
    const state = new AskUserPanelState(makeSampleRequest());
    // Step 1: default cursor is on recommended OAuth2 (index 1). Press '1' to pick API Key -> moves to step 2.
    expect(state.handleInput("1")).toBeNull();
    expect(state.snapshot.stepIndex).toBe(1);
    expect(state.snapshot.answers.get("auth")?.selectedLabels).toEqual(["API Key"]);

    // Navigate back to step 1 via Shift+Tab and change to OAuth2 (index 1 -> press down then Enter)
    expect(state.handleInput("\x1b[Z")).toBeNull();
    expect(state.snapshot.stepIndex).toBe(0);
    expect(state.snapshot.cursorIndex).toBe(0);
    expect(state.handleInput("\x1b[B")).toBeNull(); // down -> OAuth2
    expect(state.handleInput("\r")).toBeNull(); // commits OAuth2 and advances to unanswered step 2
    expect(state.snapshot.stepIndex).toBe(1);

    // Step 2 (multi-select): toggle option 1 (Cache) via '1' and option 3 (Audit Log) via '3', then open Other via 'o'
    expect(state.handleInput("1")).toBeNull();
    expect(state.handleInput("3")).toBeNull();
    expect(state.handleInput("o")).toBeNull();
    expect(state.snapshot.mode).toBe("text");

    // Enter custom text via bracketed paste + editing
    expect(state.handleInput("\x1b[200~Custom SSO\x1b[201~")).toBeNull();
    const outcome = state.handleInput("\r");
    expect(outcome?.kind).toBe("submitted");
    if (outcome?.kind !== "submitted") return;
    expect(outcome.answers).toEqual([
      {
        questionId: "auth",
        header: "Auth",
        question: "Which authentication method should we support first?",
        selectedOptionIds: ["oauth"],
        selectedLabels: ["OAuth2"],
      },
      {
        questionId: "features",
        header: "Features",
        question: "Which extras should be enabled?",
        selectedOptionIds: ["cache", "audit"],
        selectedLabels: ["Cache", "Audit Log"],
        customText: "Custom SSO",
      },
    ]);
  });

  it("handles readline editing, CJK/emoji cursor movement, and max length cap in Other text mode", () => {
    const req = normalizeAskUserRequest({
      questions: [{ question: "Name?", options: [{ label: "A" }, { label: "B" }] }],
    });
    if (!req.ok) throw new Error(req.error);
    const state = new AskUserPanelState(req.request);
    state.handleInput("o");
    state.handleInput("你好🚀world");
    state.handleInput("\x1b[D"); // left over 'd'
    state.handleInput("\x7f"); // backspace removes 'l' -> "你好🚀word"
    state.handleInput("\x01"); // Ctrl+A -> home
    state.handleInput("\x1b[C"); // right over '你'
    state.handleInput("\x1b[C"); // right over '好'
    state.handleInput("\x1b[3~"); // Delete removes whole surrogate pair '🚀'
    expect(state.snapshot.textDraft).toBe("你好word");

    // Ctrl+U clears to start, Ctrl+K clears to end, Ctrl+W deletes word
    state.handleInput("\x05"); // Ctrl+E -> end
    state.handleInput(" extra");
    state.handleInput("\x17"); // Ctrl+W -> removes "extra"
    expect(state.snapshot.textDraft).toBe("你好word ");
    state.handleInput("\x15"); // Ctrl+U -> clears line
    expect(state.snapshot.textDraft).toBe("");

    // Exceed max length with surrogate pair at boundary
    state.handleInput("a".repeat(ASK_USER_MAX_TEXT_LENGTH - 1));
    state.handleInput("🚀");
    expect(state.snapshot.textDraft.length).toBe(ASK_USER_MAX_TEXT_LENGTH - 1);

    // Esc exits text mode preserving draft
    expect(state.handleInput("\x1b")).toBeNull();
    expect(state.snapshot.mode).toBe("options");
    expect(state.hasAnyProgress()).toBe(true);
  });

  it("cancels immediately on Esc when untouched, confirms Esc when progress exists, and always cancels on Ctrl+C", () => {
    const cleanState = new AskUserPanelState(makeSampleRequest());
    expect(cleanState.handleInput("\x1b")).toEqual({ kind: "cancelled" });

    const dirtyState = new AskUserPanelState(makeSampleRequest());
    dirtyState.handleInput("1"); // answered step 1
    expect(dirtyState.handleInput("\x1b")).toBeNull();
    expect(dirtyState.snapshot.confirmCancel).toBe(true);
    // Esc inside confirm resumes answering
    expect(dirtyState.handleInput("\x1b")).toBeNull();
    expect(dirtyState.snapshot.confirmCancel).toBe(false);
    // Esc again -> Enter confirms cancel
    expect(dirtyState.handleInput("\x1b")).toBeNull();
    expect(dirtyState.handleInput("\r")).toEqual({ kind: "cancelled" });

    const ctrlCState = new AskUserPanelState(makeSampleRequest());
    ctrlCState.handleInput("1");
    expect(ctrlCState.handleInput("\x03")).toEqual({ kind: "cancelled" });

    // Multi-chunk bracketed paste strips trailing \x1b[201~ and embedded CSI/OSC sequences cleanly
    const pasteState = new AskUserPanelState(makeSampleRequest());
    pasteState.handleInput("o");
    pasteState.handleInput("\x1b[200~\x1b[31mhello\x1b[0m ");
    pasteState.handleInput("\x1b]8;;https://example.test\x07world\x1b]8;;\x07\x1b[201~");
    expect(pasteState.snapshot.textDraft).toBe("hello world");

    // Empty Other... Enter on multi-select commits already-checked options instead of silently ignoring Enter
    const multiState = new AskUserPanelState(makeSampleRequest());
    multiState.handleInput("1"); // answer step 0 -> step 1 (multi-select)
    multiState.handleInput("1"); // toggle option 0 (Cache)
    multiState.handleInput("o"); // enter Other... text mode
    const committed = multiState.handleInput("\r");
    expect(committed?.kind).toBe("submitted");
    if (committed?.kind === "submitted") {
      expect(committed.answers[1]?.selectedOptionIds).toEqual(["cache"]);
    }
  });
});

describe("ask_user result formatting and subagent/btw isolation", () => {
  it("formats submitted, cancelled, ui_unavailable, and aborted results clearly", () => {
    const req = makeSampleRequest();
    const submitted = formatAskUserModelResult(req, {
      kind: "submitted",
      answers: [
        {
          questionId: "auth",
          header: "Auth",
          question: "Which authentication method should we support first?",
          selectedOptionIds: ["oauth"],
          selectedLabels: ["OAuth2"],
        },
      ],
    });
    expect(submitted.details.status).toBe("submitted");
    expect(submitted.text).toContain("Auth (Which authentication method should we support first?): OAuth2");

    const cancelled = formatAskUserModelResult(req, { kind: "cancelled" });
    expect(cancelled.details.status).toBe("cancelled");
    expect(cancelled.text).toContain("cancelled");

    const unavailable = formatAskUserModelResult(req, { kind: "ui_unavailable" });
    expect(unavailable.details.status).toBe("ui_unavailable");
    expect(unavailable.text).toContain("plain text");

    const aborted = formatAskUserModelResult(req, { kind: "aborted" });
    expect(aborted.details.status).toBe("aborted");
  });

  it("excludes ask_user from all subagent and /btw isolation tool lists", () => {
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("ask_user");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("ask_user");
  });
});
