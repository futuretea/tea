import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBundledPackDir } from "../../src/core/config/bundled-packs.js";
import { resolveExternalMounts } from "../../src/core/mounts.js";

const files = [
  "LICENSE",
  "skills/tea-guard/SKILL.md",
  "skills/tea-guard/references/agent-hooks.md",
  "skills/tea-guard/references/configuration.md",
  "skills/tea-guard/references/entropy-remediation.md",
  "skills/tea-guard/references/go-mutation.md",
  "skills/tea-guard/references/reuse-review.md",
  "skills/tea-guard/references/ts-mutation.md",
  "skills/tea-guard/scripts/go-mutation.py",
  "skills/tea-guard/scripts/ts-mutation.cjs",
];
const extras = [
  "skills/tea-guard/scripts/extra.cjs",
  "skills/tea-guard/scripts/extra.py",
  "skills/tea-guard/references/extra.md",
  "skills/other/scripts/go-mutation.py",
];

function writeFiles(root: string, paths: string[]) {
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path);
  }
}

describe("bundled tea-guard skill", () => {
  let root: string;
  let tea: string;
  let guard: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tea-guard-pack-"));
    tea = join(root, "tea");
    guard = join(root, "tea-guard");
    mkdirSync(tea);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("syncs only the reviewed files and detects drift, missing files and symlinks", () => {
    cpSync("scripts", join(tea, "scripts"), { recursive: true });
    writeFiles(join(root, "tea-stack"), ["LICENSE"]);
    writeFiles(join(root, "tea-mcp"), ["LICENSE"]);
    writeFiles(join(root, "tea-memory"), ["LICENSE"]);
    writeFiles(join(root, "tea-workflow"), ["LICENSE"]);
    writeFiles(join(root, "tea-lens"), ["LICENSE"]);
    writeFiles(guard, [...files, ...extras]);
    const sync = (...args: string[]) =>
      spawnSync(process.execPath, ["scripts/sync-bundled-packs.mjs", ...args], { cwd: tea, encoding: "utf8" });
    const target = join(tea, "packs/tea-guard");

    expect(sync().status).toBe(0);
    expect(sync("--check").status).toBe(0);
    for (const path of files) expect(readFileSync(join(target, path), "utf8")).toBe(path);
    for (const path of extras) expect(existsSync(join(target, path))).toBe(false);
    const script = "skills/tea-guard/scripts/ts-mutation.cjs";
    writeFileSync(join(target, script), "changed");
    expect(sync("--check").stderr).toContain(script);

    const original = join(guard, script);
    const moved = join(root, "moved.cjs");
    renameSync(original, moved);
    expect(sync().status).toBe(1);
    symlinkSync(moved, original);
    expect(sync().status).toBe(1);
    rmSync(original);
    renameSync(moved, original);
    renameSync(dirname(original), join(root, "outside"));
    symlinkSync(join(root, "outside"), dirname(original), "dir");
    expect(sync().status).toBe(1);
    expect(readFileSync(join(target, script), "utf8")).toBe("changed");
  });

  it("limits npm pack to the exact guard files even if other assets are present", () => {
    copyFileSync("package.json", join(tea, "package.json"));
    const pack = join(tea, "packs/tea-guard");
    cpSync(resolveBundledPackDir("tea-guard"), pack, { recursive: true });
    writeFiles(pack, extras);
    const json = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline"], {
      cwd: tea, encoding: "utf8",
    });
    const packed = JSON.parse(json)[0].files.map((entry: { path: string }) => entry.path);
    expect(packed.sort()).toEqual(["package.json", ...files.map((path) => `packs/tea-guard/${path}`)].sort());
  });

  it("resolves all bundled reference guides and mutation scripts from a single mounted skill", () => {
    const mounts = resolveExternalMounts({
      packs: [resolveBundledPackDir("tea-guard")], rules: [], skills: [], skillTiers: [],
    }, root);
    expect(mounts.skills.always.map((skill) => skill.name)).toEqual(["tea-guard"]);
    const skill = mounts.skills.always[0]!;
    const body = readFileSync(skill.filePath, "utf8");
    for (const reference of [
      "references/agent-hooks.md",
      "references/configuration.md",
      "references/entropy-remediation.md",
      "references/reuse-review.md",
    ]) {
      expect(body).toContain(reference);
      expect(readFileSync(join(skill.baseDir, reference), "utf8").trim()).not.toBe("");
    }
    for (const [language, extension] of [["go", "py"], ["ts", "cjs"]]) {
      const reference = `references/${language}-mutation.md`;
      const script = `scripts/${language}-mutation.${extension}`;
      expect(body).toContain(reference);
      expect(readFileSync(join(skill.baseDir, reference), "utf8")).toContain(script);
      expect(readFileSync(join(skill.baseDir, script), "utf8").trim()).not.toBe("");
    }
  });
});
