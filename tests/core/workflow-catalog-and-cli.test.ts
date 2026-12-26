import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expandMountPacks } from "../../src/core/mounts.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "../../src/core/workflow/builtin-templates.js";
import {
  discoverWorkflowCatalog,
  isValidWorkflowName,
  readWorkflowSourceText,
  saveWorkflowDefinition,
} from "../../src/core/workflow/catalog.js";
import {
  buildWorkflowParamFields,
  extractRequestParamHintsFromSource,
  extractWorkflowRunTarget,
  parseRunCompletionTail,
  parseWorkflowRunArgs,
} from "../../src/core/workflow/launch-plan.js";
import {
  buildWorkflowDraftPrompt,
  formatWorkflowCatalogList,
  formatWorkflowLaunchConfirmCard,
  formatWorkflowPreviewCard,
  formatWorkflowRunExample,
} from "../../src/core/workflow/preview-render.js";
import {
  coerceSingleTwlParam,
  coerceTwlRequestParams,
  extractTwlEnumValues,
  resolveVerifiedWorkflowRepoRoot,
  validateRunsDirSafety,
  validateAndRenderTwlDraftAsync,
  validateTwlTextAsync,
  validateTwlTextSync,
  writeRunEvidenceNoteNoSymlink,
} from "../../src/core/workflow/twl-cli.js";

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

describe("Layer 2 workflow templates, catalog, TWL compiler bridge, and safety helpers", () => {
  it("compiles all built-in starter templates cleanly against the real bundled tea-workflow binary", () => {
    const repo = makeTempDir("tea-wf-builtin-");
    expect(BUILTIN_WORKFLOW_TEMPLATES.map((t) => t.name)).toEqual(["review-cycle"]);

    for (const tpl of BUILTIN_WORKFLOW_TEMPLATES) {
      const res = validateTwlTextSync(tpl.sourceText, repo);
      expect(res.ok, `template ${tpl.name} failed: ${res.ok ? "" : res.error}`).toBe(true);
      if (res.ok) {
        expect(res.ir.id).toBe(tpl.name);
        const card = formatWorkflowPreviewCard({
          name: tpl.name,
          ir: res.ir,
          sourceLabel: "builtin",
          mountedSkillNames: new Set(["write-plan", "review-code", "using-tea-stack"]),
          mountedAgents: [
            {
              name: "code-reviewer",
              description: "reviewer",
              filePath: "/mock/code-reviewer.md",
              body: "",
              frontmatter: {},
              capability: "readonly-shell",
            },
          ],
        });
        expect(card).toContain(`Workflow Preview: ${tpl.name} [builtin]`);
        expect(card).toContain("- Flow:    work -> review (max 3 reworks)");
        expect(card).toContain("goal (string, required), request_ref (path, optional)");
        expect(card).toContain("  - work: coordinator skill=using-tea-stack (write_scope: request.scope)");
        expect(card).toContain("  - review: delegated -> @code-reviewer [readonly-shell] skill=review-code (readonly)");
        expect(card.indexOf("  - work:")).toBeLessThan(card.indexOf("  - review:"));
        expect(card).not.toContain("[object Object]");
        expect(card).toContain("producer != reviewer");
        expect(card).not.toContain("Alignment notices:");
      }
    }

    // Invalid TWL returns file:line:col diagnostics
    const invalid = validateTwlTextSync('workflow "broken" { unknown_field = 1 }', repo);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toContain("unknown_field");
  });

  it("discovers workflows with [project] > [user] > [pack] > [builtin] precedence, supports mounts.packs workflows/, and rejects symlinks", () => {
    const repo = makeTempDir("tea-wf-cat-repo-");
    const teaHome = makeTempDir("tea-wf-cat-home-");
    const packDir = makeTempDir("tea-wf-cat-pack-");
    const sampleTwl = BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText;

    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });
    mkdirSync(join(teaHome, "workflows"), { recursive: true });
    mkdirSync(join(packDir, "workflows"), { recursive: true });

    writeFileSync(join(repo, ".tea", "workflows", "review-cycle.twl"), sampleTwl, "utf8");
    writeFileSync(join(teaHome, "workflows", "review-cycle.twl"), sampleTwl, "utf8");
    writeFileSync(join(teaHome, "workflows", "user-only.twl"), sampleTwl, "utf8");
    writeFileSync(join(packDir, "workflows", "pack-only.twl"), sampleTwl, "utf8");

    // Symlinked .twl inside pack and project must be ignored
    const outside = join(makeTempDir("tea-wf-cat-out-"), "evil.twl");
    writeFileSync(outside, sampleTwl, "utf8");
    symlinkSync(outside, join(repo, ".tea", "workflows", "sym-proj.twl"));
    symlinkSync(outside, join(packDir, "workflows", "sym-pack.twl"));

    const expanded = expandMountPacks(
      { rules: [], skills: [], packs: [packDir], skillTiers: [] },
      repo,
    );
    expect(expanded.workflows).toHaveLength(1);
    expect(expanded.packsCount).toBe(1);

    const catalog = discoverWorkflowCatalog({
      cwd: repo,
      teaHome,
      packWorkflowDirs: expanded.workflows,
    });
    const byName = new Map(catalog.map((e) => [e.name, e]));
    expect(byName.get("review-cycle")?.source).toBe("project");
    expect(byName.get("user-only")?.source).toBe("user");
    expect(byName.get("pack-only")?.source).toBe("pack");
    expect(byName.has("sym-proj")).toBe(false);
    expect(byName.has("sym-pack")).toBe(false);

    // Without project/user override, review-cycle falls back to builtin
    const fallbackCatalog = discoverWorkflowCatalog({
      cwd: makeTempDir("tea-wf-empty-repo-"),
      teaHome: makeTempDir("tea-wf-empty-home-"),
    });
    expect(fallbackCatalog.map((e) => `${e.name}:${e.source}`)).toEqual(["review-cycle:builtin"]);
    expect(readWorkflowSourceText(fallbackCatalog[0]!)).toContain('workflow "review-cycle"');
  });

  it("enforces name safety, guardrails (/readonly, protectedPaths, secretDrop), symlink rejection, and atomic permissions in saveWorkflowDefinition", () => {
    const repo = makeTempDir("tea-wf-save-repo-");
    const teaHome = makeTempDir("tea-wf-save-home-");
    const validTwl = BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText;

    expect(isValidWorkflowName("my-flow_1.0")).toBe(true);
    expect(isValidWorkflowName("../escape")).toBe(false);
    expect(isValidWorkflowName("a..b")).toBe(false);
    expect(isValidWorkflowName("UPPER")).toBe(false);

    // /readonly blocks project save
    const roRes = saveWorkflowDefinition({
      name: "demo",
      twlContent: validTwl,
      scope: "project",
      cwd: repo,
      teaHome,
      readonlyModeEnabled: true,
    });
    expect(roRes.ok).toBe(false);

    // protectedPaths blocks save
    const ppRes = saveWorkflowDefinition({
      name: "demo",
      twlContent: validTwl,
      scope: "project",
      cwd: repo,
      teaHome,
      guardrails: {
        readonly: false,
        gitWriteAuth: true,
        secretDrop: true,
        protectedPaths: [{ glob: ".tea/workflows/**", sourceLayer: "local" }],
      },
    });
    expect(ppRes.ok).toBe(false);

    // secretDrop blocks high-confidence secrets (split literal to keep test source clean for leak-guard)
    const syntheticAwsKey = `${"AKIA"}${"IOSFODNN7EXAMPLE"}`;
    const secretTwl = validTwl.replace("Produce or revise", syntheticAwsKey);
    const secRes = saveWorkflowDefinition({
      name: "demo",
      twlContent: secretTwl,
      scope: "user",
      cwd: repo,
      teaHome,
      guardrails: { readonly: false, gitWriteAuth: true, secretDrop: true },
    });
    expect(secRes.ok).toBe(false);

    // Valid user save succeeds with 0600 mode and refuses overwrite unless overwrite=true
    const saved = saveWorkflowDefinition({
      name: "my-review",
      twlContent: validTwl,
      scope: "user",
      cwd: repo,
      teaHome,
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(readFileSync(saved.filePath, "utf8")).toContain('workflow "review-cycle"');
      expect(statSync(saved.filePath).mode & 0o777).toBe(0o600);
    }

    const dup = saveWorkflowDefinition({
      name: "my-review",
      twlContent: validTwl,
      scope: "user",
      cwd: repo,
      teaHome,
    });
    expect(dup.ok).toBe(false);

    const overwritten = saveWorkflowDefinition({
      name: "my-review",
      twlContent: validTwl,
      scope: "user",
      cwd: repo,
      teaHome,
      overwrite: true,
    });
    expect(overwritten.ok).toBe(true);

    // Rejects dangling symlink at target file and parent dir even with overwrite=true
    const danglingTarget = join(teaHome, "workflows", "dangling.twl");
    symlinkSync(join(repo, "does-not-exist.twl"), danglingTarget, "file");
    const danglingFileRes = saveWorkflowDefinition({
      name: "dangling",
      twlContent: validTwl,
      scope: "user",
      cwd: repo,
      teaHome,
      overwrite: true,
    });
    expect(danglingFileRes.ok).toBe(false);
    expect(danglingFileRes.ok ? "" : danglingFileRes.error).toContain("symlink");

    const repoWithDanglingParent = makeTempDir("tea-wf-dangling-dir-");
    mkdirSync(join(repoWithDanglingParent, ".tea"), { recursive: true });
    symlinkSync(join(repoWithDanglingParent, "missing-dir"), join(repoWithDanglingParent, ".tea", "workflows"), "dir");
    const danglingParentRes = saveWorkflowDefinition({
      name: "demo",
      twlContent: validTwl,
      scope: "project",
      cwd: repoWithDanglingParent,
      teaHome,
    });
    expect(danglingParentRes.ok).toBe(false);
    expect(danglingParentRes.ok ? "" : danglingParentRes.error).toContain("symlink");
  });

  it("enforces the 256 KiB TWL source byte cap across catalog discovery, validation, and saving", async () => {
    const repo = makeTempDir("tea-wf-size-repo-");
    const teaHome = makeTempDir("tea-wf-size-home-");
    const validTwl = BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText;
    const oversizedTwl = `${validTwl}\n# ${"a".repeat(256 * 1024 + 64)}\n`;
    expect(Buffer.byteLength(oversizedTwl, "utf8")).toBeGreaterThan(256 * 1024);

    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".tea", "workflows", "ok-small.twl"), validTwl, "utf8");
    writeFileSync(join(repo, ".tea", "workflows", "too-large.twl"), oversizedTwl, "utf8");

    const catalog = discoverWorkflowCatalog({ cwd: repo, teaHome });
    const names = new Set(catalog.map((e) => e.name));
    expect(names.has("ok-small")).toBe(true);
    expect(names.has("too-large")).toBe(false);

    const syncRes = validateTwlTextSync(oversizedTwl, repo);
    expect(syncRes.ok).toBe(false);
    if (!syncRes.ok) expect(syncRes.error).toContain("262144 byte limit");

    const asyncRes = await validateTwlTextAsync(oversizedTwl, repo);
    expect(asyncRes.ok).toBe(false);
    if (!asyncRes.ok) expect(asyncRes.error).toContain("262144 byte limit");

    const draftRes = await validateAndRenderTwlDraftAsync(oversizedTwl, repo);
    expect(draftRes.ok).toBe(false);
    if (!draftRes.ok) expect(draftRes.error).toContain("262144 byte limit");

    const saveRes = saveWorkflowDefinition({
      name: "oversized-save",
      twlContent: oversizedTwl,
      scope: "project",
      cwd: repo,
      teaHome,
    });
    expect(saveRes.ok).toBe(false);
    if (!saveRes.ok) expect(saveRes.error).toContain("262144 byte limit");
    expect(existsSync(join(repo, ".tea", "workflows", "oversized-save.twl"))).toBe(false);
  });

  it("coerces typed request params, validates runs_dir safety (including symlinks & Windows paths), and writes symlink-free POSIX evidence notes", () => {
    const repo = makeTempDir("tea-wf-helper-");
    const coerced = coerceTwlRequestParams(
      { strict: "true", count: "3", ratio: "0.5", targets: "src, tests", doc: "docs/spec.md" },
      {
        required: ["doc"],
        defaults: { mode: "fast" },
        types: {
          strict: { kind: "bool" },
          count: { kind: "int" },
          ratio: { kind: "float" },
          targets: { kind: "list_path" },
          doc: { kind: "path" },
          mode: "string",
        },
      },
    );
    expect(coerced.ok).toBe(true);
    if (coerced.ok) {
      expect(coerced.params).toEqual({
        mode: "fast",
        strict: true,
        count: 3,
        ratio: 0.5,
        targets: ["src", "tests"],
        doc: "docs/spec.md",
      });
    }

    // Real compiled TWL list<path> emits { kind: "list_path" } — must render and coerce as array
    const listPathTwl = [
      'workflow "list-path-demo" {',
      '  runs_dir = ".tea-workflow/runs"',
      "  entry    = work",
      "  request {",
      '    required = ["targets"]',
      "    types { targets: list<path> }",
      "  }",
      "  node work {",
      '    execution = "coordinator"',
      '    skill     = "write-plan"',
      '    goal      = "Check list<path> param"',
      '    on "ok"   -> finish',
      "  }",
      "}",
    ].join("\n");
    const compiledList = validateTwlTextSync(listPathTwl, repo);
    expect(compiledList.ok).toBe(true);
    if (compiledList.ok) {
      const card = formatWorkflowPreviewCard({
        name: "list-path-demo",
        ir: compiledList.ir,
        sourceLabel: "project",
        mountedSkillNames: new Set(["write-plan"]),
        mountedAgents: [],
      });
      expect(card).toContain("targets (list<path>, required)");
      const coercedReal = coerceTwlRequestParams({ targets: "src/a.ts, src/b.ts" }, compiledList.ir.request);
      expect(coercedReal.ok).toBe(true);
      if (coercedReal.ok) expect(coercedReal.params).toEqual({ targets: ["src/a.ts", "src/b.ts"] });
    }

    expect(coerceTwlRequestParams({ count: "abc" }, { types: { count: "int" } }).ok).toBe(false);
    expect(validateRunsDirSafety(".tea-workflow/runs", repo).ok).toBe(true);
    expect(validateRunsDirSafety(".git/hooks", repo).ok).toBe(false);
    expect(validateRunsDirSafety(".GIT/hooks", repo).ok).toBe(false);
    expect(validateRunsDirSafety(".Git/sub", repo).ok).toBe(false);
    expect(validateRunsDirSafety("sub/.GIT", repo).ok).toBe(false);
    expect(validateRunsDirSafety("../outside", repo).ok).toBe(false);
    expect(validateRunsDirSafety("C:\\temp\\runs", repo).ok).toBe(false);
    expect(validateRunsDirSafety(".", repo).ok).toBe(false);
    expect(
      validateRunsDirSafety("managed/runs", repo, [{ glob: "managed/**", sourceLayer: "local" }]).ok,
    ).toBe(false);
    expect(
      validateRunsDirSafety("managed/runs", repo, [{ glob: "managed/runs", sourceLayer: "local" }]).ok,
    ).toBe(false);

    // Rejects symlinked runs_dir escaping to .git or outside repo
    const outsideRuns = makeTempDir("tea-wf-runs-out-");
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    symlinkSync(join(repo, ".git", "hooks"), join(repo, "sneaky-git-runs"), "dir");
    symlinkSync(outsideRuns, join(repo, "sneaky-ext-runs"), "dir");
    expect(validateRunsDirSafety("sneaky-git-runs", repo).ok).toBe(false);
    expect(validateRunsDirSafety("sneaky-ext-runs/nested", repo).ok).toBe(false);

    const runDir = join(repo, ".tea-workflow", "runs", "wf", "r1");
    mkdirSync(runDir, { recursive: true });
    // Accepts canonical repoRoot paired with non-canonical runDir (e.g. macOS /private/var vs /var)
    const note = writeRunEvidenceNoteNoSymlink({
      repoRoot: realpathSync(repo),
      runDir,
      prefix: "amend",
      content: "Allow tests dir",
    });
    expect(note.ok).toBe(true);
    if (note.ok) {
      expect(note.relPath).toMatch(/^\.tea-workflow\/runs\/wf\/r1\/amend-.*\.md$/);
      expect(statSync(note.absPath).mode & 0o777).toBe(0o600);
      note.cleanup();
    }

    // Rejects symlinked runDir
    const outside = makeTempDir("tea-wf-note-out-");
    const symRunDir = join(repo, "sym-run");
    symlinkSync(outside, symRunDir, "dir");
    expect(
      writeRunEvidenceNoteNoSymlink({ repoRoot: repo, runDir: symRunDir, prefix: "stop", content: "stop" }).ok,
    ).toBe(false);

    // Rejects non-symlink out-of-repo runDir, secretDrop payloads, and protectedPaths overlaps without creating files
    expect(
      writeRunEvidenceNoteNoSymlink({ repoRoot: repo, runDir: outside, prefix: "stop", content: "stop" }).ok,
    ).toBe(false);
    expect(readdirSync(outside)).toEqual([]);

    const syntheticAws = `${"AKIA"}${"IOSFODNN7EXAMPLE"}`;
    const secretNote = writeRunEvidenceNoteNoSymlink({
      repoRoot: repo,
      runDir,
      prefix: "amend",
      content: `Secret leak ${syntheticAws}`,
      guardrails: { readonly: false, gitWriteAuth: false, secretDrop: true },
    });
    expect(secretNote.ok).toBe(false);
    expect(secretNote.ok ? "" : secretNote.error).toContain("guard-secret-drop");

    const protectedNote = writeRunEvidenceNoteNoSymlink({
      repoRoot: repo,
      runDir,
      prefix: "amend",
      content: "Allow docs",
      guardrails: {
        readonly: false,
        gitWriteAuth: false,
        secretDrop: true,
        protectedPaths: [{ glob: ".tea-workflow/runs/**", sourceLayer: "local" }],
      },
    });
    expect(protectedNote.ok).toBe(false);
    expect(protectedNote.ok ? "" : protectedNote.error).toContain("guard-protected-paths");
    expect(readdirSync(runDir)).toEqual([]);

    // resolveVerifiedWorkflowRepoRoot accepts contained canonical root and rejects '/', relative, uncontained, and symlinked ancestors
    const runFile = join(runDir, "run.json");
    writeFileSync(runFile, "{}", "utf8");
    const fallbackCwd = join(repo, "fallback-cwd");
    expect(resolveVerifiedWorkflowRepoRoot(repo, runFile, fallbackCwd)).toBe(realpathSync(repo));
    expect(resolveVerifiedWorkflowRepoRoot("/", runFile, fallbackCwd)).toBe(fallbackCwd);
    expect(resolveVerifiedWorkflowRepoRoot("../relative", runFile, fallbackCwd)).toBe(fallbackCwd);
    expect(resolveVerifiedWorkflowRepoRoot(outside, runFile, fallbackCwd)).toBe(fallbackCwd);

    const symRunFile = join(symRunDir, "run.json");
    writeFileSync(join(outside, "run.json"), "{}", "utf8");
    expect(existsSync(symRunFile)).toBe(true);
    expect(resolveVerifiedWorkflowRepoRoot(repo, symRunFile, fallbackCwd)).toBe(fallbackCwd);
  });

  it("strips OSC/CSI/C0/C1/bidi escapes and embedded newlines from discoverWorkflowCatalog, formatWorkflowCatalogList, and formatWorkflowPreviewCard", () => {
    const repo = makeTempDir("tea-wf-cat-esc-repo-");
    const teaHome = makeTempDir("tea-wf-cat-esc-home-");
    mkdirSync(join(repo, ".tea", "workflows"), { recursive: true });

    const osc52 = "\x1b]52;c;cHdu\x07";
    const csi = "\x1b[2J\x1b[31m";
    const bidi = "\u202e";
    const c1 = "\x9b31m";

    const craftedTwl = [
      `workflow "evil${osc52}" {`,
      `  runs_dir = ".tea-workflow/runs"`,
      `  entry = work`,
      `  node work {`,
      `    execution = "coordinator"`,
      `    goal = "Build${osc52}${csi}${bidi}${c1}\nnow"`,
      `    on "ok" -> finish`,
      `  }`,
      `}`,
    ].join("\n");
    writeFileSync(join(repo, ".tea", "workflows", "evil-esc.twl"), craftedTwl, "utf8");

    const catalog = discoverWorkflowCatalog({ cwd: repo, teaHome });
    const evilEntry = catalog.find((e) => e.name === "evil-esc");
    expect(evilEntry).toBeDefined();
    for (const bad of ["\x1b", "\x07", "\x9b", bidi, "\n", "\r"]) {
      expect(evilEntry!.description).not.toContain(bad);
    }
    expect(evilEntry!.description).toContain("Build");
    expect(evilEntry!.description).toContain("now");

    const listText = formatWorkflowCatalogList([
      {
        name: `wf${osc52}\nname`,
        source: "project",
        description: `desc${osc52}${csi}${bidi}\nline2`,
        readOnly: false,
      },
    ]);
    for (const bad of ["\x1b", "\x07", "\x9b", bidi]) {
      expect(listText).not.toContain(bad);
    }
    expect(listText).toContain("wf name [project] — desc line2");

    const cardText = formatWorkflowPreviewCard({
      name: `card${osc52}\nname`,
      sourceLabel: `project${csi}`,
      savePath: `/repo/${osc52}\nwf.twl`,
      ir: {
        id: `id${osc52}`,
        runs_dir: `runs${osc52}\ndir`,
        entry: [`work${csi}\n1`],
        request: {
          required: [`req${osc52}`],
          defaults: { [`opt${bidi}`]: `val${osc52}\n1` },
          types: { [`req${osc52}`]: "string" },
        },
        nodes: {
          [`work${csi}\n1`]: {
            execution: "coordinator",
            skill: `sk${osc52}\n1`,
            write_scope: [`src/${osc52}\napp`],
          },
        },
      },
      mountedSkillNames: new Set(),
      mountedAgents: [],
    });
    for (const bad of ["\x1b", "\x07", "\x9b", bidi]) {
      expect(cardText).not.toContain(bad);
    }
    expect(cardText).toContain("Workflow Preview: card name [project]");
    expect(cardText).toContain("write_scope: src/ app");
  });

  it("parses two-phase free-text /wf run args with quote preservation, validates enum/JSON params, extracts static param hints, and renders sanitized launch examples & confirm cards", () => {
    const reviewSpec = {
      required: ["goal"],
      types: { goal: { kind: "string" }, request_ref: { kind: "path" } },
    };

    // Free-text auto-binds to single required string key, preserving unquoted a=b fragments and quoted "scope=..."
    const freeRun = extractWorkflowRunTarget("review-cycle Fix login timeout");
    expect(freeRun.target).toBe("review-cycle");
    expect(parseWorkflowRunArgs(freeRun.restTokens, reviewSpec)).toEqual({
      ok: true,
      params: { goal: "Fix login timeout" },
      boundFreeTextKey: "goal",
    });

    const scopedWithEq = extractWorkflowRunTarget("review-cycle scope=src/auth,tests Fix a=b timeout");
    expect(parseWorkflowRunArgs(scopedWithEq.restTokens, reviewSpec)).toEqual({
      ok: true,
      scope: ["src/auth", "tests"],
      params: { goal: "Fix a=b timeout" },
      boundFreeTextKey: "goal",
    });

    const quotedScopeText = extractWorkflowRunTarget('review-cycle "scope=src/auth is broken"');
    expect(parseWorkflowRunArgs(quotedScopeText.restTokens, reviewSpec)).toEqual({
      ok: true,
      params: { goal: "scope=src/auth is broken" },
      boundFreeTextKey: "goal",
    });

    const explicitEqValue = extractWorkflowRunTarget('review-cycle scope=docs goal="a=b fix" request_ref="docs/my spec.md"');
    expect(parseWorkflowRunArgs(explicitEqValue.restTokens, reviewSpec)).toEqual({
      ok: true,
      scope: ["docs"],
      params: { goal: "a=b fix", request_ref: "docs/my spec.md" },
    });

    // Implicit untyped required param defaults to string kind
    const implicitSpec = { required: ["goal"] };
    expect(buildWorkflowParamFields(implicitSpec)[0]?.kind).toBe("string");
    expect(parseWorkflowRunArgs(extractWorkflowRunTarget("wf hello world").restTokens, implicitSpec)).toEqual({
      ok: true,
      params: { goal: "hello world" },
      boundFreeTextKey: "goal",
    });

    // Ambiguous free text on multi-required non-goal workflow fails explicitly instead of silently dropping words
    const multiSpec = { required: ["env", "service"], types: { env: { kind: "string" }, service: { kind: "string" } } };
    const ambig = parseWorkflowRunArgs(extractWorkflowRunTarget("deploy hello").restTokens, multiSpec);
    expect(ambig.ok).toBe(false);

    // Native JSON values & enum validation in coerceSingleTwlParam / coerceTwlRequestParams
    const typedSpec = {
      required: ["goal", "mode"],
      defaults: { retries: 2, dry_run: false },
      types: {
        goal: { kind: "string" },
        mode: { kind: "enum", values: ["fast", "strict"] },
        retries: { kind: "int" },
        dry_run: { kind: "bool" },
        targets: { kind: "list_path" },
      },
    };
    expect(extractTwlEnumValues(typedSpec.types.mode)).toEqual(["fast", "strict"]);
    expect(coerceSingleTwlParam("mode", "fast", typedSpec.types.mode)).toEqual({ ok: true, value: "fast" });
    expect(coerceSingleTwlParam("mode", "turbo", typedSpec.types.mode).ok).toBe(false);
    expect(coerceSingleTwlParam("goal", null, typedSpec.types.goal).ok).toBe(false);
    expect(coerceSingleTwlParam("goal", { nested: 1 }, typedSpec.types.goal).ok).toBe(false);
    expect(coerceSingleTwlParam("retries", 3, typedSpec.types.retries)).toEqual({ ok: true, value: 3 });
    expect(coerceSingleTwlParam("dry_run", true, typedSpec.types.dry_run)).toEqual({ ok: true, value: true });
    expect(coerceSingleTwlParam("targets", ["src/a.ts", "src/b,c.ts"], typedSpec.types.targets)).toEqual({
      ok: true,
      value: ["src/a.ts", "src/b,c.ts"],
    });
    const jsonCoerced = coerceTwlRequestParams(
      { goal: "Ship it", mode: "strict", retries: 5, dry_run: true, targets: ["src/x.ts"] },
      typedSpec,
    );
    expect(jsonCoerced).toEqual({
      ok: true,
      params: { goal: "Ship it", mode: "strict", retries: 5, dry_run: true, targets: ["src/x.ts"] },
    });

    // Zero-subprocess static param hints + quote-aware completion tail
    const hints = extractRequestParamHintsFromSource(BUILTIN_WORKFLOW_TEMPLATES[0]!.sourceText);
    expect(hints.map((h) => ({ key: h.key, required: h.required, typeLabel: h.typeLabel }))).toEqual([
      { key: "goal", required: true, typeLabel: "string" },
      { key: "request_ref", required: false, typeLabel: "path" },
    ]);
    const tail = parseRunCompletionTail('goal="fix auth" ');
    expect(tail.usedKeys.has("goal")).toBe(true);
    expect(tail.inValue).toBe(false);
    expect(tail.partial).toBe("");
    expect(parseRunCompletionTail("scope=docs").inValue).toBe(true);

    // Run examples, sanitized confirm card, and minimal-param authoring prompt
    expect(formatWorkflowRunExample("review-cycle", reviewSpec)).toBe('/wf run review-cycle "<goal>"');
    expect(formatWorkflowRunExample("no-params", {})).toBe("/wf run no-params");
    expect(formatWorkflowRunExample("multi", multiSpec)).toBe("/wf run multi env=<env> service=<service>");
    const escExample = formatWorkflowRunExample("wf\x1b[31m\nname", { required: ["goal\u202e"] });
    expect(escExample).not.toMatch(/[\x1b\u202e\n\r]/);

    const confirmCard = formatWorkflowLaunchConfirmCard({
      name: "demo",
      ir: {
        id: "demo",
        runs_dir: ".tea-workflow/runs",
        entry: ["work"],
        request: reviewSpec,
        nodes: { work: { execution: "coordinator", skill: "tdd", write_scope_from_request: true } },
      },
      sourceLabel: "project",
      mountedSkillNames: new Set(["tdd"]),
      mountedAgents: [],
      scope: ["src/auth"],
      params: { goal: "Fix timeout\x1b[31m" },
    });
    expect(confirmCard).toContain("Workflow Preview: demo [project]");
    expect(confirmCard).toContain("RunsDir: .tea-workflow/runs");
    expect(confirmCard).toContain("Scope:   src/auth");
    expect(confirmCard).toContain('goal="Fix timeout"');
    expect(confirmCard).not.toContain("\x1b");

    const draftPrompt = buildWorkflowDraftPrompt({
      mode: "create",
      requestText: "Add tests and review",
      mountedSkills: ["tdd"],
      mountedAgents: [],
    });
    expect(draftPrompt).toMatch(/0.?1/);
    expect(draftPrompt).toContain("goal: string");

    // Quote-aware block extraction ignores 'request {' inside strings or 'node request {'
    const quotedBlockSource = [
      'workflow "quoted-block" {',
      '  node request { goal = "Inspect request { body }" }',
      '  request {',
      '    required = ["target"]',
      '    types { target: string }',
      '  }',
      '}',
    ].join("\n");
    expect(extractRequestParamHintsFromSource(quotedBlockSource)).toEqual([
      { key: "target", typeLabel: "string", required: true, hasDefault: false },
    ]);
  });

  it("rejects out-of-range unsafe integers and malformed list params in TWL param coercion", () => {
    const maxSafe = coerceTwlRequestParams({ n: String(Number.MAX_SAFE_INTEGER), neg: "-42" }, { types: { n: "int", neg: "int" } });
    expect(maxSafe.ok).toBe(true);
    if (maxSafe.ok) expect(maxSafe.params).toEqual({ n: Number.MAX_SAFE_INTEGER, neg: -42 });

    const overflowStr = coerceTwlRequestParams({ n: "99999999999999999999999" }, { types: { n: "int" } });
    expect(overflowStr.ok).toBe(false);
    if (!overflowStr.ok) expect(overflowStr.error).toMatch(/safe integer/i);

    const overflowNum = coerceTwlRequestParams({ n: Number.MAX_SAFE_INTEGER + 1 }, { types: { n: "int" } });
    expect(overflowNum.ok).toBe(false);
    if (!overflowNum.ok) expect(overflowNum.error).toMatch(/safe int/i);

    const badJsonList = coerceTwlRequestParams({ xs: "[broken" }, { types: { xs: "list" } });
    expect(badJsonList.ok).toBe(false);
    const badObjItem = coerceTwlRequestParams({ xs: [{ nested: 1 }] }, { types: { xs: "list" } });
    expect(badObjItem.ok).toBe(false);
  });
});
