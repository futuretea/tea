import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAskUserExtension } from "./tui/ask-user-ext.js";
import { registerBgTasksExtension } from "./tui/bg-tasks-ext.js";
import { registerRewindExtension } from "./tui/rewind-ext.js";
import { registerBtwExtension } from "./btw/index.js";
import { registerClearExtension } from "./clear-ext.js";
import { registerCompactToolsExtension } from "./compact-tools-ext.js";
import { registerEffortExtension } from "./effort-ext.js";
import { registerGuardGateExtension } from "./guard-gate-ext.js";
import { registerMountsExtension } from "./mounts-ext.js";
import { registerPromptEditorExtension } from "./prompt-editor-ext.js";
import { registerAutoUpdateExtension } from "./session/auto-update-ext.js";
import { registerStartupHeaderExtension } from "./startup-header-ext.js";
import { registerSubagentExtension } from "./subagent-ext.js";
import { registerTuiFooterExtension } from "./tui-footer-ext.js";
import { registerWorkflowObserverExtension } from "./workflow/workflow-observer-ext.js";
import { registerWorkingStatusExtension } from "./working-status-ext.js";

export function registerTeaBuiltinExtensions(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  registerMountsExtension(pi, env);
  registerGuardGateExtension(pi, env);
  registerWorkflowObserverExtension(pi, env);
  registerSubagentExtension(pi, env);
  registerAskUserExtension(pi);
  registerBgTasksExtension(pi, env);
  registerRewindExtension(pi, env);
  registerBtwExtension(pi, env);
  registerClearExtension(pi);
  const onMainModelCommand = registerEffortExtension(pi, env);
  registerCompactToolsExtension(pi);
  registerPromptEditorExtension(pi, env, onMainModelCommand);
  registerStartupHeaderExtension(pi, env);
  registerAutoUpdateExtension(pi, env);
  registerTuiFooterExtension(pi, env);
  registerWorkingStatusExtension(pi);
}

export default function teaBuiltinExtension(pi: ExtensionAPI): void {
  registerTeaBuiltinExtensions(pi);
}
