import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAdapterExtension } from "./adapter-ext.js";
import { registerGuardGateExtension } from "./guard-gate-ext.js";
import { registerMountsExtension } from "./mounts-ext.js";
import { registerSubagentExtension } from "./subagent-ext.js";

export function registerTeaBuiltinExtensions(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  registerMountsExtension(pi, env);
  registerGuardGateExtension(pi, env);
  registerAdapterExtension(pi, env);
  registerSubagentExtension(pi, env);
}

export default function teaBuiltinExtension(pi: ExtensionAPI): void {
  registerTeaBuiltinExtensions(pi);
}
