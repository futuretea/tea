import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveSharedConfigPath(teaHome: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.TEA_CONFIG?.trim() ? resolve(env.TEA_CONFIG.trim()) : join(teaHome, "tea.config.json");
}

export function resolveLocalConfigPath(teaHome: string): string {
  return join(teaHome, "tea.local.json");
}

export function resolveTeaHome(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  const override = env.TEA_HOME?.trim();
  if (override) return resolve(override);
  return join(homeDir, ".tea");
}
