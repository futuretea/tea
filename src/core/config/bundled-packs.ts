import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { TeaEffectiveConfig } from "../config-schema.js";
import { markImplicitCapability } from "./subagent-config.js";

export const BUNDLED_TEA_STACK_AGENT = "code-reviewer";
export const USER_AGENTS_SKILLS_EXCLUDE_PATTERN = "!**/.agents/skills/**";
export type BundledPackName = "tea-config" | "tea-stack" | "tea-mcp" | "tea-guard" | "tea-memory" | "tea-workflow" | "tea-lens";

const ALL_BUNDLED_PACK_NAMES: readonly BundledPackName[] = [
  "tea-config",
  "tea-stack",
  "tea-mcp",
  "tea-guard",
  "tea-memory",
  "tea-workflow",
  "tea-lens",
];

function canonicalPathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

let cachedBundledPackCanonicalRoots: readonly string[] | null = null;

function getBundledPackCanonicalRoots(): readonly string[] {
  if (!cachedBundledPackCanonicalRoots) {
    cachedBundledPackCanonicalRoots = ALL_BUNDLED_PACK_NAMES.map((name) =>
      canonicalPathSafe(resolveBundledPackDir(name)),
    );
  }
  return cachedBundledPackCanonicalRoots;
}

export function isBundledPackPath(filePath: string): boolean {
  const canonicalFile = canonicalPathSafe(filePath);
  for (const packRoot of getBundledPackCanonicalRoots()) {
    if (canonicalFile === packRoot || canonicalFile.startsWith(`${packRoot}${sep}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Syncs isolation of shared ~/.agents/skills/* in <TEA_HOME>/settings.json:
 * - When mounts.useUserAgents is explicitly false, adds "!**\/.agents/skills/**" idempotently so default tea-stack stays isolated.
 * - When mounts.useUserAgents is true (default), removes that managed entry if previously written.
 */
export function syncUserAgentsSkillsIsolation(
  settings: Record<string, unknown>,
  isolateUserAgentsSkills: boolean,
): void {
  const hadArray = Array.isArray(settings.skills);
  const existing = hadArray
    ? (settings.skills as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  if (isolateUserAgentsSkills) {
    if (!existing.includes(USER_AGENTS_SKILLS_EXCLUDE_PATTERN)) {
      settings.skills = [...existing, USER_AGENTS_SKILLS_EXCLUDE_PATTERN];
    }
    return;
  }
  if (!hadArray || !existing.includes(USER_AGENTS_SKILLS_EXCLUDE_PATTERN)) return;
  const filtered = existing.filter((s) => s !== USER_AGENTS_SKILLS_EXCLUDE_PATTERN);
  if (filtered.length === 0) delete settings.skills;
  else settings.skills = filtered;
}

/**
 * Resolves a vendored pack directory inside the @futuretea/tea package.
 * Works identically from both src/core/config/bundled-packs.ts and dist/core/config/bundled-packs.js.
 */
export function resolveBundledPackDir(packName: BundledPackName): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packs", packName);
}

function appendPackIfPresent(effective: TeaEffectiveConfig, packName: BundledPackName, warnings: string[]): void {
  const packDir = resolveBundledPackDir(packName);
  if (!existsSync(packDir)) {
    warnings.push(`Bundled ${packName} pack directory not found: ${packDir}`);
    return;
  }
  const packs = effective.mounts.packs ?? [];
  if (!packs.includes(packDir)) {
    effective.mounts.packs = [...packs, packDir];
  }
}

export function mergeBundledExtensions(
  target: TeaEffectiveConfig["bundledExtensions"],
  raw: unknown,
): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.plan === "boolean") target.plan = rec.plan;
  if (typeof rec.goal === "boolean") target.goal = rec.goal;
  if (typeof rec.teaConfig === "boolean") target.teaConfig = rec.teaConfig;
  if (typeof rec.teaStack === "boolean") target.teaStack = rec.teaStack;
  if (typeof rec.teaMcp === "boolean") target.teaMcp = rec.teaMcp;
  if (typeof rec.teaGuard === "boolean") target.teaGuard = rec.teaGuard;
  if (typeof rec.teaMemory === "boolean") target.teaMemory = rec.teaMemory;
  if (typeof rec.teaWorkflow === "boolean") target.teaWorkflow = rec.teaWorkflow;
  if (typeof rec.teaLens === "boolean") target.teaLens = rec.teaLens;
}

/**
 * Appends enabled bundled packs (tea-config, tea-stack, tea-mcp, tea-guard, tea-memory, tea-workflow)
 * at lowest priority so user-mounted skills and agent cards always take precedence, grants tea-stack's
 * code-reviewer default readonly-shell unless explicitly overridden in Layer 2-3, and disables the
 * default tea-guard gate if teaGuard is off.
 */
export function applyBundledPacks(
  effective: TeaEffectiveConfig,
  explicitCapabilityProfiles: ReadonlySet<string>,
  warnings: string[],
): void {
  if (effective.bundledExtensions.teaConfig) {
    appendPackIfPresent(effective, "tea-config", warnings);
  }

  if (effective.bundledExtensions.teaStack) {
    appendPackIfPresent(effective, "tea-stack", warnings);
    const existing = Object.hasOwn(effective.subagents.profiles, BUNDLED_TEA_STACK_AGENT)
      ? effective.subagents.profiles[BUNDLED_TEA_STACK_AGENT]
      : undefined;
    if (!existing) {
      effective.subagents.profiles[BUNDLED_TEA_STACK_AGENT] = markImplicitCapability({ capability: "readonly-shell" });
    } else if (!explicitCapabilityProfiles.has(BUNDLED_TEA_STACK_AGENT)) {
      existing.capability = "readonly-shell";
    }
  }

  if (effective.bundledExtensions.teaMcp) {
    appendPackIfPresent(effective, "tea-mcp", warnings);
    // Default bundled tea-mcp CLI skill to manual tier at lowest precedence so user
    // Layer 2-4 skillTiers rules always win; native MCP tools handle routine usage.
    effective.mounts.skillTiers = [
      ...effective.mounts.skillTiers,
      { match: { nameGlob: "tea-mcp" }, tier: "manual" },
    ];
  }

  if (effective.bundledExtensions.teaGuard) {
    appendPackIfPresent(effective, "tea-guard", warnings);
  } else {
    for (const gate of effective.gates) {
      if (gate.id === "tea-guard" && gate.sourceLayer === "default") {
        gate.enabled = false;
      }
    }
  }

  if (effective.bundledExtensions.teaMemory) {
    appendPackIfPresent(effective, "tea-memory", warnings);
  }

  if (effective.bundledExtensions.teaWorkflow) {
    appendPackIfPresent(effective, "tea-workflow", warnings);
  }
  effective.guardrails.protectWorkflowState ??= effective.bundledExtensions.teaWorkflow;

  if (effective.bundledExtensions.teaLens) {
    appendPackIfPresent(effective, "tea-lens", warnings);
    // Default bundled tea-lens CLI skill to manual tier at lowest precedence so user
    // Layer 2-4 skillTiers rules always win; native `lens` tool handles routine usage.
    effective.mounts.skillTiers = [
      ...effective.mounts.skillTiers,
      { match: { nameGlob: "tea-lens" }, tier: "manual" },
    ];
  }
}
