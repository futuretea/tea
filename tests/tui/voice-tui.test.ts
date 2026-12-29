import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripAnsi, measureVisibleWidth } from "../../src/core/tui/tui-primitives.js";
import { renderVoiceBarLines } from "../../src/core/tui/voice/bar-render.js";
import { VOICE_SAMPLE_RATE, encodePcm16MonoToWavBuffer } from "../../src/core/tui/voice/pcm-wav.js";
import {
  VOICE_WIDGET_KEY,
  VoiceController,
  type VoiceRecorderLike,
  mergeDraftWithVoice,
} from "../../src/extensions/tui/voice/controller.js";
import { registerVoiceExtension } from "../../src/extensions/tui/voice/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const PLAIN_THEME = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
};

function createMockHarness(options?: {
  initialDraft?: string;
  polishResultText?: string;
  polishDelayMs?: number;
  editDuringPolish?: string;
}) {
  let editorText = options?.initialDraft ?? "";
  let terminalInputHandler: ((data: string) => { consume?: boolean; data?: string } | undefined) | null = null;
  const widgets = new Map<string, unknown>();
  const notifications: Array<{ message: string; level: string }> = [];
  const shortcuts = new Map<string, (ctx: ExtensionContext) => void>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const eventHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const usageCalls: unknown[] = [];

  const sessionModel = { provider: "openai", id: "gpt-4o-mini", reasoning: false };
  class MockModelRegistry {
    private readonly runtime = { ok: true };
    readonly streamSimple = vi.fn((_model: unknown, _payload: unknown, opts: { signal?: AbortSignal }) => ({
      result: async () => {
        if (options?.polishDelayMs) {
          await new Promise((r) => setTimeout(r, options.polishDelayMs));
        }
        if (options?.editDuringPolish !== undefined) {
          editorText = options.editDuringPolish;
        }
        if (opts?.signal?.aborted) {
          return { stopReason: "aborted", content: "" };
        }
        return {
          stopReason: "stop",
          content: `<polished>${options?.polishResultText ?? "查看 src/extensions/prompt-editor-component.ts 中的补全逻辑。"}</polished>`,
          usage: { input: 100, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 130, cost: { total: 0.0001 } },
        };
      },
    }));

    getAll() {
      if (!this.runtime.ok) throw new Error("detached this");
      return [sessionModel];
    }

    hasConfiguredAuth() {
      if (!this.runtime.ok) throw new Error("detached this");
      return true;
    }

    getProviderAuthStatus(provider: string) {
      if (!this.runtime.ok) throw new Error("detached this");
      return { configured: provider === "openai", source: "stored" };
    }

    async getApiKeyAndHeaders() {
      if (!this.runtime.ok) throw new Error("detached this");
      return { ok: true as const, apiKey: "sk-test-123456" };
    }
  }
  const modelRegistry = new MockModelRegistry();

  const pi = {
    registerShortcut: (key: string, def: { handler: (ctx: ExtensionContext) => void }) => {
      shortcuts.set(key, def.handler);
    },
    registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => {
      commands.set(name, def);
    },
    on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
      const list = eventHandlers.get(event) ?? [];
      list.push(fn);
      eventHandlers.set(event, list);
    },
    getCommands: () => [],
    appendUsage: (rec: unknown) => usageCalls.push(rec),
  } as unknown as ExtensionAPI;

  const cwd = makeTempDir("tea-voice-tui-cwd-");
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    model: sessionModel,
    modelRegistry,
    sessionManager: {
      buildContextEntries: () => [],
      getBranch: () => [],
    },
    ui: {
      getEditorText: () => editorText,
      setEditorText: (next: string) => { editorText = next; },
      notify: (message: string, level = "info") => notifications.push({ message, level }),
      onTerminalInput: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => {
        terminalInputHandler = handler;
        return () => {
          if (terminalInputHandler === handler) terminalInputHandler = null;
        };
      },
      setWidget: (key: string, factory: unknown) => {
        if (factory === undefined) widgets.delete(key);
        else widgets.set(key, factory);
      },
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    shortcuts,
    commands,
    eventHandlers,
    widgets,
    notifications,
    usageCalls,
    getEditorText: () => editorText,
    setEditorText: (t: string) => { editorText = t; },
    sendTerminalInput: (data: string) => terminalInputHandler?.(data),
  };
}

function makeFakeRecorder(silent = false): {
  recorder: VoiceRecorderLike;
  started: () => boolean;
  cancelled: () => boolean;
  killed: () => boolean;
} {
  let started = false;
  let cancelled = false;
  let killed = false;
  const pcm = Buffer.alloc(Math.floor(VOICE_SAMPLE_RATE * 0.5) * 2);
  if (!silent) {
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(10_000, i);
  }
  const recorder: VoiceRecorderLike = {
    backend: { kind: "sox", label: "SoX (rec)", command: "/usr/bin/rec" },
    start: () => { started = true; },
    getStats: () => ({ durationMs: 500, levels: [0.2, 0.6, 0.9], isSilent: silent }),
    stop: async () => ({
      wavBuffer: encodePcm16MonoToWavBuffer(pcm),
      stats: { durationMs: 500, totalBytes: pcm.length, peakRms: silent ? 0 : 0.3, levels: [0.2, 0.6], isSilent: silent, truncated: false },
    }),
    cancel: () => { cancelled = true; },
    forceKillSync: () => { killed = true; },
  };
  return {
    recorder,
    started: () => started,
    cancelled: () => cancelled,
    killed: () => killed,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("voice bar width rendering", () => {
  it("stays strictly width-bounded across 160/120/100/80/60/40 columns", () => {
    const states = [
      { kind: "recording" as const, elapsedMs: 7_200, maxSeconds: 120, levels: [0.1, 0.4, 0.8, 0.95, 0.5, 0.2, 0.7, 0.3], autoPolish: true },
      { kind: "recording" as const, elapsedMs: 7_200, maxSeconds: 120, levels: [0.1, 0.4], autoPolish: false },
      { kind: "transcribing" as const, elapsedMs: 7_200 },
      { kind: "polishing" as const, style: "light" as const },
      { kind: "preview" as const, showing: "polished" as const, style: "light" as const, canToggle: true, toggleKeyLabel: "Ctrl+," },
      { kind: "preview" as const, showing: "polished" as const, style: "light" as const, canToggle: true, toggleKeyLabel: "/polish raw" },
      { kind: "notice" as const, level: "warning" as const, message: "No speech detected — check microphone permission." },
    ];
    for (const width of [160, 120, 100, 80, 60, 44, 41, 40]) {
      for (const st of states) {
        const lines = renderVoiceBarLines(st, width, PLAIN_THEME);
        expect(lines.length).toBe(1);
        expect(measureVisibleWidth(lines[0]!)).toBeLessThanOrEqual(width);
        expect(stripAnsi(lines[0]!)).toMatch(/^\s/);
      }
    }
    const noShortcutPreview = renderVoiceBarLines(
      { kind: "preview", showing: "polished", style: "light", canToggle: true, toggleKeyLabel: "/polish raw" },
      80,
      PLAIN_THEME,
    )[0]!;
    expect(noShortcutPreview).not.toContain("/polish raw raw");
    const rawRecLine = renderVoiceBarLines(
      { kind: "recording", elapsedMs: 2_000, maxSeconds: 120, levels: [0.2], autoPolish: false },
      80,
      PLAIN_THEME,
    )[0]!;
    expect(rawRecLine).toContain("Enter raw");
    expect(rawRecLine).not.toContain("Enter polish");
    // Narrow widths 41-44 fall back to compactLeft so primary hints ("Esc cancel") never clip mid-word.
    for (const narrow of [41, 42, 43, 44]) {
      const line = stripAnsi(
        renderVoiceBarLines(
          { kind: "recording", elapsedMs: 7_200, maxSeconds: 120, levels: [0.1, 0.4], autoPolish: true },
          narrow,
          PLAIN_THEME,
        )[0]!,
      );
      expect(line).toContain("Enter polish · Esc cancel");
      expect(measureVisibleWidth(line)).toBeLessThanOrEqual(narrow);
    }
    expect(renderVoiceBarLines({ kind: "idle" }, 80, PLAIN_THEME)).toEqual([]);
  });
});

describe("VoiceController polish, raw toggle, recording & /fm coordination", () => {
  it("polishes editor draft, records usage, toggles raw <-> polished, and never overwrites manual edits", async () => {
    const teaHome = makeTempDir("tea-voice-tui-home-");
    const h = createMockHarness({
      initialDraft: "呃那个帮我看一下 prompt editor 的补全逻辑",
      polishResultText: "请查看 src/extensions/prompt-editor-component.ts 的补全逻辑。",
    });
    const controller = new VoiceController(h.pi, { TEA_HOME: teaHome }, {
      collectContext: async () => ({
        style: "light",
        entries: [],
        workspacePaths: ["src/extensions/prompt-editor-component.ts"],
        availableSkills: [],
        sessionState: {},
        dictionary: [],
        allowedSkillNames: new Set(),
      }),
    });
    controller.onSessionStart(h.ctx);

    const ok = await controller.polishDraft(h.ctx);
    expect(ok).toBe(true);
    expect(h.getEditorText()).toBe("请查看 src/extensions/prompt-editor-component.ts 的补全逻辑。");
    expect(h.usageCalls.length).toBe(1);
    expect(h.widgets.has(VOICE_WIDGET_KEY)).toBe(true);

    // Toggle back to raw and then back to polished.
    expect(controller.toggleRawPolished(h.ctx)).toBe(true);
    expect(h.getEditorText()).toBe("呃那个帮我看一下 prompt editor 的补全逻辑");
    expect(controller.toggleRawPolished(h.ctx)).toBe(true);
    expect(h.getEditorText()).toBe("请查看 src/extensions/prompt-editor-component.ts 的补全逻辑。");

    // Manual edit while polish is in flight must NOT be overwritten.
    const hRace = createMockHarness({
      initialDraft: "原始草稿",
      polishResultText: "整理后草稿",
      polishDelayMs: 25,
      editDuringPolish: "用户已经手动修改后的内容",
    });
    const raceCtrl = new VoiceController(hRace.pi, { TEA_HOME: teaHome }, {
      collectContext: async () => ({
        style: "light",
        entries: [],
        workspacePaths: [],
        availableSkills: [],
        sessionState: {},
        dictionary: [],
        allowedSkillNames: new Set(),
      }),
    });
    raceCtrl.onSessionStart(hRace.ctx);
    const raceApplied = await raceCtrl.polishDraft(hRace.ctx);
    expect(raceApplied).toBe(false);
    expect(hRace.getEditorText()).toBe("用户已经手动修改后的内容");
  });

  it("handles Tap recording, /fm auto-pause/resume, raw-first fill + smooth polish upgrade, and Esc/ui_prompt cancellation", async () => {
    const teaHome = makeTempDir("tea-voice-rec-home-");
    const h = createMockHarness({
      initialDraft: "背景：",
      polishResultText: "帮我检查一下 tea-guard 规则。",
    });
    const fakeRec = makeFakeRecorder(false);
    let fmStatus: "playing" | "paused" = "playing";
    const fakeFm = {
      getSnapshot: () => ({ status: fmStatus }),
      pause: vi.fn(() => { fmStatus = "paused"; }),
      resume: vi.fn(() => { fmStatus = "playing"; }),
    };

    const controller = registerVoiceExtension(h.pi, { TEA_HOME: teaHome, GROQ_API_KEY: "gsk_test" }, {
      detectRecorder: () => ({ ok: true, backend: fakeRec.recorder.backend }),
      createRecorder: () => fakeRec.recorder,
      transcribeAudio: async () => ({ ok: true, text: "呃帮我检查一下提嘎的规则" }),
      collectHotwords: async () => "tea-guard",
      collectContext: async () => ({
        style: "light",
        entries: [],
        workspacePaths: [],
        availableSkills: [],
        sessionState: {},
        dictionary: ["tea-guard"],
        allowedSkillNames: new Set(),
      }),
      peekFm: () => fakeFm as never,
    });

    // Shortcuts registered at load time without colliding with Pi defaults.
    expect(h.shortcuts.has("ctrl+;")).toBe(true);
    expect(h.shortcuts.has("f4")).toBe(true);
    expect(h.shortcuts.has("ctrl+.")).toBe(true);
    expect(h.shortcuts.has("ctrl+,")).toBe(true);
    expect(h.commands.has("polish")).toBe(true);
    expect(h.commands.has("voice")).toBe(true);

    controller.onSessionStart(h.ctx);
    expect(controller.startRecording(h.ctx)).toBe(true);
    expect(fakeRec.started()).toBe(true);
    expect(fakeFm.pause).toHaveBeenCalledTimes(1);
    expect(controller.isRecording()).toBe(true);

    // Pressing Enter stops recording, resumes /fm, fills raw text, and upgrades with polished text.
    await controller.stopRecording(h.ctx, "polish");
    expect(fakeFm.resume).toHaveBeenCalledTimes(1);
    expect(h.getEditorText()).toBe("背景：帮我检查一下 tea-guard 规则。");

    // Toggle back to raw shows exact merged raw draft.
    expect(controller.toggleRawPolished(h.ctx)).toBe(true);
    expect(h.getEditorText()).toBe("背景：呃帮我检查一下提嘎的规则");

    // Start again and test Esc cancellation + ui_prompt_start cleanup.
    const fakeRec2 = makeFakeRecorder(false);
    const ctrl2 = new VoiceController(h.pi, { TEA_HOME: teaHome, GROQ_API_KEY: "gsk_test" }, {
      detectRecorder: () => ({ ok: true, backend: fakeRec2.recorder.backend }),
      createRecorder: () => fakeRec2.recorder,
      peekFm: () => fakeFm as never,
    });
    ctrl2.onSessionStart(h.ctx);
    expect(ctrl2.startRecording(h.ctx)).toBe(true);
    const consumed = h.sendTerminalInput("\x1b");
    expect(consumed?.consume).toBe(true);
    expect(fakeRec2.cancelled()).toBe(true);
    expect(ctrl2.isRecording()).toBe(false);

    // Verify merge spacing across CJK and ASCII.
    expect(mergeDraftWithVoice("Fix", "the bug")).toBe("Fix the bug");
    expect(mergeDraftWithVoice("请修改", "这个函数")).toBe("请修改这个函数");
    expect(mergeDraftWithVoice("Line 1\n", "Line 2")).toBe("Line 1\nLine 2");
  });

  it("supports /polish inline text & /polish raw after Pi clears editor, handles timeouts, stopping races, and live STT edits", async () => {
    const teaHome = makeTempDir("tea-voice-edge-home-");
    const h = createMockHarness({
      initialDraft: "",
      polishResultText: "整理后的指令内容。",
    });
    const controller = registerVoiceExtension(h.pi, { TEA_HOME: teaHome, GROQ_API_KEY: "gsk_test" }, {
      collectContext: async () => ({
        style: "light",
        entries: [],
        workspacePaths: [],
        availableSkills: [],
        sessionState: {},
        dictionary: [],
        allowedSkillNames: new Set(),
      }),
    });
    controller.onSessionStart(h.ctx);

    // /polish with inline text populates editor even after Pi clears editor on slash submit.
    await h.commands.get("polish")!.handler("struct 呃先看配置再写测试", h.ctx);
    expect(h.getEditorText()).toBe("整理后的指令内容。");

    // Simulate Pi clearing editor on `/polish raw` submit -> restores raw draft cleanly!
    h.setEditorText("");
    await h.commands.get("polish")!.handler("raw", h.ctx);
    expect(h.getEditorText()).toBe("呃先看配置再写测试");

    // Polish timeout clears busy bar cleanly instead of leaving it stuck on "Polishing...".
    const hTimeout = createMockHarness({
      initialDraft: "测试超时草稿",
      polishDelayMs: 80,
    });
    const timeoutCtrl = new VoiceController(hTimeout.pi, { TEA_HOME: teaHome }, {
      polishTimeoutMs: 15,
      collectContext: async () => ({
        style: "light",
        entries: [],
        workspacePaths: [],
        availableSkills: [],
        sessionState: {},
        dictionary: [],
        allowedSkillNames: new Set(),
      }),
    });
    timeoutCtrl.onSessionStart(hTimeout.ctx);
    expect(await timeoutCtrl.polishDraft(hTimeout.ctx)).toBe(false);
    expect(timeoutCtrl.getBarState().kind).toBe("notice");

    // Stopping recorder is killed by forceDisposeSync, and live edits during async STT are preserved.
    let resolveStop!: () => void;
    let stopKilled = false;
    const pcm = Buffer.alloc(Math.floor(VOICE_SAMPLE_RATE * 0.4) * 2);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(10_000, i);
    const slowRec: VoiceRecorderLike = {
      backend: { kind: "sox", label: "SoX (rec)", command: "/usr/bin/rec" },
      start() {},
      getStats: () => ({ durationMs: 400, levels: [0.5], isSilent: false }),
      stop: () =>
        new Promise((resolve) => {
          resolveStop = () =>
            resolve({
              wavBuffer: encodePcm16MonoToWavBuffer(pcm),
              stats: { durationMs: 400, totalBytes: pcm.length, peakRms: 0.3, levels: [0.5], isSilent: false, truncated: false },
            });
        }),
      cancel() {},
      forceKillSync() { stopKilled = true; },
    };

    const hStop = createMockHarness({ initialDraft: "旧草稿", polishResultText: "新语音" });
    const stopCtrl = new VoiceController(hStop.pi, { TEA_HOME: teaHome, GROQ_API_KEY: "gsk_test" }, {
      detectRecorder: () => ({ ok: true, backend: slowRec.backend }),
      createRecorder: () => slowRec,
      transcribeAudio: async () => {
        // Simulate user editing editor while transcription is in flight.
        hStop.setEditorText("用户新打的字：");
        return { ok: true, text: "新语音" };
      },
      collectHotwords: async () => undefined,
      collectContext: async () => ({
        style: "light",
        entries: [],
        workspacePaths: [],
        availableSkills: [],
        sessionState: {},
        dictionary: [],
        allowedSkillNames: new Set(),
      }),
    });
    stopCtrl.onSessionStart(hStop.ctx);
    expect(stopCtrl.startRecording(hStop.ctx)).toBe(true);
    const stopPromise = stopCtrl.stopRecording(hStop.ctx, "raw");
    // While stopping is in flight, toggleRecording must not start a second recording, and forceDisposeSync must kill it.
    await stopCtrl.toggleRecording(hStop.ctx);
    expect(stopCtrl.isRecording()).toBe(false);
    resolveStop();
    await stopPromise;
    expect(hStop.getEditorText()).toBe("用户新打的字：新语音");

    // Verify forceDisposeSync kills an in-flight stoppingRecorder.
    expect(stopCtrl.startRecording(hStop.ctx)).toBe(true);
    void stopCtrl.stopRecording(hStop.ctx, "raw");
    stopCtrl.forceDisposeSync();
    expect(stopKilled).toBe(true);

    // Dictated shell draft (`!git status`) skipped by preflightPolish transitions cleanly to raw preview (never stuck).
    const hShell = createMockHarness({ initialDraft: "" });
    const fastRec = makeFakeRecorder(false);
    const shellCtrl = new VoiceController(hShell.pi, { TEA_HOME: teaHome, GROQ_API_KEY: "gsk_test" }, {
      detectRecorder: () => ({ ok: true, backend: fastRec.recorder.backend }),
      createRecorder: () => fastRec.recorder,
      transcribeAudio: async () => ({ ok: true, text: "!git status" }),
      collectHotwords: async () => undefined,
    });
    shellCtrl.onSessionStart(hShell.ctx);
    shellCtrl.startRecording(hShell.ctx);
    await shellCtrl.stopRecording(hShell.ctx, "polish");
    expect(hShell.getEditorText()).toBe("!git status");
    expect(shellCtrl.getBarState().kind).toBe("preview");
  });
});
