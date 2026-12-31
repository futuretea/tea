import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname } from "node:path";
import { resolveBinaryPath as resolveTeaMemoryBinaryPath } from "@futuretea/tea-memory";
import type { BundledExtensionsConfig } from "../config-schema.js";

const requireFromHere = createRequire(import.meta.url);

export type BundledToolName = "tea-mcp" | "tea-guard" | "tea-memory" | "tea-workflow" | "tea-lens";

export interface ResolvedBundledTool {
  readonly tool: BundledToolName;
  readonly command: string;
  readonly prefixArgs: string[];
  readonly source: "env" | "bundled-native";
  readonly binDir?: string;
}

interface BundledToolSpec {
  readonly pkgName: string;
  readonly envVar: string;
  readonly configKey: keyof Pick<BundledExtensionsConfig, "teaMcp" | "teaGuard" | "teaMemory" | "teaWorkflow" | "teaLens">;
  readonly platforms: Record<string, { pkg: string; bin: string }>;
}

function buildToolSpec(
  tool: BundledToolName,
  envVar: string,
  configKey: BundledToolSpec["configKey"],
): BundledToolSpec {
  const pkgName = `@futuretea/${tool}`;
  const unixBin = `bin/${tool}`;
  return {
    pkgName,
    envVar,
    configKey,
    platforms: {
      "darwin:arm64": { pkg: `${pkgName}-darwin-arm64`, bin: unixBin },
      "darwin:x64": { pkg: `${pkgName}-darwin-x64`, bin: unixBin },
      "linux:x64": { pkg: `${pkgName}-linux-x64-gnu`, bin: unixBin },
      "linux:arm64": { pkg: `${pkgName}-linux-arm64-gnu`, bin: unixBin },
      "win32:x64": { pkg: `${pkgName}-win32-x64-msvc`, bin: `${unixBin}.exe` },
    },
  };
}

const TOOL_SPECS: Record<BundledToolName, BundledToolSpec> = {
  "tea-mcp": buildToolSpec("tea-mcp", "TEA_MCP_BIN", "teaMcp"),
  "tea-guard": buildToolSpec("tea-guard", "TEA_GUARD_BIN", "teaGuard"),
  "tea-memory": { pkgName: "@futuretea/tea-memory", envVar: "TEA_MEMORY_BIN", configKey: "teaMemory", platforms: {} },
  "tea-workflow": buildToolSpec("tea-workflow", "TEA_WORKFLOW_BIN", "teaWorkflow"),
  "tea-lens": buildToolSpec("tea-lens", "TEA_LENS_BIN", "teaLens"),
};

const BUNDLED_TOOL_ORDER: readonly BundledToolName[] = ["tea-mcp", "tea-guard", "tea-memory", "tea-workflow", "tea-lens"];

export function getBundledToolEnvVar(tool: BundledToolName): string {
  return TOOL_SPECS[tool].envVar;
}

function tryResolveNativeBinary(pkgJsonPath: string, spec: (typeof TOOL_SPECS)[BundledToolName]): string | undefined {
  const key = `${process.platform}:${process.arch}`;
  const target = spec.platforms[key];
  if (!target) return undefined;
  try {
    const reqFromPkg = createRequire(pkgJsonPath);
    const resolved = reqFromPkg.resolve(`${target.pkg}/${target.bin}`);
    return existsSync(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export function resolveBundledToolCommandOverride(bin: string, env: NodeJS.ProcessEnv = process.env): string {
  if (Object.hasOwn(TOOL_SPECS, bin)) {
    const override = env[TOOL_SPECS[bin as BundledToolName].envVar]?.trim();
    if (override) return override;
  }
  return bin;
}

const bundledNativeCache = new Map<BundledToolName, ResolvedBundledTool | null>();

export function resolveBundledToolBinary(
  tool: BundledToolName,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedBundledTool | undefined {
  const spec = TOOL_SPECS[tool];
  const envOverride = env[spec.envVar]?.trim();
  if (envOverride) {
    // Never expose dirname(envOverride) as binDir so arbitrary parent dirs cannot widen child PATH.
    return {
      tool,
      command: envOverride,
      prefixArgs: [],
      source: "env",
    };
  }

  if (bundledNativeCache.has(tool)) {
    return bundledNativeCache.get(tool) ?? undefined;
  }

  let nativeBin: string | undefined;
  if (tool === "tea-memory") {
    nativeBin = resolveTeaMemoryBinaryPath({ env: {} }) ?? undefined;
  } else {
    let pkgJsonPath: string;
    try {
      pkgJsonPath = requireFromHere.resolve(`${spec.pkgName}/package.json`);
    } catch {
      bundledNativeCache.set(tool, null);
      return undefined;
    }
    nativeBin = tryResolveNativeBinary(pkgJsonPath, spec);
  }
  if (!nativeBin) {
    bundledNativeCache.set(tool, null);
    return undefined;
  }
  const resolved: ResolvedBundledTool = {
    tool,
    command: nativeBin,
    prefixArgs: [],
    source: "bundled-native",
    binDir: dirname(nativeBin),
  };
  bundledNativeCache.set(tool, resolved);
  return resolved;
}

const optionalNativeCache = new Map<string, string | null>();

/**
 * Resolves a prebuilt platform binary from an optional `@futuretea/<tool>` package
 * (using the standard 5-platform `optionalDependencies` layout) without requiring
 * it to be registered in `BundledExtensionsConfig`.
 */
export function resolveOptionalNativeToolBinary(tool: string): string | undefined {
  if (optionalNativeCache.has(tool)) {
    return optionalNativeCache.get(tool) ?? undefined;
  }
  const pkgName = `@futuretea/${tool}`;
  const unixBin = `bin/${tool}`;
  const platforms: Record<string, { pkg: string; bin: string }> = {
    "darwin:arm64": { pkg: `${pkgName}-darwin-arm64`, bin: unixBin },
    "darwin:x64": { pkg: `${pkgName}-darwin-x64`, bin: unixBin },
    "linux:x64": { pkg: `${pkgName}-linux-x64-gnu`, bin: unixBin },
    "linux:arm64": { pkg: `${pkgName}-linux-arm64-gnu`, bin: unixBin },
    "win32:x64": { pkg: `${pkgName}-win32-x64-msvc`, bin: `${unixBin}.exe` },
  };
  const target = platforms[`${process.platform}:${process.arch}`];
  if (!target) {
    optionalNativeCache.set(tool, null);
    return undefined;
  }
  let resolved: string | undefined;
  try {
    const pkgJsonPath = requireFromHere.resolve(`${pkgName}/package.json`);
    const reqFromPkg = createRequire(pkgJsonPath);
    const candidate = reqFromPkg.resolve(`${target.pkg}/${target.bin}`);
    if (existsSync(candidate)) resolved = candidate;
  } catch {
    resolved = undefined;
  }
  optionalNativeCache.set(tool, resolved ?? null);
  return resolved;
}

function findPathEnvKey(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") return key;
  }
  return "PATH";
}

/**
 * Appends bundled tea-mcp, tea-guard, tea-memory, and tea-workflow native binary directories to PATH
 * as fallbacks (preserving any user-installed binaries earlier on PATH) so Pi sessions, subagents,
 * gates, and doctor can invoke them out of the box without global bin collisions or node_modules/.bin leaks.
 */
export function withBundledToolsPath(
  env: NodeJS.ProcessEnv,
  bundled: Partial<BundledExtensionsConfig> = { teaMcp: true, teaGuard: true, teaMemory: true, teaWorkflow: true, teaLens: true },
): NodeJS.ProcessEnv {
  const candidateDirs: string[] = [];
  for (const tool of BUNDLED_TOOL_ORDER) {
    if (bundled[TOOL_SPECS[tool].configKey] === false) continue;
    const dir = resolveBundledToolBinary(tool, env)?.binDir;
    if (dir) candidateDirs.push(dir);
  }
  if (candidateDirs.length === 0) return env;

  const pathKey = findPathEnvKey(env);
  const current = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
  const seen = new Set(current);
  let changed = false;
  for (const dir of candidateDirs) {
    if (!seen.has(dir)) {
      seen.add(dir);
      current.push(dir);
      changed = true;
    }
  }
  if (!changed) return env;
  return { ...env, [pathKey]: current.join(delimiter) };
}
