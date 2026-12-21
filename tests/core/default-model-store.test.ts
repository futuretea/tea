import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { persistDefaultPiModel } from "../../src/core/config/default-model-store.js";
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

describe("persistDefaultPiModel and TUI model_select default persistence", () => {
  it("writes defaultProvider/defaultModel atomically, preserves unrelated settings, and updates non-empty enabledModels", async () => {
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

    // Preserves unrelated keys and appends missing model to non-empty enabledModels (case-insensitive dedup)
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
  });

  it("refuses symlinks, invalid/non-object JSON, and empty provider/model IDs", async () => {
    const teaHome = makeTempDir("tea-default-model-sec-");
    const outside = makeTempDir("tea-default-model-out-");
    const outsideFile = join(outside, "target.json");
    writeFileSync(outsideFile, '{"keep":true}\n', "utf8");
    symlinkSync(outsideFile, join(teaHome, "settings.json"));

    const symRes = await persistDefaultPiModel(teaHome, "openai", "gpt-5");
    expect(symRes.ok).toBe(false);
    expect(readFileSync(outsideFile, "utf8")).toBe('{"keep":true}\n');

    const badJsonHome = makeTempDir("tea-default-model-badjson-");
    writeFileSync(join(badJsonHome, "settings.json"), "{not-valid-json", "utf8");
    const badRes = await persistDefaultPiModel(badJsonHome, "openai", "gpt-5");
    expect(badRes.ok).toBe(false);
    expect(readFileSync(join(badJsonHome, "settings.json"), "utf8")).toBe("{not-valid-json");

    const arrayHome = makeTempDir("tea-default-model-array-");
    writeFileSync(join(arrayHome, "settings.json"), "[]\n", "utf8");
    const arrRes = await persistDefaultPiModel(arrayHome, "openai", "gpt-5");
    expect(arrRes.ok).toBe(false);

    const emptyRes = await persistDefaultPiModel(arrayHome, " ", "gpt-5");
    expect(emptyRes.ok).toBe(false);
  });

  it("persists interactive TUI model_select (set/cycle), ignores restore/non-TUI, and coalesces rapid switches", async () => {
    const teaHome = makeTempDir("tea-default-model-ext-");
    const settingsPath = join(teaHome, "settings.json");
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
    const pi = {
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => Promise<void> | void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      getThinkingLevel: () => "medium",
      setThinkingLevel() {},
    } as unknown as ExtensionAPI;

    registerEffortExtension(pi, { ...process.env, TEA_HOME: teaHome });

    const notifications: Array<{ msg: string; level: string }> = [];
    const makeCtx = (hasUI: boolean, mode = "tui"): ExtensionContext =>
      ({
        hasUI,
        mode,
        ui: {
          notify(msg: string, level = "info") {
            notifications.push({ msg, level });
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

    // 1) Interactive TUI "set" (Enter in /model) persists as default
    const tuiCtx = makeCtx(true, "tui");
    await emitModelSelect({ provider: "openai", id: "gpt-5" }, "set", tuiCtx);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultProvider: "openai",
      defaultModel: "gpt-5",
    });
    expect(notifications.some((n) => n.msg.includes("Saved default model: openai/gpt-5"))).toBe(true);

    // 2) "restore" MUST NOT overwrite global default
    await emitModelSelect({ provider: "anthropic", id: "old-session-model" }, "restore", tuiCtx);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultProvider: "openai",
      defaultModel: "gpt-5",
    });

    // 3) Non-TUI / headless session MUST NOT overwrite global default
    await emitModelSelect({ provider: "google", id: "gemini-2.5-pro" }, "set", makeCtx(false, "print"));
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultProvider: "openai",
      defaultModel: "gpt-5",
    });

    // 4) Interactive TUI "cycle" and rapid concurrent switches settle on the final model
    await Promise.all([
      emitModelSelect({ provider: "anthropic", id: "claude-sonnet-4" }, "cycle", tuiCtx),
      emitModelSelect({ provider: "google", id: "gemini-2.5-pro" }, "cycle", tuiCtx),
      emitModelSelect({ provider: "anthropic", id: "claude-opus-4" }, "set", tuiCtx),
    ]);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4",
    });
  });
});
