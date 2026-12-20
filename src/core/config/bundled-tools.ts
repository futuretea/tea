import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname } from "node:path";
import type { BundledExtensionsConfig } from "../config-schema.js";

const requireFromHere = createRequire(import.meta.url);

export type BundledToolName = "tea-mcp" | "tea-guard" | "tea-workflow";

export interface ResolvedBundledTool {
  readonly tool: BundledToolName;
  readonly command: string;
  readonly prefixArgs: string[];
  readonly source: "env" | "bundled-native";
  readonly binDir?: string;
}

const TOOL_SPECS: Record<
  BundledToolName,
  {
    pkgName: string;
    envVar: string;
    platforms: Record<string, { pkg: string; bin: string }>;
  }
> = {
  "tea-mcp": {
    pkgName: "@futuretea/tea-mcp",
    envVar: "TEA_MCP_BIN",
    platforms: {
      "darwin:arm64": { pkg: "@futuretea/tea-mcp-darwin-arm64", bin: "bin/tea-mcp" },
      "darwin:x64": { pkg: "@futuretea/tea-mcp-darwin-x64", bin: "bin/tea-mcp" },
      "linux:x64": { pkg: "@futuretea/tea-mcp-linux-x64-gnu", bin: "bin/tea-mcp" },
      "linux:arm64": { pkg: "@futuretea/tea-mcp-linux-arm64-gnu", bin: "bin/tea-mcp" },
      "win32:x64": { pkg: "@futuretea/tea-mcp-win32-x64-msvc", bin: "bin/tea-mcp.exe" },
    },
  },
  "tea-guard": {
    pkgName: "@futuretea/tea-guard",
    envVar: "TEA_GUARD_BIN",
    platforms: {
      "darwin:arm64": { pkg: "@futuretea/tea-guard-darwin-arm64", bin: "bin/tea-guard" },
      "darwin:x64": { pkg: "@futuretea/tea-guard-darwin-x64", bin: "bin/tea-guard" },
      "linux:x64": { pkg: "@futuretea/tea-guard-linux-x64-gnu", bin: "bin/tea-guard" },
      "linux:arm64": { pkg: "@futuretea/tea-guard-linux-arm64-gnu", bin: "bin/tea-guard" },
      "win32:x64": { pkg: "@futuretea/tea-guard-win32-x64-msvc", bin: "bin/tea-guard.exe" },
    },
  },
  "tea-workflow": {
    pkgName: "@futuretea/tea-workflow",
    envVar: "TEA_WORKFLOW_BIN",
    platforms: {
      "darwin:arm64": { pkg: "@futuretea/tea-workflow-darwin-arm64", bin: "bin/tea-workflow" },
      "darwin:x64": { pkg: "@futuretea/tea-workflow-darwin-x64", bin: "bin/tea-workflow" },
      "linux:x64": { pkg: "@futuretea/tea-workflow-linux-x64-gnu", bin: "bin/tea-workflow" },
      "linux:arm64": { pkg: "@futuretea/tea-workflow-linux-arm64-gnu", bin: "bin/tea-workflow" },
      "win32:x64": { pkg: "@futuretea/tea-workflow-win32-x64-msvc", bin: "bin/tea-workflow.exe" },
    },
  },
};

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
  if (bin === "tea-guard") {
    const override = env.TEA_GUARD_BIN?.trim();
    if (override) return override;
  } else if (bin === "tea-mcp") {
    const override = env.TEA_MCP_BIN?.trim();
    if (override) return override;
  } else if (bin === "tea-workflow") {
    const override = env.TEA_WORKFLOW_BIN?.trim();
    if (override) return override;
  }
  return bin;
}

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

  let pkgJsonPath: string;
  try {
    pkgJsonPath = requireFromHere.resolve(`${spec.pkgName}/package.json`);
  } catch {
    return undefined;
  }

  const nativeBin = tryResolveNativeBinary(pkgJsonPath, spec);
  if (!nativeBin) return undefined;
  return {
    tool,
    command: nativeBin,
    prefixArgs: [],
    source: "bundled-native",
    binDir: dirname(nativeBin),
  };
}

function findPathEnvKey(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") return key;
  }
  return "PATH";
}

/**
 * Appends bundled tea-mcp and tea-guard native binary directories to PATH as fallbacks (preserving
 * any user-installed binaries earlier on PATH) so Pi sessions, subagents, gates, and doctor
 * can invoke them out of the box without global bin collisions or node_modules/.bin leaks.
 */
export function withBundledToolsPath(
  env: NodeJS.ProcessEnv,
  bundled: Partial<BundledExtensionsConfig> = { teaMcp: true, teaGuard: true, teaWorkflow: true },
): NodeJS.ProcessEnv {
  const candidateDirs: string[] = [];
  if (bundled.teaMcp !== false) {
    const dir = resolveBundledToolBinary("tea-mcp", env)?.binDir;
    if (dir) candidateDirs.push(dir);
  }
  if (bundled.teaGuard !== false) {
    const dir = resolveBundledToolBinary("tea-guard", env)?.binDir;
    if (dir) candidateDirs.push(dir);
  }
  if (bundled.teaWorkflow !== false) {
    const dir = resolveBundledToolBinary("tea-workflow", env)?.binDir;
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
