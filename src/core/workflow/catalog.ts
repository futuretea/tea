import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { GuardrailsConfig } from "../config-schema.js";
import { scanHighConfidenceSecrets } from "../guardrails.js";
import { findProtectedPathHitForFile } from "../protected-paths.js";
import { sanitizeCardText } from "../tui/tool-codeblock-render.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./builtin-templates.js";
import { MAX_TWL_SOURCE_BYTES, validateTwlTextSync } from "./twl-cli.js";

const MAX_WORKFLOWS_PER_DIR = 50;
const SAFE_WORKFLOW_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type WorkflowSource = "project" | "user" | "pack" | "builtin";

export interface DiscoveredWorkflow {
  readonly name: string;
  readonly source: WorkflowSource;
  readonly filePath?: string;
  readonly sourceText?: string;
  readonly description: string;
  readonly readOnly: boolean;
}

export function isValidWorkflowName(name: string): boolean {
  return SAFE_WORKFLOW_NAME_RE.test(name) && !name.includes("..");
}

function isRealDirNoSymlink(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function readRegularTwlNoFollow(filePath: string): string | null {
  let fd: number | undefined;
  try {
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    fd = openSync(filePath, constants.O_RDONLY | noFollow | nonBlock);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_TWL_SOURCE_BYTES) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (err) {
        void err;
      }
    }
  }
}

function sanitizeSummaryLine(text: string): string {
  return sanitizeCardText(text).replace(/\n+/g, " ").trim();
}

function extractWorkflowSummaryLine(sourceText: string): string {
  const goalMatch = /goal\s*=\s*"([^"]{1,100})"/m.exec(sourceText);
  if (goalMatch?.[1]) {
    const cleaned = sanitizeSummaryLine(goalMatch[1]);
    if (cleaned) return cleaned;
  }
  const wfMatch = /workflow\s+"([^"]+)"/m.exec(sourceText);
  if (wfMatch?.[1]) {
    const cleaned = sanitizeSummaryLine(wfMatch[1]);
    if (cleaned) return `TWL workflow "${cleaned}"`;
  }
  return "TWL workflow definition";
}

function scanWorkflowDir(
  dirPath: string,
  source: Exclude<WorkflowSource, "builtin">,
  seenNames: Set<string>,
  out: DiscoveredWorkflow[],
): void {
  if (!isRealDirNoSymlink(dirPath)) return;
  let entries: string[];
  try {
    entries = readdirSync(dirPath).filter((f) => f.endsWith(".twl") && !f.startsWith(".")).sort();
  } catch {
    return;
  }
  let count = 0;
  for (const fileName of entries) {
    if (count >= MAX_WORKFLOWS_PER_DIR) break;
    const name = basename(fileName, ".twl");
    if (!isValidWorkflowName(name) || seenNames.has(name)) continue;
    const fullPath = join(dirPath, fileName);
    const text = readRegularTwlNoFollow(fullPath);
    if (text === null) continue;
    count += 1;
    seenNames.add(name);
    out.push({
      name,
      source,
      filePath: fullPath,
      description: extractWorkflowSummaryLine(text),
      readOnly: source === "pack",
    });
  }
}

export function discoverWorkflowCatalog(args: {
  cwd: string;
  teaHome: string;
  packWorkflowDirs?: readonly string[];
}): DiscoveredWorkflow[] {
  const seen = new Set<string>();
  const out: DiscoveredWorkflow[] = [];
  const root = resolve(args.cwd);
  const projectDotTea = join(root, ".tea");
  if (isRealDirNoSymlink(projectDotTea)) {
    scanWorkflowDir(join(projectDotTea, "workflows"), "project", seen, out);
  }
  const resolvedTeaHome = resolve(args.teaHome);
  if (isRealDirNoSymlink(resolvedTeaHome)) {
    scanWorkflowDir(join(resolvedTeaHome, "workflows"), "user", seen, out);
  }
  for (const packDir of args.packWorkflowDirs ?? []) {
    scanWorkflowDir(resolve(packDir), "pack", seen, out);
  }
  for (const tpl of BUILTIN_WORKFLOW_TEMPLATES) {
    if (seen.has(tpl.name)) continue;
    seen.add(tpl.name);
    out.push({
      name: tpl.name,
      source: "builtin",
      sourceText: tpl.sourceText,
      description: tpl.description,
      readOnly: true,
    });
  }
  return out;
}

export function resolveWorkflowByName(
  name: string,
  args: { cwd: string; teaHome: string; packWorkflowDirs?: readonly string[] },
): DiscoveredWorkflow | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  return discoverWorkflowCatalog(args).find((entry) => entry.name === trimmed);
}

export function readWorkflowSourceText(entry: DiscoveredWorkflow): string | null {
  if (entry.sourceText !== undefined) return entry.sourceText;
  if (!entry.filePath) return null;
  return readRegularTwlNoFollow(entry.filePath);
}

export function resolveWorkflowSavePath(args: {
  name: string;
  scope: "project" | "user";
  cwd: string;
  teaHome: string;
}): string {
  const dir = args.scope === "project" ? join(resolve(args.cwd), ".tea", "workflows") : join(resolve(args.teaHome), "workflows");
  return join(dir, `${args.name}.twl`);
}

function inspectPathNoFollow(filePath: string): { kind: "missing" } | { kind: "ok"; isDir: boolean; isFile: boolean; isSymlink: boolean } | { kind: "error" } {
  try {
    const st = lstatSync(filePath);
    return { kind: "ok", isDir: st.isDirectory(), isFile: st.isFile(), isSymlink: st.isSymbolicLink() };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "error" };
  }
}

function verifySafeTargetChain(
  parentDirs: readonly string[],
  targetPath: string,
): { ok: true; targetExists: boolean } | { ok: false; error: string } {
  for (const dir of parentDirs) {
    const info = inspectPathNoFollow(dir);
    if (info.kind === "missing") continue;
    if (info.kind === "error") return { ok: false, error: `Unable to inspect target directory: ${dir}` };
    if (info.isSymlink || !info.isDir) {
      return { ok: false, error: `Refusing to write through non-directory or symlink path: ${dir}` };
    }
  }
  const targetInfo = inspectPathNoFollow(targetPath);
  if (targetInfo.kind === "missing") return { ok: true, targetExists: false };
  if (targetInfo.kind === "error") return { ok: false, error: `Unable to inspect existing target file: ${targetPath}` };
  if (targetInfo.isSymlink || !targetInfo.isFile) {
    return { ok: false, error: `Refusing to overwrite symlink or non-regular file: ${targetPath}` };
  }
  return { ok: true, targetExists: true };
}

function checkSaveGuardrails(args: {
  scope: "project" | "user";
  targetPath: string;
  twlContent: string;
  cwd: string;
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
}): { ok: true } | { ok: false; error: string } {
  if (args.scope === "project" && (args.readonlyModeEnabled || args.guardrails?.readonly)) {
    return { ok: false, error: "[guard-readonly] Blocked saving project workflow while read-only mode is enabled." };
  }
  const hit = findProtectedPathHitForFile(args.targetPath, args.guardrails?.protectedPaths ?? [], args.cwd);
  if (hit) {
    return { ok: false, error: `[guard-protected-paths] Blocked saving workflow to protected path "${hit.glob}".` };
  }
  if (args.guardrails?.secretDrop && scanHighConfidenceSecrets(args.twlContent).length > 0) {
    return { ok: false, error: "[guard-secret-drop] Blocked saving workflow containing high-confidence secret patterns." };
  }
  return { ok: true };
}

export function preflightWorkflowSave(args: {
  name: string;
  twlContent: string;
  scope: "project" | "user";
  cwd: string;
  teaHome: string;
  overwrite?: boolean;
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
}): { ok: true; targetPath: string } | { ok: false; error: string } {
  if (!isValidWorkflowName(args.name)) {
    return { ok: false, error: `Invalid workflow name "${args.name}". Use lowercase [a-z0-9._-] without "..".` };
  }
  if (Buffer.byteLength(args.twlContent, "utf8") > MAX_TWL_SOURCE_BYTES) {
    return { ok: false, error: `Workflow definition exceeds ${MAX_TWL_SOURCE_BYTES} byte limit.` };
  }
  const targetPath = resolveWorkflowSavePath(args);
  const guardCheck = checkSaveGuardrails({
    scope: args.scope,
    targetPath,
    twlContent: args.twlContent,
    cwd: args.cwd,
    guardrails: args.guardrails,
    readonlyModeEnabled: args.readonlyModeEnabled,
  });
  if (!guardCheck.ok) return guardCheck;

  const parentDirs =
    args.scope === "project"
      ? [join(resolve(args.cwd), ".tea"), join(resolve(args.cwd), ".tea", "workflows")]
      : [resolve(args.teaHome), join(resolve(args.teaHome), "workflows")];
  const chainCheck = verifySafeTargetChain(parentDirs, targetPath);
  if (!chainCheck.ok) return chainCheck;
  if (chainCheck.targetExists && !args.overwrite) {
    return { ok: false, error: `Workflow already exists at ${targetPath}. Pass overwrite=true to replace it.` };
  }
  return { ok: true, targetPath };
}

export function saveWorkflowDefinition(args: {
  name: string;
  twlContent: string;
  scope: "project" | "user";
  cwd: string;
  teaHome: string;
  overwrite?: boolean;
  guardrails?: GuardrailsConfig;
  readonlyModeEnabled?: boolean;
  env?: NodeJS.ProcessEnv;
  skipValidation?: boolean;
}): { ok: true; filePath: string } | { ok: false; error: string } {
  const preflight = preflightWorkflowSave(args);
  if (!preflight.ok) return preflight;
  const { targetPath } = preflight;

  if (!args.skipValidation) {
    const validated = validateTwlTextSync(args.twlContent, args.cwd, args.env);
    if (!validated.ok) return { ok: false, error: `Workflow failed TWL validation:\n${validated.error}` };
  }

  const targetDir = dirname(targetPath);
  const dirMode = args.scope === "user" ? 0o700 : 0o755;
  const fileMode = args.scope === "user" ? 0o600 : 0o644;
  mkdirSync(targetDir, { recursive: true, mode: dirMode });

  const tmpPath = join(targetDir, `.${args.name}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(tmpPath, args.twlContent.endsWith("\n") ? args.twlContent : `${args.twlContent}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: fileMode,
    });
    chmodSync(tmpPath, fileMode);
    renameSync(tmpPath, targetPath);
    return { ok: true, filePath: targetPath };
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch (cleanupErr) {
      void cleanupErr;
    }
    return { ok: false, error: `Failed to save workflow: ${err instanceof Error ? err.message : String(err)}` };
  }
}
