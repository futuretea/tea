import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import {
  resolveEffectiveVoiceShortcuts,
  resolveGlobalVoiceConfigSync,
} from "../../../core/tui/voice/config.js";
import { registerVoiceCommands } from "./commands.js";
import { VOICE_WIDGET_KEY, VoiceController, type VoiceControllerDeps } from "./controller.js";

export { VOICE_WIDGET_KEY, VoiceController, type VoiceControllerDeps };

const VOICE_EXIT_HOOK_SYMBOL = Symbol.for("tea.voiceExitHook.v1");
const VOICE_ACTIVE_CONTROLLERS_SYMBOL = Symbol.for("tea.voiceActiveControllers.v1");

function trackControllerForProcessExit(controller: VoiceController): () => void {
  const g = globalThis as Record<symbol, unknown>;
  let set = g[VOICE_ACTIVE_CONTROLLERS_SYMBOL] as Set<VoiceController> | undefined;
  if (!set) {
    set = new Set<VoiceController>();
    g[VOICE_ACTIVE_CONTROLLERS_SYMBOL] = set;
  }
  set.add(controller);
  if (!g[VOICE_EXIT_HOOK_SYMBOL]) {
    g[VOICE_EXIT_HOOK_SYMBOL] = true;
    process.once("exit", () => {
      const current = g[VOICE_ACTIVE_CONTROLLERS_SYMBOL] as Set<VoiceController> | undefined;
      if (!current) return;
      for (const item of current) item.forceDisposeSync();
      current.clear();
    });
  }
  return () => {
    set?.delete(controller);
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

export function registerVoiceExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv = process.env,
  deps: VoiceControllerDeps = {},
): VoiceController {
  const controller = new VoiceController(pi, env, deps);
  const untrackExit = trackControllerForProcessExit(controller);

  const initialConfig = resolveGlobalVoiceConfigSync(resolveTeaHome(env), env);
  if (initialConfig.enabled) {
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

  registerVoiceCommands(pi, controller, env);

  pi.on("session_start", (_event, ctx) => controller.onSessionStart(ctx));
  pi.on("session_tree", (_event, ctx) => controller.onSessionTree(ctx));
  pi.on("ui_prompt_start", () => controller.onUiPromptStart());
  pi.on("ui_prompt_end", () => controller.onUiPromptEnd());
  pi.on("before_agent_start", () => controller.onUserSubmitted());
  pi.on("input", () => {
    controller.onUserSubmitted();
    return { action: "continue" as const };
  });
  pi.on("session_shutdown", (_event, ctx) => {
    controller.onSessionShutdown(ctx);
    untrackExit();
  });

  return controller;
}
