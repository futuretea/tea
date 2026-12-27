import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig, syncGlobalPiSettings } from "../../src/core/config-layers.js";
import {
  isTerminalColorDisabled,
  isTuiEffectsAllowed,
  normalizeEffectsDisplayMode,
  persistDisplayConfig,
  resolveEffectiveEffectsState,
} from "../../src/core/config/display-config.js";

const dirs: string[] = [];
function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("display config layering, Pi sync, sanitization, and atomic persistence", () => {
  it("defaults to collapsed tools and thinking when unconfigured and preserves explicit settings.json", async () => {
    const teaHome = makeDir("tea-display-home-");
    const repo = makeDir("tea-display-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    const { effective } = resolveEffectiveConfig(teaHome, repo, env);
    expect(effective.display).toEqual({ tools: "compact", thinking: "collapsed", narration: "auto" });

    await syncGlobalPiSettings(teaHome, env);
    const first = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(first.hideThinkingBlock).toBe(true);

    // Explicit user toggle in settings.json stays preserved when display.thinking is not set in Layer 2-3.
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({ ...first, hideThinkingBlock: false }));
    await syncGlobalPiSettings(teaHome, env);
    const second = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(second.hideThinkingBlock).toBe(false);
  });

  it("merges Layer 2 and Layer 3 display config, supports verbose alias, and syncs display.thinking to settings.json", async () => {
    const teaHome = makeDir("tea-display-merge-home-");
    const repo = makeDir("tea-display-merge-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ display: { tools: "verbose", thinking: "expanded", maxToolLines: 12 } }),
    );
    const shared = resolveEffectiveConfig(teaHome, repo, env);
    expect(shared.effective.display).toEqual({ tools: "expanded", thinking: "expanded", narration: "auto", maxToolLines: 12 });

    const synced = await syncGlobalPiSettings(teaHome, env);
    expect(synced.syncedKeys).toContain("hideThinkingBlock");
    const settings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settings.hideThinkingBlock).toBe(false);

    // Layer 3 tea.local.json overrides Layer 2 tea.config.json (and clamps maxToolLines into 3..200)
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ display: { tools: "compact", thinking: "collapsed", maxToolLines: 500 } }),
    );
    const local = resolveEffectiveConfig(teaHome, repo, env);
    expect(local.effective.display).toEqual({ tools: "compact", thinking: "collapsed", narration: "auto", maxToolLines: 200 });

    await syncGlobalPiSettings(teaHome, env);
    const afterLocal = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(afterLocal.hideThinkingBlock).toBe(true);

    // Lower clamp (< 3 -> 3) and invalid non-number maxToolLines ignored
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { maxToolLines: 1 } }));
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.display.maxToolLines).toBe(3);
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { maxToolLines: "invalid" } }));
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.display.maxToolLines).toBe(12);
  });

  it("strips display from untrusted Layer 4 project config with a security warning", () => {
    const teaHome = makeDir("tea-display-l4-home-");
    const repo = makeDir("tea-display-l4-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ display: { tools: "expanded", thinking: "expanded", maxToolLines: 99 } }),
    );

    const res = resolveEffectiveConfig(teaHome, repo, env);
    expect(res.effective.display).toEqual({ tools: "compact", thinking: "collapsed", narration: "auto" });
    expect(res.warnings.some((w) => w.includes('disallowed project config top-level key "display"'))).toBe(true);
  });

  it("persists display updates atomically and refuses symlinks or corrupt JSON", async () => {
    const teaHome = makeDir("tea-display-persist-");
    const localPath = join(teaHome, "tea.local.json");

    const ok = await persistDisplayConfig(localPath, "local", { tools: "expanded" });
    expect(ok).toMatchObject({ ok: true, configPath: localPath });
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({ display: { tools: "expanded" } });

    const ok2 = await persistDisplayConfig(localPath, "local", { thinking: "expanded", maxToolLines: 12 });
    expect(ok2).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      display: { tools: "expanded", thinking: "expanded", maxToolLines: 12 },
    });

    // Non-finite maxToolLines must NOT wipe existing value or persist empty display object.
    const okNan = await persistDisplayConfig(localPath, "local", { maxToolLines: Number.NaN });
    expect(okNan).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      display: { tools: "expanded", thinking: "expanded", maxToolLines: 12 },
    });
    const emptyPath = join(teaHome, "empty-nan.json");
    expect(await persistDisplayConfig(emptyPath, "local", { maxToolLines: Number.POSITIVE_INFINITY })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(emptyPath, "utf8"))).toEqual({});

    // Corrupt JSON must not be clobbered
    const badPath = join(teaHome, "corrupt.json");
    writeFileSync(badPath, "{ invalid json");
    const badRes = await persistDisplayConfig(badPath, "local", { tools: "compact" });
    expect(badRes.ok).toBe(false);
    expect(readFileSync(badPath, "utf8")).toBe("{ invalid json");

    // Symlink must be refused
    const targetPath = join(teaHome, "real.json");
    writeFileSync(targetPath, "{}\n");
    const linkPath = join(teaHome, "link.json");
    symlinkSync(targetPath, linkPath);
    const linkRes = await persistDisplayConfig(linkPath, "local", { tools: "compact" });
    expect(linkRes.ok).toBe(false);
  });

  it("layers, strips on Layer 4, persists display.effects, and gates on NO_COLOR/TERM=dumb", async () => {
    const teaHome = makeDir("tea-display-effects-home-");
    const repo = makeDir("tea-display-effects-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    // Default omitted -> power + jade unless env disables color; true / "on" normalize to "power"
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.display.effects).toBeUndefined();
    expect(resolveEffectiveEffectsState(undefined, { TERM: "xterm-256color" })).toEqual({
      mode: "power",
      preset: "jade",
      enabled: true,
    });
    expect(resolveEffectiveEffectsState({ effects: true }, { TERM: "xterm-256color" })).toEqual({
      mode: "power",
      preset: "jade",
      enabled: true,
    });
    expect(normalizeEffectsDisplayMode("on")).toBe("power");
    expect(isTuiEffectsAllowed(undefined, { TERM: "xterm-256color" })).toBe(true);
    expect(isTuiEffectsAllowed(undefined, { NO_COLOR: "1", TERM: "xterm-256color" })).toBe(false);
    expect(isTuiEffectsAllowed(undefined, { NO_COLOR: "", TERM: "xterm-256color" })).toBe(true);
    expect(isTuiEffectsAllowed(undefined, { TERM: "dumb" })).toBe(false);
    expect(isTuiEffectsAllowed(false, { TERM: "xterm-256color" })).toBe(false);
    expect(isTerminalColorDisabled({ TERM: "DUMB" })).toBe(true);

    // Layer 2 false -> Layer 3 true override -> invalid non-boolean ignored
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ display: { effects: false } }));
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.display.effects).toBe(false);
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { effects: true } }));
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.display.effects).toBe(true);
    writeFileSync(join(teaHome, "tea.local.json"), JSON.stringify({ display: { effects: "on" } }));
    expect(resolveEffectiveConfig(teaHome, repo, env).effective.display.effects).toBe(false);

    // Layer 4 stripped with security warning
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(join(repo, ".tea", "config.json"), JSON.stringify({ display: { effects: true } }));
    const l4 = resolveEffectiveConfig(teaHome, repo, env);
    expect(l4.effective.display.effects).toBe(false);
    expect(l4.warnings.some((w) => w.includes('disallowed project config top-level key "display"'))).toBe(true);

    // Atomic persistence
    const localPath = join(teaHome, "tea.local.json");
    writeFileSync(localPath, JSON.stringify({ display: { tools: "compact" } }));
    const persisted = await persistDisplayConfig(localPath, "local", { effects: false });
    expect(persisted).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      display: { tools: "compact", effects: false },
    });

    // Power mode & preset layering, resolution, and atomic persistence
    const powerPersist = await persistDisplayConfig(localPath, "local", {
      effects: "power",
      effectsPreset: "fireworks",
    });
    expect(powerPersist).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(localPath, "utf8"))).toEqual({
      display: { tools: "compact", effects: "power", effectsPreset: "fireworks" },
    });
    const resolvedPower = resolveEffectiveConfig(teaHome, repo, env).effective.display;
    expect(resolvedPower.effects).toBe("power");
    expect(resolvedPower.effectsPreset).toBe("fireworks");
    expect(resolveEffectiveEffectsState(resolvedPower, { TERM: "xterm-256color" })).toEqual({
      mode: "power",
      preset: "fireworks",
      enabled: true,
    });
    expect(resolveEffectiveEffectsState(resolvedPower, { NO_COLOR: "1" })).toEqual({
      mode: "off",
      preset: "fireworks",
      enabled: false,
    });
  });
});
