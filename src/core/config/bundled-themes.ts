import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_TEA_THEME_SETTING = "tea-light/tea-dark";
const BUNDLED_THEME_FILES = ["tea-dark.json", "tea-light.json", "tea-terminal.json", "tea-ember.json", "tea-ember-light.json"] as const;

/**
 * Resolves the bundled themes directory inside the @futuretea/tea package.
 * Works identically from both src/core/config/bundled-themes.ts and dist/core/config/bundled-themes.js.
 */
export function resolveBundledThemesDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "themes");
}

export function resolveBundledThemePaths(): string[] {
  const dir = resolveBundledThemesDir();
  return BUNDLED_THEME_FILES.map((name) => join(dir, name)).filter((filePath) => existsSync(filePath));
}

/**
 * Sets Tea's paired light/dark default theme in <TEA_HOME>/settings.json ONLY when the user
 * has not configured a theme (neither in settings.json nor via piSettings.theme).
 */
export function syncDefaultTeaTheme(settings: Record<string, unknown>, explicitThemeConfigured: boolean): boolean {
  if (explicitThemeConfigured || settings.theme !== undefined) return false;
  if (resolveBundledThemePaths().length < BUNDLED_THEME_FILES.length) return false;
  settings.theme = DEFAULT_TEA_THEME_SETTING;
  return true;
}
