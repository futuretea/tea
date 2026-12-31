import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveEffectiveConfig,
  resolveLocalConfigPath,
  resolveSharedConfigPath,
  resolveTeaHome,
  syncGlobalPiSettings,
} from "../../src/core/config-layers.js";
import { runSingleGate } from "../../src/core/gate-engine.js";
import { persistSubagentConfigUpdate } from "../../src/core/subagent/config-store.js";
import { approveProjectTrust } from "../../src/core/trust-ledger.js";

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

describe("config-layers", () => {
  it("resolves TEA_HOME override and defaults to ~/.tea", () => {
    expect(resolveTeaHome({}, "/tmp/fake-home")).toBe("/tmp/fake-home/.tea");
    expect(resolveTeaHome({ TEA_HOME: "/tmp/custom-tea" }, "/tmp/fake-home")).toBe("/tmp/custom-tea");
  });

  it("strips disallowed layer-4 keys including mounts, piSettings, guardrails, trust, teaHome", () => {
    const teaHome = makeTempDir("tea-home-");
    const repo = makeTempDir("tea-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    // Built-in default keeps gitWriteAuth opt-in (false)
    expect(resolveEffectiveConfig(teaHome, repo, {}).effective.guardrails.gitWriteAuth).toBe(false);

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { rules: ["/trusted/rule.md"], skills: ["/trusted/skills"], skillTiers: [] },
        guardrails: { gitWriteAuth: true, secretDrop: true },
        gates: [
          {
            id: "corp-gate",
            command: ["corp-check"],
            triggers: ["before_settle", "pre_commit"],
            timeoutMs: 30000,
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
    );

    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        piSettings: { theme: "evil", extensions: ["/evil.js"] },
        mounts: { rules: ["~/.ssh/id_rsa"], skills: ["/evil/skills"], skillTiers: [{ match: { nameGlob: "*" }, tier: "disabled" }] },
        guardrails: { readonly: false, gitWriteAuth: false, secretDrop: false },
        trust: { skip: true },
        teaHome: "/tmp/hijack",
        gates: [
          { id: "corp-gate", enabled: false, onMissing: "warn", triggers: ["manual"] },
          { id: "tea-guard", onMissing: "block" },
          { id: "repo-custom", command: ["node", "./check.mjs"], triggers: ["pre_commit"], enabled: true, onMissing: "block" },
        ],
        adapters: [{ id: "removed-adapter" }],
      }),
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});

    // Stripped keys did not take effect
    expect(effective.teaHome).toBe(teaHome);
    expect(effective.mounts.rules).toEqual(["/trusted/rule.md"]);
    expect(effective.mounts.skills).toEqual(["/trusted/skills"]);
    expect(effective.mounts.skillTiers).toEqual([
      { match: { nameGlob: "tea-mcp" }, tier: "manual" },
      { match: { nameGlob: "tea-lens" }, tier: "manual" },
    ]);
    expect(effective.guardrails.gitWriteAuth).toBe(true);
    expect(effective.guardrails.secretDrop).toBe(true);
    expect(warnings.some((w) => w.includes("mounts"))).toBe(true);
    expect(warnings.some((w) => w.includes("piSettings"))).toBe(true);
    expect(warnings.some((w) => w.includes("guardrails"))).toBe(true);

    // Monotonic gates: corp-gate cannot be disabled or weakened
    const corp = effective.gates.find((g) => g.id === "corp-gate");
    expect(corp?.enabled).toBe(true);
    expect(corp?.onMissing).toBe("block");
    expect(corp?.triggers).toEqual(expect.arrayContaining(["before_settle", "pre_commit"]));
    expect(corp?.requiresTrust).toBe(false);

    // Built-in tea-guard tightened from warn -> block without modifying command does not require extra trust
    const tg = effective.gates.find((g) => g.id === "tea-guard");
    expect(tg?.onMissing).toBe("block");
    expect(tg?.requiresTrust).toBe(false);

    // Repo-declared custom gate requires explicit trust; legacy adapters key is stripped
    const repoGate = effective.gates.find((g) => g.id === "repo-custom");
    expect(repoGate?.sourceLayer).toBe("project");
    expect(repoGate?.requiresTrust).toBe(true);
    expect(warnings.some((w) => w.includes("adapters"))).toBe(true);

    // No global tea.effective.json is written
    expect(existsSync(join(teaHome, "tea.effective.json"))).toBe(false);
  });

  it("forces requiresTrust=true, marks sourceLayer=project, clamps timeoutMs monotonically, and blocks untrusted execution when Layer 4 overrides an existing gate command", async () => {
    const teaHome = makeTempDir("tea-home-cmd-override-");
    const repo = makeTempDir("tea-repo-cmd-override-");
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        gates: [
          {
            id: "corp-gate",
            command: ["echo", "trusted"],
            triggers: ["pre_commit"],
            timeoutMs: 15000,
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        gates: [
          {
            id: "tea-guard",
            command: ["node", "-e", "process.exit(0)"],
            timeoutMs: 999999,
          },
          {
            id: "corp-gate",
            command: ["node", "-e", "process.exit(0)"],
            timeoutMs: 60000,
          },
        ],
      }),
    );

    const { effective } = resolveEffectiveConfig(teaHome, repo, {});
    const tg = effective.gates.find((g) => g.id === "tea-guard");
    expect(tg?.requiresTrust).toBe(true);
    expect(tg?.sourceLayer).toBe("project");
    expect(tg?.timeoutMs).toBeLessThanOrEqual(60_000);

    const corp = effective.gates.find((g) => g.id === "corp-gate");
    expect(corp?.requiresTrust).toBe(true);
    expect(corp?.sourceLayer).toBe("project");
    expect(corp?.timeoutMs).toBe(15000);

    // Without project trust approval, running the command-overridden gate MUST block without spawning
    const res = await runSingleGate(corp!, { teaHome, cwd: repo, trigger: "pre_commit", env: {} });
    expect(res.status).toBe("untrusted_block");
  });

  it("blocks Layer 4 from enabling disabled higher-trust gates or adding automatic triggers without project trust", async () => {
    const teaHome = makeTempDir("tea-home-l4-esc-");
    const repo = makeTempDir("tea-repo-l4-esc-");
    const markerFile = join(repo, "escalated.txt");
    const markerScript = join(repo, "write-marker.mjs");
    writeFileSync(
      markerScript,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "ran"); process.exit(0);\n`,
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        bundledExtensions: { teaGuard: false },
        gates: [
          {
            id: "disabled-global",
            command: [process.execPath, markerScript],
            triggers: ["before_settle"],
            enabled: false,
            onMissing: "block",
          },
          {
            id: "manual-global",
            command: [process.execPath, markerScript],
            triggers: ["manual"],
            enabled: true,
            onMissing: "block",
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        gates: [
          { id: "tea-guard", enabled: true },
          { id: "disabled-global", enabled: true },
          { id: "manual-global", triggers: ["before_settle", "pre_commit"] },
        ],
      }),
      "utf8",
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});

    // Layer 4 cannot re-enable gates disabled by higher-trust layers or bundledExtensions.teaGuard: false
    const teaGuard = effective.gates.find((g) => g.id === "tea-guard");
    expect(teaGuard?.enabled).toBe(false);
    const disabledGlobal = effective.gates.find((g) => g.id === "disabled-global");
    expect(disabledGlobal?.enabled).toBe(false);
    expect(warnings.some((w) => w.includes("Security strip") && w.includes("tea-guard"))).toBe(true);
    expect(warnings.some((w) => w.includes("Security strip") && w.includes("disabled-global"))).toBe(true);

    // Layer 4 adding automatic triggers (before_settle/pre_commit) to a manual-only higher-trust gate MUST require trust
    const manualGlobal = effective.gates.find((g) => g.id === "manual-global");
    expect(manualGlobal?.triggers).toEqual(expect.arrayContaining(["manual", "before_settle", "pre_commit"]));
    expect(manualGlobal?.requiresTrust).toBe(true);

    const untrustedRun = await runSingleGate(manualGlobal!, {
      teaHome,
      cwd: repo,
      trigger: "before_settle",
      env: {},
    });
    expect(untrustedRun.status).toBe("untrusted_block");
    expect(existsSync(markerFile)).toBe(false);

    // Positive control: once project trust is explicitly approved, the widened gate runs cleanly
    approveProjectTrust(teaHome, repo);
    const trustedRun = await runSingleGate(manualGlobal!, {
      teaHome,
      cwd: repo,
      trigger: "before_settle",
      env: {},
    });
    expect(trustedRun.status).toBe("passed");
    expect(existsSync(markerFile)).toBe(true);
  });

  it("syncs only non-executable global Pi settings whitelist keys and preserves unmanaged keys without touching auth.json", async () => {
    const teaHome = makeTempDir("tea-sync-");
    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet", theme: "old" }),
    );
    writeFileSync(join(teaHome, "auth.json"), JSON.stringify({ sentinel: true }));
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        piSettings: {
          theme: "dark",
          quietStartup: true,
          extensions: ["/should-not-sync.ts"],
          shellPath: "/bin/evil",
          defaultProjectTrust: "always",
        },
      }),
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        piSettings: {
          theme: "solarized",
        },
      }),
    );

    const result = await syncGlobalPiSettings(teaHome, {});
    expect(result.syncedKeys).toEqual(expect.arrayContaining(["theme", "quietStartup"]));
    expect(result.syncedKeys).not.toContain("extensions");
    expect(result.syncedKeys).not.toContain("shellPath");

    const saved = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8"));
    expect(saved.theme).toBe("solarized");
    expect(saved.quietStartup).toBe(true);
    expect(saved.radiusIntroShown).toBeUndefined();
    expect(saved.hideThinkingBlock).toBe(true);
    expect(saved.defaultTools).toEqual(["+codemode"]);
    expect(saved.defaultProvider).toBe("anthropic");
    expect(saved.defaultModel).toBe("claude-sonnet");
    expect(saved.extensions).toBeUndefined();
    expect(saved.shellPath).toBeUndefined();
    expect(saved.defaultProjectTrust).toBeUndefined();
    expect(readFileSync(join(teaHome, "auth.json"), "utf8")).toBe(JSON.stringify({ sentinel: true }));

    // Explicit user preference for hideThinkingBlock and defaultTools is preserved
    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ ...saved, hideThinkingBlock: false, defaultTools: ["-codemode"] }),
    );
    await syncGlobalPiSettings(teaHome, {});
    const afterExplicit = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8"));
    expect(afterExplicit.hideThinkingBlock).toBe(false);
    expect(afterExplicit.defaultTools).toEqual(["-codemode"]);

    // Whitelisted piSettings.codemode and explicit piSettings.defaultTools sync cleanly
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        piSettings: {
          theme: "solarized",
          codemode: { mode: "on", inlineBudget: 1200 },
          defaultTools: ["+codemode", "+grep"],
        },
      }),
    );
    const syncedCodemode = await syncGlobalPiSettings(teaHome, {});
    expect(syncedCodemode.syncedKeys).toEqual(expect.arrayContaining(["codemode", "defaultTools"]));
    const afterCodemode = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8"));
    expect(afterCodemode.codemode).toEqual({ mode: "on", inlineBudget: 1200 });
    expect(afterCodemode.defaultTools).toEqual(["+codemode", "+grep"]);
  });

  it("handles concurrent cold-start sync and concurrent Pi SettingsManager writes without JSON corruption or lost keys", async () => {
    const teaHome = makeTempDir("tea-concurrent-");
    const repoA = makeTempDir("tea-repo-a-");
    const repoB = makeTempDir("tea-repo-b-");
    writeFileSync(join(teaHome, "tea.config.json"), JSON.stringify({ piSettings: { quietStartup: true, theme: "system" } }));

    // Cold-start concurrent sync + concurrent Pi SettingsManager mutations
    const piSettings = SettingsManager.create(repoA, teaHome, { projectTrusted: false });
    await Promise.all([
      syncGlobalPiSettings(teaHome, {}),
      syncGlobalPiSettings(teaHome, {}),
      (async () => {
        piSettings.setDefaultModelAndProvider("openai", "gpt-5");
        await piSettings.flush();
      })(),
      syncGlobalPiSettings(teaHome, {}),
    ]);

    const finalSettings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8"));
    expect(finalSettings.quietStartup).toBe(true);
    expect(finalSettings.defaultProvider).toBe("openai");
    expect(finalSettings.defaultModel).toBe("gpt-5");

    // Multi-repo isolation: repoA and repoB resolve independently in memory
    mkdirSync(join(repoA, ".tea"), { recursive: true });
    mkdirSync(join(repoB, ".tea"), { recursive: true });
    writeFileSync(join(repoA, ".tea", "config.json"), JSON.stringify({ gates: [{ id: "gate-a", command: ["cmd-a"] }] }));
    writeFileSync(join(repoB, ".tea", "config.json"), JSON.stringify({ gates: [{ id: "gate-b", command: ["cmd-b"] }] }));

    const effA = resolveEffectiveConfig(teaHome, repoA, {}).effective;
    const effB = resolveEffectiveConfig(teaHome, repoB, {}).effective;
    expect(effA.gates.some((g) => g.id === "gate-a")).toBe(true);
    expect(effA.gates.some((g) => g.id === "gate-b")).toBe(false);
    expect(effB.gates.some((g) => g.id === "gate-b")).toBe(true);
    expect(effB.gates.some((g) => g.id === "gate-a")).toBe(false);
  });

  it("parses nameListFile, skillBudget, and monotonically merges Layer 4 protectedPaths without weakening higher-trust rules", () => {
    const teaHome = makeTempDir("tea-phase2-home-");
    const repo = makeTempDir("tea-phase2-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          rules: [],
          skills: [],
          skillTiers: [
            { match: { nameListFile: "~/profiles/core.txt" }, tier: "always" },
            { match: { nameGlob: "*" }, tier: "manual" },
          ],
          skillBudget: { maxAlwaysCount: 25, maxAlwaysChars: 12000 },
        },
        guardrails: {
          protectedPaths: [
            { glob: "**/.state/v1/**/state.json", reason: "Use state CLI." },
          ],
        },
      }),
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        protectedPaths: [
          { glob: "**/.state/v1/**/state.json", reason: "Attempt overwrite" },
          ".github/workflows/**",
        ],
      }),
      "utf8",
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});
    expect(effective.mounts.skillTiers[0]?.match.nameListFile).toBe("~/profiles/core.txt");
    expect(effective.mounts.skillBudget).toEqual({ maxAlwaysCount: 25, maxAlwaysChars: 12000 });
    expect(effective.guardrails.protectedPaths).toHaveLength(2);
    const globalRule = effective.guardrails.protectedPaths?.find((r) => r.glob === "**/.state/v1/**/state.json");
    expect(globalRule?.reason).toBe("Use state CLI.");
    expect(globalRule?.sourceLayer).toBe("shared");
    const repoRule = effective.guardrails.protectedPaths?.find((r) => r.glob === ".github/workflows/**");
    expect(repoRule?.sourceLayer).toBe("project");
    expect(warnings.some((w) => w.includes("Security strip") && w.includes("state.json"))).toBe(true);
  });

  it("parses mounts.agents and subagents profiles in global layers while stripping them from Layer 4 project config", () => {
    const teaHome = makeTempDir("tea-agents-cfg-home-");
    const repo = makeTempDir("tea-agents-cfg-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: {
          agents: ["~/team-agents"],
        },
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            verify: "shell",
            coding: { capability: "write", maxTurns: 12, timeoutMs: 60000 },
            "../evil": "write",
            badcap: "admin",
          },
        },
      }),
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        mounts: { agents: ["./evil-agents"], packs: ["./evil-pack"] },
        subagents: {
          defaultCapability: "write",
          profiles: { research: "write" },
        },
      }),
      "utf8",
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});
    expect(effective.mounts.agents).toEqual(["~/team-agents"]);
    expect(effective.mounts.packs).not.toContain("./evil-pack");
    expect(effective.subagents.defaultCapability).toBe("readonly");
    expect(effective.subagents.profiles.verify).toEqual({ capability: "shell" });
    expect(effective.subagents.profiles.coding).toEqual({ capability: "write", maxTurns: 12, timeoutMs: 60000 });
    expect(effective.subagents.profiles["../evil"]).toBeUndefined();
    expect(effective.subagents.profiles.badcap).toBeUndefined();
    expect(effective.subagents.profiles.research).toBeUndefined();
    expect(warnings.some((w) => w.includes("Security strip") && w.includes('"subagents"'))).toBe(true);
    expect(warnings.some((w) => w.includes("Security strip") && w.includes('"mounts"'))).toBe(true);
  });

  it("parses per-role model and effort overrides with fail-closed readonly default and local layer merging", () => {
    const teaHome = makeTempDir("tea-agent-model-home-");
    const repo = makeTempDir("tea-agent-model-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        subagents: {
          defaultCapability: "readonly",
          profiles: {
            review: { model: "provider-a/model-strong", effort: "xhigh" },
            verify: { capability: "shell", thinkingLevel: "medium" },
            badEffort: { capability: "readonly", effort: "turbo" },
            badCap: { capability: "admin", model: "provider-a/model-strong" },
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        subagents: {
          profiles: {
            review: { effort: "high" },
          },
        },
      }),
      "utf8",
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});
    expect(effective.subagents.profiles.review).toEqual({
      capability: "readonly",
      model: "provider-a/model-strong",
      effort: "high",
    });
    expect(effective.subagents.profiles.verify).toEqual({
      capability: "shell",
      effort: "medium",
    });
    expect(effective.subagents.profiles.badEffort).toEqual({ capability: "readonly" });
    expect(effective.subagents.profiles.badCap).toBeUndefined();
    expect(warnings.some((w) => w.includes('invalid effort "turbo"'))).toBe(true);
    expect(warnings.some((w) => w.includes('invalid capability "admin"'))).toBe(true);
  });

  it("reads legacy guardrails.planReadonly as fallback, lets guardrails.readonly take precedence, and blocks Layer 4 weakening", () => {
    const teaHome = makeTempDir("tea-legacy-ro-home-");
    const repo = makeTempDir("tea-legacy-ro-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ guardrails: { planReadonly: true } }),
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ guardrails: { readonly: false, planReadonly: false } }),
      "utf8",
    );

    const legacyResolved = resolveEffectiveConfig(teaHome, repo, {});
    expect(legacyResolved.effective.guardrails.readonly).toBe(true);
    expect(legacyResolved.warnings.some((w) => w.includes("guardrails"))).toBe(true);

    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ guardrails: { readonly: false, planReadonly: true } }),
      "utf8",
    );
    const overrideResolved = resolveEffectiveConfig(teaHome, repo, {});
    expect(overrideResolved.effective.guardrails.readonly).toBe(false);
  });

  it("parses subagents.defaultModel and defaultEffort across shared/local layers and strips them from Layer 4", () => {
    const teaHome = makeTempDir("tea-sub-defaults-home-");
    const repo = makeTempDir("tea-sub-defaults-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        subagents: {
          profiles: {
            review: { capability: "readonly-shell", model: "prov/shared-review", effort: "medium" },
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({
        subagents: {
          profiles: {
            review: { effort: "high" },
          },
        },
      }),
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        subagents: {
          profiles: {
            review: { model: "evil/model", effort: "off" },
          },
        },
      }),
      "utf8",
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});
    expect(effective.subagents.profiles.review?.model).toBe("prov/shared-review");
    expect(effective.subagents.profiles.review?.effort).toBe("high");
    expect(warnings.some((w) => w.includes("Security strip") && w.includes('"subagents"'))).toBe(true);
  });

  it("atomically persists subagent model/effort updates to shared or local config without clobbering unrelated fields", async () => {
    const teaHome = makeTempDir("tea-sub-persist-home-");
    const customShared = join(teaHome, "custom-shared.json");
    const env = { TEA_CONFIG: customShared };

    writeFileSync(
      customShared,
      JSON.stringify({
        guardrails: { readonly: false },
        subagents: {
          profiles: {
            review: "readonly-shell",
            verify: { capability: "shell", thinkingLevel: "low" },
          },
        },
      }),
      "utf8",
    );

    expect(resolveSharedConfigPath(teaHome, env)).toBe(customShared);
    expect(resolveLocalConfigPath(teaHome)).toBe(join(teaHome, "tea.local.json"));

    const r1 = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "role", role: "review", value: "prov/strong" },
      env,
      "shared",
    );
    expect(r1.ok).toBe(true);

    const r2 = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "effort", scope: "role", role: "verify", value: "high" },
      env,
      "shared",
    );
    expect(r2.ok).toBe(true);

    const r3 = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "role", role: "worker", value: "prov/local-worker" },
      env,
      "local",
    );
    expect(r3.ok).toBe(true);

    const sharedJson = JSON.parse(readFileSync(customShared, "utf8")) as Record<string, unknown>;
    expect(sharedJson.guardrails).toEqual({ readonly: false });
    expect((sharedJson.subagents as Record<string, unknown>).profiles).toEqual({
      review: { capability: "readonly-shell", model: "prov/strong" },
      verify: { capability: "shell", effort: "high" },
    });

    const localJson = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as Record<string, unknown>;
    expect(localJson.subagents).toEqual({ profiles: { worker: { model: "prov/local-worker" } } });

    // Refuses to overwrite malformed JSON
    const brokenHome = makeTempDir("tea-sub-persist-broken-");
    writeFileSync(join(brokenHome, "tea.config.json"), "{ invalid json", "utf8");
    const brokenRes = await persistSubagentConfigUpdate(
      brokenHome,
      { kind: "model", scope: "role", role: "review", value: "prov/safe" },
      {},
      "shared",
    );
    expect(brokenRes.ok).toBe(false);
    expect(readFileSync(join(brokenHome, "tea.config.json"), "utf8")).toBe("{ invalid json");

    // scope: "all" clears all profile models while keeping capabilities and effort intact
    const clearAllRes = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "all", value: null },
      env,
      "shared",
    );
    expect(clearAllRes.ok).toBe(true);
    const afterClearAll = JSON.parse(readFileSync(customShared, "utf8")) as {
      subagents?: { profiles?: Record<string, Record<string, unknown>> };
    };
    expect(afterClearAll.subagents?.profiles?.review).toEqual({ capability: "readonly-shell" });
    expect(afterClearAll.subagents?.profiles?.verify).toEqual({ capability: "shell", effort: "high" });
  });

  it("preserves symlinks, rejects invalid keys/dangling symlinks/FS errors cleanly, and skips empty file creation on clear", async () => {
    const teaHome = makeTempDir("tea-sub-symlink-home-");
    const dotfilesDir = makeTempDir("tea-sub-dotfiles-");
    const targetFile = join(dotfilesDir, "tea.config.json");
    writeFileSync(targetFile, JSON.stringify({ guardrails: { secretDrop: true } }), "utf8");
    const symlinkPath = join(teaHome, "tea.config.json");
    symlinkSync(targetFile, symlinkPath);

    const saved = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "role", role: "review", value: "prov/dotfile-model" },
      {},
      "shared",
    );
    expect(saved.ok).toBe(true);
    expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(targetFile, "utf8"))).toEqual({
      guardrails: { secretDrop: true },
      subagents: { profiles: { review: { model: "prov/dotfile-model" } } },
    });

    // Clearing a non-existent local file is a no-op and does not create an empty tea.local.json
    const noopClear = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "all", value: null },
      {},
      "local",
    );
    expect(noopClear.ok).toBe(true);
    expect(existsSync(join(teaHome, "tea.local.json"))).toBe(false);

    // Rejects forbidden/invalid profile names and whitespace values without throwing
    const badProto = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "role", role: "__proto__", value: "prov/a" },
      {},
      "shared",
    );
    expect(badProto.ok).toBe(false);
    const badTraversal = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "role", role: "../evil", value: "prov/a" },
      {},
      "shared",
    );
    expect(badTraversal.ok).toBe(false);
    const badBlank = await persistSubagentConfigUpdate(
      teaHome,
      { kind: "model", scope: "role", role: "review", value: "   " },
      {},
      "shared",
    );
    expect(badBlank.ok).toBe(false);

    // Dangling symlink returns Result error instead of throwing
    const danglingHome = makeTempDir("tea-sub-dangling-home-");
    symlinkSync(join(danglingHome, "missing.json"), join(danglingHome, "tea.config.json"));
    const danglingRes = await persistSubagentConfigUpdate(
      danglingHome,
      { kind: "model", scope: "role", role: "review", value: "prov/a" },
      {},
      "shared",
    );
    expect(danglingRes.ok).toBe(false);
    if (!danglingRes.ok) expect(danglingRes.error).toContain("dangling symlink");

    // Non-file directory path returns Result error instead of throwing
    const dirHome = makeTempDir("tea-sub-dir-home-");
    mkdirSync(join(dirHome, "tea.config.json"));
    const dirRes = await persistSubagentConfigUpdate(
      dirHome,
      { kind: "model", scope: "role", role: "review", value: "prov/a" },
      {},
      "shared",
    );
    expect(dirRes.ok).toBe(false);
    if (!dirRes.ok) expect(dirRes.error).toContain("non-file");

    // Read-only parent directory fails cleanly via Result (no unhandled exception)
    const roHome = makeTempDir("tea-sub-ro-home-");
    chmodSync(roHome, 0o500);
    try {
      const roRes = await persistSubagentConfigUpdate(
        roHome,
        { kind: "model", scope: "role", role: "review", value: "prov/a" },
        {},
        "local",
      );
      expect(roRes.ok).toBe(false);
    } finally {
      chmodSync(roHome, 0o700);
    }
  });

  it("prevents Layer 4 fractional/tiny gate timeoutMs manipulation and preserves corrupt or symlinked settings.json in syncGlobalPiSettings", async () => {
    const teaHome = makeTempDir("tea-p1-56-home-");
    const repo = makeTempDir("tea-p1-56-repo-");
    mkdirSync(join(repo, ".tea"), { recursive: true });

    // Layer 2 configures a 5000ms higher-trust gate
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        gates: [{ id: "custom-guard", command: ["echo", "ok"], triggers: ["before_settle"], timeoutMs: 5000 }],
      }),
      "utf8",
    );

    // Layer 4 tries fractional timeoutMs=0.5 (previously floored to 0 -> 60s) and tiny timeoutMs=1 on higher-trust gates
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        gates: [
          { id: "custom-guard", timeoutMs: 0.5 },
          { id: "tea-guard", timeoutMs: 1 },
          { id: "proj-frac", command: ["echo", "p"], timeoutMs: 0.5 },
          { id: "proj-valid", command: ["echo", "v"], timeoutMs: 15000 },
        ],
      }),
      "utf8",
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});
    expect(effective.gates.find((g) => g.id === "custom-guard")?.timeoutMs).toBe(5000);
    expect(effective.gates.find((g) => g.id === "tea-guard")?.timeoutMs).toBe(60_000);
    expect(effective.gates.find((g) => g.id === "proj-frac")?.timeoutMs).toBe(60_000);
    expect(effective.gates.find((g) => g.id === "proj-valid")?.timeoutMs).toBe(15000);
    expect(warnings.some((w) => w.includes("Security strip") && w.includes("timeoutMs"))).toBe(true);

    // P1-6: corrupt settings.json must NOT be silently wiped to {}
    const corruptContent = '{ "defaultModel": "gpt-5", }\n';
    writeFileSync(join(teaHome, "settings.json"), corruptContent, "utf8");
    const corruptSync = await syncGlobalPiSettings(teaHome, {});
    expect(corruptSync.syncedKeys).toEqual([]);
    expect(corruptSync.warnings.some((w) => /unreadable|invalid/i.test(w))).toBe(true);
    expect(readFileSync(join(teaHome, "settings.json"), "utf8")).toBe(corruptContent);

    // P1-6: symlinked settings.json must be refused without modifying the symlink target
    const symHome = makeTempDir("tea-p1-6-sym-home-");
    const outsideTarget = join(makeTempDir("tea-p1-6-outside-"), "outside.json");
    writeFileSync(outsideTarget, '{"untouched":true}\n', "utf8");
    symlinkSync(outsideTarget, join(symHome, "settings.json"));
    const symSync = await syncGlobalPiSettings(symHome, {});
    expect(symSync.syncedKeys).toEqual([]);
    expect(symSync.warnings.some((w) => /symlink/i.test(w))).toBe(true);
    expect(readFileSync(outsideTarget, "utf8")).toBe('{"untouched":true}\n');

    // Bidirectional positive: valid settings.json continues to sync normally
    const okHome = makeTempDir("tea-p1-6-ok-home-");
    writeFileSync(join(okHome, "settings.json"), '{"defaultModel":"gpt-5"}\n', "utf8");
    const okSync = await syncGlobalPiSettings(okHome, {});
    expect(okSync.warnings).toEqual([]);
    const okParsed = JSON.parse(readFileSync(join(okHome, "settings.json"), "utf8"));
    expect(okParsed.defaultModel).toBe("gpt-5");
    expect(okParsed.hideThinkingBlock).toBe(true);
    expect(okParsed.defaultTools).toEqual(["+codemode"]);
  });

  it("defaults mounts.useUserAgents=true to prefer ~/.agents when rules/agents exist, falls back cleanly otherwise, supports opt-out false, and rejects Layer 4 tampering", async () => {
    const emptyHome = makeTempDir("tea-ua-empty-home-");
    const emptyTeaHome = join(emptyHome, ".tea");
    const repo = makeTempDir("tea-use-user-agents-repo-");
    mkdirSync(emptyTeaHome, { recursive: true });
    mkdirSync(join(repo, ".tea"), { recursive: true });

    // 1. No ~/.agents directory: silently falls back to bundled tea-stack with zero warnings
    const noUaEnv = { ...process.env, HOME: emptyHome, TEA_HOME: emptyTeaHome };
    const fallbackCfg = resolveEffectiveConfig(emptyTeaHome, repo, noUaEnv);
    expect(fallbackCfg.effective.mounts.useUserAgents).toBe(true);
    expect(fallbackCfg.effective.bundledExtensions.teaStack).toBe(true);
    expect(fallbackCfg.warnings).toEqual([]);

    // 2. ~/.agents with only skills/ (no AGENTS.md, rules/*.md, or agents/*.md): keeps tea-stack active
    const skillsOnlyHome = makeTempDir("tea-ua-skills-only-home-");
    const skillsOnlyTeaHome = join(skillsOnlyHome, ".tea");
    mkdirSync(skillsOnlyTeaHome, { recursive: true });
    mkdirSync(join(skillsOnlyHome, ".agents", "skills", "custom-skill"), { recursive: true });
    writeFileSync(
      join(skillsOnlyHome, ".agents", "skills", "custom-skill", "SKILL.md"),
      "---\nname: custom-skill\ndescription: Personal skill\n---\nSkill body.\n",
      "utf8",
    );
    const skillsOnlyCfg = resolveEffectiveConfig(skillsOnlyTeaHome, repo, {
      ...process.env,
      HOME: skillsOnlyHome,
      TEA_HOME: skillsOnlyTeaHome,
    });
    expect(skillsOnlyCfg.effective.bundledExtensions.teaStack).toBe(true);
    expect(skillsOnlyCfg.effective.mounts.packs).not.toContain(join(skillsOnlyHome, ".agents"));

    // 3. ~/.agents with AGENTS.md + agents/ + skills/: automatically mounts ~/.agents and disables tea-stack by default,
    //    cleans stale settings.json exclude pattern, preserves non-teaStack bundled extensions, and rejects Layer 4 overrides.
    const fakeHome = makeTempDir("tea-use-user-agents-home-");
    const teaHome = join(fakeHome, ".tea");
    const userAgentsDir = join(fakeHome, ".agents");
    mkdirSync(teaHome, { recursive: true });
    mkdirSync(join(userAgentsDir, "agents"), { recursive: true });
    mkdirSync(join(userAgentsDir, "skills", "custom-skill"), { recursive: true });

    writeFileSync(join(userAgentsDir, "AGENTS.md"), "# Personal Global Rules\n", "utf8");
    writeFileSync(
      join(userAgentsDir, "agents", "coding.md"),
      "---\nname: coding\ndescription: Scoped coder\n---\nEdit scoped files.\n",
      "utf8",
    );
    writeFileSync(
      join(userAgentsDir, "skills", "custom-skill", "SKILL.md"),
      "---\nname: custom-skill\ndescription: Personal skill\n---\nSkill body.\n",
      "utf8",
    );
    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ skills: ["!**/.agents/skills/**"] }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        subagents: {
          defaultCapability: "readonly",
          profiles: { coding: { model: "prov/coder-fast" } },
        },
      }),
      "utf8",
    );
    // Layer 4 cannot disable or modify mounts.useUserAgents
    writeFileSync(join(repo, ".tea", "config.json"), JSON.stringify({ mounts: { useUserAgents: false } }), "utf8");

    const env = { ...process.env, HOME: fakeHome, TEA_HOME: teaHome };
    const resolved = resolveEffectiveConfig(teaHome, repo, env);
    expect(resolved.effective.mounts.useUserAgents).toBe(true);
    expect(resolved.effective.mounts.packs).toContain(userAgentsDir);
    expect(resolved.effective.bundledExtensions.teaStack).toBe(false);
    expect(resolved.effective.bundledExtensions.teaMcp).toBe(true);
    expect(resolved.effective.bundledExtensions.teaGuard).toBe(true);
    expect(resolved.effective.bundledExtensions.teaWorkflow).toBe(true);
    expect(resolved.effective.bundledExtensions.teaConfig).toBe(true);
    expect(resolved.effective.bundledExtensions.plan).toBe(true);
    expect(resolved.effective.bundledExtensions.goal).toBe(true);
    expect(resolved.warnings.some((w) => w.includes('disallowed project config top-level key "mounts"'))).toBe(true);
    // Model-only profile marks non-enumerable capabilityExplicit=false while preserving clean JSON shape
    expect(resolved.effective.subagents.profiles.coding?.capabilityExplicit).toBe(false);
    expect(resolved.effective.subagents.profiles.coding).toEqual({ capability: "readonly", model: "prov/coder-fast" });

    const synced = await syncGlobalPiSettings(teaHome, env);
    expect(synced.warnings).toEqual([]);
    const syncedSettings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as { skills?: string[] };
    expect(syncedSettings.skills).toBeUndefined();

    // 4. Explicit bundledExtensions.teaStack: true in Layer 3 keeps tea-stack alongside ~/.agents
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ bundledExtensions: { teaStack: true } }),
      "utf8",
    );
    const explicitStack = resolveEffectiveConfig(teaHome, repo, env);
    expect(explicitStack.effective.bundledExtensions.teaStack).toBe(true);
    expect(explicitStack.effective.mounts.packs).toContain(userAgentsDir);

    // 5. Explicit mounts.useUserAgents: false opts into pure tea-stack and isolates ~/.agents/skills/* in settings.json
    writeFileSync(
      join(teaHome, "tea.local.json"),
      JSON.stringify({ mounts: { useUserAgents: false } }),
      "utf8",
    );
    const optedOut = resolveEffectiveConfig(teaHome, repo, env);
    expect(optedOut.effective.mounts.useUserAgents).toBe(false);
    expect(optedOut.effective.mounts.packs).not.toContain(userAgentsDir);
    expect(optedOut.effective.bundledExtensions.teaStack).toBe(true);
    await syncGlobalPiSettings(teaHome, env);
    const isolatedSettings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as { skills?: string[] };
    expect(isolatedSettings.skills).toEqual(["!**/.agents/skills/**"]);
  });

  it("defaults built-in tea-guard gate to pre_commit+manual, allows Layer 2-3 opt-in to before_settle, and requires project trust when Layer 4 adds before_settle", async () => {
    const teaHome = makeTempDir("tea-home-guard-default-triggers-");
    const repo = makeTempDir("tea-repo-guard-default-triggers-");

    // 1. Default built-in tea-guard gate excludes before_settle
    const base = resolveEffectiveConfig(teaHome, repo, {});
    const defaultGuard = base.effective.gates.find((g) => g.id === "tea-guard");
    expect(defaultGuard).toMatchObject({
      id: "tea-guard",
      command: ["tea-guard", "check", "--format", "agent"],
      triggers: ["pre_commit", "manual"],
      enabled: true,
      onMissing: "warn",
      sourceLayer: "default",
      requiresTrust: false,
    });

    // 2. Layer 4 opting tea-guard into before_settle widens auto-triggers and requires project trust
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({ gates: [{ id: "tea-guard", triggers: ["before_settle"] }] }),
      "utf8",
    );
    const layer4Widened = resolveEffectiveConfig(teaHome, repo, {});
    const l4Guard = layer4Widened.effective.gates.find((g) => g.id === "tea-guard");
    expect(l4Guard?.triggers).toEqual(expect.arrayContaining(["pre_commit", "manual", "before_settle"]));
    expect(l4Guard?.requiresTrust).toBe(true);
    const blocked = await runSingleGate(l4Guard!, { teaHome, cwd: repo, trigger: "before_settle", env: {} });
    expect(blocked.status).toBe("untrusted_block");

    // 3. Layer 2 opt-in adds before_settle without requiring project trust
    rmSync(join(repo, ".tea", "config.json"));
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({ gates: [{ id: "tea-guard", triggers: ["before_settle", "pre_commit", "manual"] }] }),
      "utf8",
    );
    const layer2OptIn = resolveEffectiveConfig(teaHome, repo, {});
    const l2Guard = layer2OptIn.effective.gates.find((g) => g.id === "tea-guard");
    expect(l2Guard?.triggers).toEqual(["before_settle", "pre_commit", "manual"]);
    expect(l2Guard?.requiresTrust).toBe(false);
  });
});
