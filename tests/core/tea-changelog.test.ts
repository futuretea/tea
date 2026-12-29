import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncGlobalPiSettings } from "../../src/core/config-layers.js";
import { checkForTeaUpdate, readAutoUpdateState } from "../../src/core/config/auto-update.js";
import {
  compareSemverCore,
  consumePendingTeaChangelog,
  filterTeaChangelogEntries,
  formatTeaChangelogPlainText,
  parseTeaChangelog,
  readBundledTeaChangelog,
  resolveBundledChangelogPath,
  selectNewTeaChangelogEntries,
} from "../../src/core/config/changelog/index.js";
import {
  TeaChangelogPanelState,
  renderTeaChangelogPanel,
  renderTeaStartupChangelogLines,
} from "../../src/core/config/changelog/render.js";
import { SUPPRESSED_PI_CHANGELOG_VERSION } from "../../src/core/config/pi-settings-sync.js";
import { resolveSlashCommandSyntaxHint } from "../../src/core/tui/terminal-ux.js";
import { stripAnsi } from "../../src/core/tui/tui-primitives.js";
import {
  TeaChangelogPanel,
  registerStartupHeaderExtension,
} from "../../src/extensions/startup-header-ext.js";
import {
  installModelCommandInterceptor,
  parseChangelogSlashCommand,
} from "../../src/extensions/tui/model-picker-host.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

const SAMPLE_CHANGELOG = `# Changelog

## [Unreleased]

- Pending change not yet released.

## [0.21.1] - 2026-12-29

- Add session-only /ride mode.
- Add full-reply copy chip.

## [0.21.0] - 2026-12-28

### Added

- Long-reply jump-to-top chip.
- Auto-background read-only subagents.

## [0.20.0] - 2026-12-28

- Colored settled assistant Markdown.
`;

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pi changelog suppression & Tea changelog core", () => {
  it("pins lastChangelogVersion to SUPPRESSED_PI_CHANGELOG_VERSION in settings.json on sync", async () => {
    const teaHome = makeTempDir("tea-pi-changelog-suppress-");
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({ lastChangelogVersion: "1.9.1" }), "utf8");

    const first = await syncGlobalPiSettings(teaHome, {});
    expect(first.syncedKeys).toContain("lastChangelogVersion");
    const saved = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(saved.lastChangelogVersion).toBe(SUPPRESSED_PI_CHANGELOG_VERSION);

    // Subsequent sync hits fast unchanged path without mutating settings.json
    const second = await syncGlobalPiSettings(teaHome, {});
    expect(second.syncedKeys).not.toContain("lastChangelogVersion");

    // Verify sentinel is strictly higher than any realistic Pi version
    expect(compareSemverCore("1.12.0", SUPPRESSED_PI_CHANGELOG_VERSION)).toBeLessThan(0);
    expect(compareSemverCore("99.99.99", SUPPRESSED_PI_CHANGELOG_VERSION)).toBeLessThan(0);
  });

  it("parses, sanitizes, selects, and filters Tea CHANGELOG.md entries accurately", () => {
    const bundled = readBundledTeaChangelog(resolveBundledChangelogPath());
    expect(bundled.length).toBeGreaterThanOrEqual(5);
    expect(bundled.some((e) => e.version === "0.21.1")).toBe(true);

    const parsed = parseTeaChangelog(`${SAMPLE_CHANGELOG}\n- Untrusted\x1b[31m\u202eText\n`);
    expect(parsed.map((e) => e.version)).toEqual(["Unreleased", "0.21.1", "0.21.0", "0.20.0"]);
    expect(parsed[0]?.unreleased).toBe(true);
    expect(parsed[1]?.date).toBe("2026-12-29");
    expect(parsed[3]?.lines.join("\n")).not.toContain("\x1b");
    expect(parsed[3]?.lines.join("\n")).not.toContain("\u202e");

    // Strict (lastSeen, current] selection excludes Unreleased, <= lastSeen, and > current
    const upgraded = selectNewTeaChangelogEntries(parsed, "0.20.0", "0.21.1");
    expect(upgraded.map((e) => e.version)).toEqual(["0.21.1", "0.21.0"]);
    expect(selectNewTeaChangelogEntries(parsed, "0.21.1-next.1", "0.21.1")).toEqual([]);
    expect(selectNewTeaChangelogEntries(parsed, "0.20.0", "0.21.0").map((e) => e.version)).toEqual(["0.21.0"]);

    expect(filterTeaChangelogEntries(parsed, "0.21").map((e) => e.version)).toEqual(["0.21.1", "0.21.0"]);
    expect(filterTeaChangelogEntries(parsed, "v0.20.0").map((e) => e.version)).toEqual(["0.20.0"]);
    expect(filterTeaChangelogEntries(parsed, "subagents").map((e) => e.version)).toEqual(["0.21.0"]);
    expect(formatTeaChangelogPlainText(parsed, "nonexistent")).toContain('matched "nonexistent"');
  });

  it("consumes pending Tea changelog once on upgrade, skips fresh installs, preserves auto-update fields, and refuses symlinks", async () => {
    const dir = makeTempDir("tea-changelog-state-");
    const changelogPath = join(dir, "CHANGELOG.md");
    writeFileSync(changelogPath, SAMPLE_CHANGELOG, "utf8");

    // 1. Fresh install records current version silently without returning entries
    const fresh = await consumePendingTeaChangelog({ teaHome: dir, currentVersion: "0.20.0", changelogPath });
    expect(fresh).toBeNull();
    expect(readAutoUpdateState(dir).lastChangelogVersion).toBe("0.20.0");

    // 2. Auto-update check preserves lastChangelogVersion in update-state.json
    const check = await checkForTeaUpdate({
      teaHome: dir,
      enabled: true,
      force: true,
      currentVersion: "0.20.0",
      fetchLatestVersion: async () => "0.21.1",
    });
    expect(check.status).toBe("update_available");
    expect(readAutoUpdateState(dir).lastChangelogVersion).toBe("0.20.0");
    expect(readAutoUpdateState(dir).latestVersion).toBe("0.21.1");

    // 3. Upgrading returns new entries once and preserves auto-update metadata
    const upgraded = await consumePendingTeaChangelog({ teaHome: dir, currentVersion: "0.21.1", changelogPath });
    expect(upgraded?.previousVersion).toBe("0.20.0");
    expect(upgraded?.currentVersion).toBe("0.21.1");
    expect(upgraded?.entries.map((e) => e.version)).toEqual(["0.21.1", "0.21.0"]);
    expect(readAutoUpdateState(dir).lastChangelogVersion).toBe("0.21.1");
    expect(readAutoUpdateState(dir).latestVersion).toBe("0.21.1");

    // 4. Subsequent launch at same version returns null
    expect(await consumePendingTeaChangelog({ teaHome: dir, currentVersion: "0.21.1", changelogPath })).toBeNull();

    // 5. Symlinked update-state.json is refused without mutating target
    const symHome = makeTempDir("tea-changelog-sym-");
    const outsideTarget = join(dir, "outside.json");
    writeFileSync(outsideTarget, JSON.stringify({ lastChangelogVersion: "0.20.0" }), "utf8");
    symlinkSync(outsideTarget, join(symHome, "update-state.json"));
    expect(await consumePendingTeaChangelog({ teaHome: symHome, currentVersion: "0.21.1", changelogPath })).toBeNull();
    expect(JSON.parse(readFileSync(outsideTarget, "utf8")).lastChangelogVersion).toBe("0.20.0");

    // 6. Malformed/ANSI-injected lastChangelogVersion is rejected and repaired; v-prefixed semver is normalized
    const tamperedHome = makeTempDir("tea-changelog-tampered-");
    writeFileSync(
      join(tamperedHome, "update-state.json"),
      JSON.stringify({ lastChangelogVersion: "0.19.0-\x1b]52;c;ZXZpbA==\x07\u202e\nFAKE" }),
      "utf8",
    );
    expect(await consumePendingTeaChangelog({ teaHome: tamperedHome, currentVersion: "0.21.1", changelogPath })).toBeNull();
    expect(readAutoUpdateState(tamperedHome).lastChangelogVersion).toBe("0.21.1");

    const prefixedHome = makeTempDir("tea-changelog-vprefix-");
    writeFileSync(join(prefixedHome, "update-state.json"), JSON.stringify({ lastChangelogVersion: "v0.20.0" }), "utf8");
    const prefixed = await consumePendingTeaChangelog({ teaHome: prefixedHome, currentVersion: "v0.21.1", changelogPath });
    expect(prefixed?.previousVersion).toBe("0.20.0");
    expect(prefixed?.currentVersion).toBe("0.21.1");
    expect(readAutoUpdateState(prefixedHome).lastChangelogVersion).toBe("0.21.1");
  });

  it("scrolls by one line or one overlapping page without wrapping at either end", () => {
    const state = new TeaChangelogPanelState([]);
    state.syncLayout(5, 12);
    for (const [key, offset] of [
      ["k", 0], ["\x1b[B", 1], ["\x1b[6~", 5], [" ", 7], ["j", 7],
      ["\x1b[5~", 3], ["\x1b[A", 2], ["\x1b[5~", 0],
    ] as const) {
      expect(state.handleInput(key)).toBeNull();
      expect(state.scrollOffset, JSON.stringify(key)).toBe(offset);
    }
  });

  it("renders width-bounded startup changelog lines and scrollable /changelog inline panel", () => {
    const entries = parseTeaChangelog(SAMPLE_CHANGELOG);
    const upgradeEntries = selectNewTeaChangelogEntries(entries, "0.20.0", "0.21.1");

    for (const width of [32, 40, 60, 80, 100, 120, 160]) {
      const lines = renderTeaStartupChangelogLines({
        previousVersion: "0.20.0",
        currentVersion: "0.21.1",
        entries: upgradeEntries,
        width,
        terminalRows: 28,
        theme: mockTheme,
      });
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(visibleWidth(line), `startup w=${width}`).toBeLessThanOrEqual(width);
    }

    const collapsed = renderTeaStartupChangelogLines({
      previousVersion: "0.20.0",
      currentVersion: "0.21.1",
      entries: upgradeEntries,
      width: 80,
      terminalRows: 28,
      collapsed: true,
      theme: mockTheme,
    });
    expect(collapsed.join("\n")).toContain("Updated Tea v0.20.0 → v0.21.1");
    expect(collapsed.join("\n")).toContain("/changelog");

    const short = renderTeaStartupChangelogLines({
      previousVersion: "0.20.0",
      currentVersion: "0.21.1",
      entries: upgradeEntries,
      width: 80,
      terminalRows: 14,
      theme: mockTheme,
    });
    expect(short).toHaveLength(2);

    const state = new TeaChangelogPanelState(entries);
    const panelLines = renderTeaChangelogPanel(state, 48, mockTheme, { terminalRows: 14 });
    expect(panelLines[0]).toContain("Tea Changelog");
    expect(panelLines.at(-2)).toContain("1–");
    for (const line of panelLines) expect(visibleWidth(line)).toBeLessThanOrEqual(48);
    expect(state.handleInput("j")).toBeNull();
    expect(state.scrollOffset).toBeGreaterThan(0);
    expect(state.handleInput("g")).toBeNull();
    expect(state.scrollOffset).toBe(0);
    expect(state.handleInput("G")).toBeNull();
    expect(state.scrollOffset).toBeGreaterThan(0);
    expect(state.handleInput("\x1b")).toEqual({ kind: "close" });

    // Direct callers with v-prefixed or control-injected strings cannot emit raw escapes, newlines, or "vv"
    const sanitizedStartup = renderTeaStartupChangelogLines({
      previousVersion: "v0.19.0\x1b]52;c;evil\x07\u202e\nFAKE",
      currentVersion: "v0.21.1",
      entries: [{ version: "v0.21.1", date: "2026-12-29\x1b[31m", lines: ["- Safe entry"] }],
      width: 80,
      terminalRows: 28,
      theme: mockTheme,
    });
    const sanitizedJoined = sanitizedStartup.join("\n");
    expect(sanitizedJoined).not.toContain("\x1b");
    expect(sanitizedJoined).not.toContain("\u202e");
    expect(sanitizedJoined).not.toContain("vv0.");
    for (const line of sanitizedStartup) expect(line).not.toContain("\n");

    // Empty-state query wraps across lines instead of clipping with ellipsis
    const emptyState = new TeaChangelogPanelState([], "very-long-version-query-that-should-wrap-cleanly");
    const emptyPanel = renderTeaChangelogPanel(emptyState, 40, mockTheme, { terminalRows: 16 });
    const wrappedEmptyBody = emptyPanel.slice(2, -2).map((line) => line.trim()).join("");
    expect(wrappedEmptyBody).toContain('"very-long-version-query-that-should-wrap-cleanly".');
    for (const line of emptyPanel) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
  });

  it("intercepts /changelog in TeaPromptEditor, mounts TeaChangelogPanel, and skips startup notes on resumed sessions", async () => {
    expect(resolveSlashCommandSyntaxHint("/changelog ")).toBe("/changelog [version]");
    expect(parseChangelogSlashCommand("/changelog")).toEqual({ matched: true });
    expect(parseChangelogSlashCommand("/changelog 0.21")).toEqual({ matched: true, query: "0.21" });
    expect(parseChangelogSlashCommand("/changelog2")).toEqual({ matched: false });

    const upstream = vi.fn();
    const onChangelog = vi.fn(() => true);
    const editor: { onSubmit?: (text: string) => void } = {};
    installModelCommandInterceptor(editor, undefined, onChangelog);
    editor.onSubmit = upstream;
    editor.onSubmit?.("/changelog 0.21");
    expect(onChangelog).toHaveBeenCalledWith("0.21");
    expect(upstream).not.toHaveBeenCalled();

    // Verify startup-header extension integration: skips resumed sessions, shows on fresh upgrade, opens /changelog panel
    const teaHome = makeTempDir("tea-header-changelog-");
    writeFileSync(join(teaHome, "update-state.json"), JSON.stringify({ lastChangelogVersion: "0.18.0" }), "utf8");
    const hooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const pi = {
      getSettings: () => ({ collapseChangelog: false }),
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), fn]);
      },
    } as unknown as ExtensionAPI;

    const triggerChangelog = registerStartupHeaderExtension(pi, { TEA_HOME: teaHome, HOME: teaHome });
    let headerComp: { render(width: number): string[]; invalidate(): void; dispose?(): void } | undefined;
    let openedPanel: TeaChangelogPanel | undefined;
    let panelClosedPromise: Promise<unknown> | undefined;
    const requestRender = vi.fn();
    const makeCtx = (hasMessages: boolean) =>
      ({
        cwd: teaHome,
        mode: "tui",
        hasUI: true,
        sessionManager: {
          getBranch: () => (hasMessages ? [{ type: "message", message: { role: "user", content: "hi" } }] : []),
        },
        ui: {
          setHeader: (factory?: (tui: { requestRender(): void; terminal: { rows: number } }, theme: typeof mockTheme) => typeof headerComp) => {
            headerComp = factory?.({ requestRender, terminal: { rows: 28 } }, mockTheme);
          },
          custom: vi.fn(
            (factory: (tui: { requestRender(): void; terminal: { rows: number } }, theme: typeof mockTheme, kb: unknown, done: (v: unknown) => void) => TeaChangelogPanel) => {
              panelClosedPromise = new Promise((resolve) => {
                openedPanel = factory({ requestRender, terminal: { rows: 28 } }, mockTheme, {}, resolve);
              });
              return panelClosedPromise;
            },
          ),
          notify: vi.fn(),
        },
      }) as unknown as ExtensionContext;

    // Resumed session must NOT consume pending Tea changelog
    for (const fn of hooks.get("session_start") ?? []) fn({}, makeCtx(true));
    await new Promise((r) => setTimeout(r, 40));
    expect(readAutoUpdateState(teaHome).lastChangelogVersion).toBe("0.18.0");
    expect(stripAnsi(headerComp!.render(80).join("\n"))).not.toContain("What's New in Tea");

    // Fresh session consumes and renders Tea's What's New
    const freshCtx = makeCtx(false);
    for (const fn of hooks.get("session_start") ?? []) fn({}, freshCtx);
    await vi.waitFor(() => {
      expect(stripAnsi(headerComp!.render(100).join("\n"))).toContain("What's New in Tea");
    });
    expect(requestRender).toHaveBeenCalled();

    // /changelog opens TeaChangelogPanel with capturesViewportInput = true and closes on session_tree
    expect(triggerChangelog(freshCtx, "0.21")).toBe(true);
    expect(openedPanel?.capturesViewportInput).toBe(true);
    expect(stripAnsi(openedPanel!.render(80).join("\n"))).toContain("Tea Changelog · 0.21");
    expect(stripAnsi(openedPanel!.render(80).join("\n"))).toContain("v0.21.1");
    for (const fn of hooks.get("session_tree") ?? []) fn({}, freshCtx);
    await expect(panelClosedPromise).resolves.toEqual({ kind: "close" });
    for (const fn of hooks.get("session_shutdown") ?? []) fn({}, freshCtx);
  });
});
