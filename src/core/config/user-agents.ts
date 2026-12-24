import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TeaEffectiveConfig } from "../config-schema.js";

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasMarkdownFilesInDir(dirPath: string): boolean {
  if (!isExistingDirectory(dirPath)) return false;
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
      if (entry.isFile() || (entry.isSymbolicLink() && isExistingFile(join(dirPath, entry.name)))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function resolveEffectiveHomeDir(env: NodeJS.ProcessEnv = process.env, fallbackHome = homedir()): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || fallbackHome;
}

export function resolveUserAgentsDir(env: NodeJS.ProcessEnv = process.env, fallbackHome = homedir()): string | undefined {
  const home = resolveEffectiveHomeDir(env, fallbackHome);
  return home ? join(home, ".agents") : undefined;
}

export function resolveUserAgentsSkillsDir(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome = homedir(),
): string | undefined {
  const userAgentsDir = resolveUserAgentsDir(env, fallbackHome);
  return userAgentsDir ? join(userAgentsDir, "skills") : undefined;
}

/**
 * Returns true when ~/.agents contains user rules (root AGENTS.md or rules/*.md) or agent cards (agents/*.md),
 * indicating the user maintains their own workflow assets and should replace default tea-stack.
 */
export function hasUserAgentsRulesOrAgents(userAgentsDir: string | undefined): boolean {
  if (!userAgentsDir || !isExistingDirectory(userAgentsDir)) return false;
  return (
    isExistingFile(join(userAgentsDir, "AGENTS.md")) ||
    hasMarkdownFilesInDir(join(userAgentsDir, "rules")) ||
    hasMarkdownFilesInDir(join(userAgentsDir, "agents"))
  );
}

/**
 * Applies `mounts.useUserAgents` (default `true`, Layer 2-3 only) before bundled packs are appended:
 * - When `false`: skips ~/.agents completely so default tea-stack runs cleanly in isolation.
 * - When `true` (default):
 *   - If ~/.agents does not exist: falls back silently to default tea-stack (warns only if explicitly set to `true`).
 *   - If ~/.agents contains rules (AGENTS.md / rules/*.md) or agents (agents/*.md): mounts ~/.agents as a pack ahead
 *     of bundled packs and disables default tea-stack unless Layer 2-3 explicitly set `bundledExtensions.teaStack`.
 *   - If ~/.agents only contains skills/ (no rules or agents): keeps tea-stack active while letting ~/.agents/skills/*
 *     auto-discover and override colliding bundled skills cleanly.
 */
export function applyUserAgentsMount(
  effective: TeaEffectiveConfig,
  explicitTeaStack: boolean,
  explicitUseUserAgents: boolean,
  warnings: string[],
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome = homedir(),
): void {
  if (effective.mounts.useUserAgents === false) return;

  const userAgentsDir = resolveUserAgentsDir(env, fallbackHome);
  if (!userAgentsDir || !existsSync(userAgentsDir) || !isExistingDirectory(userAgentsDir)) {
    if (explicitUseUserAgents) {
      warnings.push(`mounts.useUserAgents is enabled, but directory not found: ${userAgentsDir ?? "~/.agents"}`);
    }
    return;
  }

  if (!hasUserAgentsRulesOrAgents(userAgentsDir)) {
    return;
  }

  if (!explicitTeaStack) {
    effective.bundledExtensions.teaStack = false;
  }

  const packs = effective.mounts.packs ?? [];
  if (!packs.includes(userAgentsDir)) {
    effective.mounts.packs = [...packs, userAgentsDir];
  }
}
