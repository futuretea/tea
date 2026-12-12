import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompactToolsExtension } from "./compact-tools-ext.js";
import { registerEffortExtension } from "./effort-ext.js";
import { registerGuardGateExtension } from "./guard-gate-ext.js";
import { registerMountsExtension } from "./mounts-ext.js";
import { registerSubagentExtension } from "./subagent-ext.js";
import { registerTuiFooterExtension } from "./tui-footer-ext.js";

export function registerTeaBuiltinExtensions(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  registerMountsExtension(pi, env);
  registerGuardGateExtension(pi, env);
  registerSubagentExtension(pi, env);
  registerEffortExtension(pi);
  registerCompactToolsExtension(pi);
  registerTuiFooterExtension(pi, env);
}

export default function teaBuiltinExtension(pi: ExtensionAPI): void {
  registerTeaBuiltinExtensions(pi);
}
