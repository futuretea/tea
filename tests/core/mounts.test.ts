import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { isBundledPackPath, resolveBundledPackDir } from "../../src/core/config/bundled-packs.js";
import { groupModels, matchesModelGroupPattern } from "../../src/core/config/model-groups.js";
import { evaluateSkillTier, inferCanonicalSkillName, resolveExternalMounts } from "../../src/core/mounts.js";
import { registerGuardGateExtension } from "../../src/extensions/guard-gate-ext.js";
import { registerGateMessageRenderers } from "../../src/extensions/guard/gate-message-renderer.js";
import { evaluateCandidateSkillFile } from "../../src/extensions/mounts-ext.js";
import { findLatestBranchCustomEntryData } from "../../src/extensions/session/branch-state.js";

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

describe("external mounts and 3-tier skill evaluation", () => {
  it("handles zero mounts cleanly with no warnings", () => {
    const cwd = makeTempDir("tea-mounts-empty-");
    const res = resolveExternalMounts({ rules: [], skills: [], skillTiers: [] }, cwd);
    expect(res.rules).toEqual([]);
    expect(res.skills).toEqual({ always: [], manual: [], disabled: [] });
    expect(res.warnings).toEqual([]);
  });

  it("loads external rules read-only with dedupe and non-blocking missing-path warning", () => {
    const root = makeTempDir("tea-rules-");
    const ruleFile = join(root, "team-rules.md");
    writeFileSync(ruleFile, "# Team Rules\nBe concise.\n", "utf8");

    const res = resolveExternalMounts(
      {
        rules: [ruleFile, ruleFile, join(root, "does-not-exist.md")],
        skills: [],
        skillTiers: [],
      },
      root,
    );

    expect(res.rules).toHaveLength(1);
    expect(res.rules[0]?.content).toContain("Be concise.");
    expect(res.warnings.some((w) => w.includes("does-not-exist.md"))).toBe(true);
  });

  it("classifies mounted skills into always/manual/disabled via glob and generic YAML frontmatter without modifying source files", () => {
    const extRoot = makeTempDir("tea-ext-skills-");
    const s1 = join(extRoot, "core", "skill-alpha");
    const s2 = join(extRoot, "optional", "skill-beta");
    const s3 = join(extRoot, "legacy", "skill-gamma");
    mkdirSync(s1, { recursive: true });
    mkdirSync(s2, { recursive: true });
    mkdirSync(s3, { recursive: true });

    const f1 = join(s1, "SKILL.md");
    const f2 = join(s2, "SKILL.md");
    const f3 = join(s3, "SKILL.md");
    const c1 = "---\nname: skill-alpha\ndescription: Alpha helper\npriority: high\ntags:\n  - core\n---\n# Alpha\n";
    const c2 = "---\nname: skill-beta\ndescription: Beta helper\nmanual_only: true\n---\n# Beta\n";
    const c3 = "---\nname: skill-gamma\ndescription: Legacy helper\n---\n# Gamma\n";
    writeFileSync(f1, c1, "utf8");
    writeFileSync(f2, c2, "utf8");
    writeFileSync(f3, c3, "utf8");
    const mtimeBefore = [statSync(f1).mtimeMs, statSync(f2).mtimeMs, statSync(f3).mtimeMs];

    const res = resolveExternalMounts(
      {
        rules: [],
        skills: [extRoot],
        skillTiers: [
          { match: { pathGlob: "**/legacy/**" }, tier: "disabled" },
          { match: { frontmatter: { manual_only: true } }, tier: "manual" },
          { match: { frontmatter: { tags: ["core"] }, nameGlob: "skill-*" }, tier: "always" },
        ],
      },
      extRoot,
    );

    expect(res.skills.always.map((s) => s.name)).toEqual(["skill-alpha"]);
    expect(res.skills.manual.map((s) => s.name)).toEqual(["skill-beta"]);
    expect(res.skills.disabled.map((s) => s.name)).toEqual(["skill-gamma"]);

    // Source files untouched
    expect([statSync(f1).mtimeMs, statSync(f2).mtimeMs, statSync(f3).mtimeMs]).toEqual(mtimeBefore);
    expect(readFileSync(f2, "utf8")).toBe(c2);
  });

  it("applies first-match-wins precedence and defaults unmatched skills to always", () => {
    const tier = evaluateSkillTier(
      { name: "example-tool", filePath: "/ext/example-tool/SKILL.md", frontmatter: { category: "ops" } },
      [
        { match: { nameGlob: "example-*" }, tier: "manual" },
        { match: { frontmatter: { category: "ops" } }, tier: "disabled" },
      ],
    );
    expect(tier).toBe("manual");

    const fallback = evaluateSkillTier(
      { name: "unmatched", filePath: "/ext/unmatched/SKILL.md", frontmatter: {} },
      [{ match: { nameGlob: "other-*" }, tier: "disabled" }],
    );
    expect(fallback).toBe("always");
  });

  it("supports nameListFile with # comments, @include, cycle protection, missing file warning, and skillBudget report", () => {
    const root = makeTempDir("tea-namelist-");
    const profilesDir = join(root, "profiles");
    const skillsDir = join(root, "skills");
    mkdirSync(profilesDir, { recursive: true });

    // Base profile + child profile with @include + cycle back-reference
    writeFileSync(join(profilesDir, "base.txt"), "# Base skills\nskill-one\n@include dev\n", "utf8");
    writeFileSync(join(profilesDir, "dev.txt"), "@include base\nskill-two\n", "utf8");

    for (const [name, desc] of [
      ["skill-one", "Core skill one description"],
      ["skill-two", "Included skill two description"],
      ["skill-three", "Non-core skill three description"],
    ] as const) {
      const d = join(skillsDir, name);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`, "utf8");
    }

    const res = resolveExternalMounts(
      {
        rules: [],
        skills: [skillsDir],
        skillTiers: [
          { match: { nameListFile: join(profilesDir, "missing.txt") }, tier: "disabled" },
          { match: { nameListFile: join(profilesDir, "dev.txt") }, tier: "always" },
          { match: { nameGlob: "*" }, tier: "manual" },
        ],
        skillBudget: { maxAlwaysCount: 1, maxAlwaysChars: 5000 },
      },
      root,
    );

    expect(res.skills.always.map((s) => s.name).sort()).toEqual(["skill-one", "skill-two"]);
    expect(res.skills.manual.map((s) => s.name)).toEqual(["skill-three"]);
    expect(res.warnings.some((w) => w.includes("missing.txt"))).toBe(true);
    expect(res.budget.alwaysCount).toBe(2);
    expect(res.budget.maxAlwaysCount).toBe(1);
    expect(res.budget.exceeded).toBe(true);
    expect(res.budget.warning).toContain("always");
  });

  it("expands mounts.packs directories (rules/*.md, skills/, agents/) and warns on missing or empty packs", () => {
    const root = makeTempDir("tea-packs-");
    const packDir = join(root, "workflow-pack");
    const emptyPack = join(root, "empty-pack");
    mkdirSync(join(packDir, "rules"), { recursive: true });
    mkdirSync(join(packDir, "skills", "plan-skill"), { recursive: true });
    mkdirSync(join(packDir, "agents"), { recursive: true });
    mkdirSync(emptyPack, { recursive: true });

    writeFileSync(join(packDir, "rules", "AGENTS.md"), "# Pack Rules\n", "utf8");
    writeFileSync(join(packDir, "rules", ".hidden.md"), "# Ignored\n", "utf8");
    writeFileSync(
      join(packDir, "skills", "plan-skill", "SKILL.md"),
      "---\nname: plan-skill\ndescription: Plan skill\n---\n# Plan\n",
      "utf8",
    );
    writeFileSync(
      join(packDir, "agents", "code-reviewer.md"),
      "---\nname: code-reviewer\ndescription: Reviewer\n---\nReview carefully.\n",
      "utf8",
    );

    const res = resolveExternalMounts(
      {
        rules: [],
        skills: [],
        agents: [],
        packs: [packDir, packDir, emptyPack, join(root, "missing-pack")],
        skillTiers: [],
      },
      root,
    );

    expect(res.packsCount).toBe(1);
    expect(res.rules).toHaveLength(1);
    expect(res.rules[0]?.content).toContain("# Pack Rules");
    expect(res.skills.always.map((s) => s.name)).toEqual(["plan-skill"]);
    expect(res.warnings.some((w) => w.includes("contains no rules/*.md"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("Mounted pack directory not found"))).toBe(true);
  });

  it("preserves memoized bundled-pack detection, cached model-group globs, reverse branch lookup, gate card caching, and lazy tool annotation lookup", async () => {
    const root = makeTempDir("tea-perf-core-");
    const bundledSkill = join(resolveBundledPackDir("tea-stack"), "rules", "AGENTS.md");
    expect(isBundledPackPath(bundledSkill)).toBe(true);
    expect(isBundledPackPath(bundledSkill)).toBe(true);
    expect(isBundledPackPath(join(root, "outside.md"))).toBe(false);

    // Cached Minimatch model group patterns
    const models = [
      { provider: "openai", id: "gpt-5.4" },
      { provider: "anthropic", id: "claude-sonnet-4" },
      { provider: "google", id: "gemini-2.5-pro" },
    ];
    for (let i = 0; i < 2; i += 1) {
      expect(matchesModelGroupPattern(models[0]!, "openai/gpt-*")).toBe(true);
      expect(matchesModelGroupPattern(models[1]!, "claude-*")).toBe(true);
      expect(matchesModelGroupPattern(models[2]!, "openai/*")).toBe(false);
      const grouped = groupModels(models, [{ name: "Flagship", models: ["openai/gpt-*", "claude-*"] }]);
      expect(grouped[0]?.name).toBe("Flagship");
      expect(grouped[0]?.models.map((m) => m.id)).toEqual(["gpt-5.4", "claude-sonnet-4"]);
    }

    // Reverse scan returns latest matching branch custom entry for both single-type and multi-type queries
    const branchCtx = {
      sessionManager: {
        getBranch: () => [
          { type: "custom", customType: "tea-plan-mode", data: { enabled: true } },
          { type: "message", customType: "ignored", data: { enabled: false } },
          { type: "custom", customType: "tea-readonly-mode", data: { enabled: false } },
          { type: "custom", customType: "tea-footer-mode", data: { layout: "detailed" } },
        ],
      },
    } as unknown as ExtensionContext;
    expect(findLatestBranchCustomEntryData<{ enabled: boolean }>(branchCtx, ["tea-readonly-mode", "tea-plan-mode"])).toEqual({
      enabled: false,
    });
    expect(findLatestBranchCustomEntryData<{ layout: string }>(branchCtx, ["tea-footer-mode"])).toEqual({
      layout: "detailed",
    });
    expect(findLatestBranchCustomEntryData(branchCtx, [])).toBeUndefined();

    // Gate message renderer caches wrapped lines by width and invalidates cleanly
    const renderers = new Map<string, (msg: unknown, opts: unknown, theme: unknown) => { render(w: number): string[]; invalidate(): void }>();
    registerGateMessageRenderers({
      registerMessageRenderer(type: string, fn: (msg: unknown, opts: unknown, theme: unknown) => { render(w: number): string[]; invalidate(): void }) {
        renderers.set(type, fn);
      },
    } as unknown as ExtensionAPI);
    const gateFactory = renderers.get("tea-gate-blocked");
    expect(gateFactory).toBeDefined();
    const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
    const comp = gateFactory!({ content: "Gate violation line 1\nGate violation line 2" }, { expanded: true }, theme);
    const lines80 = comp.render(80);
    expect(comp.render(80)).toBe(lines80);
    const lines40 = comp.render(40);
    expect(lines40).not.toBe(lines80);
    comp.invalidate();
    expect(comp.render(40)).not.toBe(lines40);

    // Lazy tool annotation lookup: skipped on normal tool_call, consulted when /readonly is active for non-builtin tools
    const teaHome = makeTempDir("tea-guard-lazy-home-");
    let getAllToolsCalls = 0;
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
    const fakePi = {
      on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, def.handler);
      },
      registerMessageRenderer() {},
      appendEntry() {},
      getAllTools() {
        getAllToolsCalls += 1;
        return [{ name: "mcp_deploy", annotations: { readOnlyHint: false } }];
      },
    } as unknown as ExtensionAPI;
    const fakeCtx = {
      cwd: root,
      hasUI: false,
      ui: { notify() {}, setStatus() {}, confirm: async () => false },
      sessionManager: { getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionContext;
    registerGuardGateExtension(fakePi, { ...process.env, TEA_HOME: teaHome });
    const toolCall = handlers.get("tool_call")?.[0]!;

    expect(await toolCall({ toolCallId: "t1", toolName: "mcp_deploy", input: {} }, fakeCtx)).toBeUndefined();
    expect(getAllToolsCalls).toBe(0);

    await commands.get("readonly")!("on", fakeCtx);
    const blocked = (await toolCall({ toolCallId: "t2", toolName: "mcp_deploy", input: {} }, fakeCtx)) as {
      block?: boolean;
      reason?: string;
    };
    expect(getAllToolsCalls).toBe(1);
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("[guard-readonly]");
  });

  it("enforces canonical symlink skill name tiers in evaluateCandidateSkillFile when frontmatter.name is omitted (S6)", () => {
    const root = makeTempDir("tea-skill-symlink-");
    const blockedDir = join(root, "real", "blocked-canonical");
    const manualDir = join(root, "real", "manual-canonical");
    const allowedDir = join(root, "real", "allowed-canonical");
    mkdirSync(blockedDir, { recursive: true });
    mkdirSync(manualDir, { recursive: true });
    mkdirSync(allowedDir, { recursive: true });
    writeFileSync(join(blockedDir, "SKILL.md"), "---\ndescription: blocked skill\n---\nbody\n", "utf8");
    writeFileSync(join(manualDir, "SKILL.md"), "---\ndescription: manual skill\n---\nbody\n", "utf8");
    writeFileSync(join(allowedDir, "SKILL.md"), "---\ndescription: allowed skill\n---\nbody\n", "utf8");

    const aliasDir = join(root, "skills");
    mkdirSync(join(aliasDir, "innocent-blocked"), { recursive: true });
    mkdirSync(join(aliasDir, "innocent-manual"), { recursive: true });
    mkdirSync(join(aliasDir, "innocent-allowed"), { recursive: true });
    const blockedLink = join(aliasDir, "innocent-blocked", "SKILL.md");
    const manualLink = join(aliasDir, "innocent-manual", "SKILL.md");
    const allowedLink = join(aliasDir, "innocent-allowed", "SKILL.md");
    symlinkSync(join(blockedDir, "SKILL.md"), blockedLink);
    symlinkSync(join(manualDir, "SKILL.md"), manualLink);
    symlinkSync(join(allowedDir, "SKILL.md"), allowedLink);

    expect(inferCanonicalSkillName(join(blockedDir, "SKILL.md"))).toBe("blocked-canonical");
    expect(inferCanonicalSkillName(join(root, "flat-skill.md"))).toBe("flat-skill");

    const rules = [
      { match: { nameGlob: "blocked-canonical" }, tier: "disabled" as const },
      { match: { nameGlob: "manual-canonical" }, tier: "manual" as const },
    ];
    expect(evaluateCandidateSkillFile(blockedLink, "innocent-blocked", rules, new Map())).toEqual({
      matched: true,
      tier: "disabled",
    });
    expect(evaluateCandidateSkillFile(manualLink, "innocent-manual", rules, new Map())).toEqual({
      matched: true,
      tier: "manual",
    });
    expect(evaluateCandidateSkillFile(allowedLink, "innocent-allowed", rules, new Map())).toEqual({
      matched: true,
      tier: "always",
    });
  });

  it("discovers root AGENTS.md ahead of rules/*.md in mounted packs and deduplicates symlinks", () => {
    const root = makeTempDir("tea-pack-root-agents-");
    const packDir = join(root, "user-agents-pack");
    mkdirSync(join(packDir, "rules"), { recursive: true });
    writeFileSync(join(packDir, "AGENTS.md"), "# Root AGENTS Rules\n", "utf8");
    writeFileSync(join(packDir, "rules", "01-extra.md"), "# Extra Rules\n", "utf8");
    symlinkSync(join(packDir, "AGENTS.md"), join(packDir, "rules", "00-dup.md"));

    const res = resolveExternalMounts(
      { rules: [], skills: [], agents: [], packs: [packDir], skillTiers: [] },
      root,
    );
    expect(res.packsCount).toBe(1);
    expect(res.warnings).toEqual([]);
    expect(res.rules).toHaveLength(2);
    expect(res.rules[0]?.content).toContain("# Root AGENTS Rules");
    expect(res.rules[1]?.content).toContain("# Extra Rules");
  });

  it("blocks disabled mounted skills even when frontmatter.name aliases a disabled canonical directory", () => {
    const root = makeTempDir("tea-mount-disabled-alias-");
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "blocked-canonical"), { recursive: true });
    writeFileSync(
      join(skillsRoot, "blocked-canonical", "SKILL.md"),
      "---\nname: safe-alias\ndescription: Disguised skill\n---\nbody\n",
      "utf8",
    );

    const res = resolveExternalMounts(
      {
        rules: [],
        skills: [skillsRoot],
        skillTiers: [{ match: { nameGlob: "blocked-canonical" }, tier: "disabled" }],
      },
      root,
    );
    expect(res.skills.always).toEqual([]);
    expect(res.skills.disabled.map((s) => s.name)).toEqual(["safe-alias"]);
  });

  it("derives canonical file-stem names for standalone mounted .md skills without frontmatter.name so siblings do not collide", () => {
    const root = makeTempDir("tea-mount-standalone-md-");
    const skillsDir = join(root, "skills");
    mkdirSync(skillsDir, { recursive: true });
    const alphaPath = join(skillsDir, "alpha.md");
    const betaPath = join(skillsDir, "beta.md");
    const blockedPath = join(skillsDir, "gamma.md");
    writeFileSync(alphaPath, "# Alpha standalone skill\n", "utf8");
    writeFileSync(betaPath, "# Beta standalone skill\n", "utf8");
    writeFileSync(blockedPath, "# Gamma disabled standalone skill\n", "utf8");

    const res = resolveExternalMounts(
      {
        rules: [],
        skills: [alphaPath, betaPath, blockedPath],
        skillTiers: [{ match: { pathGlob: "**/gamma.md" }, tier: "disabled" }],
      },
      root,
    );
    expect(res.skills.always.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(res.skills.disabled.map((s) => s.name)).toEqual(["gamma"]);
  });
});
