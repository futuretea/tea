import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAskUserExtension } from "./tui/ask-user-ext.js";
import { registerBgTasksExtension } from "./tui/bg-tasks-ext.js";
import { registerCodeBlockCopyExtension } from "./tui/codeblock-copy-ext.js";
import { registerContextViewerExtension } from "./tui/context/index.js";
import { registerHtmlViewExtension } from "./tui/html-view/index.js";
import { registerNovelExtension } from "./tui/novel/index.js";
import { registerRewindExtension } from "./tui/rewind-ext.js";
import { registerSnakeExtension } from "./tui/snake/index.js";
import { registerTodoExtension } from "./tui/todo/index.js";
import { registerBtwExtension } from "./btw/index.js";
import { registerClearExtension } from "./clear-ext.js";
import { registerCompactToolsExtension } from "./compact-tools-ext.js";
import { registerEffortExtension } from "./effort-ext.js";
import { registerGuardGateExtension } from "./guard-gate-ext.js";
import { registerMountsExtension } from "./mounts-ext.js";
import { registerPlanExtension } from "./plan/index.js";
import { registerPromptEditorExtension } from "./prompt-editor-ext.js";
import { registerAdvisorExtension } from "./router/advisor/index.js";
import { registerRouterExtension } from "./router/index.js";
import { registerInteractionBridgeExtension } from "./session/interaction-bridge.js";
import { registerCompactionCacheExtension } from "./session/compaction-cache-ext.js";
import { registerSessionRefExtension } from "./session/session-ref-ext.js";
import { registerAutoUpdateExtension } from "./session/auto-update-ext.js";
import { registerStartupHeaderExtension } from "./startup-header-ext.js";
import { registerSubagentExtension } from "./subagent/subagent-ext.js";
import { ForegroundSubagentTracker } from "./subagent/foreground-tracker.js";
import { registerTuiFooterExtension } from "./tui-footer-ext.js";
import { registerWebToolsExtension } from "./web-tools-ext.js";
import { registerWorkflowObserverExtension } from "./workflow/workflow-observer-ext.js";
import { registerWorkingStatusExtension } from "./working-status-ext.js";

export function registerTeaBuiltinExtensions(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  registerMountsExtension(pi, env);
  registerCompactionCacheExtension(pi, env);
  const interactionBridge = registerInteractionBridgeExtension(pi);
  registerRouterExtension(pi, env);
  const { canSuggestAdvisor } = registerAdvisorExtension(pi, env);
  const { markWorkspaceMutated } = registerGuardGateExtension(pi, env, { canSuggestAdvisor, interactionBridge });
  registerWebToolsExtension(pi, env);
  registerPlanExtension(pi, env, { interactionBridge });
  registerTodoExtension(pi, env);
  registerSessionRefExtension(pi, env);
  const foregroundSubagents = new ForegroundSubagentTracker();
  registerWorkflowObserverExtension(pi, env, foregroundSubagents);
  registerSubagentExtension(pi, env, foregroundSubagents, markWorkspaceMutated);
  registerAskUserExtension(pi, { interactionBridge });
  registerHtmlViewExtension(pi, env);
  registerBgTasksExtension(pi, env);
  registerRewindExtension(pi, env);
  registerBtwExtension(pi, env);
  registerClearExtension(pi);
  const onMainModelCommand = registerEffortExtension(pi, env);
  registerCompactToolsExtension(pi, env);
  registerPromptEditorExtension(pi, env, onMainModelCommand);
  registerStartupHeaderExtension(pi, env);
  registerAutoUpdateExtension(pi, env);
  registerTuiFooterExtension(pi, env);
  registerCodeBlockCopyExtension(pi);
  registerContextViewerExtension(pi);
  registerSnakeExtension(pi, env);
  registerNovelExtension(pi, env);
  registerWorkingStatusExtension(pi);
}

export default function teaBuiltinExtension(pi: ExtensionAPI): void {
  registerTeaBuiltinExtensions(pi);
}
