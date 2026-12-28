#!/usr/bin/env node
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TEA_GUARD_PACK_FILES } from "./tea-guard-pack.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PACK_SPECS = [
  { name: "tea-stack", flag: "--tea-stack", defaultDir: resolve(REPO_ROOT, "..", "tea-stack"), includeRulesAgents: true },
  { name: "tea-mcp", flag: "--tea-mcp", defaultDir: resolve(REPO_ROOT, "..", "tea-mcp"), includeRulesAgents: false },
  { name: "tea-guard", flag: "--tea-guard", defaultDir: resolve(REPO_ROOT, "..", "tea-guard"), includeRulesAgents: false },
  { name: "tea-memory", flag: "--tea-memory", defaultDir: resolve(REPO_ROOT, "..", "tea-memory"), includeRulesAgents: false },
  { name: "tea-workflow", flag: "--tea-workflow", defaultDir: resolve(REPO_ROOT, "..", "tea-workflow"), includeRulesAgents: false },
  { name: "tea-lens", flag: "--tea-lens", defaultDir: resolve(REPO_ROOT, "..", "tea-lens"), includeRulesAgents: false },
];

function parseArgs(argv) {
  const dirs = new Map(PACK_SPECS.map((s) => [s.name, s.defaultDir]));
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node scripts/sync-bundled-packs.mjs [--tea-stack <dir>] [--tea-mcp <dir>] [--tea-guard <dir>] [--tea-memory <dir>] [--tea-workflow <dir>] [--tea-lens <dir>] [--check]\n",
      );
      process.exit(0);
    } else {
      const spec = PACK_SPECS.find((s) => s.flag === arg);
      if (spec && argv[i + 1]) {
        dirs.set(spec.name, resolve(argv[i + 1]));
        i += 1;
      } else {
        process.stderr.write(`[sync-bundled-packs] Unknown argument: ${arg}\n`);
        process.exit(2);
      }
    }
  }
  return { dirs, check };
}

function isRegularFileNoSymlink(filePath) {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function collectGuardFiles(sourceRoot) {
  for (const rel of TEA_GUARD_PACK_FILES) {
    const file = join(sourceRoot, rel);
    if (!isRegularFileNoSymlink(file) || realpathSync(file) !== join(realpathSync(sourceRoot), rel)) {
      process.stderr.write(`[sync-bundled-packs] Missing or symlinked tea-guard file: ${rel}\n`);
      process.exit(1);
    }
  }
  return [...TEA_GUARD_PACK_FILES].sort();
}

function collectPackFiles(sourceRoot, includeRulesAgents) {
  const relFiles = [];
  if (isRegularFileNoSymlink(join(sourceRoot, "LICENSE"))) {
    relFiles.push("LICENSE");
  }

  if (includeRulesAgents) {
    for (const dir of ["rules", "agents"]) {
      const fullDir = join(sourceRoot, dir);
      if (!existsSync(fullDir) || !lstatSync(fullDir).isDirectory()) continue;
      const entries = readdirSync(fullDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && e.name.endsWith(".md") && e.isFile())
        .map((e) => `${dir}/${e.name}`)
        .sort();
      relFiles.push(...entries);
    }
  }

  const skillsDir = join(sourceRoot, "skills");
  if (existsSync(skillsDir) && lstatSync(skillsDir).isDirectory()) {
    const dirs = readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.isDirectory())
      .map((e) => e.name)
      .sort();
    for (const skillName of dirs) {
      if (isRegularFileNoSymlink(join(skillsDir, skillName, "SKILL.md"))) {
        relFiles.push(`skills/${skillName}/SKILL.md`);
      }
    }
  }

  return relFiles.sort();
}

function listExistingTargetFiles(rootDir, prefix = "") {
  if (!existsSync(rootDir)) return [];
  const out = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(rootDir, entry.name);
    if (entry.isSymbolicLink()) out.push(`symlink:${rel}`);
    else if (entry.isDirectory()) out.push(...listExistingTargetFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

function syncOnePack(spec, fromDir, check) {
  const targetDir = join(REPO_ROOT, "packs", spec.name);
  if (!existsSync(fromDir) || !statSync(fromDir).isDirectory()) {
    process.stderr.write(`[sync-bundled-packs] Source directory not found for ${spec.name}: ${fromDir}\n`);
    process.exit(1);
  }
  const expectedFiles = spec.name === "tea-guard" ? collectGuardFiles(fromDir) : collectPackFiles(fromDir, spec.includeRulesAgents);
  if (expectedFiles.length === 0) {
    process.stderr.write(`[sync-bundled-packs] No pack files found for ${spec.name} in ${fromDir}\n`);
    process.exit(1);
  }

  if (check) {
    const actualFiles = listExistingTargetFiles(targetDir);
    const sameList = actualFiles.length === expectedFiles.length && actualFiles.every((f, idx) => f === expectedFiles[idx]);
    const diffs = sameList ? [] : ["file list mismatch"];
    for (const rel of expectedFiles) {
      const targetFile = join(targetDir, rel);
      if (!isRegularFileNoSymlink(targetFile) || !readFileSync(join(fromDir, rel)).equals(readFileSync(targetFile))) {
        diffs.push(rel);
      }
    }
    if (diffs.length > 0) {
      process.stderr.write(`[sync-bundled-packs] ${spec.name} out of sync with ${fromDir}: ${diffs.join(", ")}\n`);
      process.exit(1);
    }
    process.stdout.write(`[sync-bundled-packs] ${spec.name}: in sync (${expectedFiles.length} files).\n`);
    return;
  }

  if (existsSync(targetDir) && pathsOverlap(realpathSync(fromDir), realpathSync(targetDir))) {
    process.stderr.write(`[sync-bundled-packs] Refusing destructive self-sync for ${spec.name}.\n`);
    process.exit(1);
  }
  rmSync(targetDir, { recursive: true, force: true });
  for (const rel of expectedFiles) {
    const dest = join(targetDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(fromDir, rel), dest);
  }
  process.stdout.write(`[sync-bundled-packs] ${spec.name}: synced ${expectedFiles.length} files.\n`);
}

const { dirs, check } = parseArgs(process.argv.slice(2));
for (const spec of PACK_SPECS) {
  syncOnePack(spec, dirs.get(spec.name), check);
}
