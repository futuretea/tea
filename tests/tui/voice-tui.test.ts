import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TUI_EFFECTS_CHANGED_EVENT } from "../../src/core/config/display-config.js";
import { stripAnsi, measureVisibleWidth } from "../../src/core/tui/tui-primitives.js";
import { getVoiceBarNextDelayMs, renderVoiceBarLines } from "../../src/core/tui/voice/bar-render.js";
import { VOICE_SAMPLE_RATE, encodePcm16MonoToWavBuffer } from "../../src/core/tui/voice/pcm-wav.js";
import { renderVoicePanel } from "../../src/core/tui/voice/panel-render.js";
import { VoicePanelState } from "../../src/core/tui/voice/panel-state.js";
import {
  VOICE_WIDGET_KEY,
  VoiceController,
  type VoiceRecorderLike,
  mergeDraftWithVoice,
} from "../../src/extensions/tui/voice/controller.js";
import { registerVoiceExtension } from "../../src/extensions/tui/voice/index.js";
import { TeaVoiceSetupPanel, buildVoicePanelSnapshot, openVoiceSetupPanel } from "../../src/extensions/tui/voice/panel-host.js";
import { FailedVoiceAudioStore } from "../../src/extensions/tui/voice/stt-runner.js";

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
      stats: {
        durationMs: 500,
        totalBytes: pcm.length,
        peakRms: silent ? 0 : 0.3,
        currentLevel: silent ? 0 : 0.5,
        levels: [0.2, 0.6],
        hasAudioData: true,
        hasSpeechSignal: !silent,
        isSilent: silent,
        truncated: false,
      },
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
              stats: {
                durationMs: 400,
                totalBytes: pcm.length,
                peakRms: 0.3,
                currentLevel: 0.5,
                levels: [0.5],
                hasAudioData: true,
                hasSpeechSignal: true,
                isSilent: false,
                truncated: false,
              },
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

describe("2-row OKLCH voice spectrum card, retry/skip, Hold-Space & interactive Voice Setup panel", () => {
  it("renders 2-row spectrum card on regular terminals, degrades on short/narrow/off, and stops idle timers", () => {
    const recState = {
      kind: "recording" as const,
      elapsedMs: 4_500,
      maxSeconds: 120,
      levels: [0.1, 0.3, 0.6, 0.9, 0.7, 0.4, 0.8, 0.5],
      currentLevel: 0.75,
      hasAudioData: true,
      hasSpeechSignal: true,
      autoPolish: true,
      triggerMode: "hold" as const,
      providerLabel: "deepseek",
    };
    for (const width of [160, 120, 100, 80, 60]) {
      const lines = renderVoiceBarLines(recState, width, PLAIN_THEME, {
        effectsMode: "power",
        effectsPreset: "jade",
        nowMs: 1_200,
        terminalRows: 24,
      });
      expect(lines.length).toBe(2);
      for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      expect(stripAnsi(lines[0]!)).toContain("Hold");
      expect(stripAnsi(lines[1]!)).toContain("deepseek");
    }

    // Degrades to 1 row on short windows (<18 rows), narrow panes (<60), or /effects off.
    expect(renderVoiceBarLines(recState, 100, PLAIN_THEME, { effectsMode: "power", nowMs: 1_200, terminalRows: 16 }).length).toBe(1);
    expect(renderVoiceBarLines(recState, 44, PLAIN_THEME, { effectsMode: "power", nowMs: 1_200, terminalRows: 24 }).length).toBe(1);
    expect(renderVoiceBarLines(recState, 100, PLAIN_THEME, { effectsMode: "off", nowMs: 1_200, terminalRows: 24 }).length).toBe(1);

    // Silence warning surfaces live during recording when >= 2.5s passes with zero signal.
    const silentLines = renderVoiceBarLines(
      { ...recState, elapsedMs: 3_000, hasAudioData: true, hasSpeechSignal: false, levels: [0, 0, 0], currentLevel: 0 },
      100,
      PLAIN_THEME,
      { effectsMode: "power", nowMs: 1_200, terminalRows: 24 },
    );
    expect(stripAnsi(silentLines.join("\n"))).toContain("no audio");

    // Retry and skip-polish bars stay width-bounded.
    const retryLine = stripAnsi(renderVoiceBarLines({ kind: "retry", message: "HTTP 503 busy", retryable: true }, 80, PLAIN_THEME)[0]!);
    expect(retryLine).toContain("r retry");
    const polishLine = stripAnsi(renderVoiceBarLines({ kind: "polishing", style: "light", startedAtMs: 0, canSkip: true }, 80, PLAIN_THEME, { effectsMode: "power", nowMs: 600 })[0]!);
    expect(polishLine).toContain("s skip");

    // Animation scheduler stops under /effects off and after preview settle window.
    expect(getVoiceBarNextDelayMs(recState, "off", 1000)).toBeNull();
    expect(getVoiceBarNextDelayMs(recState, "power", 1000)).toBe(60);
    expect(getVoiceBarNextDelayMs({ kind: "preview", showing: "polished", canToggle: true, toggleKeyLabel: "Ctrl+,", settledAtMs: 1000 }, "power", 1100)).toBeGreaterThan(0);
    expect(getVoiceBarNextDelayMs({ kind: "preview", showing: "polished", canToggle: true, toggleKeyLabel: "Ctrl+,", settledAtMs: 1000 }, "power", 2000)).toBeNull();
  });

  it("supports instant retry on STT 503 failure, skip-polish via 's', Hold-Space end-to-end, and auto-opens setup panel when unconfigured", async () => {
    const teaHome = makeTempDir("tea-voice-silky-home-");
    let sttAttempt = 0;
    const h = createMockHarness({ initialDraft: "", polishResultText: "已整理文本" });
    let releasePolish!: () => void;
    let onPolishStarted!: () => void;
    const polishStarted = new Promise<void>((r) => { onPolishStarted = r; });
    const reg = h.ctx.modelRegistry as unknown as { streamSimple: ReturnType<typeof vi.fn> };
    reg.streamSimple.mockImplementation((_model: unknown, _payload: unknown, opts: { signal?: AbortSignal }) => ({
      result: async () => {
        onPolishStarted();
        await new Promise<void>((resolve) => {
          releasePolish = resolve;
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (opts?.signal?.aborted) return { stopReason: "aborted", content: "" };
        return { stopReason: "stop", content: "<polished>已整理文本</polished>" };
      },
    }));

    const fakeRec = makeFakeRecorder(false);
    let composerFocused = true;
    let showingAutocomplete = false;
    const ctrl = new VoiceController(h.pi, { TEA_HOME: teaHome, DEEPSEEK_API_KEY: "sk-ds-test" }, {
      getComposer: () => ({ focused: composerFocused, isShowingAutocomplete: () => showingAutocomplete }),
      detectRecorder: () => ({ ok: true, backend: fakeRec.recorder.backend }),
      createRecorder: () => fakeRec.recorder,
      transcribeAudio: async () => {
        sttAttempt += 1;
        if (sttAttempt === 1) return { ok: false, statusCode: 503, retryable: true, error: "STT busy" };
        return { ok: true, text: "原始语音内容" };
      },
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
    ctrl.onSessionStart(h.ctx);
    expect(ctrl.startRecording(h.ctx)).toBe(true);
    await ctrl.stopRecording(h.ctx, "polish");
    expect(ctrl.getBarState().kind).toBe("retry");
    expect(ctrl.hasRetryableAudio()).toBe(true);

    // Retry succeeds without re-recording; pressing 's' mid-polish deterministically skips polish and keeps raw text.
    const retryPromise = ctrl.retryLastTranscription(h.ctx);
    await polishStarted;
    expect(ctrl.getBarState().kind).toBe("polishing");
    expect(h.sendTerminalInput("s")).toEqual({ consume: true });
    releasePolish?.();
    await retryPromise;
    expect(sttAttempt).toBe(2);
    expect(ctrl.hasRetryableAudio()).toBe(false);
    expect(ctrl.getBarState().kind).toBe("preview");
    expect(h.getEditorText()).toBe("原始语音内容");

    // Hold-Space Push-to-Talk through VoiceController respects composer focus & autocomplete gate.
    h.setEditorText("hi");
    showingAutocomplete = true;
    expect(h.sendTerminalInput("\x1b[32;1:1u")).toBeUndefined();
    expect(h.sendTerminalInput("\x1b[32;1:2u")).toBeUndefined();
    expect(ctrl.isRecording()).toBe(false);

    showingAutocomplete = false;
    composerFocused = true;
    expect(h.sendTerminalInput("\x1b[32;1:1u")).toBeUndefined();
    h.setEditorText("hi ");
    expect(h.sendTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(ctrl.isRecording()).toBe(true);
    expect(h.getEditorText()).toBe("hi");
    // Cancel active hold cleanly with Esc.
    expect(h.sendTerminalInput("\x1b")).toEqual({ consume: true });
    expect(ctrl.isRecording()).toBe(false);

    // Auto-opens setup panel when /voice runs with no configured STT credentials.
    let setupOpened = 0;
    const hUnconf = createMockHarness({ initialDraft: "" });
    const emptyReg = {
      getAll: () => [],
      hasConfiguredAuth: () => false,
      getProviderAuthStatus: () => ({ configured: false }),
    };
    (hUnconf.ctx as unknown as { modelRegistry: unknown }).modelRegistry = emptyReg;
    const unconfCtrl = registerVoiceExtension(hUnconf.pi, { TEA_HOME: teaHome }, {
      onOpenSetup: async () => { setupOpened += 1; },
      detectRecorder: () => ({ ok: true, backend: fakeRec.recorder.backend }),
    });
    unconfCtrl.onSessionStart(hUnconf.ctx);
    await hUnconf.commands.get("voice")!.handler("", hUnconf.ctx);
    expect(setupOpened).toBe(1);
  });

  it("renders interactive Voice Setup panel across widths, switches presets, edits dictionary, and runs live STT test", async () => {
    const teaHome = makeTempDir("tea-voice-panel-home-");
    const h = createMockHarness({ initialDraft: "" });
    const env = { TEA_HOME: teaHome, DEEPSEEK_API_KEY: "sk-ds-panel-123456" };
    const fakeRec = makeFakeRecorder(false);
    const snap = buildVoicePanelSnapshot(h.ctx, env, () => ({ ok: true, backend: fakeRec.recorder.backend }));
    const state = new VoicePanelState(snap, "providers");

    for (const tab of ["providers", "behavior", "dictionary"] as const) {
      state.switchTab(tab);
      for (const width of [160, 120, 100, 80, 60, 40]) {
        const lines = renderVoicePanel(state, width, PLAIN_THEME, { terminalRows: 24 });
        expect(lines.length).toBeGreaterThan(4);
        for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    let closedResult: unknown = null;
    const panel = new TeaVoiceSetupPanel({
      ctx: h.ctx,
      env,
      tui: { requestRender: () => {}, terminal: { rows: 24 } },
      theme: PLAIN_THEME,
      onClose: (r) => { closedResult = r; },
      deps: {
        detectRecorder: () => ({ ok: true, backend: fakeRec.recorder.backend }),
        createRecorder: () => fakeRec.recorder,
        transcribeAudio: async () => ({ ok: true, text: "测试识别成功" }),
      },
    });
    expect(panel.capturesViewportInput).toBe(true);
    // Select DeepSeek ASR row (row 1) -> saves preset=deepseek.
    panel.handleInput("\x1b[B"); // Down
    panel.handleInput("\r"); // Enter
    await new Promise((r) => setTimeout(r, 25));
    expect(panel.state.snapshot.config.stt.preset).toBe("deepseek");

    // Live test ('t' starts recording, Enter stops & transcribes -> shows quote).
    panel.handleInput("t");
    await new Promise((r) => setTimeout(r, 15));
    expect(panel.state.testState.kind).toBe("recording");
    panel.handleInput("\r");
    await new Promise((r) => setTimeout(r, 25));
    expect(panel.state.testState.kind).toBe("ok");
    if (panel.state.testState.kind === "ok") {
      expect(panel.state.testState.text).toBe("测试识别成功");
    }

    // Close panel cleanly.
    panel.handleInput("\x1b");
    expect(closedResult).toEqual({ kind: "closed" });
  });

  it("handles /voice setup start-dictation across Pi ui_prompt_end lag, paste/CSI-u input, mouse safety, and live-test forceDisposeSync", async () => {
    const teaHome = makeTempDir("tea-voice-panel-p0-home-");
    const env = { TEA_HOME: teaHome, DEEPSEEK_API_KEY: "sk-ds-p0-test-123" };
    const h = createMockHarness({ initialDraft: "" });
    const fakeRec = makeFakeRecorder(false);

    // 1) P0 #1: Pressing 's' inside /voice setup must start dictation even when Pi emits ui_prompt_end asynchronously later.
    let activeCustomPanel: { handleInput(d: string): void } | null = null;
    (h.ctx.ui as unknown as { custom: unknown }).custom = async (
      factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { handleInput(d: string): void },
    ) => {
      for (const fn of h.eventHandlers.get("ui_prompt_start") ?? []) fn({}, h.ctx);
      return await new Promise((resolve) => {
        const comp = factory({ requestRender: () => {}, terminal: { rows: 24 } }, PLAIN_THEME, {}, (val) => {
          activeCustomPanel = null;
          // Mimic Pi's runner.js: ui.custom resolves BEFORE async ui_prompt_end completes!
          resolve(val);
          setTimeout(() => {
            for (const fn of h.eventHandlers.get("ui_prompt_end") ?? []) fn({}, h.ctx);
          }, 10);
        });
        activeCustomPanel = comp;
      });
    };

    const extCtrl = registerVoiceExtension(h.pi, env, {
      detectRecorder: () => ({ ok: true, backend: fakeRec.recorder.backend }),
      createRecorder: () => fakeRec.recorder,
    });
    for (const fn of h.eventHandlers.get("session_start") ?? []) fn({}, h.ctx);
    const setupPromise = h.commands.get("voice")!.handler("setup", h.ctx);
    expect(activeCustomPanel).not.toBeNull();
    activeCustomPanel!.handleInput("s");
    await setupPromise;
    expect(extCtrl.isRecording()).toBe(true);
    extCtrl.cancelActiveWork(h.ctx);

    // 2) Pre-aborted AbortSignal returns immediately without mounting panel.
    const preAborted = new AbortController();
    preAborted.abort();
    let mounted = false;
    const abortedCtx = {
      ...h.ctx,
      signal: preAborted.signal,
      ui: { ...h.ctx.ui, custom: async () => { mounted = true; return undefined; } },
    } as unknown as ExtensionContext;
    await openVoiceSetupPanel({
      ctx: abortedCtx, env, getEpoch: () => 1, setActivePanel: () => {},
    });
    expect(mounted).toBe(false);

    // 3) P1 #1: Inline panel text input accepts bracketed paste (single & multi-chunk) and Kitty CSI-u shifted keys with length cap.
    const snap = buildVoicePanelSnapshot(h.ctx, env, () => ({ ok: true, backend: fakeRec.recorder.backend }));
    const pState = new VoicePanelState(snap, "providers");
    pState.handleInput("u"); // custom_url
    expect(pState.inputKind).toBe("custom_url");
    pState.handleInput("\x1b[200~https://proxy.example.com/v1\x1b[201~");
    expect(pState.inputBuffer).toBe("https://proxy.example.com/v1");
    pState.handleInput("\x1b");
    pState.handleInput("e"); // custom_key_env (avoids collision with vim 'k' up-navigation)
    pState.handleInput("\x1b[100:68;2u"); // Kitty shifted 'D'
    pState.handleInput("\x1b[45:95;2u"); // Kitty shifted '_'
    pState.handleInput("\x1b[200~KEY_");
    pState.handleInput("NAME\x1b[201~");
    expect(pState.inputBuffer).toBe("D_KEY_NAME");
    pState.handleInput("\x1b[200~" + "A".repeat(300) + "\x1b[201~");
    expect(pState.inputBuffer.length).toBeLessThanOrEqual(128);

    // 4) P1 #5: Left-click on dictionary row does NOT delete term; mouse blocked during transcribing; forceDisposeSync kills test recorder.
    const dictSnap = {
      ...snap,
      config: { ...snap.config, dictionary: ["TeaPromptEditor", "tea-guard"] },
    };
    const dictState = new VoicePanelState(dictSnap, "dictionary");
    dictState.cursor = 1; // "TeaPromptEditor"
    expect(dictState.activateCurrentRow()).toBeNull();
    expect(dictState.handleInput("d")).toEqual({ kind: "dict_remove", term: "TeaPromptEditor" });

    let releaseTranscribe!: () => void;
    const liveRec = makeFakeRecorder(false);
    const panel = new TeaVoiceSetupPanel({
      ctx: h.ctx,
      env,
      tui: { requestRender: () => {}, terminal: { rows: 24 } },
      theme: PLAIN_THEME,
      onClose: () => {},
      deps: {
        detectRecorder: () => ({ ok: true, backend: liveRec.recorder.backend }),
        createRecorder: () => liveRec.recorder,
        transcribeAudio: async () => await new Promise((r) => { releaseTranscribe = () => r({ ok: true, text: "ok" }); }),
      },
    });
    panel.render(80);
    panel.handleInput("t");
    expect(panel.state.testState.kind).toBe("recording");
    // Mouse clicks & wheel are blocked while transcribing too.
    panel.handleInput("\r");
    await new Promise((r) => setTimeout(r, 10));
    expect(panel.state.testState.kind).toBe("transcribing");
    expect(panel.handleMouse({ type: "click", button: "left", x: 15, y: 2 })).toBeUndefined();
    expect(panel.handleMouse({ type: "wheel", wheelDelta: 1, x: 5, y: 4 })).toBeUndefined();
    releaseTranscribe?.();
    await new Promise((r) => setTimeout(r, 10));

    // forceDisposeSync synchronously kills active test recorder.
    panel.handleInput("t");
    expect(panel.state.testState.kind).toBe("recording");
    panel.forceDisposeSync();
    expect(liveRec.killed()).toBe(true);
  });

  it("zero-wipes capture/retry WAV buffers, clears failedAudio on cancel/non-retryable error, protects mid-polish typing, and sanitizes notices", async () => {
    const teaHome = makeTempDir("tea-voice-wipe-home-");
    const env = { TEA_HOME: teaHome, DEEPSEEK_API_KEY: "sk-ds-wipe-123" };

    // 1) FailedVoiceAudioStore.take() transfers ownership so TTL cannot zero an in-flight buffer.
    const store = new FailedVoiceAudioStore();
    const rawWav = Buffer.from([1, 2, 3, 4, 5, 6]);
    store.stash({ wavBuffer: rawWav, durationMs: 500, mode: "raw", providerLabel: "deepseek" }, () => {});
    expect(store.has()).toBe(true);
    const taken = store.take();
    expect(store.has()).toBe(false);
    expect(taken?.wavBuffer[0]).toBe(1);
    taken?.wavBuffer.fill(0);

    // 2) stopRecording zero-wipes recording.wavBuffer, and cancelling retry or non-retryable error clears failedAudio (unblocking Hold-Space).
    const h = createMockHarness({ initialDraft: "" });
    let capturedRef: Buffer | null = null;
    let sttMode: "retryable" | "fatal" = "retryable";
    const fakeRec = makeFakeRecorder(false);
    const origStop = fakeRec.recorder.stop;
    fakeRec.recorder.stop = async () => {
      const res = await origStop();
      capturedRef = res.wavBuffer;
      return res;
    };
    const ctrl = new VoiceController(h.pi, env, {
      detectRecorder: () => ({ ok: true, backend: fakeRec.recorder.backend }),
      createRecorder: () => fakeRec.recorder,
      transcribeAudio: async () =>
        sttMode === "retryable"
          ? { ok: false, statusCode: 503, retryable: true, error: "busy" }
          : { ok: false, statusCode: 400, retryable: false, error: "bad audio" },
    });
    ctrl.onSessionStart(h.ctx);
    expect(ctrl.startRecording(h.ctx)).toBe(true);
    await ctrl.stopRecording(h.ctx, "raw");
    expect(capturedRef).not.toBeNull();
    // Original capture buffer is zero-wiped while stashed retry copy remains intact!
    expect(capturedRef!.every((b) => b === 0)).toBe(true);
    expect(ctrl.hasRetryableAudio()).toBe(true);

    // Non-retryable error on retry clears failedAudio so Hold-Space is unblocked immediately.
    sttMode = "fatal";
    await ctrl.retryLastTranscription(h.ctx);
    expect(ctrl.hasRetryableAudio()).toBe(false);
    expect(h.sendTerminalInput("\x1b[32;1:2u")).toEqual({ consume: true });
    expect(ctrl.isRecording()).toBe(true);
    ctrl.cancelActiveWork(h.ctx);

    // 3) Recorder.stop() rejection recovers cleanly without wedging busy state.
    const rejectingRec = makeFakeRecorder(false);
    rejectingRec.recorder.stop = async () => { throw new Error("ffmpeg crashed"); };
    const rejCtrl = new VoiceController(h.pi, env, {
      detectRecorder: () => ({ ok: true, backend: rejectingRec.recorder.backend }),
      createRecorder: () => rejectingRec.recorder,
    });
    rejCtrl.onSessionStart(h.ctx);
    expect(rejCtrl.startRecording(h.ctx)).toBe(true);
    await rejCtrl.stopRecording(h.ctx, "raw");
    expect(rejCtrl.getBarState().kind).toBe("notice");

    // 4) P1 #3: handleBusyInput does not hijack 's' after manual draft edits or when composer is unfocused, and restores explicitText on skip.
    let composerFocused = true;
    const hPol = createMockHarness({ initialDraft: "hello" });
    let onStartPolish!: () => void;
    let releasePolish!: () => void;
    const reg = hPol.ctx.modelRegistry as unknown as { streamSimple: ReturnType<typeof vi.fn> };
    reg.streamSimple.mockImplementation((_m: unknown, _p: unknown, opts: { signal?: AbortSignal }) => ({
      result: async () => {
        onStartPolish();
        await new Promise<void>((r) => {
          releasePolish = r;
          opts?.signal?.addEventListener("abort", () => r(), { once: true });
        });
        return { stopReason: "aborted", content: "" };
      },
    }));
    const polCtrl = new VoiceController(hPol.pi, env, {
      getComposer: () => ({ focused: composerFocused, isShowingAutocomplete: () => false }),
      collectContext: async () => ({
        style: "light", entries: [], workspacePaths: [], availableSkills: [], sessionState: {}, dictionary: [], allowedSkillNames: new Set(),
      }),
    });
    polCtrl.onSessionStart(hPol.ctx);

    // Case A: composer unfocused -> 's' and Esc are NOT consumed.
    let pStarted = new Promise<void>((r) => { onStartPolish = r; });
    const runA = polCtrl.polishDraft(hPol.ctx, { fromCommand: true });
    await pStarted;
    composerFocused = false;
    expect(hPol.sendTerminalInput("s")).toBeUndefined();
    expect(hPol.sendTerminalInput("\x1b")).toBeUndefined();
    composerFocused = true;
    // User edits draft manually -> pressing 's' is NOT consumed (passes through to editor!).
    hPol.setEditorText("hello edit");
    expect(hPol.sendTerminalInput("s")).toBeUndefined();
    releasePolish?.();
    await runA;

    // Case B: /polish <explicitText> on empty editor + 's' skip writes explicitText into editor!
    hPol.setEditorText("");
    pStarted = new Promise<void>((r) => { onStartPolish = r; });
    const runB = polCtrl.polishDraft(hPol.ctx, { explicitText: "帮我查一下日志", fromCommand: true });
    await pStarted;
    expect(hPol.sendTerminalInput("s")).toEqual({ consume: true });
    releasePolish?.();
    await runB;
    expect(hPol.getEditorText()).toBe("帮我查一下日志");

    // 5) P1 #4: toggleRecording when voice.enabled=false notifies user, and /voice status sanitizes ANSI in stt.source.
    const disHome = makeTempDir("tea-voice-disabled-home-");
    writeFileSync(join(disHome, "tea.local.json"), JSON.stringify({ voice: { enabled: false } }));
    const hDis = createMockHarness({ initialDraft: "" });
    const disCtrl = registerVoiceExtension(hDis.pi, { TEA_HOME: disHome }, { onOpenSetup: async () => {} });
    disCtrl.onSessionStart(hDis.ctx);
    await disCtrl.toggleRecording(hDis.ctx);
    expect(hDis.notifications.some((n) => n.message.includes("disabled"))).toBe(true);

    const hSan = createMockHarness({ initialDraft: "" });
    (hSan.ctx.modelRegistry as unknown as { getProviderAuthStatus: () => unknown }).getProviderAuthStatus = () => ({
      configured: true, source: "environment", label: "OPENAI_API_KEY\x1b[31m\u202e",
    });
    registerVoiceExtension(hSan.pi, { TEA_HOME: teaHome, OPENAI_API_KEY: "sk-123" });
    await hSan.commands.get("voice")!.handler("status", hSan.ctx);
    const statusMsg = hSan.notifications.at(-1)?.message ?? "";
    expect(statusMsg).not.toContain("\x1b");
    expect(statusMsg).not.toContain("\u202e");

    // 6) Width 0/20, truecolor light/dark themes, and live TUI_EFFECTS_CHANGED_EVENT sync.
    const recState = {
      kind: "recording" as const, elapsedMs: 1200, maxSeconds: 120, levels: [0.3, 0.7], currentLevel: 0.7,
      hasAudioData: true, hasSpeechSignal: true, autoPolish: true, triggerMode: "tap" as const, providerLabel: "deepseek",
    };
    expect(renderVoiceBarLines(recState, 0, PLAIN_THEME)).toEqual([]);
    const narrow20 = renderVoiceBarLines(recState, 20, PLAIN_THEME, { effectsMode: "power", terminalRows: 24, nowMs: 500 });
    expect(narrow20).toHaveLength(1);
    expect(measureVisibleWidth(narrow20[0]!)).toBeLessThanOrEqual(20);
    const truecolorTheme = {
      fg: (_c: string, t: string) => `\x1b[38;2;200;200;200m${t}\x1b[39m`,
      bold: (t: string) => t,
      appearance: "light" as const,
    };
    const tcLines = renderVoiceBarLines(recState, 100, truecolorTheme, { effectsMode: "power", effectsPreset: "jade", terminalRows: 24, nowMs: 500 });
    expect(tcLines).toHaveLength(2);
    expect(tcLines.join("\n")).toContain("\x1b[38;2;");

    let effectsCb: ((p: unknown) => void) | null = null;
    const hEff = createMockHarness({ initialDraft: "" });
    (hEff.pi as unknown as { events: { on: (name: string, fn: (p: unknown) => void) => () => void } }).events = {
      on: (name, fn) => {
        if (name === TUI_EFFECTS_CHANGED_EVENT) effectsCb = fn;
        return () => { effectsCb = null; };
      },
    };
    const effCtrl = new VoiceController(hEff.pi, env, {
      detectRecorder: () => ({ ok: true, backend: fakeRec.recorder.backend }),
      createRecorder: () => fakeRec.recorder,
    });
    effCtrl.onSessionStart(hEff.ctx);
    expect(effectsCb).not.toBeNull();
    effectsCb!({ mode: "off", preset: "flames" });
    effCtrl.onSessionShutdown(hEff.ctx);
    expect(effectsCb).toBeNull();
  });
});
