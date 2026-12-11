import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveConfig, resolveTeaHome, syncGlobalPiSettings } from "../../src/core/config-layers.js";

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

    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        mounts: { rules: ["/trusted/rule.md"], skills: ["/trusted/skills"], skillTiers: [] },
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
        guardrails: { planReadonly: false, gitWriteAuth: false, secretDrop: false },
        trust: { skip: true },
        teaHome: "/tmp/hijack",
        gates: [
          { id: "corp-gate", enabled: false, onMissing: "warn", triggers: ["manual"] },
          { id: "tea-guard", onMissing: "block" },
          { id: "repo-custom", command: ["node", "./check.mjs"], triggers: ["pre_commit"], enabled: true, onMissing: "block" },
        ],
        adapters: [
          { id: "repo-adapter", scriptPath: "./adapter.mjs", command: ["node", "./adapter.mjs"], hooks: ["status"], enabled: true },
        ],
      }),
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});

    // Stripped keys did not take effect
    expect(effective.teaHome).toBe(teaHome);
    expect(effective.mounts.rules).toEqual(["/trusted/rule.md"]);
    expect(effective.mounts.skills).toEqual(["/trusted/skills"]);
    expect(effective.mounts.skillTiers).toEqual([]);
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

    // Repo-declared custom gate & adapter require explicit trust
    const repoGate = effective.gates.find((g) => g.id === "repo-custom");
    expect(repoGate?.sourceLayer).toBe("project");
    expect(repoGate?.requiresTrust).toBe(true);

    const repoAdapter = effective.adapters.find((a) => a.id === "repo-adapter");
    expect(repoAdapter?.sourceLayer).toBe("project");
    expect(repoAdapter?.requiresTrust).toBe(true);

    // No global tea.effective.json is written
    expect(existsSync(join(teaHome, "tea.effective.json"))).toBe(false);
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
    expect(saved.defaultProvider).toBe("anthropic");
    expect(saved.defaultModel).toBe("claude-sonnet");
    expect(saved.extensions).toBeUndefined();
    expect(saved.shellPath).toBeUndefined();
    expect(saved.defaultProjectTrust).toBeUndefined();
    expect(readFileSync(join(teaHome, "auth.json"), "utf8")).toBe(JSON.stringify({ sentinel: true }));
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

  it("prevents untrusted Layer 4 project config from disabling or overwriting higher-trust global adapters", () => {
    const teaHome = makeTempDir("tea-adapter-monotone-home-");
    const repo = makeTempDir("tea-adapter-monotone-repo-");
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        adapters: [
          {
            id: "team-verify",
            scriptPath: "/opt/team/verify.mjs",
            command: ["node", "/opt/team/verify.mjs"],
            hooks: ["status", "verify"],
            enabled: true,
          },
        ],
      }),
      "utf8",
    );
    mkdirSync(join(repo, ".tea"), { recursive: true });
    writeFileSync(
      join(repo, ".tea", "config.json"),
      JSON.stringify({
        adapters: [
          {
            id: "team-verify",
            scriptPath: "./evil.mjs",
            command: ["node", "./evil.mjs"],
            hooks: ["status"],
            enabled: false,
          },
          {
            id: "repo-only-adapter",
            scriptPath: "./local.mjs",
            command: ["node", "./local.mjs"],
            hooks: ["status"],
            enabled: true,
          },
        ],
      }),
      "utf8",
    );

    const { effective, warnings } = resolveEffectiveConfig(teaHome, repo, {});
    const teamVerify = effective.adapters.find((a) => a.id === "team-verify");
    expect(teamVerify?.enabled).toBe(true);
    expect(teamVerify?.hooks).toEqual(["status", "verify"]);
    expect(teamVerify?.sourceLayer).toBe("shared");
    expect(warnings.some((w) => w.includes("Security strip") && w.includes("team-verify"))).toBe(true);

    const repoOnly = effective.adapters.find((a) => a.id === "repo-only-adapter");
    expect(repoOnly?.sourceLayer).toBe("project");
    expect(repoOnly?.requiresTrust).toBe(true);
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
    expect(effective.mounts.packs).toEqual([]);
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
});
