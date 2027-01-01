import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAskUserExtension } from "./tui/ask-user-ext.js";
import { registerBgTasksExtension } from "./tui/bg-tasks-ext.js";
import { registerCodeBlockCopyExtension } from "./tui/code-copy/index.js";
import { registerContextViewerExtension } from "./tui/context/index.js";
import { registerFmExtension } from "./tui/fm/index.js";
import { registerPomoExtension } from "./tui/pomo/index.js";
import { registerTranslateExtension } from "./tui/translate/index.js";
import { registerVoiceExtension } from "./tui/voice/index.js";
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
import { registerBatchEditExtension } from "./guard/batch-edit-ext.js";
import { registerToolCallHealExtension } from "./guard/tool-call-heal-ext.js";
import { registerStreamResilienceExtension } from "./guard/stream-resilience-ext.js";
import { registerMountsExtension } from "./mounts-ext.js";
import { registerMemoryExtension } from "./memory-ext.js";
import { registerNarrationExtension } from "./narration-ext.js";
import { registerPlanExtension } from "./plan/index.js";
import { registerPromptEditorExtension } from "./prompt-editor-ext.js";
import { registerAdvisorExtension } from "./router/advisor/index.js";
import { registerRouterExtension } from "./router/index.js";
import { registerTeamExtension } from "./router/team/index.js";
import { registerHcBridgeExtension } from "./session/hc-bridge/index.js";
import { registerInteractionBridgeExtension } from "./session/interaction-bridge.js";
import { registerAnnouncedNextStepExtension } from "./session/announced-next-step-ext.js";
import { registerCompactionCacheExtension } from "./session/compaction-cache-ext.js";
import { registerShakeExtension } from "./session/shake/index.js";
import { registerTeaLensExtension } from "./session/lens/index.js";
import { registerTeaMcpExtension } from "./session/mcp/index.js";
import { registerSessionRefExtension } from "./session/session-ref-ext.js";
import { registerAutoUpdateExtension } from "./session/auto-update-ext.js";
import { getSharedBgProcessManager } from "../core/tui/bg-process-manager.js";
import { registerSessionRemindersExtension } from "./session/reminders/index.js";
import { registerWireSnapshotHub } from "./session/wire-snapshot-hub.js";
import { registerStartupHeaderExtension } from "./startup-header-ext.js";
import { registerTerminalUxExtension } from "./tui/terminal-ux/index.js";
import { TranscriptViewportController } from "./tui/terminal-ux/viewport-scroll.js";
import { registerSubagentExtension } from "./subagent/subagent-ext.js";
import { ForegroundSubagentTracker } from "./subagent/foreground-tracker.js";
import { registerTuiFooterExtension } from "./tui-footer-ext.js";
import { registerWebToolsExtension } from "./web-tools-ext.js";
import { registerWorkflowObserverExtension } from "./workflow/workflow-observer-ext.js";
import { registerWorkingStatusExtension } from "./working-status-ext.js";

export function registerTeaBuiltinExtensions(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  registerMountsExtension(pi, env);
  registerNarrationExtension(pi, env);
  const wireSnapshotReader = registerWireSnapshotHub(pi);
  registerCompactionCacheExtension(pi, env, wireSnapshotReader);
  registerShakeExtension(pi, env);
  const interactionBridge = registerInteractionBridgeExtension(pi);
  registerHcBridgeExtension(pi, env);
  registerRouterExtension(pi, env);
  registerTeamExtension(pi, env);
  const { canSuggestAdvisor } = registerAdvisorExtension(pi, env);
  registerToolCallHealExtension(pi, env);
  registerStreamResilienceExtension(pi, env);
  registerTeaMcpExtension(pi, env);
  const { markWorkspaceMutated } = registerGuardGateExtension(pi, env, { canSuggestAdvisor, interactionBridge });
  registerBatchEditExtension(pi);
  registerWebToolsExtension(pi, env);
  registerPlanExtension(pi, env, { interactionBridge });
  registerAnnouncedNextStepExtension(pi, env);
  registerTodoExtension(pi, env);
  registerSessionRefExtension(pi, env);
  registerMemoryExtension(pi, env);
  const lensHandle = registerTeaLensExtension(pi, env);
  const foregroundSubagents = new ForegroundSubagentTracker();
  registerWorkflowObserverExtension(pi, env, foregroundSubagents, undefined, lensHandle);
  const subagentHandle = registerSubagentExtension(pi, env, foregroundSubagents, markWorkspaceMutated, lensHandle);
  registerSessionRemindersExtension(pi, env, {
    getActiveBackgroundTasks: () => [
      ...getSharedBgProcessManager()
        .list()
        .filter((t) => t.status === "running")
        .map((t) => ({ id: t.id, kind: "process" as const, label: t.label })),
      ...subagentHandle.listRunningBackgroundSubagents().map((s) => ({
        id: s.id,
        kind: "subagent" as const,
        label: s.label,
      })),
    ],
  });
  registerAskUserExtension(pi, { interactionBridge });
  registerHtmlViewExtension(pi, env);
  registerBgTasksExtension(pi, env);
  registerRewindExtension(pi, env);
  registerBtwExtension(pi, env);
  registerClearExtension(pi);
  const onMainModelCommand = registerEffortExtension(pi, env);
  const onChangelogCommand = registerStartupHeaderExtension(pi, env);
  const transcriptViewport = new TranscriptViewportController();
  registerCompactToolsExtension(pi, env);
  const promptEditor = registerPromptEditorExtension(pi, env, onMainModelCommand, wireSnapshotReader, transcriptViewport, onChangelogCommand);
  registerTerminalUxExtension(pi, env);
  registerAutoUpdateExtension(pi, env);
  registerTuiFooterExtension(pi, env);
  const translateHandle = registerTranslateExtension(pi, env, { getComposer: promptEditor.getComposer });
  registerCodeBlockCopyExtension(pi, undefined, transcriptViewport, undefined, env, {
    isEnabled: (ctx) => translateHandle.isEnabled(ctx),
    onTranslate: (ctx, args) => translateHandle.translateReplyText(ctx, args),
  });
  registerContextViewerExtension(pi, env);
  registerSnakeExtension(pi, env);
  registerNovelExtension(pi, env);
  registerFmExtension(pi, env);
  registerPomoExtension(pi, env);
  registerVoiceExtension(pi, env, { getComposer: promptEditor.getComposer });
  registerWorkingStatusExtension(pi, undefined, env);
}

export default function teaBuiltinExtension(pi: ExtensionAPI): void {
  registerTeaBuiltinExtensions(pi);
}
