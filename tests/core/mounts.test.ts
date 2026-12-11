import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateSkillTier, resolveExternalMounts } from "../../src/core/mounts.js";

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
});
