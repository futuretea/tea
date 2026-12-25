import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GuardrailsConfig, ProtectedPathRule } from "../config-schema.js";
import { resolveBundledToolBinary } from "../config/bundled-tools.js";
import { writeFileExclusive } from "../fs-atomic.js";
import { scrubSubprocessEnv } from "../guard/subprocess-env.js";
import { scanHighConfidenceSecrets } from "../guard/secret-redact.js";
import { canonicalizePathBestEffort, findProtectedPathHitForFile } from "../protected-paths.js";

export const MAX_TWL_SOURCE_BYTES = 256 * 1024;
const DEFAULT_CLI_TIMEOUT_MS = 15_000;

export interface CompiledTwlRequestSpec {
  readonly required?: readonly string[];
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly types?: Readonly<Record<string, unknown>>;
}

export interface CompiledTwlNodeSpec {
  readonly execution?: string;
  readonly skill?: string;
  readonly goal?: string;
  readonly outputs?: readonly string[];
  readonly write_scope?: readonly string[];
  readonly write_scope_from_request?: boolean;
  readonly read_scope?: readonly string[];
  readonly read_scope_from?: string;
  readonly readonly?: boolean;
  readonly distinct_from?: readonly string[];
  readonly max_visits?: number;
  readonly facts?: Readonly<Record<string, string>>;
  readonly edges?: ReadonlyArray<{ readonly on?: string; readonly target?: unknown; readonly cost?: number }>;
}

export interface CompiledTwlWorkflow {
  readonly schema_version?: string;
  readonly id: string;
  readonly runs_dir: string;
  readonly budget?: number;
  readonly entry: readonly string[];
  readonly request?: CompiledTwlRequestSpec;
  readonly nodes: Readonly<Record<string, CompiledTwlNodeSpec>>;
  readonly fanouts?: Readonly<Record<string, Record<string, unknown>>>;
}

export interface TwlCliResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly data?: Record<string, unknown>;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function resolveTwlCommand(env: NodeJS.ProcessEnv): { command: string; prefixArgs: string[] } {
  const resolved = resolveBundledToolBinary("tea-workflow", env);
  if (resolved) return { command: resolved.command, prefixArgs: resolved.prefixArgs };
  return { command: "tea-workflow", prefixArgs: [] };
}

function parseCliOutput(exitCode: number, stdout: string, stderr: string, spawnErr?: string): TwlCliResult {
  const tryJson = (raw: string): Record<string, unknown> | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const stdoutData = tryJson(stdout);
  const stderrData = tryJson(stderr);
  const errorText =
    spawnErr ??
    (typeof stderrData?.error === "string" ? stderrData.error : undefined) ??
    (typeof stdoutData?.error === "string" ? stdoutData.error : undefined) ??
    (exitCode !== 0 ? (stderr.trim() || stdout.trim() || `tea-workflow exited with code ${exitCode}`) : undefined);
  return {
    ok: exitCode === 0 && !spawnErr,
    exitCode,
    data: stdoutData ?? stderrData,
    stdout,
    stderr,
    error: errorText,
  };
}

export function runTwlCommandSync(
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): TwlCliResult {
  const env = options.env ?? process.env;
  const { command, prefixArgs } = resolveTwlCommand(env);
  const res = spawnSync(command, [...prefixArgs, ...args], {
    cwd: options.cwd,
    env: scrubSubprocessEnv(env),
    encoding: "utf8",
    shell: false,
    timeout: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
  });
  const spawnErr = res.error ? res.error.message : undefined;
  return parseCliOutput(res.status ?? 1, res.stdout ?? "", res.stderr ?? "", spawnErr);
}

export async function runTwlCommandAsync(
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
): Promise<TwlCliResult> {
  const env = options.env ?? process.env;
  const { command, prefixArgs } = resolveTwlCommand(env);
  return await new Promise<TwlCliResult>((resolvePromise) => {
    execFile(
      command,
      [...prefixArgs, ...args],
      {
        cwd: options.cwd,
        env: scrubSubprocessEnv(env),
        encoding: "utf8",
        timeout: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        signal: options.signal,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise(parseCliOutput(0, stdout ?? "", stderr ?? ""));
          return;
        }
        const errCode = (err as { code?: unknown }).code;
        const exitCode = typeof errCode === "number" ? errCode : 1;
        const spawnErr = typeof errCode === "string" ? err.message : undefined;
        resolvePromise(parseCliOutput(exitCode, stdout ?? "", stderr ?? "", spawnErr));
      },
    );
  });
}

function parseCompiledIr(res: TwlCliResult): { ok: true; ir: CompiledTwlWorkflow } | { ok: false; error: string } {
  if (!res.ok) return { ok: false, error: res.error ?? "TWL compilation failed." };
  if (!res.data || typeof res.data.id !== "string" || !isRecord(res.data.nodes)) {
    return { ok: false, error: "Unexpected compile-def output from tea-workflow." };
  }
  return { ok: true, ir: res.data as unknown as CompiledTwlWorkflow };
}

export function compileTwlFileSync(
  filePath: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; ir: CompiledTwlWorkflow } | { ok: false; error: string } {
  const res = runTwlCommandSync(["compile-def", `--repo-root=${repoRoot}`, "--", filePath], { cwd: repoRoot, env });
  return parseCompiledIr(res);
}

export async function compileTwlFileAsync(
  filePath: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ ok: true; ir: CompiledTwlWorkflow } | { ok: false; error: string }> {
  const res = await runTwlCommandAsync(["compile-def", `--repo-root=${repoRoot}`, "--", filePath], {
    cwd: repoRoot,
    env,
    signal,
  });
  return parseCompiledIr(res);
}

function createTempTwlFile(name: string, content: string): { dir: string; filePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "tea-twl-"));
  const safeLeaf = name.replace(/[^a-zA-Z0-9._-]/g, "_") || "draft";
  const filePath = join(dir, safeLeaf.endsWith(".twl") ? safeLeaf : `${safeLeaf}.twl`);
  try {
    writeFileExclusive(filePath, content, 0o600);
    return { dir, filePath };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export function withTempTwlFile<T>(name: string, content: string, fn: (tempFilePath: string) => T): T {
  const { dir, filePath } = createTempTwlFile(name, content);
  try {
    return fn(filePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function withTempTwlFileAsync<T>(
  name: string,
  content: string,
  fn: (tempFilePath: string) => Promise<T>,
): Promise<T> {
  const { dir, filePath } = createTempTwlFile(name, content);
  try {
    return await fn(filePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function validateTwlTextSync(
  twlContent: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; ir: CompiledTwlWorkflow } | { ok: false; error: string } {
  if (Buffer.byteLength(twlContent, "utf8") > MAX_TWL_SOURCE_BYTES) {
    return { ok: false, error: `TWL content exceeds ${MAX_TWL_SOURCE_BYTES} byte limit.` };
  }
  return withTempTwlFile("draft.twl", twlContent, (tmpPath) => compileTwlFileSync(tmpPath, repoRoot, env));
}

export async function validateTwlTextAsync(
  twlContent: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ ok: true; ir: CompiledTwlWorkflow } | { ok: false; error: string }> {
  if (Buffer.byteLength(twlContent, "utf8") > MAX_TWL_SOURCE_BYTES) {
    return { ok: false, error: `TWL content exceeds ${MAX_TWL_SOURCE_BYTES} byte limit.` };
  }
  return await withTempTwlFileAsync("draft.twl", twlContent, (tmpPath) =>
    compileTwlFileAsync(tmpPath, repoRoot, env, signal),
  );
}

export async function renderTwlMermaidAsync(
  filePath: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<string | null> {
  const res = await runTwlCommandAsync(["graph", `--repo-root=${repoRoot}`, "--format=mermaid", "--", filePath], {
    cwd: repoRoot,
    env,
    signal,
  });
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

export async function validateAndRenderTwlDraftAsync(
  twlContent: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ ok: true; ir: CompiledTwlWorkflow; mermaid: string | null } | { ok: false; error: string }> {
  if (Buffer.byteLength(twlContent, "utf8") > MAX_TWL_SOURCE_BYTES) {
    return { ok: false, error: `TWL content exceeds ${MAX_TWL_SOURCE_BYTES} byte limit.` };
  }
  return await withTempTwlFileAsync("draft.twl", twlContent, async (tmpPath) => {
    const [compiled, mermaid] = await Promise.all([
      compileTwlFileAsync(tmpPath, repoRoot, env, signal),
      renderTwlMermaidAsync(tmpPath, repoRoot, env, signal),
    ]);
    if (!compiled.ok) return compiled;
    return { ok: true, ir: compiled.ir, mermaid };
  });
}

export function generateSafeRunId(prefix = "run"): string {
  const cleanPrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "run";
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `${cleanPrefix}-${stamp}-${randomUUID().slice(0, 6)}`;
}

function verifyExistingDirChainNoSymlink(
  baseDir: string,
  segments: readonly string[],
): { ok: true } | { ok: false; error: string } {
  let cur = baseDir;
  for (const part of segments) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, error: `Refusing workflow runs_dir through symlink or non-directory: ${cur}` };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
      return { ok: false, error: `Unable to inspect workflow runs_dir ancestor: ${cur}` };
    }
  }
  return { ok: true };
}

function parseSafeRelativeRunsDirSegments(runsDir: string): string[] | null {
  const trimmed = runsDir.trim();
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === "." || isAbsolute(trimmed) || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.toLowerCase() === ".git")) return null;
  return segments;
}

export function validateRunsDirSafety(
  runsDir: string,
  repoRoot: string,
  protectedPaths: readonly ProtectedPathRule[] = [],
): { ok: true } | { ok: false; error: string } {
  const segments = parseSafeRelativeRunsDirSegments(runsDir);
  if (!segments) {
    return { ok: false, error: `Unsafe workflow runs_dir "${runsDir}". Must be a repository-relative path outside .git.` };
  }

  const realRoot = canonicalizePathBestEffort(resolve(repoRoot));
  const chainCheck = verifyExistingDirChainNoSymlink(realRoot, segments);
  if (!chainCheck.ok) return chainCheck;

  const targetDir = join(realRoot, ...segments);
  const canonicalTarget = canonicalizePathBestEffort(targetDir);
  const canonicalRel = relative(realRoot, canonicalTarget).replace(/\\/g, "/");
  if (!canonicalRel || canonicalRel.startsWith("..") || isAbsolute(canonicalRel) || canonicalRel.split("/").some((seg) => seg.toLowerCase() === ".git")) {
    return { ok: false, error: `Unsafe workflow runs_dir "${runsDir}": resolves outside repository or into .git.` };
  }

  const sampleRunPath = join(targetDir, "wf", "run", "run.json");
  const hit =
    findProtectedPathHitForFile(targetDir, protectedPaths, realRoot) ??
    findProtectedPathHitForFile(sampleRunPath, protectedPaths, realRoot);
  if (hit) {
    return { ok: false, error: `Workflow runs_dir "${runsDir}" overlaps protectedPath "${hit.glob}".` };
  }
  return { ok: true };
}

type ParamCoercer = (key: string, raw: unknown) => { ok: true; value: unknown } | { ok: false; error: string };

function coerceListParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        out.push(item);
      } else if (typeof item === "number" && Number.isFinite(item)) {
        out.push(String(item));
      } else if (typeof item === "boolean") {
        out.push(String(item));
      } else {
        return { ok: false, error: `Parameter "${key}" array elements must be strings, numbers, or booleans.` };
      }
    }
    return { ok: true, value: out };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `Parameter "${key}" expects list, got ${typeof raw}.` };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return coerceListParam(key, parsed);
    } catch {
      return { ok: false, error: `Parameter "${key}" contains invalid JSON array.` };
    }
  }
  return { ok: true, value: trimmed ? trimmed.split(",").map((s) => s.trim()).filter(Boolean) : [] };
}

function coerceBoolParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "true" || trimmed === "1") return { ok: true, value: true };
    if (trimmed === "false" || trimmed === "0") return { ok: true, value: false };
    return { ok: false, error: `Parameter "${key}" expects bool (true/false), got "${raw}".` };
  }
  return { ok: false, error: `Parameter "${key}" expects bool (true/false), got ${typeof raw}.` };
}

function coerceIntParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "number") {
    return Number.isInteger(raw)
      ? { ok: true, value: raw }
      : { ok: false, error: `Parameter "${key}" expects int, got ${String(raw)}.` };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return /^-?\d+$/.test(trimmed)
      ? { ok: true, value: Number.parseInt(trimmed, 10) }
      : { ok: false, error: `Parameter "${key}" expects int, got "${raw}".` };
  }
  return { ok: false, error: `Parameter "${key}" expects int, got ${typeof raw}.` };
}

function coerceFloatParam(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "number") {
    return Number.isFinite(raw)
      ? { ok: true, value: raw }
      : { ok: false, error: `Parameter "${key}" expects float, got ${String(raw)}.` };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const num = Number(trimmed);
    return trimmed && Number.isFinite(num)
      ? { ok: true, value: num }
      : { ok: false, error: `Parameter "${key}" expects float, got "${raw}".` };
  }
  return { ok: false, error: `Parameter "${key}" expects float, got ${typeof raw}.` };
}

const PARAM_COERCERS: Readonly<Record<string, ParamCoercer>> = {
  bool: coerceBoolParam,
  int: coerceIntParam,
  float: coerceFloatParam,
  list: coerceListParam,
  "list<path>": coerceListParam,
};

export function extractTwlEnumValues(rawType: unknown): string[] | undefined {
  if (isRecord(rawType) && rawType.kind === "enum" && Array.isArray(rawType.values)) {
    const values = rawType.values.map((v) => String(v));
    return values.length > 0 ? values : undefined;
  }
  if (typeof rawType === "string") {
    const match = /^enum\((.+)\)$/.exec(rawType.trim());
    if (match && match[1]) {
      const values = match[1].split("|").map((s) => s.trim()).filter(Boolean);
      return values.length > 0 ? values : undefined;
    }
  }
  return undefined;
}

export function formatTwlTypeSpec(raw: unknown): string {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (!isRecord(raw) || typeof raw.kind !== "string") return "string";
  if (raw.kind === "list_path") return "list<path>";
  if (raw.kind === "list") {
    const item = raw.item ?? raw.element;
    return item ? `list<${formatTwlTypeSpec(item)}>` : "list";
  }
  if (raw.kind === "enum" && Array.isArray(raw.values)) {
    return `enum(${raw.values.map((v) => String(v)).join("|")})`;
  }
  return raw.kind;
}

export function coerceSingleTwlParam(
  key: string,
  raw: unknown,
  rawType: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: false, error: `Parameter "${key}" must not be null or undefined.` };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ok: false, error: `Parameter "${key}" cannot be an object.` };
  }
  const enumValues = extractTwlEnumValues(rawType);
  if (enumValues) {
    if (typeof raw !== "string") {
      return { ok: false, error: `Parameter "${key}" expects one of (${enumValues.join("|")}), got ${typeof raw}.` };
    }
    const trimmed = raw.trim();
    return enumValues.includes(trimmed)
      ? { ok: true, value: trimmed }
      : { ok: false, error: `Parameter "${key}" expects one of (${enumValues.join("|")}), got "${raw}".` };
  }
  const typeName = formatTwlTypeSpec(rawType);
  const coercer = PARAM_COERCERS[typeName] ?? (typeName.startsWith("list<") ? PARAM_COERCERS.list : undefined);
  if (coercer) return coercer(key, raw);
  if (typeof raw === "string") return { ok: true, value: raw };
  return {
    ok: false,
    error: `Parameter "${key}" expects ${typeName}, got ${Array.isArray(raw) ? "array" : typeof raw}.`,
  };
}

export function coerceTwlRequestParams(
  rawParams: Readonly<Record<string, unknown>>,
  requestSpec?: CompiledTwlRequestSpec,
): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  const types = requestSpec?.types ?? {};
  const defaults = requestSpec?.defaults ?? {};
  const out: Record<string, unknown> = { ...defaults };

  for (const [key, rawVal] of Object.entries(rawParams)) {
    const coerced = coerceSingleTwlParam(key, rawVal, types[key]);
    if (!coerced.ok) return coerced;
    out[key] = coerced.value;
  }

  const missing = (requestSpec?.required ?? []).filter((reqKey) => out[reqKey] === undefined || out[reqKey] === "");
  if (missing.length > 0) {
    return { ok: false, error: `Missing required workflow request parameter(s): ${missing.join(", ")}` };
  }
  return { ok: true, params: out };
}

function findRelativeToRealRoot(resolvedRoot: string, realRoot: string, resolvedTarget: string): string | null {
  for (const base of [resolvedRoot, realRoot]) {
    const rel = relative(base, resolvedTarget);
    if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  // Handle canonical repoRoot (e.g. /private/var/...) paired with non-canonical targetDir (/var/...)
  // without following symlinks inside the repository itself.
  let anc = resolvedTarget;
  while (true) {
    if (canonicalizePathBestEffort(anc) === realRoot) {
      return relative(anc, resolvedTarget);
    }
    const parent = dirname(anc);
    if (parent === anc) return null;
    anc = parent;
  }
}

function resolveVerifiedRunDirNoSymlink(repoRoot: string, targetDir: string): { realRoot: string; verifiedDir: string } | null {
  const resolvedRoot = resolve(repoRoot);
  const realRoot = canonicalizePathBestEffort(resolvedRoot);
  const resolvedTarget = resolve(targetDir);
  const effectiveRel = findRelativeToRealRoot(resolvedRoot, realRoot, resolvedTarget);
  if (effectiveRel === null) return null;
  let cur = realRoot;
  for (const part of effectiveRel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return { realRoot, verifiedDir: cur };
}

export function resolveVerifiedWorkflowRepoRoot(
  candidateRepoRoot: string | undefined,
  runPath: string,
  fallbackCwd: string,
): string {
  const trimmed = candidateRepoRoot?.trim();
  if (!trimmed || !isAbsolute(trimmed)) return fallbackCwd;
  const resolved = resolve(trimmed);
  const realRoot = canonicalizePathBestEffort(resolved);
  if (dirname(realRoot) === realRoot) return fallbackCwd;
  if (!resolveVerifiedRunDirNoSymlink(realRoot, dirname(runPath))) return fallbackCwd;
  return realRoot;
}

export function writeRunEvidenceNoteNoSymlink(args: {
  repoRoot: string;
  runDir: string;
  prefix: string;
  content: string;
  guardrails?: GuardrailsConfig;
}): { ok: true; absPath: string; relPath: string; cleanup: () => void } | { ok: false; error: string } {
  const verified = resolveVerifiedRunDirNoSymlink(args.repoRoot, args.runDir);
  if (!verified) {
    return { ok: false, error: `Refusing to write evidence note outside repository or through symlink: ${args.runDir}` };
  }
  const { realRoot, verifiedDir } = verified;
  if (args.guardrails?.secretDrop && scanHighConfidenceSecrets(args.content).length > 0) {
    return { ok: false, error: "[guard-secret-drop] Blocked writing high-confidence secret into workflow evidence note." };
  }
  const safePrefix = args.prefix.replace(/[^a-z0-9_-]/gi, "-") || "note";
  const fileName = `${safePrefix}-${Date.now()}-${randomUUID().slice(0, 6)}.md`;
  const absPath = join(verifiedDir, fileName);
  const protectedHit = findProtectedPathHitForFile(absPath, args.guardrails?.protectedPaths ?? [], realRoot);
  if (protectedHit) {
    return { ok: false, error: `[guard-protected-paths] Evidence note overlaps protected path "${protectedHit.glob}".` };
  }
  try {
    writeFileExclusive(absPath, `${args.content.trim()}\n`, 0o600);
  } catch (err) {
    return { ok: false, error: `Failed to create evidence note: ${err instanceof Error ? err.message : String(err)}` };
  }
  const relPath = relative(realRoot, absPath).replace(/\\/g, "/");
  return {
    ok: true,
    absPath,
    relPath,
    cleanup: () => {
      try {
        unlinkSync(absPath);
      } catch (err) {
        void err;
      }
    },
  };
}
