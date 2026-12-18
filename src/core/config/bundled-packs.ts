import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TeaEffectiveConfig } from "../config-schema.js";

export const BUNDLED_TEA_STACK_AGENT = "code-reviewer";
export type BundledPackName = "tea-stack" | "tea-mcp" | "tea-guard";

/**
 * Resolves a vendored pack directory inside the @futuretea/tea package.
 * Works identically from both src/core/config/bundled-packs.ts and dist/core/config/bundled-packs.js.
 */
export function resolveBundledPackDir(packName: BundledPackName): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packs", packName);
}

export function resolveBundledTeaStackPackDir(): string {
  return resolveBundledPackDir("tea-stack");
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
  if (typeof rec.teaStack === "boolean") target.teaStack = rec.teaStack;
  if (typeof rec.teaMcp === "boolean") target.teaMcp = rec.teaMcp;
  if (typeof rec.teaGuard === "boolean") target.teaGuard = rec.teaGuard;
}

/**
 * Appends enabled bundled packs (tea-stack, tea-mcp, tea-guard) at lowest priority so user-mounted
 * skills and agent cards always take precedence, grants tea-stack's code-reviewer default readonly-shell
 * unless explicitly overridden in Layer 2-3, and disables the default tea-guard gate if teaGuard is off.
 */
export function applyBundledPacks(
  effective: TeaEffectiveConfig,
  explicitCapabilityProfiles: ReadonlySet<string>,
  warnings: string[],
): void {
  if (effective.bundledExtensions.teaStack) {
    appendPackIfPresent(effective, "tea-stack", warnings);
    const existing = Object.hasOwn(effective.subagents.profiles, BUNDLED_TEA_STACK_AGENT)
      ? effective.subagents.profiles[BUNDLED_TEA_STACK_AGENT]
      : undefined;
    if (!existing) {
      effective.subagents.profiles[BUNDLED_TEA_STACK_AGENT] = { capability: "readonly-shell" };
    } else if (!explicitCapabilityProfiles.has(BUNDLED_TEA_STACK_AGENT)) {
      existing.capability = "readonly-shell";
    }
  }

  if (effective.bundledExtensions.teaMcp) {
    appendPackIfPresent(effective, "tea-mcp", warnings);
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
}
