import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { persistDefaultPiModel, persistDefaultPiThinkingLevel } from "../../src/core/config/default-model-store.js";
import { registerEffortExtension } from "../../src/extensions/effort-ext.js";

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

describe("persistDefaultPiModel/ThinkingLevel and prompt-to-save UX", () => {
  it("writes defaultProvider/defaultModel/defaultThinkingLevel atomically, preserves unrelated settings, and updates non-empty enabledModels", async () => {
    const teaHome = makeTempDir("tea-default-model-");
    const settingsPath = join(teaHome, "settings.json");

    // Creates settings.json when missing
    const first = await persistDefaultPiModel(teaHome, "anthropic", "claude-sonnet-4");
    expect(first).toEqual({
      ok: true,
      settingsPath,
      provider: "anthropic",
      modelId: "claude-sonnet-4",
      changed: true,
    });
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4",
    });

    // Idempotent no-op when already persisted
    const repeat = await persistDefaultPiModel(teaHome, "anthropic", "claude-sonnet-4");
    expect(repeat.ok && repeat.changed).toBe(false);

    // Preserves unrelated keys, keeps empty enabledModels untouched, and appends to non-empty enabledModels
    writeFileSync(settingsPath, `${JSON.stringify({ theme: "tea-dark", enabledModels: [] }, null, 2)}\n`, "utf8");
    const emptyScope = await persistDefaultPiModel(teaHome, "openai", "gpt-5");
    expect(emptyScope.ok && emptyScope.changed).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).enabledModels).toEqual([]);

    writeFileSync(
      settingsPath,
      `${JSON.stringify({ theme: "tea-dark", hideThinkingBlock: true, enabledModels: ["openai/gpt-5"] }, null, 2)}\n`,
      "utf8",
    );
    const updated = await persistDefaultPiModel(teaHome, "anthropic", "claude-opus-4");
    expect(updated.ok && updated.changed).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      theme: "tea-dark",
      hideThinkingBlock: true,
      enabledModels: ["openai/gpt-5", "anthropic/claude-opus-4"],
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4",
    });

    const caseDup = await persistDefaultPiModel(teaHome, "OPENAI", "GPT-5");
    expect(caseDup.ok && caseDup.changed).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).enabledModels).toEqual([
      "openai/gpt-5",
      "anthropic/claude-opus-4",
    ]);

    // Persists defaultThinkingLevel cleanly without touching other keys
    const eff1 = await persistDefaultPiThinkingLevel(teaHome, "high");
    expect(eff1).toEqual({ ok: true, settingsPath, level: "high", changed: true });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultThinkingLevel).toBe("high");
    const eff2 = await persistDefaultPiThinkingLevel(teaHome, "high");
    expect(eff2.ok && eff2.changed).toBe(false);
  });

  it("refuses symlinked files/dirs, invalid/non-object JSON, and empty provider/model IDs", async () => {
    const teaHome = makeTempDir("tea-default-model-sec-");
    const outside = makeTempDir("tea-default-model-out-");
    const outsideFile = join(outside, "target.json");
    writeFileSync(outsideFile, '{"keep":true}\n', "utf8");
    symlinkSync(outsideFile, join(teaHome, "settings.json"));

    const symRes = await persistDefaultPiModel(teaHome, "openai", "gpt-5");
    expect(symRes.ok).toBe(false);
    expect(readFileSync(outsideFile, "utf8")).toBe('{"keep":true}\n');

    const symlinkParentRoot = makeTempDir("tea-default-model-symdir-");
    const symlinkTeaHome = join(symlinkParentRoot, "linked-home");
    symlinkSync(outside, symlinkTeaHome);
    const symDirRes = await persistDefaultPiThinkingLevel(symlinkTeaHome, "high");
    expect(symDirRes.ok).toBe(false);

    const badJsonHome = makeTempDir("tea-default-model-badjson-");
    writeFileSync(join(badJsonHome, "settings.json"), "{not-valid-json", "utf8");
    const badRes = await persistDefaultPiModel(badJsonHome, "openai", "gpt-5");
    expect(badRes.ok).toBe(false);
    expect(readFileSync(join(badJsonHome, "settings.json"), "utf8")).toBe("{not-valid-json");

    const dirAsFileHome = makeTempDir("tea-default-model-dirfile-");
    mkdirSync(join(dirAsFileHome, "settings.json"));
    const dirFileRes = await persistDefaultPiModel(dirAsFileHome, "openai", "gpt-5");
    expect(dirFileRes.ok).toBe(false);

    const arrayHome = makeTempDir("tea-default-model-array-");
    writeFileSync(join(arrayHome, "settings.json"), "[]\n", "utf8");
    const arrRes = await persistDefaultPiModel(arrayHome, "openai", "gpt-5");
    expect(arrRes.ok).toBe(false);

    const emptyRes = await persistDefaultPiModel(arrayHome, " ", "gpt-5");
    expect(emptyRes.ok).toBe(false);
  });

  it("keeps model & effort session-only by default and prompts via ctx.ui.select whether to save to settings.json", async () => {
    const teaHome = makeTempDir("tea-default-model-ext-");
    const settingsPath = join(teaHome, "settings.json");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    let thinkingLevel = "medium";
    const piSettings: Record<string, unknown> = {};

    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => Promise<void> | void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, spec);
      },
      getThinkingLevel: () => thinkingLevel,
      setThinkingLevel: (level: string) => {
        thinkingLevel = level;
      },
      getSettings: () => piSettings,
    } as unknown as ExtensionAPI;

    registerEffortExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const notifications: Array<{ msg: string; level: string }> = [];
    const selectQueue: Array<string | undefined> = [];
    const selectPrompts: Array<{ title: string; options: string[] }> = [];
    const makeCtx = (hasUI: boolean, mode = "tui"): ExtensionContext =>
      ({
        hasUI,
        mode,
        model: { provider: "openai", id: "gpt-5", reasoning: true },
        ui: {
          notify(msg: string, level = "info") {
            notifications.push({ msg, level });
          },
          async select(title: string, options: string[], opts?: { signal?: AbortSignal }) {
            expect(opts?.signal).toBeInstanceOf(AbortSignal);
            selectPrompts.push({ title, options });
            return selectQueue.shift();
          },
        },
      }) as unknown as ExtensionContext;

    const emitModelSelect = async (
      model: { provider: string; id: string },
      source: "set" | "cycle" | "restore",
      ctx: ExtensionContext,
    ) => {
      for (const h of handlers.get("model_select") ?? []) {
        await h({ type: "model_select", model, previousModel: undefined, source }, ctx);
      }
    };

    const tuiCtx = makeCtx(true, "tui");

    // 1) Choosing "Current session only" (or cancelling) on model_select leaves settings.json untouched
    selectQueue.push("Current session only");
    await emitModelSelect({ provider: "openai", id: "gpt-5" }, "set", tuiCtx);
    expect(selectPrompts).toHaveLength(1);
    expect(existsSync(settingsPath)).toBe(false);

    // 2) Choosing "Save to settings.json (default)" writes defaultProvider/defaultModel
    selectQueue.push("Save to settings.json (default)");
    await emitModelSelect({ provider: "openai", id: "gpt-5" }, "set", tuiCtx);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultProvider: "openai",
      defaultModel: "gpt-5",
    });
    expect(notifications.some((n) => n.msg.includes("Saved default model: openai/gpt-5"))).toBe(true);

    // 3) Already saved on disk skips duplicate prompt; AND Ctrl+S (in-memory pi.getSettings() delta before disk flush) skips prompt
    const promptsBeforeAlreadySaved = selectPrompts.length;
    await emitModelSelect({ provider: "openai", id: "gpt-5" }, "set", tuiCtx);
    expect(selectPrompts.length).toBe(promptsBeforeAlreadySaved);

    // Simulate Pi Ctrl+S updating in-memory piSettings synchronously to google/gemini-2.5-pro before disk flush
    piSettings.defaultProvider = "google";
    piSettings.defaultModel = "gemini-2.5-pro";
    await emitModelSelect({ provider: "google", id: "gemini-2.5-pro" }, "set", tuiCtx);
    expect(selectPrompts.length).toBe(promptsBeforeAlreadySaved);

    // 3b) Reverting back to the initial in-memory default after saving another model on disk MUST still prompt (P1 regression)
    //     Here piSettings is stale at google/gemini-2.5-pro while disk has openai/gpt-5;
    //     saving anthropic/claude-opus-4 on disk and then reverting back to google/gemini-2.5-pro MUST prompt and update disk!
    selectQueue.push("Save to settings.json (default)");
    await emitModelSelect({ provider: "anthropic", id: "claude-opus-4" }, "set", tuiCtx);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultModel).toBe("claude-opus-4");
    selectQueue.push("Save to settings.json (default)");
    await emitModelSelect({ provider: "google", id: "gemini-2.5-pro" }, "set", tuiCtx);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultModel).toBe("gemini-2.5-pro");

    // 4) "restore", "cycle", RPC mode (hasUI: true, mode: "rpc"), and print mode never prompt or write
    const promptsBeforeSkips = selectPrompts.length;
    await emitModelSelect({ provider: "anthropic", id: "claude-opus-4" }, "restore", tuiCtx);
    await emitModelSelect({ provider: "anthropic", id: "claude-opus-4" }, "cycle", tuiCtx);
    await emitModelSelect({ provider: "anthropic", id: "claude-opus-4" }, "set", makeCtx(true, "rpc"));
    await emitModelSelect({ provider: "anthropic", id: "claude-opus-4" }, "set", makeCtx(false, "print"));
    expect(selectPrompts.length).toBe(promptsBeforeSkips);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultModel).toBe("gemini-2.5-pro");

    // 5) /effort prompts after selection, skips if disk already matches, and allows reverting back to initial effort even with stale piSettings
    piSettings.defaultThinkingLevel = "medium";
    const effortCmd = commands.get("effort")!;
    selectQueue.push("Current session only");
    await effortCmd.handler("low", tuiCtx);
    expect(thinkingLevel).toBe("low");
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultThinkingLevel).toBeUndefined();

    selectQueue.push("Save to settings.json (default)");
    await effortCmd.handler("high", tuiCtx);
    expect(thinkingLevel).toBe("high");
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultThinkingLevel).toBe("high");
    expect(notifications.some((n) => n.msg.includes("Main session effort: high (saved to"))).toBe(true);

    // Reverting to "medium" while stale piSettings still holds "medium" MUST still prompt because disk holds "high"
    selectQueue.push("Save to settings.json (default)");
    await effortCmd.handler("medium", tuiCtx);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultThinkingLevel).toBe("medium");

    // 5b) session_tree aborts an in-flight save prompt without mutating settings.json
    let capturedAbortSignal: AbortSignal | undefined;
    const abortableCtx = {
      ...tuiCtx,
      ui: {
        notify: tuiCtx.ui.notify,
        select(_title: string, _options: string[], opts?: { signal?: AbortSignal }) {
          capturedAbortSignal = opts?.signal;
          return new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve("Save to settings.json (default)"), { once: true });
          });
        },
      },
    } as unknown as ExtensionContext;
    const inflight = emitModelSelect({ provider: "anthropic", id: "claude-sonnet-4" }, "set", abortableCtx);
    for (const h of handlers.get("session_tree") ?? []) await h({ type: "session_tree" }, abortableCtx);
    await inflight;
    expect(capturedAbortSignal?.aborted).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).defaultModel).toBe("gemini-2.5-pro");

    // 6) Warning notice surfaced when persisting fails (e.g. corrupt settings.json)
    writeFileSync(settingsPath, "{broken", "utf8");
    selectQueue.push("Save to settings.json (default)");
    await emitModelSelect({ provider: "anthropic", id: "claude-sonnet-4" }, "set", tuiCtx);
    expect(notifications.some((n) => n.level === "warning" && n.msg.includes("Failed to save default model"))).toBe(true);
  });
});
