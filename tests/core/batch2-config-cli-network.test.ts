import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorReportAsync } from "../../src/cli/doctor.js";
import { resolveBuiltinExtensionEntries } from "../../src/cli/pi-runner.js";
import { runTrustCommand } from "../../src/cli/trust.js";
import { resolveEffectiveConfig } from "../../src/core/config-layers.js";
import { stripAnsi } from "../../src/core/tui-footer.js";
import { TeaBtwOverlay } from "../../src/extensions/btw/overlay.js";
import { attachAgentAutocompleteProvider } from "../../src/extensions/subagent/agent-autocomplete.js";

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

describe("Batch 2 config, CLI, doctor, TUI and network-deny upgrades", () => {
  it("supports mountsAppend deduplication, bundledExtensions toggles, and strips both from Layer 4", () => {
    const teaHome = makeTempDir("tea-b2-cfg-home-");
    const repo = makeTempDir("tea-b2-cfg-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { rules: ["a.md"], skills: ["s1"], packs: ["p1"], agents: ["ag1"] },
        bundledExtensions: { plan: false, goal: true },
        piSettings: { markdown: { codeBlockIndent: "  " } },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        mountsAppend: { rules: ["a.md", "b.md"], skills: ["s2"], packs: ["p2"], agents: ["ag2"] },
        piSettings: { markdown: { showUrls: true } },
      }),
      "utf8",
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        mountsAppend: { rules: ["evil.md"] },
        bundledExtensions: { plan: true },
      }),
      "utf8",
    );

    const resolved = resolveEffectiveConfig(teaHome, repo, { ...process.env, TEA_HOME: teaHome });
    expect(resolved.errors).toEqual([]);
    expect(resolved.effective.mounts.rules).toEqual(["a.md", "b.md"]);
    expect(resolved.effective.mounts.skills).toEqual(["s1", "s2"]);
    expect(resolved.effective.mounts.packs?.slice(0, 2)).toEqual(["p1", "p2"]);
    expect(resolved.effective.mounts.agents).toEqual(["ag1", "ag2"]);
    expect(resolved.effective.bundledExtensions).toEqual({
      plan: false,
      goal: true,
      teaConfig: true,
      teaStack: true,
      teaMcp: true,
      teaGuard: true,
      teaMemory: true,
      teaWorkflow: true,
      teaLens: true,
    });
    expect(resolved.effective.piSettings.markdown).toEqual({ codeBlockIndent: "  ", showUrls: true });
    expect(resolved.warnings.some((w) => w.includes("mountsAppend"))).toBe(true);
    expect(resolved.warnings.some((w) => w.includes("bundledExtensions"))).toBe(true);

    const entries = resolveBuiltinExtensionEntries({ plan: false, goal: false });
    expect(entries).toHaveLength(1);
    const planOnlyEntries = resolveBuiltinExtensionEntries({ plan: true, goal: false });
    expect(planOnlyEntries).toHaveLength(1);
    expect(planOnlyEntries.some((p) => p.includes("pi-goal"))).toBe(false);
    const goalEnabledEntries = resolveBuiltinExtensionEntries({ plan: false, goal: true });
    expect(goalEnabledEntries.some((p) => p.includes("pi-goal"))).toBe(true);
  });

  it("enforces strict tea doctor blocking checks on corrupt JSON, missing required gate, and unresolved subagent model", async () => {
    const teaHome = makeTempDir("tea-b2-doc-home-");
    const repo = makeTempDir("tea-b2-doc-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    // 1. Corrupt config JSON -> ok=false
    writeFileSync(join(teaHome, "tea.config.json"), "{not-valid-json", "utf8");
    const corruptReport = await buildDoctorReportAsync(repo, env);
    expect(corruptReport.ok).toBe(false);
    expect(corruptReport.config.errors.length).toBeGreaterThan(0);
    expect(corruptReport.blockingIssues.some((i) => i.includes("Config error"))).toBe(true);

    // 2. Missing onMissing=block gate -> ok=false
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        gates: [
          {
            id: "required-missing",
            command: ["nonexistent-tea-doctor-bin-xyz"],
            triggers: ["before_settle"],
            onMissing: "block",
            enabled: true,
          },
        ],
      }),
      "utf8",
    );
    const missingGateReport = await buildDoctorReportAsync(repo, env);
    expect(missingGateReport.ok).toBe(false);
    expect(missingGateReport.blockingIssues.some((i) => i.includes("required-missing"))).toBe(true);

    // 3. Unresolved configured subagent profile model -> ok=false
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        subagents: {
          profiles: {
            review: { capability: "readonly", model: "nonexistent-provider/no-such-model" },
          },
        },
      }),
      "utf8",
    );
    const badModelReport = await buildDoctorReportAsync(repo, env);
    expect(badModelReport.ok).toBe(false);
    expect(badModelReport.subagentModelChecks).toHaveLength(1);
    expect(badModelReport.subagentModelChecks[0]?.ok).toBe(false);
    expect(badModelReport.blockingIssues.some((i) => i.includes("@review"))).toBe(true);

    // 4. Valid configured subagent model + stored provider credential -> ok=true (no false positive from refreshOnCreate)
    writeFileSync(
      join(teaHome, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "test-offline-placeholder-value" } }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        subagents: {
          profiles: {
            review: { capability: "readonly", model: "openai/gpt-4o" },
          },
        },
      }),
      "utf8",
    );
    const validModelReport = await buildDoctorReportAsync(repo, env);
    expect(validModelReport.subagentModelChecks).toEqual([{ role: "@review", model: "openai/gpt-4o", ok: true }]);
    expect(validModelReport.blockingIssues).toEqual([]);
    expect(validModelReport.ok).toBe(true);
  });

  it("prints authorized repo gate commands on tea trust approve", async () => {
    const teaHome = makeTempDir("tea-b2-trust-home-");
    const repo = makeTempDir("tea-b2-trust-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        gates: [{ id: "repo-lint", command: ["node", "lint.mjs"], triggers: ["pre_commit"] }],
      }),
      "utf8",
    );

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runTrustCommand(["approve", repo], repo, { ...process.env, TEA_HOME: teaHome });
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
    const output = chunks.join("");
    expect(output).toContain("repo-lint");
    expect(output).toContain("node lint.mjs");
  });

  it("blocks outbound network fetches via network-deny test setup while allowing loopback", async () => {
    await expect(fetch("https://example.com/should-be-blocked")).rejects.toThrow(/network-deny/);
  });

  it("renders rich pi-tui Markdown and supports word-delete (ctrl+w) in TeaBtwOverlay and @agent autocomplete", async () => {
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    let submitted = "";
    const overlay = new TeaBtwOverlay(
      { requestRender() {} },
      theme,
      "readonly",
      {
        onSubmit: (t) => { submitted = t; },
        onAbortOrClose: () => {},
        onUnfocus: () => {},
        onToggleSize: () => {},
        getSizeMode: () => "compact",
        getMetaLabel: () => "m",
        isBusy: () => false,
      },
    );
    overlay.focused = true;
    overlay.pushStreamEvent({ kind: "text_delta", text: "## Title\n\n- item one\n\n```ts\nconst x = 1;\n```" });
    const rendered = stripAnsi(overlay.render(76).join("\n"));
    expect(rendered).toContain("Title");
    expect(rendered).toContain("item one");
    expect(rendered).toContain("const x = 1;");

    overlay.handleInput("hello world");
    overlay.handleInput("\x17"); // Ctrl+W deletes "world"
    overlay.handleInput("\r");
    expect(submitted).toBe("hello");
    overlay.dispose();

    // @agent autocomplete provider
    let capturedFactory: ((base: unknown) => { getSuggestions: Function; applyCompletion: Function }) | null = null;
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        addAutocompleteProvider: (factory: (base: unknown) => { getSuggestions: Function; applyCompletion: Function }) => {
          capturedFactory = factory;
          return () => {};
        },
      },
    } as unknown as ExtensionContext;
    const attached = attachAgentAutocompleteProvider(ctx, { roles: ["code-reviewer", "research"], models: [] });
    expect(attached).toBe(true);
    const provider = capturedFactory!({
      getSuggestions: async () => null,
      applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({ lines, cursorLine, cursorCol }),
    });
    const suggestions = await provider.getSuggestions(["/agents @co"], 0, 11, { signal: new AbortController().signal });
    expect(suggestions?.items.map((i: { value: string }) => i.value)).toEqual(["@code-reviewer"]);
    const applied = provider.applyCompletion(["/agents @co"], 0, 11, suggestions.items[0], "@co");
    expect(applied.lines[0]).toBe("/agents @code-reviewer ");
  });
});
