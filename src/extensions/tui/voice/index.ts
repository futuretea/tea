import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  resolveEffectiveVoiceShortcuts,
  resolveGlobalVoiceConfigSync,
} from "../../../core/tui/voice/config.js";
import { registerVoiceCommands } from "./commands.js";
import { VOICE_WIDGET_KEY, VoiceController, type VoiceControllerDeps } from "./controller.js";
import { type VoiceSetupPanelHandle, openVoiceSetupPanel } from "./panel-host.js";

export { VOICE_WIDGET_KEY, VoiceController, type VoiceControllerDeps };

interface VoiceExitDisposable {
  forceDisposeSync(): void;
}

const VOICE_EXIT_HOOK_SYMBOL = Symbol.for("tea.voiceExitHook.v1");
const VOICE_ACTIVE_CONTROLLERS_SYMBOL = Symbol.for("tea.voiceActiveControllers.v1");

function trackDisposableForProcessExit(item: VoiceExitDisposable): () => void {
  const g = globalThis as Record<symbol, unknown>;
  let set = g[VOICE_ACTIVE_CONTROLLERS_SYMBOL] as Set<VoiceExitDisposable> | undefined;
  if (!set) {
    set = new Set<VoiceExitDisposable>();
    g[VOICE_ACTIVE_CONTROLLERS_SYMBOL] = set;
  }
  set.add(item);
  if (!g[VOICE_EXIT_HOOK_SYMBOL]) {
    g[VOICE_EXIT_HOOK_SYMBOL] = true;
    process.once("exit", () => {
      const current = g[VOICE_ACTIVE_CONTROLLERS_SYMBOL] as Set<VoiceExitDisposable> | undefined;
      if (!current) return;
      for (const entry of current) entry.forceDisposeSync();
      current.clear();
    });
  }
  return () => {
    set?.delete(item);
  };
}

function registerShortcutList(
  pi: ExtensionAPI,
  keys: readonly string[],
  description: string,
  handler: Parameters<ExtensionAPI["registerShortcut"]>[1]["handler"],
): void {
  if (typeof pi.registerShortcut !== "function") return;
  for (const key of keys) {
    try {
      pi.registerShortcut(key as Parameters<ExtensionAPI["registerShortcut"]>[0], {
        description,
        handler,
      });
    } catch (err) {
      void err;
    }
  }
}

function registerConfiguredVoiceShortcuts(
  pi: ExtensionAPI,
  controller: VoiceController,
  env: NodeJS.ProcessEnv,
): void {
  const initialConfig = resolveGlobalVoiceConfigSync(resolveTeaHome(env), env);
  if (!initialConfig.enabled) return;
  const shortcuts = resolveEffectiveVoiceShortcuts(initialConfig);
  registerShortcutList(pi, shortcuts.record, "Toggle voice recording (/voice)", (ctx) => {
    void controller.toggleRecording(ctx);
  });
  registerShortcutList(pi, shortcuts.polish, "Semantically polish current draft (/polish)", (ctx) => {
    void controller.polishDraft(ctx);
  });
  registerShortcutList(pi, shortcuts.toggleRaw, "Toggle polished vs raw draft (/polish raw)", (ctx) => {
    controller.toggleRawPolished(ctx);
  });
}

export function registerVoiceExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  deps: VoiceControllerDeps = {},
): VoiceController {
  let sessionEpoch = 0;
  let activeSetupPanel: VoiceSetupPanelHandle | null = null;
  const closeSetupPanel = () => {
    const handle = activeSetupPanel;
    activeSetupPanel = null;
    handle?.close();
  };

  const controller = new VoiceController(pi, env, deps);
  const openSetup = async (ctx: ExtensionContext): Promise<void> => {
    if (deps.onOpenSetup) { await deps.onOpenSetup(ctx); return; }
    await openVoiceSetupPanel({
      ctx, env,
      deps: { detectRecorder: deps.detectRecorder, createRecorder: deps.createRecorder, transcribeAudio: deps.transcribeAudio },
      onStartDictation: () => { controller.startRecording(ctx, { triggerMode: "tap", fromOwnPanelClose: true }); },
      getEpoch: () => sessionEpoch,
      setActivePanel: (handle) => { activeSetupPanel = handle; },
    });
  };
  controller.setSetupOpener(openSetup);
  const untrackExit = trackDisposableForProcessExit({
    forceDisposeSync: () => {
      activeSetupPanel?.forceDisposeSync();
      activeSetupPanel = null;
      controller.forceDisposeSync();
    },
  });

  registerConfiguredVoiceShortcuts(pi, controller, env);
  registerVoiceCommands(pi, controller, env, openSetup);

  pi.on("session_start", (_event, ctx) => { sessionEpoch += 1; closeSetupPanel(); controller.onSessionStart(ctx); });
  pi.on("session_tree", (_event, ctx) => { sessionEpoch += 1; closeSetupPanel(); controller.onSessionTree(ctx); });
  pi.on("ui_prompt_start", () => controller.onUiPromptStart());
  pi.on("ui_prompt_end", () => controller.onUiPromptEnd());
  pi.on("before_agent_start", () => controller.onUserSubmitted());
  pi.on("input", () => { controller.onUserSubmitted(); return { action: "continue" as const }; });
  pi.on("session_shutdown", (_event, ctx) => {
    sessionEpoch += 1;
    closeSetupPanel();
    controller.onSessionShutdown(ctx);
    untrackExit();
  });

  return controller;
}
