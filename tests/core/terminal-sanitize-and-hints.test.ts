import { describe, expect, it, vi } from "vitest";
import {
  hasUnsafeTerminalChars,
  sanitizeTerminalInlineText,
  sanitizeTerminalMultilineText,
  stripAllTerminalEscapes,
} from "../../src/core/guard/terminal-sanitize.js";
import {
  type ActionHintItem,
  type ActionHintTheme,
  computeBoundedListWindow,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  makeToggleableLinesComponent,
  renderFittedActionHints,
  renderFittedActionHintsWithHits,
  resolveAdaptivePanelViewport,
  resolveListNavigationIndex,
  resolvePositiveTerminalRows,
} from "../../src/core/tui/action-hint.js";
import { registerGateMessageRenderers } from "../../src/extensions/guard/gate-message-renderer.js";
import { SKILL_INVOCATION_MESSAGE_TYPE, registerSkillInvocationRenderer } from "../../src/extensions/session/skill-invocation.js";
import { measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";

const PLAIN_THEME: ActionHintTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

describe("terminal-sanitize guard", () => {
  it("strips CSI, OSC (BEL & ST), DCS, APC, SS3, and 2-byte escapes while fast-pathing plain strings", () => {
    expect(stripAllTerminalEscapes("plain ascii 123")).toBe("plain ascii 123");
    const poisoned =
      "ok\x1b]0;title\x07\x1b]52;c;YWJj\x1b\\\x1bP1$r\x1b\\\x1b_apc\x1b\\\x1b[31mred\x1b[0m\x1bOPend";
    expect(stripAllTerminalEscapes(poisoned)).toBe("okredend");
    // ECMA-48 CSI final byte '~' (e.g. bracketed paste) must not consume following text
    expect(stripAllTerminalEscapes("\x1b[200~Custom SSO\x1b[201~")).toBe("Custom SSO");
    // BEL-terminated APC (including Pi CURSOR_MARKER) & mixed BEL/ST must not swallow intervening text
    expect(stripAllTerminalEscapes("hi\x1b_pi:c\x07there")).toBe("hithere");
    expect(stripAllTerminalEscapes("a\x1b_pi:c\x07KEEP\x1b_x\x1b\\b")).toBe("aKEEPb");
    // Nested / split escape reassembly must converge to fixed point
    expect(stripAllTerminalEscapes("\x1b[\x1b]0;x\x07200~hello")).toBe("hello");
    expect(stripAllTerminalEscapes("\x1b[\x1b]0;x\x072Ahello")).toBe("hello");
    // Unterminated escape prefix leaves no raw ESC
    expect(sanitizeTerminalInlineText("pre\x1b]0;unterminated")).not.toContain("\x1b");
    expect(hasUnsafeTerminalChars("safe-model_1.0")).toBe(false);
    expect(hasUnsafeTerminalChars("bad\u200fmodel")).toBe(true);
    expect(hasUnsafeTerminalChars("bad\x1b[31m")).toBe(true);
  });

  it("sanitizes multiline text with consistent C0/C1/BiDi stripping and configurable tab handling", () => {
    const raw = "line1\r\n\tcol\x07\u009b31m\u061c\u200e\u200f\u202espoof\u2066\rline3";
    expect(sanitizeTerminalMultilineText(raw)).toBe("line1\n\tcol31mspoof\nline3");
    expect(sanitizeTerminalMultilineText(raw, { tabReplacement: "  " })).toBe("line1\n  col31mspoof\nline3");
    expect(sanitizeTerminalMultilineText(raw, { tabReplacement: " " })).toBe("line1\n col31mspoof\nline3");
  });

  it("sanitizes inline text with default whitespace collapsing and custom caller modes", () => {
    const raw = "  \x1b[32mhello\x1b[0m\r\n\tworld\u061c\u200e\u200f\u202e\x07  ";
    expect(sanitizeTerminalInlineText(raw)).toBe("hello world");
    expect(
      sanitizeTerminalInlineText("a\r\nb\tc", {
        newlineReplacement: "",
        tabReplacement: "  ",
        collapseWhitespace: false,
        trim: false,
      }),
    ).toBe("ab  c");
    expect(
      sanitizeTerminalInlineText("  a  b\n ", {
        newlineReplacement: "",
        tabReplacement: "",
        collapseWhitespace: false,
        trim: true,
      }),
    ).toBe("a  b");
    // Explicit empty newlineReplacement/tabReplacement must not fall through to non-empty controlReplacement
    expect(
      sanitizeTerminalInlineText("a\nb\tc\u202ed", {
        newlineReplacement: "",
        tabReplacement: "",
        controlReplacement: " ",
        collapseWhitespace: false,
        trim: false,
      }),
    ).toBe("abc d");
  });
});

describe("action-hint fitted footer & adaptive viewport primitives", () => {
  it("progressively compacts keys, drops optional then secondary hints, preserves Esc, and avoids redundant theme.fg calls", () => {
    const items: ActionHintItem[] = [
      { key: "↑↓/PgUp/PgDn", compactKey: "↑↓", label: "scroll", priority: "optional" },
      { key: "y/Enter", compactKey: "y", label: "approve", priority: "primary" },
      { key: "r", label: "revise", priority: "primary" },
      { key: "e", label: "export", priority: "secondary" },
      { key: "Shift+Tab", label: "compact", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];

    const fgSpy = vi.fn((_color: string, text: string) => `\x1b[36m${text}\x1b[0m`);
    const boldSpy = vi.fn((text: string) => `\x1b[1m${text}\x1b[0m`);
    const spyTheme: ActionHintTheme = { fg: fgSpy, bold: boldSpy };

    // Wide: full items rendered
    const wide = stripAnsi(renderFittedActionHints(items, 100, spyTheme));
    expect(wide).toContain("↑↓/PgUp/PgDn scroll");
    expect(wide).toContain("Shift+Tab compact");
    expect(wide).toContain("Esc close");

    // Medium-narrow (80 cols): drops optional scroll hint while keeping secondary + Esc, and calls theme.fg only once per winning token
    fgSpy.mockClear();
    const w80 = renderFittedActionHints(items, 80, spyTheme);
    expect(measureVisibleWidth(w80)).toBeLessThanOrEqual(80);
    const w80Plain = stripAnsi(w80);
    expect(w80Plain).not.toContain("scroll");
    expect(w80Plain).toContain("y/Enter approve");
    expect(w80Plain).toContain("Shift+Tab compact");
    expect(w80Plain).toContain("Esc close");
    // 5 items * 2 fg calls + 1 sep fg call = 11 (would be 3x+ if candidates were styled before measuring)
    expect(fgSpy.mock.calls.length).toBeLessThanOrEqual(15);

    // Narrow (60 cols): drops Shift+Tab first, keeps e export and Esc close
    const w60 = stripAnsi(renderFittedActionHints(items, 60, PLAIN_THEME));
    expect(measureVisibleWidth(w60)).toBeLessThanOrEqual(60);
    expect(w60).toContain("y/Enter approve");
    expect(w60).toContain("e export");
    expect(w60).not.toContain("Shift+Tab");
    expect(w60).toContain("Esc close");

    // Very narrow (34 cols): compacts primary y/Enter -> y and still keeps Esc close
    const w34 = stripAnsi(renderFittedActionHints(items, 34, PLAIN_THEME));
    expect(measureVisibleWidth(w34)).toBeLessThanOrEqual(34);
    expect(w34).toContain("y approve");
    expect(w34).toContain("Esc close");
  });

  it("resolves positive terminal rows and scales adaptive panel viewports safely across 12/24/56 rows", () => {
    expect(resolvePositiveTerminalRows(undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, 42.9)).toBe(42);
    expect(resolvePositiveTerminalRows(0, undefined, Number.NaN)).toBeUndefined();

    const base = { chromeRows: 6, ratio: 0.72, minRows: 4, maxRows: 48, defaultRows: 14 };
    expect(resolveAdaptivePanelViewport({ ...base, terminalRows: undefined })).toBe(14);
    expect(resolveAdaptivePanelViewport({ ...base, terminalRows: 0 })).toBe(14);

    const short12 = resolveAdaptivePanelViewport({ ...base, terminalRows: 12 });
    const std24 = resolveAdaptivePanelViewport({ ...base, terminalRows: 24 });
    const tall56 = resolveAdaptivePanelViewport({ ...base, terminalRows: 56 });
    expect(short12).toBeLessThanOrEqual(2);
    expect(std24).toBeGreaterThan(short12);
    expect(tall56).toBeGreaterThan(24);
    expect(tall56).toBeLessThanOrEqual(48);
  });

  it("computes clickable hint hitboxes and toggles collapsible card components on left-click", () => {
    const items: ActionHintItem[] = [
      { key: "e", label: "export", priority: "secondary" },
      { key: "Shift+Tab", label: "compact", priority: "secondary" },
      { key: "Esc", label: "close", priority: "primary" },
    ];
    const { line, hits } = renderFittedActionHintsWithHits(items, 80, PLAIN_THEME, 5);
    expect(line).toContain("Shift+Tab compact");
    const toggleHit = hits.find((h) => h.value === "Shift+Tab");
    expect(toggleHit).toBeDefined();
    expect(findMouseHit(hits, toggleHit!.startX, 5)).toBe("Shift+Tab");
    expect(findMouseHit(hits, toggleHit!.endX, 5)).toBeUndefined();
    expect(findMouseHit(hits, toggleHit!.startX, 4)).toBeUndefined();
    expect(isLeftClick({ type: "click", button: "left" })).toBe(true);
    expect(isLeftClick({ type: "click", button: "right" })).toBe(false);
    expect(isPointerHoverOrPress({ type: "move", button: "none" })).toBe(true);
    expect(isPointerHoverOrPress({ type: "press", button: "left" })).toBe(true);
    expect(isPointerHoverOrPress({ type: "press", button: "right" })).toBe(false);
    expect(isPointerHoverOrPress({ type: "click", button: "left" })).toBe(false);

    // Sticky computeBoundedListWindow keeps viewport fixed while cursor stays visible and slides minimally at edges
    const w0 = computeBoundedListWindow(20, 0, 10, 0);
    expect(w0).toEqual({ start: 0, end: 9 });
    expect(computeBoundedListWindow(20, 8, 10, w0.start)).toEqual({ start: 0, end: 9 });
    const wSlideDown = computeBoundedListWindow(20, 9, 10, w0.start);
    expect(wSlideDown).toEqual({ start: 2, end: 10 });
    // Stepping across tail-threshold item 11 slides by 1 row (3 -> 4) instead of jumping straight to tail start 11
    const wMid = computeBoundedListWindow(20, 10, 10, 3);
    expect(wMid).toEqual({ start: 3, end: 11 });
    expect(computeBoundedListWindow(20, 11, 10, wMid.start)).toEqual({ start: 4, end: 12 });
    expect(computeBoundedListWindow(20, 19, 10, wMid.start)).toEqual({ start: 11, end: 20 });
    const wSlideUp = computeBoundedListWindow(20, 0, 10, wSlideDown.start);
    expect(wSlideUp).toEqual({ start: 0, end: 9 });

    const card = makeToggleableLinesComponent(false, (_w, expanded) => [expanded ? "FULL" : "BRIEF"]);
    expect(card.render(40)).toEqual(["BRIEF"]);
    expect(card.handleMouse({ type: "click", button: "right" })).toBeUndefined();
    expect(card.handleMouse({ type: "click", button: "left" })).toEqual({ handled: true, render: true });
    expect(card.render(40)).toEqual(["FULL"]);
    expect(card.handleMouse({ type: "click", button: "left" })).toEqual({ handled: true, render: true });
    expect(card.render(40)).toEqual(["BRIEF"]);

    const fixed = makeToggleableLinesComponent(false, (_w, expanded) => [expanded ? "FULL" : "BRIEF"], {
      canToggle: false,
    });
    expect(fixed.handleMouse({ type: "click", button: "left" })).toBeUndefined();
    expect(fixed.render(40)).toEqual(["BRIEF"]);

    // resolveListNavigationIndex handles up/down/j/k/PgUp/PgDn/Home/End/g/G uniformly
    expect(resolveListNavigationIndex("j", 0, 10, 4)).toBe(1);
    expect(resolveListNavigationIndex("k", 0, 10, 4)).toBe(9);
    expect(resolveListNavigationIndex("\x1b[6~", 1, 10, 4)).toBe(5); // PageDown
    expect(resolveListNavigationIndex("\x1b[5~", 2, 10, 4)).toBe(0); // PageUp
    expect(resolveListNavigationIndex("G", 0, 10, 4)).toBe(9);
    expect(resolveListNavigationIndex("g", 9, 10, 4)).toBe(0);
    expect(resolveListNavigationIndex("x", 0, 10, 4)).toBeUndefined();

    // Gate & Skill custom-message renderers toggle expanded/collapsed on left-click
    const renderers = new Map<string, Function>();
    const mockPi = { registerMessageRenderer: (type: string, fn: Function) => renderers.set(type, fn) };
    registerGateMessageRenderers(mockPi as never);
    registerSkillInvocationRenderer(mockPi as never, (text) => [`┃ ${text}`]);

    const gateComp = renderers.get("tea-gate-blocked")!(
      { content: "Gate failed\ndetail line 2" },
      { expanded: false },
      PLAIN_THEME,
    ) as { render(w: number): string[]; handleMouse(e: unknown): unknown };
    expect(gateComp.render(80)).toHaveLength(1);
    expect(gateComp.handleMouse({ type: "click", button: "left" })).toEqual({ handled: true, render: true });
    expect(gateComp.render(80).join("\n")).toContain("detail line 2");

    const skillComp = renderers.get(SKILL_INVOCATION_MESSAGE_TYPE)!(
      {
        content: '<skill name="demo">\nSkill body line\n</skill>',
        details: { name: "demo", displayText: "/skill:demo" },
      },
      { expanded: false },
      PLAIN_THEME,
    ) as { render(w: number): string[]; handleMouse(e: unknown): unknown };
    expect(skillComp.render(80).join("\n")).not.toContain("Skill body line");
    expect(skillComp.handleMouse({ type: "click", button: "left" })).toEqual({ handled: true, render: true });
    expect(skillComp.render(80).join("\n")).toContain("Skill body line");
  });
});
