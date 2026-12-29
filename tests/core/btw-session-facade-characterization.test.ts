import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  READONLY_SUBAGENT_TOOLS,
  SHELL_SUBAGENT_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
  WRITE_SUBAGENT_TOOLS,
  clampEphemeralCacheRetention,
  createSubagentIsolationSettings,
} from "../../src/index.js";
import {
  SessionModelRuntimeCache,
  recordSubagentUsage,
  toPiUsageRecord,
} from "../../src/core/subagent/usage-bridge.js";
import { applyBtwStreamOptions, formatBtwHandoffThread } from "../../src/core/btw/side-session.js";
import { buildBtwSessionHandle } from "../../src/core/btw/side-session-events.js";
import { TurnTelemetryTracker } from "../../src/core/tui/turn-telemetry-tracker.js";
import { registerBtwExtension } from "../../src/extensions/btw/index.js";
import { TeaBtwOverlay } from "../../src/extensions/btw/overlay.js";
import { stripAnsi } from "../../src/core/tui/tui-primitives.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const PLAIN_THEME = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

describe("S5 BTW runtime & shared session primitives characterization", () => {
  it("preserves public root exports for isolated session tool lists, settings, and cache-retention clamping", () => {
    expect([...READONLY_SUBAGENT_TOOLS]).toEqual(["read", "grep", "find", "ls"]);
    expect([...SHELL_SUBAGENT_TOOLS]).toEqual(["read", "grep", "find", "ls", "bash"]);
    expect([...WRITE_SUBAGENT_TOOLS]).toEqual(["read", "grep", "find", "ls", "edit", "write", "bash"]);
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("subagent");
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("ask_user");
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain("read_referenced_session");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("bash");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("write");
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain("edit");

    const settings = createSubagentIsolationSettings();
    expect(settings.getCacheWarmingMode()).toBe("off");

    expect(clampEphemeralCacheRetention(undefined)).toEqual({ cacheRetention: "short" });
    expect(clampEphemeralCacheRetention({ cacheRetention: "long", temperature: 0.2 })).toEqual({
      cacheRetention: "short",
      temperature: 0.2,
    });
    const shortInput = { cacheRetention: "short", x: 1 };
    expect(clampEphemeralCacheRetention(shortInput)).toBe(shortInput);
    const noneInput = { cacheRetention: "none", x: 2 };
    expect(clampEphemeralCacheRetention(noneInput)).toBe(noneInput);
  });

  it("locks usage-bridge normalization, sink recording, and SessionModelRuntimeCache invalidation", async () => {
    expect(toPiUsageRecord({ kind: "btw" })).toBeNull();
    expect(toPiUsageRecord({ kind: "btw", usage: { input: 0, output: 0, cost: 0 } })).toBeNull();

    expect(
      toPiUsageRecord({
        kind: "subagent",
        modelRef: "anthropic/claude-sonnet",
        usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: 0.05 },
        note: "@reviewer r1",
      }),
    ).toEqual({
      kind: "subagent",
      provider: "anthropic",
      model: "claude-sonnet",
      usage: {
        input: 100,
        output: 50,
        cacheRead: 20,
        cacheWrite: 10,
        totalTokens: 180,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.05 },
      },
      note: "@reviewer r1",
    });

    expect(
      toPiUsageRecord({
        kind: "advisor",
        provider: "openai",
        model: "gpt-5",
        usage: {
          input: 10,
          output: 5,
          cost: { input: 0.01, output: 0.02 },
        },
      }),
    ).toEqual({
      kind: "advisor",
      provider: "openai",
      model: "gpt-5",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
      },
    });

    const recorded: unknown[] = [];
    recordSubagentUsage(
      { appendUsage: (rec) => recorded.push(rec) },
      { agent: "review", runId: "run-1", model: "openai/gpt-5", usage: { input: 5, output: 5 } },
    );
    expect(recorded).toHaveLength(1);
    expect((recorded[0] as { note?: string }).note).toBe("@review run-1");

    // Failing sink must never throw
    expect(() =>
      recordSubagentUsage(
        {
          appendUsage: () => {
            throw new Error("sink boom");
          },
        },
        { model: "openai/gpt-5", usage: { input: 5, output: 5 } },
      ),
    ).not.toThrow();

    // Runtime cache deduplicates in-flight, invalidates on file change, and disposes on clear()
    const agentDir = makeTempDir("tea-s5-runtime-cache-");
    let createCalls = 0;
    const disposeFns: ReturnType<typeof vi.fn>[] = [];
    const cache = new SessionModelRuntimeCache(async () => {
      createCalls += 1;
      const dispose = vi.fn(async () => undefined);
      disposeFns.push(dispose);
      return { id: `rt-${createCalls}`, dispose } as unknown as ModelRuntime;
    });
    expect(cache.peek(agentDir)).toBeUndefined();
    const [r1, r2] = await Promise.all([cache.get(agentDir), cache.get(agentDir)]);
    expect(r1).toBe(r2);
    expect(createCalls).toBe(1);
    expect(cache.peek(agentDir)).toBe(r1);

    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ updated: true }), "utf8");
    expect(cache.peek(agentDir)).toBeUndefined();
    const r3 = await cache.get(agentDir);
    expect(r3).not.toBe(r1);
    expect(createCalls).toBe(2);
    // Fingerprint eviction must not abort concurrent in-flight consumers of r1,
    // but clear() must still dispose retired runtimes so none leak on shutdown.
    expect(disposeFns[0]).not.toHaveBeenCalled();

    cache.clear();
    expect(cache.peek(agentDir)).toBeUndefined();
    expect(disposeFns[0]).toHaveBeenCalledTimes(1);
    expect(disposeFns[1]).toHaveBeenCalledTimes(1);

    // Session-owned ModelRuntime disposal for BTW handles
    const makeFakeSession = () => ({
      model: undefined,
      thinkingLevel: "off",
      subscribe: () => () => {},
      getActiveToolNames: () => [],
      dispose: vi.fn(),
      modelRuntime: { dispose: vi.fn(async () => undefined) },
    });
    const makeRun = () => ({
      busy: false,
      disposed: false,
      suppressEvents: false,
      syncMainOnTurn: false,
      currentAnswer: "",
      outcome: "completed" as const,
      telemetry: new TurnTelemetryTracker(),
    });
    const ownedSession = makeFakeSession();
    const ownedHandle = buildBtwSessionHandle(ownedSession as never, "readonly", makeRun(), undefined, undefined, true);
    ownedHandle.dispose();
    expect(ownedSession.dispose).toHaveBeenCalledTimes(1);
    expect(ownedSession.modelRuntime.dispose).toHaveBeenCalledTimes(1);

    const sharedSession = makeFakeSession();
    const sharedHandle = buildBtwSessionHandle(sharedSession as never, "readonly", makeRun(), undefined, undefined, false);
    sharedHandle.dispose();
    expect(sharedSession.dispose).toHaveBeenCalledTimes(1);
    expect(sharedSession.modelRuntime.dispose).not.toHaveBeenCalled();
  });

  it("locks applyBtwStreamOptions and formatBtwHandoffThread behavior", () => {
    expect(applyBtwStreamOptions({ cacheRetention: "long" }, "parent-1")).toEqual({
      cacheRetention: "short",
      sessionId: "parent-1",
      disableContinuation: true,
    });
    expect(applyBtwStreamOptions({ cacheRetention: "none" }, "parent-1")).toEqual({
      cacheRetention: "none",
    });
    expect(applyBtwStreamOptions({ cacheRetention: "long" }, undefined)).toEqual({
      cacheRetention: "short",
    });

    expect(
      formatBtwHandoffThread([
        { user: "q1", assistant: "a1" },
        { user: "q2", assistant: "a2" },
      ]),
    ).toBe("User: q1\nAssistant: a1\n\n---\n\nUser: q2\nAssistant: a2");
  });

  it("locks TeaBtwOverlay draft editing, header click hitboxes, and size/focus callbacks", () => {
    const submitted: string[] = [];
    let unfocusCount = 0;
    let toggleSizeCount = 0;
    let abortCount = 0;
    let sizeMode: "compact" | "expanded" = "compact";
    const overlay = new TeaBtwOverlay(
      { requestRender() {}, terminal: { rows: 30 } },
      PLAIN_THEME,
      "contextual",
      {
        onSubmit: (text) => submitted.push(text),
        onAbortOrClose: () => {
          abortCount += 1;
        },
        onUnfocus: () => {
          unfocusCount += 1;
        },
        onToggleSize: () => {
          toggleSizeCount += 1;
          sizeMode = sizeMode === "compact" ? "expanded" : "compact";
        },
        getSizeMode: () => sizeMode,
        getMetaLabel: () => "gpt-5 · medium",
        isBusy: () => false,
      },
    );
    overlay.focused = true;

    // Draft insertion, word delete, cursor movement, and submit
    overlay.handleInput("hello world");
    expect(overlay.hasDraft()).toBe(true);
    overlay.handleInput("\x17"); // ctrl+w delete word
    overlay.handleInput("tea");
    overlay.handleInput("\r"); // enter
    expect(submitted).toEqual(["hello tea"]);
    expect(overlay.isDraftEmpty()).toBe(true);

    // Render header and click controls (row 1 in normal chrome)
    const lines = overlay.render(100);
    const headerPlain = stripAnsi(lines[1] ?? "");
    const mainIdx = headerPlain.indexOf("Ctrl+\\ main");
    const tallIdx = headerPlain.indexOf("Shift+Tab tall");
    const escIdx = headerPlain.indexOf("Esc close");
    expect(mainIdx).toBeGreaterThan(0);
    expect(tallIdx).toBeGreaterThan(mainIdx);
    expect(escIdx).toBeGreaterThan(tallIdx);

    expect(overlay.handleMouse({ type: "click", button: "left", x: mainIdx + 1, y: 1 })).toEqual({ handled: true });
    expect(unfocusCount).toBe(1);
    expect(overlay.handleMouse({ type: "click", button: "left", x: tallIdx + 1, y: 1 })).toEqual({ handled: true });
    expect(toggleSizeCount).toBe(1);
    expect(overlay.handleMouse({ type: "click", button: "left", x: escIdx + 1, y: 1 })).toEqual({ handled: true });
    expect(abortCount).toBe(1);
    overlay.dispose();
  });

  it("locks BTW minimized dock widget lifecycle and non-TUI empty command guard", async () => {
    const dir = makeTempDir("tea-s5-btw-ext-");
    const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> }>();
    const shortcuts = new Map<string, { handler(ctx: ExtensionContext): void }>();
    const notify = vi.fn();
    const widgets = new Map<
      string,
      {
        placement?: string;
        comp: {
          render(width: number): string[];
          handleMouse?(ev: { type: string; button?: string; x: number; y: number }): unknown;
        };
      }
    >();

    const pi = {
      on() {},
      registerCommand: commands.set.bind(commands),
      registerShortcut: shortcuts.set.bind(shortcuts),
      sendUserMessage: vi.fn(),
      appendUsage: vi.fn(),
    };
    registerBtwExtension(pi as unknown as ExtensionAPI, { TEA_HOME: dir });

    // Non-TUI empty /btw warns without crashing
    const printCtx = {
      mode: "print",
      hasUI: false,
      cwd: dir,
      sessionManager: { getEntries: () => [], getBranch: () => [], getLeafId: () => null },
      ui: { notify },
    } as unknown as ExtensionContext;
    await commands.get("btw")!.handler("", printCtx);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Pass a question inline"), "warning");

    // Interactive TUI: open drawer -> toggle shortcut minimizes to dock -> click dock re-opens -> /btw clear keeps drawer open -> /btw exit removes dock
    let customOpenCount = 0;
    let activeDone: (() => void) | null = null;
    const tuiCtx = {
      mode: "tui",
      hasUI: true,
      cwd: dir,
      sessionManager: { getEntries: () => [], getBranch: () => [], getLeafId: () => null, getSessionId: () => "s1" },
      ui: {
        notify,
        setWidget: (key: string, factory: Function | undefined, opts?: { placement?: string }) => {
          if (!factory) {
            widgets.delete(key);
            return;
          }
          widgets.set(key, {
            placement: opts?.placement,
            comp: factory({ requestRender() {} }, PLAIN_THEME),
          });
        },
        custom: (factory: Function) =>
          new Promise<void>((resolve) => {
            customOpenCount += 1;
            activeDone = resolve;
            factory({ requestRender() {}, terminal: { rows: 30 } }, PLAIN_THEME, {}, resolve);
          }),
      },
    } as unknown as ExtensionContext;

    const toggle = shortcuts.get("ctrl+\\")!.handler;
    toggle(tuiCtx);
    expect(customOpenCount).toBe(1);
    expect(widgets.has("tea-btw-dock")).toBe(false);

    // Toggle again minimizes into belowEditor dock widget
    toggle(tuiCtx);
    expect(activeDone).not.toBeNull();
    expect(widgets.get("tea-btw-dock")?.placement).toBe("belowEditor");
    const dockLines = widgets.get("tea-btw-dock")!.comp.render(80);
    expect(stripAnsi(dockLines[0] ?? "")).toContain("BTW");
    expect(stripAnsi(dockLines[0] ?? "")).toContain("/btw exit");

    // Left click on row 0 re-opens drawer and clears dock
    expect(widgets.get("tea-btw-dock")!.comp.handleMouse?.({ type: "click", button: "left", x: 2, y: 0 })).toEqual({
      handled: true,
    });
    expect(customOpenCount).toBe(2);
    expect(widgets.has("tea-btw-dock")).toBe(false);

    // /btw clear starts a new session while keeping the drawer open
    await commands.get("btw")!.handler("clear", tuiCtx);
    expect(widgets.has("tea-btw-dock")).toBe(false);

    // Minimize again and /btw exit removes dock and closes session
    toggle(tuiCtx);
    expect(widgets.has("tea-btw-dock")).toBe(true);
    await commands.get("btw")!.handler("exit", tuiCtx);
    expect(widgets.has("tea-btw-dock")).toBe(false);
  });
});
